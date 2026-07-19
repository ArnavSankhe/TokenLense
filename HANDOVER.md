# TokenLense — Handover & Roadmap

> **Who this is for:** any model or human continuing this project with zero prior context.
> Read Part A before writing code. Part B is the build plan. Part D is how we work.
> This file is the living handover — **update the State section at the end of every working session.**
> (This project already survived one full context loss via exactly such a document. It works.)

## State (update every session)

- **Last updated:** 2026-07-19
- **Done:** Stage 1 (M0–M4) — capture proxy, transcript watcher, waste classifier layers 1+2, JSONL ledger, status bar. 27 tests green (`npm test`). Pushed to `main`.
- **Verified live:** real daily usage 11.1M tokens, 6.0K wasted (0.1%), interrupts + regenerations detected from actual Claude Code panel chats.
- **Next up:** Stage 2 / M5 sidebar (Part B).
- **Environment note:** no git credentials in the agent shell — the user pushes manually.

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
2. **Trust-first capture.** Never in the user's request path uninvited (proxy is opt-in; the user sets env vars, we never do). Never write user config. Transcripts are read-only. Nothing leaves the machine.
3. **Ledger principle.** Waste is claimed only on provable evidence; every waste entry carries a machine-readable `reason`. Undercounting is acceptable; overcounting is forbidden. `proven` (mechanical certainty) vs `inferred` (strong evidence) is always tagged and shown.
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

Regeneration on the proxy path uses cumulative conversation hash chains + an `acceptHash` continuation check ([classifier.ts](src/waste/classifier.ts)); on the transcript path it's structural tree forking ([transcriptParser.ts](src/watch/transcriptParser.ts)). Cost weighting uses relative per-type weights (`COST_WEIGHTS` in [types.ts](src/types.ts)) until Stage 2's pricing table.

### Known issues (owned by future stages)

- **Multi-window double-writer (correctness bug, fix in Stage 4 before any marketplace publish):** each VS Code window runs its own extension host; all append to the same globalStorage ledger → duplicate lines and double counts. Fix: leader election via the proxy port bind (whoever binds :4141 is leader; only the leader watches/writes).
- **Unbounded ledger growth:** daily JSONL files are never pruned. Fixed by Stage 2 rollups + retention.
- **No watcher health signal:** if transcripts go silent (moved dir, permission change), nothing warns. Stage 4.
- Transcript path cannot see wire-level failures (429s etc.) — by design; documented in README.

---

## Part B — Build plan (Stages 2–4)

### Stage 2 — Visibility: sidebar, analytics dashboard, packaging

Goal: from "a number in the status bar" to "a tool that answers *where, why, and how much in dollars*."

#### M5 — Sidebar (TreeView; no webview tech needed)

- Add an activity-bar container `tokenlense` with one `TreeDataProvider` view over today's `Aggregates`.
- Tree shape:
  ```
  Today — 6.0K wasted / 11.1M total (0.1%)
  ├─ Discarded (inferred) — 6.0K
  │  ├─ regenerated_by_branch — 3.9K (3)
  │  │  ├─ 1:07 AM · claude-fable-5 · 2.9K     ← leaf = one request
  │  │  └─ …
  │  └─ interrupted — 2.0K (4)
  ├─ Hard (proven) — 1
  └─ By session
     ├─ session bc3278… — 5.1K wasted / 8.2M
     └─ API traffic (proxy) — 1 / 12K
  ```
- Transcript events carry `sessionId` in `path`; proxy events group under "API traffic".
- Leaf click → open the pretty-printed event JSON read-only (`workspace.openTextDocument({content, language:'json'})`) — that's the evidence drill-down, no new UI tech.
- Refresh on `Aggregates.onChange` with the same 500 ms debounce pattern as [statusBar.ts](src/ui/statusBar.ts). Reuse `fmt()` from there (export it).

#### M6 — Analytics dashboard (webview). **Metrics model first, views second, code last.**

**Semantic model** (the analytics-engineering foundation — implement before any UI):

- **Fact table:** the daily JSONL files, as-is. One row = one request event (corrections fold in via last-wins, same as `Aggregates`).
- **Dimensions:** `date`, `model`, `source` (proxy|transcript), `reason`, `certainty`, `session`.
- **Measures:** tokens by type (`inFresh`, `inCacheRead`, `inCacheWrite`, `out`), wasted tokens, event count, estimated-event count.
- **Pricing layer** — new `src/analytics/pricing.ts`: static `$/MTok` per model *family* `{input, cacheRead, cacheWrite, output}`, longest-prefix match on model id (`claude-fable-5*` → family). User-overridable via a `tokenlense.pricing` setting (JSON). Unknown model → existing `COST_WEIGHTS` relative ranking with an **"≈ estimated"** badge. **Dollars are the primary unit everywhere; tokens are secondary/tooltip.** Keep the price table small and dated (comment the as-of date); wrong-but-labeled beats missing.
- **Rollups** — new `src/analytics/rollup.ts` (vscode-free, testable): scan a day's JSONL once → `DailyRollup { date, tokensByType, costByModel, wasteByReason, wasteProven, wasteInferred, cacheHitRatio, estimatedShare, eventCount }`. Closed days are **write-once cached** to `globalStorage/rollups/YYYY-MM-DD.json` (a finished day never changes); today comes live from `Aggregates`. This unlocks retention: raw JSONL older than `tokenlense.retentionDays` (default 90) may be deleted once its rollup exists.

**Views** (one webview panel, opened on command; message-passing; hand-rolled inline SVG — no chart library, CSP-safe, colors from VS Code CSS variables so both themes work):

1. **KPI row:** spend today ($) · waste today ($ and %) · 7-day waste rate · cache hit ratio — each with a delta chip vs the like-for-like prior window (▲/▼).
2. **Spend over time:** daily stacked bars by token type (this makes the cache-read-dominance story visible) with a waste-$ line overlay; 7/30/90-day range toggle.
3. **Waste Pareto:** horizontal bars by reason, **cost-weighted**, proven/inferred split by shade. This is the "which habit costs me most" view — the single most actionable chart.
4. **By model:** table — events, tokens, $, waste $, waste rate.
5. **Worst offenders:** the existing top-10, now priced in $, click-through to evidence JSON.

**Dashboard conventions (bind future builders):** every ratio displays its denominator; deltas always compare like-for-like windows; estimated and exact values are never mixed silently (the ≈ badge propagates upward through any sum containing an estimate); empty/no-data states are designed, not blank; no external requests of any kind from the webview.

#### Packaging

`LICENSE` (MIT) → `@vscode/vsce` as devDependency → `vsce package` → `code --install-extension tokenlense-<version>.vsix`. Marketplace publish is **gated behind Stage 4** (multi-window fix + a week of self-use + CI + screenshots).

### Stage 3 — Deeper detection: the deferred waste layers + attribution

**Rule-quality gate (mandatory for every rule below):** (a) fixture test, (b) ship **report-only** with `waste.experimental: true` — visible in dashboard, excluded from the headline number, (c) promote to headline only after validation against real usage. This is how the trust posture survives fuzzier heuristics.

- **`cache_thrash` (layer 3, proxy):** keep a bounded index of recent cache-prefix hashes per session. If `cache_creation_input_tokens` re-pays for a prefix seen < 5 min ago (within Anthropic's cache TTL), that cache write should have been a hit → wasted cache-write tokens, inferred. Transcript variant: `inCacheRead` collapsing to ~0 mid-session is the same signal with weaker evidence.
- **`uncacheable_resend` (layer 3, proxy):** byte-identical system-prompt prefix repeatedly paid as fresh input (prefix-hash index, bounded like `dupIndex`) → the prompt should carry a cache breakpoint.
- **`unused_tool_schema` (layer 4, proxy):** request declares `tools: […]` (schema JSON size ≈ token cost) but across ≥ N session requests tool X is never invoked → its schema tokens are dead weight every call.
- **`truncated_then_regenerated` (layer 4):** `stop_reason: "max_tokens"` followed by a regeneration of that turn — two mechanical signals compounding; strengthens the existing regen waste with a more specific reason.
- **Attribution:** add optional `origin` (main | sidechain — transcripts already carry `isSidechain`) and project (transcript subdir name) → new dashboard dimension: *which project/agent burns most*.

### Stage 4 — Final: a monitoring product

Priority order:

1. **Multi-window fix** (the known correctness bug — see Part A). Leader election via proxy port bind; followers display from rollups, don't write.
2. **Watcher health:** tooltip line `capture: proxy ✓ · transcripts ✓ (last event 2m ago)`; warning background if transcripts enabled but silent > 30 min while the window is active.
3. **Budgets & alerts:** `tokenlense.budget.dailyUsd`; burn % in the tooltip; one toast at 80% and 100% per day. Waste-rate anomaly alert when today's rate > 3× the trailing-7-day median — simple and explainable, no ML.
4. **Weekly digest:** command emitting a markdown report (spend, waste Pareto, week-over-week deltas, top 3 offenders + their evidence) — a shareable artifact.
5. **CSV export** of any date range (fact-table dump).
6. **Multi-tool capture:** generalize `TranscriptParser` behind a `TranscriptSource` interface; add Codex CLI and Gemini CLI session-log parsers → TokenLense becomes tool-agnostic, matching its provider-agnostic proxy.
7. **Marketplace launch gate:** 1 fixed + week of self-use + GitHub Actions CI running `npm test` + README screenshots → publish.

---

## Part C — Backlog: monitoring improvements & rule ideas

| Idea | Evidence source | Status |
|---|---|---|
| Retry-storm alert (≥3 hard-waste, same upstream, 5 min) | existing hard-waste events | ready |
| API-error occurrence count from transcripts (0 tokens, but visible) | transcript error entries | ready |
| Estimated-share as a data-quality KPI on the dashboard | `usage.estimated` flags | ready |
| Per-session waste-rate leaderboard | existing session dimension | ready |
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
7. **Update the State section at the top when you stop working** — what's done, what's verified, what's next. That's the handover for whoever comes after you.
