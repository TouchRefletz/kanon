"use strict";
const fs = require("node:fs");
const path = require("node:path");
const vscode = require("vscode");
const { LanguageClient, TransportKind } = require("vscode-languageclient/node");

let client;

function resolveServerCommand() {
  const cfg = vscode.workspace.getConfiguration("kanon");
  const configured = (cfg.get("serverPath") || "").trim();
  if (configured) {
    return { command: process.execPath, args: [configured, "lsp"] };
  }
  const folders = vscode.workspace.workspaceFolders || [];
  for (const folder of folders) {
    const candidate = path.join(folder.uri.fsPath, "dist", "cli.js");
    if (fs.existsSync(candidate)) {
      return { command: process.execPath, args: [candidate, "lsp"] };
    }
  }
  return { command: "kanon", args: ["lsp"] };
}

function activate(context) {
  const cmd = resolveServerCommand();
  const serverOptions = {
    command: cmd.command,
    args: cmd.args,
    transport: TransportKind.stdio,
  };
  const clientOptions = {
    documentSelector: [{ scheme: "file", language: "kanon" }],
    synchronize: {
      fileEvents: vscode.workspace.createFileSystemWatcher("**/*.kn"),
    },
  };
  client = new LanguageClient(
    "kanon-lsp",
    "Kanon Language Server",
    serverOptions,
    clientOptions,
  );
  context.subscriptions.push(client.start());
}

function deactivate() {
  return client ? client.stop() : undefined;
}

module.exports = { activate, deactivate };
