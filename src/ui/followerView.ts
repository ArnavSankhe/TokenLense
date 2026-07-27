import { Offender } from '../store/aggregates';
import { localDate } from '../store/eventLog';
import { LiveSnapshot, LiveStore } from '../store/liveStore';
import { StatusView } from './view';

const EMPTY_TOTAL = { inFresh: 0, inCacheRead: 0, inCacheWrite: 0, out: 0 };
const EMPTY_WASTE = { proven: 0, inferred: 0, byReason: {} as Record<string, number> };

/**
 * A follower window's status source: polls the leader's live.json and renders
 * it, never writing to the ledger. A snapshot whose date is not today is
 * treated as empty (the leader hasn't rolled over yet, or we crossed midnight).
 */
export class FollowerView implements StatusView {
  private snap: LiveSnapshot | null = null;
  private lastStamp = -1;
  private listeners: Array<() => void> = [];
  private timer: NodeJS.Timeout | undefined;

  constructor(private readonly store: LiveStore, private readonly pollMs: number) {}

  onChange(fn: () => void): void {
    this.listeners.push(fn);
  }

  start(): void {
    this.poll();
    this.timer = setInterval(() => this.poll(), this.pollMs);
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  private poll(): void {
    const s = this.store.read();
    const fresh = s && s.date === localDate() ? s : null;
    const stamp = fresh ? fresh.updatedAt : -1;
    if (stamp === this.lastStamp) return;
    this.lastStamp = stamp;
    this.snap = fresh;
    for (const fn of this.listeners) fn();
  }

  get total() {
    return this.snap?.total ?? EMPTY_TOTAL;
  }

  get totalTokens(): number {
    const t = this.total;
    return t.inFresh + t.inCacheRead + t.inCacheWrite + t.out;
  }

  get wasted() {
    return this.snap?.wasted ?? EMPTY_WASTE;
  }

  get wastedTokens(): number {
    return this.wasted.proven + this.wasted.inferred;
  }

  get topOffenders(): Offender[] {
    return this.snap?.topOffenders ?? [];
  }
}
