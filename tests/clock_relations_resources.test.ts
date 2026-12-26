import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  compileKanon,
  getLspCompletions,
  getLspHover,
  parseStateCheckpoint,
  serializeStateCheckpoint,
} from "../dist/core/compiler.js";

function compile(source: string, file = "test.kn", options?: { finale?: boolean; initialState?: ReturnType<typeof parseStateCheckpoint> }) {
  return compileKanon(source, file, options);
}

describe("Clock, Dijkstra travel, and concurrency (v0.8.5)", () => {
  it("computes shortest weighted travel path via Dijkstra and enforces ImpossibleTravel", () => {
    const base = `
      location Harbor {
        travel = { Station: 10m }
      }
      location Station {
        travel = { Citadel: 15m }
      }
      location Citadel {
        travel = { Harbor: 60m }
      }
      character Nara {
        state { alive = true, location = Harbor }
      }
    `;

    // Direct Harbor->Citadel is 60m, but Harbor->Station->Citadel is 25m!
    const ok = compile(`${base}
      scene "Departure" at_time "10:00" duration 10m {
        action Nara: "Leaves harbor."
      }
      scene "Arrival" at_time "10:35" duration 5m {
        move Nara to Citadel
      }
    `);
    assert.deepEqual(ok.diagnostics.filter((d) => d.severity === "error"), []);

    const tooFast = compile(`${base}
      scene "Departure" at_time "10:00" duration 10m {
        action Nara: "Leaves harbor."
      }
      scene "Arrival" at_time "10:30" duration 5m {
        move Nara to Citadel
      }
    `);
    const travelErr = tooFast.diagnostics.find((d) => d.code === "ImpossibleTravelError");
    assert.ok(travelErr, "Expected ImpossibleTravelError when elapsed (20m) < Dijkstra shortest (25m)");
    assert.match(travelErr.message, /25m/);

    const overridden = compile(`${base}
      scene "Departure" at_time "10:00" duration 10m {
        action Nara: "Leaves harbor."
      }
      scene "Arrival" at_time "10:30" duration 5m {
        override ImpossibleTravel because "Nara took an emergency helicopter."
        move Nara to Citadel
      }
    `);
    assert.deepEqual(overridden.diagnostics.filter((d) => d.severity === "error"), []);
  });

  it("detects UbiquityError on overlapping timed scenes", () => {
    const res = compile(`
      location North
      location South
      character Sol { state { alive = true, location = North } }
      scene "A" at_time "14:00" duration 30m {
        action Sol: "Patrols north wing."
      }
      scene "B" at_time "14:15" duration 30m {
        move Sol to South
      }
    `);
    assert.ok(res.diagnostics.some((d) => d.code === "UbiquityError"));
  });

  it("supports concurrent with fork/join clean merge, prev.* base scoping, and conflict detection", () => {
    const clean = compile(`
      location Alpha
      location Beta
      character Mira { state { alive = true, location = Alpha } }
      character Orin { state { alive = true, location = Beta } }
      world {
        var flag_a: Bool = false
        var flag_b: Bool = false
      }
      law NoJumpInB on scene {
        rule = !prev.world.flag_a || world.flag_a
      }
      scene "BranchA" at_time "09:00" duration 20m {
        set world.flag_a = true
      }
      scene "BranchB" concurrent with "BranchA" {
        requires !world.flag_a
        set world.flag_b = true
      }
    `);
    assert.deepEqual(clean.diagnostics.filter((d) => d.severity === "error"), []);
    const mergedSnap = clean.snapshots[clean.snapshots.length - 1]!;
    assert.equal(mergedSnap.world.flag_a, true);
    assert.equal(mergedSnap.world.flag_b, true);

    const conflict = compile(`
      world { var code: Int = 0 }
      scene "A" at_time "09:00" duration 15m {
        set world.code = 1
      }
      scene "B" concurrent with "A" {
        set world.code = 2
      }
    `);
    assert.ok(conflict.diagnostics.some((d) => d.code === "ConcurrentMutationConflictError"));

    const ubiq = compile(`
      location Hall
      location Roof
      character Mira { state { alive = true, location = Hall } }
      scene "A" at_time "09:00" duration 15m {
        action Mira: "Stays in hall."
      }
      scene "B" concurrent with "A" {
        move Mira to Roof
      }
    `);
    assert.ok(ubiq.diagnostics.some((d) => d.code === "UbiquityError"));
  });

  it("accumulates 3 simultaneous branches onto S_base and checks ubiquity across all siblings", () => {
    const threeWay = compile(`
      world {
        var flag_a: Bool = false
        var flag_b: Bool = false
        var flag_c: Bool = false
      }
      scene "A" at_time "10:00" duration 20m {
        set world.flag_a = true
      }
      scene "B" concurrent with "A" {
        set world.flag_b = true
      }
      scene "C" concurrent with "A" {
        set world.flag_c = true
      }
    `);
    assert.deepEqual(threeWay.diagnostics.filter((d) => d.severity === "error"), []);
    const mergedSnap = threeWay.snapshots[threeWay.snapshots.length - 1]!;
    assert.equal(mergedSnap.world.flag_a, true);
    assert.equal(mergedSnap.world.flag_b, true);
    assert.equal(mergedSnap.world.flag_c, true);

    // Without at_time, C must still be checked for ubiquity against sibling B (not only anchor A)
    const siblingUbiq = compile(`
      location Deck
      location Lab
      location Vault
      character Pilot { state { alive = true, location = Deck } }
      character Medic { state { alive = true, location = Deck } }
      scene "A" {
        action Pilot: "Checks console."
      }
      scene "B" concurrent with "A" {
        move Medic to Lab
      }
      scene "C" concurrent with "A" {
        move Medic to Vault
      }
    `);
    assert.ok(
      siblingUbiq.diagnostics.some(
        (d) => d.code === "UbiquityError" && d.message.includes('"B"') && d.message.includes('"C"'),
      ),
      "Expected UbiquityError between sibling concurrent scenes B and C",
    );
  });

  it("flags ConcurrentMutationConflictError when concurrent scenes spend the same character resource, and merges disjoint characters", () => {
    const sameChar = compile(`
      character Nora { state { alive = true } }
      resource Battery { default = 0, min = 0, initial = { Nora: 10 } }
      scene "A" at_time "11:00" duration 10m {
        consume 3 Battery from Nora
      }
      scene "B" concurrent with "A" {
        consume 4 Battery from Nora
      }
    `);
    assert.ok(sameChar.diagnostics.some((d) => d.code === "ConcurrentMutationConflictError"));

    const disjointChars = compile(`
      character Nora { state { alive = true } }
      character Eli { state { alive = true } }
      resource Battery { default = 0, min = 0, initial = { Nora: 10, Eli: 10 } }
      scene "A" at_time "11:00" duration 10m {
        consume 3 Battery from Nora
      }
      scene "B" concurrent with "A" {
        consume 4 Battery from Eli
      }
    `);
    assert.deepEqual(disjointChars.diagnostics.filter((d) => d.severity === "error"), []);
    const mergedSnap = disjointChars.snapshots[disjointChars.snapshots.length - 1]!;
    assert.equal(mergedSnap.resources?.Battery?.Nora, 7);
    assert.equal(mergedSnap.resources?.Battery?.Eli, 6);
  });

  it("supports duration-based within(30m, ...) temporal laws", () => {
    const makeScript = (gap: string) => `
      world { var signal: Bool = false, var ack: Bool = false }
      law SignalAcked on series {
        rule = world.signal implies within(30m, world.ack)
      }
      scene "Send" at_time "12:00" duration 5m {
        set world.signal = true
      }
      scene "Ack" after "Send" + ${gap} duration 5m {
        set world.ack = true
      }
    `;
    const pass = compile(makeScript("15m"), "pass.kn", { finale: true });
    assert.deepEqual(pass.diagnostics.filter((d) => d.severity === "error"), []);

    const fail = compile(makeScript("45m"), "fail.kn", { finale: true });
    assert.ok(fail.diagnostics.some((d) => d.code === "LawViolationError"));
  });
});

describe("Relations, factions, and fungible resources (v0.8.5)", () => {
  it("models directed and symmetric relations with prev.* in laws", () => {
    const res = compile(`
      character Tala { state { alive = true } }
      character Vex { state { alive = true } }
      relation Trust {
        type = Int
        default = 0
        symmetric = false
        initial = { (Tala, Vex): 3 }
      }
      relation Pact {
        type = Bool
        default = false
        symmetric = true
      }
      law TrustStep on scene {
        rule = Trust(Tala, Vex) >= prev.Trust(Tala, Vex)
      }
      scene "Alliance" {
        requires Trust(Tala, Vex) == 3
        requires Trust(Vex, Tala) == 0
        set Trust(Tala, Vex) = 5
        set Pact(Tala, Vex) = true
        requires Pact(Vex, Tala)
      }
    `);
    assert.deepEqual(res.diagnostics.filter((d) => d.severity === "error"), []);
  });

  it("models factions with in_faction, join, leave, and prev.in_faction", () => {
    const res = compile(`
      character Kai { state { alive = true } }
      character Lin { state { alive = true } }
      faction Guild {
        members = [Kai]
        description = "Archivists guild."
      }
      law GuildCheck on scene {
        rule = prev.in_faction(Kai, Guild) implies true
      }
      scene "Switch" {
        requires in_faction(Kai, Guild)
        requires !in_faction(Lin, Guild)
        join Lin Guild
        leave Kai Guild
        requires in_faction(Lin, Guild)
        requires !in_faction(Kai, Guild)
      }
    `);
    assert.deepEqual(res.diagnostics.filter((d) => d.severity === "error"), []);
  });

  it("models resources with transfer, consume, grant, InsufficientResourceError, and PhysicalTransfer", () => {
    const ok = compile(`
      location Market
      location Tower
      character Mara { state { alive = true, location = Market } }
      character Juno { state { alive = true, location = Market } }
      resource Coin {
        default = 0
        min = 0
        initial = { Mara: 50 }
      }
      law CoinDelta on scene {
        rule = Coin(Mara) <= prev.Coin(Mara)
      }
      scene "Trade" {
        transfer 20 Coin from Mara to Juno
        consume 10 Coin from Mara
        grant 5 Coin to Juno
        requires Coin(Mara) == 20
        requires Coin(Juno) == 25
      }
      scene "Wire" {
        move Juno to Tower
        transfer 5 Coin from Mara to Juno override because "Wired via courier drone."
        requires Coin(Mara) == 15
        requires Coin(Juno) == 30
      }
    `);
    assert.deepEqual(ok.diagnostics.filter((d) => d.severity === "error"), []);

    const overdraw = compile(`
      character Mara { state { alive = true } }
      resource Coin { default = 0, min = 0, initial = { Mara: 5 } }
      scene "Overspend" {
        consume 10 Coin from Mara
      }
    `);
    assert.ok(overdraw.diagnostics.some((d) => d.code === "InsufficientResourceError"));

    const remote = compile(`
      location A
      location B
      character Mara { state { alive = true, location = A } }
      character Juno { state { alive = true, location = B } }
      resource Coin { default = 0, min = 0, initial = { Mara: 20 } }
      scene "Remote" {
        transfer 5 Coin from Mara to Juno
      }
    `);
    assert.ok(remote.diagnostics.some((d) => d.code === "LawViolationError"));
  });

  it("round-trips clockMinutes, relations, factions, and resources through state checkpoints", () => {
    const src = `
      character A { state { alive = true } }
      character B { state { alive = true } }
      relation Bond { type = Int, default = 0, symmetric = true, initial = { (A, B): 4 } }
      faction Crew { members = [A] }
      resource Fuel { default = 0, min = 0, initial = { A: 30 } }
      scene "S1" at_time "08:00" duration 20m {
        join B Crew
        consume 5 Fuel from A
      }
    `;
    const r1 = compile(src, "ep1.kn");
    assert.deepEqual(r1.diagnostics.filter((d) => d.severity === "error"), []);
    const cp = r1.finalState!;
    assert.equal(cp.snapshot.clockMinutes, 500);
    const parsed = parseStateCheckpoint(serializeStateCheckpoint(cp));
    assert.equal(parsed.snapshot.clockMinutes, 500);
    assert.deepEqual(parsed.snapshot.factions?.Crew, ["A", "B"]);
    assert.equal(parsed.snapshot.resources?.Fuel?.A, 25);
    assert.equal(parsed.snapshot.relations?.Bond?.["B->A"], 4);

    const r2 = compile(
      `
        character A { state { alive = true } }
        character B { state { alive = true } }
        relation Bond { type = Int, default = 0, symmetric = true }
        faction Crew { members = [] }
        resource Fuel { default = 0, min = 0 }
        scene "S2" {
          requires in_faction(B, Crew)
          requires Fuel(A) == 25
          requires Bond(A, B) == 4
        }
      `,
      "ep2.kn",
      { initialState: parsed },
    );
    assert.deepEqual(r2.diagnostics.filter((d) => d.severity === "error"), []);
  });

  it("exposes LSP completion and hover for relation, faction, and resource", () => {
    const src = `character A { state { alive = true } }
character B { state { alive = true } }
relation Trust { type = Int, default = 0, initial = { (A, B): 2 } }
faction Order { members = [A] }
resource Gold { default = 0, min = 0, initial = { A: 10 } }
scene "S" {
  requires in_faction(A, Order)
}`;
    const res = compile(src, "lsp.kn");
    const completions = getLspCompletions(src, res, { line: 0, character: 0 });
    assert.ok(completions.some((c) => c.label === "relation"));
    assert.ok(completions.some((c) => c.label === "faction"));
    assert.ok(completions.some((c) => c.label === "resource"));

    const relHover = getLspHover(src, res, { line: 2, character: 10 });
    assert.ok(relHover?.contents.value.includes("relation Trust"));
    const facHover = getLspHover(src, res, { line: 3, character: 9 });
    assert.ok(facHover?.contents.value.includes("faction Order"));
    const resHover = getLspHover(src, res, { line: 4, character: 10 });
    assert.ok(resHover?.contents.value.includes("resource Gold"));
  });
});
