import * as fs from 'fs';
import * as path from 'path';
import { Offender } from './aggregates';

/**
 * The leader window's published view of today, for follower windows to render.
 * Written to `globalStorage/live.json`; the ledger stays the source of truth.
 */
export interface LiveSnapshot {
  v: 1;
  date: string;
  updatedAt: number;
  total: { inFresh: number; inCacheRead: number; inCacheWrite: number; out: number };
  wasted: { proven: number; inferred: number; byReason: Record<string, number> };
  topOffenders: Offender[];
}

/** The subset of `Aggregates` needed to build a snapshot. */
export interface SnapshotSource {
  date: string;
  total: { inFresh: number; inCacheRead: number; inCacheWrite: number; out: number };
  wasted: { proven: number; inferred: number; byReason: Record<string, number> };
  topOffenders: Offender[];
}

export function snapshotOf(a: SnapshotSource): LiveSnapshot {
  return {
    v: 1,
    date: a.date,
    updatedAt: Date.now(),
    total: { ...a.total },
    wasted: { proven: a.wasted.proven, inferred: a.wasted.inferred, byReason: { ...a.wasted.byReason } },
    topOffenders: a.topOffenders.map((o) => ({ ...o })),
  };
}

/**
 * Reads/writes the shared live snapshot. The leader debounces writes (default
 * 2 s); writes are atomic (temp file + rename) so followers never read a
 * half-written line. Followers only ever call `read`.
 */
export class LiveStore {
  private timer: NodeJS.Timeout | undefined;
  private pending: LiveSnapshot | undefined;

  constructor(private readonly file: string, private readonly debounceMs = 2000) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
  }

  read(): LiveSnapshot | null {
    try {
      const snap = JSON.parse(fs.readFileSync(this.file, 'utf8')) as LiveSnapshot;
      return snap && snap.v === 1 ? snap : null;
    } catch {
      return null;
    }
  }

  write(snap: LiveSnapshot, immediate = false): void {
    this.pending = snap;
    if (immediate) {
      this.flushNow();
      return;
    }
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.flushNow();
    }, this.debounceMs);
  }

  private flushNow(): void {
    const snap = this.pending;
    if (!snap) return;
    this.pending = undefined;
    const tmp = `${this.file}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(snap), 'utf8');
      fs.renameSync(tmp, this.file);
    } catch {
      /* best effort — a missed snapshot self-corrects on the next write */
    }
  }

  /** Flush any pending snapshot and stop the timer (leader shutdown/takeover). */
  dispose(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.flushNow();
  }
}
