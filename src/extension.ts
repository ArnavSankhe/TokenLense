import * as path from 'path';
import * as vscode from 'vscode';
import { readConfig } from './config';
import { startProxy } from './proxy/server';
import { EventLog, localDate } from './store/eventLog';
import { Aggregates } from './store/aggregates';
import { WasteClassifier } from './waste/classifier';
import { Pipeline } from './pipeline';
import { createStatusBar, registerShowToday } from './ui/statusBar';
import { TranscriptParser } from './watch/transcriptParser';
import { TranscriptWatcher } from './watch/transcriptWatcher';

export const output = vscode.window.createOutputChannel('TokenLense');

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const config = readConfig();
  const eventLog = new EventLog(path.join(context.globalStorageUri.fsPath, 'events'));
  const aggregates = new Aggregates();
  const classifier = new WasteClassifier(config.duplicateWindowMs);
  const pipeline = new Pipeline(classifier, eventLog, aggregates);

  const skipped = await eventLog.replay(localDate(), (e) => pipeline.seed(e));
  if (skipped > 0) output.appendLine(`Replay: skipped ${skipped} malformed line(s)`);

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
  createStatusBar(context, aggregates, readConfig);
  registerShowToday(context, aggregates);

  try {
    const proxy = await startProxy({
      port: config.proxyPort,
      defaultUpstream: config.defaultUpstream,
      log: (line) => output.appendLine(line),
      onFinish: (result) => pipeline.handle(result),
    });
    context.subscriptions.push({ dispose: () => proxy.server.close() });
  } catch (err) {
    void vscode.window.showWarningMessage(`TokenLense: could not start capture proxy (${String(err)})`);
  }

  context.subscriptions.push(output);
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
