import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildDecisionsRequestWithMaps,
  decisionsResponseToReceipt,
  GeminiDecisionsProvider,
  type DecisionsApiResponse,
} from "../dist/adapters/geminiDecisions.js";
import {
  parseRetryDelayMs,
  RateLimitedKeyPool,
  redactSecrets,
} from "../dist/adapters/keyPool.js";
import {
  compileKanon,
  createEmptyLockfile,
  dismissAuditItem,
  exportToFountain,
  parseLockfile,
  parseSourceSlice,
  runVerifySourceLayer1,
  serializeLockfile,
} from "../dist/core/compiler.js";

describe("Kanon Auditor, Lockfiles & Source Fidelity", () => {
  it("hashes audit items surgically so unrelated earlier items do not invalidate cache IDs", () => {
    const buildSeries = (noiseOwner: "Vault" | "null"): string => `
      location Hall
      location Storage
      item Key { name = "Master Key", owner = Nora, keywords = ["key"] }
      item NoiseProp { name = "Paperweight", owner = ${noiseOwner === "null" ? "null" : "Vault"} }
      character Nora { state { alive = true, location = Hall } }
      character Vault { state { alive = true, location = Storage } }
      scene "Opening" {
        dialogue Nora: "Keep the master key ready."
      }
      scene "FollowUp" {
        dialogue Nora: "Meet me inside the hall."
      }
    `;
    const r1 = compileKanon(buildSeries("Vault"), "surgical.kn");
    const r2 = compileKanon(buildSeries("null"), "surgical.kn");
    assert.equal(r1.ok, true, JSON.stringify(r1.diagnostics));
    assert.equal(r2.ok, true, JSON.stringify(r2.diagnostics));

    const d1 = r1.auditPayload!.items.find(
      (i) => i.kind === "dialogue" && i.scene === "FollowUp",
    );
    const d2 = r2.auditPayload!.items.find(
      (i) => i.kind === "dialogue" && i.scene === "FollowUp",
    );
    assert.ok(d1 && d2);
    assert.equal(d1.id, d2.id);
    if (d1.kind === "dialogue") {
      assert.equal("NoiseProp" in d1.itemOwnership, false);
    }
  });

  it("redacts API keys, parses retry delays, and rotates keys in RateLimitedKeyPool", async () => {
    const secrets = ["secret-key-alpha", "secret-key-beta"];
    assert.equal(
      redactSecrets("Failed using secret-key-alpha and secret-key-beta", secrets),
      "Failed using [REDACTED] and [REDACTED]",
    );
    assert.equal(parseRetryDelayMs("5"), 5000);
    assert.equal(parseRetryDelayMs(null, "Please retry in 2.5s."), 2500);

    const pool = new RateLimitedKeyPool({
      apiKeys: secrets,
      rpmPerKey: 10,
      tpmPerKey: 10_000,
    });
    const l1 = await pool.acquire(50);
    const l2 = await pool.acquire(50);
    assert.notEqual(l1.keyIndex, l2.keyIndex);
    l1.release(50);
    l2.release(50);
  });

  it("builds 0-output-token Decisions requests, scores receipts cleanly without 'FAIL (downgraded from FAIL)', and runs with mocked fetch", async () => {
    const compiled = compileKanon(
      `
      location Studio
      fact SecretPlan { truth = true, keywords = ["plan"] }
      character Kira {
        name = "Kira"
        bio = "Cautious analyst."
        state { alive = true, location = Studio }
      }
      scene "Briefing" {
        dialogue Kira: "I know the secret plan already."
      }
      `,
      "dec.kn",
    );
    assert.equal(compiled.ok, true);
    const item = compiled.auditPayload!.items.find((i) => i.kind === "dialogue")!;
    assert.ok(item);

    const { request, factKeyMap, entityKeyMap } = buildDecisionsRequestWithMaps(item);
    assert.ok("verdict" in request.questions);

    const failResponse: DecisionsApiResponse = {
      answers: {
        verdict: {
          type: "choice",
          choice: "FAIL",
          probabilities: { PASS: 0.05, WARN: 0.15, FAIL: 0.8 },
          confidence: 0.8,
        },
        category: {
          type: "choice",
          choice: "epistemic_leak",
          probabilities: { epistemic_leak: 0.9, ooc: 0.05, none: 0.05 },
          confidence: 0.9,
        },
        severity: {
          type: "score",
          score: 3,
          probabilities: { "0": 0, "1": 0.05, "2": 0.15, "3": 0.8 },
          confidence: 0.8,
        },
        has_epistemic_leak: { type: "noul", noul: 0.9, confidence: 0.9 },
        is_out_of_character: { type: "noul", noul: 0.1, confidence: 0.9 },
        is_grounded_in_canon: { type: "noul", noul: 0.1, confidence: 0.9 },
        has_plausible_defense: { type: "noul", noul: 0.1, confidence: 0.9 },
        issue_epistemic_leak: { type: "noul", noul: 0.9, confidence: 0.9 },
      },
      usage: { total_tokens: 120, total_input_tokens: 120, total_output_tokens: 0 },
    };

    const receipt = decisionsResponseToReceipt(
      item,
      failResponse,
      "gemini-decision-2",
      0.5,
      0.55,
      factKeyMap,
      entityKeyMap,
    );
    assert.equal(receipt.verdict, "FAIL");
    assert.equal(/downgraded from FAIL/.test(receipt.explanation), false);

    // End-to-end mocked provider call verifying x-goog-api-key header & 0 output tokens path
    let sawKeyHeader = "";
    const provider = new GeminiDecisionsProvider({
      apiKeys: ["mock-key-1"],
      fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
        const headers = init?.headers as Record<string, string>;
        sawKeyHeader = headers?.["x-goog-api-key"] ?? "";
        return new Response(JSON.stringify(failResponse), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }) as typeof fetch,
    });
    const rawReceipt = await provider.auditItem(item, "v4");
    assert.equal(sawKeyHeader, "mock-key-1");
    assert.equal(JSON.parse(rawReceipt).verdict, "FAIL");
  });

  it("persists hash-bound dismissals cleanly in lockfile serialization", () => {
    const empty = createEmptyLockfile();
    const updated = dismissAuditItem(empty, "sha256:abc123", "Intentional foreshadowing.");
    const parsed = parseLockfile(serializeLockfile(updated));
    assert.equal(parsed.dismissed["sha256:abc123"]?.reason, "Intentional foreshadowing.");
  });

  it("parses Fountain & Markdown, matches substrings before fuzzy, disambiguates homonyms, and detects unmodeled actions", () => {
    const fountain = parseSourceSlice(
      [
        "INT. GALLERY - NIGHT",
        "",
        "MR. VANCE (THROUGH RADIO)",
        "(whispering)",
        "Check the side lock now.",
      ],
      1,
      5,
      "fountain",
    );
    assert.equal(fountain.dialogues[0]?.speakerRaw, "MR. VANCE");
    assert.equal(fountain.dialogues[0]?.throughRaw, "RADIO");
    assert.equal(fountain.dialogues[0]?.cleanText, "Check the side lock now.");

    const srcMd = [
      "## Scene 1",
      "**Local:** Gallery",
      "> **Armand:** First let me check the seal. *(gasps)* The vault latch is completely bent! We need to leave soon.",
      "> **Bob:** Alice handed me the badge already.",
    ].join("\n");

    const compiled = compileKanon(
      `
      location Gallery
      location Annex
      item Badge { owner = Alice }
      character Armand { name = "Armand", state { alive = true, location = Annex } }
      character ArmandMoreau { name = "Armand Moreau", state { alive = true, location = Gallery } }
      character Alice { state { alive = true, location = Gallery } }
      character Bob { state { alive = true, location = Gallery } }
      scene "Gallery_Check" @source L1-L4 {
        dialogue ArmandMoreau: "The vault latch is completely bent!"
        dialogue Bob: "Alice handed me the badge already."
        action Alice: "Alice runs to Annex and gives Badge to Bob."
      }
      `,
      "fidelity.kn",
    );
    assert.equal(compiled.ok, true, JSON.stringify(compiled.diagnostics));

    const res = runVerifySourceLayer1(compiled, srcMd, "ep01.md");
    const sc = res.report.scenes[0]!;
    assert.equal(sc.layer1.dialoguesMatched, 2);
    assert.equal(
      sc.layer1.issues.some((i) => i.code === "DialogueSpeakerMismatch"),
      false,
    );
    assert.ok(sc.layer1.issues.some((i) => i.code === "UnmodeledActionMove"));
    assert.ok(sc.layer1.issues.some((i) => i.code === "UnmodeledActionTransfer"));
  });

  it("passes closed-loop Fountain round-trip (.kn -> export -> @source -> verify-source)", () => {
    const buildSrc = (ranges?: Record<string, { startLine: number; endLine: number }>): string => {
      const a1 = ranges?.Arrival ? ` @source L${ranges.Arrival.startLine}-L${ranges.Arrival.endLine}` : "";
      const a2 = ranges?.Handoff ? ` @source L${ranges.Handoff.startLine}-L${ranges.Handoff.endLine}` : "";
      return `
        location Station
        location Platform { adjacent = [Station] }
        item Ticket { name = "Brass Ticket", owner = Mia }
        character Mia { name = "Mia Cole", state { alive = true, location = Station } }
        character Owen { name = "Owen Reed", state { alive = true, location = Platform } }
        scene "Arrival"${a1} {
          dialogue Mia: "Wait on the platform until the bell rings."
        }
        scene "Handoff"${a2} {
          move Mia to Platform
          transfer Ticket to Owen
          dialogue Owen: "Got the ticket. Keep moving."
        }
      `;
    };

    const initial = compileKanon(buildSrc(), "trip.kn");
    assert.equal(initial.ok, true);
    const exported = exportToFountain(initial, { title: "Round Trip" });
    const anchored = compileKanon(buildSrc(exported.sceneRanges), "trip.kn");
    assert.equal(anchored.ok, true);

    const verified = runVerifySourceLayer1(anchored, exported.text, "trip.fountain", {
      format: "fountain",
      strict: true,
      strictDialogueCoverage: true,
    });
    assert.equal(verified.report.ok, true, JSON.stringify(verified.report, null, 2));
    assert.equal(verified.report.summary.fail, 0);
    assert.equal(verified.report.summary.warn, 0);
  });
});
