import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { describe, it } from "node:test";
import {
  buildStoryboard,
  compileKanon,
  exportStoryGraph,
  formatKanonSource,
  formatStoryboardHtml,
  formatStoryboardJson,
  formatStoryboardMarkdown,
  InMemoryModuleResolver,
} from "../dist/core/compiler.js";
import { createFsModuleResolver } from "../dist/fs/moduleResolverFs.js";

const CLI = resolve("dist/cli.js");

function runCli(args: string[]): { status: number; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync(process.execPath, [CLI, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { status: 0, stdout, stderr: "" };
  } catch (err) {
    const e = err as { status?: number; stdout?: string; stderr?: string };
    return {
      status: e.status ?? 1,
      stdout: e.stdout ?? "",
      stderr: e.stderr ?? "",
    };
  }
}

describe("Kanon v0.10.0 — Storyboard, Graph Exporter & Formatter", () => {
  const sampleScript = `
location Lobby {
  adjacent = [Vault]
  travel = { Vault: 2m }
}
location Vault {
  adjacent = [Lobby]
  monitors = [Lobby]
  travel = { Lobby: 2m }
}
fact Code {
  truth = true
  description = "Door cipher"
}
fact MaskSecret {
  truth = true
}
world {
  var alarm: Bool = false
}
character Elena {
  name = "Elena Vance"
  state {
    alive = true
    location = Lobby
    knowledge = { Code: Knows }
  }
}
persona Shadow of Elena {
  name = "Shadow"
  secret = MaskSecret
}
character Guard {
  name = "Guard"
  state {
    alive = true
    location = Vault
  }
}
item Keycard {
  name = "Keycard"
  owner = Guard
}
scene "Entry" at_time "22:00" duration 5m {
  setup LoosePanel "Vent panel is loose"
  assume Elena as Shadow
  dialogue Shadow through "radio": "Going <in> & \\"ready\\"."
  @shot close_up on Elena angle "low" mood "tense" note "Visor reflection"
  action Shadow: "Checks the lock."
}
scene "Vault_Exchange" after "Entry" + 2m duration 8m {
  move Elena to Vault
  transfer Keycard to Elena
  unmask Elena
  dialogue Guard: "You!"
  payoff LoosePanel
}
`;

  it("records per-statement snapshots and sceneIntervals cleanly without aliasing", () => {
    const res = compileKanon(sampleScript, "board.kn", { recordSteps: true });
    assert.equal(res.ok, true, JSON.stringify(res.diagnostics));
    assert.ok(res.stepTrace && res.stepTrace.length > 0);
    assert.ok(res.sceneIntervals);
    assert.equal(res.sceneIntervals["Entry"]?.startMin, 22 * 60);
    assert.equal(res.sceneIntervals["Vault_Exchange"]?.startMin, 22 * 60 + 7);

    const moveStep = res.stepTrace.find((s) => s.stmtKind === "MoveStmt");
    assert.ok(moveStep);
    assert.equal(moveStep.snapshotBefore.characters["Elena"]?.location, "Lobby");
    assert.equal(moveStep.snapshotAfter.characters["Elena"]?.location, "Vault");
  });

  it("validates @shot targets deterministically", () => {
    const bad = compileKanon(
      `location A\ncharacter E { state { alive = true, location = A } }\nscene "S" {\n  @shot close_up on Nobody\n  action E: "Looks around."\n}`,
      "bad_shot.kn",
    );
    assert.equal(bad.ok, false);
    assert.ok(bad.diagnostics.some((d) => d.code === "UndefinedSymbolError"));
  });

  it("builds deterministic Storyboard IR, Markdown, and XSS-safe HTML/SVG", () => {
    const res = compileKanon(sampleScript, "board.kn", { recordSteps: true });
    assert.equal(res.ok, true, JSON.stringify(res.diagnostics));

    const b1 = buildStoryboard(res, { title: "Heist Test" });
    const b2 = buildStoryboard(res, { title: "Heist Test" });

    assert.equal(formatStoryboardJson(b1), formatStoryboardJson(b2));
    assert.equal(formatStoryboardMarkdown(b1), formatStoryboardMarkdown(b2));
    assert.equal(formatStoryboardHtml(b1), formatStoryboardHtml(b2));

    assert.equal(b1.schemaVersion, "kanon.storyboard.v1");
    assert.equal(b1.scenes.length, 2);

    const s1Panels = b1.scenes[0]!.panels;
    assert.equal(s1Panels[0]!.shotType, "ESTABLISHING");
    const assumePanel = s1Panels.find((p) => p.stmtKind === "AssumeStmt");
    assert.equal(assumePanel?.shotType, "REVEAL");
    assert.ok(assumePanel?.continuityTags.includes("MASKED_IDENTITY"));

    const radioPanel = s1Panels.find((p) => p.stmtKind === "DialogueStmt");
    assert.equal(radioPanel?.shotType, "SPLIT_SCREEN");
    assert.ok(radioPanel?.continuityTags.includes("MEDIATED_DIALOGUE"));
    assert.equal(radioPanel?.dialogue?.spokenAs, "Shadow");

    const annotatedPanel = s1Panels.find((p) => p.stmtKind === "ActionStmt");
    assert.equal(annotatedPanel?.shotType, "CLOSE_UP");
    assert.equal(annotatedPanel?.angle, "low");
    assert.equal(annotatedPanel?.mood, "tense");
    assert.equal(annotatedPanel?.directorNote, "Visor reflection");

    const s2Panels = b1.scenes[1]!.panels;
    const transferPanel = s2Panels.find((p) => p.stmtKind === "TransferStmt");
    assert.equal(transferPanel?.shotType, "INSERT");
    assert.ok(
      transferPanel?.presentCharacters.find((c) => c.id === "Elena")?.heldItems.includes("Keycard"),
    );

    const html = formatStoryboardHtml(b1);
    assert.ok(html.includes("<svg"));
    assert.ok(html.includes("S01-P01"));
    assert.ok(!html.includes("<in>"));
    assert.ok(html.includes("&lt;in&gt;"));
  });

  it("exports story graphs in mermaid, dot, and json for all kinds", () => {
    const res = compileKanon(sampleScript, "board.kn", { recordSteps: true });
    assert.equal(res.ok, true);

    const allMermaid = exportStoryGraph(res, { kind: "all", format: "mermaid" });
    assert.match(allMermaid, /Scene Timeline/);
    assert.match(allMermaid, /Location & Travel Graph/);
    assert.match(allMermaid, /Epistemic & Belief Graph/);
    assert.match(allMermaid, /Setup & Payoff Graph/);

    const locDot = exportStoryGraph(res, { kind: "locations", format: "dot" });
    assert.match(locDot, /digraph KanonStory/);
    assert.match(locDot, /monitors/);

    const setupJson = JSON.parse(exportStoryGraph(res, { kind: "setups", format: "json" })) as {
      graphs: { nodes: { label: string; group: string }[] }[];
    };
    const setupNode = setupJson.graphs[0]!.nodes.find((n) => n.group === "resolved");
    assert.ok(setupNode);
    assert.match(setupNode.label, /PAID OFF/);
  });

  it("formats .kn source idempotently while preserving comments and strings verbatim", () => {
    const messy = `  // Top comment\r\nlocation   A {\r\n    adjacent = []   \r\n\r\n\r\n/* block {\r\n  comment }\r\n*/\r\n}\r\ncharacter E{\r\nstate{\r\nalive=true\r\nlocation=A\r\n}\r\n}\r\nscene "S" {\r\ndialogue E: "keep { braces }  inside   string"\r\n}\r\n`;
    const once = formatKanonSource(messy);
    const twice = formatKanonSource(once);
    assert.equal(once, twice);
    assert.ok(!once.includes("\r"));
    assert.ok(once.includes("// Top comment"));
    assert.ok(once.includes("/* block {"));
    assert.ok(once.includes('"keep { braces }  inside   string"'));

    const compiled = compileKanon(once, "fmt.kn");
    assert.equal(compiled.ok, true, JSON.stringify(compiled.diagnostics));
  });

  it("runs CLI storyboard, graph, fmt --check, and examples/04-modular-storyboard end-to-end", () => {
    const ep = "examples/04-modular-storyboard/ep01_heist.kn";
    const chk = runCli(["check", ep, "--strict"]);
    assert.equal(chk.status, 0, chk.stdout + chk.stderr);

    const sb = runCli(["storyboard", ep, "--format", "json"]);
    assert.equal(sb.status, 0, sb.stdout + sb.stderr);
    const parsedSb = JSON.parse(sb.stdout) as { schemaVersion: string; totalPanels: number };
    assert.equal(parsedSb.schemaVersion, "kanon.storyboard.v1");
    assert.ok(parsedSb.totalPanels >= 8);

    const sbHtml = runCli(["storyboard", ep, "--format", "html"]);
    assert.equal(sbHtml.status, 0, sbHtml.stdout + sbHtml.stderr);
    assert.match(sbHtml.stdout, /<svg/);

    const gr = runCli(["graph", ep, "--kind", "all", "--format", "mermaid"]);
    assert.equal(gr.status, 0, gr.stdout + gr.stderr);
    assert.match(gr.stdout, /flowchart LR/);

    const fmtCheck = runCli(["fmt", "examples/04-modular-storyboard", "--check"]);
    assert.equal(fmtCheck.status, 0, fmtCheck.stdout + fmtCheck.stderr);

    // Confirm module resolver handles glob imports cleanly inside compiler directly
    const fsCompile = compileKanon(
      requireFsRead(ep),
      ep,
      { resolver: createFsModuleResolver(), recordSteps: true, strict: true },
    );
    assert.equal(fsCompile.ok, true, JSON.stringify(fsCompile.diagnostics));
  });

  it("disambiguates repeated scene names across chained episodes in kanon graph", () => {
    const resolver = new InMemoryModuleResolver({
      "ep01.kn": `
location Street
character Hero { state { alive = true, location = Street } }
scene "Intro" at_time "10:00" duration 5m {
  setup Clue1 "Note on bench"
  dialogue Hero: "Ep 1."
}
scene "Post_Battle_Detransform" after "Intro" duration 5m {
  payoff Clue1
  dialogue Hero: "Done ep 1."
}
`,
      "ep02.kn": `
continues "ep01.kn"
scene "Post_Battle_Detransform" at_time "12:00" duration 5m {
  dialogue Hero: "Done ep 2."
}
`,
    });
    const res = compileKanon(resolver.resolve("root", "ep02.kn").source, "ep02.kn", { resolver });
    assert.equal(res.ok, true, JSON.stringify(res.diagnostics));

    const tl = exportStoryGraph(res, { kind: "timeline", format: "mermaid" });
    assert.match(tl, /sc_00_Intro\["Intro/);
    assert.match(tl, /sc_01_Post_Battle_Detransform\["Post_Battle_Detransform/);
    assert.match(tl, /sc_02_Post_Battle_Detransform\["Post_Battle_Detransform/);
    assert.match(tl, /sc_00_Intro -->\|"after"\| sc_01_Post_Battle_Detransform/);
    assert.match(tl, /sc_01_Post_Battle_Detransform --> sc_02_Post_Battle_Detransform/);

    const setups = exportStoryGraph(res, { kind: "setups", format: "mermaid" });
    assert.match(setups, /sc_s_00_Intro\["Intro"\]/);
    assert.match(setups, /sc_s_01_Post_Battle_Detransform\["Post_Battle_Detransform"\]/);
  });

  it("separates active vs parked cast, collapses setup moves with compactMoves, and emits compact CSS SVG", () => {
    const src = `
location Home
location Streets { adjacent = [Home] }
character Hero { name = "Hero", state { alive = true, location = Home } }
character Sidekick { name = "Sidekick", state { alive = true, location = Home } }
character ParkedA { name = "Parked A", state { alive = true, location = Streets } }
character ParkedB { name = "Parked B", state { alive = true, location = Streets } }
scene "Meet" {
  move Hero to Streets
  move Sidekick to Streets
  dialogue Hero: "Just us talking here."
}
`;
    const res = compileKanon(src, "cast.kn", { recordSteps: true });
    assert.equal(res.ok, true, JSON.stringify(res.diagnostics));

    const compact = buildStoryboard(res, { activeCastOnly: true, compactMoves: true });
    const panels = compact.scenes[0]!.panels;
    assert.equal(panels.length, 2, "Expected 2 consecutive moves to collapse into 1 staging panel + 1 dialogue panel");
    assert.equal(panels[0]!.shotType, "WIDE");
    assert.ok(panels[0]!.continuityTags.includes("STAGING_GROUP"));
    assert.deepEqual(
      panels[1]!.presentCharacters.map((c) => c.id),
      ["Hero", "Sidekick"],
    );
    assert.deepEqual(
      panels[1]!.backgroundCharacters?.map((c) => c.id),
      ["ParkedA", "ParkedB"],
    );

    const html = formatStoryboardHtml(compact);
    assert.ok(html.includes(".sb-bg {"));
    assert.ok(html.includes("+2 parked"));
    assert.ok(!html.includes('font-family="monospace"'));
  });
});

import { readFileSync } from "node:fs";
function requireFsRead(p: string): string {
  return readFileSync(p, "utf8");
}
