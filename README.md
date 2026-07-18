# TokenLense

A VS Code extension that shows the LLM tokens you **wasted**, not just the ones you used.

Existing tools count usage. TokenLense runs a local capture proxy and surfaces spillage — tokens that produced no surviving output — as a live status bar figure: `🔥 2.1K wasted today`.

## How it works

1. TokenLense starts a localhost reverse proxy (default port **4141**) when VS Code opens.
2. Point your LLM tools at it, e.g.:
   ```sh
   ANTHROPIC_BASE_URL=http://localhost:4141 claude
   # or for OpenAI-compatible clients:
   OPENAI_BASE_URL=http://localhost:4141/v1
   ```
   Requests pass through untouched (bytes are streamed, never buffered); a different upstream can be set per request with the `x-tokenlense-upstream` header or globally via settings.
3. Every request is recorded to a local daily JSONL log with exact provider-reported token usage (Anthropic and OpenAI formats parsed natively; anything else best-effort, flagged as estimated).

## What counts as waste

Waste is only claimed on provable events — every entry carries its evidence. Undercounting is acceptable; overcounting is not.

| Event | Certainty | Wasted tokens |
|---|---|---|
| HTTP ≥ 400, network error | proven | all input |
| Identical request re-sent ≤ 5 min after a success | proven | full usage of the duplicate |
| Stream cancelled before any output | inferred | input |
| Stream cancelled midway | inferred | output generated so far only |
| Response regenerated or edited away | inferred | the discarded response's output |

The status bar shows proven + inferred combined; the tooltip shows the split, the waste rate, and top reasons. Click it for today's worst offenders. Rankings are cost-weighted per token type (cache reads are ~10% of fresh input cost), so a cheap cached retry never outranks an expensive fresh failure.

## Design constraints

- **Zero runtime dependencies** — Node stdlib only, single ~30 KB bundle.
- No database (append-only daily JSONL), no tokenizer library, no LLM-as-judge.
- Bounded memory: response bodies are scanned incrementally and dropped; detection indexes are capped.
- Known V1 limitation: the proxy lives in the extension host — closing VS Code stops it.

## Settings

| Setting | Default |
|---|---|
| `tokenlense.proxy.port` | `4141` |
| `tokenlense.proxy.defaultUpstream` | `https://api.anthropic.com` |
| `tokenlense.detect.duplicateWindowMs` | `300000` |
| `tokenlense.statusBar.warnThreshold` | `5000` |
| `tokenlense.statusBar.errorThreshold` | `20000` |

## Development

```sh
npm install
npm run build      # bundle to dist/extension.js
npm test           # integration + e2e tests against a mock upstream
```

Press F5 in VS Code to launch an Extension Development Host.
