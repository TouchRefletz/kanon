#!/usr/bin/env node
import { setMaxListeners } from "node:events";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_GEMINI_MODEL,
  GeminiAuditProvider,
} from "./adapters/gemini.js";
import {
  DEFAULT_DECISIONS_MODEL,
  type DecisionsRequest,
  GeminiDecisionsProvider,
} from "./adapters/geminiDecisions.js";
import { parseApiKeys } from "./adapters/keyPool.js";
import {
  type LockfileMode,
  readLockfileFromDisk,
  resolveEpisodeLockfileForReport,
  resolveLockfilePath,
  writeLockfileToDisk,
} from "./audit/lockfileFs.js";
import {
  readVerifySourceCacheFromDisk,
  resolveVerifySourceCachePath,
  writeVerifySourceCacheToDisk,
} from "./audit/verifySourceCacheFs.js";
import {
  type AuditPayload,
  type AuditProvider,
  type AuditRunReport,
  AuditRunner,
  buildVerifySourceDecisionsRequest,
  compileKanon,
  dismissAuditItem,
  exportToFountain,
  finalizeAuditPayload,
  finalizeVerifySourceSummary,
  formatDiagnosticAnsi,
  formatStateMarkdown,
  formatVerifySourceReportText,
  LockfileError,
  pruneLockfile,
  runVerifySourceLayer1,
  scoreVerifySourceDecisionsResponse,
  serializeStateCheckpoint,
  VERIFY_SOURCE_PROMPT_VERSION,
} from "./core/compiler.js";
import { tokenize } from "./core/lexer.js";
import type { KanonLockfile } from "./core/lockfile.js";
import { parse } from "./core/parser.js";
import {
  buildForensicReport,
  type EpisodeReportInput,
  formatForensicReportMarkdown,
} from "./core/report.js";
import { createFsModuleResolver } from "./fs/moduleResolverFs.js";
import { readStateCheckpointFromDisk } from "./fs/stateFs.js";
import { startLspServer } from "./lsp/server.js";

const VERSION = "0.8.5";

const ANSI = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  red: "\x1b[31m",
  yellow: "\x1b[33m",
  green: "\x1b[32m",
  cyan: "\x1b[36m",
  dim: "\x1b[2m",
};

function paint(text: string, color: string, useColor: boolean): string {
  return useColor ? `${color}${text}${ANSI.reset}` : text;
}

function printHelp(): void {
  console.log(`Kanon v${VERSION} — Narrative continuity verification language (.kn)

Usage:
  kanon check <file.kn | dir> [--json] [--no-color] [--finale] [--strict] [--from-state <path>] [--audit-scope <mode>]
  kanon state <file.kn> [--format md|json] [--out <path>] [--chars <a,b>] [--locations <x,y>] [--compact] [--from-state <path>] [--finale] [--no-color]
  kanon export <file.kn> [--format fountain] [--out <path>] [--title <text>] [--include-notes] [--from-state <path>] [--finale] [--strict] [--no-color]
  kanon audit <file.kn> [options]
  kanon report <dir> [--format md|json] [--json] [--out <path>] [--top <N>] [--lock-mode <mode>] [--audit-scope <mode>] [--max-facts <n>]
  kanon dismiss <file.kn> <item-id> --reason "<text>" [--lock <path>] [--lock-mode <mode>] [--from-state <path>] [--finale] [--audit-scope <mode>] [--max-facts <n>]
  kanon verify-source <file.kn> --source <roteiro.md|roteiro.fountain> [options]
  kanon lsp
  kanon --help
  kanon --version

Commands:
  check    Lex, parse, type-check, and execute scenes deterministically (accepts a file or directory).
  state    Export compiled canon state as a Markdown writer dossier (default) or kanon.state.v1 JSON checkpoint.
  export   Export compiled episode scenes deterministically to Fountain (.fountain) screenplay format (0 tokens).
  lsp      Start the zero-dependency Kanon Language Server (JSON-RPC 2.0 over stdio).
  audit    Build the semantic audit payload and run Gemini Decisions auditing (default, 0 output tokens).
           Reads GEMINI_API_KEYS (comma-separated pool) with fallback to GEMINI_API_KEY.
           Options:
             --dry-run                Output JSON payload offline (no API call)
             --json                   Machine-readable JSON output
             --no-color               Disable ANSI colors
             --finale                 Enforce closure of open 'scope = series' temporal obligations
             --from-state <path>      Resume from a serialized kanon.state.v1 JSON checkpoint
             --provider <mode>        decisions (default) | generate
             --model <name>           Model name (default: ${DEFAULT_DECISIONS_MODEL} or ${DEFAULT_GEMINI_MODEL})
             --lock <path>            Explicit path to lockfile
             --lock-mode <mode>       auto (default) | per-file | legacy
             --refresh                Ignore cached receipts (keeps human dismissals)
             --prune                  Remove stale lockfile entries not in current script (cannot combine with filters)
             --concurrency <n>        Max parallel API requests, 1..20 (default: 2)
             --tpm <n>                Max tokens per minute per API key (sliding 60s window)
             --rpm <n>                Max requests per minute per API key (sliding 60s window)
             --audit-scope <mode>     auto (default) | scoped | full
             --max-facts <n>          Max relevant facts per scoped audit item (default: 25)
             --only-overrides         Audit only override items
             --only-scenes            Audit only scene-level items
             --scene <name>           Audit only items from the named scene
  report        Aggregate hard checks, overrides, audit verdicts, category rankings, and worst inconsistencies across a directory.
  dismiss       Record a human dismissal locked strictly to an audit item hash in the lockfile.
  verify-source Validate scene-by-scene fidelity against a .md/.fountain source (Layer 1 deterministic + Layer 2 Decisions API).
                Options:
                  --source <path>              Source screenplay/transcript (.md or .fountain)
                  --source-format md|fountain  Override format auto-detection
                  --deterministic-only         Run Layer 1 only (0 tokens, offline)
                  --dry-run                    Run Layer 1 and emit Layer 2 Decisions requests offline
                  --strict                     Promote MissingSourceAnchor/UncoveredSourceCharacter/EphemeralLocationOccupied to errors
                  --strict-dialogue-coverage   Warn on individual omitted source dialogue lines
                  --scene <name>               Verify only the named scene
                  --model <name>               Decisions model (default: ${DEFAULT_DECISIONS_MODEL})
                  --cache <path>               Explicit path to .verify-source.lock
                  --refresh                    Ignore cached Layer 2 results
                  --concurrency <n>            Max parallel Layer 2 requests, 1..20 (default: 2)
                  --tpm <n> / --rpm <n>        Rate limits per API key
                  --from-state <path>          Resume from a serialized kanon.state.v1 JSON checkpoint
                  --json                       Machine-readable JSON output
                  --out <path>                 Write output to file
                  --no-color                   Disable ANSI colors
`);
}

function readScript(filePath: string): { source: string; displayPath: string } | null {
  try {
    const source = readFileSync(filePath, "utf8");
    return { source, displayPath: filePath.replace(/\\/g, "/") };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`error: could not read file '${filePath}': ${msg}`);
    return null;
  }
}

function compareEpisodeNames(a: string, b: string): number {
  const re = /(\d+|\D+)/g;
  const pa = a.toLowerCase().match(re) ?? [];
  const pb = b.toLowerCase().match(re) ?? [];
  const len = Math.min(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const sa = pa[i]!;
    const sb = pb[i]!;
    const na = /^\d+$/.test(sa);
    const nb = /^\d+$/.test(sb);
    if (na && nb) {
      const diff = Number(sa) - Number(sb);
      if (diff !== 0) return diff;
    } else if (sa !== sb) {
      return sa < sb ? -1 : 1;
    }
  }
  return a < b ? -1 : a > b ? 1 : 0;
}

function normalizeFlagArgs(rawArgs: string[], valueFlags: ReadonlySet<string>): string[] {
  const out: string[] = [];
  for (const arg of rawArgs) {
    if (arg.startsWith("--")) {
      const eqIdx = arg.indexOf("=");
      if (eqIdx > 2) {
        const flagName = arg.slice(0, eqIdx);
        if (valueFlags.has(flagName)) {
          out.push(flagName, arg.slice(eqIdx + 1));
          continue;
        }
      }
    }
    out.push(arg);
  }
  return out;
}

function parseStrictPositiveInt(val: string | undefined): number | null {
  if (!val || !/^\d+$/.test(val)) return null;
  const parsed = Number.parseInt(val, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 1) return null;
  return parsed;
}

function collectEpisodeFilesRecursive(rootDir: string): string[] {
  const absRoot = resolve(rootDir);
  const results: string[] = [];

  const walk = (dir: string): void => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
        compareEpisodeNames(a.name, b.name),
      );
    } catch (err) {
      console.error(`warning: could not read directory '${dir}': ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".") || entry.name === "node_modules" || entry.name === "dist") {
        continue;
      }
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name.toLowerCase() === "bible") continue;
        walk(full);
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith(".kn")) {
        try {
          const src = readFileSync(full, "utf8");
          const lexed = tokenize(src, full);
          const parsed = parse(lexed.tokens, src, full);
          const hasScenes = parsed.program.declarations.some((d) => d.kind === "SceneDecl");
          const hasSyntaxErrors =
            lexed.diagnostics.some((d) => d.severity === "error") ||
            parsed.diagnostics.some((d) => d.severity === "error");
          if (hasScenes || hasSyntaxErrors) {
            results.push(full);
          }
        } catch {
          // Include unreadable/broken files so check/report surfaces the error
          results.push(full);
        }
      }
    }
  };

  walk(absRoot);
  return results;
}

function findContinuedEpisodeTargets(epFiles: readonly string[]): Set<string> {
  const continued = new Set<string>();
  const resolver = createFsModuleResolver();
  for (const fullPath of epFiles) {
    try {
      const src = readFileSync(fullPath, "utf8");
      const lexed = tokenize(src, fullPath);
      const parsed = parse(lexed.tokens, src, fullPath);
      for (const d of parsed.program.declarations) {
        if (d.kind === "ContinuesDecl" && !d.path.toLowerCase().endsWith(".json")) {
          const targetAbs = resolve(dirname(resolve(fullPath)), d.path);
          const canon = resolver.canonicalize ? resolver.canonicalize(targetAbs) : targetAbs.replace(/\\/g, "/");
          continued.add(canon);
        }
      }
    } catch {
      // Ignore unreadable files here; they will fail during compilation
    }
  }
  return continued;
}

function deriveSeasonName(rootDir: string, filePath: string): string {
  const rel = relative(resolve(rootDir), resolve(filePath)).replace(/\\/g, "/");
  const slash = rel.indexOf("/");
  if (slash === -1) return "root";
  return rel.slice(0, slash);
}

function parseLockMode(val: string | undefined): LockfileMode | null {
  if (val === "auto" || val === "per-file" || val === "legacy") return val;
  return null;
}

function parseAuditScope(val: string | undefined): "auto" | "scoped" | "full" | null {
  if (val === "auto" || val === "scoped" || val === "full") return val;
  return null;
}

function printAuditReport(
  report: AuditRunReport,
  warningsCount: number,
  useColor: boolean,
  lockPath: string,
): void {
  console.log(
    paint("=== HARD CHECK (Deterministic Compiler) ===", ANSI.bold + ANSI.cyan, useColor),
  );
  console.log(
    `${paint("OK", ANSI.bold + ANSI.green, useColor)} — 0 errors, ${warningsCount} ${warningsCount === 1 ? "warning" : "warnings"}`,
  );
  console.log();

  console.log(
    paint(
      `=== SEMANTIC AUDIT (AI Probabilistic — model: ${report.model}) ===`,
      ANSI.bold + ANSI.cyan,
      useColor,
    ),
  );

  for (const item of report.results) {
    if (item.status === "dismissed") {
      console.log(
        `${paint("AUDIT DISMISSED", ANSI.bold + ANSI.dim, useColor)} [${item.id}] (${item.scene}, ${item.kind}): ${item.dismiss.reason}`,
      );
      continue;
    }

    if (item.status === "unreliable") {
      console.log(
        `${paint("AUDIT UNRELIABLE", ANSI.bold + ANSI.red, useColor)} [${item.id}] (${item.scene}, ${item.kind}) — NOT cached in lockfile`,
      );
      for (const issue of item.issues) {
        console.log(`  - [${issue.reason}] ${issue.message}`);
      }
      continue;
    }

    const r = item.receipt;
    const cacheTag = item.fromCache ? paint(" [cached]", ANSI.dim, useColor) : "";

    if (r.verdict === "PASS") {
      continue;
    }

    const badge =
      r.verdict === "FAIL"
        ? paint("AUDIT FAIL", ANSI.bold + ANSI.red, useColor)
        : paint("AUDIT WARN", ANSI.bold + ANSI.yellow, useColor);

    console.log(`${badge} [${item.id}] (${item.scene}, ${item.kind}, ${r.category})${cacheTag}`);
    console.log(`  explanation: ${r.explanation}`);
    if (r.tensions_found.length > 0) {
      console.log(`  tensions: ${r.tensions_found.join(" | ")}`);
    }
    if (r.defense_argument.trim().length > 0) {
      console.log(`  defense: ${r.defense_argument}`);
    }
    if (r.cited_facts.length > 0) {
      console.log(`  cited_facts: ${r.cited_facts.join(", ")}`);
    }
    if (r.cited_entities.length > 0) {
      console.log(`  cited_entities: ${r.cited_entities.join(", ")}`);
    }
    const quotedFile = /\s/.test(report.file) ? JSON.stringify(report.file) : report.file;
    console.log(
      paint(
        `  = dismiss: kanon dismiss ${quotedFile} ${item.id} --reason "..."`,
        ANSI.dim,
        useColor,
      ),
    );
  }

  const passedItems = report.results.filter(
    (r) => r.status === "verified" && r.receipt.verdict === "PASS",
  );
  if (passedItems.length > 0) {
    console.log(
      `${paint("AUDIT PASS", ANSI.bold + ANSI.green, useColor)}: ${passedItems.length} item(s) verified clean.`,
    );
  }

  if (report.expiredDismissals.length > 0) {
    console.log();
    console.log(
      paint(
        `note: ${report.expiredDismissals.length} expired human dismissal(s) no longer match current script hashes:`,
        ANSI.yellow,
        useColor,
      ),
    );
    for (const d of report.expiredDismissals) {
      console.log(`  - ${d.id}: ${d.reason}`);
    }
  }

  if (report.lockfileDirty) {
    console.log(paint(`lockfile updated: ${lockPath.replace(/\\/g, "/")}`, ANSI.dim, useColor));
  }

  console.log();
  const statusLabel = report.aborted
    ? paint("ABORTED", ANSI.bold + ANSI.yellow, useColor)
    : report.ok
      ? paint("OK", ANSI.bold + ANSI.green, useColor)
      : paint("FAILED", ANSI.bold + ANSI.red, useColor);
  const s = report.summary;
  console.log(
    `AUDIT ${statusLabel}: ${basename(report.file)} (model=${report.model}) — total=${s.total} | pass=${s.pass} warn=${s.warn} fail=${s.fail} unreliable=${s.unreliable} dismissed=${s.dismissed} | cached=${s.cacheHits} audited=${s.providerCalls}`,
  );
}

function writeTextOutput(content: string, outPath?: string): void {
  if (!outPath) {
    process.stdout.write(content.endsWith("\n") ? content : `${content}\n`);
    return;
  }
  const abs = resolve(outPath);
  const dir = dirname(abs);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  writeFileSync(abs, content.endsWith("\n") ? content : `${content}\n`, "utf8");
}

function loadDotEnvFiles(): void {
  const cliDir = dirname(fileURLToPath(import.meta.url));
  const candidates = new Set<string>([
    resolve(process.cwd(), ".env"),
    resolve(cliDir, "..", ".env"),
  ]);
  for (const envPath of candidates) {
    if (!existsSync(envPath)) continue;
    let raw: string;
    try {
      raw = readFileSync(envPath, "utf8");
    } catch {
      continue;
    }
    if (raw.charCodeAt(0) === 0xfeff) {
      raw = raw.slice(1);
    }
    for (const line of raw.split(/\r?\n/)) {
      let trimmed = line.trim();
      if (trimmed.length === 0 || trimmed.startsWith("#")) continue;
      if (trimmed.startsWith("export ") || trimmed.startsWith("export\t")) {
        trimmed = trimmed.slice(6).trim();
      }
      const eqIdx = trimmed.indexOf("=");
      if (eqIdx <= 0) continue;
      const key = trimmed.slice(0, eqIdx).trim();
      if (key.length === 0 || process.env[key] !== undefined) continue;
      let val = trimmed.slice(eqIdx + 1).trim();
      if (val.startsWith('"') || val.startsWith("'")) {
        const quote = val[0]!;
        const endQuote = val.indexOf(quote, 1);
        if (endQuote !== -1) {
          val = val.slice(1, endQuote);
        } else {
          val = val.slice(1);
        }
      } else {
        const hashIdx = val.indexOf(" #");
        const tabHashIdx = val.indexOf("\t#");
        const commentIdx =
          hashIdx === -1 ? tabHashIdx : tabHashIdx === -1 ? hashIdx : Math.min(hashIdx, tabHashIdx);
        if (commentIdx !== -1) {
          val = val.slice(0, commentIdx).trim();
        }
      }
      process.env[key] = val;
    }
  }
}

async function main(): Promise<number> {
  loadDotEnvFiles();
  const args = process.argv.slice(2);

  if (args.length === 0 || args[0] === "--help" || args[0] === "-h") {
    printHelp();
    return 0;
  }

  if (args[0] === "--version" || args[0] === "-v") {
    console.log(VERSION);
    return 0;
  }

  const command = args[0];
  const rest = args.slice(1);
  if (
    command !== "check" &&
    command !== "state" &&
    command !== "export" &&
    command !== "audit" &&
    command !== "report" &&
    command !== "dismiss" &&
    command !== "verify-source" &&
    command !== "lsp"
  ) {
    console.error(`error: unknown command '${command}'. Run 'kanon --help' for usage.`);
    return 1;
  }

  if (command === "lsp") {
    return await startLspServer(VERSION);
  }

  const noColorEnv = process.env["NO_COLOR"];
  const envNoColor = noColorEnv !== undefined && noColorEnv !== "";

  if (command === "dismiss") {
    const normRest = normalizeFlagArgs(
      rest,
      new Set(["--reason", "--lock", "--lock-mode", "--from-state", "--audit-scope", "--max-facts"]),
    );
    let reason: string | undefined;
    let explicitLock: string | undefined;
    let lockMode: LockfileMode = "auto";
    let fromStatePath: string | undefined;
    let finaleFlag = false;
  let strictFlag = false;
    let auditScope: "auto" | "scoped" | "full" = "auto";
    let maxFacts: number | undefined;
    const positional: string[] = [];

    for (let i = 0; i < normRest.length; i++) {
      const arg = normRest[i]!;
      if (arg === "--reason") {
        const val = normRest[i + 1];
        if (val === undefined) {
          console.error("error: missing value for '--reason'.");
          return 1;
        }
        reason = val;
        i += 1;
      } else if (arg === "--lock") {
        const val = normRest[i + 1];
        if (!val || val.startsWith("-")) {
          console.error("error: missing value for '--lock'.");
          return 1;
        }
        explicitLock = val;
        i += 1;
      } else if (arg === "--lock-mode") {
        const parsed = parseLockMode(normRest[i + 1]);
        if (!parsed) {
          console.error("error: '--lock-mode' must be 'auto', 'per-file', or 'legacy'.");
          return 1;
        }
        lockMode = parsed;
        i += 1;
      } else if (arg === "--from-state") {
        const val = normRest[i + 1];
        if (!val || val.startsWith("-")) {
          console.error("error: missing value for '--from-state'.");
          return 1;
        }
        fromStatePath = val;
        i += 1;
      } else if (arg === "--finale") {
        finaleFlag = true;
      } else if (arg === "--audit-scope") {
        const parsed = parseAuditScope(normRest[i + 1]);
        if (!parsed) {
          console.error("error: '--audit-scope' must be 'auto', 'scoped', or 'full'.");
          return 1;
        }
        auditScope = parsed;
        i += 1;
      } else if (arg === "--max-facts") {
        const parsed = parseStrictPositiveInt(normRest[i + 1]);
        if (parsed === null) {
          console.error("error: '--max-facts' must be a positive integer.");
          return 1;
        }
        maxFacts = parsed;
        i += 1;
      } else if (arg.startsWith("-")) {
        console.error(`error: unknown option '${arg}' for 'dismiss'. Run 'kanon --help' for usage.`);
        return 1;
      } else {
        positional.push(arg);
      }
    }

    if (positional.length > 2) {
      console.error(`error: unexpected argument '${positional[2]}'.`);
      return 1;
    }
    const filePath = positional[0];
    const itemId = positional[1];
    if (!filePath || !itemId) {
      console.error('error: usage: kanon dismiss <file.kn> <item-id> --reason "<text>" [--lock <path>] [--lock-mode <mode>]');
      return 1;
    }
    if (!reason || reason.trim().length === 0) {
      console.error('error: missing non-empty --reason "<text>" for \'dismiss\'.');
      return 1;
    }
    let initialState;
    if (fromStatePath) {
      try {
        initialState = readStateCheckpointFromDisk(fromStatePath);
      } catch (err) {
        console.error(`error: failed to load checkpoint '${fromStatePath}': ${err instanceof Error ? err.message : String(err)}`);
        return 1;
      }
    }
    const loaded = readScript(filePath);
    if (!loaded) return 1;
    const result = compileKanon(loaded.source, loaded.displayPath, {
      resolver: createFsModuleResolver(),
      finale: finaleFlag,
      auditScope,
      ...(initialState ? { initialState } : {}),
      ...(maxFacts !== undefined ? { maxAuditFacts: maxFacts } : {}),
    });
    if (!result.ok || !result.auditPayload) {
      console.error(
        `error: cannot dismiss item for '${filePath}' due to ${result.summary.errors} compilation error(s).`,
      );
      return 1;
    }
    const exists = result.auditPayload.items.some((it) => it.id === itemId);
    if (!exists) {
      console.error(`error: audit item '${itemId}' was not found in '${filePath}'.`);
      return 1;
    }
    const lockPath = resolveLockfilePath(filePath, explicitLock, lockMode);
    try {
      const current = readLockfileFromDisk(lockPath);
      const updated = dismissAuditItem(current, itemId, reason, undefined, loaded.displayPath);
      writeLockfileToDisk(lockPath, updated);
    } catch (err) {
      const msg = err instanceof LockfileError || err instanceof Error ? err.message : String(err);
      console.error(`error: ${msg}`);
      return 1;
    }
    console.log(`DISMISSED: ${itemId} saved to ${lockPath.replace(/\\/g, "/")}`);
    return 0;
  }

  if (command === "state") {
    const normRest = normalizeFlagArgs(
      rest,
      new Set(["--format", "--out", "--chars", "--locations", "--from-state"]),
    );
    let format: "md" | "json" = "md";
    let outPath: string | undefined;
    let charsFilter: string[] | undefined;
    let locsFilter: string[] | undefined;
    let compact = false;
    let fromStatePath: string | undefined;
    let finale = false;
    let noColorFlag = envNoColor;
    const positional: string[] = [];

    for (let i = 0; i < normRest.length; i++) {
      const arg = normRest[i]!;
      if (arg === "--format") {
        const val = normRest[i + 1];
        if (val !== "md" && val !== "json") {
          console.error("error: '--format' for 'state' must be 'md' or 'json'.");
          return 1;
        }
        format = val;
        i += 1;
      } else if (arg === "--out") {
        outPath = normRest[i + 1];
        if (!outPath || outPath.startsWith("-")) {
          console.error("error: missing value for '--out'.");
          return 1;
        }
        i += 1;
      } else if (arg === "--chars") {
        const val = normRest[i + 1];
        if (!val || val.startsWith("-")) {
          console.error("error: missing value for '--chars'.");
          return 1;
        }
        charsFilter = val.split(",").map((s) => s.trim()).filter(Boolean);
        i += 1;
      } else if (arg === "--locations") {
        const val = normRest[i + 1];
        if (!val || val.startsWith("-")) {
          console.error("error: missing value for '--locations'.");
          return 1;
        }
        locsFilter = val.split(",").map((s) => s.trim()).filter(Boolean);
        i += 1;
      } else if (arg === "--compact") {
        compact = true;
      } else if (arg === "--no-color") {
        noColorFlag = true;
      } else if (arg === "--from-state") {
        fromStatePath = normRest[i + 1];
        if (!fromStatePath || fromStatePath.startsWith("-")) {
          console.error("error: missing value for '--from-state'.");
          return 1;
        }
        i += 1;
      } else if (arg === "--finale") {
        finale = true;
      } else if (arg.startsWith("-")) {
        console.error(`error: unknown option '${arg}' for 'state'. Run 'kanon --help' for usage.`);
        return 1;
      } else {
        positional.push(arg);
      }
    }

    const filePath = positional[0];
    if (!filePath || positional.length > 1) {
      console.error("error: usage: kanon state <file.kn> [--format md|json] [--out <path>]");
      return 1;
    }

    const loaded = readScript(filePath);
    if (!loaded) return 1;

    let initialState;
    if (fromStatePath) {
      try {
        initialState = readStateCheckpointFromDisk(fromStatePath);
      } catch (err) {
        console.error(`error: failed to load checkpoint '${fromStatePath}': ${err instanceof Error ? err.message : String(err)}`);
        return 1;
      }
    }

    const result = compileKanon(loaded.source, loaded.displayPath, {
      resolver: createFsModuleResolver(),
      finale,
      ...(initialState ? { initialState } : {}),
    });

    if (!result.ok || !result.checked || !result.finalState) {
      for (const diag of result.diagnostics) {
        if (diag.severity === "error") {
          console.error(formatDiagnosticAnsi(diag, result.sourcesByFile, !noColorFlag && Boolean(process.stderr.isTTY)));
        }
      }
      console.error(`error: cannot export state for '${filePath}' due to ${result.summary.errors} hard error(s).`);
      return 1;
    }

    const content =
      format === "json"
        ? serializeStateCheckpoint(result.finalState)
        : formatStateMarkdown(result.checked, result.finalState, {
            ...(charsFilter ? { characters: charsFilter } : {}),
            ...(locsFilter ? { locations: locsFilter } : {}),
            compact,
          });
    writeTextOutput(content, outPath);
    return 0;
  }

  if (command === "export") {
    const normRest = normalizeFlagArgs(
      rest,
      new Set(["--format", "--out", "--title", "--from-state"]),
    );
    let format = "fountain";
    let outPath: string | undefined;
    let title: string | undefined;
    let includeNotes = false;
    let fromStatePath: string | undefined;
    let finale = false;
    let strict = false;
    let noColorFlag = envNoColor;
    const positional: string[] = [];

    for (let i = 0; i < normRest.length; i++) {
      const arg = normRest[i]!;
      if (arg === "--format") {
        const val = normRest[i + 1];
        if (!val || val !== "fountain") {
          console.error("error: '--format' for 'export' must be 'fountain'.");
          return 1;
        }
        format = val;
        i += 1;
      } else if (arg === "--out") {
        outPath = normRest[i + 1];
        if (!outPath || outPath.startsWith("-")) {
          console.error("error: missing value for '--out'.");
          return 1;
        }
        i += 1;
      } else if (arg === "--title") {
        title = normRest[i + 1];
        if (title === undefined || title.startsWith("-")) {
          console.error("error: missing value for '--title'.");
          return 1;
        }
        i += 1;
      } else if (arg === "--include-notes") {
        includeNotes = true;
      } else if (arg === "--from-state") {
        fromStatePath = normRest[i + 1];
        if (!fromStatePath || fromStatePath.startsWith("-")) {
          console.error("error: missing value for '--from-state'.");
          return 1;
        }
        i += 1;
      } else if (arg === "--finale") {
        finale = true;
      } else if (arg === "--strict") {
        strict = true;
      } else if (arg === "--no-color") {
        noColorFlag = true;
      } else if (arg.startsWith("-")) {
        console.error(`error: unknown option '${arg}' for 'export'. Run 'kanon --help' for usage.`);
        return 1;
      } else {
        positional.push(arg);
      }
    }

    const filePath = positional[0];
    if (!filePath || positional.length > 1) {
      console.error("error: usage: kanon export <file.kn> [--format fountain] [--out <path>] [--title <text>] [--include-notes]");
      return 1;
    }

    const loaded = readScript(filePath);
    if (!loaded) return 1;

    let initialState;
    if (fromStatePath) {
      try {
        initialState = readStateCheckpointFromDisk(fromStatePath);
      } catch (err) {
        console.error(`error: failed to load checkpoint '${fromStatePath}': ${err instanceof Error ? err.message : String(err)}`);
        return 1;
      }
    }

    const result = compileKanon(loaded.source, loaded.displayPath, {
      resolver: createFsModuleResolver(),
      finale,
      strict,
      ...(initialState ? { initialState } : {}),
    });

    if (!result.ok || !result.checked) {
      for (const diag of result.diagnostics) {
        if (diag.severity === "error") {
          console.error(formatDiagnosticAnsi(diag, result.sourcesByFile, !noColorFlag && Boolean(process.stderr.isTTY)));
        }
      }
      console.error(`error: cannot export '${filePath}' as ${format} due to ${result.summary.errors} hard error(s).`);
      return 1;
    }

    const exported = exportToFountain(result, {
      ...(title !== undefined ? { title } : {}),
      includeNotes,
      version: VERSION,
    });
    writeTextOutput(exported.text, outPath);
    return 0;
  }

  if (command === "verify-source") {
    const normRest = normalizeFlagArgs(
      rest,
      new Set([
        "--source",
        "--source-format",
        "--scene",
        "--model",
        "--cache",
        "--concurrency",
        "--tpm",
        "--rpm",
        "--from-state",
        "--out",
      ]),
    );
    let sourcePath: string | undefined;
    let sourceFormat: "markdown" | "fountain" | undefined;
    let deterministicOnly = false;
    let dryRun = false;
    let strict = false;
    let strictDialogueCoverage = false;
    let sceneFilter: string | undefined;
    let modelName = DEFAULT_DECISIONS_MODEL;
    let explicitCache: string | undefined;
    let refresh = false;
    let concurrency = 2;
    let tpmLimit: number | undefined;
    let rpmLimit: number | undefined;
    let fromStatePath: string | undefined;
    let outPath: string | undefined;
    let jsonFlag = false;
    let noColorFlag = envNoColor;
    const positional: string[] = [];

    for (let i = 0; i < normRest.length; i++) {
      const arg = normRest[i]!;
      if (arg === "--source") {
        sourcePath = normRest[i + 1];
        if (!sourcePath || sourcePath.startsWith("-")) {
          console.error("error: missing value for '--source'.");
          return 1;
        }
        i += 1;
      } else if (arg === "--source-format") {
        const v = normRest[i + 1];
        if (v === "md" || v === "markdown") sourceFormat = "markdown";
        else if (v === "fountain") sourceFormat = "fountain";
        else {
          console.error("error: '--source-format' must be 'md' or 'fountain'.");
          return 1;
        }
        i += 1;
      } else if (arg === "--deterministic-only" || arg === "--no-ai") {
        deterministicOnly = true;
      } else if (arg === "--dry-run") {
        dryRun = true;
      } else if (arg === "--strict") {
        strict = true;
      } else if (arg === "--strict-dialogue-coverage") {
        strictDialogueCoverage = true;
      } else if (arg === "--refresh") {
        refresh = true;
      } else if (arg === "--json") {
        jsonFlag = true;
      } else if (arg === "--no-color") {
        noColorFlag = true;
      } else if (arg === "--scene") {
        sceneFilter = normRest[i + 1];
        if (!sceneFilter || sceneFilter.startsWith("-")) {
          console.error("error: missing value for '--scene'.");
          return 1;
        }
        i += 1;
      } else if (arg === "--model") {
        const v = normRest[i + 1];
        if (!v || v.startsWith("-")) {
          console.error("error: missing value for '--model'.");
          return 1;
        }
        modelName = v;
        i += 1;
      } else if (arg === "--cache") {
        explicitCache = normRest[i + 1];
        if (!explicitCache || explicitCache.startsWith("-")) {
          console.error("error: missing value for '--cache'.");
          return 1;
        }
        i += 1;
      } else if (arg === "--out") {
        outPath = normRest[i + 1];
        if (!outPath || outPath.startsWith("-")) {
          console.error("error: missing value for '--out'.");
          return 1;
        }
        i += 1;
      } else if (arg === "--from-state") {
        fromStatePath = normRest[i + 1];
        if (!fromStatePath || fromStatePath.startsWith("-")) {
          console.error("error: missing value for '--from-state'.");
          return 1;
        }
        i += 1;
      } else if (arg === "--concurrency") {
        const parsed = parseStrictPositiveInt(normRest[i + 1]);
        if (parsed === null || parsed > 20) {
          console.error("error: '--concurrency' must be an integer between 1 and 20.");
          return 1;
        }
        concurrency = parsed;
        i += 1;
      } else if (arg === "--tpm") {
        const parsed = parseStrictPositiveInt(normRest[i + 1]);
        if (parsed === null) {
          console.error("error: '--tpm' must be a positive integer.");
          return 1;
        }
        tpmLimit = parsed;
        i += 1;
      } else if (arg === "--rpm") {
        const parsed = parseStrictPositiveInt(normRest[i + 1]);
        if (parsed === null) {
          console.error("error: '--rpm' must be a positive integer.");
          return 1;
        }
        rpmLimit = parsed;
        i += 1;
      } else if (arg.startsWith("-")) {
        console.error(`error: unknown option '${arg}' for 'verify-source'. Run 'kanon --help' for usage.`);
        return 1;
      } else {
        positional.push(arg);
      }
    }

    const filePath = positional[0];
    if (!filePath || positional.length > 1) {
      console.error("error: usage: kanon verify-source <file.kn> --source <roteiro.md|roteiro.fountain>");
      return 1;
    }
    if (!sourcePath) {
      console.error("error: missing required '--source <path>' option for 'verify-source'.");
      return 1;
    }

    const loaded = readScript(filePath);
    if (!loaded) return 1;
    const loadedSource = readScript(sourcePath);
    if (!loadedSource) return 1;

    let initialState;
    if (fromStatePath) {
      try {
        initialState = readStateCheckpointFromDisk(fromStatePath);
      } catch (err) {
        console.error(`error: failed to load checkpoint '${fromStatePath}': ${err instanceof Error ? err.message : String(err)}`);
        return 1;
      }
    }

    const compileResult = compileKanon(loaded.source, loaded.displayPath, {
      resolver: createFsModuleResolver(),
      ...(initialState ? { initialState } : {}),
    });
    if (!compileResult.ok || !compileResult.checked) {
      for (const diag of compileResult.diagnostics) {
        if (diag.severity === "error") {
          console.error(
            formatDiagnosticAnsi(
              diag,
              compileResult.sourcesByFile,
              !noColorFlag && Boolean(process.stderr.isTTY),
            ),
          );
        }
      }
      console.error(
        `error: cannot verify-source for '${filePath}' due to ${compileResult.summary.errors} hard compiler error(s).`,
      );
      return 1;
    }

    if (sceneFilter !== undefined) {
      const validScenes = compileResult.checked.scenes
        .slice(compileResult.targetStartSceneIndex)
        .map((s) => s.name);
      if (!validScenes.includes(sceneFilter)) {
        console.error(
          `error: unknown scene '${sceneFilter}' in '${filePath}'.\nAvailable scenes: ${validScenes.join(", ")}`,
        );
        return 1;
      }
    }

    const l1 = runVerifySourceLayer1(
      compileResult,
      loadedSource.source,
      loadedSource.displayPath,
      {
        ...(sourceFormat ? { format: sourceFormat } : {}),
        strict,
        strictDialogueCoverage,
        ...(sceneFilter ? { sceneFilter } : {}),
      },
    );
    const report = l1.report;

    if (dryRun) {
      for (const sc of report.scenes) {
        const meta = l1.sceneInputs.get(sc.scene);
        if (!meta) continue;
        sc.dryRunRequest = buildVerifySourceDecisionsRequest({
          scene: sc.scene,
          sourceRange: meta.sourceRange,
          sourceSlice: meta.sourceSlice,
          knSceneSlice: meta.knSceneSlice,
          aliasesSummary: l1.aliasesSummary,
          hasJustifications: meta.hasJustifications,
          model: modelName,
        });
      }
    } else if (!deterministicOnly) {
      const apiKeys = parseApiKeys(
        process.env["GEMINI_API_KEYS"],
        process.env["GEMINI_API_KEY"],
      );
      if (apiKeys.length === 0) {
        console.error(
          "error: GEMINI_API_KEYS / GEMINI_API_KEY is not set.\n" +
            "Set it to run Layer 2 semantic verification, or pass '--deterministic-only' / '--dry-run' to run offline.",
        );
        return 1;
      }

      const cachePath = resolveVerifySourceCachePath(filePath, explicitCache);
      let cache;
      try {
        cache = readVerifySourceCacheFromDisk(cachePath);
      } catch (err) {
        console.error(`error: failed to read cache '${cachePath}': ${err instanceof Error ? err.message : String(err)}`);
        return 1;
      }

      const provider = new GeminiDecisionsProvider({
        apiKeys,
        model: modelName,
        ...(tpmLimit !== undefined ? { tpmLimit } : {}),
        ...(rpmLimit !== undefined ? { rpmLimit } : {}),
      });

      const anchoredList = report.scenes.filter((s) => l1.sceneInputs.has(s.scene));
      let nextIdx = 0;
      let cacheWriteQueue: Promise<void> = Promise.resolve();
      const workerCount = Math.min(concurrency, Math.max(1, anchoredList.length));

      const runWorker = async (): Promise<void> => {
        while (true) {
          const idx = nextIdx;
          if (idx >= anchoredList.length) break;
          nextIdx += 1;
          const sc = anchoredList[idx]!;
          const meta = l1.sceneInputs.get(sc.scene)!;

          if (!refresh) {
            const cached = cache.entries[meta.cacheId];
            if (
              cached &&
              cached.promptVersion === VERIFY_SOURCE_PROMPT_VERSION &&
              cached.model === modelName
            ) {
              sc.layer2 = { ...cached.result, fromCache: true };
              report.summary.layer2CacheHits += 1;
              if (sc.layer2.verdict === "FAIL") sc.status = "FAIL";
              else if (sc.layer2.verdict === "WARN" && sc.status === "PASS") sc.status = "WARN";
              continue;
            }
          }

          const req = buildVerifySourceDecisionsRequest({
            scene: sc.scene,
            sourceRange: meta.sourceRange,
            sourceSlice: meta.sourceSlice,
            knSceneSlice: meta.knSceneSlice,
            aliasesSummary: l1.aliasesSummary,
            hasJustifications: meta.hasJustifications,
            model: modelName,
          });
          report.summary.layer2Calls += 1;
          try {
            const resp = await provider.runDecisionsRequest(req as unknown as DecisionsRequest);
            const scored = scoreVerifySourceDecisionsResponse(
              resp,
              modelName,
              meta.hasJustifications,
            );
            sc.layer2 = { ...scored, fromCache: false };
            if (sc.layer2.verdict === "FAIL") sc.status = "FAIL";
            else if (sc.layer2.verdict === "WARN" && sc.status === "PASS") sc.status = "WARN";

            cache.entries[meta.cacheId] = {
              cacheId: meta.cacheId,
              promptVersion: VERIFY_SOURCE_PROMPT_VERSION,
              model: modelName,
              recordedAt: new Date().toISOString(),
              scene: sc.scene,
              result: scored,
            };
            const snapCache = { schemaVersion: cache.schemaVersion, entries: { ...cache.entries } };
            cacheWriteQueue = cacheWriteQueue.then(() => {
              try {
                writeVerifySourceCacheToDisk(cachePath, snapCache);
              } catch {
                // Keep in-flight results intact on transient disk error
              }
            });
            await cacheWriteQueue;
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            sc.status = "FAIL";
            sc.layer1.issues.push({
              code: "Layer2ProviderError",
              severity: "error",
              message: `Layer 2 Decisions API error: ${msg}`,
            });
          }
        }
      };

      await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
      await cacheWriteQueue;
    }

    finalizeVerifySourceSummary(report);
    const useColor = !noColorFlag && !jsonFlag && !outPath && Boolean(process.stdout.isTTY);
    const content = jsonFlag
      ? `${JSON.stringify(report, null, 2)}\n`
      : `${formatVerifySourceReportText(report, useColor)}\n`;
    writeTextOutput(content, outPath);
    return report.ok ? 0 : 1;
  }

  if (command === "report") {
    const normRest = normalizeFlagArgs(
      rest,
      new Set(["--format", "--out", "--top", "--audit-scope", "--max-facts", "--lock-mode"]),
    );
    let format: "md" | "json" = "md";
    let outPath: string | undefined;
    let topN = 20;
    let auditScope: "auto" | "scoped" | "full" = "auto";
    let maxFacts: number | undefined;
    let lockMode: LockfileMode = "auto";
    const positional: string[] = [];

    for (let i = 0; i < normRest.length; i++) {
      const arg = normRest[i]!;
      if (arg === "--json") {
        format = "json";
      } else if (arg === "--format") {
        const val = normRest[i + 1];
        if (val !== "md" && val !== "json") {
          console.error("error: '--format' for 'report' must be 'md' or 'json'.");
          return 1;
        }
        format = val;
        i += 1;
      } else if (arg === "--out") {
        outPath = normRest[i + 1];
        if (!outPath || outPath.startsWith("-")) {
          console.error("error: missing value for '--out'.");
          return 1;
        }
        i += 1;
      } else if (arg === "--top") {
        const parsed = parseStrictPositiveInt(normRest[i + 1]);
        if (parsed === null) {
          console.error("error: '--top' must be a positive integer.");
          return 1;
        }
        topN = parsed;
        i += 1;
      } else if (arg === "--lock-mode") {
        const parsed = parseLockMode(normRest[i + 1]);
        if (!parsed) {
          console.error("error: '--lock-mode' must be 'auto', 'per-file', or 'legacy'.");
          return 1;
        }
        lockMode = parsed;
        i += 1;
      } else if (arg === "--audit-scope") {
        const parsed = parseAuditScope(normRest[i + 1]);
        if (!parsed) {
          console.error("error: '--audit-scope' must be 'auto', 'scoped', or 'full'.");
          return 1;
        }
        auditScope = parsed;
        i += 1;
      } else if (arg === "--max-facts") {
        const parsed = parseStrictPositiveInt(normRest[i + 1]);
        if (parsed === null) {
          console.error("error: '--max-facts' must be a positive integer.");
          return 1;
        }
        maxFacts = parsed;
        i += 1;
      } else if (arg.startsWith("-")) {
        console.error(`error: unknown option '${arg}' for 'report'. Run 'kanon --help' for usage.`);
        return 1;
      } else {
        positional.push(arg);
      }
    }

    const dirPath = positional[0];
    if (!dirPath || positional.length > 1) {
      console.error("error: usage: kanon report <dir> [--format md|json] [--out <path>] [--top <N>]");
      return 1;
    }
    if (!existsSync(dirPath) || !statSync(dirPath).isDirectory()) {
      console.error(`error: '${dirPath}' is not a directory.`);
      return 1;
    }

    const epFiles = collectEpisodeFilesRecursive(dirPath);
    if (epFiles.length === 0) {
      console.error(`error: no episode (.kn) files with scenes found in '${dirPath}'.`);
      return 1;
    }
    const resolver = createFsModuleResolver();
    const lockCache = new Map<string, KanonLockfile>();
    let lockfileErrorCount = 0;
    const reportInputs: EpisodeReportInput[] = [];

    for (const fullPath of epFiles) {
      let source: string;
      try {
        source = readFileSync(fullPath, "utf8");
      } catch (err) {
        const relErr = relative(resolve(dirPath), fullPath).replace(/\\/g, "/");
        const season = deriveSeasonName(dirPath, fullPath);
        const msg = err instanceof Error ? err.message : String(err);
        reportInputs.push({
          file: relErr,
          season,
          lockfile: null,
          compileResult: {
            ok: false,
            file: relErr,
            diagnostics: [
              {
                code: "ModuleResolveError",
                severity: "error",
                message: `Could not read episode file '${relErr}': ${msg}`,
                span: {
                  file: relErr,
                  start: { line: 1, column: 1, offset: 0 },
                  end: { line: 1, column: 1, offset: 0 },
                },
              },
            ],
            summary: { errors: 1, warnings: 0, scenesExecuted: 0 },
            checked: null,
            snapshots: [],
            auditPayload: null,
            finalState: null,
            sourcesByFile: {},
            targetStartSceneIndex: 0,
          },
        });
        continue;
      }
      const relDisplay = relative(resolve(dirPath), fullPath).replace(/\\/g, "/");
      const season = deriveSeasonName(dirPath, fullPath);
      const compileResult = compileKanon(source, fullPath.replace(/\\/g, "/"), {
        resolver,
        auditScope,
        ...(maxFacts !== undefined ? { maxAuditFacts: maxFacts } : {}),
      });

      const resolvedLock =
        lockMode === "auto"
          ? resolveEpisodeLockfileForReport(fullPath)
          : {
              lockPath: resolveLockfilePath(fullPath, undefined, lockMode),
              isLegacyShared: lockMode === "legacy",
            };
      let lockfile: KanonLockfile | null = null;
      if (resolvedLock.lockPath && existsSync(resolvedLock.lockPath)) {
        if (!lockCache.has(resolvedLock.lockPath)) {
          try {
            lockCache.set(resolvedLock.lockPath, readLockfileFromDisk(resolvedLock.lockPath));
          } catch (err) {
            lockfileErrorCount += 1;
            console.error(
              `error: failed to parse lockfile '${resolvedLock.lockPath}': ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }
        lockfile = lockCache.get(resolvedLock.lockPath) ?? null;
      }

      reportInputs.push({ file: relDisplay, season, compileResult, lockfile });
    }

    const report = buildForensicReport(reportInputs, { topN });
    const content =
      format === "json"
        ? `${JSON.stringify(report, null, 2)}\n`
        : formatForensicReportMarkdown(report);
    writeTextOutput(content, outPath);
    return report.totals.hardErrors === 0 && lockfileErrorCount === 0 ? 0 : 1;
  }

  let jsonFlag = false;
  let noColorFlag = envNoColor;
  let dryRunFlag = false;
  let refreshFlag = false;
  let pruneFlag = false;
  let onlyOverridesFlag = false;
  let onlyScenesFlag = false;
  let finaleFlag = false;
  let strictFlag = false;
  let providerMode: "decisions" | "generate" = "decisions";
  let modelName: string | undefined;
  let explicitLock: string | undefined;
  let lockMode: LockfileMode = "auto";
  let fromStatePath: string | undefined;
  let auditScope: "auto" | "scoped" | "full" = "auto";
  let maxFacts: number | undefined;
  let tpmLimit: number | undefined;
  let rpmLimit: number | undefined;
  let sceneFilter: string | undefined;
  let concurrency = 2;
  const positional: string[] = [];

  if (command === "check") {
    const normRest = normalizeFlagArgs(rest, new Set(["--from-state", "--audit-scope"]));
    for (let i = 0; i < normRest.length; i++) {
      const arg = normRest[i]!;
      if (arg === "--json") jsonFlag = true;
      else if (arg === "--no-color") noColorFlag = true;
      else if (arg === "--finale") finaleFlag = true;
      else if (arg === "--strict") strictFlag = true;
      else if (arg === "--from-state") {
        fromStatePath = normRest[i + 1];
        if (!fromStatePath || fromStatePath.startsWith("-")) {
          console.error("error: missing value for '--from-state'.");
          return 1;
        }
        i += 1;
      } else if (arg === "--audit-scope") {
        const parsed = parseAuditScope(normRest[i + 1]);
        if (!parsed) {
          console.error("error: '--audit-scope' must be 'auto', 'scoped', or 'full'.");
          return 1;
        }
        auditScope = parsed;
        i += 1;
      } else if (arg.startsWith("-")) {
        console.error(`error: unknown option '${arg}' for 'check'. Run 'kanon --help' for usage.`);
        return 1;
      } else {
        positional.push(arg);
      }
    }
  } else {
    const normRest = normalizeFlagArgs(
      rest,
      new Set([
        "--from-state",
        "--audit-scope",
        "--max-facts",
        "--tpm",
        "--rpm",
        "--lock-mode",
        "--provider",
        "--model",
        "--lock",
        "--scene",
        "--concurrency",
      ]),
    );
    for (let i = 0; i < normRest.length; i++) {
      const arg = normRest[i]!;
      if (arg === "--dry-run") dryRunFlag = true;
      else if (arg === "--json") jsonFlag = true;
      else if (arg === "--no-color") noColorFlag = true;
      else if (arg === "--refresh") refreshFlag = true;
      else if (arg === "--prune") pruneFlag = true;
      else if (arg === "--only-overrides") onlyOverridesFlag = true;
      else if (arg === "--only-scenes") onlyScenesFlag = true;
      else if (arg === "--finale") finaleFlag = true;
      else if (arg === "--from-state") {
        fromStatePath = normRest[i + 1];
        if (!fromStatePath || fromStatePath.startsWith("-")) {
          console.error("error: missing value for '--from-state'.");
          return 1;
        }
        i += 1;
      } else if (arg === "--audit-scope") {
        const parsed = parseAuditScope(normRest[i + 1]);
        if (!parsed) {
          console.error("error: '--audit-scope' must be 'auto', 'scoped', or 'full'.");
          return 1;
        }
        auditScope = parsed;
        i += 1;
      } else if (arg === "--max-facts") {
        const parsed = parseStrictPositiveInt(normRest[i + 1]);
        if (parsed === null) {
          console.error("error: '--max-facts' must be a positive integer.");
          return 1;
        }
        maxFacts = parsed;
        i += 1;
      } else if (arg === "--tpm") {
        const parsed = parseStrictPositiveInt(normRest[i + 1]);
        if (parsed === null) {
          console.error("error: '--tpm' must be a positive integer.");
          return 1;
        }
        tpmLimit = parsed;
        i += 1;
      } else if (arg === "--rpm") {
        const parsed = parseStrictPositiveInt(normRest[i + 1]);
        if (parsed === null) {
          console.error("error: '--rpm' must be a positive integer.");
          return 1;
        }
        rpmLimit = parsed;
        i += 1;
      } else if (arg === "--lock-mode") {
        const parsed = parseLockMode(normRest[i + 1]);
        if (!parsed) {
          console.error("error: '--lock-mode' must be 'auto', 'per-file', or 'legacy'.");
          return 1;
        }
        lockMode = parsed;
        i += 1;
      } else if (arg === "--provider") {
        const val = normRest[i + 1];
        if (val !== "decisions" && val !== "generate") {
          console.error("error: '--provider' must be 'decisions' or 'generate'.");
          return 1;
        }
        providerMode = val;
        i += 1;
      } else if (arg === "--model") {
        const val = normRest[i + 1];
        if (!val || val.startsWith("-")) {
          console.error("error: missing value for '--model'.");
          return 1;
        }
        modelName = val;
        i += 1;
      } else if (arg === "--lock") {
        const val = normRest[i + 1];
        if (!val || val.startsWith("-")) {
          console.error("error: missing value for '--lock'.");
          return 1;
        }
        explicitLock = val;
        i += 1;
      } else if (arg === "--scene") {
        const val = normRest[i + 1];
        if (!val || val.startsWith("-")) {
          console.error("error: missing value for '--scene'.");
          return 1;
        }
        sceneFilter = val;
        i += 1;
      } else if (arg === "--concurrency") {
        const parsed = parseStrictPositiveInt(normRest[i + 1]);
        if (parsed === null || parsed > 20) {
          console.error("error: '--concurrency' must be an integer between 1 and 20.");
          return 1;
        }
        concurrency = parsed;
        i += 1;
      } else if (arg.startsWith("-")) {
        console.error(`error: unknown option '${arg}' for 'audit'. Run 'kanon --help' for usage.`);
        return 1;
      } else {
        positional.push(arg);
      }
    }
  }

  if (positional.length > 1) {
    console.error(`error: unexpected argument '${positional[1]}'.`);
    return 1;
  }
  const filePath = positional[0];
  if (!filePath) {
    console.error(`error: missing <file.kn> argument for '${command}'.`);
    return 1;
  }

  // Batch directory mode for `kanon check <dir>`
  if (command === "check" && existsSync(filePath) && statSync(filePath).isDirectory()) {
    if (fromStatePath) {
      console.error("error: '--from-state' cannot be used with directory mode 'kanon check <dir>'. Run it on a specific episode file.");
      return 1;
    }
    const epFiles = collectEpisodeFilesRecursive(filePath);
    if (epFiles.length === 0) {
      console.error(`error: no episode (.kn) files with scenes found in '${filePath}'.`);
      return 1;
    }
    const continuedTargets = finaleFlag ? findContinuedEpisodeTargets(epFiles) : new Set<string>();
    const resolver = createFsModuleResolver();
    let totalErrors = 0;
    let totalWarnings = 0;
    let totalScenes = 0;
    let failedEps = 0;
    const epSummaries: unknown[] = [];
    const useColor = !noColorFlag && !jsonFlag && Boolean(process.stdout.isTTY);

    for (const fullPath of epFiles) {
      const relDisplay = relative(resolve(filePath), fullPath).replace(/\\/g, "/");
      let source: string;
      try {
        source = readFileSync(fullPath, "utf8");
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        totalErrors += 1;
        failedEps += 1;
        if (jsonFlag) {
          epSummaries.push({
            file: relDisplay,
            ok: false,
            summary: { errors: 1, warnings: 0, scenesExecuted: 0 },
            diagnostics: [
              {
                code: "ModuleResolveError",
                severity: "error",
                message: `Could not read episode file '${relDisplay}': ${msg}`,
                span: {
                  file: relDisplay,
                  start: { line: 1, column: 1, offset: 0 },
                  end: { line: 1, column: 1, offset: 0 },
                },
              },
            ],
          });
        } else {
          console.log(`${paint("FAIL", ANSI.bold + ANSI.red, useColor)} ${relDisplay} — could not read file: ${msg}`);
        }
        continue;
      }
      const canonPath = resolver.canonicalize ? resolver.canonicalize(fullPath) : fullPath.replace(/\\/g, "/");
      const isTerminalEpisode = !continuedTargets.has(canonPath);
      const res = compileKanon(source, fullPath.replace(/\\/g, "/"), {
        resolver,
        finale: finaleFlag && isTerminalEpisode,
        strict: strictFlag,
        auditScope,
      });
      totalErrors += res.summary.errors;
      totalWarnings += res.summary.warnings;
      totalScenes += res.summary.scenesExecuted;
      if (!res.ok) failedEps += 1;
      if (jsonFlag) {
        epSummaries.push({
          file: relDisplay,
          ok: res.ok,
          summary: res.summary,
          diagnostics: res.diagnostics,
        });
      } else {
        const badge = res.ok
          ? paint("OK", ANSI.bold + ANSI.green, useColor)
          : paint("FAIL", ANSI.bold + ANSI.red, useColor);
        console.log(
          `${badge} ${relDisplay} — ${res.summary.errors} err, ${res.summary.warnings} warn (${res.summary.scenesExecuted} scene(s))`,
        );
        if (!res.ok) {
          for (const diag of res.diagnostics) {
            if (diag.severity === "error") {
              console.log(formatDiagnosticAnsi(diag, res.sourcesByFile, useColor));
            }
          }
        }
      }
    }

    if (jsonFlag) {
      console.log(
        JSON.stringify(
          {
            ok: failedEps === 0,
            directory: filePath.replace(/\\/g, "/"),
            summary: {
              episodes: epFiles.length,
              failedEpisodes: failedEps,
              errors: totalErrors,
              warnings: totalWarnings,
              scenesExecuted: totalScenes,
            },
            episodes: epSummaries,
          },
          null,
          2,
        ),
      );
    } else {
      console.log(
        `\nCHECK ${failedEps === 0 ? "OK" : "FAILED"}: ${epFiles.length} episode(s), ${totalErrors} error(s), ${totalWarnings} warning(s), ${totalScenes} scene(s) executed`,
      );
    }
    return failedEps === 0 ? 0 : 1;
  }

  let initialState;
  if (fromStatePath) {
    try {
      initialState = readStateCheckpointFromDisk(fromStatePath);
    } catch (err) {
      console.error(`error: failed to load checkpoint '${fromStatePath}': ${err instanceof Error ? err.message : String(err)}`);
      return 1;
    }
  }

  const loaded = readScript(filePath);
  if (!loaded) return 1;

  const result = compileKanon(loaded.source, loaded.displayPath, {
    resolver: createFsModuleResolver(),
    finale: finaleFlag,
    strict: strictFlag,
    auditScope,
    ...(initialState ? { initialState } : {}),
    ...(maxFacts !== undefined ? { maxAuditFacts: maxFacts } : {}),
  });
  const useColor = !noColorFlag && !jsonFlag && Boolean(process.stdout.isTTY);

  if (command === "check") {
    if (jsonFlag) {
      console.log(
        JSON.stringify(
          {
            ok: result.ok,
            file: result.file,
            diagnostics: result.diagnostics,
            summary: result.summary,
            ...(result.recountReports && result.recountReports.length > 0
              ? { recountReports: result.recountReports }
              : {}),
          },
          null,
          2,
        ),
      );
      return result.ok ? 0 : 1;
    }

    for (const diag of result.diagnostics) {
      console.log(formatDiagnosticAnsi(diag, result.sourcesByFile, useColor));
      console.log();
    }

    if (result.recountReports && result.recountReports.length > 0) {
      for (const rr of result.recountReports) {
        const n = rr.contradictions.length;
        const label = n === 1 ? "divergence" : "divergences";
        console.log(
          `${paint("RECOUNT", ANSI.bold + ANSI.cyan, useColor)} "${rr.scene}" (by ${rr.witness}) vs ${rr.baseScene}: ${n} ${label}`,
        );
        for (const c of rr.contradictions.slice(0, 5)) {
          console.log(
            `  - ${c.path}: recount=${JSON.stringify(c.recountValue)} | canon=${JSON.stringify(c.canonValue)}`,
          );
        }
        if (n > 5) {
          console.log(`  - ... and ${n - 5} more`);
        }
      }
      console.log();
    }

    const { errors, warnings, scenesExecuted, inheritedScenes } = result.summary;
    const status = result.ok ? "OK" : "FAILED";
    const errLabel = errors === 1 ? "error" : "errors";
    const warnLabel = warnings === 1 ? "warning" : "warnings";
    const sceneLabel = scenesExecuted === 1 ? "scene" : "scenes";
    const inheritedNote =
      inheritedScenes && inheritedScenes > 0 ? `, ${inheritedScenes} inherited` : "";
    console.log(
      `${status}: ${basename(loaded.displayPath)} — ${errors} ${errLabel}, ${warnings} ${warnLabel} (${scenesExecuted} ${sceneLabel} executed${inheritedNote})`,
    );
    return result.ok ? 0 : 1;
  }

  // command === "audit"
  if (!result.ok || !result.auditPayload) {
    if (jsonFlag) {
      console.log(
        JSON.stringify(
          {
            ok: false,
            stage: "hard_check",
            file: result.file,
            diagnostics: result.diagnostics,
            summary: result.summary,
            ...(result.recountReports && result.recountReports.length > 0
              ? { recountReports: result.recountReports }
              : {}),
          },
          null,
          2,
        ),
      );
      return 1;
    }
    console.error(
      paint(
        "=== HARD ERROR (Deterministic Compiler) ===",
        ANSI.bold + ANSI.red,
        !noColorFlag && Boolean(process.stderr.isTTY),
      ),
    );
    for (const diag of result.diagnostics) {
      if (diag.severity === "error") {
        console.error(
          formatDiagnosticAnsi(
            diag,
            result.sourcesByFile,
            !noColorFlag && Boolean(process.stderr.isTTY),
          ),
        );
        console.error();
      }
    }
    console.error(
      `error: cannot audit '${filePath}' due to ${result.summary.errors} hard compiler error(s).`,
    );
    return 1;
  }

  if (sceneFilter !== undefined) {
    const validScenes =
      result.checked?.scenes.slice(result.targetStartSceneIndex).map((s) => s.name) ?? [];
    if (!validScenes.includes(sceneFilter)) {
      console.error(
        `error: unknown scene '${sceneFilter}' in '${filePath}'.\n` +
          `Available scenes: ${validScenes.join(", ")}`,
      );
      return 1;
    }
  }

  const allItemIds = new Set(result.auditPayload.items.map((i) => i.id));
  let filteredItems = result.auditPayload.items;
  if (onlyOverridesFlag && onlyScenesFlag) {
    console.error("error: '--only-overrides' and '--only-scenes' cannot be combined.");
    return 1;
  }
  if (pruneFlag && (onlyOverridesFlag || onlyScenesFlag || sceneFilter !== undefined)) {
    console.error(
      "error: '--prune' cannot be combined with '--scene', '--only-overrides', or '--only-scenes' (to avoid wiping cached entries from excluded items).",
    );
    return 1;
  }
  if (onlyOverridesFlag) {
    filteredItems = filteredItems.filter((i) => i.kind === "override");
  }
  if (onlyScenesFlag) {
    filteredItems = filteredItems.filter((i) => i.kind === "scene");
  }
  if (sceneFilter !== undefined) {
    filteredItems = filteredItems.filter((i) => i.scene === sceneFilter);
  }
  const filteredPayload: AuditPayload = finalizeAuditPayload(
    result.auditPayload.file,
    filteredItems,
  );

  if (dryRunFlag) {
    console.log(JSON.stringify(filteredPayload, null, 2));
    return 0;
  }

  const apiKeys = parseApiKeys(
    process.env["GEMINI_API_KEYS"],
    process.env["GEMINI_API_KEY"],
  );
  if (apiKeys.length === 0) {
    console.error(
      "error: GEMINI_API_KEYS / GEMINI_API_KEY is not set.\n" +
        "Set it in your environment to run live semantic auditing, or pass `--dry-run` to inspect the JSON payload offline.",
    );
    return 1;
  }

  const lockPath = resolveLockfilePath(filePath, explicitLock, lockMode);
  let lockfile;
  try {
    lockfile = readLockfileFromDisk(lockPath);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`error: failed to read '${lockPath}': ${msg}`);
    return 1;
  }

  if (pruneFlag && basename(lockPath).toLowerCase() === "kanon.lock") {
    const hasForeignEntries = Object.values(lockfile.entries).some(
      (entry) => entry.file !== undefined && entry.file !== loaded.displayPath && basename(entry.file) !== basename(loaded.displayPath),
    );
    if (hasForeignEntries) {
      console.error(
        `error: refusing to '--prune' shared legacy lockfile '${lockPath.replace(/\\/g, "/")}' because it contains cached entries from other episodes. Pass '--lock-mode per-file' instead.`,
      );
      return 1;
    }
  }

  const resolvedModel =
    modelName ??
    (providerMode === "decisions" ? DEFAULT_DECISIONS_MODEL : DEFAULT_GEMINI_MODEL);

  const provider: AuditProvider =
    providerMode === "decisions"
      ? new GeminiDecisionsProvider({
          apiKeys,
          model: resolvedModel,
          ...(tpmLimit !== undefined ? { tpmLimit } : {}),
          ...(rpmLimit !== undefined ? { rpmLimit } : {}),
        })
      : new GeminiAuditProvider({
          apiKeys,
          model: resolvedModel,
          ...(tpmLimit !== undefined ? { tpmLimit } : {}),
          ...(rpmLimit !== undefined ? { rpmLimit } : {}),
        });

  const abortController = new AbortController();
  setMaxListeners(0, abortController.signal);
  const onSigInt = (): void => {
    if (!abortController.signal.aborted) {
      console.error("\nInterrupted (SIGINT) — stopping new requests; verified results are saved in lockfile.");
      abortController.abort();
    }
  };
  process.on("SIGINT", onSigInt);

  const runner = new AuditRunner();
  let report: AuditRunReport;
  try {
    report = await runner.run(filteredPayload, provider, lockfile, {
      refresh: refreshFlag,
      concurrency,
      allItemIds,
      signal: abortController.signal,
      onLockfileUpdate: (updated) => {
        writeLockfileToDisk(lockPath, updated);
      },
    });
  } finally {
    process.removeListener("SIGINT", onSigInt);
  }

  if (pruneFlag && !report.aborted) {
    const pruned = pruneLockfile(report.updatedLockfile, allItemIds);
    if (pruned.prunedEntries > 0) {
      writeLockfileToDisk(lockPath, pruned.lockfile);
      report.updatedLockfile = pruned.lockfile;
      report.lockfileDirty = true;
      if (!jsonFlag) {
        console.log(
          paint(
            `pruned ${pruned.prunedEntries} stale lockfile ${pruned.prunedEntries === 1 ? "entry" : "entries"} from ${lockPath.replace(/\\/g, "/")}`,
            ANSI.dim,
            useColor,
          ),
        );
      }
    }
  }

  if (jsonFlag) {
    console.log(
      JSON.stringify(
        {
          ok: report.ok,
          aborted: report.aborted,
          stage: "semantic_audit",
          file: report.file,
          promptVersion: report.promptVersion,
          model: report.model,
          lockPath: lockPath.replace(/\\/g, "/"),
          compilerWarnings: result.summary.warnings,
          summary: report.summary,
          expiredDismissals: report.expiredDismissals,
          results: report.results,
        },
        null,
        2,
      ),
    );
    return report.ok && !report.aborted ? 0 : 1;
  }

  printAuditReport(report, result.summary.warnings, useColor, lockPath);
  return report.ok && !report.aborted ? 0 : 1;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (err) => {
    console.error(`error: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  },
);
