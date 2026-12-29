# Kanon Workflows & CLI Guide

Practical recipes for checking a single script, maintaining a multi-episode series, verifying fidelity against a screenplay/transcript, and running semantic audits.

> Back to [README](../README.md) · See also [Language Guide](./LANGUAGE.md)

---

## 1. Check a Single Script

```bash
# Deterministic check (offline, instant, 0 tokens)
node dist/cli.js check episode01.kn

# Promote warnings like EphemeralLocationOccupiedWarning to errors
node dist/cli.js check episode01.kn --strict

# Enforce closure of open `on series` obligations
node dist/cli.js check episode01.kn --finale

# Machine-readable JSON output for CI or tooling
node dist/cli.js check episode01.kn --json
```

If you see `UnnecessaryOverride`, the law was never actually violated in that scene — remove the `override` to keep the script clean.

---

## 2. Multi-Episode Series & Checkpoints

A typical layout separates reusable world rules from episode files:

```text
my-series/
├── bible/
│   ├── locations.kn
│   ├── facts.kn
│   ├── traits.kn
│   ├── characters.kn
│   ├── items.kn
│   └── laws.kn
├── episodes/
│   ├── ep01.kn        # imports ../bible/*.kn
│   └── ep02.kn        # continues "ep01.kn"  (or --from-state checkpoint)
└── checkpoints/
    └── ep01.kanon-state.json
```

- Running `node dist/cli.js check episodes/` recursively validates every `.kn` file while **skipping `bible/`**.
- Export a **Markdown writer dossier** (who knows what, who holds what, where everyone is):
  ```bash
  node dist/cli.js state episodes/ep02.kn --format md --out dossier.md
  # Filter to specific characters or locations:
  node dist/cli.js state episodes/ep02.kn --chars Elena,Marcus --locations Vault --compact
  ```
- Export a **`kanon.state.v1` JSON checkpoint** to avoid re-compiling long chains:
  ```bash
  node dist/cli.js state episodes/ep01.kn --format json --out checkpoints/ep01.kanon-state.json
  node dist/cli.js check episodes/ep02.kn --from-state checkpoints/ep01.kanon-state.json
  ```
  If a character or item in a checkpoint stood in a temporary `location` declared only in an earlier episode, Kanon resets it gracefully to `null` with `TransientLocationResetWarning` instead of crashing.

---

## 3. Source Fidelity & Fountain Round-Trip

Kanon supports a closed loop between source scripts (`.md` or `.fountain`) and `.kn`:

```text
  source.md / source.fountain
        │  (@source L<start>-L<end> per scene)
        ▼
  kanon verify-source  ──► Layer 1: deterministic dialogue/speaker/coverage checks (0 tokens)
                       ──► Layer 2: scene-by-scene Gemini Decisions check (.verify-source.lock)
        │
        ▼
  kanon export --format fountain  ──► clean .fountain screenplay (0 tokens)
```

### Verify Against a Source File

```bash
# Layer 1 only (offline, instant, 0 tokens)
node dist/cli.js verify-source episodes/ep01.kn --source sources/ep01.md --deterministic-only

# Inspect Layer 2 Decisions requests without calling the API
node dist/cli.js verify-source episodes/ep01.kn --source sources/ep01.md --dry-run

# Full Layer 1 + Layer 2 verification (cached in .verify-source.lock)
node dist/cli.js verify-source episodes/ep01.kn --source sources/ep01.md

# Stricter checks for single scenes or full coverage
node dist/cli.js verify-source episodes/ep01.kn --source sources/ep01.fountain \
  --scene Midnight_Handoff --strict --strict-dialogue-coverage --json
```

**Matching notes:**
- Dialogue checks try **exact/substring match before fuzzy similarity**, so quoting one key sentence from a long monologue passes without false drift warnings.
- Homonymous speakers (e.g. a character named `Armand` and another named `Armand D'Argencourt`) are disambiguated automatically using the characters participating in that scene.
- `UncoveredSourceCharacter` is a warning by default and becomes an error with `--strict`.
- `SourceDialogueOmitted` is opt-in via `--strict-dialogue-coverage` (by default it only warns when a `.kn` scene has 0 dialogues while the source slice has substantial dialogue).

### Export to Fountain

```bash
node dist/cli.js export episodes/ep02.kn --format fountain --out ep02.fountain --title "Episode 2" --include-notes
```

When using `continues`, `export` emits **only the target episode's scenes**, handling `INT./EXT.`, `FLASHBACK -`, `FLASHFORWARD -`, active persona cues, mediated `(THROUGH ...)` dialogue, and optional `--include-notes`.

---

## 4. Semantic Auditing, Multi-Key Pool & Lockfiles

### Setup `.env`

Copy [`.env.example`](../.env.example) to `.env` in your working directory or project root:

```dotenv
# Single key (fallback)
GEMINI_API_KEY=your_gemini_api_key_here

# Or a multi-key pool for automatic TPM/RPM rotation (comma, semicolon, or newline separated)
# GEMINI_API_KEYS=key_1,key_2,key_3
```

### Run Audits Safely & Cheaply

```bash
# 1. Always safe to inspect the exact payload offline first
node dist/cli.js audit episodes/ep01.kn --dry-run

# 2. Default provider: Gemini Decisions (`gemini-decision-2`, 0 output tokens)
node dist/cli.js audit episodes/ep01.kn --concurrency 4 --tpm 250000 --rpm 60

# 3. Alternative provider: Gemini Generate structured JSON (`gemini-2.5-flash`)
node dist/cli.js audit episodes/ep01.kn --provider generate

# 4. Target only a scene or override justifications
node dist/cli.js audit episodes/ep01.kn --scene Midnight_Handoff
node dist/cli.js audit episodes/ep01.kn --only-overrides
```

- **Surgical caching:** Each audit item is hashed strictly against its relevant scene state, touched items, facts, and overrides (CRLF/LF-invariant). Unrelated changes in earlier episodes do not invalidate unchanged scenes in later episodes.
- **Per-episode lockfiles (`<stem>.kanon.lock`):** Written atomically after each completed batch; Ctrl+C (`SIGINT`) stops cleanly without losing completed results. Legacy `kanon.lock` files remain readable via `--lock-mode auto` or `--lock-mode legacy`.
- **Refresh vs. prune:** `--refresh` re-runs the model while keeping human dismissals; `--prune` removes stale lockfile entries absent from the current script (cannot be combined with `--scene` / `--only-*` filters).

### Dismiss False Positives & Generate Reports

```bash
# Dismiss a specific audit finding (bound strictly to that item's content hash)
node dist/cli.js dismiss episodes/ep01.kn <item-id> --reason "Intentional foreshadowing."

# Aggregate checks, overrides, verdicts, and top issues across an episode directory
node dist/cli.js report episodes/ --format md --out report.md
node dist/cli.js report episodes/ --format json --top 20
```

If the dismissed line or its relevant canon state later changes, the hash changes and the dismissal invalidates automatically.

---

## 5. Editor Integration (`kanon lsp`)

Kanon ships a zero-dependency Language Server speaking JSON-RPC 2.0 over stdio (`node dist/cli.js lsp`), providing live diagnostics, contextual autocomplete (including dot-completion for `world.`, characters, items, and facts), cross-file go-to-definition, and hover showing compiled state at the scene under your cursor.

See [`editors/vscode/README.md`](../editors/vscode/README.md) for VS Code and Neovim setup.

---

## 6. Project Manifest, Storyboard, Graphs & Formatter (v0.10.0+)

Place an optional `kanon.json` at the project root so `kanon check` inherits defaults and `kanon lsp` resolves standalone bible files:

```json
{
  "name": "vault-heist",
  "bible": ["bible/**/*.kn", "bible/**/*.knh"],
  "episodes": ["episodes/*.kn"],
  "strict": true
}
```

```bash
# Deterministic storyboard (0 tokens) with SVG top-down blocking diagrams
node dist/cli.js storyboard episodes/ep01.kn --format html --active-cast --compact --out storyboard.html
node dist/cli.js storyboard episodes/ep01.kn --format md --out storyboard.md
node dist/cli.js storyboard episodes/ep01.kn --format json --out storyboard.json

# Deterministic interactive animatic player + SRT/VTT subtitles (optional LLM/human polish via --patch)
node dist/cli.js animatic episodes/ep01.kn --format html --active-cast --compact --out animatic.html
node dist/cli.js animatic episodes/ep01.kn --format srt --out animatic.srt
node dist/cli.js animatic episodes/ep01.kn --format vtt --out animatic.vtt
node dist/cli.js animatic episodes/ep01.kn --format html --patch polish.json --out animatic_polished.html

# Story graphs: timeline, locations, knowledge/beliefs, setups/payoffs
node dist/cli.js graph episodes/ep01.kn --kind all --format mermaid --out graphs.md
node dist/cli.js graph episodes/ep01.kn --kind locations --format dot --out map.dot
node dist/cli.js graph episodes/ep01.kn --kind knowledge --format json

# Comment-preserving canonical formatter
node dist/cli.js fmt episodes/ --check
node dist/cli.js fmt episodes/ --write
```

---

## 7. Recommended CI / Episode Loop

1. `kanon check <ep.kn> --strict` — fix all hard errors and unexpected warnings.
2. `kanon verify-source <ep.kn> --source <src> --deterministic-only` — confirm dialogues, speakers, and anchors align.
3. `kanon verify-source <ep.kn> --source <src>` — catch semantic omissions, inventions, or speaker distortions.
4. `kanon audit <ep.kn>` — catch epistemic leaks, OOC lines, and weak `override` justifications.
5. `kanon report episodes/ --format md` — review trends and worst findings across the series.
