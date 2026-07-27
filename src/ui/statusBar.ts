import * as vscode from 'vscode';
import { Config } from '../config';
import { ViewRef } from './view';

const DEBOUNCE_MS = 500;

export function fmt(n: number): string {
  if (n < 1000) return String(n);
  if (n < 1e6) return `${(n / 1000).toFixed(1)}K`;
  return `${(n / 1e6).toFixed(1)}M`;
}

/**
 * Creates the status bar item. It renders from `ref.current`, which may be
 * swapped (follower → leader on takeover). Returns a debounced `notify` the
 * caller wires to whichever view is current: `ref.current.onChange(notify)`.
 */
export function createStatusBar(
  context: vscode.ExtensionContext,
  ref: ViewRef,
  getConfig: () => Config
): () => void {
  const item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  item.command = 'tokenlense.showToday';
  context.subscriptions.push(item);

  const render = () => {
    const view = ref.current;
    const config = getConfig();
    const wasted = view.wastedTokens;
    item.text = `$(flame) ${fmt(wasted)} wasted today`;

    if (wasted >= config.errorThreshold) {
      item.backgroundColor = new vscode.ThemeColor('statusBarItem.errorBackground');
    } else if (wasted >= config.warnThreshold) {
      item.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
    } else {
      item.backgroundColor = undefined;
    }

    const total = view.totalTokens;
    const rate = total > 0 ? ((wasted / total) * 100).toFixed(1) : '0.0';
    const topReasons = Object.entries(view.wasted.byReason)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([reason, tokens]) => `- \`${reason}\`: ${fmt(tokens)}`)
      .join('\n');
    const md = new vscode.MarkdownString(
      `**TokenLense — today**\n\n` +
        `${fmt(wasted)} wasted of ${fmt(total)} total (${rate}%)\n\n` +
        `proven: ${fmt(view.wasted.proven)} · inferred: ${fmt(view.wasted.inferred)}\n\n` +
        (topReasons ? `**Top reasons**\n${topReasons}` : '_No waste recorded yet._')
    );
    item.tooltip = md;
    item.show();
  };

  let timer: NodeJS.Timeout | undefined;
  const notify = () => {
    if (timer) return;
    timer = setTimeout(() => {
      timer = undefined;
      render();
    }, DEBOUNCE_MS);
  };
  context.subscriptions.push({ dispose: () => timer && clearTimeout(timer) });
  render();
  return notify;
}

export function registerShowToday(context: vscode.ExtensionContext, ref: ViewRef): void {
  context.subscriptions.push(
    vscode.commands.registerCommand('tokenlense.showToday', async () => {
      const view = ref.current;
      if (view.topOffenders.length === 0) {
        void vscode.window.showInformationMessage(
          `TokenLense: no waste recorded today. Total tokens seen: ${fmt(view.totalTokens)}.`
        );
        return;
      }
      const items = view.topOffenders.map((o) => ({
        label: `$(flame) ${fmt(o.wasteTokens)} — ${o.reason}`,
        description: o.model ?? '',
        detail: `${new Date(o.ts).toLocaleTimeString()} · request ${o.id} · cost weight ${Math.round(o.wasteCost)}`,
      }));
      await vscode.window.showQuickPick(items, {
        title: `TokenLense — worst offenders today (${fmt(view.wastedTokens)} wasted)`,
        matchOnDetail: true,
      });
    })
  );
}
