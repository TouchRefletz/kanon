import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  compileKanon,
  type CompileResult,
  getLspCompletions,
  getLspDefinition,
  getLspDiagnostics,
  getLspHover,
  type LspPosition,
} from "../core/compiler.js";
import { createFsModuleResolver } from "../fs/moduleResolverFs.js";

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: number | string | null;
  method: string;
  params?: Record<string, unknown>;
}

interface OpenDoc {
  uri: string;
  filePath: string;
  text: string;
  result: CompileResult;
}

function uriToPath(uri: string): string {
  if (uri.startsWith("file://")) {
    try {
      return fileURLToPath(uri);
    } catch {
      return uri;
    }
  }
  return uri;
}

function pathToUri(filePath: string, baseDir?: string): string {
  if (filePath.startsWith("file://")) return filePath;
  const abs = baseDir ? resolve(baseDir, filePath) : resolve(filePath);
  return pathToFileURL(abs).toString();
}

function sendMessage(msg: Record<string, unknown>): void {
  const payload = Buffer.from(JSON.stringify(msg), "utf8");
  const header = Buffer.from(`Content-Length: ${payload.length}\r\n\r\n`, "ascii");
  process.stdout.write(header);
  process.stdout.write(payload);
}

function sendResponse(id: number | string | null, result: unknown): void {
  sendMessage({ jsonrpc: "2.0", id, result });
}

function sendNotification(method: string, params: Record<string, unknown>): void {
  sendMessage({ jsonrpc: "2.0", method, params });
}

function compileDocument(uri: string, text: string): OpenDoc {
  const filePath = uriToPath(uri);
  const cwd = filePath.startsWith("<") ? process.cwd() : dirname(filePath);
  const resolver = createFsModuleResolver(cwd);
  const result = compileKanon(text, filePath, { resolver });
  return { uri, filePath, text, result };
}

function publishDiagnosticsFor(doc: OpenDoc): void {
  const diags = getLspDiagnostics(doc.result, doc.filePath).map((d) => ({
    range: d.range,
    severity: d.severity,
    code: d.code,
    source: d.source,
    message: d.message,
    ...(d.relatedInformation
      ? {
          relatedInformation: d.relatedInformation.map((rel) => ({
            location: {
              uri: pathToUri(rel.file, dirname(doc.filePath)),
              range: rel.range,
            },
            message: rel.message,
          })),
        }
      : {}),
  }));
  sendNotification("textDocument/publishDiagnostics", {
    uri: doc.uri,
    diagnostics: diags,
  });
}

export function startLspServer(version = "0.8.0"): Promise<number> {
  const openDocs = new Map<string, OpenDoc>();
  let shutdownRequested = false;
  let buffer: Buffer = Buffer.alloc(0);

  return new Promise<number>((resolveExit) => {
    let finished = false;
    const finish = (code: number): void => {
      if (finished) return;
      finished = true;
      process.stdin.off("data", onData);
      process.stdin.off("end", onEnd);
      process.stdin.pause();
      if (typeof process.stdin.unref === "function") {
        process.stdin.unref();
      }
      resolveExit(code);
    };

    const handleMessage = (msg: JsonRpcRequest): void => {
      const id = msg.id !== undefined ? msg.id : null;
      const params = msg.params ?? {};

      switch (msg.method) {
        case "initialize": {
          sendResponse(id, {
            capabilities: {
              textDocumentSync: 1, // Full document sync
              completionProvider: {
                triggerCharacters: ["."],
              },
              definitionProvider: true,
              hoverProvider: true,
            },
            serverInfo: {
              name: "kanon-lsp",
              version,
            },
          });
          return;
        }
        case "initialized":
          return;
        case "shutdown": {
          shutdownRequested = true;
          sendResponse(id, null);
          return;
        }
        case "exit": {
          finish(shutdownRequested ? 0 : 1);
          return;
        }
        case "textDocument/didOpen": {
          const td = params.textDocument as { uri?: string; text?: string } | undefined;
          if (!td?.uri || typeof td.text !== "string") return;
          const doc = compileDocument(td.uri, td.text);
          openDocs.set(td.uri, doc);
          publishDiagnosticsFor(doc);
          return;
        }
        case "textDocument/didChange": {
          const td = params.textDocument as { uri?: string } | undefined;
          const changes = params.contentChanges as { text?: string }[] | undefined;
          const lastChange = changes && changes.length > 0 ? changes[changes.length - 1] : undefined;
          if (!td?.uri || typeof lastChange?.text !== "string") return;
          const doc = compileDocument(td.uri, lastChange.text);
          openDocs.set(td.uri, doc);
          publishDiagnosticsFor(doc);
          return;
        }
        case "textDocument/didSave": {
          const td = params.textDocument as { uri?: string } | undefined;
          if (!td?.uri) return;
          const existing = openDocs.get(td.uri);
          if (!existing) return;
          const nextText = typeof params.text === "string" ? params.text : existing.text;
          const doc = compileDocument(td.uri, nextText);
          openDocs.set(td.uri, doc);
          publishDiagnosticsFor(doc);
          return;
        }
        case "textDocument/didClose": {
          const td = params.textDocument as { uri?: string } | undefined;
          if (!td?.uri) return;
          openDocs.delete(td.uri);
          sendNotification("textDocument/publishDiagnostics", {
            uri: td.uri,
            diagnostics: [],
          });
          return;
        }
        case "textDocument/completion": {
          const td = params.textDocument as { uri?: string } | undefined;
          const pos = params.position as LspPosition | undefined;
          const doc = td?.uri ? openDocs.get(td.uri) : undefined;
          if (!doc || !pos) {
            sendResponse(id, []);
            return;
          }
          sendResponse(id, getLspCompletions(doc.text, doc.result, pos));
          return;
        }
        case "textDocument/definition": {
          const td = params.textDocument as { uri?: string } | undefined;
          const pos = params.position as LspPosition | undefined;
          const doc = td?.uri ? openDocs.get(td.uri) : undefined;
          if (!doc || !pos) {
            sendResponse(id, null);
            return;
          }
          const loc = getLspDefinition(doc.text, doc.result, pos);
          if (!loc) {
            sendResponse(id, null);
            return;
          }
          sendResponse(id, {
            uri: pathToUri(loc.file, dirname(doc.filePath)),
            range: loc.range,
          });
          return;
        }
        case "textDocument/hover": {
          const td = params.textDocument as { uri?: string } | undefined;
          const pos = params.position as LspPosition | undefined;
          const doc = td?.uri ? openDocs.get(td.uri) : undefined;
          if (!doc || !pos) {
            sendResponse(id, null);
            return;
          }
          sendResponse(id, getLspHover(doc.text, doc.result, pos));
          return;
        }
        default: {
          if (msg.id !== undefined) {
            sendMessage({
              jsonrpc: "2.0",
              id: msg.id,
              error: { code: -32601, message: `Method not found: ${msg.method}` },
            });
          }
        }
      }
    };

    const onData = (chunk: Buffer): void => {
      buffer = Buffer.concat([buffer, chunk]);
      while (true) {
        const headerEnd = buffer.indexOf("\r\n\r\n");
        if (headerEnd === -1) break;
        const headerText = buffer.subarray(0, headerEnd).toString("ascii");
        const m = /Content-Length:\s*(\d+)/i.exec(headerText);
        if (!m) {
          buffer = buffer.subarray(headerEnd + 4);
          continue;
        }
        const length = Number.parseInt(m[1]!, 10);
        const messageStart = headerEnd + 4;
        if (buffer.length < messageStart + length) break;
        const body = buffer.subarray(messageStart, messageStart + length).toString("utf8");
        buffer = buffer.subarray(messageStart + length);
        try {
          const parsed = JSON.parse(body) as JsonRpcRequest;
          handleMessage(parsed);
        } catch {
          sendMessage({
            jsonrpc: "2.0",
            id: null,
            error: { code: -32700, message: "Parse error" },
          });
        }
      }
    };

    const onEnd = (): void => {
      finish(shutdownRequested ? 0 : 0);
    };

    process.stdin.on("data", onData);
    process.stdin.on("end", onEnd);
    process.stdin.resume();
  });
}
