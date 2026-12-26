import type { CheckedProgram, ItemSnapshot, Snapshot } from "../checker.js";
import { cloneRecord, getOwn, setOwn } from "../safeRecord.js";
import type { Span } from "../span.js";
import type { EpistemicState } from "../types.js";

export function cloneSnapshot(snap: Snapshot, nextSceneName: string): Snapshot {
  const characters: Snapshot["characters"] = {};
  for (const [id, ch] of Object.entries(snap.characters)) {
    let beliefs: Record<string, Record<string, EpistemicState>> | undefined;
    if (ch.beliefs) {
      beliefs = {};
      for (const [tId, fMap] of Object.entries(ch.beliefs)) {
        setOwn(beliefs, tId, cloneRecord(fMap));
      }
    }
    setOwn(characters, id, {
      alive: ch.alive,
      location: ch.location,
      persona: ch.persona,
      ...(ch.attached_to ? { attached_to: ch.attached_to } : {}),
      goal: ch.goal,
      ...(ch.arc !== undefined && ch.arc.length > 0 ? { arc: ch.arc } : {}),
      knowledge: cloneRecord(ch.knowledge),
      ...(beliefs ? { beliefs } : {}),
      custom: cloneRecord(ch.custom),
    });
  }
  const items: Snapshot["items"] = {};
  for (const [id, it] of Object.entries(snap.items)) {
    setOwn(items, id, {
      owner: it.owner,
      container: it.container,
      location: it.location,
      ...(it.destroyed ? { destroyed: true } : {}),
      custom: cloneRecord(it.custom),
    });
  }
  let relations: Snapshot["relations"];
  if (snap.relations) {
    relations = {};
    for (const [relId, map] of Object.entries(snap.relations)) {
      setOwn(relations, relId, cloneRecord(map));
    }
  }
  let factions: Snapshot["factions"];
  if (snap.factions) {
    factions = {};
    for (const [facId, members] of Object.entries(snap.factions)) {
      setOwn(factions, facId, [...members]);
    }
  }
  let resources: Snapshot["resources"];
  if (snap.resources) {
    resources = {};
    for (const [resId, map] of Object.entries(snap.resources)) {
      setOwn(resources, resId, cloneRecord(map));
    }
  }
  return {
    sceneName: nextSceneName,
    ...(snap.clockMinutes !== undefined ? { clockMinutes: snap.clockMinutes } : {}),
    world: cloneRecord(snap.world),
    characters,
    items,
    factTruths: cloneRecord(snap.factTruths),
    publicFacts: cloneRecord(snap.publicFacts),
    ...(relations ? { relations } : {}),
    ...(factions ? { factions } : {}),
    ...(resources ? { resources } : {}),
  };
}

export function resolveEffectiveItemLocation(itemId: string, snap: Snapshot): string | null {
  const visited = new Set<string>();
  let cur: string | null = itemId;
  while (cur !== null && !visited.has(cur)) {
    visited.add(cur);
    const it: ItemSnapshot | undefined = getOwn(snap.items, cur);
    if (!it) return null;
    if (it.owner !== null) {
      return getOwn(snap.characters, it.owner)?.location ?? null;
    }
    if (it.container === null) {
      return it.location;
    }
    cur = it.container;
  }
  return null;
}

export function resolveItemRootOwner(itemId: string, snap: Snapshot): string | null {
  const visited = new Set<string>();
  let cur: string | null = itemId;
  while (cur !== null && !visited.has(cur)) {
    visited.add(cur);
    const it: ItemSnapshot | undefined = getOwn(snap.items, cur);
    if (!it) return null;
    if (it.owner !== null) return it.owner;
    cur = it.container;
  }
  return null;
}

export function isItemAncestorOf(
  possibleAncestorId: string,
  itemId: string,
  snap: Snapshot,
): boolean {
  const visited = new Set<string>();
  let cur: string | null = itemId;
  while (cur !== null && !visited.has(cur)) {
    visited.add(cur);
    const it: ItemSnapshot | undefined = getOwn(snap.items, cur);
    if (!it || it.container === null) return false;
    if (it.container === possibleAncestorId) return true;
    cur = it.container;
  }
  return false;
}

export function isItemHiddenFromObserver(
  itemId: string,
  observerId: string,
  observerKnowledge: Record<string, EpistemicState>,
  snap: Snapshot,
  program: CheckedProgram,
): boolean {
  const rootOwner = resolveItemRootOwner(itemId, snap);
  if (rootOwner === observerId) return false;

  const visited = new Set<string>();
  let cur: string | null = itemId;
  while (cur !== null && !visited.has(cur)) {
    visited.add(cur);
    const meta = getOwn(program.itemMeta, cur);
    if (meta) {
      if (meta.secret === true) return true;
      if (typeof meta.secret === "string") {
        if ((getOwn(observerKnowledge, meta.secret) ?? "Unaware") !== "Knows") {
          return true;
        }
      }
    }
    cur = getOwn(snap.items, cur)?.container ?? null;
  }
  return false;
}

export function isSameOrAdjacentLocation(
  locA: string | null,
  locB: string | null,
  program: CheckedProgram,
): boolean {
  if (locA === null || locB === null) return false;
  if (locA === locB) return true;
  const adj = getOwn(program.locationAdjacency, locA);
  return adj ? adj.includes(locB) : false;
}

/**
 * Strictly unidirectional observation check:
 * true iff same location, symmetric adjacency, OR observerLoc explicitly monitors targetLoc.
 */
export function canObserveLocation(
  observerLoc: string | null,
  targetLoc: string | null,
  program: CheckedProgram,
): boolean {
  if (isSameOrAdjacentLocation(observerLoc, targetLoc, program)) return true;
  if (observerLoc === null || targetLoc === null) return false;
  const monitored = getOwn(program.locationMonitors, observerLoc);
  return monitored ? monitored.includes(targetLoc) : false;
}

export function syncContainedItemLocations(
  rootItemId: string,
  newLoc: string | null,
  snap: Snapshot,
  span: Span,
  sceneIdx: number,
  recordBlame: (path: string, span: Span, sceneIndex: number) => void,
): void {
  const queue: string[] = [rootItemId];
  const visited = new Set<string>([rootItemId]);
  while (queue.length > 0) {
    const parentId = queue.shift()!;
    for (const [childId, child] of Object.entries(snap.items)) {
      if (child.container !== parentId || visited.has(childId)) continue;
      visited.add(childId);
      child.location = newLoc;
      recordBlame(`items.${childId}.location`, span, sceneIdx);
      queue.push(childId);
    }
  }
}


export function formatCharacterForObserver(
  targetId: string,
  targetPersonaId: string | null,
  observerId: string,
  observerKnowledge: Record<string, EpistemicState>,
  program: CheckedProgram,
): string {
  if (targetPersonaId === null) return targetId;
  if (targetId === observerId) return targetPersonaId;
  const personaMeta = getOwn(program.personas, targetPersonaId);
  if (!personaMeta) return targetId;
  const knowsSecret = (getOwn(observerKnowledge, personaMeta.secret) ?? "Unaware") === "Knows";
  return knowsSecret
    ? `${personaMeta.id} (known to speaker as ${targetId})`
    : personaMeta.id;
}

