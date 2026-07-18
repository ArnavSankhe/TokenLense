import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';

export interface Config {
  proxyPort: number;
  defaultUpstream: string;
  duplicateWindowMs: number;
  warnThreshold: number;
  errorThreshold: number;
  transcriptsEnabled: boolean;
  transcriptsDir: string;
  transcriptsPollMs: number;
}

export function readConfig(): Config {
  const c = vscode.workspace.getConfiguration('tokenlense');
  const dir = c.get<string>('transcripts.dir', '');
  return {
    proxyPort: c.get<number>('proxy.port', 4141),
    defaultUpstream: c.get<string>('proxy.defaultUpstream', 'https://api.anthropic.com'),
    duplicateWindowMs: c.get<number>('detect.duplicateWindowMs', 300000),
    warnThreshold: c.get<number>('statusBar.warnThreshold', 5000),
    errorThreshold: c.get<number>('statusBar.errorThreshold', 20000),
    transcriptsEnabled: c.get<boolean>('transcripts.enabled', true),
    transcriptsDir: dir || path.join(os.homedir(), '.claude', 'projects'),
    transcriptsPollMs: Math.max(1000, c.get<number>('transcripts.pollMs', 5000)),
  };
}
