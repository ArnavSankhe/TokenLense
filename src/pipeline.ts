import { CorrectionEvent, LogEvent, RequestEvent } from './types';
import { SessionResult } from './proxy/session';
import { WasteClassifier } from './waste/classifier';
import { EventLog } from './store/eventLog';
import { Aggregates } from './store/aggregates';

/**
 * Event sources → classify/dedup → persist → aggregate. One per activation.
 * A single API call can be seen twice (proxy wire + transcript file, or one
 * transcript call split over several lines); providerMsgId is the dedup key.
 */
export class Pipeline {
  /** providerMsgId → canonical logged event id; cleared at midnight rollover. */
  private seenMsgIds = new Map<string, string>();

  constructor(
    private readonly classifier: WasteClassifier,
    private readonly eventLog: EventLog,
    private readonly aggregates: Aggregates
  ) {}

  /** Proxy capture path — full waste classification. */
  handle(result: SessionResult): void {
    const e = result.event;
    if (e.providerMsgId && this.seenMsgIds.has(e.providerMsgId)) return;
    const corrections = this.classifier.classify(result);
    this.commit(e);
    for (const c of corrections) {
      this.eventLog.append(c);
      this.aggregates.apply(c);
    }
  }

  /**
   * Transcript capture path. Returns the canonical event id for this
   * providerMsgId — the existing one when the call was already recorded.
   */
  ingestEvent(event: RequestEvent): string {
    const existing = event.providerMsgId ? this.seenMsgIds.get(event.providerMsgId) : undefined;
    if (existing) return existing;
    this.commit(event);
    return event.id;
  }

  /** Transcript waste signal targeting a previously recorded event. */
  ingestCorrection(c: CorrectionEvent): void {
    const current = this.aggregates.wasteOf(c.targetId);
    if (!current) return;
    // Re-parsing transcripts after a restart re-derives the same corrections —
    // don't re-log no-ops.
    if (
      current.category === c.waste.category &&
      current.tokens === c.waste.tokens &&
      current.reason === c.waste.reason
    ) {
      return;
    }
    this.eventLog.append(c);
    this.aggregates.apply(c);
  }

  /** Activation replay of today's own log: rebuild aggregates + dedup set. */
  seed(e: LogEvent): void {
    if (e.type === 'request' && e.providerMsgId) {
      this.seenMsgIds.set(e.providerMsgId, e.id);
    }
    this.aggregates.apply(e);
  }

  resetDaily(): void {
    this.seenMsgIds.clear();
  }

  private commit(e: RequestEvent): void {
    this.eventLog.append(e);
    this.aggregates.apply(e);
    if (e.providerMsgId) this.seenMsgIds.set(e.providerMsgId, e.id);
  }
}
