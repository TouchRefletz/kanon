import type { DialogueStmt, SceneDecl, SceneStmt } from "./ast.js";
import { canonicalStringify } from "./canonicalJson.js";
import type { CheckedProgram, Snapshot } from "./checker.js";
import type { CompileResult } from "./compiler.js";
import { formatMinutesAsClock } from "./engine/clock.js";
import type { RecountContradiction, StepTraceEntry } from "./engine.js";
import { getOwn } from "./safeRecord.js";
import type { RuntimeValue } from "./types.js";
import { KANON_VERSION } from "./version.js";

export const STORYBOARD_SCHEMA_VERSION = "kanon.storyboard.v1" as const;

export interface StoryboardCharacterInFrame {
  id: string;
  displayName: string;
  persona: string | null;
  alive: boolean;
  attachedTo: string | null;
  heldItems: string[];
}

export interface StoryboardPropInFrame {
  id: string;
  name: string;
  owner: string | null;
  container: string | null;
  secret: boolean | string;
}

export interface StoryboardDialogueInfo {
  speakerId: string;
  spokenAs: string;
  through?: string;
  text: string;
}

export interface StoryboardPanel {
  panelId: string;
  sceneName: string;
  stmtIndex: number;
  stmtKind: SceneStmt["kind"] | "Establishing";
  line: number;
  shotType: string;
  angle?: string;
  mood?: string;
  directorNote?: string;
  focus: string | null;
  location: string | null;
  adjacentLocations: string[];
  monitoredLocations: string[];
  presentCharacters: StoryboardCharacterInFrame[];
  backgroundCharacters?: StoryboardCharacterInFrame[];
  propsInScene: StoryboardPropInFrame[];
  worldFlags: Record<string, RuntimeValue>;
  actionText?: string;
  dialogue?: StoryboardDialogueInfo;
  epistemicCue?: string;
  continuityTags: string[];
  promptBrief: string;
}

export interface StoryboardScene {
  sceneIndex: number;
  name: string;
  timeline: SceneDecl["timeline"];
  recountBy?: string;
  location: string | null;
  timeLabel?: string;
  durationMinutes?: number;
  concurrentWith?: string;
  recountDivergences?: RecountContradiction[];
  panels: StoryboardPanel[];
}

export interface KanonStoryboard {
  schemaVersion: typeof STORYBOARD_SCHEMA_VERSION;
  version: string;
  title: string;
  file: string;
  totalScenes: number;
  totalPanels: number;
  scenes: StoryboardScene[];
}

export interface StoryboardOptions {
  title?: string;
  scene?: string;
  includeNonVisual?: boolean;
  /** Exclude characters who are merely parked at the location and never participate in the scene. */
  activeCastOnly?: boolean;
  /** Collapse consecutive un-annotated `move` statements into a single WIDE staging panel. */
  compactMoves?: boolean;
}

const VISUAL_STMT_KINDS = new Set<SceneStmt["kind"]>([
  "MoveStmt",
  "ActionStmt",
  "DialogueStmt",
  "TransferStmt",
  "DestroyStmt",
  "AssumeStmt",
  "UnmaskStmt",
  "ObserveStmt",
  "DeceiveStmt",
  "BroadcastStmt",
  "CheckpointStmt",
  "RewindStmt",
  "SetupStmt",
  "PayoffStmt",
]);

function getBasename(filePath: string): string {
  const norm = filePath.replace(/\\/g, "/");
  const idx = norm.lastIndexOf("/");
  return idx >= 0 ? norm.slice(idx + 1) : norm;
}

function humanizeIdent(raw: string): string {
  return raw
    .replace(/([\p{Ll}\p{N}])(\p{Lu})/gu, "$1 $2")
    .replace(/(\p{Lu}+)(\p{Lu}\p{Ll})/gu, "$1 $2")
    .replace(/[_\-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function deriveTitle(filePath: string): string {
  const base = getBasename(filePath).replace(/\.(kn|knh)$/i, "");
  const words = humanizeIdent(base)
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1));
  return words.length > 0 ? words.join(" ") : "Untitled";
}

function resolveCharId(checked: CheckedProgram, ident: string): string | null {
  const sym = checked.symbols.get(ident);
  if (sym?.kind === "Character") return sym.name;
  if (sym?.kind === "Persona") return getOwn(checked.personas, sym.name)?.character ?? null;
  if (getOwn(checked.characterMeta, ident)) return ident;
  const p = getOwn(checked.personas, ident);
  return p ? p.character : null;
}

function getDisplayName(
  checked: CheckedProgram,
  ident: string,
  snap: Snapshot,
): string {
  const sym = checked.symbols.get(ident);
  if (sym?.kind === "Persona") {
    const p = getOwn(checked.personas, sym.name);
    return p?.name || humanizeIdent(ident);
  }
  const charId = resolveCharId(checked, ident);
  if (charId !== null) {
    const cSnap = getOwn(snap.characters, charId);
    if (cSnap?.persona) {
      const p = getOwn(checked.personas, cSnap.persona);
      if (p) return p.name || humanizeIdent(cSnap.persona);
    }
    const meta = getOwn(checked.characterMeta, charId);
    return meta?.name || humanizeIdent(charId);
  }
  return humanizeIdent(ident);
}

function collectSceneActiveCharIds(checked: CheckedProgram, scene: SceneDecl): Set<string> {
  const active = new Set<string>();
  const addRef = (raw: string | undefined | null) => {
    if (!raw) return;
    const cid = resolveCharId(checked, raw);
    if (cid) active.add(cid);
  };
  for (const ch of scene.presentCharacters ?? []) addRef(ch.name);
  for (const stmt of scene.statements) {
    if (stmt.shot?.target) addRef(stmt.shot.target.name);
    switch (stmt.kind) {
      case "MoveStmt":
        for (const c of stmt.characters) addRef(c.name);
        break;
      case "ActionStmt":
        addRef(stmt.actor?.name);
        break;
      case "DialogueStmt":
        addRef(stmt.character.name);
        if (stmt.through?.kind === "entity") addRef(stmt.through.target.name);
        break;
      case "TransferStmt":
        addRef(stmt.to?.name);
        break;
      case "DestroyStmt":
        addRef(stmt.actor?.name);
        break;
      case "AssumeStmt":
      case "UnmaskStmt":
        addRef(stmt.character.name);
        break;
      case "ObserveStmt":
        addRef(stmt.observer.name);
        addRef(stmt.target?.name);
        break;
      case "LearnStmt":
        addRef(stmt.character.name);
        addRef(stmt.source?.name);
        break;
      case "InferStmt":
        addRef(stmt.observer.name);
        addRef(stmt.target.name);
        break;
      case "DeceiveStmt":
        addRef(stmt.deceiver.name);
        addRef(stmt.target.name);
        break;
      case "BroadcastStmt":
        addRef(stmt.actor?.name);
        break;
      case "SetStmt":
        addRef(stmt.actor?.name);
        addRef(stmt.target.object.name);
        break;
      case "BatchSetStmt":
        addRef(stmt.actor?.name);
        for (const o of stmt.objects) addRef(o.name);
        break;
      case "SetupStmt":
        for (const inv of stmt.involving ?? []) addRef(inv.name);
        break;
      case "AttachStmt":
        for (const e of stmt.entities) addRef(e.name);
        addRef(stmt.host.name);
        break;
      case "DetachStmt":
        for (const e of stmt.entities) addRef(e.name);
        break;
      case "ForgetStmt":
        for (const c of stmt.characters) addRef(c.name);
        addRef(stmt.actor?.name);
        break;
      case "JoinFactionStmt":
      case "LeaveFactionStmt":
        addRef(stmt.character.name);
        break;
      case "SetRelationStmt":
        addRef(stmt.from.name);
        addRef(stmt.to.name);
        addRef(stmt.actor?.name);
        break;
      case "TransferResourceStmt":
        addRef(stmt.from.name);
        addRef(stmt.to.name);
        break;
      case "ConsumeResourceStmt":
      case "GrantResourceStmt":
        addRef(stmt.owner.name);
        break;
      default:
        break;
    }
  }
  return active;
}

function partitionCharacters(
  allAtLoc: StoryboardCharacterInFrame[],
  sceneActiveIds: ReadonlySet<string>,
  activeCastOnly: boolean,
): {
  presentCharacters: StoryboardCharacterInFrame[];
  backgroundCharacters?: StoryboardCharacterInFrame[];
} {
  const active: StoryboardCharacterInFrame[] = [];
  const bg: StoryboardCharacterInFrame[] = [];
  for (const ch of allAtLoc) {
    if (sceneActiveIds.has(ch.id)) active.push(ch);
    else bg.push(ch);
  }
  if (activeCastOnly) {
    return {
      presentCharacters: active,
      ...(bg.length > 0 ? { backgroundCharacters: bg } : {}),
    };
  }
  return {
    presentCharacters: allAtLoc,
    ...(bg.length > 0 ? { backgroundCharacters: bg } : {}),
  };
}

function resolveEffectiveItemLoc(snap: Snapshot, itemId: string, seen = new Set<string>()): string | null {
  if (seen.has(itemId)) return null;
  seen.add(itemId);
  const it = getOwn(snap.items, itemId);
  if (!it || it.destroyed) return null;
  if (it.owner) {
    return getOwn(snap.characters, it.owner)?.location ?? null;
  }
  if (it.container) {
    return resolveEffectiveItemLoc(snap, it.container, seen);
  }
  return it.location ?? null;
}

function collectPresentCharacters(
  checked: CheckedProgram,
  snap: Snapshot,
  location: string | null,
): StoryboardCharacterInFrame[] {
  const out: StoryboardCharacterInFrame[] = [];
  const ids = Object.keys(snap.characters).sort();
  for (const id of ids) {
    const c = getOwn(snap.characters, id)!;
    if (location !== null && c.location !== location) continue;
    if (location === null && !c.alive) continue;
    const heldItems = Object.keys(snap.items)
      .filter((itemId) => {
        const it = getOwn(snap.items, itemId);
        return it && !it.destroyed && it.owner === id;
      })
      .sort();
    out.push({
      id,
      displayName: getDisplayName(checked, id, snap),
      persona: c.persona ?? null,
      alive: c.alive,
      attachedTo: c.attached_to ?? null,
      heldItems,
    });
  }
  return out;
}

function collectPropsInScene(
  checked: CheckedProgram,
  snap: Snapshot,
  location: string | null,
): StoryboardPropInFrame[] {
  if (location === null) return [];
  const out: StoryboardPropInFrame[] = [];
  for (const itemId of Object.keys(snap.items).sort()) {
    const it = getOwn(snap.items, itemId)!;
    if (it.destroyed) continue;
    if (resolveEffectiveItemLoc(snap, itemId) !== location) continue;
    const meta = getOwn(checked.itemMeta, itemId);
    out.push({
      id: itemId,
      name: meta?.name ?? humanizeIdent(itemId),
      owner: it.owner,
      container: it.container,
      secret: meta?.secret ?? false,
    });
  }
  return out;
}

function detectSceneLocation(
  checked: CheckedProgram,
  scene: SceneDecl,
  snapBefore: Snapshot,
): string | null {
  if (scene.atLocation) return scene.atLocation.name;
  for (const stmt of scene.statements) {
    if (stmt.kind === "MoveStmt" && stmt.to) return stmt.to.name;
    if (stmt.kind === "DialogueStmt") {
      const cid = resolveCharId(checked, stmt.character.name);
      const loc = cid ? getOwn(snapBefore.characters, cid)?.location ?? null : null;
      if (loc) return loc;
    }
    if (stmt.kind === "ActionStmt" && stmt.actor) {
      const cid = resolveCharId(checked, stmt.actor.name);
      const loc = cid ? getOwn(snapBefore.characters, cid)?.location ?? null : null;
      if (loc) return loc;
    }
  }
  return null;
}

function resolveDialogueThrough(
  checked: CheckedProgram,
  stmt: DialogueStmt,
  snap: Snapshot,
): string | undefined {
  if (!stmt.through) return undefined;
  if (stmt.through.kind === "channel") return stmt.through.value;
  const target = stmt.through.target.name;
  const itemMeta = getOwn(checked.itemMeta, target);
  if (itemMeta) return itemMeta.name ?? humanizeIdent(target);
  return getDisplayName(checked, target, snap);
}

function normalizeShotType(raw: string): string {
  return raw.trim().replace(/[\s\-]+/g, "_").toUpperCase();
}

function inferShotType(stmt: SceneStmt, presentCount: number): string {
  if (stmt.shot) return normalizeShotType(stmt.shot.shotType);
  switch (stmt.kind) {
    case "MoveStmt":
      return "WIDE";
    case "TransferStmt":
    case "DestroyStmt":
      return "INSERT";
    case "ObserveStmt":
      return stmt.target ? "INSERT" : "CLOSE_UP";
    case "AssumeStmt":
    case "UnmaskStmt":
      return "REVEAL";
    case "DialogueStmt":
      if (stmt.through) return "SPLIT_SCREEN";
      return presentCount === 2 ? "OVER_THE_SHOULDER" : "CLOSE_UP";
    case "ActionStmt":
      return presentCount <= 1 ? "CLOSE_UP" : "MEDIUM";
    case "DeceiveStmt":
      return "CLOSE_UP";
    case "BroadcastStmt":
    case "RewindStmt":
      return "MONTAGE";
    default:
      return "MEDIUM";
  }
}

function buildPromptBrief(panel: Omit<StoryboardPanel, "panelId" | "promptBrief">): string {
  const parts: string[] = [];
  parts.push(`${panel.shotType} shot`);
  if (panel.angle) parts.push(`angle: ${panel.angle}`);
  if (panel.location) parts.push(`in ${panel.location}`);
  if (panel.mood) parts.push(`mood: ${panel.mood}`);
  if (panel.presentCharacters.length > 0) {
    const castDesc = panel.presentCharacters
      .map((c) => {
        const tags: string[] = [];
        if (c.persona) tags.push(`masked as ${c.displayName}`);
        if (!c.alive) tags.push("deceased");
        if (c.heldItems.length > 0) tags.push(`holding ${c.heldItems.join(", ")}`);
        return tags.length > 0 ? `${c.displayName} (${tags.join(", ")})` : c.displayName;
      })
      .join("; ");
    parts.push(`characters: ${castDesc}`);
  }
  const activeFlags = Object.entries(panel.worldFlags)
    .filter(([, v]) => v === true || (typeof v === "number" && v !== 0) || (typeof v === "string" && v !== ""))
    .map(([k, v]) => `${k}=${String(v)}`);
  if (activeFlags.length > 0) {
    parts.push(`world state: ${activeFlags.join(", ")}`);
  }
  if (panel.actionText) {
    parts.push(`action: ${panel.actionText}`);
  } else if (panel.dialogue) {
    const via = panel.dialogue.through ? ` [via ${panel.dialogue.through}]` : "";
    parts.push(`dialogue ${panel.dialogue.spokenAs}${via}: "${panel.dialogue.text}"`);
  } else if (panel.epistemicCue) {
    parts.push(`beat: ${panel.epistemicCue}`);
  }
  if (panel.directorNote) {
    parts.push(`note: ${panel.directorNote}`);
  }
  return parts.join(" | ");
}

function timelineTags(scene: SceneDecl): string[] {
  const tags: string[] = [];
  if (scene.timeline === "flashback") tags.push("FLASHBACK");
  if (scene.timeline === "flashforward") tags.push("FLASHFORWARD");
  if (scene.timeline === "recount") tags.push("RECOUNT");
  if (scene.concurrentWith) tags.push("CONCURRENT");
  return tags;
}

export function buildStoryboard(
  compileResult: CompileResult,
  options?: StoryboardOptions,
): KanonStoryboard {
  const checked = compileResult.checked;
  const title = options?.title?.trim() || deriveTitle(compileResult.file);
  if (!checked) {
    return {
      schemaVersion: STORYBOARD_SCHEMA_VERSION,
      version: KANON_VERSION,
      title,
      file: compileResult.file,
      totalScenes: 0,
      totalPanels: 0,
      scenes: [],
    };
  }

  const startIdx = compileResult.targetStartSceneIndex;
  const targetScenes = checked.scenes.slice(startIdx);
  const traceByScene = new Map<number, StepTraceEntry[]>();
  for (const entry of compileResult.stepTrace ?? []) {
    let list = traceByScene.get(entry.sceneIndex);
    if (!list) {
      list = [];
      traceByScene.set(entry.sceneIndex, list);
    }
    list.push(entry);
  }

  const recountByScene = new Map<string, RecountContradiction[]>();
  for (const rr of compileResult.recountReports ?? []) {
    recountByScene.set(rr.scene, rr.contradictions);
  }

  const outScenes: StoryboardScene[] = [];
  let totalPanels = 0;

  for (let i = 0; i < targetScenes.length; i++) {
    const scene = targetScenes[i]!;
    if (options?.scene && scene.name !== options.scene) continue;
    const globalSceneIdx = startIdx + i;
    const snapBefore = compileResult.snapshots[globalSceneIdx] ?? checked.initialSnapshot;
    const sceneTrace = traceByScene.get(globalSceneIdx) ?? [];
    const baseLocation = detectSceneLocation(checked, scene, snapBefore);
    const sceneActiveIds = collectSceneActiveCharIds(checked, scene);
    const activeCastOnly = Boolean(options?.activeCastOnly);
    const compactMoves = Boolean(options?.compactMoves);
    let currentLocation = baseLocation;
    const panels: StoryboardPanel[] = [];
    const sceneTags = timelineTags(scene);
    const sceneNumStr = String(outScenes.length + 1).padStart(2, "0");

    const addPanel = (draft: Omit<StoryboardPanel, "panelId" | "promptBrief">) => {
      const panelId = `S${sceneNumStr}-P${String(panels.length + 1).padStart(2, "0")}`;
      const full: StoryboardPanel = {
        ...draft,
        panelId,
        promptBrief: buildPromptBrief(draft),
      };
      panels.push(full);
      totalPanels += 1;
    };

    const firstStmt = scene.statements[0];
    const shouldEmitEstablishing =
      baseLocation !== null &&
      (!firstStmt || (firstStmt.kind !== "MoveStmt" && !firstStmt.shot));
    if (shouldEmitEstablishing) {
      const partitioned = partitionCharacters(
        collectPresentCharacters(checked, snapBefore, baseLocation),
        sceneActiveIds,
        activeCastOnly,
      );
      const props = collectPropsInScene(checked, snapBefore, baseLocation);
      addPanel({
        sceneName: scene.name,
        stmtIndex: -1,
        stmtKind: "Establishing",
        line: scene.span.start.line,
        shotType: "ESTABLISHING",
        focus: baseLocation,
        location: baseLocation,
        adjacentLocations: [...(getOwn(checked.locationAdjacency, baseLocation) ?? [])],
        monitoredLocations: [...(getOwn(checked.locationMonitors, baseLocation) ?? [])],
        ...partitioned,
        propsInScene: props,
        worldFlags: { ...snapBefore.world },
        continuityTags: [...sceneTags],
      });
    }

    for (let sIdx = 0; sIdx < scene.statements.length; sIdx++) {
      const stmt = scene.statements[sIdx]!;
      if (!options?.includeNonVisual && !stmt.shot && !VISUAL_STMT_KINDS.has(stmt.kind)) {
        continue;
      }

      // Optionally collapse consecutive un-annotated `move` statements into one staging panel
      if (compactMoves && stmt.kind === "MoveStmt" && !stmt.shot) {
        let endIdx = sIdx;
        const moveSummaries: string[] = [];
        let lastLoc: string | null = stmt.to?.name ?? null;
        while (endIdx < scene.statements.length) {
          const cur = scene.statements[endIdx]!;
          if (cur.kind !== "MoveStmt" || cur.shot) break;
          const tr = sceneTrace.find((t) => t.stmtIndex === endIdx);
          const curSnap =
            tr?.snapshotAfter ?? compileResult.snapshots[globalSceneIdx + 1] ?? snapBefore;
          const names = cur.characters.map((c) => getDisplayName(checked, c.name, curSnap)).join(", ");
          moveSummaries.push(`${names} -> ${cur.to?.name ?? "offscreen"}`);
          lastLoc = cur.to?.name ?? null;
          endIdx += 1;
        }
        const finalMoveIdx = endIdx - 1;
        if (finalMoveIdx > sIdx) {
          const lastTrace = sceneTrace.find((t) => t.stmtIndex === finalMoveIdx);
          const snap =
            lastTrace?.snapshotAfter ?? compileResult.snapshots[globalSceneIdx + 1] ?? snapBefore;
          currentLocation = lastLoc;
          const partitioned = partitionCharacters(
            collectPresentCharacters(checked, snap, lastLoc),
            sceneActiveIds,
            activeCastOnly,
          );
          const props = collectPropsInScene(checked, snap, lastLoc);
          addPanel({
            sceneName: scene.name,
            stmtIndex: sIdx,
            stmtKind: "MoveStmt",
            line: stmt.span.start.line,
            shotType: "WIDE",
            focus: lastLoc,
            location: lastLoc,
            adjacentLocations: lastLoc ? [...(getOwn(checked.locationAdjacency, lastLoc) ?? [])] : [],
            monitoredLocations: lastLoc ? [...(getOwn(checked.locationMonitors, lastLoc) ?? [])] : [],
            ...partitioned,
            propsInScene: props,
            worldFlags: { ...snap.world },
            actionText: `Staging: ${moveSummaries.join("; ")}.`,
            continuityTags: [...new Set([...sceneTags, "STAGING_GROUP"])],
          });
          sIdx = finalMoveIdx;
          continue;
        }
      }

      const traceEntry = sceneTrace.find((t) => t.stmtIndex === sIdx);
      const snap = traceEntry?.snapshotAfter ?? compileResult.snapshots[globalSceneIdx + 1] ?? snapBefore;

      // Determine panel location dynamically from the statement & snapshot
      let panelLoc = currentLocation;
      if (stmt.kind === "MoveStmt") {
        panelLoc = stmt.to?.name ?? null;
        currentLocation = panelLoc;
      } else if (stmt.kind === "DialogueStmt") {
        const cid = resolveCharId(checked, stmt.character.name);
        const loc = cid ? getOwn(snap.characters, cid)?.location ?? null : null;
        if (loc) {
          panelLoc = loc;
          currentLocation = loc;
        }
      } else if (stmt.kind === "ActionStmt" && stmt.actor) {
        const cid = resolveCharId(checked, stmt.actor.name);
        const loc = cid ? getOwn(snap.characters, cid)?.location ?? null : null;
        if (loc) {
          panelLoc = loc;
          currentLocation = loc;
        }
      } else if (stmt.kind === "ObserveStmt") {
        const cid = resolveCharId(checked, stmt.observer.name);
        const loc = cid ? getOwn(snap.characters, cid)?.location ?? null : null;
        if (loc) panelLoc = loc;
      }

      const allAtLoc = collectPresentCharacters(checked, snap, panelLoc);
      const partitioned = partitionCharacters(allAtLoc, sceneActiveIds, activeCastOnly);
      const present = partitioned.presentCharacters;
      const props = collectPropsInScene(checked, snap, panelLoc);
      const tags = [...sceneTags];
      let focus: string | null = stmt.shot?.target?.name ?? null;
      let actionText: string | undefined;
      let dialogue: StoryboardDialogueInfo | undefined;
      let epistemicCue: string | undefined;

      switch (stmt.kind) {
        case "MoveStmt": {
          const names = stmt.characters.map((c) => getDisplayName(checked, c.name, snap)).join(", ");
          actionText = `${names} moves to ${stmt.to?.name ?? "offscreen"}.`;
          if (!focus && stmt.characters[0]) focus = stmt.characters[0].name;
          break;
        }
        case "ActionStmt": {
          const actorName = stmt.actor ? `${getDisplayName(checked, stmt.actor.name, snap)}: ` : "";
          actionText = `${actorName}${stmt.text}`;
          if (!focus && stmt.actor) focus = stmt.actor.name;
          break;
        }
        case "DialogueStmt": {
          const speakerId = resolveCharId(checked, stmt.character.name) ?? stmt.character.name;
          const spokenAs = getDisplayName(checked, stmt.character.name, snap);
          const through = resolveDialogueThrough(checked, stmt, snap);
          if (through) tags.push("MEDIATED_DIALOGUE");
          const cSnap = getOwn(snap.characters, speakerId);
          if (cSnap?.persona) tags.push("MASKED_IDENTITY");
          dialogue = {
            speakerId,
            spokenAs,
            ...(through ? { through } : {}),
            text: stmt.text,
          };
          if (!focus) focus = speakerId;
          break;
        }
        case "TransferStmt":
          actionText = `${stmt.item.name} transferred to ${stmt.to?.name ?? "ground"}.`;
          if (!focus) focus = stmt.item.name;
          break;
        case "DestroyStmt":
          actionText = `${stmt.item.name} destroyed${stmt.actor ? ` by ${getDisplayName(checked, stmt.actor.name, snap)}` : ""}.`;
          if (!focus) focus = stmt.item.name;
          break;
        case "AssumeStmt":
          tags.push("MASKED_IDENTITY");
          actionText = `${getDisplayName(checked, stmt.character.name, snap)} assumes persona ${stmt.persona.name}.`;
          if (!focus) focus = stmt.character.name;
          break;
        case "UnmaskStmt":
          actionText = `${getDisplayName(checked, stmt.character.name, snap)} unmasks.`;
          if (!focus) focus = stmt.character.name;
          break;
        case "ObserveStmt":
          epistemicCue = `${getDisplayName(checked, stmt.observer.name, snap)} observes ${stmt.fact.name}${stmt.target ? ` on ${stmt.target.name}` : ""}${stmt.via ? ` (${stmt.via.value})` : ""}`;
          if (!focus) focus = stmt.target?.name ?? stmt.observer.name;
          break;
        case "DeceiveStmt":
          epistemicCue = `${getDisplayName(checked, stmt.deceiver.name, snap)} deceives ${getDisplayName(checked, stmt.target.name, snap)} about ${stmt.fact.name} as ${stmt.state.name}`;
          if (!focus) focus = stmt.target.name;
          break;
        case "BroadcastStmt":
          epistemicCue = `Broadcast ${stmt.fact.name}${stmt.actor ? ` by ${getDisplayName(checked, stmt.actor.name, snap)}` : ""}`;
          break;
        case "CheckpointStmt":
          epistemicCue = `Checkpoint ${stmt.label.name}`;
          break;
        case "RewindStmt":
          tags.push("REWIND");
          epistemicCue = `Rewind to ${stmt.label.name}`;
          break;
        case "SetupStmt":
          tags.push("SETUP");
          epistemicCue = `Setup ${stmt.id.name}: ${stmt.description.value}`;
          break;
        case "PayoffStmt":
          tags.push("PAYOFF");
          epistemicCue = `Payoff ${stmt.id.name}`;
          break;
        default:
          epistemicCue = stmt.kind.replace(/Stmt$/, "");
          break;
      }

      if (present.some((c) => c.persona !== null) && !tags.includes("MASKED_IDENTITY")) {
        tags.push("MASKED_IDENTITY");
      }

      addPanel({
        sceneName: scene.name,
        stmtIndex: sIdx,
        stmtKind: stmt.kind,
        line: stmt.span.start.line,
        shotType: inferShotType(stmt, present.length),
        ...(stmt.shot?.angle !== undefined ? { angle: stmt.shot.angle } : {}),
        ...(stmt.shot?.mood !== undefined ? { mood: stmt.shot.mood } : {}),
        ...(stmt.shot?.note !== undefined ? { directorNote: stmt.shot.note } : {}),
        focus,
        location: panelLoc,
        adjacentLocations: panelLoc ? [...(getOwn(checked.locationAdjacency, panelLoc) ?? [])] : [],
        monitoredLocations: panelLoc ? [...(getOwn(checked.locationMonitors, panelLoc) ?? [])] : [],
        ...partitioned,
        propsInScene: props,
        worldFlags: { ...snap.world },
        ...(actionText !== undefined ? { actionText } : {}),
        ...(dialogue !== undefined ? { dialogue } : {}),
        ...(epistemicCue !== undefined ? { epistemicCue } : {}),
        continuityTags: [...new Set(tags)],
      });
    }

    const interval = getOwn(compileResult.sceneIntervals ?? {}, scene.name);
    const timeLabel = interval
      ? `${formatMinutesAsClock(interval.startMin)}–${formatMinutesAsClock(interval.endMin)}`
      : scene.atTime?.raw;
    const divergences = recountByScene.get(scene.name);

    outScenes.push({
      sceneIndex: globalSceneIdx,
      name: scene.name,
      timeline: scene.timeline,
      ...(scene.recountBy ? { recountBy: scene.recountBy.name } : {}),
      location: baseLocation,
      ...(timeLabel ? { timeLabel } : {}),
      ...(scene.duration ? { durationMinutes: scene.duration.minutes } : {}),
      ...(scene.concurrentWith ? { concurrentWith: scene.concurrentWith.sceneName } : {}),
      ...(divergences && divergences.length > 0 ? { recountDivergences: divergences } : {}),
      panels,
    });
  }

  return {
    schemaVersion: STORYBOARD_SCHEMA_VERSION,
    version: KANON_VERSION,
    title,
    file: compileResult.file,
    totalScenes: outScenes.length,
    totalPanels,
    scenes: outScenes,
  };
}

export function formatStoryboardJson(board: KanonStoryboard): string {
  return `${canonicalStringify(board, 2)}\n`;
}

function escapeMd(s: string): string {
  return s.replace(/\r?\n/g, " ").replace(/\|/g, "\\|").trim();
}

export function formatStoryboardMarkdown(board: KanonStoryboard): string {
  const lines: string[] = [
    `# Storyboard — ${board.title}`,
    "",
    `- **Source:** \`${board.file}\``,
    `- **Scenes:** ${board.totalScenes} | **Panels:** ${board.totalPanels}`,
    `- **Schema:** \`${board.schemaVersion}\` (Kanon v${board.version})`,
    "",
  ];

  for (const scene of board.scenes) {
    const metaParts: string[] = [];
    if (scene.timeline !== "main") metaParts.push(scene.timeline.toUpperCase());
    if (scene.recountBy) metaParts.push(`by ${scene.recountBy}`);
    if (scene.location) metaParts.push(`@ ${scene.location}`);
    if (scene.timeLabel) metaParts.push(`time ${scene.timeLabel}`);
    if (scene.concurrentWith) metaParts.push(`concurrent with ${scene.concurrentWith}`);
    const metaSuffix = metaParts.length > 0 ? ` _(${metaParts.join(" · ")})_` : "";
    lines.push(`## ${scene.name}${metaSuffix}`);
    if (scene.recountDivergences && scene.recountDivergences.length > 0) {
      lines.push(`> **Recount divergences:** ${scene.recountDivergences.length} contradiction(s) vs main canon`);
    }
    lines.push("");
    lines.push(`| Panel | Shot | Location | Cast | Beat | Tags |`);
    lines.push(`| :--- | :--- | :--- | :--- | :--- | :--- |`);
    for (const p of scene.panels) {
      const cast = p.presentCharacters.map((c) => c.persona ? `${c.displayName}*` : c.displayName).join(", ") || "—";
      const beat = p.dialogue
        ? `**${escapeMd(p.dialogue.spokenAs)}:** "${escapeMd(p.dialogue.text)}"`
        : escapeMd(p.actionText ?? p.epistemicCue ?? p.stmtKind);
      const tags = p.continuityTags.join(", ") || "—";
      lines.push(`| \`${p.panelId}\` | ${p.shotType} | ${p.location ?? "—"} | ${escapeMd(cast)} | ${beat} | ${escapeMd(tags)} |`);
    }
    lines.push("");
  }

  return `${lines.join("\n").trimEnd()}\n`;
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function renderPanelSvg(panel: StoryboardPanel): string {
  const w = 280;
  const h = 150;
  const roomX = 24;
  const roomY = 26;
  const roomW = 232;
  const roomH = 104;

  const borderCls = panel.continuityTags.includes("RECOUNT")
    ? "sb-room sb-recount"
    : panel.continuityTags.includes("FLASHBACK")
      ? "sb-room sb-fb"
      : panel.continuityTags.includes("FLASHFORWARD")
        ? "sb-room sb-ff"
        : "sb-room";

  const svgParts: string[] = [
    `<svg viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="Blocking ${escapeHtml(panel.panelId)}">`,
    `<rect class="sb-bg" width="${w}" height="${h}" rx="8"/>`,
    `<rect class="${borderCls}" x="${roomX}" y="${roomY}" width="${roomW}" height="${roomH}" rx="6"/>`,
    `<text class="sb-loc" x="${roomX + 8}" y="18">${escapeHtml(panel.location ?? "OFFSCREEN")}</text>`,
    `<text class="sb-shot" x="${w - 10}" y="18" text-anchor="end">${escapeHtml(panel.shotType)}</text>`,
  ];

  // Adjacency indicators at bottom
  if (panel.adjacentLocations.length > 0) {
    const adjLabel = `-> ${panel.adjacentLocations.slice(0, 3).join(", ")}`;
    svgParts.push(
      `<text class="sb-adj" x="${roomX + 8}" y="${h - 8}">${escapeHtml(adjLabel)}</text>`,
    );
  }

  // Highlight active scene cast in SVG; collapse parked/background characters into a compact badge
  const bgList = panel.backgroundCharacters ?? [];
  const bgIds = new Set(bgList.map((b) => b.id));
  const activeToDraw = panel.presentCharacters.filter((c) => !bgIds.has(c.id));
  const charsToDraw = activeToDraw.length > 0 ? activeToDraw : panel.presentCharacters.slice(0, 6);
  const parkedCount =
    activeToDraw.length > 0
      ? bgList.length
      : Math.max(0, panel.presentCharacters.length - charsToDraw.length);

  for (let idx = 0; idx < charsToDraw.length; idx++) {
    const c = charsToDraw[idx]!;
    const cx = roomX + Math.round(((idx + 1) / (charsToDraw.length + 1)) * roomW);
    const cy = roomY + (idx % 2 === 0 ? 44 : 66);
    const isFocus = panel.focus === c.id;
    const fill = !c.alive ? "#475569" : c.persona ? "#a855f7" : isFocus ? "#38bdf8" : "#22c55e";
    svgParts.push(
      `<circle cx="${cx}" cy="${cy}" r="11" fill="${fill}" class="${isFocus ? "sb-focus" : "sb-node"}"/>`,
    );
    const initials = c.displayName.slice(0, 2).toUpperCase();
    svgParts.push(
      `<text class="sb-init" x="${cx}" y="${cy + 3}">${escapeHtml(initials)}</text>`,
    );
    svgParts.push(
      `<text class="sb-lbl" x="${cx}" y="${cy + 23}">${escapeHtml(c.displayName.slice(0, 12))}${c.persona ? "*" : ""}</text>`,
    );
  }

  if (parkedCount > 0) {
    svgParts.push(
      `<text class="sb-adj" x="${w - 10}" y="${h - 8}" text-anchor="end">+${parkedCount} parked</text>`,
    );
  }

  // Loose or held props strip along bottom inside room
  const props = panel.propsInScene.slice(0, 4);
  for (let pIdx = 0; pIdx < props.length; pIdx++) {
    const pr = props[pIdx]!;
    const px = roomX + 10 + pIdx * 55;
    const py = roomY + roomH - 18;
    svgParts.push(
      `<rect class="sb-prop" x="${px}" y="${py}" width="48" height="13" rx="3"/>`,
    );
    svgParts.push(
      `<text class="sb-prop-lbl" x="${px + 24}" y="${py + 9}">${escapeHtml(pr.id.slice(0, 8))}</text>`,
    );
  }

  svgParts.push(`</svg>`);
  return svgParts.join("");
}

export function formatStoryboardHtml(board: KanonStoryboard): string {
  const sceneSections = board.scenes
    .map((scene) => {
      const cards = scene.panels
        .map((p) => {
          const tagsHtml = p.continuityTags
            .map((t) => `<span class="tag">${escapeHtml(t)}</span>`)
            .join("");
          const bodyHtml = p.dialogue
            ? `<p class="dialogue"><strong>${escapeHtml(p.dialogue.spokenAs)}${p.dialogue.through ? ` (${escapeHtml(p.dialogue.through)})` : ""}:</strong> &ldquo;${escapeHtml(p.dialogue.text)}&rdquo;</p>`
            : p.actionText
              ? `<p class="action">${escapeHtml(p.actionText)}</p>`
              : p.epistemicCue
                ? `<p class="cue">${escapeHtml(p.epistemicCue)}</p>`
                : "";
          return `
        <article class="panel-card" data-panel-id="${escapeHtml(p.panelId)}">
          <div class="panel-head">
            <span class="panel-id">${escapeHtml(p.panelId)}</span>
            <span class="shot-badge">${escapeHtml(p.shotType)}</span>
            <span class="line-ref">L${p.line}</span>
          </div>
          ${renderPanelSvg(p)}
          <div class="panel-body">
            ${bodyHtml}
            ${tagsHtml ? `<div class="tags">${tagsHtml}</div>` : ""}
            <details class="prompt-box">
              <summary>Continuity-locked prompt brief</summary>
              <pre>${escapeHtml(p.promptBrief)}</pre>
            </details>
          </div>
        </article>`;
        })
        .join("\n");

      const meta = [
        scene.timeline !== "main" ? scene.timeline.toUpperCase() : null,
        scene.recountBy ? `by ${scene.recountBy}` : null,
        scene.location ? `@ ${scene.location}` : null,
        scene.timeLabel ? scene.timeLabel : null,
        scene.concurrentWith ? `concurrent: ${scene.concurrentWith}` : null,
      ]
        .filter((x): x is string => Boolean(x))
        .join(" · ");

      return `
      <section class="scene-section">
        <h2>${escapeHtml(scene.name)} ${meta ? `<span class="scene-meta">${escapeHtml(meta)}</span>` : ""}</h2>
        <div class="grid">${cards}</div>
      </section>`;
    })
    .join("\n");

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8"/>
  <meta name="viewport" content="width=device-width, initial-scale=1"/>
  <title>Storyboard — ${escapeHtml(board.title)}</title>
  <style>
    :root { color-scheme: dark; }
    body { margin: 0; font-family: system-ui, -apple-system, sans-serif; background: #020617; color: #e2e8f0; }
    header { padding: 1.5rem 2rem; border-bottom: 1px solid #1e293b; background: #0f172a; }
    header h1 { margin: 0 0 0.25rem; font-size: 1.4rem; }
    header p { margin: 0; color: #94a3b8; font-size: 0.9rem; }
    main { padding: 1.5rem 2rem; max-width: 1400px; margin: 0 auto; }
    .scene-section { margin-bottom: 2rem; }
    .scene-section h2 { font-size: 1.1rem; border-bottom: 1px solid #1e293b; padding-bottom: 0.4rem; }
    .scene-meta { font-size: 0.85rem; color: #38bdf8; font-weight: normal; margin-left: 0.5rem; }
    .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(300px, 1fr)); gap: 1rem; margin-top: 1rem; }
    .panel-card { background: #0f172a; border: 1px solid #1e293b; border-radius: 10px; padding: 0.75rem; display: flex; flex-direction: column; gap: 0.5rem; }
    .panel-head { display: flex; justify-content: space-between; align-items: center; font-size: 0.8rem; font-family: monospace; }
    .panel-id { color: #f8fafc; font-weight: 700; }
    .shot-badge { background: #0c4a6e; color: #7dd3fc; padding: 0.1rem 0.45rem; border-radius: 999px; font-size: 0.72rem; }
    .line-ref { color: #64748b; }
    .panel-card svg { width: 100%; height: auto; display: block; }
    .panel-body p { margin: 0.25rem 0; font-size: 0.88rem; line-height: 1.4; }
    .dialogue { color: #f1f5f9; }
    .action { color: #cbd5e1; }
    .cue { color: #fde68a; font-style: italic; }
    .tags { display: flex; flex-wrap: wrap; gap: 0.3rem; margin-top: 0.35rem; }
    .tag { font-size: 0.68rem; font-family: monospace; background: #1e293b; color: #cbd5e1; padding: 0.1rem 0.4rem; border-radius: 4px; }
    .prompt-box { margin-top: 0.4rem; font-size: 0.75rem; color: #94a3b8; }
    .prompt-box pre { white-space: pre-wrap; word-break: break-word; background: #020617; padding: 0.5rem; border-radius: 6px; border: 1px solid #1e293b; margin: 0.35rem 0 0; }
    .sb-bg { fill: #0f172a; }
    .sb-room { fill: #1e293b; stroke: #334155; stroke-width: 2; }
    .sb-recount { stroke: #dc2626; }
    .sb-fb { stroke: #7c3aed; }
    .sb-ff { stroke: #0284c7; }
    .sb-loc { fill: #94a3b8; font-size: 10px; font-family: monospace; }
    .sb-shot { fill: #38bdf8; font-size: 9px; font-family: monospace; }
    .sb-adj { fill: #64748b; font-size: 9px; font-family: monospace; }
    .sb-focus { stroke: #f8fafc; stroke-width: 2; }
    .sb-node { stroke: #0f172a; stroke-width: 1; }
    .sb-init { text-anchor: middle; fill: #0f172a; font-size: 8px; font-weight: bold; font-family: sans-serif; }
    .sb-lbl { text-anchor: middle; fill: #e2e8f0; font-size: 8px; font-family: sans-serif; }
    .sb-prop { fill: #f59e0b; fill-opacity: 0.2; stroke: #f59e0b; stroke-width: 0.8; }
    .sb-prop-lbl { text-anchor: middle; fill: #fde68a; font-size: 7px; font-family: monospace; }
  </style>
</head>
<body>
  <header>
    <h1>${escapeHtml(board.title)}</h1>
    <p>${escapeHtml(board.file)} &middot; ${board.totalScenes} scene(s) &middot; ${board.totalPanels} panel(s) &middot; ${escapeHtml(board.schemaVersion)} (Kanon v${escapeHtml(board.version)})</p>
  </header>
  <main>${sceneSections}</main>
</body>
</html>
`;
}
