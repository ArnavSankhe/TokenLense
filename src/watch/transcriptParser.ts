import { CorrectionEvent, RequestEvent, Usage } from '../types';
import { contentText, newId, sha256 } from '../util';

const LINEAGE_MAX = 4000;
const MSGID_MAX = 2000;
const WALK_DEPTH = 10;

interface LineageEntry {
  parentUuid?: string;
  isAssistant: boolean;
  eventId?: string;
  outTokens: number;
}

export interface TranscriptSink {
  /** Records the event unless its providerMsgId was already seen; returns the canonical event id. */
  ingestEvent(event: RequestEvent): string;
  ingestCorrection(c: CorrectionEvent): void;
}

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

function trimOldest(map: Map<string, unknown>, max: number): void {
  while (map.size > max) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest as string);
  }
}

/**
 * Turns Claude Code session-transcript JSONL lines into usage events and
 * deterministic discard signals:
 * - assistant entries with usage → RequestEvent (once per provider message id;
 *   one API call is split across several lines repeating the same id/usage);
 * - a user entry starting with "[Request interrupted by user" → the nearest
 *   assistant ancestor's output was discarded;
 * - a second sibling under the same parent (edit/retry creates a branch) → the
 *   abandoned branch's first assistant output was regenerated away.
 * Ledger principle: only tracked assistant events with out > 0 are ever
 * flagged, each at most once.
 */
export class TranscriptParser {
  private lineage = new Map<string, LineageEntry>();
  private children = new Map<string, string[]>();
  private msgIdToEvent = new Map<string, { eventId: string; outTokens: number }>();
  private correctedEventIds = new Set<string>();

  constructor(private readonly sink: TranscriptSink) {}

  parseLine(line: string): void {
    let obj: {
      type?: unknown;
      uuid?: unknown;
      parentUuid?: unknown;
      isSidechain?: unknown;
      sessionId?: unknown;
      timestamp?: unknown;
      message?: { id?: unknown; model?: unknown; usage?: Record<string, unknown>; content?: unknown };
    };
    try {
      obj = JSON.parse(line);
    } catch {
      return;
    }
    if (!obj || typeof obj !== 'object' || typeof obj.uuid !== 'string') return;

    const uuid = obj.uuid;
    const parentUuid = typeof obj.parentUuid === 'string' ? obj.parentUuid : undefined;
    const sidechain = obj.isSidechain === true;
    let entry: LineageEntry = { parentUuid, isAssistant: false, outTokens: 0 };

    if (obj.type === 'assistant' && obj.message?.usage && typeof obj.message.id === 'string') {
      const msgId = obj.message.id;
      let known = this.msgIdToEvent.get(msgId);
      if (!known) {
        const u = obj.message.usage;
        const usage: Usage = {
          inFresh: num(u['input_tokens']),
          inCacheRead: num(u['cache_read_input_tokens']),
          inCacheWrite: num(u['cache_creation_input_tokens']),
          out: num(u['output_tokens']),
          estimated: false,
        };
        const parsedTs = typeof obj.timestamp === 'string' ? Date.parse(obj.timestamp) : NaN;
        const event: RequestEvent = {
          v: 1,
          type: 'request',
          id: newId(),
          ts: Number.isFinite(parsedTs) ? parsedTs : Date.now(),
          durationMs: 0,
          upstream: 'transcript',
          path: typeof obj.sessionId === 'string' ? obj.sessionId : '',
          model: typeof obj.message.model === 'string' ? obj.message.model : undefined,
          stream: false,
          status: 'ok',
          bodyHash: sha256(uuid),
          usage,
          waste: { category: 'none', tokens: 0 },
          source: 'transcript',
          providerMsgId: msgId,
        };
        known = { eventId: this.sink.ingestEvent(event), outTokens: usage.out };
        this.msgIdToEvent.set(msgId, known);
        trimOldest(this.msgIdToEvent, MSGID_MAX);
      }
      entry = { parentUuid, isAssistant: true, eventId: known.eventId, outTokens: known.outTokens };
    } else if (obj.type === 'user' && !sidechain) {
      const text = contentText(obj.message?.content);
      if (text.startsWith('[Request interrupted by user')) {
        this.flagInterrupted(parentUuid, this.tsOf(obj.timestamp));
      }
    }

    this.lineage.set(uuid, entry);
    trimOldest(this.lineage, LINEAGE_MAX);

    if (parentUuid && !sidechain) {
      const kids = this.children.get(parentUuid) ?? [];
      kids.push(uuid);
      this.children.set(parentUuid, kids);
      trimOldest(this.children, LINEAGE_MAX);
      if (kids.length >= 2) {
        // Each new sibling abandons the branch that came before it.
        this.flagAbandonedBranch(kids[kids.length - 2], this.tsOf(obj.timestamp));
      }
    }
  }

  private tsOf(timestamp: unknown): number {
    const t = typeof timestamp === 'string' ? Date.parse(timestamp) : NaN;
    return Number.isFinite(t) ? t : Date.now();
  }

  /** Walk up through attachments/tool results to the nearest assistant event. */
  private flagInterrupted(startUuid: string | undefined, ts: number): void {
    let uuid = startUuid;
    for (let depth = 0; depth < WALK_DEPTH && uuid; depth++) {
      const entry = this.lineage.get(uuid);
      if (!entry) return;
      if (entry.isAssistant) {
        this.correct(entry, 'interrupted', ts);
        return;
      }
      uuid = entry.parentUuid;
    }
  }

  /** BFS down the abandoned branch; flag its first assistant event only. */
  private flagAbandonedBranch(headUuid: string, ts: number): void {
    const queue = [headUuid];
    for (let depth = 0; depth < WALK_DEPTH && queue.length > 0; depth++) {
      const next: string[] = [];
      for (const uuid of queue) {
        const entry = this.lineage.get(uuid);
        if (entry?.isAssistant) {
          this.correct(entry, 'regenerated_by_branch', ts);
          return;
        }
        next.push(...(this.children.get(uuid) ?? []));
      }
      queue.length = 0;
      queue.push(...next);
    }
  }

  private correct(entry: LineageEntry, reason: string, ts: number): void {
    if (!entry.eventId || entry.outTokens <= 0 || this.correctedEventIds.has(entry.eventId)) return;
    this.correctedEventIds.add(entry.eventId);
    if (this.correctedEventIds.size > MSGID_MAX) {
      const oldest = this.correctedEventIds.values().next().value;
      if (oldest !== undefined) this.correctedEventIds.delete(oldest);
    }
    this.sink.ingestCorrection({
      v: 1,
      type: 'correction',
      ts,
      targetId: entry.eventId,
      waste: { category: 'discarded', tokens: entry.outTokens, certainty: 'inferred', reason },
    });
  }
}
