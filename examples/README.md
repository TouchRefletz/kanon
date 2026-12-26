# Kanon Public Examples

Three short, original, self-contained examples covering the main features of Kanon v0.7.0. Every example runs offline and is verified automatically in CI.

| Example | Demonstrates |
| :--- | :--- |
| [`01-glass-observatory/`](./01-glass-observatory/) | Core DSL, `ephemeral location`, `persona`, `on step` & `on scene` laws, `axiom`, `override`, mediated `dialogue ... through`, `@source` anchors, Fountain export, and deliberate failures (`broken_continuity.kn`) |
| [`02-orbital-station/`](./02-orbital-station/) | Multi-episode series (`bible/` + `import` + `continues`), `on series` temporal obligations, `--finale`, and JSON checkpoints (`--from-state`) |
| [`03-chronicle-loop/`](./03-chronicle-loop/) | `checkpoint` / `rewind` with selective memory retention, isolated `flashback scene`, and `forget` |

## Try Them Out

```bash
# 1. Core example + deliberate contradiction demo
node dist/cli.js check examples/01-glass-observatory/observatory.kn --strict
node dist/cli.js check examples/01-glass-observatory/broken_continuity.kn

# Source fidelity verification (offline Layer 1) & Fountain screenplay export
node dist/cli.js verify-source examples/01-glass-observatory/observatory.kn \
  --source examples/01-glass-observatory/script.md --deterministic-only --strict
node dist/cli.js export examples/01-glass-observatory/observatory.kn --format fountain

# Inspect the semantic audit payload offline (no API key needed)
node dist/cli.js audit examples/01-glass-observatory/observatory.kn --dry-run

# 2. Multi-episode series chain with --finale
node dist/cli.js check examples/02-orbital-station --finale --strict

# Export canon state from ep01 as a Markdown writer dossier or JSON checkpoint
node dist/cli.js state examples/02-orbital-station/ep01_blackout.kn --format md
node dist/cli.js state examples/02-orbital-station/ep01_blackout.kn --format json --out ep01.kanon-state.json
# To resume a standalone episode file (without `continues`), pass `--from-state ep01.kanon-state.json`

# 3. Time loops, flashbacks & selective memory
node dist/cli.js check examples/03-chronicle-loop/clockwork_loop.kn --strict
```
