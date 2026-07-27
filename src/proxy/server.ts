import * as http from 'http';
import { ProxySession, SessionResult } from './session';

export interface ServeOptions {
  defaultUpstream: string;
  onFinish: (result: SessionResult) => void;
  log: (line: string) => void;
}

export interface ProxyOptions extends ServeOptions {
  port: number;
}

export interface RunningProxy {
  server: http.Server;
  port: number;
}

/**
 * Bind 127.0.0.1:port — this doubles as TokenLense's cross-window leader lock.
 * Resolves the listening server (this window is the leader), or `null` when the
 * port is already held by another window (this window is a follower). Any other
 * listen error rejects. There is deliberately no port+1 fallback: falling back
 * would let a second window believe it is a leader and double-write the ledger.
 */
export function bindPort(port: number): Promise<http.Server | null> {
  return new Promise((resolve, reject) => {
    const server = http.createServer();
    const onError = (err: NodeJS.ErrnoException) => {
      if (err.code === 'EADDRINUSE') resolve(null);
      else reject(err);
    };
    server.once('error', onError);
    server.listen(port, '127.0.0.1', () => {
      server.removeListener('error', onError);
      resolve(server);
    });
  });
}

/** Attach the transparent capture handler to an already-listening server. */
export function serveProxy(server: http.Server, opts: ServeOptions): void {
  server.on('request', (req, res) => {
    const headerUpstream = req.headers['x-tokenlense-upstream'];
    const upstream = typeof headerUpstream === 'string' && headerUpstream ? headerUpstream : opts.defaultUpstream;
    new ProxySession(req, res, { upstream, onFinish: opts.onFinish, log: opts.log });
  });
  server.on('error', (err) => opts.log(`Proxy server error: ${String(err)}`));
  server.keepAliveTimeout = 65000;
}

/** Bind + serve in one call. Rejects with EADDRINUSE if the port is taken. */
export async function startProxy(opts: ProxyOptions): Promise<RunningProxy> {
  const server = await bindPort(opts.port);
  if (!server) {
    const err = new Error(`listen EADDRINUSE: port ${opts.port} in use`) as NodeJS.ErrnoException;
    err.code = 'EADDRINUSE';
    throw err;
  }
  serveProxy(server, opts);
  opts.log(`Capture proxy listening on http://127.0.0.1:${opts.port}`);
  return { server, port: opts.port };
}
