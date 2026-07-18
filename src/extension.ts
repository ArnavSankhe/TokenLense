import * as vscode from 'vscode';
import { readConfig } from './config';

export const output = vscode.window.createOutputChannel('TokenLense');

export function activate(context: vscode.ExtensionContext): void {
  const config = readConfig();
  output.appendLine(`TokenLense activated. Proxy port ${config.proxyPort}, upstream ${config.defaultUpstream}`);
  context.subscriptions.push(output);
}

export function deactivate(): void {}
