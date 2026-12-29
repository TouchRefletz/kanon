import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import {
  type AuditDialogueItem,
  type AuditSceneItem,
  buildVerifySourceGenerativePrompt,
  compileKanon,
  extractVisibleEntities,
  parseStateCheckpoint,
  parseVerifySourceGenerativeResponse,
  PROMPT_VERSION,
  serializeStateCheckpoint,
  SKEPTICAL_SCHEMA_FIELD_ORDER,
  verifyAuditReceipt,
} from "../dist/core/compiler.js";
import {
  type ProviderLogEvent,
  RateLimitedKeyPool,
} from "../dist/adapters/keyPool.js";
import { OpenAICompatAuditProvider } from "../dist/adapters/openaiCompat.js";

const CLI = resolve("dist/cli.js");

function runCli(args: string[], env?: NodeJS.ProcessEnv) {
  return spawnSync(process.execPath, [CLI, ...args], {
    encoding: "utf8",
    env: env ? { ...process.env, ...env } : process.env,
  });
}

describe("v0.9.5 — Setups/Payoffs, Lints, Deepened Audit, Any-LLM & Logging", () => {
  it("tracks setup/payoff lifecycle, rewind rollback, and checkpoint round-trips", () => {
    const paidOffSrc = `
      location Room
      character Alice { state { alive = true, location = Room } }
      scene "Plant" {
        setup RedKey "Hidden key taped under the desk" involving [Alice]
        dialogue Alice: "Better remember that key."
      }
      scene "Payoff" {
        payoff RedKey
        dialogue Alice: "Got it!"
      }
    `;
    const okRes = compileKanon(paidOffSrc, "paid.kn");
    assert.equal(okRes.ok, true);
    assert.equal(okRes.diagnostics.length, 0);
    assert.equal(okRes.finalState?.openSetups, undefined);

    const openSrc = `
      location Room
      character Alice { state { alive = true, location = Room } }
      scene "Plant" {
        setup ChekhovGun "Loaded pistol in the drawer" involving [Alice]
        dialogue Alice: "Leave it alone."
      }
      scene "After" {
        dialogue Alice: "Moving on."
      }
    `;
    const warnRes = compileKanon(openSrc, "open.kn");
    assert.equal(warnRes.ok, true);
    assert.ok(warnRes.diagnostics.some((d) => d.code === "UnresolvedSetupWarning"));

    const finaleRes = compileKanon(openSrc, "open.kn", { finale: true });
    assert.equal(finaleRes.ok, false);
    assert.ok(finaleRes.diagnostics.some((d) => d.code === "UnresolvedSetupError"));

    // Checkpoint round-trip carries openSetups across episodes
    const cpJson = serializeStateCheckpoint(warnRes.finalState!);
    const parsedCp = parseStateCheckpoint(cpJson);
    assert.equal(parsedCp.openSetups?.length, 1);
    assert.equal(parsedCp.openSetups![0]!.id, "ChekhovGun");
    assert.equal(parsedCp.openSetups![0]!.scenesOpen, 1);

    const ep2Src = `
      location Room
      character Alice { state { alive = true, location = Room } }
      scene "Resolve" {
        payoff ChekhovGun
        dialogue Alice: "Finally used it."
      }
    `;
    const ep2Res = compileKanon(ep2Src, "ep2.kn", { initialState: parsedCp, finale: true });
    assert.equal(ep2Res.ok, true);
    assert.equal(ep2Res.diagnostics.length, 0);

    // Undefined payoff & duplicate payoff
    const badSrc = `
      location Room
      character Alice { state { alive = true, location = Room } }
      scene "S1" {
        setup S "Desc"
        payoff S
        payoff S
        payoff NeverDeclared
      }
    `;
    const badRes = compileKanon(badSrc, "bad.kn");
    assert.ok(badRes.diagnostics.some((d) => d.code === "DuplicatePayoffWarning"));
    assert.ok(badRes.diagnostics.some((d) => d.code === "UndefinedSetupError"));

    // Rewind restores openSetups
    const loopSrc = `
      location Room
      character Alice { state { alive = true, location = Room } }
      scene "Loop" {
        checkpoint Start
        setup LoopClue "Clue planted inside loop"
        rewind Start
        dialogue Alice: "Back at the start."
      }
    `;
    const loopRes = compileKanon(loopSrc, "loop.kn", { finale: true });
    assert.equal(loopRes.ok, true);
    assert.equal(loopRes.diagnostics.some((d) => d.code === "UnresolvedSetupError"), false);
  });

  it("emits deterministic lints: RedundantLearnWarning, DeceiveKnownFactWarning, --lint, and --explicit", () => {
    const epistemicSrc = `
      location Room
      fact Secret { truth = true, known_by = [Alice, Bob], description = "A secret." }
      character Alice {
        state {
          alive = true
          location = Room
          beliefs = { Bob: { Secret: Knows } }
        }
      }
      character Bob { state { alive = true, location = Room } }
      scene "Talk" {
        learn Bob Secret as Knows from Alice
        deceive Alice Bob about Secret as Suspects
      }
    `;
    const res = compileKanon(epistemicSrc, "ep.kn");
    assert.ok(res.diagnostics.some((d) => d.code === "RedundantLearnWarning"));
    assert.ok(res.diagnostics.some((d) => d.code === "DeceiveKnownFactWarning"));

    const lintSrc = `
      location Room
      world { var unused_flag: Bool = false }
      event fact NeverUsedEvent { truth = true, description = "Ignored event." }
      item ForgottenKey { keywords = ["key"], owner = Alice }
      character Alice { state { alive = true, location = Room } }
      scene "S1" {
        set world.unused_flag = true by Alice
        dialogue Alice: "Nothing happens."
      }
    `;
    const lintRes = compileKanon(lintSrc, "lint.kn", { lint: true });
    const unusedWarnings = lintRes.diagnostics.filter((d) => d.code === "UnusedEntityLintWarning");
    assert.ok(unusedWarnings.length >= 3);

    const implicitSrc = `
      location Room
      fact Clue { truth = true, description = "A clue." }
      world { var door_open: Bool = false }
      character Alice { state { alive = true, location = Room } }
      law DoorLaw { rule = world.door_open == world.door_open }
      scene "S1" {
        set world.door_open = true
        observe Alice Clue
        action "Looks around."
      }
    `;
    const expWarn = compileKanon(implicitSrc, "exp.kn", { explicit: true });
    assert.ok(expWarn.diagnostics.filter((d) => d.code === "ImplicitClauseWarning").length >= 4);

    const expErr = compileKanon(implicitSrc, "exp.kn", { explicit: true, strict: true });
    assert.equal(expErr.ok, false);
    assert.ok(expErr.diagnostics.filter((d) => d.code === "ImplicitClauseError").length >= 4);
  });

  it("deepens Layer 2 audit payload (v5) with beliefs, relation history, factions, resources, and setups without leaking masked identities", () => {
    assert.equal(PROMPT_VERSION, "v5");
    const src = `
      location Room
      fact Secret { truth = true, known_by = [Alice], description = "Vault code." }
      fact HeroMaskSecret { truth = true, description = "Bob is NightMask." }
      relation Trust {
        type = Int
        default = 0
        initial = { (Alice, Bob): 8 }
      }
      faction Guild { members = [Alice], description = "Archivists." }
      resource Gold { default = 0, min = 0, initial = { Alice: 50 } }
      character Alice {
        state {
          alive = true
          location = Room
          beliefs = { Bob: { Secret: Believes } }
        }
      }
      character Bob { state { alive = true, location = Room } }
      persona NightMask of Bob {
        name = "Night Mask"
        secret = HeroMaskSecret
      }
      scene "Betrayal" {
        assume Bob as NightMask
        set Trust(Alice, Bob) = -5
        setup PendingBetrayal "Alice vows payback" involving [Alice, NightMask]
      }
      scene "Confrontation" {
        dialogue Alice: "Why did you betray me?"
      }
    `;
    const res = compileKanon(src, "v5.kn");
    assert.equal(res.ok, true);

    const dlg = res.auditPayload!.items.find(
      (i): i is AuditDialogueItem => i.kind === "dialogue",
    )!;
    assert.ok(dlg);
    // Masked target Bob MUST appear as NightMask, NEVER civil ID Bob!
    assert.deepEqual(dlg.speakerBeliefs, { NightMask: { Secret: "Believes" } });
    assert.ok(dlg.suggestedPrompt.includes("Speaker 2nd-order beliefs"));
    assert.ok(dlg.suggestedPrompt.includes("NightMask"));
    assert.ok(!dlg.suggestedPrompt.includes("thinks Bob:"));

    assert.ok(dlg.relevantRelations && dlg.relevantRelations.length === 1);
    assert.equal(dlg.relevantRelations![0]!.other, "NightMask");
    assert.equal(dlg.relevantRelations![0]!.value, -5);
    assert.deepEqual(dlg.relevantRelations![0]!.lastChange, {
      scene: "Betrayal",
      before: 8,
      after: -5,
    });
    assert.deepEqual(dlg.speakerFactions, ["Guild"]);
    assert.deepEqual(dlg.speakerResources, { Gold: 50 });

    const visible = extractVisibleEntities(dlg);
    assert.ok(visible.has("NightMask"));
    assert.ok(visible.has("Trust"));
    assert.ok(!visible.has("Bob"));

    const scn2 = res.auditPayload!.items.find(
      (i): i is AuditSceneItem => i.kind === "scene" && i.scene === "Confrontation",
    )!;
    assert.ok(scn2.participantBeliefs?.some((b) => b.observer === "Alice" && b.target === "Bob" && b.fact === "Secret"));
    assert.ok(scn2.relationHistory?.some((r) => r.relation === "Trust" && r.current === -5 && r.recentChanges.length === 1));
    assert.ok(scn2.openSetups?.some((s) => s.id === "PendingBetrayal" && s.scenesOpen === 1));
    assert.ok(scn2.suggestedPrompt.includes("Open unresolved setups"));
  });

  it("supports OpenAICompatAuditProvider (including localhost keyless mode & retry events) and generative verify-source", async () => {
    const events: ProviderLogEvent[] = [];
    let calls = 0;
    const seenAuth: (string | null)[] = [];
    const mockFetch: typeof fetch = async (_url, init) => {
      calls += 1;
      const headers = (init?.headers ?? {}) as Record<string, string>;
      seenAuth.push(headers["authorization"] ?? null);
      if (calls === 1) {
        return new Response(JSON.stringify({ error: { message: "temporary outage" } }), {
          status: 503,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content:
                  "```json\n" +
                  JSON.stringify({
                    tensions_found: [],
                    defense_argument: "Consistent with speaker knowledge.",
                    cited_facts: [],
                    cited_entities: ["Alice"],
                    category: "none",
                    verdict: "PASS",
                    explanation: "Clean line.",
                  }) +
                  "\n```",
              },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 120, completion_tokens: 45, total_tokens: 165 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const provider = new OpenAICompatAuditProvider({
      baseUrl: "http://localhost:11434/v1",
      model: "llama3.1",
      fetchImpl: mockFetch,
      sleepImpl: async () => {},
      onEvent: (ev) => events.push(ev),
    });

    const compiled = compileKanon(
      `
      location Room
      character Alice { state { alive = true, location = Room } }
      scene "S1" { dialogue Alice: "Hello." }
    `,
      "oai.kn",
    );
    const dlg = compiled.auditPayload!.items.find((i) => i.kind === "dialogue")!;
    const out = await provider.auditItemWithMetrics(dlg, PROMPT_VERSION);
    assert.equal(calls, 2);
    assert.equal(seenAuth[0], null); // localhost keyless mode
    assert.ok(events.some((e) => e.type === "retry"));
    assert.equal(out.metrics?.totalTokens, 165);

    const verified = verifyAuditReceipt(dlg, out.raw, { enforceFieldOrder: true });
    assert.equal(verified.ok, true);

    // Generative verify-source prompt & parser
    const genPrompt = buildVerifySourceGenerativePrompt({
      scene: "S1",
      sourceRange: { startLine: 1, endLine: 4 },
      sourceSlice: "ALICE\nHello.",
      knSceneSlice: 'scene "S1" { dialogue Alice: "Hello." }',
      aliasesSummary: "Alice = Alice",
      hasJustifications: false,
    });
    assert.ok(genPrompt.userPrompt.includes("ALICE"));

    const scored = parseVerifySourceGenerativeResponse(
      '```json\n{"verdict":"WARN","severity":1.2,"omission":0.4,"invention":0.1,"attributionDistortion":0,"justificationContradiction":null,"explanation":"Minor cut."}\n```',
      "gpt-4o-mini",
      false,
      200,
    );
    assert.equal(scored.verdict, "WARN");
    assert.equal(scored.scores.omission, 0.4);
    assert.equal(scored.scores.justificationContradiction, null);
    assert.equal(scored.usageTokens, 200);

    // KeyPool event telemetry
    const kpEvents: ProviderLogEvent[] = [];
    let now = 1000;
    const pool = new RateLimitedKeyPool({
      apiKeys: ["sk-test-key-1234"],
      rpmPerKey: 1,
      nowMs: () => now,
      sleepImpl: async (ms) => {
        now += ms;
      },
      onEvent: (ev) => kpEvents.push(ev),
    });
    const l1 = await pool.acquire(10);
    l1.release(10);
    const l2 = await pool.acquire(10); // triggers RPM throttle_wait
    l2.release(10);
    pool.reportRateLimit(0, 5000, false);
    pool.retireKey(0, "HTTP 401");
    assert.ok(kpEvents.some((e) => e.type === "throttle_wait" && e.reason === "rpm"));
    assert.ok(kpEvents.some((e) => e.type === "rate_limit" && e.cooldownMs === 5000));
    assert.ok(kpEvents.some((e) => e.type === "key_retired"));
  });

  it("runs CLI --export-queue -> --import-results (strict & --relaxed-field-order) and keeps stderr logs off stdout", () => {
    const dir = mkdtempSync(join(tmpdir(), "kanon-v095-"));
    try {
      const scriptPath = join(dir, "ep.kn");
      const queuePath = join(dir, "queue.jsonl");
      const resultsPath = join(dir, "results.jsonl");
      writeFileSync(
        scriptPath,
        `
location Room
fact Secret { truth = true, description = "The door code is 42." }
character Alice { state { alive = true, location = Room } }
scene "S1" {
  dialogue Alice: "Nice day."
}
`,
        "utf8",
      );

      // 1. Export queue without any API key
      const exp = runCli(["audit", scriptPath, "--export-queue", queuePath], {
        GEMINI_API_KEY: "",
        GEMINI_API_KEYS: "",
      });
      assert.equal(exp.status, 0, exp.stderr);
      const qLines = readFileSync(queuePath, "utf8").trim().split(/\r?\n/);
      assert.equal(qLines.length, 2); // 1 dialogue + 1 scene
      const parsedQ = qLines.map((l) => JSON.parse(l) as { id: string; allowedEntities: string[] });
      assert.ok(exp.stderr.includes("exported 2/2 pending item(s)"));

      // 2. Write out-of-order JSON receipts to test strict rejection vs --relaxed-field-order
      const outOfOrder = parsedQ.map((q) =>
        JSON.stringify({
          id: q.id,
          receipt: {
            verdict: "PASS",
            explanation: "Looks clean.",
            category: "none",
            cited_entities: ["Alice"],
            cited_facts: [],
            defense_argument: "No contradiction.",
            tensions_found: [],
          },
        }),
      );
      writeFileSync(resultsPath, `${outOfOrder.join("\n")}\n`, "utf8");

      const strictImp = runCli([
        "audit",
        scriptPath,
        "--import-results",
        resultsPath,
        "--json",
      ]);
      assert.equal(strictImp.status, 1);
      const strictJson = JSON.parse(strictImp.stdout);
      assert.equal(strictJson.summary.unreliable, 2);
      assert.equal(strictImp.stderr.trim(), ""); // quiet by default with --json unless --verbose is passed

      const relaxedImp = runCli([
        "audit",
        scriptPath,
        "--import-results",
        resultsPath,
        "--relaxed-field-order",
        "--json",
        "--verbose",
      ]);
      assert.equal(relaxedImp.status, 0, relaxedImp.stderr);
      const relaxedJson = JSON.parse(relaxedImp.stdout);
      assert.equal(relaxedJson.summary.pass, 2);
      assert.equal(relaxedJson.summary.unreliable, 0);
      assert.ok(relaxedImp.stderr.includes("[audit]"));
      assert.ok(relaxedImp.stderr.includes("[1/2]"));
      assert.ok(relaxedImp.stderr.includes("[2/2]"));

      // 3. Re-export queue should now be 0 pending items (cached in lockfile!)
      const exp2 = runCli(["audit", scriptPath, "--export-queue", "-"]);
      assert.equal(exp2.status, 0, exp2.stderr);
      assert.equal(exp2.stdout.trim(), "");

      // 4. Verify `auditCage` still rejects hallucinated facts on import
      const badResultsPath = join(dir, "bad_results.jsonl");
      const badOrder = Object.fromEntries(
        SKEPTICAL_SCHEMA_FIELD_ORDER.map((k) => {
          if (k === "tensions_found") return [k, []];
          if (k === "defense_argument") return [k, "ok"];
          if (k === "cited_facts") return [k, ["FAKE_FACT_ID"]];
          if (k === "cited_entities") return [k, []];
          if (k === "category") return [k, "none"];
          if (k === "verdict") return [k, "PASS"];
          return [k, "clean"];
        }),
      );
      writeFileSync(
        badResultsPath,
        `${JSON.stringify({ id: parsedQ[0]!.id, receipt: badOrder })}\n`,
        "utf8",
      );
      const badImp = runCli([
        "audit",
        scriptPath,
        "--import-results",
        badResultsPath,
        "--refresh",
        "--json",
      ]);
      assert.equal(badImp.status, 1);
      const badJson = JSON.parse(badImp.stdout);
      assert.equal(badJson.summary.unreliable, 1);
      assert.equal(badJson.results[0].issues[0].reason, "HallucinatedFact");

      // 5. check --verbose outputs phase timings to stderr
      const chk = runCli(["check", scriptPath, "--verbose"]);
      assert.equal(chk.status, 0);
      assert.ok(chk.stderr.includes("lex="));
      assert.ok(chk.stderr.includes("exec="));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
