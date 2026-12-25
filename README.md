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
  <img src="https://img.shields.io/badge/version-v0.6.0-EF4444?style=flat-square&labelColor=18181B" alt="Version v0.6.0" />
  <a href="https://github.com/TouchRefletz/kanon/actions/workflows/ci.yml">
    <img src="https://github.com/TouchRefletz/kanon/actions/workflows/ci.yml/badge.svg" alt="CI Status" />
  </a>
  <img src="https://img.shields.io/badge/TypeScript-zero_runtime_deps-FAFAFA?style=flat-square&labelColor=18181B" alt="TypeScript Zero Runtime Deps" />
  <img src="https://img.shields.io/badge/Node.js-%E2%89%A520.0-FAFAFA?style=flat-square&labelColor=18181B" alt="Node.js >= 20" />
  <a href="./LICENSE">
    <img src="https://img.shields.io/badge/license-MIT-EF4444?style=flat-square&labelColor=18181B" alt="MIT License" />
  </a>
</p>

<p>
  <a href="#-why-kanon">Why Kanon</a> &nbsp;·&nbsp;
  <a href="#-quick-start">Quick Start</a> &nbsp;·&nbsp;
  <a href="#-the-kn-language">Language Reference</a> &nbsp;·&nbsp;
  <a href="#-cli-reference">CLI</a> &nbsp;·&nbsp;
  <a href="#-semantic-auditing--lockfiles">Semantic Audit</a> &nbsp;·&nbsp;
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

---

## ◆ Quick Start

### Prerequisites

- **Node.js 20+** (tested on Node 20 and Node 22)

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
node dist/cli.js check episode01.kn

# Verify a multi-episode series chain and enforce closing series-wide obligations
node dist/cli.js check episodes/ --finale

# Export compiled canon state as a Markdown writer dossier
node dist/cli.js state episodes/ep02.kn --format md

# Inspect the semantic audit payload offline (no API key required)
node dist/cli.js audit episode01.kn --dry-run

# Generate a forensic report across a directory of audited episodes
node dist/cli.js report episodes/ --format md
```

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
| `location` | Spatial graph nodes | `adjacent = [...]`, `monitors = [...]` |
| `fact` / `event fact` | World truths & observable events | `truth`, `public`, `common`, `keywords`, derived truth expressions |
| `character` | Actors with static & mutable state | `name`, `bio`, `arc`, `goal`, `const`, `state { alive, location, knowledge, var ... }` |
| `persona` | Masked identities / alter egos | Hides civil identities from unauthorized audit contexts |
| `trait` / `pred` | Reusable traits & custom predicates | Parameterized domain logic for cleaner laws |
| `item` | Tracked physical props & clues | `owner`, `container` (nested items), `location`, `secret` |
| `world` | Global mutable state | Typed variables (`Bool`, `Int`, `Float`, `String`, optionals) |
| `law` / `axiom` | Hard invariants & temporal obligations | `scope = step \| scene \| series`, `rule`, `description` |
| `scene` | Narrative execution block | Supports `flashback scene` & `flashforward scene` (`from initial at ... with [...]`) |

### Scene Commands

| Command | Behavior |
| :--- | :--- |
| `requires <expr>` | Asserts a precondition before scene execution continues |
| `set <target> = <expr> [by <Actor>]` | Mutates world, character, or item state; supports batch `set [A, B].f = v` |
| `move <entity> to <location>` | Moves characters or unowned items across locations |
| `transfer <item> to <owner\|container>` | Transfers ownership or nests items inside containers (`PhysicalTransfer` checked) |
| `learn <char> <fact> as <state> [from <source> [via "<channel>"]]` | Records epistemic updates with provenance (`NoTelepathicKnowledge` checked) |
| `forget <char> <fact>` | Removes or downgrades knowledge (amnesia, memory wipes, cover-ups) |
| `checkpoint <name>` / `rewind <name> [keeping knowledge of ...]` | Snapshots and rewinds state for time loops & alternate branches |
| `broadcast <fact> to <targets\|all>` | Propagates knowledge publicly or to a scoped audience |
| `allow` / `assume` / `unmask` | Grants scoped permissions, asserts contextual assumptions, or reveals personas |
| `override [permanent] <law> because "<reason>"` | Suspends a law intentionally and queues the justification for semantic audit |
| `action "<text>"` | Logs non-dialogue narrative beats into the execution timeline |
| `dialogue <speaker>: "<line>"` | Enforces living speaker (`DeadSpeakerError`) & queues line for semantic audit |

### Operators, Epistemics & Safety

- **Epistemic states:** `Knows`, `Believes`, `Suspects`, `Unaware` (structural equality with `Unaware` normalization).
- **Logical & temporal operators:** `implies` (lowest precedence, right-associative, short-circuiting), `prev.*`, `forall`, `exists`, `count`, `once`, `eventually`, `within`.
- **Built-in physical/narrative laws:** `PhysicalTransfer`, `NoTelepathicKnowledge`, `DeadSpeakerError`, `DivisionByZeroError`, `NumericOverflowError`.
- **Static & runtime safety:** Unicode identifiers (full support for accented names), static null-safety with narrowing and optional chaining (`?.`), prototype-pollution isolation, and CRLF/LF-normalized content hashing.

---

## ◆ CLI Reference

```text
kanon check <file.kn | dir> [--json] [--no-color] [--finale] [--from-state <path>] [--audit-scope <mode>]
kanon state <file.kn> [--format md|json] [--out <path>] [--chars <a,b>] [--locations <x,y>] [--compact] [--from-state <path>] [--finale] [--no-color]
kanon audit <file.kn> [options]
kanon report <dir> [--format md|json] [--json] [--out <path>] [--top <N>] [--lock-mode <mode>] [--audit-scope <mode>] [--max-facts <n>]
kanon dismiss <file.kn> <item-id> --reason "<text>" [--lock <path>] [--lock-mode <mode>] [--from-state <path>] [--finale] [--audit-scope <mode>] [--max-facts <n>]
kanon --help
kanon --version
```

### Commands

| Command | Description |
| :--- | :--- |
| `check` | Lex, parse, type-check, and execute scenes deterministically across a file or recursive directory (skips `bible/`). |
| `state` | Export the compiled canon state as a Markdown writer dossier (default) or a serialized `kanon.state.v1` JSON checkpoint. |
| `audit` | Build the deterministic semantic audit payload and run Gemini auditing (or dump JSON offline with `--dry-run`). |
| `report` | Aggregate hard checks, overrides, audit verdicts, category rankings, and worst inconsistencies across a directory. |
| `dismiss` | Record a human dismissal locked strictly to a specific audit item hash inside the lockfile. |

### `audit` Options

| Flag | Description |
| :--- | :--- |
| `--dry-run` | Emit the JSON audit payload offline without making any API call |
| `--json` | Machine-readable JSON output |
| `--no-color` | Disable ANSI color codes |
| `--finale` | Enforce closure of open `scope = series` temporal obligations |
| `--from-state <path>` | Resume execution from a `kanon.state.v1` JSON checkpoint |
| `--provider <mode>` | `decisions` (default, `gemini-decision-2`, **0 output tokens**) or `generate` (`gemini-2.5-flash`) |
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
├── src/
│   ├── core/                  # Pure, zero-dependency compiler & runtime (browser-safe)
│   │   ├── lexer.ts           # Unicode-aware tokenizer
│   │   ├── parser.ts          # Recursive-descent parser → AST
│   │   ├── ast.ts             # AST node definitions
│   │   ├── checker.ts         # Type-checker, null-narrowing & static validation
│   │   ├── engine.ts          # Scene executor, time-loops, laws & epistemic state
│   │   ├── compiler.ts        # High-level compile pipeline & Markdown state formatter
│   │   ├── stateCheckpoint.ts # kanon.state.v1 serialization & drift validation
│   │   ├── auditPayload.ts    # Deterministic relevance scoping & mask-aware whitelists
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
│   │   └── lockfileFs.ts      # Atomic per-episode & legacy lockfile persistence
│   ├── fs/                    # Node.js filesystem adapters for imports & checkpoints
│   └── cli.ts                 # CLI entry point (check, state, audit, report, dismiss)
├── .env.example
├── .github/workflows/ci.yml   # GitHub Actions CI (Node 20 & 22)
├── LICENSE
├── package.json
└── tsconfig.json
```

### Building

```bash
npm run build
```

Kanon compiles with strict TypeScript (`strict: true`, `noUncheckedIndexedAccess: true`) targeting `ES2022` / `NodeNext` with zero runtime dependencies.

---

## ◆ License

Released under the [MIT License](./LICENSE) © 2026 Willian Campos Costa.
