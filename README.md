<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/logo-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="./assets/logo-light.png" />
  <img src="./assets/logo-dark.png" alt="Kanon Logo" width="124" />
</picture>

<p><em>"If it doesn't compile, it's not Kanon."</em></p>

<h1>Kanon</h1>

<p>
  <strong>A deterministic continuity verification language (<code>.kn</code>) &amp; semantic auditor<br />
  for screenplays, series bibles, and long-form fiction.</strong>
</p>

<p>
  <img src="https://img.shields.io/badge/version-v0.9.0-EF4444?style=flat-square&labelColor=18181B" alt="Version v0.9.0" />
  <a href="https://github.com/TouchRefletz/kanon/actions/workflows/ci.yml">
    <img src="https://github.com/TouchRefletz/kanon/actions/workflows/ci.yml/badge.svg" alt="CI Status" />
  </a>
  <img src="https://img.shields.io/badge/TypeScript-zero_runtime_deps-FAFAFA?style=flat-square&labelColor=18181B" alt="TypeScript Zero Runtime Deps" />
  <img src="https://img.shields.io/badge/Node.js-%E2%89%A518.0-FAFAFA?style=flat-square&labelColor=18181B" alt="Node.js >= 18" />
  <a href="./LICENSE">
    <img src="https://img.shields.io/badge/license-MIT-EF4444?style=flat-square&labelColor=18181B" alt="MIT License" />
  </a>
</p>

<p>
  <a href="#-why-kanon">Why Kanon</a> &nbsp;·&nbsp;
  <a href="#-quick-start">Quick Start</a> &nbsp;·&nbsp;
  <a href="./docs/LANGUAGE.md">Language Guide</a> &nbsp;·&nbsp;
  <a href="./docs/WORKFLOW.md">Workflows</a> &nbsp;·&nbsp;
  <a href="#-cli-reference">CLI</a> &nbsp;·&nbsp;
  <a href="#-architecture">Architecture</a>
</p>

</div>

---

## ◆ Why Kanon?

Long-form stories break in two distinct ways: **hard logical contradictions** (dead characters speaking, items teleporting, secrets leaking across locked rooms) and **soft narrative drift** (out-of-character dialogue, thin justifications for breaking a rule, subtle epistemic leaks).

Kanon catches both through a **two-layer verification pipeline**:

```text
  script.kn (+ bible / continues / .kanon-state.json)
        │
        ▼
  ┌──────────────────────────────────────────────────────────┐
  │  LAYER 1 · DETERMINISTIC COMPILER       (src/core/)      │
  │  Lex → Parse → Type-Check → Execute Scenes               │
  │  Zero runtime deps · Pure TS · Browser & CLI compatible  │
  │  Enforces physical, epistemic, temporal & custom laws    │
  └──────────────────────────┬───────────────────────────────┘
                             │  verified state + audit items
                             ▼
  ┌──────────────────────────────────────────────────────────┐
  │  LAYER 2 · SEMANTIC AUDITOR   (src/adapters/, src/audit/)│
  │  Gemini Decisions (0 output tokens) or Gemini Generate   │
  │  Relevance scoping · Multi-key TPM/RPM pool · Lockfiles  │
  │  Audits dialogue, character voice & justified overrides  │
  └──────────────────────────────────────────────────────────┘
```

| Capability | Layer 1 — Hard Check | Layer 2 — Semantic Audit |
| :--- | :--- | :--- |
| **Execution** | 100% deterministic, offline, instant | Probabilistic (Gemini Decisions / Generate) |
| **Catches** | Dead speakers, impossible transfers, telepathic knowledge, broken `requires`, temporal & custom law violations | Epistemic leaks in dialogue, out-of-character lines, weak `override` justifications |
| **Escape hatch** | Explicit `override [permanent] ... because "..."` | Hash-bound human dismissal via `kanon dismiss` |
| **Persistence** | `kanon.state.v1` JSON checkpoints & Markdown dossiers | Atomic per-episode lockfiles (`<stem>.kanon.lock`) |

### How It Works in 4 Steps

1. **Model the world** — Declare locations, facts, traits, characters, personas, items, world variables, and `law` / `axiom` rules in `.kn` (optionally split into a shared `bible/`).
2. **Write or translate scenes** — Chain `move`, `transfer`, `observe`, `learn`, `unmask`, `override`, `action`, and `dialogue` statements, optionally tagged with `@source L<start>-L<end>`.
3. **Compile deterministically** — `kanon check` executes every scene offline, catching impossible actions, telepathic knowledge, dead speakers, and broken invariants instantly.
4. **Verify & audit** — `kanon verify-source` checks scene-by-scene fidelity against `.md`/`.fountain` sources, `kanon audit` checks soft narrative drift via Gemini, and `kanon export` produces clean `.fountain` screenplays.

| Documentation | What's inside |
| :--- | :--- |
| **[Language Guide (`docs/LANGUAGE.md`)](./docs/LANGUAGE.md)** | Types, operators, declarations, epistemic states, all scene commands, and escape hatches |
| **[Workflows & CLI Guide (`docs/WORKFLOW.md`)](./docs/WORKFLOW.md)** | Single scripts, multi-episode checkpoints, `verify-source`, Fountain round-trips, and auditing with lockfiles |

---

## ◆ Quick Start

### Prerequisites

- **Node.js 18+** (tested on Node 18, 20, and 22)

### Install &amp; Build

```bash
git clone https://github.com/TouchRefletz/kanon.git
cd kanon

npm install
npm run build
```

### Run Your First Checks

```bash
# Deterministic check on a single script
node dist/cli.js check examples/01-glass-observatory/observatory.kn --strict

# See hard continuity diagnostics on a deliberately broken script
node dist/cli.js check examples/01-glass-observatory/broken_continuity.kn

# Verify scene-by-scene fidelity against a Markdown source (0 tokens)
node dist/cli.js verify-source examples/01-glass-observatory/observatory.kn \
  --source examples/01-glass-observatory/script.md --deterministic-only --strict

# Export compiled scenes deterministically to Fountain screenplay format (0 tokens)
node dist/cli.js export examples/01-glass-observatory/observatory.kn --format fountain --out observatory.fountain

# Check a multi-episode series chain and close series-wide obligations
node dist/cli.js check examples/02-orbital-station --finale --strict

# Inspect the semantic audit payload offline (no API key required)
node dist/cli.js audit examples/01-glass-observatory/observatory.kn --dry-run

# Run the public test suite (builds + compiles tests + runs node:test)
npm test
```

### Examples

See [`examples/README.md`](./examples/README.md) for runnable instructions.

| Example | What it shows |
| :--- | :--- |
| [`examples/01-glass-observatory/`](./examples/01-glass-observatory/) | Core DSL, `ephemeral location`, `persona`, `on step` / `on scene` laws, `axiom`, `override`, mediated dialogue, `@source` anchors, Fountain export, and `broken_continuity.kn` |
| [`examples/02-orbital-station/`](./examples/02-orbital-station/) | Multi-episode series (`bible/` + `import` + `continues`), `on series` obligations, `--finale`, and JSON checkpoints (`--from-state`) |
| [`examples/03-chronicle-loop/`](./examples/03-chronicle-loop/) | `checkpoint` / `rewind` with selective memory retention, isolated `flashback scene`, and `forget` |

> **Tip:** You can also run the CLI via `npm run kanon -- <command>`, or link the `kanon` binary locally with `npm link`.

---

## ◆ The `.kn` Language

Kanon scripts model your **locations**, **facts**, **characters**, **items**, **world variables**, **laws**, and **scenes**. Below is a minimal, self-contained example:

```kanon
location Vault
location Office {
  adjacent = [Vault]
  monitors = [Vault]
}

fact VaultCipher {
  truth = true
  keywords = ["cipher", "vault", "code"]
  description = "The vault opens with a rotating six-digit cipher."
}

character Elena {
  name = "Elena Vance"
  bio  = "Methodical archivist who protects the foundation's records."
  arc  = "From cautious observer to whistleblower."
  goal = "Recover the ledger before dawn."
  state {
    alive    = true
    location = Office
    knowledge = {
      VaultCipher: Knows
    }
    var alert: Int = 1
  }
}

character Marcus {
  name = "Marcus Cole"
  bio  = "Resourceful courier hired to extract the ledger."
  state {
    alive    = true
    location = Office
  }
}

item Ledger {
  owner = Elena
}

world {
  var alarm_triggered: Bool = false
  var vault_opened: Bool = false
}

// Transition law: fires only in the scene where vault_opened flips from false to true
law VaultRequiresAlarm {
  rule = (!prev.world.vault_opened && world.vault_opened) implies world.alarm_triggered
  description = "Opening the vault normally triggers the silent alarm."
}

scene "Midnight_Handoff" {
  requires Ledger.owner == Elena

  set world.vault_opened = true by Elena
  override VaultRequiresAlarm
    because "Elena bypassed the magnetic reed switch during her evening shift."

  learn Marcus VaultCipher as Knows from Elena via "whisper"
  transfer Ledger to Marcus
  move Marcus to Vault

  dialogue Elena: "The cipher still holds. Get out before the guard rotates."
}
```

### Declarations

| Construct | Purpose | Key Attributes |
| :--- | :--- | :--- |
| `import` | Pull in shared bible modules (`.kn`) | Cycle-safe, OS-normalized path resolution |
| `continues` | Inherit canon state across episodes | Accepts another `.kn` file or a `.kanon-state.json` checkpoint |
| `location` / `ephemeral location` | Spatial graph nodes (or temporary episode-only locations) | `adjacent = [...]`, `monitors = [...]`, `travel = { Loc: 25m }` (Dijkstra); warns if occupied at episode end (`--strict`/`--finale` error) |
| `relation` | Directed or symmetric character relations | `type = Int\|Float\|Bool\|String`, `default`, `symmetric`, `initial = { (A, B): val }` |
| `faction` | Dynamic groups/factions of characters | `members = [...]`, `description`; read via `in_faction(Char, Faction)` |
| `resource` | Fungible quantitative resources | `default`, `min`, `initial = { Char: 10 }`; read via `<Res>(Char)` |
| `fact` / `event fact` | World truths & observable events | `truth`, `public`, `common`, `known_by`, `keywords`, derived truth expressions |
| `character` | Actors with static & mutable state | `name`, `bio`, `arc`, `goal`, `const`, `state { alive, location, knowledge, var ... }` |
| `persona` | Masked identities / alter egos | Hides civil identities from unauthorized audit contexts |
| `trait` / `pred` | Reusable traits & custom predicates | Parameterized domain logic; traits support initial `knowledge = { ... }` |
| `item` | Tracked physical props & clues | `owner`, `container`, `location`, `secret`, `name`, `keywords`, `destroyed` |
| `world` | Global mutable state | Typed variables (`Bool`, `Int`, `Float`, `String`, optionals) |
| `law` / `axiom` | Hard invariants & temporal obligations | `scope = step \| scene \| series` (`on step \| scene \| series`), supports `prev.*` in `step` & `scene` |
| `scene` | Narrative execution block | Supports `@source L<start>-L<end>`, `at_time`, `duration`, `after`, `concurrent with`, `flashback scene`, `flashforward scene`, and `recount scene ... by <Witness>` |

### Scene Commands

| Command | Behavior |
| :--- | :--- |
| `requires <expr>` | Asserts a precondition before scene execution continues |
| `set <target> = <expr> [by <Actor>]` | Mutates world, character, or item state; supports batch `set [A, B].f = v` |
| `move <entity> to <location>` | Moves characters (and coupled `attached_to` entities via BFS) or unowned items; blocks moving attached chars directly |
| `attach <entities> to <host>` / `detach <entities>` | Couples/uncouples entities to move automatically with a host |
| `transfer <item> to <owner\|container>` | Transfers items or fungible resources (`transfer <n> <Res> from <A> to <B>`) (`PhysicalTransfer` checked) |
| `consume` / `grant` | `consume <n> <Res> from <Char>` / `grant <n> <Res> to <Char>` (checks `min` floor) |
| `join` / `leave` | `join <Char> <Faction>` / `leave <Char> <Faction>` |
| `destroy <item> [by <Actor>]` | Marks an item as destroyed and releases contained items to its previous location |
| `learn <char> <fact> as <state> [from <source> [via "<channel>"]]` | Records epistemic updates with provenance (`NoTelepathicKnowledge` checked) |
| `infer <obs> <target>.knowledge[<fact>] as <state> [via "<evidence>"]` | Updates 2nd-order belief (`obs.thinks(target.knowledge[fact])`) |
| `deceive <dec> <target> about <fact> as <state> [via "<channel>"]` | Updates both `target.knowledge[fact]` and `dec`'s 2nd-order belief (`EpistemicError` & `NoTelepathicKnowledge` checked) |
| `observe <char> <fact> [as <state>] [of <target>] [via "<evidence>"]` | Records direct in-scene discovery (`via` required without `of`; secrets require `of <target>`) |
| `forget <char> <fact>` | Removes or downgrades knowledge (amnesia, memory wipes, cover-ups) |
| `checkpoint <name>` / `rewind <name> [keeping knowledge of ...]` | Snapshots and rewinds state for time loops & alternate branches |
| `broadcast <fact> to <targets\|all>` | Propagates knowledge publicly or to a scoped audience |
| `allow` / `assume` / `unmask` | `allow <category> because "<reason>"`, `assume <char> as <persona>`, or `unmask <char>` |
| `override [permanent] <law> because "<reason>"` | Suspends a law intentionally and queues the justification for semantic audit |
| `action` | Logs non-dialogue narrative beats (`action [<actor>:] "<text>"`) into the execution timeline |
| `dialogue <speaker> [through <vessel\|"channel">]: "<line>"` | Enforces living speaker (`DeadSpeakerError`) & attributes epistemic/OOC audit to the real speaker |

### Operators, Epistemics & Safety

- **Epistemic states & Theory of Mind:** `Knows`, `KnowsFalse`, `Believes`, `Disbelieves`, `Suspects`, `Unaware`, plus 2nd-order beliefs (`A.thinks(B.knowledge[F])`, `state.beliefs`, `infer`, `deceive`).
- **Logical & temporal operators:** `implies` (lowest precedence, right-associative, short-circuiting), `prev.*`, `forall`, `exists`, `count`, `once`, `eventually`, `within`.
- **Built-in physical/narrative laws:** `PhysicalTransfer`, `NoTelepathicKnowledge`, `ImpossibleTravel` (Dijkstra weighted travel time), `UbiquityError`, `DeadSpeakerError`, `DivisionByZeroError`, `NumericOverflowError`.
- **Static & runtime safety:** Unicode identifiers (full support for accented names), static null-safety with narrowing and optional chaining (`?.`), prototype-pollution isolation, and CRLF/LF-normalized content hashing.

---

## ◆ CLI Reference

```text
kanon check <file.kn | dir> [--json] [--no-color] [--finale] [--strict] [--from-state <path>] [--audit-scope <mode>]
kanon state <file.kn> [--format md|json] [--out <path>] [--chars <a,b>] [--locations <x,y>] [--compact] [--from-state <path>] [--finale] [--no-color]
kanon export <file.kn> [--format fountain] [--out <path>] [--title <text>] [--include-notes] [--from-state <path>] [--finale] [--strict] [--no-color]
kanon verify-source <file.kn> --source <roteiro.md|roteiro.fountain> [--source-format md|fountain] [--deterministic-only] [--dry-run] [--strict] [--strict-dialogue-coverage] [--scene <name>] [--json] [--out <path>]
kanon audit <file.kn> [options]
kanon report <dir> [--format md|json] [--json] [--out <path>] [--top <N>] [--lock-mode <mode>] [--audit-scope <mode>] [--max-facts <n>]
kanon dismiss <file.kn> <item-id> --reason "<text>" [--lock <path>] [--lock-mode <mode>] [--from-state <path>] [--finale] [--audit-scope <mode>] [--max-facts <n>]
kanon lsp
kanon --help
kanon --version
```

### Commands

| Command | Description |
| :--- | :--- |
| `check` | Lex, parse, type-check, and execute scenes deterministically across a file or recursive directory (skips `bible/`). `--strict` promotes `EphemeralLocationOccupied` warnings to errors. |
| `state` | Export the compiled canon state as a Markdown writer dossier (default) or a serialized `kanon.state.v1` JSON checkpoint. |
| `export` | Export compiled episode scenes deterministically to Fountain (`.fountain`) screenplay format (`0` tokens); supports `--include-notes` and `--title`. |
| `verify-source` | Validate scene-by-scene fidelity against `@source` anchors in a `.md` or `.fountain` source (Layer 1 deterministic + Layer 2 Decisions API with `.verify-source.lock` caching). |
| `audit` | Build the deterministic semantic audit payload and run Gemini auditing (or dump JSON offline with `--dry-run`). |
| `report` | Aggregate hard checks, overrides, audit verdicts, category rankings, and worst inconsistencies across a directory. |
| `dismiss` | Record a human dismissal locked strictly to a specific audit item hash inside the lockfile. |
| `lsp` | Start the zero-dependency Language Server (JSON-RPC 2.0 over stdio) for VS Code, Neovim, and other editors. |

### `audit` Options

| Flag | Description |
| :--- | :--- |
| `--dry-run` | Emit the JSON audit payload offline without making any API call |
| `--json` | Machine-readable JSON output |
| `--no-color` | Disable ANSI color codes |
| `--finale` | Enforce closure of open `scope = series` temporal obligations |
| `--from-state <path>` | Resume execution from a `kanon.state.v1` JSON checkpoint |
| `--provider <mode>` | `decisions` (default, `gemini-decision-2`, **0 output tokens**), `generate` (`gemini-2.5-flash`), or `openai-compat` (OpenAI, OpenRouter, Ollama, LM Studio, vLLM) |
| `--base-url <url>` | Custom base URL for `openai-compat` (or `KANON_LLM_BASE_URL` / `OPENAI_BASE_URL`; keyless allowed on `localhost`) |
| `--export-queue <path>` | Export pending audit items as JSONL for any external LLM/agent (`-` for stdout; no API key needed) |
| `--import-results <path>` | Import JSONL receipts from an external LLM/agent through `auditCage` into the lockfile |
| `--relaxed-field-order` | Accept JSON receipts whose keys are out of `SKEPTICAL_SCHEMA_FIELD_ORDER` |
| `--explicit` / `--lint` | Warn on omitted explicit clauses (`law` scope, `observe` state/via, `action` actor, world `set ... by`) / unused entities |
| `--verbose, -v` / `--quiet, -q` | Emit live progress, ETA, token counts & retry/rate-limit logs to `stderr` (or silence them) |
| `--model <name>` | Override the default model for the selected provider |
| `--lock <path>` | Explicit path to the lockfile |
| `--lock-mode <mode>` | `auto` (default) \| `per-file` \| `legacy` |
| `--refresh` | Ignore cached audit receipts while preserving human dismissals |
| `--prune` | Remove stale lockfile entries absent from the current script (cannot combine with filters) |
| `--concurrency <n>` | Maximum parallel API requests, `1..20` (default: `2`) |
| `--tpm <n>` | Tokens-per-minute limit per API key (sliding 60s window) |
| `--rpm <n>` | Requests-per-minute limit per API key (sliding 60s window) |
| `--audit-scope <mode>` | `auto` (default) \| `scoped` \| `full` |
| `--max-facts <n>` | Maximum relevant facts included per scoped audit item (default: `25`) |
| `--only-overrides` | Audit only `override` justification items |
| `--only-scenes` | Audit only scene-level items |
| `--scene <name>` | Audit only items belonging to the named scene |

All value flags support both `--flag value` and `--flag=value` forms.

---

## ◆ Semantic Auditing & Lockfiles

### Environment Setup

Copy [`.env.example`](./.env.example) to `.env` and add your Gemini API key(s). Kanon automatically loads `.env` from the current directory or project root (supporting UTF-8 BOM, `export KEY=VALUE`, and inline `#` comments):

```dotenv
# Single key (fallback)
GEMINI_API_KEY=your_gemini_api_key_here

# Multi-key pool for automatic TPM/RPM rotation (comma, semicolon, or newline separated)
# GEMINI_API_KEYS=key_1,key_2,key_3
```

### Providers

- **`decisions` (default — `gemini-decision-2`):** Uses structured probability questions (`noul`, `choice`, `score`) with **0 output tokens** for fast, calibrated verdicts (`PASS` / `WARN` / `FAIL`) and automatic secret redaction.
- **`generate` (`gemini-2.5-flash`):** Produces structured JSON receipts with chain-of-thought fields (`tensions_found`, `defense_argument`, `cited_facts`, `cited_entities`) validated by Kanon's mask-aware `auditCage`.

### Multi-Key Pool & Resilience

When `GEMINI_API_KEYS` contains multiple keys, `RateLimitedKeyPool` rotates requests across keys, enforces per-key `--tpm` and `--rpm` sliding windows, backs off on `429` retry delays, retires exhausted/invalid keys automatically, and redacts all API keys from errors and logs.

### Atomic Lockfiles & Dismissals

- **Per-episode lockfiles (`<stem>.kanon.lock`)** are written atomically and keyed by normalized content hashes (CRLF/LF-invariant), preventing unnecessary re-audits and avoiding cross-episode collisions.
- **Legacy `kanon.lock`** files remain supported automatically in `--lock-mode auto` or explicitly via `--lock-mode legacy` (without duplicate reporting in `kanon report`).
- **Human dismissals** (`kanon dismiss <file.kn> <item-id> --reason "..."`) are bound strictly to that item's hash — if the line or surrounding canon changes, the dismissal invalidates automatically.

---

## ◆ Architecture

The compiler core in `src/core/` **never imports any Node.js API**, so it can run identically in Node CLIs, web playgrounds, and browser editors.

```text
kanon/
├── assets/
│   ├── logo-dark.png          # Logo for GitHub dark theme (#FAFAFA + #EF4444)
│   └── logo-light.png         # Logo for GitHub light theme (#18181B + #EF4444)
├── docs/
│   ├── LANGUAGE.md            # Concise .kn syntax, types, epistemics & commands guide
│   └── WORKFLOW.md            # Practical CLI, series checkpoints, verify-source & audit guide
├── editors/
│   └── vscode/                # VS Code extension & TextMate grammar for .kn (+ Neovim LSP setup)
├── examples/
│   ├── 01-glass-observatory/  # Core DSL, personas, on-step laws, @source, Fountain & broken demo
│   ├── 02-orbital-station/    # Multi-episode series (bible/, import, continues, --finale)
│   ├── 03-chronicle-loop/     # Time loops (checkpoint/rewind), flashback & forget
│   └── README.md              # Runnable example commands
├── src/
│   ├── core/                  # Pure, zero-dependency compiler & runtime (browser-safe)
│   │   ├── lexer.ts           # Unicode-aware tokenizer
│   │   ├── parser.ts          # Recursive-descent parser → AST
│   │   ├── ast.ts             # AST node definitions
│   │   ├── checker/           # Modular type-checker (types, decls, exprs, stmts, index)
│   │   ├── engine/            # Modular scene executor (types, snapshot, eval, epistemic, statements, temporalLaws, index)
│   │   ├── checker.ts         # Public facade re-exporting ./checker/index.js
│   │   ├── engine.ts          # Public facade re-exporting ./engine/index.js
│   │   ├── compiler.ts        # High-level compile pipeline & Markdown state formatter
│   │   ├── stateCheckpoint.ts # kanon.state.v1 serialization & drift validation
│   │   ├── sourceParser.ts    # .fountain & .md/wiki-transcript scene slice parser
│   │   ├── verifySource.ts    # Layer 1 deterministic + Layer 2 Decisions fidelity verifier
│   │   ├── fountainExport.ts  # Deterministic Fountain 1.1 exporter (0 tokens)
│   │   ├── lspService.ts      # Pure LSP diagnostics, completion, definition & live hover
│   │   ├── auditPayload.ts    # Deterministic relevance scoping & surgical item hashing
│   │   ├── auditCage.ts       # Receipt schema & grounding verification
│   │   ├── auditRunner.ts     # Concurrent audit runner with lockfile caching
│   │   ├── lockfile.ts        # Hash-bound lockfile & dismissal logic
│   │   ├── report.ts          # Forensic aggregation & Markdown/JSON formatter
│   │   └── ...                # canonicalJson, diagnostics, moduleResolver, safeRecord, span, types
│   ├── adapters/              # Gemini providers & rate-limited multi-key pool
│   │   ├── geminiDecisions.ts # Default Gemini Decisions provider (0 output tokens)
│   │   ├── gemini.ts          # Gemini Generate structured-JSON provider
│   │   └── keyPool.ts         # Sliding-window TPM/RPM rotation, retry & redaction
│   ├── audit/
│   │   ├── lockfileFs.ts          # Atomic per-episode & legacy lockfile persistence
│   │   └── verifySourceCacheFs.ts # Atomic .verify-source.lock persistence
│   ├── fs/                    # Node.js filesystem adapters for imports & checkpoints
│   ├── lsp/                   # Zero-dependency stdio JSON-RPC 2.0 Language Server
│   └── cli.ts                 # CLI entry point (check, state, export, verify-source, audit, report, dismiss, lsp)
├── tests/
│   ├── compiler.test.ts       # Purity guard, type/epistemic/law/time-loop/checkpoint tests
│   ├── auditor_and_fidelity.test.ts # Surgical hashing, mocked Decisions API, lockfiles & Fountain round-trip
│   └── cli_and_examples.test.ts     # End-to-end CLI & public example checks
├── .env.example
├── .github/workflows/ci.yml   # GitHub Actions CI (Node 18, 20 & 22)
├── LICENSE
├── package.json
├── tsconfig.json
└── tsconfig.test.json
```

### Building & Testing

```bash
npm run build   # Strict TypeScript compile to dist/
npm test        # Build + compile tests/ to .test-dist/ + run node:test suite
```

Kanon compiles with strict TypeScript (`strict: true`, `noUncheckedIndexedAccess: true`) targeting `ES2022` / `NodeNext` with zero runtime dependencies.

---

## ◆ License

Released under the [MIT License](./LICENSE) © 2026 Willian Campos Costa.
