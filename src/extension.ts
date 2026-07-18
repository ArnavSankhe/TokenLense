import * as path from 'path';
import * as vscode from 'vscode';
import { readConfig } from './config';
import { startProxy } from './proxy/server';
import { EventLog } from './store/eventLog';

export const output = vscode.window.createOutputChannel('TokenLense');

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const config = readConfig();
  const eventLog = new EventLog(path.join(context.globalStorageUri.fsPath, 'events'));

  try {
    const proxy = await startProxy({
      port: config.proxyPort,
      defaultUpstream: config.defaultUpstream,
      log: (line) => output.appendLine(line),
      onFinish: (result) => {
        eventLog.append(result.event);
      },
    });
    context.subscriptions.push({ dispose: () => proxy.server.close() });
  } catch (err) {
    void vscode.window.showWarningMessage(`TokenLense: could not start capture proxy (${String(err)})`);
  }

  context.subscriptions.push(output);
}

export function deactivate(): void {}
