export interface Usage {
  /** Uncached input tokens */
  inFresh: number;
  /** Cache-hit input tokens */
  inCacheRead: number;
  /** Cache-creation input tokens */
  inCacheWrite: number;
  /** Output tokens */
  out: number;
  /** True if any component came from chars/4 estimation */
  estimated: boolean;
}

export type TerminalStatus = 'ok' | 'http_error' | 'network_error' | 'client_aborted';

export type WasteCategory = 'none' | 'hard' | 'discarded';
export type Certainty = 'proven' | 'inferred';

export interface Waste {
  category: WasteCategory;
  tokens: number;
  certainty?: Certainty;
  /**
   * Evidence for the claim: 'http_429' | 'econnreset' | 'duplicate_of:<id>' |
   * 'aborted_pre_output' | 'aborted_mid_stream' | 'regenerated_by:<id>'
   */
  reason?: string;
}

export interface RequestEvent {
  v: 1;
  type: 'request';
  id: string;
  /** Epoch ms at request start */
  ts: number;
  durationMs: number;
  upstream: string;
  path: string;
  model?: string;
  stream: boolean;
  httpStatus?: number;
  status: TerminalStatus;
  /** sha256 hex of raw request body bytes */
  bodyHash: string;
  /** Conversation hash chain, one hash per message */
  chain?: string[];
  /** sha256 hex of assistant response text, for regeneration matching */
  responseTextHash?: string;
  usage: Usage;
  waste: Waste;
  /** Where this event was captured. Absent on pre-M4 events (proxy). */
  source?: 'proxy' | 'transcript';
  /** Provider-assigned response id (e.g. Anthropic msg_…) — cross-source dedup key. */
  providerMsgId?: string;
}

export interface CorrectionEvent {
  v: 1;
  type: 'correction';
  ts: number;
  targetId: string;
  waste: Waste;
}

export type LogEvent = RequestEvent | CorrectionEvent;

export interface Msg {
  role: string;
  text: string;
}

export const NO_USAGE: Usage = { inFresh: 0, inCacheRead: 0, inCacheWrite: 0, out: 0, estimated: false };
export const NO_WASTE: Waste = { category: 'none', tokens: 0 };

export function totalTokens(u: Usage): number {
  return u.inFresh + u.inCacheRead + u.inCacheWrite + u.out;
}

export function inputTokens(u: Usage): number {
  return u.inFresh + u.inCacheRead + u.inCacheWrite;
}

/** Relative cost weights until a real pricing table lands (M5). */
export const COST_WEIGHTS = { inFresh: 1, inCacheRead: 0.1, inCacheWrite: 1.25, out: 4 } as const;

export function costWeight(u: Usage): number {
  return (
    u.inFresh * COST_WEIGHTS.inFresh +
    u.inCacheRead * COST_WEIGHTS.inCacheRead +
    u.inCacheWrite * COST_WEIGHTS.inCacheWrite +
    u.out * COST_WEIGHTS.out
  );
}
