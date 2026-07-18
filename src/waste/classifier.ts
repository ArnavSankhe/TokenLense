import { CorrectionEvent, inputTokens, RequestEvent, totalTokens } from '../types';
import { SessionResult } from '../proxy/session';

const DUP_INDEX_MAX = 200;
const DUP_INDEX_MAX_AGE_MS = 15 * 60 * 1000;
const CONVO_STORE_MAX = 50;

interface DupEntry {
  id: string;
  ts: number;
  ok: boolean;
}

interface ConvoEntry {
  id: string;
  ts: number;
  bodyHash: string;
  chain: string[];
  acceptHash: string;
  outTokens: number;
}

/**
 * Layers 1+2 waste rules. Ledger principle: waste is only claimed on provable
 * events, each with an evidence reason; when in doubt, claim nothing.
 * State is bounded: dup index ≤200 entries/15min, convo store ≤50 entries.
 */
export class WasteClassifier {
  private dupIndex = new Map<string, DupEntry>();
  private convoStore: ConvoEntry[] = [];

  constructor(private readonly duplicateWindowMs: number) {}

  /** Mutates result.event.waste; returns retroactive corrections for prior events. */
  classify(result: SessionResult): CorrectionEvent[] {
    const e = result.event;
    let isDuplicate = false;

    if (e.status === 'http_error' || e.status === 'network_error') {
      e.waste = {
        category: 'hard',
        tokens: inputTokens(e.usage),
        certainty: 'proven',
        reason: e.status === 'http_error' ? `http_${e.httpStatus ?? 0}` : result.errorReason ?? 'network_error',
      };
    } else {
      const prior = this.dupIndex.get(e.bodyHash);
      if (prior && prior.ok && e.ts - prior.ts <= this.duplicateWindowMs) {
        // Byte-identical body resent after a success bought nothing new.
        isDuplicate = true;
        e.waste = {
          category: 'hard',
          tokens: totalTokens(e.usage),
          certainty: 'proven',
          reason: `duplicate_of:${prior.id}`,
        };
      } else if (e.status === 'client_aborted') {
        if (result.errorReason === 'aborted_pre_output') {
          e.waste = {
            category: 'discarded',
            tokens: inputTokens(e.usage),
            certainty: 'inferred',
            reason: 'aborted_pre_output',
          };
        } else {
          // Only the discarded output counts — a late cancel may mean the
          // answer already served its purpose.
          e.waste = {
            category: 'discarded',
            tokens: e.usage.out,
            certainty: 'inferred',
            reason: 'aborted_mid_stream',
          };
        }
      }
    }

    // An accidental double-send wastes the duplicate, not the original answer.
    const corrections = isDuplicate ? [] : this.regenSweep(e);
    this.record(result);
    return corrections;
  }

  /**
   * A new request that revisits a stored conversation without carrying the
   * stored response forward means that response was regenerated away.
   * Chain hashes are cumulative, so equality at index i implies the whole
   * prefix matches.
   */
  private regenSweep(e: RequestEvent): CorrectionEvent[] {
    if (!e.chain || e.chain.length === 0) return [];
    const corrections: CorrectionEvent[] = [];
    const survivors: ConvoEntry[] = [];

    for (const p of this.convoStore) {
      const k = p.chain.length;
      let discarded = false;

      if (e.chain.length >= k && e.chain[k - 1] === p.chain[k - 1]) {
        // Same conversation through P's last user message.
        // Reply survives only if the next chain element embeds it.
        discarded = e.chain.length === k || e.chain[k] !== p.acceptHash;
      } else if (k >= 2 && e.chain.length >= k - 1 && e.chain[k - 2] === p.chain[k - 2]) {
        // Same conversation up to P's last user turn, which was edited or removed.
        discarded = e.chain.length === k - 1 || e.chain[k - 1] !== p.chain[k - 1];
      }

      if (discarded) {
        corrections.push({
          v: 1,
          type: 'correction',
          ts: e.ts,
          targetId: p.id,
          waste: {
            category: 'discarded',
            tokens: p.outTokens,
            certainty: 'inferred',
            reason: `regenerated_by:${e.id}`,
          },
        });
      } else {
        survivors.push(p);
      }
    }

    this.convoStore = survivors;
    return corrections;
  }

  private record(result: SessionResult): void {
    const e = result.event;

    for (const [hash, entry] of this.dupIndex) {
      if (e.ts - entry.ts > DUP_INDEX_MAX_AGE_MS) this.dupIndex.delete(hash);
    }
    this.dupIndex.set(e.bodyHash, { id: e.id, ts: e.ts, ok: e.status === 'ok' });
    while (this.dupIndex.size > DUP_INDEX_MAX) {
      const oldest = this.dupIndex.keys().next().value;
      if (oldest === undefined) break;
      this.dupIndex.delete(oldest);
    }

    if (e.status === 'ok' && e.chain && e.chain.length > 0 && result.acceptHash && e.usage.out > 0) {
      this.convoStore.push({
        id: e.id,
        ts: e.ts,
        bodyHash: e.bodyHash,
        chain: e.chain,
        acceptHash: result.acceptHash,
        outTokens: e.usage.out,
      });
      if (this.convoStore.length > CONVO_STORE_MAX) this.convoStore.shift();
    }
  }
}
