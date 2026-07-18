import * as http from 'http';
import * as https from 'https';
import { URL } from 'url';
import { NO_WASTE, RequestEvent, TerminalStatus, Usage } from '../types';
import { buildChain, estimateTokens, newId, sha256 } from '../util';
import { pickAdapter } from '../parse/extractor';
import { SseScanner } from '../parse/sse';

const MAX_CAPTURE = 256 * 1024;

/** Hop-by-hop / proxy-internal headers never forwarded upstream. */
const STRIP_REQUEST_HEADERS = new Set([
  'host',
  'connection',
  'proxy-connection',
  'keep-alive',
  'transfer-encoding',
  'upgrade',
  'x-tokenlense-upstream',
  // Forcing identity keeps response bodies parseable for usage extraction.
  'accept-encoding',
]);

const STRIP_RESPONSE_HEADERS = new Set(['connection', 'keep-alive', 'transfer-encoding', 'content-length']);

export interface SessionResult {
  event: RequestEvent;
  /** Raw error reason for hard-waste evidence, e.g. 'econnreset' */
  errorReason?: string;
  /**
   * Chain hash of this conversation extended by the assistant reply —
   * what the next request's chain will contain if the reply survives.
   */
  acceptHash?: string;
}

export interface SessionOptions {
  upstream: string;
  onFinish: (result: SessionResult) => void;
  log: (line: string) => void;
}

/**
 * One client request through the proxy. Forwards bytes transparently in both
 * directions while teeing capped copies for usage extraction, then emits a
 * RequestEvent exactly once when the exchange reaches a terminal state.
 */
export class ProxySession {
  private readonly id = newId();
  private readonly startTs = Date.now();
  private readonly adapter;
  private readonly path: string;

  private reqChunks: Buffer[] = [];
  private reqBytes = 0;
  private resChunks: Buffer[] = [];
  private resBytes = 0;
  private outputBytesSeen = 0;
  private isStream = false;
  private httpStatus?: number;
  private sse?: SseScanner;
  private finished = false;

  constructor(
    private readonly req: http.IncomingMessage,
    private readonly res: http.ServerResponse,
    private readonly opts: SessionOptions
  ) {
    this.path = req.url ?? '/';
    this.adapter = pickAdapter(this.path);
    this.run();
  }

  private run(): void {
    let target: URL;
    try {
      target = new URL(this.path, this.opts.upstream);
    } catch {
      this.res.writeHead(502).end('TokenLense: invalid upstream');
      return;
    }

    const headers: http.OutgoingHttpHeaders = {};
    for (const [name, value] of Object.entries(this.req.headers)) {
      if (!STRIP_REQUEST_HEADERS.has(name.toLowerCase()) && value !== undefined) {
        headers[name] = value;
      }
    }
    headers['host'] = target.host;

    const client = target.protocol === 'http:' ? http : https;
    const upstreamReq = client.request(
      target,
      { method: this.req.method, headers },
      (upstreamRes) => this.onUpstreamResponse(upstreamRes)
    );

    upstreamReq.on('error', (err: NodeJS.ErrnoException) => {
      const reason = (err.code ?? err.message ?? 'network_error').toLowerCase();
      if (!this.res.headersSent) {
        this.res.writeHead(502, { 'content-type': 'application/json' });
        this.res.end(JSON.stringify({ error: 'tokenlense_upstream_error', detail: reason }));
      } else {
        this.res.end();
      }
      this.finish('network_error', reason);
    });

    // Tee request body: forward chunks immediately, keep a capped copy.
    this.req.on('data', (chunk: Buffer) => {
      if (this.reqBytes < MAX_CAPTURE) this.reqChunks.push(chunk);
      this.reqBytes += chunk.length;
      upstreamReq.write(chunk);
    });
    this.req.on('end', () => upstreamReq.end());
    this.req.on('error', () => upstreamReq.destroy());

    // Client gave up: response socket closed before we finished writing it.
    this.res.on('close', () => {
      if (!this.res.writableFinished && !this.finished) {
        upstreamReq.destroy();
        this.finish('client_aborted');
      }
    });
  }

  private onUpstreamResponse(upstreamRes: http.IncomingMessage): void {
    this.httpStatus = upstreamRes.statusCode;
    const contentType = String(upstreamRes.headers['content-type'] ?? '');
    this.isStream = contentType.includes('text/event-stream');
    if (this.isStream) {
      this.sse = new SseScanner((evt) => this.adapter.onStreamEvent(evt));
    }

    const headers: http.OutgoingHttpHeaders = {};
    for (const [name, value] of Object.entries(upstreamRes.headers)) {
      if (!STRIP_RESPONSE_HEADERS.has(name.toLowerCase()) && value !== undefined) {
        headers[name] = value;
      }
    }
    this.res.writeHead(upstreamRes.statusCode ?? 502, headers);

    upstreamRes.on('data', (chunk: Buffer) => {
      this.res.write(chunk); // downstream first, always
      this.outputBytesSeen += chunk.length;
      if (this.sse) {
        this.sse.push(chunk);
      } else if (this.resBytes < MAX_CAPTURE) {
        this.resChunks.push(chunk);
        this.resBytes += chunk.length;
      }
    });

    upstreamRes.on('end', () => {
      this.res.end();
      const ok = (this.httpStatus ?? 0) < 400;
      this.finish(ok ? 'ok' : 'http_error');
    });

    upstreamRes.on('error', () => {
      this.res.end();
      this.finish('network_error', 'upstream_read_error');
    });
  }

  private finish(status: TerminalStatus, errorReason?: string): void {
    if (this.finished) return;
    this.finished = true;

    const reqBody = Buffer.concat(this.reqChunks);
    let reqJson: unknown;
    try {
      reqJson = JSON.parse(reqBody.toString('utf8'));
    } catch {
      reqJson = null;
    }
    const parsed = this.adapter.readRequest(reqJson);

    if (!this.isStream && this.resChunks.length > 0 && (this.httpStatus ?? 0) < 400) {
      try {
        this.adapter.readResponse(JSON.parse(Buffer.concat(this.resChunks).toString('utf8')));
      } catch {
        // unparseable response body → estimation fallback below
      }
    }

    const usage = this.adapter.finalize() ?? this.estimateUsage(parsed.messages.length > 0, reqBody);
    const responseText = this.adapter.responseText();

    const event: RequestEvent = {
      v: 1,
      type: 'request',
      id: this.id,
      ts: this.startTs,
      durationMs: Date.now() - this.startTs,
      upstream: this.opts.upstream,
      path: this.path,
      model: parsed.model,
      stream: this.isStream,
      httpStatus: this.httpStatus,
      status,
      bodyHash: sha256(reqBody),
      chain: parsed.messages.length > 0 ? buildChain(parsed.messages) : undefined,
      responseTextHash: responseText ? sha256(responseText) : undefined,
      usage,
      waste: { ...NO_WASTE },
      source: 'proxy',
      providerMsgId: this.adapter.providerMsgId(),
    };

    if (status === 'client_aborted' && this.outputBytesSeen === 0) {
      // sub-state consumed by the classifier
      errorReason = 'aborted_pre_output';
    }

    const lastChainHash = event.chain?.[event.chain.length - 1];
    const acceptHash =
      lastChainHash && responseText ? sha256(lastChainHash + '|assistant|' + responseText) : undefined;

    this.opts.onFinish({ event, errorReason, acceptHash });
  }

  /** chars/4 fallback when the provider reported no usage at all. */
  private estimateUsage(hasMessages: boolean, reqBody: Buffer): Usage {
    const inputText = hasMessages
      ? this.adapter.readRequest(this.safeJson(reqBody)).messages.map((m) => m.text).join('\n')
      : reqBody.toString('utf8');
    const outText = this.adapter.responseText();
    const out = outText ? estimateTokens(outText) : Math.ceil(this.outputBytesSeen / 4);
    return {
      inFresh: estimateTokens(inputText),
      inCacheRead: 0,
      inCacheWrite: 0,
      out,
      estimated: true,
    };
  }

  private safeJson(buf: Buffer): unknown {
    try {
      return JSON.parse(buf.toString('utf8'));
    } catch {
      return null;
    }
  }
}
