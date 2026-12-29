import type { ActionStmt, DialogueStmt, Expr, SceneDecl, SceneStmt } from "./ast.js";
import type { CheckedProgram } from "./checker.js";
import type { CompileResult } from "./compiler.js";
import { getOwn, setOwn } from "./safeRecord.js";
import { KANON_VERSION } from "./version.js";

export interface FountainExportOptions {
  title?: string;
  includeNotes?: boolean;
  version?: string;
}

export interface FountainSceneRange {
  startLine: number;
  endLine: number;
}

export interface FountainExportResult {
  text: string;
  sceneRanges: Record<string, FountainSceneRange>;
}

const FOUNTAIN_HEADING_PREFIX_RE = /^(?:INT|EXT|EST|INT\.?\/EXT|I\/E)(?:\.|\s)/i;
const FOUNTAIN_TRANSITION_SUFFIX_RE = /TO:\s*$/;

function getBasename(filePath: string): string {
  const normalized = filePath.replace(/\\/g, "/");
  const idx = normalized.lastIndexOf("/");
  return idx >= 0 ? normalized.slice(idx + 1) : normalized;
}

function humanizeIdent(raw: string): string {
  return raw
    .replace(/([\p{Ll}\p{N}])(\p{Lu})/gu, "$1 $2")
    .replace(/(\p{Lu}+)(\p{Lu}\p{Ll})/gu, "$1 $2")
    .replace(/[_\-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function humanizeUpper(raw: string): string {
  return humanizeIdent(raw).toUpperCase();
}

function deriveTitle(filePath: string): string {
  const base = getBasename(filePath).replace(/\.kn$/i, "");
  const words = humanizeIdent(base)
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1));
  return words.length > 0 ? words.join(" ") : "Untitled";
}

function sanitizeNote(raw: string): string {
  return raw
    .replace(/\r?\n+/g, " ")
    .replace(/\[\[/g, "[ [")
    .replace(/\]\]/g, "] ]")
    .trim();
}

function toFountainCue(raw: string): string {
  return raw
    .replace(/_/g, " ")
    .replace(/[()]/g, "")
    .replace(/[^\p{L}\p{N}.'\- ]/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toUpperCase();
}

function resolveCharId(checked: CheckedProgram, ident: string): string | null {
  const sym = checked.symbols.get(ident);
  if (sym?.kind === "Character") return sym.name;
  if (sym?.kind === "Persona") return getOwn(checked.personas, sym.name)?.character ?? null;
  if (getOwn(checked.characterMeta, ident)) return ident;
  const p = getOwn(checked.personas, ident);
  if (p) return p.character;
  return null;
}

function getDisplayName(
  checked: CheckedProgram,
  ident: string,
  activePersonas: ReadonlyMap<string, string | null>,
): string {
  const sym = checked.symbols.get(ident);
  if (sym?.kind === "Persona") {
    const p = getOwn(checked.personas, sym.name);
    return p?.name || humanizeIdent(ident);
  }
  const charId = resolveCharId(checked, ident);
  if (charId !== null) {
    const activePersonaId = activePersonas.get(charId) ?? null;
    if (activePersonaId !== null) {
      const p = getOwn(checked.personas, activePersonaId);
      if (p) return p.name || humanizeIdent(activePersonaId);
    }
    const meta = getOwn(checked.characterMeta, charId);
    return meta?.name || humanizeIdent(charId);
  }
  return humanizeIdent(ident);
}

function resolveThroughCue(
  checked: CheckedProgram,
  stmt: DialogueStmt,
  activePersonas: ReadonlyMap<string, string | null>,
): string | null {
  if (!stmt.through) return null;
  if (stmt.through.kind === "channel") {
    const ch = toFountainCue(stmt.through.value);
    return ch.length > 0 ? ch : null;
  }
  const target = stmt.through.target.name;
  const itemMeta = getOwn(checked.itemMeta, target);
  if (itemMeta) {
    const cue = toFountainCue(itemMeta.name ?? humanizeIdent(target));
    return cue.length > 0 ? cue : null;
  }
  const cue = toFountainCue(getDisplayName(checked, target, activePersonas));
  return cue.length > 0 ? cue : null;
}

function detectPrimaryLocation(
  checked: CheckedProgram,
  scene: SceneDecl,
  charLocations: Readonly<Record<string, string | null>>,
): string | null {
  if (scene.atLocation) {
    return scene.atLocation.name;
  }
  for (const stmt of scene.statements) {
    if (stmt.kind === "MoveStmt" && stmt.to !== null) {
      return stmt.to.name;
    }
    if (stmt.kind === "DialogueStmt") {
      const charId = resolveCharId(checked, stmt.character.name);
      const loc = charId !== null ? (getOwn(charLocations, charId) ?? null) : null;
      if (loc !== null) return loc;
    }
    if (stmt.kind === "ActionStmt" && stmt.actor !== null) {
      const charId = resolveCharId(checked, stmt.actor.name);
      const loc = charId !== null ? (getOwn(charLocations, charId) ?? null) : null;
      if (loc !== null) return loc;
    }
  }
  return null;
}

function formatActionLine(
  checked: CheckedProgram,
  stmt: ActionStmt,
  activePersonas: ReadonlyMap<string, string | null>,
): string {
  const cleanText = stmt.text.replace(/\r?\n+/g, " ").trim();
  let line = cleanText;
  if (stmt.actor !== null) {
    const actorName = getDisplayName(checked, stmt.actor.name, activePersonas);
    if (actorName.length > 0 && !cleanText.toLowerCase().startsWith(actorName.toLowerCase())) {
      line = `${actorName} ${cleanText}`;
    }
  }
  if (
    line.startsWith(".") ||
    FOUNTAIN_HEADING_PREFIX_RE.test(line) ||
    FOUNTAIN_TRANSITION_SUFFIX_RE.test(line)
  ) {
    line = `!${line}`;
  }
  return line;
}

function formatCompactExpr(expr: Expr): string {
  switch (expr.kind) {
    case "BoolLit":
    case "IntLit":
    case "FloatLit":
      return String(expr.value);
    case "StringLit":
      return JSON.stringify(expr.value);
    case "NullLit":
      return "null";
    case "IdentExpr":
      return expr.name;
    case "MemberExpr":
      return `${formatCompactExpr(expr.object)}${expr.optional ? "?." : "."}${expr.property.name}`;
    case "UnaryExpr":
      return `${expr.op}${formatCompactExpr(expr.operand)}`;
    case "BinaryExpr":
      return `${formatCompactExpr(expr.left)} ${expr.op} ${formatCompactExpr(expr.right)}`;
    default:
      return "...";
  }
}

function formatSceneTimingNote(scene: SceneDecl): string | null {
  const parts: string[] = [];
  if (scene.atTime) parts.push(`at_time "${scene.atTime.raw}"`);
  if (scene.duration) parts.push(`duration ${scene.duration.raw}`);
  if (scene.after) {
    const off = scene.after.offsetMinutes > 0 ? ` + ${scene.after.offsetMinutes}m` : "";
    parts.push(`after "${scene.after.sceneName}"${off}`);
  }
  if (scene.concurrentWith) {
    parts.push(`concurrent with "${scene.concurrentWith.sceneName}"`);
  }
  return parts.length > 0 ? `time: ${parts.join(", ")}` : null;
}

function formatStructuralNote(stmt: SceneStmt): string | null {
  switch (stmt.kind) {
    case "RequiresStmt":
      return `requires ${stmt.exprSource}`;
    case "SetStmt":
      return `set ${stmt.target.object.name}.${stmt.target.field.name} = ${formatCompactExpr(stmt.value)}${stmt.actor ? ` by ${stmt.actor.name}` : ""}`;
    case "BatchSetStmt":
      return `set [${stmt.objects.map((o) => o.name).join(", ")}].${stmt.field.name} = ${formatCompactExpr(stmt.value)}${stmt.actor ? ` by ${stmt.actor.name}` : ""}`;
    case "MoveStmt":
      return `move ${stmt.characters.map((c) => c.name).join(", ")} to ${stmt.to?.name ?? "null"}`;
    case "TransferStmt":
      return `transfer ${stmt.item.name} to ${stmt.to?.name ?? "null"}`;
    case "DestroyStmt":
      return `destroy ${stmt.item.name}${stmt.actor ? ` by ${stmt.actor.name}` : ""}`;
    case "AttachStmt":
      return `attach ${stmt.entities.map((e) => e.name).join(", ")} to ${stmt.host.name}`;
    case "DetachStmt":
      return `detach ${stmt.entities.map((e) => e.name).join(", ")}`;
    case "LearnStmt":
      return `learn ${stmt.character.name} ${stmt.fact.name} as ${stmt.state.name}${stmt.source ? ` from ${stmt.source.name}` : ""}${stmt.via ? ` via "${stmt.via.value}"` : ""}`;
    case "InferStmt":
      return `infer ${stmt.observer.name} ${stmt.target.name}.knowledge[${stmt.fact.name}] as ${stmt.state.name}${stmt.via ? ` via "${stmt.via.value}"` : ""}`;
    case "DeceiveStmt":
      return `deceive ${stmt.deceiver.name} ${stmt.target.name} about ${stmt.fact.name} as ${stmt.state.name}${stmt.via ? ` via "${stmt.via.value}"` : ""}`;
    case "ObserveStmt":
      return `observe ${stmt.observer.name} ${stmt.fact.name}${stmt.target ? ` of ${stmt.target.name}` : ""}${stmt.via ? ` via "${stmt.via.value}"` : ""}`;
    case "BroadcastStmt": {
      const targetStr =
        stmt.target.kind === "all"
          ? " to all"
          : stmt.target.kind === "locations"
            ? ` to [${stmt.target.locations.map((l) => l.name).join(", ")}]`
            : "";
      return `broadcast ${stmt.fact.name}${stmt.actor ? ` by ${stmt.actor.name}` : ""}${targetStr}`;
    }
    case "AssumeStmt":
      return `assume ${stmt.character.name} as ${stmt.persona.name}`;
    case "UnmaskStmt":
      return `unmask ${stmt.character.name}`;
    case "ForgetStmt": {
      const factsStr =
        stmt.facts.kind === "all"
          ? "all"
          : stmt.facts.facts.map((f) => f.name).join(", ");
      return `forget ${stmt.characters.map((c) => c.name).join(", ")} ${factsStr}`;
    }
    case "CheckpointStmt":
      return `checkpoint ${stmt.label.name}`;
    case "RewindStmt":
      return `rewind ${stmt.label.name}`;
    case "OverrideStmt":
      return `override${stmt.permanent ? " permanent" : ""} ${stmt.law.name} because "${stmt.reason}"`;
    case "AllowStmt":
      return `allow ${stmt.category.name} because "${stmt.reason}"`;
    case "SetRelationStmt":
      return `set ${stmt.relation.name}(${stmt.from.name}, ${stmt.to.name}) = ${formatCompactExpr(stmt.value)}${stmt.actor ? ` by ${stmt.actor.name}` : ""}`;
    case "JoinFactionStmt":
      return `join ${stmt.character.name} ${stmt.faction.name}`;
    case "LeaveFactionStmt":
      return `leave ${stmt.character.name} ${stmt.faction.name}`;
    case "TransferResourceStmt":
      return `transfer ${formatCompactExpr(stmt.amount)} ${stmt.resource.name} from ${stmt.from.name} to ${stmt.to.name}`;
    case "ConsumeResourceStmt":
      return `consume ${formatCompactExpr(stmt.amount)} ${stmt.resource.name} from ${stmt.owner.name}`;
    case "GrantResourceStmt":
      return `grant ${formatCompactExpr(stmt.amount)} ${stmt.resource.name} to ${stmt.owner.name}`;
    case "SetupStmt": {
      const inv =
        stmt.involving && stmt.involving.length > 0
          ? ` involving [${stmt.involving.map((i) => i.name).join(", ")}]`
          : "";
      return `setup ${stmt.id.name}: "${stmt.description.value}"${inv}`;
    }
    case "PayoffStmt":
      return `payoff ${stmt.id.name}`;
    case "ActionStmt":
    case "DialogueStmt":
      return null;
  }
}

export function exportToFountain(
  compileResult: CompileResult,
  options?: FountainExportOptions,
): FountainExportResult {
  const checked = compileResult.checked;
  if (!checked) {
    return { text: "", sceneRanges: {} };
  }

  const version = options?.version ?? KANON_VERSION;
  const includeNotes = Boolean(options?.includeNotes);
  const title = options?.title?.trim() || deriveTitle(compileResult.file);
  const baseName = getBasename(compileResult.file);

  const lines: string[] = [
    `Title: ${title}`,
    `Credit: Generated by Kanon v${version}`,
    `Notes: Deterministic export from ${baseName}`,
    "",
  ];

  const sceneRanges: Record<string, FountainSceneRange> = {};
  const startIdx = compileResult.targetStartSceneIndex;
  const targetScenes = checked.scenes.slice(startIdx);

  for (let i = 0; i < targetScenes.length; i++) {
    const scene = targetScenes[i]!;
    const globalSceneIdx = startIdx + i;
    const snapBefore = compileResult.snapshots[globalSceneIdx] ?? checked.initialSnapshot;

    const activePersonas = new Map<string, string | null>();
    const charLocations: Record<string, string | null> = {};
    for (const [charId, cSnap] of Object.entries(snapBefore.characters)) {
      activePersonas.set(charId, cSnap.persona);
      setOwn(charLocations, charId, cSnap.location);
    }

    const timelinePrefix =
      scene.timeline === "flashback"
        ? "FLASHBACK - "
        : scene.timeline === "flashforward"
          ? "FLASHFORWARD - "
          : scene.timeline === "recount"
            ? `RECOUNT${scene.recountBy ? ` (BY ${humanizeUpper(scene.recountBy.name)})` : ""} - `
            : "";
    const primaryLoc = detectPrimaryLocation(checked, scene, charLocations);
    const sceneHeading =
      primaryLoc !== null
        ? `INT./EXT. ${timelinePrefix}${humanizeUpper(primaryLoc)} - ${humanizeUpper(scene.name)}`
        : `.${timelinePrefix}SCENE - ${humanizeUpper(scene.name)}`;

    if (lines[lines.length - 1] !== "") {
      lines.push("");
    }
    const startLine = lines.length + 1;
    lines.push(sceneHeading);

    const blocks: string[][] = [];
    if (includeNotes) {
      const timingNote = formatSceneTimingNote(scene);
      if (timingNote) {
        blocks.push([`[[${sanitizeNote(timingNote)}]]`]);
      }
    }
    for (const stmt of scene.statements) {
      if (stmt.kind === "MoveStmt") {
        const dest = stmt.to?.name ?? null;
        for (const c of stmt.characters) {
          const charId = resolveCharId(checked, c.name);
          if (charId !== null) setOwn(charLocations, charId, dest);
        }
        if (includeNotes) {
          const note = formatStructuralNote(stmt);
          if (note) blocks.push([`[[${sanitizeNote(note)}]]`]);
        }
        continue;
      }
      if (stmt.kind === "AssumeStmt") {
        const charId = resolveCharId(checked, stmt.character.name);
        if (charId !== null) activePersonas.set(charId, stmt.persona.name);
        if (includeNotes) {
          const note = formatStructuralNote(stmt);
          if (note) blocks.push([`[[${sanitizeNote(note)}]]`]);
        }
        continue;
      }
      if (stmt.kind === "UnmaskStmt") {
        const charId = resolveCharId(checked, stmt.character.name);
        if (charId !== null) activePersonas.set(charId, null);
        if (includeNotes) {
          const note = formatStructuralNote(stmt);
          if (note) blocks.push([`[[${sanitizeNote(note)}]]`]);
        }
        continue;
      }
      if (stmt.kind === "ActionStmt") {
        blocks.push([formatActionLine(checked, stmt, activePersonas)]);
        continue;
      }
      if (stmt.kind === "DialogueStmt") {
        const speakerName = getDisplayName(checked, stmt.character.name, activePersonas);
        const speakerCue = toFountainCue(speakerName);
        const throughCue = resolveThroughCue(checked, stmt, activePersonas);
        const cue = throughCue !== null ? `${speakerCue} (THROUGH ${throughCue})` : speakerCue;
        const dialogueText = stmt.text.replace(/\r?\n+/g, " ").trim();
        blocks.push([cue, dialogueText]);
        continue;
      }
      if (includeNotes) {
        const note = formatStructuralNote(stmt);
        if (note) {
          blocks.push([`[[${sanitizeNote(note)}]]`]);
        }
      }
    }

    if (blocks.length === 0) {
      blocks.push([`[[Silent scene: ${sanitizeNote(scene.name)}]]`]);
    }

    for (const block of blocks) {
      lines.push("");
      for (const bl of block) {
        lines.push(bl);
      }
    }

    const endLine = lines.length;
    setOwn(sceneRanges, scene.name, { startLine, endLine });
  }

  return {
    text: `${lines.join("\n")}\n`,
    sceneRanges,
  };
}
