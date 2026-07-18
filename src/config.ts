import * as vscode from 'vscode';

export interface Config {
  proxyPort: number;
  defaultUpstream: string;
  duplicateWindowMs: number;
  warnThreshold: number;
  errorThreshold: number;
}

export function readConfig(): Config {
  const c = vscode.workspace.getConfiguration('tokenlense');
  return {
    proxyPort: c.get<number>('proxy.port', 4141),
    defaultUpstream: c.get<string>('proxy.defaultUpstream', 'https://api.anthropic.com'),
    duplicateWindowMs: c.get<number>('detect.duplicateWindowMs', 300000),
    warnThreshold: c.get<number>('statusBar.warnThreshold', 5000),
    errorThreshold: c.get<number>('statusBar.errorThreshold', 20000),
  };
}
