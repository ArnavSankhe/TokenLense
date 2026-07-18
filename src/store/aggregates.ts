import { COST_WEIGHTS, LogEvent, RequestEvent, Usage, Waste } from '../types';
import { localDate } from './eventLog';

export interface Offender {
  id: string;
  ts: number;
  model?: string;
  reason: string;
  wasteTokens: number;
  wasteCost: number;
}

const TOP_OFFENDERS = 10;

/** Cost weight of the wasted portion, chosen by what the reason says was lost. */
function wasteCost(waste: Waste, usage: Usage): number {
  const reason = waste.reason ?? '';
  if (reason.startsWith('duplicate_of')) {
    return (
      usage.inFresh * COST_WEIGHTS.inFresh +
      usage.inCacheRead * COST_WEIGHTS.inCacheRead +
      usage.inCacheWrite * COST_WEIGHTS.inCacheWrite +
      usage.out * COST_WEIGHTS.out
    );
  }
  if (reason.startsWith('regenerated_by') || reason === 'aborted_mid_stream') {
    return waste.tokens * COST_WEIGHTS.out;
  }
  // input-shaped waste: http errors, network errors, pre-output aborts
  return (
    usage.inFresh * COST_WEIGHTS.inFresh +
    usage.inCacheRead * COST_WEIGHTS.inCacheRead +
    usage.inCacheWrite * COST_WEIGHTS.inCacheWrite
  );
}

/**
 * In-memory daily totals, rebuilt by replaying today's JSONL on activation and
 * updated live. Corrections retarget prior events (last-wins per target id).
 */
export class Aggregates {
  date = localDate();
  total = { inFresh: 0, inCacheRead: 0, inCacheWrite: 0, out: 0 };
  wasted = { proven: 0, inferred: 0, byReason: {} as Record<string, number> };
  topOffenders: Offender[] = [];

  private byId = new Map<string, { usage: Usage; waste: Waste; model?: string; ts: number }>();
  private listeners: Array<() => void> = [];

  onChange(fn: () => void): void {
    this.listeners.push(fn);
  }

  get totalTokens(): number {
    return this.total.inFresh + this.total.inCacheRead + this.total.inCacheWrite + this.total.out;
  }

  get wastedTokens(): number {
    return this.wasted.proven + this.wasted.inferred;
  }

  has(id: string): boolean {
    return this.byId.has(id);
  }

  wasteOf(id: string): Waste | undefined {
    return this.byId.get(id)?.waste;
  }

  apply(event: LogEvent): void {
    if (event.type === 'request') {
      this.applyRequest(event);
    } else {
      this.applyCorrection(event.targetId, event.waste);
    }
    for (const fn of this.listeners) fn();
  }

  reset(date: string): void {
    this.date = date;
    this.total = { inFresh: 0, inCacheRead: 0, inCacheWrite: 0, out: 0 };
    this.wasted = { proven: 0, inferred: 0, byReason: {} };
    this.topOffenders = [];
    this.byId.clear();
    for (const fn of this.listeners) fn();
  }

  private applyRequest(e: RequestEvent): void {
    this.total.inFresh += e.usage.inFresh;
    this.total.inCacheRead += e.usage.inCacheRead;
    this.total.inCacheWrite += e.usage.inCacheWrite;
    this.total.out += e.usage.out;
    this.byId.set(e.id, { usage: e.usage, waste: { category: 'none', tokens: 0 }, model: e.model, ts: e.ts });
    if (e.waste.category !== 'none') {
      this.applyCorrection(e.id, e.waste);
    }
  }

  private applyCorrection(targetId: string, waste: Waste): void {
    const target = this.byId.get(targetId);
    if (!target) return; // correction for an unknown/other-day event

    this.subtract(target.waste);
    target.waste = waste;
    this.add(waste);

    this.topOffenders = this.topOffenders.filter((o) => o.id !== targetId);
    if (waste.category !== 'none' && waste.tokens > 0) {
      this.topOffenders.push({
        id: targetId,
        ts: target.ts,
        model: target.model,
        reason: waste.reason ?? waste.category,
        wasteTokens: waste.tokens,
        wasteCost: wasteCost(waste, target.usage),
      });
      this.topOffenders.sort((a, b) => b.wasteCost - a.wasteCost);
      if (this.topOffenders.length > TOP_OFFENDERS) this.topOffenders.length = TOP_OFFENDERS;
    }
  }

  private add(waste: Waste): void {
    if (waste.category === 'none' || waste.tokens <= 0) return;
    if (waste.certainty === 'proven') this.wasted.proven += waste.tokens;
    else this.wasted.inferred += waste.tokens;
    const reason = waste.reason ?? waste.category;
    this.wasted.byReason[reason] = (this.wasted.byReason[reason] ?? 0) + waste.tokens;
  }

  private subtract(waste: Waste): void {
    if (waste.category === 'none' || waste.tokens <= 0) return;
    if (waste.certainty === 'proven') this.wasted.proven -= waste.tokens;
    else this.wasted.inferred -= waste.tokens;
    const reason = waste.reason ?? waste.category;
    const next = (this.wasted.byReason[reason] ?? 0) - waste.tokens;
    if (next <= 0) delete this.wasted.byReason[reason];
    else this.wasted.byReason[reason] = next;
  }
}
