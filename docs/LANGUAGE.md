# Kanon (`.kn`) Language Guide

Kanon is a small, statically typed DSL for verifying narrative continuity. You declare the rules and starting state of a story world, then write scenes as sequences of state transitions and dialogue.

> Back to [README](../README.md) · See also [Workflows & CLI Guide](./WORKFLOW.md)

---

## 1. How Kanon Works

Every `.kn` file goes through four deterministic stages in `src/core/` (zero runtime dependencies, browser-safe):

1. **Lex** — Unicode-aware tokenization (`//` and `/* ... */` comments, accented identifiers supported).
2. **Parse** — Builds an AST from declarations and scene blocks.
3. **Type-Check** — Verifies symbols, types, null-safety (with narrowing and `?.`), immutability (`const`), derived-fact cycles, and epistemic truth constraints.
4. **Execute** — Runs scenes sequentially from initial (or inherited) state, evaluating:
   - `on step` laws after **every** statement inside a scene,
   - `on scene` laws (the default) at the end of **each** scene,
   - `on series` temporal obligations at `--finale`.

The compiled output feeds three downstream tools without re-parsing prose:
- `kanon state` — Markdown writer dossiers & `kanon.state.v1` JSON checkpoints.
- `kanon export` — Deterministic `.fountain` screenplay export (0 tokens).
- `kanon audit` / `kanon verify-source` — Optional Layer 2 semantic checks via Gemini.

---

## 2. Types & Expressions

| Category | Types |
| :--- | :--- |
| **Primitives** | `Bool`, `Int`, `Float`, `String` |
| **Entities** | `Location`, `Character`, `Item`, `Fact`, `Persona`, `Epistemic` |
| **Traits** | Any declared `trait` name (assignable to its target entity type) |
| **Optionals** | `T?`, `null`, optional chaining (`?.`) |
| **Maps** | `Map<Fact, Epistemic>` (`character.knowledge[Fact]`) |

### Operators (lowest to highest precedence)

- **Logical implication:** `implies` (lowest precedence, right-associative, short-circuiting)
- **Boolean:** `||`, `&&`, `!`
- **Comparisons:** `==`, `!=`, `<`, `<=`, `>`, `>=`
- **Arithmetic:** `+`, `-`, `*`, `/` (`Int` division truncates toward zero; division by zero and numeric overflow are hard errors)
- **Previous snapshot (inside laws):** `prev.world.<var>`, `prev.<Entity>.<field>` (e.g. `!prev.world.alarm_active && world.alarm_active`)
- **Quantifiers:** `forall x: T where <cond> => <expr>`, `exists x: T where <cond> => <expr>`, `count x: T where <cond>`
- **Temporal operators:** `once(<expr>)`, `eventually(<expr>)`, `within(<N>, <expr>)`

---

## 3. Declarations

### Modules & Continuity

```kanon
import "bible/headers.knh"       // optional forward declarations (`declare ...`)
import "bible/world.kn"
import "bible/characters/*.kn"   // glob & directory imports ("bible/facts/")
continues "ep01.kn"              // or continues "checkpoints/ep01.kanon-state.json"
```

- `import` pulls declarations from shared bible modules (cannot contain scenes). Supports single files, globs (`*`, `**`, `?`), and trailing-slash directory imports (`"bible/characters/"`). Cycle-safe.
- `declare` defines C-style forward stubs (`.knh` headers) for `location`, `fact`, `character`, and `item`. Stubs are deduplicated and automatically superseded when a full definition is linked.
- `extend` splits a single `location`, `fact`, `character`, or `item` across multiple files (e.g. `extend character Elena { state { knowledge = { VaultCode: Knows } } }`).
- `continues` inherits the compiled end state of a previous episode `.kn` file or a `kanon.state.v1` checkpoint. At most one `continues` per file.

### Locations

```kanon
location Vault
location Office {
  adjacent = [Vault]
  monitors = [Vault]           // visibility/surveillance links
}

ephemeral location DreamHall   // temporary episode-only location
```

If any living character ends an episode inside an `ephemeral location`, `kanon check` emits `EphemeralLocationOccupiedWarning` (promoted to an error with `--strict` or `--finale`).

### Facts

```kanon
fact VaultCode {
  truth = true
  public = false               // known publicly if true
  common = false               // common knowledge across characters
  known_by = [Elena, Security] // characters or traits that start knowing this fact
  keywords = ["code", "cipher"]
  description = "The vault uses a rotating six-digit cipher."
}

event fact AlarmTripped {      // observable in-world event
  truth = world.alarm_active
}
```

- `truth` can be a literal boolean **or** a derived expression.
- When a derived fact's truth flips, any character who held `Knows` is automatically degraded to `Believes`.

### Traits & Predicates

```kanon
trait Investigator for character {
  const badge: String = ""
  var fatigue: Int = 0
  knowledge = { ProtocolManual: Knows }
}

pred CoLocated(a: Character, b: Character) =
  a.location != null && a.location == b.location
```

Traits accept `for character`, `for item`, or no target (`any`), and support `const` fields, `var` fields, and initial `knowledge` maps.

### Characters & Personas

```kanon
character Elena: Investigator {
  name = "Elena Vance"
  bio  = "Methodical archivist who protects the foundation's records."
  arc  = "From cautious observer to whistleblower."
  goal = "Recover the ledger before dawn."
  const clearance: Int = 3
  state {
    alive    = true
    location = Office
    knowledge = {
      VaultCode: Knows
    }
    var alert: Int = 1
  }
}

persona NightCourier of Elena {
  name   = "Night Courier"
  bio    = "Anonymous mask worn during extractions."
  secret = ElenaIsNightCourier
}
```

Personas mask a character's civil identity in `dialogue`, `observe`, and audit contexts until `unmask` is executed.

### Items & World State

```kanon
item Ledger {
  name      = "Foundation Ledger"
  owner     = Elena            // or null
  container = null             // nest inside another item
  location  = null             // used for unowned world items
  secret    = false            // bool or a Fact identifier
  keywords  = ["ledger", "book"]
}

world {
  var alarm_active: Bool = false
  var vault_opened: Bool = false
}
```

### Laws & Axioms

```kanon
law VaultTriggersAlarm on scene {
  rule = (!prev.world.vault_opened && world.vault_opened) implies world.alarm_active
  description = "Opening the vault normally trips the silent alarm."
}

law MaskNeverDroppedWithWitness on step {
  rule = (prev.Elena.persona == NightCourier && Elena.persona == null)
    implies !exists w: Character => w != Elena && w.alive && w.location == Elena.location
  description = "Unmasking in front of a witness breaks secret identity rules immediately."
}

axiom DeadStayDead {
  rule = forall c: Character where prev.c.alive == false => c.alive == false
  description = "Cannot be overridden."
}
```

- Scope syntax: `on step | scene | series` in the header, or `scope = step | scene | series` inside the body. Default is `scene`.
- `prev.*` is supported in both `step` and `scene` laws (and safely suppressed during `rewind` rollbacks).
- `law` can be intentionally suspended with `override`; `axiom` **cannot** be overridden (`CannotOverrideAxiomError`).
- `series` obligations stay open across episodes until fulfilled or closed by `--finale` (`PendingSeriesObligation`).

- **Clock & Travel Time:** Scenes support `at_time "HH:MM"` (or `"D2 09:30"`), `duration 20m` (`m`/`h`/`d`), `after "SceneA" [+ 10m]`, and `concurrent with "SceneA"` (3-way fork/join merge emitting `ConcurrentMutationConflictError` on conflicting writes). Locations accept weighted `travel = { OtherLoc: 25m }` edges; shortest paths are computed with Dijkstra to enforce `ImpossibleTravel` (overridable) and `UbiquityError` across overlapping scenes. `within(30m, <expr>)` evaluates duration-based temporal laws alongside scene-step `within(N, <expr>)`.

### Relations, Factions & Resources (v0.8.5+)

```kanon
relation Trust {
  type = Int
  default = 0
  symmetric = false
  initial = { (Elena, Marcus): 2 }
}

faction Watch {
  members = [Elena]
  description = "Night shift observers."
}

resource Credits {
  default = 0
  min = 0
  initial = { Elena: 100 }
}
```

- Read in expressions/laws with `Trust(Elena, Marcus)`, `in_faction(Elena, Watch)`, and `Credits(Elena)` (plus `prev.Trust(...)`, `prev.in_faction(...)`, `prev.Credits(...)`).
- Mutate inside scenes with `set Trust(Elena, Marcus) = 5`, `join Marcus Watch`, `leave Elena Watch`, `transfer 25 Credits from Elena to Marcus [override because "..."]`, `consume 10 Credits from Elena`, and `grant 50 Credits to Marcus`.

### Scenes, Timelines & `@source` Anchors

```kanon
scene "Midnight_Handoff" @source L12-L48 {
  // ...
}

flashback scene "Vault_Blueprint" from initial at Office with [Elena] @source L50-L72 {
  // Isolated timeline branch — does not corrupt the main timeline
}

flashforward scene "Dawn_Aftermath" from initial at Vault with [Elena] {
  // ...
}

recount scene "Witness_Version" by Marcus {
  // Subjective witness account — isolated from main canon.
  // Compiler emits a structured diff of every divergence from objective canon.
}
```

`@source L<start>-L<end>` (or `@source L<line>`) links a scene to exact 1-based line numbers in a `.md` or `.fountain` source file for `kanon verify-source`.

### Optional `@shot` Storyboard Annotations (v0.10.0+)

```kanon
@shot close_up on Elena angle "low" mood "tense" note "Monitor glow on visor"
action Elena: "Checks the rotating cipher."
```

`@shot <shotType> [on <Target>] [angle "..."] [mood "..."] [note "..."]` attaches deterministic visual direction metadata to any scene statement for `kanon storyboard`. Target existence is type-checked (`Character`, `Persona`, `Item`, or `Location`), without changing continuity semantics.

---

## 4. Epistemic Model

Every character has a `knowledge` map defaulting to `Unaware` for any fact not explicitly set.

| State | Meaning | Truth Constraint |
| :--- | :--- | :--- |
| `Unaware` | Has no knowledge of the fact | Any |
| `Suspects` | Suspects it may be true | Any |
| `Believes` | Believes it is true (may be wrong) | Any |
| `Disbelieves` | Rejects it | Any |
| `Knows` | Verified knowledge of a true fact | Requires `truth == true` (`EpistemicError` otherwise) |
| `KnowsFalse` | Verified knowledge of a false fact | Requires `truth == false` (`EpistemicError` otherwise) |

Map equality uses `Unaware` normalization: an absent key equals an explicit `Unaware` entry.

### 2nd-Order Theory of Mind (v0.9.0+)

Model what one character **thinks another character knows or believes** (bluffs, misunderstandings, double-crosses):

- Declare initial 2nd-order beliefs inside `character <Id> { state { beliefs = { Target: { Fact: State } } } }`.
- Query in expressions and laws (including `prev.*` and quantifiers): `Alice.thinks(Bob.knowledge[Secret])` (defaults to `Unaware`).
- Update beliefs inside scenes:
  - `infer <Observer> <Target>.knowledge[<Fact>] as <State> [via "<evidence>"]` — updates only the observer's mental model (can be mistaken).
  - `deceive <Deceiver> <Target> about <Fact> as <State> [via "<channel>"] [override because "..."]` — updates both `Target.knowledge[Fact]` and `Deceiver`'s 2nd-order belief (enforces `EpistemicError` and `NoTelepathicKnowledge` when remote without `via`).

---

## 5. Scene Commands Cheat-Sheet

| Command | Syntax | Behavior |
| :--- | :--- | :--- |
| **Precondition** | `requires <expr>` | Fails with `RequiresFailedError` if false. |
| **Mutate state** | `set <obj>.<field> = <expr> [by <Actor>]` | Updates `world`, character, or item `var` fields. |
| **Batch mutate** | `set [A, B].<field> = <expr> [by <Actor>]` | Applies the same update across multiple entities. |
| **Move** | `move <Char \| [C1, C2]> to <Loc \| null>` | Moves characters (and coupled `attached_to` entities via BFS). Rejects moving an attached character solo without `detach`. |
| **Attach / Detach** | `attach <E \| [E1, E2]> to <Host>` / `detach <E \| [E1, E2]>` | Couples or uncouples entities so they travel with `<Host>` (persona-aware). |
| **Transfer** | `transfer <Item> to <Char \| Item \| null> [override because "..."]` | Transfers ownership or nests inside a container (`PhysicalTransfer` checked). |
| **Destroy** | `destroy <Item> [by <Actor>]` | Marks item destroyed; releases contained items to its previous location. |
| **Learn** | `learn <Char> <Fact> as <State> [from <Source> [via "<ch>"]] [override because "..."]` | Epistemic update with provenance (`NoTelepathicKnowledge` checked). |
| **Observe** | `observe <Char> <Fact> [as <State>] [of <Target>] [via "<evidence>"]` | Direct in-scene discovery (`via` required without `of`; secrets require `of <Target>` for spatial proximity). |
| **Forget** | `forget <C \| [C1, C2]> <Fact \| [F1, ...] \| all [except ...]> [by <Actor>]` | Clears or downgrades knowledge (memory wipes, cover-ups). |
| **Broadcast** | `broadcast <Fact> [by <Actor>] [to all \| to [L1, L2]]` | Publishes a true fact globally or to specific locations. |
| **Assume / Unmask** | `assume <Char> as <Persona>` / `unmask <Char>` | Switches into or drops a masked persona. |
| **Checkpoint / Rewind** | `checkpoint <Label>` / `rewind <Label> [keeping knowledge of all \| [C1, ...]]` | Snapshots and restores world state (time loops, resets). |
| **Override** | `override [permanent] <Law> because "<reason>"` | Suspends a `law` intentionally and queues the reason for semantic audit. |
| **Setup / Payoff** | `setup <Id> "<desc>" [involving [...]]` / `payoff <Id>` | Tracks Chekhov's-gun obligations across scenes & checkpoints (errors under `--finale`/`--strict` if unresolved). |
| **Allow** | `allow <category> because "<reason>"` | Waives a soft audit finding in the scene (`idiot_plot`, `unexplained_arrival`, `convenient_coincidence`, `unexplained_shift`, `ooc`). |
| **Action** | `action [<Actor>:] "<text>"` | Logs non-dialogue narrative beats into the execution timeline and Fountain export. |
| **Dialogue** | `dialogue <Speaker> [through <Vessel \| "<ch>">]: "<line>"` | Enforces living speaker (`DeadSpeakerError`); audits mediated lines under the **real** speaker. |

---

## 6. Built-In Safety Checks & Escape Hatches

- **Physical & Spatial:** `PhysicalTransfer` (cannot teleport items or resources between distant characters), `ImpossibleTravelError` (`override ImpossibleTravel`), `UbiquityError`, `ConcurrentMutationConflictError`, `InsufficientResourceError`, `RemoteItemMutationError`, `CyclicItemContainerError`, `AttachedCharacterMoveError`, `DestroyedItemError`, `EphemeralLocationOccupiedWarning`.
- **Epistemic:** `NoTelepathicKnowledge` (requires `from <Source>` or `observe`), `MissingObservationEvidenceError` (`observe` without `of` requires `via`), `SecretObservationRequiresTargetError`, `BroadcastFalseFactError`, `SelfSourceLearnError`, `EpistemicError`.
- **Agency & Safety:** `DeadSpeakerError`, `DeadActorError`, `DeadLearnerError`, `DeadAssumeError`, `MaskedSpeakerError`, `DivisionByZeroError`, `NumericOverflowError`, `NullableAccessError`.

### Choosing the Right Construct

| Situation | Use |
| :--- | :--- |
| Character discovers a visible clue in the room | `observe Char Fact of Item` or `observe Char Fact via "saw smoke"` |
| Character learns from another character | `learn Char Fact as Knows from Source [via "phone"]` |
| Character already knew it before episode 1 | `known_by = [...]` on `fact`, or `knowledge = { ... }` on `trait`/`character` |
| Deliberate, story-justified rule exception | `override [permanent] Law because "..."` |
| Unbreakable universe rule | `axiom` |
| Intentional soft-audit exception (e.g. comic moment) | `allow <category> because "..."` |
