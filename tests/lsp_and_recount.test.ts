import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, it } from "node:test";
import {
  compileKanon,
  exportToFountain,
  getLspCompletions,
  getLspDefinition,
  getLspDiagnostics,
  getLspHover,
  InMemoryModuleResolver,
} from "../dist/core/compiler.js";

const CLI = resolve("dist/cli.js");

function encodeRpc(msg: Record<string, unknown>): Buffer {
  const body = Buffer.from(JSON.stringify(msg), "utf8");
  const header = Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "ascii");
  return Buffer.concat([header, body]);
}

function createRpcReader(stream: NodeJS.ReadableStream): {
  next: (predicate?: (m: Record<string, unknown>) => boolean, timeoutMs?: number) => Promise<Record<string, unknown>>;
} {
  let buf: Buffer = Buffer.alloc(0);
  const queue: Record<string, unknown>[] = [];
  const waiters: {
    predicate: (m: Record<string, unknown>) => boolean;
    resolve: (m: Record<string, unknown>) => void;
    reject: (err: Error) => void;
    timer: NodeJS.Timeout;
  }[] = [];

  const flush = (): void => {
    while (queue.length > 0 && waiters.length > 0) {
      let matched = false;
      for (let i = 0; i < waiters.length; i++) {
        const w = waiters[i]!;
        const qIdx = queue.findIndex(w.predicate);
        if (qIdx >= 0) {
          const msg = queue.splice(qIdx, 1)[0]!;
          waiters.splice(i, 1);
          clearTimeout(w.timer);
          w.resolve(msg);
          matched = true;
          break;
        }
      }
      if (!matched) break;
    }
  };

  stream.on("data", (chunk: Buffer) => {
    buf = Buffer.concat([buf, chunk]);
    while (true) {
      const headerEnd = buf.indexOf("\r\n\r\n");
      if (headerEnd === -1) break;
      const header = buf.subarray(0, headerEnd).toString("ascii");
      const m = /Content-Length:\s*(\d+)/i.exec(header);
      if (!m) {
        buf = buf.subarray(headerEnd + 4);
        continue;
      }
      const len = Number.parseInt(m[1]!, 10);
      const start = headerEnd + 4;
      if (buf.length < start + len) break;
      const json = buf.subarray(start, start + len).toString("utf8");
      buf = buf.subarray(start + len);
      queue.push(JSON.parse(json) as Record<string, unknown>);
      flush();
    }
  });

  return {
    next(predicate = () => true, timeoutMs = 5000) {
      const qIdx = queue.findIndex(predicate);
      if (qIdx >= 0) {
        return Promise.resolve(queue.splice(qIdx, 1)[0]!);
      }
      return new Promise((resolveMsg, rejectMsg) => {
        const timer = setTimeout(() => {
          const idx = waiters.findIndex((w) => w.timer === timer);
          if (idx >= 0) waiters.splice(idx, 1);
          rejectMsg(new Error(`Timed out waiting for LSP message after ${timeoutMs}ms`));
        }, timeoutMs);
        waiters.push({ predicate, resolve: resolveMsg, reject: rejectMsg, timer });
      });
    },
  };
}

describe("Kanon v0.8.0 — Recount Scenes & LSP", () => {
  it("supports recount scene isolation, contradiction diffing, validation, Fountain export, and CLI JSON", () => {
    // Missing `by <Witness>` is a parse error
    const missingBy = compileKanon(
      `
      location Lobby
      character Vera { state { alive = true, location = Lobby } }
      recount scene "Bad" { dialogue Vera: "No witness." }
      `,
      "bad_recount.kn",
    );
    assert.equal(missingBy.ok, false);
    assert.ok(missingBy.diagnostics.some((d) => d.code === "ParseError"));

    // Invalid witness type is rejected by checker
    const badWitness = compileKanon(
      `
      location Lobby
      recount scene "BadWitness" by Lobby {}
      `,
      "bad_witness.kn",
    );
    assert.equal(badWitness.ok, false);
    assert.ok(badWitness.diagnostics.some((d) => d.code === "TypeMismatchError"));

    // Conflicting recount vs truthful recount: main timeline remains untouched
    const src = `
      location Vault
      location Lobby { adjacent = [Vault] }
      item Keycard { owner = Alice }
      character Alice { state { alive = true, location = Lobby } }
      character Bob { state { alive = true, location = Lobby } }
      world { var alarm_set: Bool = false }
      scene "Canon_Event" {
        requires Keycard.owner == Alice
        dialogue Alice: "I still have the keycard."
      }
      recount scene "Bobs_Account" by Bob {
        move Alice to Vault
        set world.alarm_set = true by Bob
        dialogue Bob: "Alice ran into the vault and tripped the alarm!"
      }
      recount scene "Truthful_Account" by Alice {
        dialogue Alice: "Nothing changed at all."
      }
      scene "Aftermath" {
        requires Alice.location == Lobby
        requires world.alarm_set == false
        dialogue Bob: "Okay, maybe I remembered wrong."
      }
    `;
    const compiled = compileKanon(src, "rashomon.kn");
    assert.equal(compiled.ok, true, JSON.stringify(compiled.diagnostics));
    assert.ok(compiled.recountReports && compiled.recountReports.length === 2);

    const bobRep = compiled.recountReports.find((r) => r.scene === "Bobs_Account")!;
    assert.equal(bobRep.witness, "Bob");
    assert.equal(bobRep.baseScene, "Canon_Event");
    assert.ok(bobRep.contradictions.some((c) => c.path === "world.alarm_set"));
    assert.ok(bobRep.contradictions.some((c) => c.path === "characters.Alice.location"));

    const aliceRep = compiled.recountReports.find((r) => r.scene === "Truthful_Account")!;
    assert.equal(aliceRep.contradictions.length, 0);

    // Fountain export labels recount heading
    const fountain = exportToFountain(compiled, { title: "Accounts" });
    assert.match(fountain.text, /RECOUNT \(BY BOB\)/);

    // CLI check --json surfaces recountReports
    const tmp = mkdtempSync(join(tmpdir(), "kanon-recount-"));
    try {
      const f = join(tmp, "rashomon.kn");
      writeFileSync(f, src, "utf8");
      const out = execFileSync(process.execPath, [CLI, "check", f, "--json"], {
        encoding: "utf8",
      });
      const json = JSON.parse(out) as { recountReports?: { scene: string }[] };
      assert.equal(json.recountReports?.length, 2);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("provides pure LSP diagnostics, dot-completions, cross-file go-to-definition, and live-state hover", () => {
    const bibleSrc = [
      "location Hall",
      "location Study { adjacent = [Hall] }",
      "fact SecretKey { truth = true, description = \"Hidden in the study.\" }",
      "character Elena {",
      '  name = "Elena Vance"',
      "  state { alive = true, location = Hall, var stress: Int = 1 }",
      "}",
      "item Diary { owner = Elena }",
      "world { var locked: Bool = true }",
    ].join("\n");

    const epSrc = [
      'import "bible.kn"',
      'scene "Discovery" {',
      "  move Elena to Study",
      "  observe Elena SecretKey via \"saw it under the desk\"",
      "  set world.locked = false by Elena",
      "  set Elena.stress = 5",
      '  dialogue Elena: "Found it."',
      "}",
      'scene "CheckDot" {',
      "  requires world.locked == false",
      "  requires Elena.stress == 5",
      "  requires Diary.owner == Elena",
      "}",
    ].join("\n");

    const resolver = new InMemoryModuleResolver({
      "/proj/bible.kn": bibleSrc,
      "/proj/ep.kn": epSrc,
    });
    const compiled = compileKanon(epSrc, "/proj/ep.kn", { resolver });
    assert.equal(compiled.ok, true, JSON.stringify(compiled.diagnostics));

    // Diagnostics scoped to active file only
    const diags = getLspDiagnostics(compiled, "/proj/ep.kn");
    assert.equal(diags.length, 0);

    // Dot completions for world., Elena., Diary.
    const worldComps = getLspCompletions(epSrc, compiled, { line: 9, character: 17 });
    assert.ok(worldComps.some((c) => c.label === "locked"));

    const elenaComps = getLspCompletions(epSrc, compiled, { line: 10, character: 17 });
    assert.ok(elenaComps.some((c) => c.label === "alive"));
    assert.ok(elenaComps.some((c) => c.label === "stress"));

    const diaryComps = getLspCompletions(epSrc, compiled, { line: 11, character: 17 });
    assert.ok(diaryComps.some((c) => c.label === "owner"));

    // Cross-file go-to-definition (`Elena` on line 2 -> bible.kn)
    const def = getLspDefinition(epSrc, compiled, { line: 2, character: 8 });
    assert.ok(def);
    assert.match(def.file, /bible\.kn$/);
    assert.equal(def.range.start.line, 3);

    // Live-state hover inside scene "Discovery" reflects post-scene compiled state
    const hoverElena = getLspHover(epSrc, compiled, { line: 2, character: 8 });
    assert.ok(hoverElena);
    assert.match(hoverElena.contents.value, /Study/);
    assert.match(hoverElena.contents.value, /SecretKey: Knows/);
    assert.match(hoverElena.contents.value, /stress=5/);

    const hoverLocked = getLspHover(epSrc, compiled, { line: 4, character: 13 });
    assert.ok(hoverLocked);
    assert.match(hoverLocked.contents.value, /world\.locked/);
    assert.match(hoverLocked.contents.value, /`false`/);
  });

  it("runs `kanon lsp` over stdio JSON-RPC 2.0 end-to-end", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "kanon-lsp-"));
    const child = spawn(process.execPath, [CLI, "lsp"], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    const reader = createRpcReader(child.stdout);

    try {
      const filePath = join(tmp, "live.kn");
      const docUri = pathToFileURL(filePath).toString();
      const docText = [
        "location Atrium",
        "character Nora { state { alive = true, location = Atrium } }",
        'scene "Intro" {',
        '  dialogue Nora: "Checking live diagnostics."',
        "}",
      ].join("\n");
      writeFileSync(filePath, docText, "utf8");

      // 1. initialize
      child.stdin.write(
        encodeRpc({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { processId: process.pid, rootUri: pathToFileURL(tmp).toString(), capabilities: {} },
        }),
      );
      const initResp = await reader.next((m) => m.id === 1);
      const caps = (initResp.result as { capabilities: Record<string, unknown> }).capabilities;
      assert.equal(caps.hoverProvider, true);
      assert.equal(caps.definitionProvider, true);

      // 2. didOpen -> expect clean publishDiagnostics
      child.stdin.write(encodeRpc({ jsonrpc: "2.0", method: "initialized", params: {} }));
      child.stdin.write(
        encodeRpc({
          jsonrpc: "2.0",
          method: "textDocument/didOpen",
          params: { textDocument: { uri: docUri, languageId: "kanon", version: 1, text: docText } },
        }),
      );
      const diagNotif = await reader.next(
        (m) => m.method === "textDocument/publishDiagnostics",
      );
      assert.equal((diagNotif.params as { diagnostics: unknown[] }).diagnostics.length, 0);

      // 3. hover on Nora
      child.stdin.write(
        encodeRpc({
          jsonrpc: "2.0",
          id: 2,
          method: "textDocument/hover",
          params: { textDocument: { uri: docUri }, position: { line: 3, character: 12 } },
        }),
      );
      const hoverResp = await reader.next((m) => m.id === 2);
      const hoverVal = (hoverResp.result as { contents: { value: string } }).contents.value;
      assert.match(hoverVal, /Atrium/);

      // 4. definition on Nora
      child.stdin.write(
        encodeRpc({
          jsonrpc: "2.0",
          id: 3,
          method: "textDocument/definition",
          params: { textDocument: { uri: docUri }, position: { line: 3, character: 12 } },
        }),
      );
      const defResp = await reader.next((m) => m.id === 3);
      assert.equal((defResp.result as { range: { start: { line: number } } }).range.start.line, 1);

      // 5. shutdown + exit
      child.stdin.write(encodeRpc({ jsonrpc: "2.0", id: 4, method: "shutdown" }));
      await reader.next((m) => m.id === 4);
      child.stdin.write(encodeRpc({ jsonrpc: "2.0", method: "exit" }));

      const exitCode = await new Promise<number | null>((res, rej) => {
        const timer = setTimeout(() => {
          rej(new Error("Timed out waiting for LSP process to exit after 'exit' notification"));
        }, 5000);
        child.once("exit", (code) => {
          clearTimeout(timer);
          res(code);
        });
      });
      assert.equal(exitCode, 0);
    } finally {
      child.kill();
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
