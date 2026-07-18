import { Msg, Usage } from '../types';

export interface ParsedRequest {
  model?: string;
  messages: Msg[];
}

/**
 * Stateful per-request usage extractor. One instance per proxy session.
 * finalize() returns null when the provider reported nothing usable —
 * the session then falls back to chars/4 estimation.
 */
export interface UsageAdapter {
  readRequest(bodyJson: unknown): ParsedRequest;
  onStreamEvent(evt: unknown): void;
  readResponse(bodyJson: unknown): void;
  finalize(): Usage | null;
  /** Assistant text seen so far — for regeneration hashing and output estimation. */
  responseText(): string;
  /** Provider-assigned response id, when the format exposes one. */
  providerMsgId(): string | undefined;
}
