import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  compileKanon,
  getLspCompletions,
  getLspHover,
  parseStateCheckpoint,
  serializeStateCheckpoint,
} from "../dist/core/compiler.js";

function compile(source: string, file = "tom.kn", options?: { initialState?: ReturnType<typeof parseStateCheckpoint> }) {
  return compileKanon(source, file, options);
}

describe("2nd-Order Theory of Mind (v0.9.0)", () => {
  it("models initial beliefs, thinks default to Unaware, infer, prev.thinks, and quantifiers", () => {
    const res = compile(`
      location Study
      fact KeyHidden { truth = true }
      fact VaultOpen { truth = false }
      character Vera {
        state {
          alive = true
          location = Study
          beliefs = {
            Dax: { KeyHidden: Suspects }
          }
        }
      }
      character Dax {
        state {
          alive = true
          location = Study
          knowledge = { KeyHidden: Unaware }
        }
      }
      law BeliefPreserved on scene {
        rule = prev.Vera.thinks(Dax.knowledge[KeyHidden]) == Suspects implies Vera.thinks(Dax.knowledge[KeyHidden]) != Unaware
      }
      scene "Deduction" {
        requires Vera.thinks(Dax.knowledge[KeyHidden]) == Suspects
        requires Vera.thinks(Dax.knowledge[VaultOpen]) == Unaware
        requires exists c: Character where c != Vera => Vera.thinks(c.knowledge[KeyHidden]) == Suspects
        infer Vera Dax.knowledge[KeyHidden] as Believes via "saw his glance toward the drawer"
        // Vera can be wrong about Dax! Dax is still Unaware in reality.
        requires Dax.knowledge[KeyHidden] == Unaware
        requires Vera.thinks(Dax.knowledge[KeyHidden]) == Believes
      }
    `);
    assert.deepEqual(res.diagnostics.filter((d) => d.severity === "error"), []);
  });

  it("supports deceive updating both target knowledge and deceiver beliefs, with safety checks and persona support", () => {
    const ok = compile(`
      location Pier
      location Bunker
      fact DecoyRoute { truth = false }
      fact RealCode { truth = true }
      persona Shadow of Kael { secret = RealCode }
      character Kael { state { alive = true, location = Pier, knowledge = { RealCode: Knows } } }
      character Rina { state { alive = true, location = Pier } }
      scene "Bluff" {
        assume Kael as Shadow
        deceive Shadow Rina about DecoyRoute as Believes
        requires Rina.knowledge[DecoyRoute] == Believes
        requires Kael.thinks(Rina.knowledge[DecoyRoute]) == Believes
        move Rina to Bunker
        deceive Shadow Rina about DecoyRoute as Suspects via "encrypted radio"
        requires Rina.knowledge[DecoyRoute] == Suspects
      }
    `);
    assert.deepEqual(ok.diagnostics.filter((d) => d.severity === "error"), []);

    // Cannot deceive target into Knows on a false fact
    const badTruth = compile(`
      location Pier
      fact FalseClaim { truth = false }
      character A { state { alive = true, location = Pier } }
      character B { state { alive = true, location = Pier } }
      scene "BadTruth" {
        deceive A B about FalseClaim as Knows
      }
    `);
    assert.ok(badTruth.diagnostics.some((d) => d.code === "EpistemicError"));

    // Remote deceive without via or override violates NoTelepathicKnowledge
    const remote = compile(`
      location Pier
      location Bunker
      fact Rumor { truth = false }
      character A { state { alive = true, location = Pier } }
      character B { state { alive = true, location = Bunker } }
      scene "Remote" {
        deceive A B about Rumor as Believes
      }
    `);
    assert.ok(remote.diagnostics.some((d) => d.code === "LawViolationError"));

    // Inline override permits remote deception
    const overridden = compile(`
      location Pier
      location Bunker
      fact Rumor { truth = false }
      character A { state { alive = true, location = Pier } }
      character B { state { alive = true, location = Bunker } }
      scene "RemoteOk" {
        deceive A B about Rumor as Believes override because "Planted forged dispatch prior to scene."
      }
    `);
    assert.deepEqual(overridden.diagnostics.filter((d) => d.severity === "error"), []);

    // Self-inference / self-deception rejected
    const selfErr = compile(`
      fact F { truth = true }
      character A { state { alive = true } }
      scene "Self" {
        infer A A.knowledge[F] as Knows
      }
    `);
    assert.ok(selfErr.diagnostics.some((d) => d.code === "SelfSourceLearnError"));
  });

  it("merges disjoint concurrent beliefs cleanly and flags conflicting beliefs", () => {
    const clean = compile(`
      fact F1 { truth = true }
      fact F2 { truth = true }
      character A { state { alive = true } }
      character B { state { alive = true } }
      scene "S1" at_time "08:00" duration 10m {
        infer A B.knowledge[F1] as Suspects
      }
      scene "S2" concurrent with "S1" {
        infer A B.knowledge[F2] as Believes
      }
    `);
    assert.deepEqual(clean.diagnostics.filter((d) => d.severity === "error"), []);
    const merged = clean.snapshots[clean.snapshots.length - 1]!;
    assert.equal(merged.characters.A?.beliefs?.B?.F1, "Suspects");
    assert.equal(merged.characters.A?.beliefs?.B?.F2, "Believes");

    const conflict = compile(`
      fact F1 { truth = true }
      character A { state { alive = true } }
      character B { state { alive = true } }
      scene "S1" at_time "08:00" duration 10m {
        infer A B.knowledge[F1] as Suspects
      }
      scene "S2" concurrent with "S1" {
        infer A B.knowledge[F1] as Knows
      }
    `);
    assert.ok(conflict.diagnostics.some((d) => d.code === "ConcurrentMutationConflictError"));
  });

  it("round-trips 2nd-order beliefs through state checkpoints and exposes LSP completions/hover", () => {
    const src = `fact Secret { truth = true }
character Ira { state { alive = true } }
character Neo { state { alive = true } }
scene "S1" {
  infer Ira Neo.knowledge[Secret] as Suspects via "hesitation"
}`;
    const r1 = compile(src, "ep1.kn");
    assert.deepEqual(r1.diagnostics.filter((d) => d.severity === "error"), []);
    const cp = r1.finalState!;
    const parsed = parseStateCheckpoint(serializeStateCheckpoint(cp));
    assert.equal(parsed.snapshot.characters.Ira?.beliefs?.Neo?.Secret, "Suspects");

    const r2 = compile(
      `fact Secret { truth = true }
character Ira { state { alive = true } }
character Neo { state { alive = true } }
scene "S2" {
  requires Ira.thinks(Neo.knowledge[Secret]) == Suspects
}`,
      "ep2.kn",
      { initialState: parsed },
    );
    assert.deepEqual(r2.diagnostics.filter((d) => d.severity === "error"), []);

    const completions = getLspCompletions(src, r1, { line: 4, character: 2 });
    assert.ok(completions.some((c) => c.label === "infer"));
    assert.ok(completions.some((c) => c.label === "deceive"));
    assert.ok(completions.some((c) => c.label === "thinks"));

    const hover = getLspHover(src, r1, { line: 4, character: 8 });
    assert.ok(hover?.contents.value.includes("beliefs:"));
    assert.ok(hover?.contents.value.includes("Neo.Secret: Suspects"));
  });
});
