import { Offender } from '../store/aggregates';

/**
 * Read-only surface the status bar renders from. Satisfied by `Aggregates`
 * (leader window, live data) and `FollowerView` (follower window, polled from
 * the leader's live.json). Lets one window take over from another without the
 * UI caring which source is behind it.
 */
export interface StatusView {
  readonly totalTokens: number;
  readonly wastedTokens: number;
  readonly wasted: { proven: number; inferred: number; byReason: Record<string, number> };
  readonly topOffenders: Offender[];
  onChange(fn: () => void): void;
}

/** Mutable holder so the status bar can be re-pointed on leader takeover. */
export interface ViewRef {
  current: StatusView;
}
