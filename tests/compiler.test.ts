import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import {
  compileKanon,
  parseStateCheckpoint,
  serializeStateCheckpoint,
} from "../dist/core/compiler.js";

const CORE_DIR = resolve("src/core");

describe("Kanon Compiler & Runtime", () => {
  it("keeps src/core/ strictly pure (no node:*, fs, path, or fetch)", () => {
    const forbidden = [
      /from\s+["']node:/,
      /require\s*\(\s*["']node:/,
      /from\s+["'](?:fs|path|crypto|os|child_process)["']/,
      /\bfetch\s*\(/,
    ];
    const collectTs = (dir: string): string[] => {
      const out: string[] = [];
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) out.push(...collectTs(full));
        else if (entry.isFile() && entry.name.endsWith(".ts")) out.push(full);
      }
      return out;
    };
    const files = collectTs(CORE_DIR);
    assert.ok(files.length >= 10, "Expected modular TypeScript files in src/core");
    for (const fullPath of files) {
      const content = readFileSync(fullPath, "utf8");
      for (const re of forbidden) {
        assert.equal(
          re.test(content),
          false,
          `Purity violation in ${fullPath}: matched ${re}`,
        );
      }
    }
  });

  it("supports Unicode identifiers, right-associative implies, and Int division safety", () => {
    const ok = compileKanon(
      `
      location Café
      character Sônia {
        state {
          alive = true
          location = Café
          var pontos: Int = 7
        }
      }
      world {
        var alerta: Bool = false
      }
      law LogicOrder on scene {
        // Right-associative: false implies (true implies false) === true
        rule = false implies true implies false
      }
      scene "Ação_1" {
        set Sônia.pontos = Sônia.pontos / 2
        requires Sônia.pontos == 3
        // Short-circuit: division by zero is never evaluated
        requires false implies (10 / 0 == 1)
        dialogue Sônia: "Tudo certo por aqui."
      }
      `,
      "basics.kn",
    );
    assert.equal(ok.ok, true, JSON.stringify(ok.diagnostics));

    const divZero = compileKanon(
      `
      world { var n: Int = 0 }
      scene "Boom" {
        set world.n = 10 / 0
      }
      `,
      "div_zero.kn",
    );
    assert.equal(divZero.ok, false);
    assert.ok(divZero.diagnostics.some((d) => d.code === "DivisionByZeroError"));

    const overflow = compileKanon(
      `
      world { var big: Float = 1000000000000.0 }
      scene "Overflow" {
        set world.big = world.big * world.big
        set world.big = world.big * world.big
        set world.big = world.big * world.big
        set world.big = world.big * world.big
        set world.big = world.big * world.big
        set world.big = world.big * world.big
      }
      `,
      "overflow.kn",
    );
    assert.equal(overflow.ok, false);
    assert.ok(overflow.diagnostics.some((d) => d.code === "NumericOverflowError"));
  });

  it("enforces static null-safety, immutability, and prototype-pollution isolation", () => {
    const immut = compileKanon(
      `
      character Robin {
        const badge: Int = 42
        state { alive = true }
      }
      scene "MutateConst" {
        set Robin.badge = 99
      }
      `,
      "immut.kn",
    );
    assert.equal(immut.ok, false);
    assert.ok(immut.diagnostics.some((d) => d.code === "ImmutableFieldError"));

    const narrow = compileKanon(
      `
      location Dock
      character Robin {
        state { alive = true, location = Dock }
      }
      item Crate {
        owner = null
        location = Dock
      }
      scene "SafeNull" {
        requires Crate.owner == null || Crate.owner?.alive == true
      }
      `,
      "narrow.kn",
    );
    assert.equal(narrow.ok, true, JSON.stringify(narrow.diagnostics));

    const protoSafe = compileKanon(
      `
      location constructor
      fact toString { truth = true }
      character __proto__ {
        state {
          alive = true
          location = constructor
          knowledge = { toString: Knows }
        }
      }
      scene "ProtoTest" {
        requires __proto__.knowledge[toString] == Knows
        dialogue __proto__: "Still isolated."
      }
      `,
      "proto.kn",
    );
    assert.equal(protoSafe.ok, true, JSON.stringify(protoSafe.diagnostics));
  });

  it("enforces epistemic truth checks, derived-fact degradation, observe, known_by, broadcast, and forget", () => {
    const badKnows = compileKanon(
      `
      fact Rumor { truth = false }
      character Alex {
        state {
          alive = true
          knowledge = { Rumor: Knows }
        }
      }
      `,
      "bad_knows.kn",
    );
    assert.equal(badKnows.ok, false);
    assert.ok(badKnows.diagnostics.some((d) => d.code === "EpistemicError"));

    const missingEvidence = compileKanon(
      `
      location Room
      fact Clue { truth = true }
      character Alex { state { alive = true, location = Room } }
      scene "NoEvidence" {
        observe Alex Clue
      }
      `,
      "no_ev.kn",
    );
    assert.equal(missingEvidence.ok, false);
    assert.ok(
      missingEvidence.diagnostics.some((d) => d.code === "MissingObservationEvidenceError"),
    );

    const secretNeedsTarget = compileKanon(
      `
      location Room
      fact HiddenStamp { truth = true }
      item Folder { owner = null, location = Room, secret = HiddenStamp }
      character Alex { state { alive = true, location = Room } }
      scene "SecretNoTarget" {
        observe Alex HiddenStamp via "glanced across the room"
      }
      `,
      "sec_no_target.kn",
    );
    assert.equal(secretNeedsTarget.ok, false);
    assert.ok(
      secretNeedsTarget.diagnostics.some((d) => d.code === "SecretObservationRequiresTargetError"),
    );

    const epistemicFlow = compileKanon(
      `
      location Room
      location Hall { adjacent = [Room] }
      trait Analyst for character {
        knowledge = { Protocol: Knows }
      }
      fact Protocol { truth = true }
      fact PreBriefed { truth = true, known_by = [Analyst] }
      fact GateOpen { truth = world.gate_open }
      world { var gate_open: Bool = true }
      character Alex: Analyst { state { alive = true, location = Room } }
      character Sam { state { alive = true, location = Hall } }
      scene "Lifecycle" {
        requires Alex.knowledge[Protocol] == Knows
        requires Alex.knowledge[PreBriefed] == Knows
        observe Alex GateOpen via "saw green indicator light"
        requires Alex.knowledge[GateOpen] == Knows
        learn Sam GateOpen as Knows from Alex via "radio"
        requires Sam.knowledge[GateOpen] == Knows
        set world.gate_open = false by Alex
        // Actor gets causal self-knowledge; non-actor degrades Knows -> Believes
        requires Alex.knowledge[GateOpen] == KnowsFalse
        requires Sam.knowledge[GateOpen] == Believes
        broadcast Protocol by Alex to all
        requires Sam.knowledge[Protocol] == Knows
        forget Sam Protocol
        requires Sam.knowledge[Protocol] == Unaware
      }
      `,
      "epistemic_flow.kn",
    );
    assert.equal(epistemicFlow.ok, true, JSON.stringify(epistemicFlow.diagnostics));
  });

  it("enforces physical transfer, attach/detach, destroy, ephemeral locations, persona on-step laws, axioms, and overrides", () => {
    const distantTransfer = compileKanon(
      `
      location North
      location South
      character A { state { alive = true, location = North } }
      character B { state { alive = true, location = South } }
      item Compass { owner = A }
      scene "Teleport" {
        transfer Compass to B
      }
      `,
      "teleport.kn",
    );
    assert.equal(distantTransfer.ok, false);
    assert.ok(distantTransfer.diagnostics.some((d) => d.code === "LawViolationError"));

    const soloAttachedMove = compileKanon(
      `
      location Lobby
      location Roof
      character Host { state { alive = true, location = Lobby } }
      character Passenger { state { alive = true, location = Lobby } }
      scene "BadMove" {
        attach Passenger to Host
        move Passenger to Roof
      }
      `,
      "bad_attach.kn",
    );
    assert.equal(soloAttachedMove.ok, false);
    assert.ok(soloAttachedMove.diagnostics.some((d) => d.code === "AttachedCharacterMoveError"));

    const goodAttachDestroy = compileKanon(
      `
      location Lobby
      location Roof
      ephemeral location Elevator
      character Host { state { alive = true, location = Lobby } }
      character Passenger { state { alive = true, location = Lobby } }
      item Case { owner = null, location = Lobby }
      item Keycard { owner = null, container = Case }
      scene "CoupledAndDestroyed" {
        destroy Case by Host
        requires Keycard.container == null
        requires Keycard.location == Lobby
        attach Passenger to Host
        move Host to Elevator
        requires Passenger.location == Elevator
        move Host to Roof
        detach Passenger
      }
      `,
      "attach_destroy.kn",
    );
    assert.equal(goodAttachDestroy.ok, true, JSON.stringify(goodAttachDestroy.diagnostics));
    assert.equal(goodAttachDestroy.summary.warnings, 0);

    const occupiedEphemeral = compileKanon(
      `
      ephemeral location DreamRoom
      character Sleeper { state { alive = true, location = DreamRoom } }
      scene "Cliffhanger" {
        dialogue Sleeper: "Still here."
      }
      `,
      "eph.kn",
    );
    assert.equal(occupiedEphemeral.ok, true);
    assert.ok(
      occupiedEphemeral.diagnostics.some((d) => d.code === "EphemeralLocationOccupiedWarning"),
    );

    const occupiedStrict = compileKanon(
      `
      ephemeral location DreamRoom
      character Sleeper { state { alive = true, location = DreamRoom } }
      scene "Cliffhanger" {
        dialogue Sleeper: "Still here."
      }
      `,
      "eph.kn",
      { strict: true },
    );
    assert.equal(occupiedStrict.ok, false);

    const unmaskCaught = compileKanon(
      `
      location Square
      fact HeroSecret { truth = true }
      character Hero { state { alive = true, location = Square } }
      character Witness { state { alive = true, location = Square } }
      persona Masked of Hero { name = "Masked", secret = HeroSecret }
      law NoPublicUnmask on step {
        rule = (prev.Hero.persona == Masked && Hero.persona == null)
          implies !exists w: Character => w != Hero && w.alive && w.location == Hero.location
      }
      scene "SlipUp" {
        assume Hero as Masked
        unmask Hero
      }
      `,
      "unmask_step.kn",
    );
    assert.equal(unmaskCaught.ok, false);
    assert.ok(unmaskCaught.diagnostics.some((d) => d.code === "LawViolationError"));

    const axiomOverride = compileKanon(
      `
      axiom Unbreakable { rule = true }
      scene "TryBreak" {
        override Unbreakable because "Trying anyway."
      }
      `,
      "axiom.kn",
    );
    assert.equal(axiomOverride.ok, false);
    assert.ok(axiomOverride.diagnostics.some((d) => d.code === "CannotOverrideAxiomError"));

    const unnecessaryOverride = compileKanon(
      `
      law AlwaysTrue { rule = true }
      scene "NoNeed" {
        override AlwaysTrue because "Just testing."
      }
      `,
      "unnec.kn",
    );
    assert.equal(unnecessaryOverride.ok, true);
    assert.ok(
      unnecessaryOverride.diagnostics.some((d) => d.code === "UnnecessaryOverride"),
    );
  });

  it("handles rewind without false on-step unmask, checkpoint round-trips, and transient location reset", () => {
    const rewindSafe = compileKanon(
      `
      location Plaza
      fact Identity { truth = true }
      character Scout { state { alive = true, location = Plaza } }
      character Crowd { state { alive = true, location = Plaza } }
      persona Shadow of Scout { name = "Shadow", secret = Identity }
      law StayHidden on step {
        rule = (prev.Scout.persona == Shadow && Scout.persona == null)
          implies !exists w: Character => w != Scout && w.alive && w.location == Scout.location
      }
      scene "Reset" {
        checkpoint T0
        assume Scout as Shadow
        rewind T0 keeping knowledge of [Scout]
        requires Scout.persona == null
      }
      `,
      "rewind_ok.kn",
    );
    assert.equal(rewindSafe.ok, true, JSON.stringify(rewindSafe.diagnostics));

    const ep1 = compileKanon(
      `
      location TempAlley
      character Scout { state { alive = true, location = TempAlley } }
      scene "EndInTemp" {
        dialogue Scout: "See you next episode."
      }
      `,
      "ep1.kn",
    );
    assert.equal(ep1.ok, true);
    assert.ok(ep1.finalState);

    const serialized = serializeStateCheckpoint(ep1.finalState);
    const parsed = parseStateCheckpoint(serialized);

    const ep2 = compileKanon(
      `
      location MainBase
      character Scout { state { alive = true, location = MainBase } }
      scene "Resume" {
        requires Scout.location == null
        move Scout to MainBase
        dialogue Scout: "Back at base."
      }
      `,
      "ep2.kn",
      { initialState: parsed },
    );
    assert.equal(ep2.ok, true, JSON.stringify(ep2.diagnostics));
    assert.ok(
      ep2.diagnostics.some((d) => d.code === "TransientLocationResetWarning"),
    );
  });

  it("deduplicates unfulfilled on-series eventually() errors under --finale", () => {
    // 1. Unconditional eventually() across 3 scenes -> exactly 1 error (not 4)
    const uncond = compileKanon(
      `
      world { var sent: Bool = false }
      law MustSend on series {
        rule = eventually(world.sent)
      }
      scene "S1" {}
      scene "S2" {}
      scene "S3" {}
      `,
      "uncond_series.kn",
      { finale: true },
    );
    assert.equal(uncond.ok, false);
    const uncondErrors = uncond.diagnostics.filter((d) => d.code === "LawViolationError");
    assert.equal(uncondErrors.length, 1, JSON.stringify(uncondErrors, null, 2));

    // 2. Conditional implication across 3 scenes -> exactly 1 error (not 3)
    const condSrc = `
      world { var planted: Bool = false, var fired: Bool = false }
      law Payoff on series {
        rule = world.planted implies eventually(world.fired)
      }
      scene "S1" { set world.planted = true }
      scene "S2" {}
      scene "S3" {}
    `;
    const condFinale = compileKanon(condSrc, "cond_series.kn", { finale: true });
    assert.equal(condFinale.ok, false);
    const condErrors = condFinale.diagnostics.filter((d) => d.code === "LawViolationError");
    assert.equal(condErrors.length, 1, JSON.stringify(condErrors, null, 2));

    // 3. Carried checkpoint obligation -> exactly 1 error (not 2)
    const ep1Open = compileKanon(condSrc, "ep01_open.kn");
    assert.equal(ep1Open.ok, true, JSON.stringify(ep1Open.diagnostics));
    const cp = parseStateCheckpoint(serializeStateCheckpoint(ep1Open.finalState!));

    const ep2Finale = compileKanon(
      `
      world { var planted: Bool = false, var fired: Bool = false }
      law Payoff on series {
        rule = world.planted implies eventually(world.fired)
      }
      scene "Ep2_S1" {}
      scene "Ep2_S2" {}
      `,
      "ep02_finale.kn",
      { initialState: cp, finale: true },
    );
    assert.equal(ep2Finale.ok, false);
    const carriedErrors = ep2Finale.diagnostics.filter((d) => d.code === "LawViolationError");
    assert.equal(carriedErrors.length, 1, JSON.stringify(carriedErrors, null, 2));
  });
});
