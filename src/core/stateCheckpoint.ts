import type { RecentOverrideSummary } from "./auditPayload.js";
import { canonicalStringify } from "./canonicalJson.js";
import type { CheckedProgram, Snapshot } from "./checker.js";
import { cloneRecord, getOwn, hasOwn, setOwn } from "./safeRecord.js";
import { type EpistemicState, isEpistemicState, type RuntimeValue } from "./types.js";

export const STATE_CHECKPOINT_SCHEMA_VERSION = "kanon.state.v1" as const;

export interface SerializedPermanentOverride {
  lawId: string;
  sceneName: string;
  reason: string;
  file: string;
}

export interface SerializedCheckpointMark {
  label: string;
  snapshot: Snapshot;
  eventFactLatches: Record<string, boolean>;
  onceLatches: Record<string, boolean>;
  permanentlyOverridden: Record<string, SerializedPermanentOverride>;
  recentOverridesCount?: number;
}

export interface SerializedSeriesObligation {
  lawId: string;
  originScene: string;
  remainingSteps?: number;
  bindings?: Record<string, RuntimeValue>;
}

export interface SerializedOpenSetup {
  id: string;
  description: string;
  originScene: string;
  involving: string[];
  scenesOpen: number;
}

export interface RelationHistoryEntry {
  scene: string;
  before: RuntimeValue;
  after: RuntimeValue;
}

export interface KanonStateCheckpoint {
  schemaVersion: typeof STATE_CHECKPOINT_SCHEMA_VERSION;
  sourceFile: string;
  sourceHash: string;
  scenesExecuted: number;
  snapshot: Snapshot;
  eventFactLatches: Record<string, boolean>;
  onceLatches: Record<string, boolean>;
  permanentlyOverridden: Record<string, SerializedPermanentOverride>;
  recentOverrides: RecentOverrideSummary[];
  vacuityFired: string[];
  openSeriesObligations: SerializedSeriesObligation[];
  openSetups?: SerializedOpenSetup[];
  relationHistory?: Record<string, RelationHistoryEntry[]>;
  activeCheckpoints: Record<string, SerializedCheckpointMark>;
  ephemeralLocations?: string[];
}

export class StateCheckpointError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StateCheckpointError";
  }
}

export function serializeStateCheckpoint(cp: KanonStateCheckpoint): string {
  return `${canonicalStringify(cp, 2)}\n`;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isRuntimeValue(value: unknown): value is RuntimeValue {
  return (
    value === null ||
    typeof value === "boolean" ||
    typeof value === "number" ||
    typeof value === "string"
  );
}

function parseBoolRecord(raw: unknown, fieldName: string): Record<string, boolean> {
  if (!isPlainObject(raw)) {
    throw new StateCheckpointError(`Invalid checkpoint '${fieldName}': expected object.`);
  }
  const out: Record<string, boolean> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v !== "boolean") {
      throw new StateCheckpointError(
        `Invalid checkpoint '${fieldName}.${k}': expected boolean.`,
      );
    }
    setOwn(out, k, v);
  }
  return out;
}

function parseRuntimeRecord(raw: unknown, fieldName: string): Record<string, RuntimeValue> {
  if (!isPlainObject(raw)) {
    throw new StateCheckpointError(`Invalid checkpoint '${fieldName}': expected object.`);
  }
  const out: Record<string, RuntimeValue> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (!isRuntimeValue(v)) {
      throw new StateCheckpointError(
        `Invalid checkpoint '${fieldName}.${k}': expected primitive or null.`,
      );
    }
    setOwn(out, k, v);
  }
  return out;
}

function parseSnapshot(raw: unknown, label: string): Snapshot {
  if (!isPlainObject(raw)) {
    throw new StateCheckpointError(`Invalid checkpoint '${label}': expected snapshot object.`);
  }
  const sceneName = getOwn(raw, "sceneName");
  if (typeof sceneName !== "string") {
    throw new StateCheckpointError(`Invalid checkpoint '${label}.sceneName': expected string.`);
  }

  const world = parseRuntimeRecord(getOwn(raw, "world"), `${label}.world`);
  const factTruths = parseBoolRecord(getOwn(raw, "factTruths"), `${label}.factTruths`);
  const publicFacts = parseBoolRecord(getOwn(raw, "publicFacts"), `${label}.publicFacts`);

  const rawChars = getOwn(raw, "characters");
  if (!isPlainObject(rawChars)) {
    throw new StateCheckpointError(`Invalid checkpoint '${label}.characters': expected object.`);
  }
  const characters: Snapshot["characters"] = {};
  for (const [id, cRaw] of Object.entries(rawChars)) {
    if (!isPlainObject(cRaw)) {
      throw new StateCheckpointError(
        `Invalid checkpoint '${label}.characters.${id}': expected object.`,
      );
    }
    const alive = getOwn(cRaw, "alive");
    const location = getOwn(cRaw, "location");
    const persona = getOwn(cRaw, "persona");
    const attachedTo = getOwn(cRaw, "attached_to");
    const goal = getOwn(cRaw, "goal");
    const arc = getOwn(cRaw, "arc");
    const knowledgeRaw = getOwn(cRaw, "knowledge");
    const customRaw = getOwn(cRaw, "custom");

    if (typeof alive !== "boolean") {
      throw new StateCheckpointError(
        `Invalid checkpoint '${label}.characters.${id}.alive': expected boolean.`,
      );
    }
    if (location !== null && typeof location !== "string") {
      throw new StateCheckpointError(
        `Invalid checkpoint '${label}.characters.${id}.location': expected string or null.`,
      );
    }
    if (persona !== null && typeof persona !== "string") {
      throw new StateCheckpointError(
        `Invalid checkpoint '${label}.characters.${id}.persona': expected string or null.`,
      );
    }
    if (attachedTo !== undefined && attachedTo !== null && typeof attachedTo !== "string") {
      throw new StateCheckpointError(
        `Invalid checkpoint '${label}.characters.${id}.attached_to': expected string or null.`,
      );
    }
    if (!isPlainObject(knowledgeRaw)) {
      throw new StateCheckpointError(
        `Invalid checkpoint '${label}.characters.${id}.knowledge': expected object.`,
      );
    }
    const knowledge: Record<string, EpistemicState> = {};
    for (const [fId, fState] of Object.entries(knowledgeRaw)) {
      if (typeof fState !== "string" || !isEpistemicState(fState)) {
        throw new StateCheckpointError(
          `Invalid checkpoint '${label}.characters.${id}.knowledge.${fId}': expected valid EpistemicState, got '${String(fState)}'.`,
        );
      }
      setOwn(knowledge, fId, fState);
    }
    let beliefs: Record<string, Record<string, EpistemicState>> | undefined;
    const rawBeliefs = getOwn(cRaw, "beliefs");
    if (rawBeliefs !== undefined) {
      if (!isPlainObject(rawBeliefs)) {
        throw new StateCheckpointError(
          `Invalid checkpoint '${label}.characters.${id}.beliefs': expected object.`,
        );
      }
      beliefs = {};
      for (const [tId, fMapRaw] of Object.entries(rawBeliefs)) {
        if (!isPlainObject(fMapRaw)) {
          throw new StateCheckpointError(
            `Invalid checkpoint '${label}.characters.${id}.beliefs.${tId}': expected object.`,
          );
        }
        const fMap: Record<string, EpistemicState> = {};
        for (const [fId, fState] of Object.entries(fMapRaw)) {
          if (typeof fState !== "string" || !isEpistemicState(fState)) {
            throw new StateCheckpointError(
              `Invalid checkpoint '${label}.characters.${id}.beliefs.${tId}.${fId}': expected valid EpistemicState.`,
            );
          }
          setOwn(fMap, fId, fState);
        }
        setOwn(beliefs, tId, fMap);
      }
    }
    if (goal !== undefined && typeof goal !== "string") {
      throw new StateCheckpointError(
        `Invalid checkpoint '${label}.characters.${id}.goal': expected string.`,
      );
    }
    if (arc !== undefined && typeof arc !== "string") {
      throw new StateCheckpointError(
        `Invalid checkpoint '${label}.characters.${id}.arc': expected string.`,
      );
    }
    const custom = parseRuntimeRecord(customRaw, `${label}.characters.${id}.custom`);
    setOwn(characters, id, {
      alive,
      location,
      persona,
      ...(typeof attachedTo === "string" ? { attached_to: attachedTo } : {}),
      goal: goal ?? "",
      ...(typeof arc === "string" && arc.length > 0 ? { arc } : {}),
      knowledge,
      ...(beliefs && Object.keys(beliefs).length > 0 ? { beliefs } : {}),
      custom,
    });
  }

  const rawItems = getOwn(raw, "items");
  if (!isPlainObject(rawItems)) {
    throw new StateCheckpointError(`Invalid checkpoint '${label}.items': expected object.`);
  }
  const items: Snapshot["items"] = {};
  for (const [id, iRaw] of Object.entries(rawItems)) {
    if (!isPlainObject(iRaw)) {
      throw new StateCheckpointError(
        `Invalid checkpoint '${label}.items.${id}': expected object.`,
      );
    }
    const owner = getOwn(iRaw, "owner");
    const container = getOwn(iRaw, "container");
    const location = getOwn(iRaw, "location");
    const destroyed = getOwn(iRaw, "destroyed");
    if (owner !== null && typeof owner !== "string") {
      throw new StateCheckpointError(
        `Invalid checkpoint '${label}.items.${id}.owner': expected string or null.`,
      );
    }
    if (container !== null && typeof container !== "string") {
      throw new StateCheckpointError(
        `Invalid checkpoint '${label}.items.${id}.container': expected string or null.`,
      );
    }
    if (location !== null && typeof location !== "string") {
      throw new StateCheckpointError(
        `Invalid checkpoint '${label}.items.${id}.location': expected string or null.`,
      );
    }
    if (destroyed !== undefined && typeof destroyed !== "boolean") {
      throw new StateCheckpointError(
        `Invalid checkpoint '${label}.items.${id}.destroyed': expected boolean.`,
      );
    }
    const custom = parseRuntimeRecord(getOwn(iRaw, "custom"), `${label}.items.${id}.custom`);
    setOwn(items, id, {
      owner,
      container,
      location,
      ...(destroyed === true ? { destroyed: true } : {}),
      custom,
    });
  }

  const rawClock = getOwn(raw, "clockMinutes");
  let clockMinutes: number | undefined;
  if (rawClock !== undefined) {
    if (typeof rawClock !== "number" || !Number.isFinite(rawClock)) {
      throw new StateCheckpointError(
        `Invalid checkpoint '${label}.clockMinutes': expected finite number.`,
      );
    }
    clockMinutes = rawClock;
  }

  let relations: Snapshot["relations"];
  const rawRelations = getOwn(raw, "relations");
  if (rawRelations !== undefined) {
    if (!isPlainObject(rawRelations)) {
      throw new StateCheckpointError(`Invalid checkpoint '${label}.relations': expected object.`);
    }
    relations = {};
    for (const [relId, mapRaw] of Object.entries(rawRelations)) {
      setOwn(relations, relId, parseRuntimeRecord(mapRaw, `${label}.relations.${relId}`));
    }
  }

  let factions: Snapshot["factions"];
  const rawFactions = getOwn(raw, "factions");
  if (rawFactions !== undefined) {
    if (!isPlainObject(rawFactions)) {
      throw new StateCheckpointError(`Invalid checkpoint '${label}.factions': expected object.`);
    }
    factions = {};
    for (const [facId, arrRaw] of Object.entries(rawFactions)) {
      if (!Array.isArray(arrRaw) || arrRaw.some((v) => typeof v !== "string")) {
        throw new StateCheckpointError(
          `Invalid checkpoint '${label}.factions.${facId}': expected string array.`,
        );
      }
      setOwn(factions, facId, [...arrRaw]);
    }
  }

  let resources: Snapshot["resources"];
  const rawResources = getOwn(raw, "resources");
  if (rawResources !== undefined) {
    if (!isPlainObject(rawResources)) {
      throw new StateCheckpointError(`Invalid checkpoint '${label}.resources': expected object.`);
    }
    resources = {};
    for (const [resId, mapRaw] of Object.entries(rawResources)) {
      if (!isPlainObject(mapRaw)) {
        throw new StateCheckpointError(
          `Invalid checkpoint '${label}.resources.${resId}': expected object.`,
        );
      }
      const resOut: Record<string, number> = {};
      for (const [owner, val] of Object.entries(mapRaw)) {
        if (typeof val !== "number" || !Number.isFinite(val)) {
          throw new StateCheckpointError(
            `Invalid checkpoint '${label}.resources.${resId}.${owner}': expected finite number.`,
          );
        }
        setOwn(resOut, owner, val);
      }
      setOwn(resources, resId, resOut);
    }
  }

  return {
    sceneName,
    ...(clockMinutes !== undefined ? { clockMinutes } : {}),
    world,
    characters,
    items,
    factTruths,
    publicFacts,
    ...(relations ? { relations } : {}),
    ...(factions ? { factions } : {}),
    ...(resources ? { resources } : {}),
  };
}

function parsePermanentOverrides(
  raw: unknown,
  fieldName: string,
): Record<string, SerializedPermanentOverride> {
  if (!isPlainObject(raw)) {
    throw new StateCheckpointError(`Invalid checkpoint '${fieldName}': expected object.`);
  }
  const out: Record<string, SerializedPermanentOverride> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (!isPlainObject(v)) {
      throw new StateCheckpointError(`Invalid checkpoint '${fieldName}.${k}': expected object.`);
    }
    const lawId = getOwn(v, "lawId");
    const sceneName = getOwn(v, "sceneName");
    const reason = getOwn(v, "reason");
    const file = getOwn(v, "file");
    if (
      typeof lawId !== "string" ||
      typeof sceneName !== "string" ||
      typeof reason !== "string" ||
      typeof file !== "string"
    ) {
      throw new StateCheckpointError(
        `Invalid checkpoint '${fieldName}.${k}': missing required override fields.`,
      );
    }
    setOwn(out, k, { lawId, sceneName, reason, file });
  }
  return out;
}

export function parseStateCheckpoint(raw: string): KanonStateCheckpoint {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new StateCheckpointError(`Invalid state checkpoint JSON: ${msg}`);
  }

  if (!isPlainObject(parsed)) {
    throw new StateCheckpointError("Invalid state checkpoint: root value must be an object.");
  }

  const schemaVersion = getOwn(parsed, "schemaVersion");
  if (schemaVersion !== STATE_CHECKPOINT_SCHEMA_VERSION) {
    throw new StateCheckpointError(
      `Unsupported state checkpoint schemaVersion '${String(schemaVersion)}'. Expected '${STATE_CHECKPOINT_SCHEMA_VERSION}'.`,
    );
  }

  const sourceFile = getOwn(parsed, "sourceFile");
  const sourceHash = getOwn(parsed, "sourceHash");
  const scenesExecuted = getOwn(parsed, "scenesExecuted");
  if (typeof sourceFile !== "string" || typeof sourceHash !== "string") {
    throw new StateCheckpointError("Invalid state checkpoint: missing 'sourceFile' or 'sourceHash'.");
  }
  if (typeof scenesExecuted !== "number" || !Number.isInteger(scenesExecuted) || scenesExecuted < 0) {
    throw new StateCheckpointError("Invalid state checkpoint: 'scenesExecuted' must be a non-negative integer.");
  }

  const snapshot = parseSnapshot(getOwn(parsed, "snapshot"), "snapshot");
  const eventFactLatches = parseBoolRecord(getOwn(parsed, "eventFactLatches") ?? {}, "eventFactLatches");
  const onceLatches = parseBoolRecord(getOwn(parsed, "onceLatches") ?? {}, "onceLatches");
  const permanentlyOverridden = parsePermanentOverrides(
    getOwn(parsed, "permanentlyOverridden") ?? {},
    "permanentlyOverridden",
  );

  const rawRecent = getOwn(parsed, "recentOverrides") ?? [];
  if (!Array.isArray(rawRecent)) {
    throw new StateCheckpointError("Invalid state checkpoint: 'recentOverrides' must be an array.");
  }
  const recentOverrides: RecentOverrideSummary[] = [];
  for (let i = 0; i < rawRecent.length; i++) {
    const item = rawRecent[i];
    if (!isPlainObject(item)) {
      throw new StateCheckpointError(`Invalid state checkpoint: 'recentOverrides[${i}]' must be an object.`);
    }
    const scene = getOwn(item, "scene");
    const lawId = getOwn(item, "lawId");
    const permanent = getOwn(item, "permanent");
    const reason = getOwn(item, "reason");
    if (
      typeof scene !== "string" ||
      typeof lawId !== "string" ||
      typeof permanent !== "boolean" ||
      typeof reason !== "string"
    ) {
      throw new StateCheckpointError(
        `Invalid state checkpoint: 'recentOverrides[${i}]' has missing or invalid fields.`,
      );
    }
    recentOverrides.push({ scene, lawId, permanent, reason });
  }

  const rawVacuity = getOwn(parsed, "vacuityFired") ?? [];
  if (!Array.isArray(rawVacuity) || !rawVacuity.every((x): x is string => typeof x === "string")) {
    throw new StateCheckpointError("Invalid state checkpoint: 'vacuityFired' must be an array of strings.");
  }
  const vacuityFired = [...rawVacuity];

  const rawObs = getOwn(parsed, "openSeriesObligations") ?? [];
  if (!Array.isArray(rawObs)) {
    throw new StateCheckpointError("Invalid state checkpoint: 'openSeriesObligations' must be an array.");
  }
  const openSeriesObligations: SerializedSeriesObligation[] = [];
  for (let i = 0; i < rawObs.length; i++) {
    const ob = rawObs[i];
    if (!isPlainObject(ob)) {
      throw new StateCheckpointError(
        `Invalid state checkpoint: 'openSeriesObligations[${i}]' must be an object.`,
      );
    }
    const lawId = getOwn(ob, "lawId");
    const originScene = getOwn(ob, "originScene");
    const remainingSteps = getOwn(ob, "remainingSteps");
    const rawBindings = getOwn(ob, "bindings");
    if (typeof lawId !== "string" || typeof originScene !== "string") {
      throw new StateCheckpointError(
        `Invalid state checkpoint: 'openSeriesObligations[${i}]' missing 'lawId' or 'originScene'.`,
      );
    }
    if (
      remainingSteps !== undefined &&
      (typeof remainingSteps !== "number" || !Number.isInteger(remainingSteps) || remainingSteps < 0)
    ) {
      throw new StateCheckpointError(
        `Invalid state checkpoint: 'openSeriesObligations[${i}].remainingSteps' must be a non-negative integer.`,
      );
    }
    const bindings =
      rawBindings !== undefined
        ? parseRuntimeRecord(rawBindings, `openSeriesObligations[${i}].bindings`)
        : undefined;
    openSeriesObligations.push({
      lawId,
      originScene,
      ...(remainingSteps !== undefined ? { remainingSteps } : {}),
      ...(bindings && Object.keys(bindings).length > 0 ? { bindings } : {}),
    });
  }

  const rawCps = getOwn(parsed, "activeCheckpoints") ?? {};
  if (!isPlainObject(rawCps)) {
    throw new StateCheckpointError("Invalid state checkpoint: 'activeCheckpoints' must be an object.");
  }
  const activeCheckpoints: Record<string, SerializedCheckpointMark> = {};
  for (const [label, cpRaw] of Object.entries(rawCps)) {
    if (!isPlainObject(cpRaw)) {
      throw new StateCheckpointError(`Invalid checkpoint mark '${label}': expected object.`);
    }
    const embeddedLabel = getOwn(cpRaw, "label");
    if (embeddedLabel !== undefined && embeddedLabel !== label) {
      throw new StateCheckpointError(
        `Invalid checkpoint mark '${label}': 'label' ('${String(embeddedLabel)}') must match map key.`,
      );
    }
    const recentOverridesCount = getOwn(cpRaw, "recentOverridesCount");
    if (
      recentOverridesCount !== undefined &&
      (typeof recentOverridesCount !== "number" ||
        !Number.isInteger(recentOverridesCount) ||
        recentOverridesCount < 0)
    ) {
      throw new StateCheckpointError(
        `Invalid checkpoint mark '${label}': 'recentOverridesCount' must be a non-negative integer.`,
      );
    }
    setOwn(activeCheckpoints, label, {
      label,
      snapshot: parseSnapshot(getOwn(cpRaw, "snapshot"), `activeCheckpoints.${label}.snapshot`),
      eventFactLatches: parseBoolRecord(
        getOwn(cpRaw, "eventFactLatches") ?? {},
        `activeCheckpoints.${label}.eventFactLatches`,
      ),
      onceLatches: parseBoolRecord(
        getOwn(cpRaw, "onceLatches") ?? {},
        `activeCheckpoints.${label}.onceLatches`,
      ),
      permanentlyOverridden: parsePermanentOverrides(
        getOwn(cpRaw, "permanentlyOverridden") ?? {},
        `activeCheckpoints.${label}.permanentlyOverridden`,
      ),
      ...(recentOverridesCount !== undefined ? { recentOverridesCount } : {}),
    });
  }

  const rawEph = getOwn(parsed, "ephemeralLocations");
  let ephemeralLocations: string[] | undefined;
  if (rawEph !== undefined) {
    if (!Array.isArray(rawEph) || !rawEph.every((x): x is string => typeof x === "string")) {
      throw new StateCheckpointError(
        "Invalid state checkpoint: 'ephemeralLocations' must be an array of strings.",
      );
    }
    ephemeralLocations = [...rawEph];
  }

  const rawSetups = getOwn(parsed, "openSetups");
  let openSetups: SerializedOpenSetup[] | undefined;
  if (rawSetups !== undefined) {
    if (!Array.isArray(rawSetups)) {
      throw new StateCheckpointError(
        "Invalid state checkpoint: 'openSetups' must be an array.",
      );
    }
    openSetups = [];
    for (let i = 0; i < rawSetups.length; i++) {
      const sRaw = rawSetups[i];
      if (!isPlainObject(sRaw)) {
        throw new StateCheckpointError(`Invalid state checkpoint: 'openSetups[${i}]' must be an object.`);
      }
      const id = getOwn(sRaw, "id");
      const description = getOwn(sRaw, "description");
      const originScene = getOwn(sRaw, "originScene");
      const involving = getOwn(sRaw, "involving");
      const scenesOpen = getOwn(sRaw, "scenesOpen");
      if (typeof id !== "string" || typeof description !== "string" || typeof originScene !== "string") {
        throw new StateCheckpointError(
          `Invalid state checkpoint: 'openSetups[${i}]' requires string 'id', 'description', and 'originScene'.`,
        );
      }
      if (!Array.isArray(involving) || !involving.every((x): x is string => typeof x === "string")) {
        throw new StateCheckpointError(
          `Invalid state checkpoint: 'openSetups[${i}].involving' must be an array of strings.`,
        );
      }
      if (typeof scenesOpen !== "number" || !Number.isInteger(scenesOpen) || scenesOpen < 0) {
        throw new StateCheckpointError(
          `Invalid state checkpoint: 'openSetups[${i}].scenesOpen' must be a non-negative integer.`,
        );
      }
      openSetups.push({ id, description, originScene, involving: [...involving], scenesOpen });
    }
  }

  const rawRelHist = getOwn(parsed, "relationHistory");
  let relationHistory: Record<string, RelationHistoryEntry[]> | undefined;
  if (rawRelHist !== undefined) {
    if (!isPlainObject(rawRelHist)) {
      throw new StateCheckpointError(
        "Invalid state checkpoint: 'relationHistory' must be an object.",
      );
    }
    relationHistory = {};
    for (const [key, arrRaw] of Object.entries(rawRelHist)) {
      if (!Array.isArray(arrRaw)) {
        throw new StateCheckpointError(
          `Invalid state checkpoint: 'relationHistory.${key}' must be an array.`,
        );
      }
      const entries: RelationHistoryEntry[] = [];
      for (let i = 0; i < arrRaw.length; i++) {
        const eRaw = arrRaw[i];
        if (!isPlainObject(eRaw)) {
          throw new StateCheckpointError(
            `Invalid state checkpoint: 'relationHistory.${key}[${i}]' must be an object.`,
          );
        }
        const scene = getOwn(eRaw, "scene");
        const before = getOwn(eRaw, "before");
        const after = getOwn(eRaw, "after");
        if (typeof scene !== "string" || !isRuntimeValue(before) || !isRuntimeValue(after)) {
          throw new StateCheckpointError(
            `Invalid state checkpoint: 'relationHistory.${key}[${i}]' has invalid fields.`,
          );
        }
        entries.push({ scene, before, after });
      }
      setOwn(relationHistory, key, entries);
    }
  }

  return {
    schemaVersion: STATE_CHECKPOINT_SCHEMA_VERSION,
    sourceFile,
    sourceHash,
    scenesExecuted,
    snapshot,
    eventFactLatches,
    onceLatches,
    permanentlyOverridden,
    recentOverrides,
    vacuityFired,
    openSeriesObligations,
    ...(openSetups && openSetups.length > 0 ? { openSetups } : {}),
    ...(relationHistory && Object.keys(relationHistory).length > 0 ? { relationHistory } : {}),
    activeCheckpoints,
    ...(ephemeralLocations && ephemeralLocations.length > 0 ? { ephemeralLocations } : {}),
  };
}

export interface FormatStateMarkdownOptions {
  characters?: readonly string[];
  locations?: readonly string[];
  compact?: boolean;
}

export function formatStateMarkdown(
  checked: CheckedProgram,
  cp: KanonStateCheckpoint,
  options?: FormatStateMarkdownOptions,
): string {
  const charFilter =
    options?.characters && options.characters.length > 0 ? new Set(options.characters) : null;
  const locFilter =
    options?.locations && options.locations.length > 0 ? new Set(options.locations) : null;
  const compact = Boolean(options?.compact);

  const sanitizeMd = (s: string): string => s.replace(/\r?\n/g, " ").trim();
  const escapeCode = (s: string): string => sanitizeMd(s).replace(/`/g, "\\`");

  const lines: string[] = [];
  lines.push(`# Kanon Canon State Dossier`);
  lines.push(``);
  lines.push(`- **Source:** \`${escapeCode(cp.sourceFile)}\``);
  lines.push(`- **Scenes executed:** ${cp.scenesExecuted}`);
  lines.push(`- **Last scene:** ${JSON.stringify(cp.snapshot.sceneName)}`);
  lines.push(`- **Schema:** \`${cp.schemaVersion}\` (hash \`${cp.sourceHash.slice(0, 12)}\`)`);
  lines.push(``);

  // World variables
  const worldEntries = Object.entries(cp.snapshot.world).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  if (worldEntries.length > 0) {
    lines.push(`## World State`);
    for (const [k, v] of worldEntries) {
      lines.push(`- \`world.${k}\` = ${JSON.stringify(v)}`);
    }
    lines.push(``);
  }

  // Group owned (including container-nested) items by root owner
  const resolveRootOwner = (itemId: string): string | null => {
    const visited = new Set<string>();
    let cur: string | null = itemId;
    while (cur !== null && !visited.has(cur)) {
      visited.add(cur);
      const it: Snapshot["items"][string] | undefined = getOwn(cp.snapshot.items, cur);
      if (!it) return null;
      if (it.owner !== null) return it.owner;
      cur = it.container;
    }
    return null;
  };
  const itemsByOwner = new Map<string, string[]>();
  const looseItems: string[] = [];
  const destroyedItems: string[] = [];
  for (const [itemId, it] of Object.entries(cp.snapshot.items)) {
    if (it.destroyed) {
      if (!charFilter && !locFilter) destroyedItems.push(itemId);
      continue;
    }
    const rootOwner = resolveRootOwner(itemId);
    if (rootOwner !== null) {
      const list = itemsByOwner.get(rootOwner) ?? [];
      list.push(itemId);
      itemsByOwner.set(rootOwner, list);
    } else if (!charFilter) {
      if (locFilter && (it.location === null || !locFilter.has(it.location))) continue;
      looseItems.push(itemId);
    }
  }

  const allCharEntries = Object.entries(cp.snapshot.characters)
    .filter(([id, ch]) => {
      if (charFilter && !charFilter.has(id)) return false;
      if (locFilter && (ch.location === null || !locFilter.has(ch.location))) return false;
      return true;
    })
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

  const renderChar = (id: string, ch: Snapshot["characters"][string]): void => {
    const meta = getOwn(checked.characterMeta, id);
    const displayName = meta?.name && meta.name !== id ? ` (${sanitizeMd(meta.name)})` : "";
    const maskTag = ch.persona ? ` | persona: \`${ch.persona}\`` : "";
    const attachedTag = ch.attached_to ? ` | attached_to: \`${ch.attached_to}\`` : "";
    const locTag = ch.location ?? "null";
    lines.push(`### ${id}${displayName}`);
    lines.push(`- **Location:** \`${locTag}\`${maskTag}${attachedTag}`);
    if (!compact && meta?.bio) lines.push(`- **Bio:** ${sanitizeMd(meta.bio)}`);
    if (ch.arc && ch.arc.length > 0) lines.push(`- **Arc:** ${sanitizeMd(ch.arc)}`);
    if (ch.goal && ch.goal.length > 0) lines.push(`- **Goal:** ${sanitizeMd(ch.goal)}`);
    const customEntries = Object.entries(ch.custom);
    if (customEntries.length > 0) {
      lines.push(
        `- **State:** ${customEntries.map(([k, v]) => `\`${k}=${JSON.stringify(v)}\``).join(", ")}`,
      );
    }
    const owned = itemsByOwner.get(id) ?? [];
    if (owned.length > 0) {
      lines.push(`- **Items:** ${owned.sort().map((i) => `\`${i}\``).join(", ")}`);
    }
    const knownFacts = Object.entries(ch.knowledge)
      .filter(([, state]) => state !== "Unaware")
      .sort(([a], [b]) => a.localeCompare(b));
    if (knownFacts.length > 0) {
      lines.push(
        `- **Knowledge (non-Unaware):** ${knownFacts.map(([fId, st]) => `\`${fId}:${st}\``).join(", ")}`,
      );
    }
    if (ch.beliefs) {
      const entries: string[] = [];
      for (const [tId, fMap] of Object.entries(ch.beliefs).sort(([a], [b]) => a.localeCompare(b))) {
        for (const [fId, st] of Object.entries(fMap).sort(([a], [b]) => a.localeCompare(b))) {
          if (st !== "Unaware") entries.push(`\`${tId}.${fId}:${st}\``);
        }
      }
      if (entries.length > 0) {
        lines.push(`- **2nd-Order Beliefs:** ${entries.join(", ")}`);
      }
    }
    lines.push(``);
  };

  const aliveChars = allCharEntries.filter(([, ch]) => ch.alive);
  const deadChars = allCharEntries.filter(([, ch]) => !ch.alive);

  lines.push(`## Characters — Alive (${aliveChars.length})`);
  if (aliveChars.length === 0) {
    lines.push(`_None matching filter._`);
    lines.push(``);
  } else {
    for (const [id, ch] of aliveChars) renderChar(id, ch);
  }

  if (deadChars.length > 0) {
    lines.push(`## Characters — Deceased (${deadChars.length})`);
    for (const [id, ch] of deadChars) renderChar(id, ch);
  }

  // Unowned / contained items
  if (looseItems.length > 0) {
    lines.push(`## Items (Unowned / Contained)`);
    for (const itemId of looseItems.sort()) {
      const it = getOwn(cp.snapshot.items, itemId)!;
      const where = it.container ? `in \`${it.container}\`` : `at \`${it.location ?? "null"}\``;
      const customEntries = Object.entries(it.custom);
      const customStr =
        customEntries.length > 0
          ? ` | ${customEntries.map(([k, v]) => `\`${k}=${JSON.stringify(v)}\``).join(", ")}`
          : "";
      lines.push(`- \`${itemId}\` (${where})${customStr}`);
    }
    lines.push(``);
  }

  if (!compact && destroyedItems.length > 0) {
    lines.push(`## Items (Destroyed)`);
    for (const itemId of destroyedItems.sort()) {
      lines.push(`- \`${itemId}\` (destroyed)`);
    }
    lines.push(``);
  }

  // Facts
  const factEntries = Object.values(checked.facts).sort((a, b) => a.id.localeCompare(b.id));
  if (factEntries.length > 0) {
    lines.push(`## Facts (${factEntries.length})`);
    for (const f of factEntries) {
      const truth = getOwn(cp.snapshot.factTruths, f.id) ?? f.staticTruth ?? false;
      const tags: string[] = [`truth=${truth}`];
      if (getOwn(cp.snapshot.publicFacts, f.id)) tags.push("public");
      if (f.isCommon) tags.push("common");
      if (f.isEvent) {
        tags.push(hasOwn(cp.eventFactLatches, f.id) ? "event:latched" : "event:pending");
      }
      const desc = !compact && f.description ? ` — ${sanitizeMd(f.description)}` : "";
      lines.push(`- \`${f.id}\` [${tags.join(", ")}]${desc}`);
    }
    lines.push(``);
  }

  // Relations, factions & resources (v0.8.5+)
  if (cp.snapshot.relations && Object.keys(cp.snapshot.relations).length > 0) {
    lines.push(`## Relations`);
    for (const [relId, pairs] of Object.entries(cp.snapshot.relations).sort(([a], [b]) => a.localeCompare(b))) {
      const entries = Object.entries(pairs).sort(([a], [b]) => a.localeCompare(b));
      if (entries.length > 0) {
        lines.push(`- \`${relId}\`: ${entries.map(([p, v]) => `\`${p}=${JSON.stringify(v)}\``).join(", ")}`);
      }
    }
    lines.push(``);
  }
  if (cp.snapshot.factions && Object.keys(cp.snapshot.factions).length > 0) {
    lines.push(`## Factions`);
    for (const [facId, members] of Object.entries(cp.snapshot.factions).sort(([a], [b]) => a.localeCompare(b))) {
      lines.push(`- \`${facId}\`: ${members.length > 0 ? members.map((m) => `\`${m}\``).join(", ") : "(empty)"}`);
    }
    lines.push(``);
  }
  if (cp.snapshot.resources && Object.keys(cp.snapshot.resources).length > 0) {
    lines.push(`## Resources`);
    for (const [resId, balances] of Object.entries(cp.snapshot.resources).sort(([a], [b]) => a.localeCompare(b))) {
      const entries = Object.entries(balances).sort(([a], [b]) => a.localeCompare(b));
      if (entries.length > 0) {
        lines.push(`- \`${resId}\`: ${entries.map(([o, v]) => `\`${o}=${v}\``).join(", ")}`);
      }
    }
    lines.push(``);
  }

  // Active permanent overrides
  const permEntries = Object.values(cp.permanentlyOverridden).sort((a, b) =>
    a.lawId.localeCompare(b.lawId),
  );
  if (permEntries.length > 0) {
    lines.push(`## Active Permanent Overrides (Retcons)`);
    for (const ov of permEntries) {
      lines.push(`- \`${ov.lawId}\` (scene ${JSON.stringify(ov.sceneName)}): ${sanitizeMd(ov.reason)}`);
    }
    lines.push(``);
  }

  // Open series obligations
  if (cp.openSeriesObligations.length > 0) {
    lines.push(`## Open Series Obligations`);
    for (const ob of cp.openSeriesObligations) {
      const stepNote = ob.remainingSteps !== undefined ? ` (${ob.remainingSteps} scene(s) remaining)` : "";
      lines.push(`- \`${ob.lawId}\` (opened in ${JSON.stringify(ob.originScene)})${stepNote}`);
    }
    lines.push(``);
  }

  // Open narrative setups
  if (cp.openSetups && cp.openSetups.length > 0) {
    lines.push(`## Open Narrative Setups (${cp.openSetups.length})`);
    for (const s of cp.openSetups) {
      const inv = s.involving.length > 0 ? ` [${s.involving.join(", ")}]` : "";
      lines.push(`- \`${s.id}\` (scene ${JSON.stringify(s.originScene)}, open ${s.scenesOpen} scene(s))${inv}: ${sanitizeMd(s.description)}`);
    }
    lines.push(``);
  }

  // Named checkpoints
  const cpMarks = Object.keys(cp.activeCheckpoints).sort();
  if (cpMarks.length > 0) {
    lines.push(`## Active Time-Loop Checkpoints`);
    for (const label of cpMarks) {
      const mark = getOwn(cp.activeCheckpoints, label)!;
      lines.push(`- \`${label}\` (saved at scene ${JSON.stringify(mark.snapshot.sceneName)})`);
    }
    lines.push(``);
  }

  // Active laws / axioms summary
  if (checked.laws.length > 0) {
    lines.push(`## Active Laws & Axioms (${checked.laws.length})`);
    for (const law of checked.laws) {
      const kind = law.isAxiom ? "axiom" : "law";
      const overridden = hasOwn(cp.permanentlyOverridden, law.id) ? " [PERMANENTLY OVERRIDDEN]" : "";
      lines.push(`- **${kind}** \`${law.id}\` (scope=${law.scope})${overridden}: \`${law.ruleSource}\``);
    }
    lines.push(``);
  }

  // Helper to silence unused import lint if cloneRecord isn't called directly
  void cloneRecord;
  return lines.join("\n").trimEnd() + "\n";
}
