# TokenLense — Handover & Roadmap

> **Who this is for:** any model or human continuing this project with zero prior context.
> Read Part A before writing code. Part B is the build plan. Part D is how we work.
> This file is the living handover — **update the State section at the end of every working session.**
> (This project already survived one full context loss via exactly such a document. It works.)

## State (update every session)

- **Last updated:** 2026-07-27 (Stage 4 item 1: multi-window leader election, for local dogfooding).
- **Done:** Stage 1 (M0–M4) + **Stage 4 item 1** (multi-window fix). Capture proxy, transcript watcher, waste classifier layers 1+2, JSONL ledger, status bar, single-writer leader election. 33 tests green (`npm test`). `LICENSE` + `CHANGELOG.md` added; `npm run package` (vsce) wired.
- **Verified live:** real daily usage 11.1M tokens, 6.0K wasted (0.1%), interrupts + regenerations detected from actual Claude Code panel chats.
- **Leader election (as built):** the window that binds `proxy.port` is the leader (capture + ledger writes + transcript watch); others are read-only followers rendering `globalStorage/live.json` (leader writes it debounced 2 s; followers poll 5 s) and re-bind every 30 s to take over a departed leader. `port+1` fallback removed (breaking — see CHANGELOG). New files: `src/store/liveStore.ts`, `src/ui/view.ts`, `src/ui/followerView.ts`; `startProxy` split into `bindPort` + `serveProxy`. Test: `test/multi-window.js`.
- **Next up:** Stage 2 / M5 sidebar (Part B). Remaining Stage 4 gates for marketplace: watcher health (item 2), GitHub Actions CI, README screenshots (item 7).
- **Environment note:** no git credentials in the agent shell — the user pushes manually.
- **Packaging:** `npm run package` (→ `npx @vscode/vsce package`). vsce is deliberately *not* a devDependency — it drags ~2.3k lockfile lines in for a once-per-release tool, against this project's zero-dep ethos. On **Node 18 it fails**: vsce (both 2.x and 3.x) pulls `undici` 7 via cheerio, which dereferences Node 20's global `File` at load. Real fix is Node 20+; stopgap is preloading a shim that defines `globalThis.File` (a `Blob` subclass with `name`/`lastModified`) via `NODE_OPTIONS=--require`. Build-time only — nothing ships in the VSIX.

---

## Part A — Orientation

### What this is

TokenLense is a VS Code extension that surfaces **wasted LLM tokens** — tokens whose output did not survive — not just usage totals. That distinction is the entire product: every usage tracker counts spend; this one tells you which spend bought nothing, and can prove it. Two headline figures (total vs wasted), one status bar hook (`🔥 6.0K wasted today`), evidence behind every claim.

### Architecture (all zero-dependency TypeScript, single esbuild bundle)

```
src/extension.ts            activation wiring, midnight rollover
src/proxy/server.ts,        opt-in localhost reverse proxy (default :4141) — wire-level
    session.ts              capture: transparent streaming passthrough + capped tee
src/parse/adapters/         usage extraction: anthropic, openai-compatible, generic
    + sse.ts                zero-buffering SSE line scanner
src/watch/transcriptWatcher.ts   default capture: polls ~/.claude/projects every 5s,
    transcriptParser.ts          tails appended bytes; parses usage + discard signals
src/waste/classifier.ts     deterministic waste rules (layers 1+2), bounded indexes
src/pipeline.ts             both sources → dedup by provider message id → ledger
src/store/eventLog.ts       append-only daily JSONL (globalStorage/events/YYYY-MM-DD.jsonl)
src/store/aggregates.ts     in-memory daily totals, rebuilt by replay on activation
src/ui/statusBar.ts         status bar + tooltip + worst-offenders QuickPick
test/                       plain-Node integration tests (mock upstream, fixtures, e2e)
```

Token numbers come from **provider usage receipts** (the `usage` object in API responses / transcript entries) — never from our own counting. `chars ÷ 4` estimation exists only as a fallback and is always flagged `estimated: true`.

### Invariants — never violate these; they ARE the product

1. **Zero runtime dependencies.** Node stdlib only. No database (daily JSONL + replay), no tokenizer library, single bundled `dist/extension.js`.
2. **Trust-first capture.** Never in the user's request path uninvited (proxy is opt-in; the user sets env vars, we never do). Never write user config. Transcripts are read-only. Nothing leaves the machine — including from webviews (strict CSP, no external requests).
3. **Ledger principle.** Waste is claimed only on provable evidence; every waste entry carries a machine-readable `reason`. Undercounting is acceptable; overcounting is forbidden. `proven` vs `inferred` is always tagged and shown.
4. **Additive-only schema.** `RequestEvent`/`CorrectionEvent` stay `v:1`; new fields are optional. Corrections are append-only, last-wins per `targetId` — never rewrite logged lines.
5. **Tests gate everything.** `npm test` green before every commit. Every new detection rule ships with a fixture-driven test.

### Waste rules as built (layers 1+2)

| Rule | Evidence | Wasted | Certainty | Path |
|---|---|---|---|---|
| Request failed (HTTP ≥400 / network) | status code / socket error | all input | proven | proxy |
| Duplicate body ≤5 min after success | identical SHA-256 of raw body | full usage | proven | proxy |
| Abort before first output byte | socket closed at 0 bytes | input | inferred | proxy |
| Abort mid-stream | socket closed mid-SSE | output so far only | inferred | proxy |
| Chat response interrupted | `[Request interrupted by user` line | that output | inferred | transcript |
| Turn edited/retried | sibling branch in uuid/parentUuid tree | abandoned output | inferred | transcript |

Regeneration on the proxy path uses cumulative conversation hash chains + an `acceptHash` continuation check ([classifier.ts](src/waste/classifier.ts)); on the transcript path it's structural tree forking ([transcriptParser.ts](src/watch/transcriptParser.ts)). Cost weighting uses relative per-type weights (`COST_WEIGHTS` in [types.ts](src/types.ts)) until Stage 2's pricing layer.

### Known issues (owned by future stages)

- ~~**Multi-window double-writer**~~ **FIXED (2026-07-27, Stage 4 item 1):** leader election by port bind; only the leader writes the ledger, followers render `live.json`. See State section + `test/multi-window.js`.
- **Cross-midnight corrections:** a correction logged today can target yesterday's event. Live aggregates deliberately drop it (headline counts same-day only); rollups must recover it — the D+1 scan rule in M6 exists precisely for this.
- **Unbounded ledger growth:** fixed by M6 rollups + retention.
- **No watcher health signal:** Stage 4.
- Transcript path cannot see wire-level failures (429s etc.) — by design; documented in README.

---

## Part B — Build plan (Stages 2–4, low level)

### Stage 2 — Visibility: sidebar, analytics dashboard, packaging

#### M5 — Sidebar (TreeView)

**Prerequisite — `Aggregates` cannot feed this tree today** (it holds only totals + top-10). Extend it with two bounded indexes, populated in `applyRequest`/`applyCorrection`:

```ts
// added to src/store/aggregates.ts
interface EventSummary { id: string; ts: number; model?: string; source?: string;
                         reason: string; wasteTokens: number; wasteCost: number; totalTokens: number }
byReasonEvents: Map<string, EventSummary[]>;   // per reason, ring-buffer cap 50, newest first
bySession: Map<string, { events: number; totalTokens: number; wastedTokens: number }>;
                                               // cap 200 (FIFO evict); key = transcript sessionId
                                               // (RequestEvent.path for source 'transcript') | 'proxy'
```
Corrections update both (remove/re-add summary under the new reason; adjust session wasted).

**Tree contract** (`src/ui/sidebar.ts`, `TreeDataProvider<TreeNode>`):

```ts
type TreeNode =
  | { kind: 'today' }                                    // "Today — 6.0K wasted / 11.1M (0.1%)"
  | { kind: 'category'; certainty: 'proven'|'inferred' } // "Hard (proven) — N"
  | { kind: 'reason'; certainty: Certainty; reason: string }  // "interrupted — 2.0K (4)"
  | { kind: 'event'; summary: EventSummary }             // "1:07 AM · claude-fable-5 · 2.9K"
  | { kind: 'sessions' }                                 // "By session"
  | { kind: 'session'; key: string };
```
- `contributes.viewsContainers.activitybar`: id `tokenlense`, icon `media/flame.svg` (hand-drawn 24×24 single-path SVG, `currentColor` fill); one view `tokenlense.today`.
- Event nodes: `command: tokenlense.openEvent` with the event id. `tokenlense.openEvent` streams today's (falling back to yesterday's) JSONL, finds the line whose `"id"` matches, opens it pretty-printed via `workspace.openTextDocument({ content, language: 'json' })`. Grep-on-demand, not an in-memory event store — evidence lives on disk.
- Refresh: subscribe to `Aggregates.onChange`, debounce 500 ms (same pattern as [statusBar.ts](src/ui/statusBar.ts); export its `fmt()` for label formatting).

**Verify:** `npm test` green (add an aggregates-index unit test: apply fixture events incl. a correction → assert `byReasonEvents`/`bySession` contents). F5 → sidebar totals match tooltip exactly; leaf click opens the matching JSON line; interrupt a panel chat → tree updates within ~5 s.

#### M6 — Analytics dashboard

**Order of work: pricing → rollups → webview.** Data correct before pixels.

**Pricing** (`src/analytics/pricing.ts`, vscode-free):

```ts
interface ModelPrice { input: number; cacheRead: number; cacheWrite: number; output: number } // $ per MTok
const PRICE_TABLE: Record<string, ModelPrice>;  // key = model-id prefix, longest-prefix match
resolvePrice(model?: string): { price: ModelPrice; exact: boolean };  // no match → COST_WEIGHTS-derived, exact:false
costUsd(u: Usage, p: ModelPrice): number;       // Σ type × price / 1e6
```
- **Do not trust model memory for prices.** At build time, verify against current Anthropic/OpenAI pricing docs; comment each row with an as-of date. Simplification (state it in a comment): cacheWrite priced at the 5-minute-TTL rate.
- User override: setting `tokenlense.pricing` (object merged over `PRICE_TABLE`).
- `exact:false` anywhere in a sum ⇒ the figure renders with an **≈** badge. The badge propagates: any aggregate containing one estimated component is estimated.

**Rollups** (`src/analytics/rollup.ts`, vscode-free):

```ts
interface DailyRollup {
  v: 1; date: string;
  tokens: { inFresh: number; inCacheRead: number; inCacheWrite: number; out: number };
  costUsd: number; costExact: boolean;
  waste: { provenTokens: number; inferredTokens: number; costUsd: number;
           byReason: Record<string, { tokens: number; costUsd: number }> };
  byModel: Record<string, { events: number; tokens: number; costUsd: number; wasteTokens: number }>;
  cacheHitRatio: number;        // inCacheRead / (inFresh + inCacheRead + inCacheWrite)
  estimatedShare: number;       // events with usage.estimated / events
  events: number;
}
computeRollup(dayFile: string, nextDayFile?: string): Promise<DailyRollup>
```
- **Cross-midnight correction rule (this is the correctness fix):** corrections are appended to the file of the day they *occur*, but may target the *previous* day's events. `computeRollup(D)` therefore replays D's file **and scans D+1's file for corrections whose `targetId` belongs to D**. Consequently the cache policy is: **write-once cache only days ≤ today−2** (`globalStorage/rollups/YYYY-MM-DD.json`); today and yesterday are always recomputed. State in code why.
- Retention: raw JSONL older than `tokenlense.retentionDays` (default 90) may be deleted once its rollup file exists.
- Headline-vs-rollup honesty note (document in code + README): the live status bar counts only same-day corrections; rollups recover cross-midnight ones. Deterministic, explainable divergence.

**Webview** (`src/ui/dashboard.ts` + inline `media/dashboard` template string; command `tokenlense.openDashboard`):

```ts
type ToWebview   = { type: 'data'; days: DailyRollup[]; range: 7|30|90 };
type FromWebview = { type: 'ready' } | { type: 'setRange'; days: 7|30|90 }
                 | { type: 'openEvent'; id: string };
```
- Panel: `createWebviewPanel`, **no** `retainContextWhenHidden` (re-send data on `ready`; cheap beats resident).
- CSP: `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-<n>'`. No fonts, no images, no network — invariant 2 applies to webviews.
- Charts are hand-rolled inline SVG built in the webview script from the rollup array; colors exclusively from `--vscode-charts-*` / `--vscode-*` CSS variables (both themes free).
- Views, in layout order:
  1. **KPI row** — spend today ($), waste today ($ + rate), 7-day waste rate, cache hit ratio; each with a delta chip vs the like-for-like prior window.
  2. **Spend over time** — stacked daily bars by token type + waste-$ overlay line; 7/30/90 toggle.
  3. **Waste Pareto** — horizontal bars by reason, cost-weighted, proven/inferred by shade. The most actionable chart; give it the room.
  4. **By model** — table: events, tokens, $, waste $, waste rate.
  5. **Worst offenders** — top-10 in $, `openEvent` click-through to evidence.
- Conventions (binding): every ratio shows its denominator; deltas compare like-for-like windows only; ≈ propagates; empty states designed ("No data for this range — TokenLense started recording on {date}"), never blank.

**Verify:** rollup unit tests — fixture two day-files where day-2 contains a correction targeting day-1 → day-1 rollup reflects it; cache-policy test (day ≤ today−2 written once); pricing longest-prefix + override + ≈ propagation tests. F5 → dashboard renders with real ledger data in both themes; toggle ranges; click an offender.

#### Packaging

`LICENSE` (MIT) → `@vscode/vsce` devDependency → `vsce package` → `code --install-extension tokenlense-<version>.vsix`. Marketplace publish gated behind Stage 4.

### Stage 3 — Deeper detection + attribution

**Rule-quality gate (mandatory):** every rule ships (a) with a fixture test, (b) **report-only**: `waste.experimental: true` — new optional field; `Aggregates` accumulates it in a separate `wasted.experimental` counter that is **excluded** from `wastedTokens` and the status bar, shown only in the dashboard's "Experimental" section; (c) a rule is promoted only by adding its reason to the `tokenlense.experimental.promote` string-array setting after the user validates it against real data.

**Schema additions (all optional, `v:1` preserved):** `RequestEvent.stopReason?: string` (Anthropic `stop_reason` from `message_delta`/response; OpenAI `finish_reason`) — captured by adapters; `RequestEvent.origin?: 'main'|'sidechain'`; `Waste.experimental?: true`. Classifier's `convoStore` entries carry `stopReason`.

- **`cache_thrash` (proxy):** the "stable prefix" is mechanical: the Anthropic adapter computes `cachePrefixHash` = sha256 of the request-body segments up to and including the **last block carrying `cache_control`** (system + tools + messages[0..k]). Bounded index `Map<cachePrefixHash, lastTs>` (cap 100 / 15 min). Rule: event has `inCacheWrite > 0` **and** its `cachePrefixHash` was seen < 5 min ago (inside cache TTL — the write should have been a hit) → `cache_thrash`, tokens = `inCacheWrite`, inferred, experimental.
- **`uncacheable_resend` (proxy):** for requests with **no** `cache_control` anywhere: hash the system-prompt text; ≥3 occurrences of the same hash within 10 min with `inCacheRead === 0` → from the 3rd occurrence on, tokens = `estimateTokens(systemText)`, inferred, experimental. (Evidence: same preamble repeatedly paid fresh when a cache breakpoint would cover it.)
- **`unused_tool_schema` (proxy):** per `toolsHash` (sha256 of `JSON.stringify(body.tools)`): track `{ declared: Set<name>, invoked: Set<name>, count, estTokensByTool }` (invoked = names of `tool_use` blocks in responses). When `count ≥ 10`, flag **once per toolsHash**: tokens = Σ `estimateTokens(JSON.stringify(tool))` × count over never-invoked tools, inferred, experimental.
- **`truncated_then_regenerated`:** in `regenSweep`, when flagging stored P: if `P.stopReason === 'max_tokens'`, use reason `truncated_then_regenerated` instead of `regenerated_by:<id>` — two mechanical signals compounding; same tokens. Not experimental (both signals already proven-grade mechanical).
- **Attribution:** transcript parser sets `origin` from `isSidechain` and records the project (transcripts subdir name) — new dashboard dimension "which project/agent burns most" (extend `DailyRollup.byModel` pattern with `byProject`).

**Verify:** fixture test per rule (thrash: two requests same prefix hash < 5 min both with cache writes → second flagged; resend: 3× same system uncached; unused tool: 10 requests, one tool never invoked; truncation: max_tokens + regen fixture). Dashboard shows an Experimental section; status bar number provably unchanged by experimental waste (assert in test).

### Stage 4 — Final: a monitoring product (priority order)

1. **Multi-window fix.** Leader election = successful bind of the configured proxy port; **remove the M1 port+1 fallback** (it masks the bug — breaking change, note in CHANGELOG). Follower windows: no watcher, no ledger writes, no proxy; they render from `globalStorage/live.json` — a `DailyRollup` of today the leader rewrites debounced 2 s — polled every 5 s; and they retry the bind every 30 s (takeover when the leader window closes). E2e test: two activations sharing a storage dir → one leader, ledger line-count unchanged by the follower, follower status bar mirrors leader within 10 s.
2. **Watcher health:** tooltip line `capture: proxy ✓ · transcripts ✓ (last event 2m ago)`; warning background if transcripts enabled but silent > 30 min while the window is focused.
3. **Budgets & alerts:** `tokenlense.budget.dailyUsd` (0 = off); tooltip burn %; one toast at 80 % and at 100 % per day. Waste-rate anomaly: toast when today's rate > 3× trailing-7-day median (min 5 days history) — explainable, no ML.
4. **Weekly digest:** command → markdown doc: KPIs w/ week-over-week deltas, waste Pareto, top-3 offenders with evidence links, experimental-rule observations. Built entirely from rollups.
5. **CSV export:** command + date range → fact-table dump, columns `date,id,ts,source,model,status,reason,certainty,inFresh,inCacheRead,inCacheWrite,out,estimated,wasteTokens,costUsd`.
6. **Multi-tool capture:** extract `interface TranscriptSource { dir(): string; parseLine(line, sink): void }`; Claude impl = current parser; add Codex CLI + Gemini CLI session-log sources (research their formats first — do not guess).
7. **Marketplace gate:** item 1 fixed + one week of self-use + GitHub Actions CI (`npm test`) + README screenshots → `vsce publish`.

---

## Part C — Backlog: monitoring improvements & rule ideas

| Idea | Evidence source | Status |
|---|---|---|
| Retry-storm alert (≥3 hard-waste, same upstream, 5 min) | existing hard-waste events | ready |
| API-error occurrence count from transcripts (0 tokens, but visible) | transcript error entries | ready |
| Estimated-share as a data-quality KPI on the dashboard | `usage.estimated` flags | ready (in M6 rollup) |
| Per-session waste-rate leaderboard | `bySession` index (M5) | ready |
| Context-compaction overhead as a "system overhead" spend category | transcript summarization entries | research |
| Cache TTL-expiry vs cache-thrash distinction | cache-write timing patterns | research |
| Prompt-growth trend (avg input/turn within session) as bloat leading indicator | rollups | research |

---

## Part D — Working agreements for future builders

1. **Read this file first**, top to bottom, before writing code. Claude sessions: also read the project memory dir. Codex/other: this file is the whole context.
2. One milestone per commit; `npm test` green before every commit.
3. Tests are plain Node scripts (`node test/*.js`), fixture-driven, no framework — keep it that way.
4. TypeScript strict; match existing style (sparse comments explaining *constraints*, not narration).
5. **No new dependencies** without a written justification added to this file.
6. New settings go under `tokenlense.*` with defaults in both `package.json` and `config.ts`.
7. **Never trust model memory for external facts** (prices, log formats of other tools) — verify against current docs/files at build time.
8. **Update the State section at the top when you stop working** — what's done, what's verified, what's next. That's the handover for whoever comes after you.
