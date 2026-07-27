import * as http from 'http';
import * as path from 'path';
import * as vscode from 'vscode';
import { Config, readConfig } from './config';
import { bindPort, serveProxy } from './proxy/server';
import { EventLog, localDate } from './store/eventLog';
import { Aggregates } from './store/aggregates';
import { LiveStore, snapshotOf } from './store/liveStore';
import { WasteClassifier } from './waste/classifier';
import { Pipeline } from './pipeline';
import { createStatusBar, registerShowToday } from './ui/statusBar';
import { ViewRef } from './ui/view';
import { FollowerView } from './ui/followerView';
import { TranscriptParser } from './watch/transcriptParser';
import { TranscriptWatcher } from './watch/transcriptWatcher';

export const output = vscode.window.createOutputChannel('TokenLense');

/** How often a follower re-attempts the port bind to take over a departed leader. */
const TAKEOVER_RETRY_MS = 30000;
/** How often a follower polls the leader's live.json. */
const FOLLOWER_POLL_MS = 5000;

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const config = readConfig();
  const liveStore = new LiveStore(path.join(context.globalStorageUri.fsPath, 'live.json'));
  context.subscriptions.push({ dispose: () => liveStore.dispose() });

  // Leadership is decided by who binds the proxy port. Exactly one window per
  // machine writes the ledger; the rest render from its live.json.
  let server: http.Server | null;
  try {
    server = await bindPort(config.proxyPort);
  } catch (err) {
    void vscode.window.showWarningMessage(`TokenLense: could not bind port ${config.proxyPort} (${String(err)})`);
    return;
  }

  if (server) {
    const aggregates = await runLeader(context, config, liveStore, server);
    const ref: ViewRef = { current: aggregates };
    const notify = createStatusBar(context, ref, readConfig);
    aggregates.onChange(notify);
    registerShowToday(context, ref);
    notify();
  } else {
    const follower = new FollowerView(liveStore, FOLLOWER_POLL_MS);
    const ref: ViewRef = { current: follower };
    const notify = createStatusBar(context, ref, readConfig);
    follower.onChange(notify);
    registerShowToday(context, ref);
    follower.start();
    context.subscriptions.push({ dispose: () => follower.stop() });
    output.appendLine(
      `Port ${config.proxyPort} is held by another TokenLense window; running as a read-only follower.`
    );
    scheduleTakeover(context, config, liveStore, ref, follower, notify);
  }

  context.subscriptions.push(output);
}

/**
 * Full leader stack: replay today's ledger, publish live snapshots for
 * followers, watch transcripts, and serve the capture proxy on the bound port.
 */
async function runLeader(
  context: vscode.ExtensionContext,
  config: Config,
  liveStore: LiveStore,
  server: http.Server
): Promise<Aggregates> {
  const eventLog = new EventLog(path.join(context.globalStorageUri.fsPath, 'events'));
  const aggregates = new Aggregates();
  const classifier = new WasteClassifier(config.duplicateWindowMs);
  const pipeline = new Pipeline(classifier, eventLog, aggregates);

  const skipped = await eventLog.replay(localDate(), (e) => pipeline.seed(e));
  if (skipped > 0) output.appendLine(`Replay: skipped ${skipped} malformed line(s)`);

  // Publish for followers: one immediate write so live.json exists, then
  // debounced on every change.
  aggregates.onChange(() => liveStore.write(snapshotOf(aggregates)));
  liveStore.write(snapshotOf(aggregates), true);

  armMidnightRollover(context, aggregates, pipeline);

  if (config.transcriptsEnabled) {
    const parser = new TranscriptParser(pipeline);
    const watcher = new TranscriptWatcher({
      dir: config.transcriptsDir,
      pollMs: config.transcriptsPollMs,
      onLine: (line) => parser.parseLine(line),
      log: (line) => output.appendLine(line),
    });
    watcher.start();
    output.appendLine(`Watching transcripts in ${config.transcriptsDir} (every ${config.transcriptsPollMs}ms)`);
    context.subscriptions.push({ dispose: () => watcher.stop() });
  }

  serveProxy(server, {
    defaultUpstream: config.defaultUpstream,
    log: (line) => output.appendLine(line),
    onFinish: (result) => pipeline.handle(result),
  });
  context.subscriptions.push({ dispose: () => server.close() });
  output.appendLine(`Capture proxy listening on http://127.0.0.1:${config.proxyPort}`);

  return aggregates;
}

/** Follower retries the bind; when the leader window closes, it takes over. */
function scheduleTakeover(
  context: vscode.ExtensionContext,
  config: Config,
  liveStore: LiveStore,
  ref: ViewRef,
  follower: FollowerView,
  notify: () => void
): void {
  let timer: NodeJS.Timeout;
  let stopped = false;

  const attempt = async () => {
    if (stopped) return;
    let server: http.Server | null = null;
    try {
      server = await bindPort(config.proxyPort);
    } catch {
      server = null;
    }
    if (stopped) {
      server?.close();
      return;
    }
    if (!server) {
      timer = setTimeout(attempt, TAKEOVER_RETRY_MS);
      return;
    }
    follower.stop();
    const aggregates = await runLeader(context, config, liveStore, server);
    ref.current = aggregates;
    aggregates.onChange(notify);
    notify();
    output.appendLine('Became TokenLense leader (previous owner released the port).');
  };

  timer = setTimeout(attempt, TAKEOVER_RETRY_MS);
  context.subscriptions.push({
    dispose: () => {
      stopped = true;
      clearTimeout(timer);
    },
  });
}

function armMidnightRollover(context: vscode.ExtensionContext, aggregates: Aggregates, pipeline: Pipeline): void {
  const now = new Date();
  const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  const timer = setTimeout(() => {
    aggregates.reset(localDate());
    pipeline.resetDaily();
    armMidnightRollover(context, aggregates, pipeline);
  }, midnight.getTime() - now.getTime());
  context.subscriptions.push({ dispose: () => clearTimeout(timer) });
}

export function deactivate(): void {}
