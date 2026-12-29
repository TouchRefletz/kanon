import type { CheckedProgram, Snapshot } from "./checker.js";
import type { CompileResult } from "./compiler.js";
import type { Diagnostic } from "./diagnostics.js";
import { normalizeModulePath } from "./moduleResolver.js";
import { getOwn } from "./safeRecord.js";
import type { Span } from "./span.js";
import { EPISTEMIC_VALUES, typeToString } from "./types.js";

export interface LspPosition {
  line: number; // 0-based
  character: number; // 0-based
}

export interface LspRange {
  start: LspPosition;
  end: LspPosition;
}

export interface LspRelatedInfo {
  file: string;
  range: LspRange;
  message: string;
}

export interface LspDiagnostic {
  range: LspRange;
  severity: 1 | 2; // 1 = Error, 2 = Warning
  code: string;
  source: "kanon";
  message: string;
  relatedInformation?: LspRelatedInfo[];
}

export interface LspCompletionItem {
  label: string;
  /** Standard LSP CompletionItemKind numeric code. */
  kind: number;
  detail?: string;
  documentation?: string;
  insertText?: string;
}

export interface LspHover {
  contents: { kind: "markdown"; value: string };
  range?: LspRange;
}

export interface LspLocation {
  file: string;
  range: LspRange;
}

const LSP_KIND = {
  Field: 5,
  Variable: 6,
  Class: 7,
  Function: 3,
  Property: 10,
  Value: 12,
  EnumMember: 20,
  Keyword: 14,
  Module: 9,
  Event: 23,
} as const;

const IDENT_CHAR_RE = /^[\p{ID_Start}\p{ID_Continue}_]$/u;

const TOP_LEVEL_KEYWORDS: readonly { label: string; detail: string }[] = [
  { label: "import", detail: 'import "path/to/bible.kn" | "bible/*.kn"' },
  { label: "continues", detail: 'continues "ep01.kn" | "state.json"' },
  { label: "declare", detail: "Forward-declare a symbol signature (header stub)" },
  { label: "extend", detail: "Extend an existing location, fact, character, or item" },
  { label: "location", detail: "Declare a spatial node" },
  { label: "ephemeral location", detail: "Declare a temporary episode-only location" },
  { label: "relation", detail: "Declare a directed or symmetric character relation" },
  { label: "faction", detail: "Declare a dynamic group/faction of characters" },
  { label: "resource", detail: "Declare a fungible quantitative resource" },
  { label: "fact", detail: "Declare a world truth or derived fact" },
  { label: "event fact", detail: "Declare a monotonic observable event fact" },
  { label: "character", detail: "Declare an actor with static and mutable state" },
  { label: "persona", detail: "Declare a masked identity of a character" },
  { label: "trait", detail: "Declare a reusable trait for character or item" },
  { label: "pred", detail: "Declare a reusable boolean predicate" },
  { label: "item", detail: "Declare a tracked prop or clue" },
  { label: "world", detail: "Declare global mutable state variables" },
  { label: "law", detail: "Declare an overridable continuity invariant" },
  { label: "axiom", detail: "Declare an irrevocable invariant" },
  { label: "scene", detail: 'Declare a main-timeline scene block' },
  { label: "flashback scene", detail: "Declare an isolated flashback scene" },
  { label: "flashforward scene", detail: "Declare an isolated flashforward scene" },
  { label: "recount scene", detail: 'recount scene "Name" by Witness { ... }' },
];

const SCENE_KEYWORDS: readonly { label: string; detail: string }[] = [
  { label: "requires", detail: "Assert a precondition expression" },
  { label: "set", detail: "set <target> = <expr> [by <Actor>]" },
  { label: "move", detail: "move <Char | [C1, C2]> to <Location | null>" },
  { label: "transfer", detail: "transfer <Item> to <Target> | transfer <amount> <Res> from <A> to <B>" },
  { label: "consume", detail: "consume <amount> <Resource> from <Character>" },
  { label: "grant", detail: "grant <amount> <Resource> to <Character>" },
  { label: "join", detail: "join <Character> <Faction>" },
  { label: "leave", detail: "leave <Character> <Faction>" },
  { label: "in_faction", detail: "in_faction(Character, Faction): Bool" },
  { label: "at_time", detail: 'at_time "HH:MM" | "D2 09:00"' },
  { label: "duration", detail: "duration 20m | 1h | 2d" },
  { label: "after", detail: 'after "SceneName" [+ 10m]' },
  { label: "concurrent", detail: 'concurrent with "SceneName"' },
  { label: "ImpossibleTravel", detail: "Built-in law enforcing Dijkstra travel times" },
  { label: "learn", detail: "learn <Char> <Fact> as <State> [from <Source>]" },
  { label: "infer", detail: 'infer <Obs> <Target>.knowledge[<Fact>] as <State> [via "..."]' },
  { label: "deceive", detail: 'deceive <Dec> <Target> about <Fact> as <State> [via "..."]' },
  { label: "thinks", detail: "<Obs>.thinks(<Target>.knowledge[<Fact>]): Epistemic" },
  { label: "observe", detail: "observe <Char> <Fact> [as <State>] [of <Target>] [via \"...\"]" },
  { label: "attach", detail: "attach <Entity | [...]> to <Host>" },
  { label: "detach", detail: "detach <Entity | [...]>" },
  { label: "destroy", detail: "destroy <Item> [by <Actor>]" },
  { label: "forget", detail: "forget <Char | [...]> <Fact | [...] | all>" },
  { label: "broadcast", detail: "broadcast <Fact> [by <Actor>] [to all | [...]]" },
  { label: "assume", detail: "assume <Char> as <Persona>" },
  { label: "unmask", detail: "unmask <Char>" },
  { label: "checkpoint", detail: "checkpoint <Label>" },
  { label: "rewind", detail: "rewind <Label> [keeping knowledge of all | [...]]" },
  { label: "override", detail: 'override [permanent] <Law> because "..."' },
  { label: "allow", detail: 'allow <category> because "..."' },
  { label: "setup", detail: 'setup <Id> "<description>" [involving [...]]' },
  { label: "payoff", detail: "payoff <Id>" },
  { label: "involving", detail: "involving [<Entity>, ...]" },
  { label: "@shot", detail: '@shot <type> [on <Target>] [angle "..."] [mood "..."] [note "..."]' },
  { label: "implies", detail: "Logical implication operator (A implies B)" },
  { label: "forall", detail: "forall x: Type where <cond> => <expr>" },
  { label: "exists", detail: "exists x: Type where <cond> => <expr>" },
  { label: "where", detail: "Filter clause in quantifiers" },
  { label: "count", detail: "count x: Type where <cond>" },
  { label: "once", detail: "Temporal operator: true in at least one prior state" },
  { label: "eventually", detail: "Temporal operator: true before scene/series end" },
  { label: "within", detail: "Temporal operator: within(N | 30m, <expr>)" },
  { label: "action", detail: 'action [<Actor>:] "..."' },
  { label: "dialogue", detail: 'dialogue <Speaker> [through <Vessel>]: "..."' },
  { label: "world", detail: "Global mutable world state" },
  { label: "prev", detail: "Previous snapshot accessor inside laws" },
];

const CHARACTER_BUILTINS: readonly { label: string; detail: string }[] = [
  { label: "alive", detail: "Bool" },
  { label: "location", detail: "Location?" },
  { label: "persona", detail: "Persona?" },
  { label: "attached_to", detail: "Character?" },
  { label: "arc", detail: "String" },
  { label: "goal", detail: "String" },
  { label: "knowledge", detail: "Map<Fact, Epistemic>" },
];

const ITEM_BUILTINS: readonly { label: string; detail: string }[] = [
  { label: "owner", detail: "Character?" },
  { label: "container", detail: "Item?" },
  { label: "location", detail: "Location?" },
  { label: "destroyed", detail: "Bool" },
];

function spanToLspRange(span: Span): LspRange {
  const startLine = Math.max(0, span.start.line - 1);
  const startChar = Math.max(0, span.start.column - 1);
  const endLine = Math.max(startLine, span.end.line - 1);
  const rawEndChar = Math.max(0, span.end.column - 1);
  const endChar =
    endLine === startLine && rawEndChar <= startChar ? startChar + 1 : rawEndChar;
  return {
    start: { line: startLine, character: startChar },
    end: { line: endLine, character: endChar },
  };
}

function filesMatch(a: string, b: string): boolean {
  if (a === b) return true;
  return normalizeModulePath(a) === normalizeModulePath(b);
}

function diagToLsp(diag: Diagnostic): LspDiagnostic {
  const message = diag.hint ? `${diag.message}\nHint: ${diag.hint}` : diag.message;
  const relatedInformation = diag.related?.map((rel) => ({
    file: rel.span.file,
    range: spanToLspRange(rel.span),
    message: rel.message,
  }));
  return {
    range: spanToLspRange(diag.span),
    severity: diag.severity === "error" ? 1 : 2,
    code: diag.code,
    source: "kanon",
    message,
    ...(relatedInformation && relatedInformation.length > 0 ? { relatedInformation } : {}),
  };
}

export function getLspDiagnostics(
  compileResult: CompileResult,
  activeFile: string,
): LspDiagnostic[] {
  const out: LspDiagnostic[] = [];
  for (const diag of compileResult.diagnostics) {
    if (!filesMatch(diag.span.file, activeFile)) continue;
    out.push(diagToLsp(diag));
  }
  return out;
}

function getSourceLine(source: string, zeroBasedLine: number): string {
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  return lines[zeroBasedLine] ?? "";
}

function extractWordAt(
  source: string,
  pos: LspPosition,
): { word: string; qualifier: string | null; range: LspRange } | null {
  const line = getSourceLine(source, pos.line);
  if (line.length === 0) return null;

  let idx = Math.min(pos.character, line.length);
  if (idx === line.length || (idx > 0 && !IDENT_CHAR_RE.test(line[idx]!))) {
    if (idx > 0 && IDENT_CHAR_RE.test(line[idx - 1]!)) {
      idx -= 1;
    }
  }
  if (!line[idx] || !IDENT_CHAR_RE.test(line[idx]!)) return null;

  let start = idx;
  while (start > 0 && IDENT_CHAR_RE.test(line[start - 1]!)) start -= 1;
  let end = idx + 1;
  while (end < line.length && IDENT_CHAR_RE.test(line[end]!)) end += 1;

  const word = line.slice(start, end);
  let qualifier: string | null = null;
  if (start >= 2 && line[start - 1] === ".") {
    let qEnd = start - 1;
    let qStart = qEnd;
    while (qStart > 0 && IDENT_CHAR_RE.test(line[qStart - 1]!)) qStart -= 1;
    if (qStart < qEnd) qualifier = line.slice(qStart, qEnd);
  }

  return {
    word,
    qualifier,
    range: {
      start: { line: pos.line, character: start },
      end: { line: pos.line, character: end },
    },
  };
}

function findSceneIndexAtLine(
  checked: CheckedProgram,
  activeFile: string,
  oneBasedLine: number,
): number {
  for (let i = 0; i < checked.scenes.length; i++) {
    const sc = checked.scenes[i]!;
    if (!filesMatch(sc.span.file, activeFile)) continue;
    if (oneBasedLine >= sc.span.start.line && oneBasedLine <= sc.span.end.line) {
      return i;
    }
  }
  return -1;
}

function getSnapshotAtLine(
  compileResult: CompileResult,
  activeFile: string,
  oneBasedLine: number,
): { snapshot: Snapshot; sceneIndex: number } {
  const checked = compileResult.checked!;
  const sceneIndex = findSceneIndexAtLine(checked, activeFile, oneBasedLine);
  if (sceneIndex >= 0) {
    if (compileResult.stepTrace && compileResult.stepTrace.length > 0) {
      const sceneSteps = compileResult.stepTrace.filter((s) => s.sceneIndex === sceneIndex);
      let chosen: Snapshot | null = null;
      for (const step of sceneSteps) {
        if (step.span.start.line <= oneBasedLine) {
          chosen = step.snapshotAfter;
        } else {
          break;
        }
      }
      if (chosen) {
        return { snapshot: chosen, sceneIndex };
      }
      const beforeScene = compileResult.snapshots[sceneIndex] ?? checked.initialSnapshot;
      return { snapshot: beforeScene, sceneIndex };
    }
    const snap =
      compileResult.snapshots[sceneIndex + 1] ??
      compileResult.snapshots[sceneIndex] ??
      checked.initialSnapshot;
    return { snapshot: snap, sceneIndex };
  }
  const lastSnap =
    compileResult.snapshots[compileResult.snapshots.length - 1] ??
    checked.initialSnapshot;
  return { snapshot: lastSnap, sceneIndex: -1 };
}

function formatVal(v: unknown): string {
  if (v === null || v === undefined) return "null";
  if (typeof v === "string") return JSON.stringify(v);
  return String(v);
}

export function getLspCompletions(
  source: string,
  compileResult: CompileResult,
  pos: LspPosition,
): LspCompletionItem[] {
  const checked = compileResult.checked;
  const line = getSourceLine(source, pos.line);
  const prefix = line.slice(0, pos.character);

  // Dot completion: `object.<field>`
  const dotMatch = /([\p{ID_Start}_][\p{ID_Continue}]*)\.\s*([\p{ID_Continue}]*)$/u.exec(prefix);
  if (dotMatch && checked) {
    const targetName = dotMatch[1]!;
    const out: LspCompletionItem[] = [];

    if (targetName === "world") {
      for (const [k, t] of Object.entries(checked.worldSchema)) {
        out.push({ label: k, kind: LSP_KIND.Variable, detail: typeToString(t) });
      }
      return out;
    }

    const sym = checked.symbols.get(targetName);
    if (sym?.kind === "Character") {
      for (const b of CHARACTER_BUILTINS) {
        out.push({ label: b.label, kind: LSP_KIND.Property, detail: b.detail });
      }
      const schema = getOwn(checked.characterSchemas, sym.name);
      if (schema) {
        for (const [k, t] of Object.entries(schema.constTypes)) {
          out.push({ label: k, kind: LSP_KIND.Field, detail: `const ${typeToString(t)}` });
        }
        for (const [k, t] of Object.entries(schema.varTypes)) {
          out.push({ label: k, kind: LSP_KIND.Field, detail: `var ${typeToString(t)}` });
        }
      }
      return out;
    }

    if (sym?.kind === "Item") {
      for (const b of ITEM_BUILTINS) {
        out.push({ label: b.label, kind: LSP_KIND.Property, detail: b.detail });
      }
      const schema = getOwn(checked.itemSchemas, sym.name);
      if (schema) {
        for (const [k, t] of Object.entries(schema.constTypes)) {
          out.push({ label: k, kind: LSP_KIND.Field, detail: `const ${typeToString(t)}` });
        }
        for (const [k, t] of Object.entries(schema.varTypes)) {
          out.push({ label: k, kind: LSP_KIND.Field, detail: `var ${typeToString(t)}` });
        }
      }
      return out;
    }

    if (sym?.kind === "Fact") {
      out.push({ label: "truth", kind: LSP_KIND.Property, detail: "Bool" });
      out.push({ label: "public", kind: LSP_KIND.Property, detail: "Bool" });
      return out;
    }

    return out;
  }

  const inScene = checked
    ? findSceneIndexAtLine(checked, compileResult.file, pos.line + 1) >= 0
    : false;
  const items: LspCompletionItem[] = [];

  if (inScene) {
    for (const kw of SCENE_KEYWORDS) {
      items.push({ label: kw.label, kind: LSP_KIND.Keyword, detail: kw.detail });
    }
    for (const e of EPISTEMIC_VALUES) {
      items.push({ label: e, kind: LSP_KIND.EnumMember, detail: "Epistemic" });
    }
  } else {
    for (const kw of TOP_LEVEL_KEYWORDS) {
      items.push({ label: kw.label, kind: LSP_KIND.Keyword, detail: kw.detail });
    }
  }

  if (checked) {
    for (const sym of checked.symbols.values()) {
      const kind =
        sym.kind === "Character" || sym.kind === "Persona" || sym.kind === "Trait"
          ? LSP_KIND.Class
          : sym.kind === "Pred"
            ? LSP_KIND.Function
            : sym.kind === "Fact"
              ? LSP_KIND.Event
              : sym.kind === "Location"
                ? LSP_KIND.Module
                : LSP_KIND.Variable;
      items.push({
        label: sym.name,
        kind,
        detail: sym.kind,
      });
    }
  }

  return items;
}

export function getLspDefinition(
  source: string,
  compileResult: CompileResult,
  pos: LspPosition,
): LspLocation | null {
  const checked = compileResult.checked;
  if (!checked) return null;

  const lineText = getSourceLine(source, pos.line);

  // Go-to-definition for `import "..."` and `continues "..."` string literals
  const modMatch = /^\s*(?:import|continues)\s+"([^"]+)"/.exec(lineText);
  if (modMatch && modMatch[1]) {
    const spec = modMatch[1];
    const startCol = lineText.indexOf('"') + 1;
    const endCol = startCol + spec.length;
    if (pos.character >= startCol && pos.character <= endCol) {
      const normSpec = normalizeModulePath(spec);
      for (const fileKey of Object.keys(compileResult.sourcesByFile)) {
        const normKey = normalizeModulePath(fileKey);
        if (normKey === normSpec || normKey.endsWith(`/${normSpec}`)) {
          return {
            file: fileKey,
            range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
          };
        }
      }
    }
  }

  // Go-to-definition for scene names in `after "Scene"` / `concurrent with "Scene"`
  const quoteMatch = /(?:after|concurrent\s+with)\s+"([^"]+)"/.exec(lineText);
  if (quoteMatch && quoteMatch[1]) {
    const targetSceneName = quoteMatch[1];
    const qStart = lineText.indexOf(`"${targetSceneName}"`) + 1;
    const qEnd = qStart + targetSceneName.length;
    if (pos.character >= qStart && pos.character <= qEnd) {
      const targetScene = checked.scenes.find((s) => s.name === targetSceneName);
      if (targetScene) {
        return { file: targetScene.nameSpan.file, range: spanToLspRange(targetScene.nameSpan) };
      }
    }
  }

  const hit = extractWordAt(source, pos);
  if (!hit) return null;

  // Go-to-definition for `world.<var>`
  if (hit.qualifier === "world" && checked.worldVarSpans) {
    const wSpan = getOwn(checked.worldVarSpans, hit.word);
    if (wSpan) {
      return { file: wSpan.file, range: spanToLspRange(wSpan) };
    }
  }

  // Go-to-definition for `payoff <Id>` -> `setup <Id>`
  if (/^\s*payoff\s+/.test(lineText)) {
    for (const sc of checked.scenes) {
      for (const stmt of sc.statements) {
        if (stmt.kind === "SetupStmt" && stmt.id.name === hit.word) {
          return { file: stmt.id.span.file, range: spanToLspRange(stmt.id.span) };
        }
      }
    }
  }

  const sym = checked.symbols.get(hit.word);
  if (!sym) return null;

  return {
    file: sym.span.file,
    range: spanToLspRange(sym.span),
  };
}

export function getLspHover(
  source: string,
  compileResult: CompileResult,
  pos: LspPosition,
): LspHover | null {
  const checked = compileResult.checked;
  if (!checked) return null;

  const hit = extractWordAt(source, pos);
  if (!hit) return null;

  const { snapshot } = getSnapshotAtLine(compileResult, compileResult.file, pos.line + 1);
  const sceneLabel = snapshot.sceneName;

  // Handle `world.<var>` hover
  if (hit.qualifier === "world") {
    const type = getOwn(checked.worldSchema, hit.word);
    if (!type) return null;
    const val = getOwn(snapshot.world, hit.word);
    return {
      contents: {
        kind: "markdown",
        value: `**world.${hit.word}**: \`${typeToString(type)}\`\n\nValue at *${sceneLabel}*: \`${formatVal(val)}\``,
      },
      range: hit.range,
    };
  }

  // Handle `world` hover
  if (hit.word === "world") {
    const lines = ["**world** — Global mutable state", ""];
    for (const [k, t] of Object.entries(checked.worldSchema)) {
      lines.push(`- \`${k}\`: \`${typeToString(t)}\` = \`${formatVal(getOwn(snapshot.world, k))}\``);
    }
    return { contents: { kind: "markdown", value: lines.join("\n") }, range: hit.range };
  }

  const sym = checked.symbols.get(hit.word);
  if (!sym) return null;

  switch (sym.kind) {
    case "Character": {
      const meta = getOwn(checked.characterMeta, sym.name);
      const st = getOwn(snapshot.characters, sym.name);
      const lines = [`**character ${sym.name}**${meta && meta.name !== sym.name ? ` — *${meta.name}*` : ""}`];
      if (meta?.bio) lines.push("", meta.bio);
      if (st) {
        lines.push("", `State at *${sceneLabel}*:`);
        lines.push(`- alive: \`${st.alive}\``);
        lines.push(`- location: \`${st.location ?? "null"}\``);
        if (st.persona) lines.push(`- persona: \`${st.persona}\``);
        if (st.attached_to) lines.push(`- attached_to: \`${st.attached_to}\``);
        if (st.goal) lines.push(`- goal: ${st.goal}`);
        const owned = Object.entries(snapshot.items)
          .filter(([, it]) => it.owner === sym.name && !it.destroyed)
          .map(([id]) => id);
        if (owned.length > 0) lines.push(`- items: ${owned.map((i) => `\`${i}\``).join(", ")}`);
        const known = Object.entries(st.knowledge)
          .filter(([, v]) => v !== "Unaware")
          .map(([k, v]) => `\`${k}: ${v}\``);
        if (known.length > 0) lines.push(`- knowledge: ${known.join(", ")}`);
        if (st.beliefs) {
          const beliefItems: string[] = [];
          for (const [tId, fMap] of Object.entries(st.beliefs)) {
            for (const [fk, fv] of Object.entries(fMap)) {
              if (fv !== "Unaware") beliefItems.push(`\`${tId}.${fk}: ${fv}\``);
            }
          }
          if (beliefItems.length > 0) lines.push(`- beliefs: ${beliefItems.join(", ")}`);
        }
        const customEntries = Object.entries(st.custom);
        if (customEntries.length > 0) {
          lines.push(`- vars: ${customEntries.map(([k, v]) => `\`${k}=${formatVal(v)}\``).join(", ")}`);
        }
      }
      return { contents: { kind: "markdown", value: lines.join("\n") }, range: hit.range };
    }
    case "Item": {
      const meta = getOwn(checked.itemMeta, sym.name);
      const st = getOwn(snapshot.items, sym.name);
      const lines = [`**item ${sym.name}**${meta?.name && meta.name !== sym.name ? ` — *${meta.name}*` : ""}`];
      if (st) {
        lines.push("", `State at *${sceneLabel}*:`);
        lines.push(`- owner: \`${st.owner ?? "null"}\``);
        if (st.container) lines.push(`- container: \`${st.container}\``);
        lines.push(`- location: \`${st.location ?? "null"}\``);
        if (st.destroyed) lines.push(`- destroyed: \`true\``);
      }
      if (meta?.secret) {
        lines.push(`- secret: \`${String(meta.secret)}\``);
      }
      return { contents: { kind: "markdown", value: lines.join("\n") }, range: hit.range };
    }
    case "Fact": {
      const info = getOwn(checked.facts, sym.name);
      const truth = getOwn(snapshot.factTruths, sym.name);
      const isPub = Boolean(getOwn(snapshot.publicFacts, sym.name));
      const lines = [`**${info?.isEvent ? "event fact" : "fact"} ${sym.name}**`];
      if (info?.description) lines.push("", info.description);
      lines.push("", `State at *${sceneLabel}*:`);
      lines.push(`- truth: \`${truth !== undefined ? truth : "unknown"}\``);
      if (isPub) lines.push(`- public: \`true\``);
      if (info?.isCommon) lines.push(`- common: \`true\``);
      return { contents: { kind: "markdown", value: lines.join("\n") }, range: hit.range };
    }
    case "Location": {
      const isEph = checked.ephemeralLocations.has(sym.name);
      const adj = getOwn(checked.locationAdjacency, sym.name) ?? [];
      const mon = getOwn(checked.locationMonitors, sym.name) ?? [];
      const travel = getOwn(checked.locationTravel, sym.name) ?? {};
      const here = Object.entries(snapshot.characters)
        .filter(([, c]) => c.alive && c.location === sym.name)
        .map(([id]) => id);
      const lines = [`**${isEph ? "ephemeral location" : "location"} ${sym.name}**`];
      if (adj.length > 0) lines.push(`- adjacent: ${adj.map((l) => `\`${l}\``).join(", ")}`);
      if (mon.length > 0) lines.push(`- monitors: ${mon.map((l) => `\`${l}\``).join(", ")}`);
      const travelEntries = Object.entries(travel);
      if (travelEntries.length > 0) {
        lines.push(`- travel: ${travelEntries.map(([t, m]) => `\`${t}: ${m}m\``).join(", ")}`);
      }
      lines.push(`- present at *${sceneLabel}*: ${here.length > 0 ? here.map((c) => `\`${c}\``).join(", ") : "none"}`);
      return { contents: { kind: "markdown", value: lines.join("\n") }, range: hit.range };
    }
    case "Relation": {
      const rel = getOwn(checked.relations, sym.name);
      if (!rel) return null;
      const pairs = Object.entries(getOwn(snapshot.relations, sym.name) ?? {});
      const lines = [
        `**relation ${rel.id}** (\`${typeToString(rel.valueType)}\`, default=\`${formatVal(rel.defaultValue)}\`${rel.symmetric ? ", symmetric" : ""})`,
      ];
      if (pairs.length > 0) {
        lines.push("", `State at *${sceneLabel}*:`, ...pairs.map(([p, v]) => `- \`${p}\`: \`${formatVal(v)}\``));
      }
      return { contents: { kind: "markdown", value: lines.join("\n") }, range: hit.range };
    }
    case "Faction": {
      const fac = getOwn(checked.factions, sym.name);
      if (!fac) return null;
      const members = getOwn(snapshot.factions, sym.name) ?? [];
      const lines = [`**faction ${fac.id}**`];
      if (fac.description) lines.push("", fac.description);
      lines.push("", `Members at *${sceneLabel}*: ${members.length > 0 ? members.map((m) => `\`${m}\``).join(", ") : "none"}`);
      return { contents: { kind: "markdown", value: lines.join("\n") }, range: hit.range };
    }
    case "Resource": {
      const res = getOwn(checked.resources, sym.name);
      if (!res) return null;
      const balances = Object.entries(getOwn(snapshot.resources, sym.name) ?? {});
      const lines = [`**resource ${res.id}** (default=\`${res.defaultValue}\`, min=\`${res.minValue}\`)`];
      if (balances.length > 0) {
        lines.push("", `Balances at *${sceneLabel}*:`, ...balances.map(([o, v]) => `- \`${o}\`: \`${v}\``));
      }
      return { contents: { kind: "markdown", value: lines.join("\n") }, range: hit.range };
    }
    case "Persona": {
      const p = getOwn(checked.personas, sym.name);
      if (!p) return null;
      const lines = [
        `**persona ${p.id}** of \`${p.character}\` — *${p.name}*`,
        "",
        `- secret: \`${p.secret}\``,
      ];
      if (p.bio) lines.push(`- bio: ${p.bio}`);
      return { contents: { kind: "markdown", value: lines.join("\n") }, range: hit.range };
    }
    case "Law": {
      const law = getOwn(checked.lawsById, sym.name);
      if (!law) return null;
      const lines = [
        `**${law.isAxiom ? "axiom" : "law"} ${law.id}** (\`on ${law.scope}\`)`,
        "",
        `\`${law.ruleSource}\``,
      ];
      if (law.description) lines.push("", law.description);
      return { contents: { kind: "markdown", value: lines.join("\n") }, range: hit.range };
    }
    case "Trait": {
      const tr = getOwn(checked.traits, sym.name);
      if (!tr) return null;
      const lines = [`**trait ${tr.id}** (\`for ${tr.target}\`)`];
      const fields = [
        ...Object.entries(tr.constTypes).map(([k, t]) => `const ${k}: ${typeToString(t)}`),
        ...Object.entries(tr.varTypes).map(([k, t]) => `var ${k}: ${typeToString(t)}`),
      ];
      if (fields.length > 0) lines.push("", ...fields.map((f) => `- \`${f}\``));
      return { contents: { kind: "markdown", value: lines.join("\n") }, range: hit.range };
    }
    case "Pred": {
      const pred = getOwn(checked.predicates, sym.name);
      if (!pred) return null;
      const params = pred.params.map((p) => `${p.name}: ${typeToString(p.type)}`).join(", ");
      return {
        contents: {
          kind: "markdown",
          value: `**pred ${pred.id}(${params})**\n\n\`${pred.bodySource}\``,
        },
        range: hit.range,
      };
    }
    default:
      return null;
  }
}
