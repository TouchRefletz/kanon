import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";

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

describe("Kanon CLI & Public Examples", () => {
  it("prints version and help cleanly", () => {
    const pkg = JSON.parse(readFileSync(resolve("package.json"), "utf8")) as { version: string };
    const v = runCli(["--version"]);
    assert.equal(v.status, 0);
    assert.equal(v.stdout.trim(), pkg.version);

    const h = runCli(["--help"]);
    assert.equal(h.status, 0);
    assert.match(h.stdout, /verify-source/);
    assert.match(h.stdout, /export/);
  });

  it("checks 01-glass-observatory/observatory.kn, verifies source fidelity, exports Fountain, and emits audit dry-run", () => {
    const chk = runCli(["check", "examples/01-glass-observatory/observatory.kn", "--strict"]);
    assert.equal(chk.status, 0, chk.stdout + chk.stderr);

    const vsrc = runCli([
      "verify-source",
      "examples/01-glass-observatory/observatory.kn",
      "--source",
      "examples/01-glass-observatory/script.md",
      "--deterministic-only",
      "--strict",
    ]);
    assert.equal(vsrc.status, 0, vsrc.stdout + vsrc.stderr);
    assert.match(vsrc.stdout, /VERIFY-SOURCE OK/);

    const exp = runCli([
      "export",
      "examples/01-glass-observatory/observatory.kn",
      "--format",
      "fountain",
    ]);
    assert.equal(exp.status, 0, exp.stdout + exp.stderr);
    assert.match(exp.stdout, /NIGHT OWL \(THROUGH ENCRYPTED COMM BADGE\)/);
    assert.match(exp.stdout, /DR\. ARTHUR LIN/);

    const aud = runCli([
      "audit",
      "examples/01-glass-observatory/observatory.kn",
      "--dry-run",
      "--json",
    ]);
    assert.equal(aud.status, 0, aud.stdout + aud.stderr);
    const payload = JSON.parse(aud.stdout) as { items: unknown[] };
    assert.ok(payload.items.length >= 4);
  });

  it("catches deliberate contradictions in 01-glass-observatory/broken_continuity.kn", () => {
    const res = runCli([
      "check",
      "examples/01-glass-observatory/broken_continuity.kn",
      "--json",
    ]);
    assert.notEqual(res.status, 0);
    const parsed = JSON.parse(res.stdout) as {
      ok: boolean;
      diagnostics: { code: string }[];
    };
    assert.equal(parsed.ok, false);
    const codes = new Set(parsed.diagnostics.map((d) => d.code));
    assert.ok(codes.has("LawViolationError"));
    assert.ok(codes.has("DeadSpeakerError"));
  });

  it("checks multi-episode series 02-orbital-station with --finale and supports JSON checkpoint handoff", () => {
    const dirCheck = runCli(["check", "examples/02-orbital-station", "--finale", "--strict"]);
    assert.equal(dirCheck.status, 0, dirCheck.stdout + dirCheck.stderr);

    const tmp = mkdtempSync(join(tmpdir(), "kanon-pub-"));
    try {
      const cpPath = join(tmp, "ep01.kanon-state.json");
      const saved = runCli([
        "state",
        "examples/02-orbital-station/ep01_blackout.kn",
        "--format",
        "json",
        "--out",
        cpPath,
      ]);
      assert.equal(saved.status, 0, saved.stdout + saved.stderr);

      const bibleDir = resolve("examples/02-orbital-station/bible").replace(/\\/g, "/");
      const resumedEp = join(tmp, "ep02_from_cp.kn");
      writeFileSync(
        resumedEp,
        [
          `import "${bibleDir}/world.kn"`,
          `import "${bibleDir}/cast.kn"`,
          `import "${bibleDir}/laws.kn"`,
          `scene "Beacon_Live" {`,
          `  requires BeaconKey.owner == Devon`,
          `  set world.beacon_sent = true by Devon`,
          `  dialogue Maya: "Signal confirmed."`,
          `}`,
        ].join("\n"),
        "utf8",
      );

      const resumed = runCli([
        "check",
        resumedEp,
        "--from-state",
        cpPath,
        "--finale",
        "--strict",
      ]);
      assert.equal(resumed.status, 0, resumed.stdout + resumed.stderr);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("checks time-loop & flashback example 03-chronicle-loop/clockwork_loop.kn", () => {
    const res = runCli(["check", "examples/03-chronicle-loop/clockwork_loop.kn", "--strict"]);
    assert.equal(res.status, 0, res.stdout + res.stderr);
  });
});
