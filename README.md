# TokenLense

A VS Code extension that shows the LLM tokens you **wasted**, not just the ones you used.

Existing tools count usage. TokenLense runs a local capture proxy and surfaces spillage — tokens that produced no surviving output — as a live status bar figure: `🔥 2.1K wasted today`.

## How it works

TokenLense has two capture paths; both record to a local daily JSONL log with exact provider-reported token usage.

**1. Transcript watcher (zero config — on by default).** Claude Code already writes session transcripts to `~/.claude/projects/`; TokenLense tails the bytes appended to today's files every few seconds. This captures the Claude chat panel and terminal `claude` sessions automatically, as a pure observer: it never sits in the request path, never adds latency, and never touches your Claude configuration. Interrupted responses and edited/regenerated turns are detected from the transcript structure and counted as inferred waste. Everything is read and stored locally — nothing leaves your machine.

**2. Capture proxy (opt-in power mode).** A localhost reverse proxy (default port **4141**) sees traffic on the wire — including failures, rate limits, duplicates, and cancelled streams that transcripts can't show. Point any tool at it yourself:
   ```sh
   ANTHROPIC_BASE_URL=http://localhost:4141 claude
   # or for OpenAI-compatible clients:
   OPENAI_BASE_URL=http://localhost:4141/v1
   ```
   Requests pass through untouched (bytes are streamed, never buffered); a different upstream can be set per request with the `x-tokenlense-upstream` header or globally via settings. TokenLense never sets these variables for you.

Calls seen by both paths are counted once — events are deduplicated by the provider's response message id.

## What counts as waste

Waste is only claimed on provable events — every entry carries its evidence. Undercounting is acceptable; overcounting is not.

| Event | Certainty | Wasted tokens |
|---|---|---|
| HTTP ≥ 400, network error | proven | all input |
| Identical request re-sent ≤ 5 min after a success | proven | full usage of the duplicate |
| Stream cancelled before any output | inferred | input |
| Stream cancelled midway | inferred | output generated so far only |
| Response regenerated or edited away | inferred | the discarded response's output |
| Chat response interrupted (transcript) | inferred | that response's output |
| Chat turn edited/retried (transcript branch) | inferred | the abandoned reply's output |

The status bar shows proven + inferred combined; the tooltip shows the split, the waste rate, and top reasons. Click it for today's worst offenders. Rankings are cost-weighted per token type (cache reads are ~10% of fresh input cost), so a cheap cached retry never outranks an expensive fresh failure.

## Design constraints

- **Zero runtime dependencies** — Node stdlib only, single ~30 KB bundle.
- No database (append-only daily JSONL), no tokenizer library, no LLM-as-judge.
- Bounded memory: response bodies are scanned incrementally and dropped; detection indexes are capped.
- **Single writer across windows:** the window that binds the proxy port is the leader and does all capture; other windows are read-only followers that render the leader's numbers and take over if it closes. Counts are never doubled.
- Known V1 limitation: the proxy lives in the extension host — closing every window stops capture.

## Settings

| Setting | Default |
|---|---|
| `tokenlense.proxy.port` | `4141` |
| `tokenlense.proxy.defaultUpstream` | `https://api.anthropic.com` |
| `tokenlense.detect.duplicateWindowMs` | `300000` |
| `tokenlense.statusBar.warnThreshold` | `5000` |
| `tokenlense.statusBar.errorThreshold` | `20000` |
| `tokenlense.transcripts.enabled` | `true` |
| `tokenlense.transcripts.dir` | `~/.claude/projects` |
| `tokenlense.transcripts.pollMs` | `5000` |

## Development

```sh
npm install
npm run build      # bundle to dist/extension.js
npm test           # integration + e2e tests against a mock upstream
```

Press F5 in VS Code to launch an Extension Development Host.

Roadmap, architecture notes, and contribution invariants: see [HANDOVER.md](HANDOVER.md).
