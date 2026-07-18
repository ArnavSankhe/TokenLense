import * as http from 'http';
import { ProxySession, SessionResult } from './session';

export interface ProxyOptions {
  port: number;
  defaultUpstream: string;
  onFinish: (result: SessionResult) => void;
  log: (line: string) => void;
}

export interface RunningProxy {
  server: http.Server;
  port: number;
}

/** Starts the capture proxy; on EADDRINUSE retries once on port+1. */
export function startProxy(opts: ProxyOptions): Promise<RunningProxy> {
  const server = http.createServer((req, res) => {
    const headerUpstream = req.headers['x-tokenlense-upstream'];
    const upstream = typeof headerUpstream === 'string' && headerUpstream ? headerUpstream : opts.defaultUpstream;
    new ProxySession(req, res, { upstream, onFinish: opts.onFinish, log: opts.log });
  });
  server.keepAliveTimeout = 65000;

  return new Promise((resolve, reject) => {
    let port = opts.port;
    let retried = false;
    server.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'EADDRINUSE' && !retried) {
        retried = true;
        port = opts.port + 1;
        opts.log(`Port ${opts.port} in use, retrying on ${port}`);
        server.listen(port, '127.0.0.1');
      } else {
        reject(err);
      }
    });
    server.listen(opts.port, '127.0.0.1', () => {
      opts.log(`Capture proxy listening on http://127.0.0.1:${port}`);
      resolve({ server, port });
    });
  });
}
