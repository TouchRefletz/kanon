import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import {
  ANIMATIC_SCHEMA_VERSION,
  AnimaticPatchError,
  applyAnimaticPatch,
  buildAnimatic,
  compileKanon,
  formatAnimaticHtml,
  formatAnimaticJson,
  formatAnimaticSrt,
  formatAnimaticVtt,
  parseAnimaticPatch,
} from "../dist/core/compiler.js";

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

describe("Kanon v0.10.0 — Deterministic Animatic Engine", () => {
  const script = `
location Lobby { adjacent = [Vault] }
location Vault { adjacent = [Lobby] }
fact MaskSecret { truth = true }
character Elena {
  name = "Elena Vance"
  state { alive = true, location = Lobby }
}
persona Shadow of Elena {
  name = "Shadow"
  secret = MaskSecret
}
scene "Open" at_time "21:00" duration 5m {
  move Elena to Vault
  assume Elena as Shadow
  dialogue Shadow through "radio": "We are inside. </script><img src=x>"
}
flashback scene "Memory" from initial at Lobby with [Elena] {
  dialogue Elena: "Remember the cipher."
}
recount scene "Witness" by Elena {
  dialogue Shadow: "Nothing happened."
}
`;

  it("generates byte-identical JSON, SRT, VTT, and XSS-safe HTML animatics", () => {
    const res = compileKanon(script, "anim.kn", { recordSteps: true });
    assert.equal(res.ok, true, JSON.stringify(res.diagnostics));

    const a1 = buildAnimatic(res, { title: "Anim Test", wpm: 150, fps: 24 });
    const a2 = buildAnimatic(res, { title: "Anim Test", wpm: 150, fps: 24 });

    assert.equal(a1.schemaVersion, ANIMATIC_SCHEMA_VERSION);
    assert.equal(formatAnimaticJson(a1), formatAnimaticJson(a2));
    assert.equal(formatAnimaticSrt(a1), formatAnimaticSrt(a2));
    assert.equal(formatAnimaticVtt(a1), formatAnimaticVtt(a2));
    assert.equal(formatAnimaticHtml(a1), formatAnimaticHtml(a2));

    // Monotonic timeline math
    let cursor = 0;
    for (const s of a1.shots) {
      assert.equal(s.startMs, cursor);
      assert.equal(s.endMs, cursor + s.durationMs);
      cursor = s.endMs;
    }
    assert.equal(a1.totalDurationMs, cursor);
    assert.equal(a1.totalShots, a1.shots.length);

    // Heuristics for camera & transitions
    const moveShot = a1.shots.find((s) => s.shotType === "WIDE");
    assert.equal(moveShot?.camera.preset, "pan_lr");
    assert.equal(moveShot?.transitionIn, "fade");

    const revealShot = a1.shots.find((s) => s.shotType === "REVEAL");
    assert.equal(revealShot?.camera.preset, "zoom_in");
    assert.equal(revealShot?.transitionIn, "flash");

    const splitShot = a1.shots.find((s) => s.shotType === "SPLIT_SCREEN");
    assert.equal(splitShot?.camera.preset, "split");

    const fbFirst = a1.shots.find((s) => s.sceneName === "Memory");
    assert.equal(fbFirst?.transitionIn, "dissolve");

    const recFirst = a1.shots.find((s) => s.sceneName === "Witness");
    assert.equal(recFirst?.transitionIn, "glitch");

    // Subtitles & XSS safety
    const srt = formatAnimaticSrt(a1);
    assert.match(srt, /00:00:00,000 --> /);
    const vtt = formatAnimaticVtt(a1);
    assert.match(vtt, /^WEBVTT\n\n/);
    assert.match(vtt, /00:00:00\.000 --> /);

    const html = formatAnimaticHtml(a1);
    assert.ok(!html.includes("</script><img"));
    assert.ok(html.includes("\\u003c/script\\u003e\\u003cimg"));
  });

  it("applies optional polish patches safely without mutating continuity fields", () => {
    const res = compileKanon(script, "anim.kn", { recordSteps: true });
    const base = buildAnimatic(res);
    const targetPanel = base.shots[0]!.panelId;
    const origLoc = base.shots[0]!.location;
    const origCast = base.shots[0]!.presentCharacters.map((c) => c.id);

    const patch = parseAnimaticPatch(
      JSON.stringify({
        shots: [
          {
            panelId: targetPanel,
            durationMs: 4200,
            camera: "shake",
            transitionIn: "flash",
            subtitle: "Polished opening beat.",
            directorNote: "Hold beat on shadow",
          },
        ],
      }),
    );

    const patched = applyAnimaticPatch(base, patch);
    assert.equal(patched.shots[0]!.durationMs, 4200);
    assert.equal(patched.shots[0]!.camera.preset, "shake");
    assert.equal(patched.shots[0]!.transitionIn, "flash");
    assert.equal(patched.shots[0]!.subtitle, "Polished opening beat.");
    assert.equal(patched.shots[0]!.directorNote, "Hold beat on shadow");
    assert.equal(patched.shots[0]!.location, origLoc);
    assert.deepEqual(
      patched.shots[0]!.presentCharacters.map((c) => c.id),
      origCast,
    );
    assert.equal(
      patched.totalDurationMs,
      base.totalDurationMs - base.shots[0]!.durationMs + 4200,
    );

    assert.throws(() => parseAnimaticPatch(`{"shots":[{"panelId":"S01-P01","durationMs":10}]}`), AnimaticPatchError);
    assert.throws(() => parseAnimaticPatch(`{"shots":[{"panelId":"S01-P01","camera":"warp"}]}`), AnimaticPatchError);
  });

  it("runs CLI `kanon animatic` end-to-end across html, json, srt, vtt, and --patch", () => {
    const ep = "examples/04-modular-storyboard/ep01_heist.kn";
    const jsonRes = runCli(["animatic", ep, "--format", "json", "--active-cast", "--compact"]);
    assert.equal(jsonRes.status, 0, jsonRes.stderr);
    const parsed = JSON.parse(jsonRes.stdout) as { schemaVersion: string; shots: { panelId: string }[] };
    assert.equal(parsed.schemaVersion, ANIMATIC_SCHEMA_VERSION);
    assert.ok(parsed.shots.length >= 6);

    const srtRes = runCli(["animatic", ep, "--format", "srt"]);
    assert.equal(srtRes.status, 0, srtRes.stderr);
    assert.match(srtRes.stdout, /-->/);

    const vttRes = runCli(["animatic", ep, "--format", "vtt"]);
    assert.equal(vttRes.status, 0, vttRes.stderr);
    assert.match(vttRes.stdout, /^WEBVTT/);

    const tmp = mkdtempSync(join(tmpdir(), "kanon-anim-"));
    try {
      const patchFile = join(tmp, "polish.json");
      writeFileSync(
        patchFile,
        JSON.stringify({ shots: [{ panelId: parsed.shots[0]!.panelId, durationMs: 3500, camera: "zoom_in" }] }),
        "utf8",
      );
      const htmlRes = runCli(["animatic", ep, "--format", "html", "--active-cast", "--compact", "--patch", patchFile]);
      assert.equal(htmlRes.status, 0, htmlRes.stderr);
      assert.match(htmlRes.stdout, /stageSvg/);
      assert.match(htmlRes.stdout, /"durationMs":3500/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
