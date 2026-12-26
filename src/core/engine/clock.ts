import type { SceneDecl } from "../ast.js";
import type { CheckedProgram, Snapshot } from "../checker.js";
import type { Diagnostic } from "../diagnostics.js";
import { cloneRecord, getOwn, setOwn } from "../safeRecord.js";
import type { Span } from "../span.js";
import type { RuntimeValue } from "../types.js";
import { cloneSnapshot } from "./snapshot.js";

export interface SceneTimeInterval {
  startMin: number;
  endMin: number;
  sourceScene: string;
}

/**
 * Pure Dijkstra shortest-path distance (in minutes) over the weighted location travel graph.
 * Returns 0 if fromLoc === toLoc, shortest minutes if reachable, or null if unreachable.
 */
export function computeShortestTravelMinutes(
  fromLoc: string,
  toLoc: string,
  graph: Record<string, Record<string, number>>,
): number | null {
  if (fromLoc === toLoc) return 0;
  const startEdges = getOwn(graph, fromLoc);
  if (!startEdges || Object.keys(startEdges).length === 0) return null;

  const dist = new Map<string, number>();
  const visited = new Set<string>();
  dist.set(fromLoc, 0);

  while (true) {
    let bestNode: string | null = null;
    let bestDist = Infinity;
    for (const [node, d] of dist.entries()) {
      if (!visited.has(node) && d < bestDist) {
        bestDist = d;
        bestNode = node;
      }
    }
    if (bestNode === null) return null;
    if (bestNode === toLoc) return bestDist;
    visited.add(bestNode);

    const edges = getOwn(graph, bestNode);
    if (!edges) continue;
    for (const [next, weight] of Object.entries(edges)) {
      if (visited.has(next)) continue;
      const alt = bestDist + weight;
      const cur = dist.get(next);
      if (cur === undefined || alt < cur) {
        dist.set(next, alt);
      }
    }
  }
}

export function formatMinutesAsClock(minutes: number): string {
  const safe = Math.max(0, Math.floor(minutes));
  const day = Math.floor(safe / 1440) + 1;
  const rem = safe % 1440;
  const hh = String(Math.floor(rem / 60)).padStart(2, "0");
  const mm = String(rem % 60).padStart(2, "0");
  return day > 1 ? `D${day} ${hh}:${mm}` : `${hh}:${mm}`;
}

export function resolveSceneTime(
  scene: SceneDecl,
  prevInterval: SceneTimeInterval | null,
  sceneIntervals: ReadonlyMap<string, SceneTimeInterval>,
  diagnostics: Diagnostic[],
): SceneTimeInterval | null {
  const dur = scene.duration?.minutes ?? 0;

  if (scene.atTime) {
    const startMin = scene.atTime.minutes;
    return {
      startMin,
      endMin: startMin + dur,
      sourceScene: scene.name,
    };
  }

  if (scene.concurrentWith) {
    const targetInterval = sceneIntervals.get(scene.concurrentWith.sceneName);
    if (!targetInterval) return null;
    const startMin = targetInterval.startMin;
    const endMin = scene.duration ? startMin + dur : targetInterval.endMin;
    return {
      startMin,
      endMin,
      sourceScene: scene.name,
    };
  }

  if (scene.after) {
    const targetInterval = sceneIntervals.get(scene.after.sceneName);
    if (!targetInterval) {
      diagnostics.push({
        code: "ClockError",
        severity: "error",
        message: `Scene "${scene.name}" declares 'after "${scene.after.sceneName}"', but scene "${scene.after.sceneName}" has no resolved clock time.`,
        span: scene.after.span,
        hint: `Add 'at_time "HH:MM"' (or 'after' pointing to a timed scene) on "${scene.after.sceneName}".`,
      });
      return null;
    }
    const startMin = targetInterval.endMin + scene.after.offsetMinutes;
    return {
      startMin,
      endMin: startMin + dur,
      sourceScene: scene.name,
    };
  }

  if (prevInterval && scene.duration) {
    const startMin = prevInterval.endMin;
    return {
      startMin,
      endMin: startMin + dur,
      sourceScene: scene.name,
    };
  }

  return null;
}

export function intervalsOverlap(a: SceneTimeInterval, b: SceneTimeInterval): boolean {
  if (a.startMin === a.endMin && b.startMin === b.endMin) {
    return a.startMin === b.startMin;
  }
  if (a.startMin === a.endMin) {
    return a.startMin >= b.startMin && a.startMin < b.endMin;
  }
  if (b.startMin === b.endMin) {
    return b.startMin >= a.startMin && b.startMin < a.endMin;
  }
  return a.startMin < b.endMin && b.startMin < a.endMin;
}

export function checkConcurrentUbiquity(
  snapA: Snapshot,
  snapB: Snapshot,
  sceneAName: string,
  sceneBName: string,
  span: Span,
  program: CheckedProgram,
  diagnostics: Diagnostic[],
): void {
  for (const charId of Object.keys(program.characterMeta)) {
    const chA = getOwn(snapA.characters, charId);
    const chB = getOwn(snapB.characters, charId);
    if (!chA || !chB || !chA.alive || !chB.alive) continue;
    if (chA.location !== null && chB.location !== null && chA.location !== chB.location) {
      diagnostics.push({
        code: "UbiquityError",
        severity: "error",
        message: `Ubiquity violation: living character '${charId}' is at '${chA.location}' in scene "${sceneAName}" and simultaneously at '${chB.location}' in scene "${sceneBName}".`,
        span,
        hint: "Ensure overlapping or concurrent scenes place each living character in at most one location.",
      });
    }
  }
}

function valuesEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (a[i] !== b[i]) return false;
    }
    return true;
  }
  return false;
}

function mergeScalarField<T>(
  path: string,
  base: T,
  a: T,
  b: T,
  sceneAName: string,
  sceneBName: string,
  span: Span,
  diagnostics: Diagnostic[],
): T {
  const aChanged = !valuesEqual(base, a);
  const bChanged = !valuesEqual(base, b);
  if (!aChanged) return b;
  if (!bChanged) return a;
  if (valuesEqual(a, b)) return a;
  diagnostics.push({
    code: "ConcurrentMutationConflictError",
    severity: "error",
    message: `Concurrent mutation conflict on '${path}': scene "${sceneAName}" set ${JSON.stringify(a)} while concurrent scene "${sceneBName}" set ${JSON.stringify(b)}.`,
    span,
    hint: "Avoid mutating the same state field to different values in concurrent scenes.",
  });
  return b;
}

/**
 * 3-way fork/join merge across concurrent branches sharing `baseSnap`.
 * Emits ConcurrentMutationConflictError when both branches mutate the same path differently.
 */
export function mergeConcurrentSnapshots(
  baseSnap: Snapshot,
  branchASnap: Snapshot,
  branchBSnap: Snapshot,
  sceneAName: string,
  sceneBName: string,
  span: Span,
  diagnostics: Diagnostic[],
): Snapshot {
  const merged = cloneSnapshot(baseSnap, sceneBName);

  // World variables
  const worldKeys = new Set([
    ...Object.keys(baseSnap.world),
    ...Object.keys(branchASnap.world),
    ...Object.keys(branchBSnap.world),
  ]);
  for (const k of worldKeys) {
    setOwn(
      merged.world,
      k,
      mergeScalarField(
        `world.${k}`,
        getOwn(baseSnap.world, k) ?? null,
        getOwn(branchASnap.world, k) ?? null,
        getOwn(branchBSnap.world, k) ?? null,
        sceneAName,
        sceneBName,
        span,
        diagnostics,
      ) as RuntimeValue,
    );
  }

  // Characters
  for (const charId of Object.keys(merged.characters)) {
    const baseCh = getOwn(baseSnap.characters, charId);
    const aCh = getOwn(branchASnap.characters, charId);
    const bCh = getOwn(branchBSnap.characters, charId);
    const mCh = getOwn(merged.characters, charId);
    if (!baseCh || !aCh || !bCh || !mCh) continue;

    mCh.alive = mergeScalarField(
      `${charId}.alive`,
      baseCh.alive,
      aCh.alive,
      bCh.alive,
      sceneAName,
      sceneBName,
      span,
      diagnostics,
    );
    mCh.location = mergeScalarField(
      `${charId}.location`,
      baseCh.location,
      aCh.location,
      bCh.location,
      sceneAName,
      sceneBName,
      span,
      diagnostics,
    );
    mCh.persona = mergeScalarField(
      `${charId}.persona`,
      baseCh.persona,
      aCh.persona,
      bCh.persona,
      sceneAName,
      sceneBName,
      span,
      diagnostics,
    );
    const attached = mergeScalarField(
      `${charId}.attached_to`,
      baseCh.attached_to ?? null,
      aCh.attached_to ?? null,
      bCh.attached_to ?? null,
      sceneAName,
      sceneBName,
      span,
      diagnostics,
    );
    if (attached) mCh.attached_to = attached;
    else delete mCh.attached_to;

    const kKeys = new Set([
      ...Object.keys(baseCh.knowledge),
      ...Object.keys(aCh.knowledge),
      ...Object.keys(bCh.knowledge),
    ]);
    for (const fk of kKeys) {
      const val = mergeScalarField(
        `${charId}.knowledge[${fk}]`,
        getOwn(baseCh.knowledge, fk) ?? "Unaware",
        getOwn(aCh.knowledge, fk) ?? "Unaware",
        getOwn(bCh.knowledge, fk) ?? "Unaware",
        sceneAName,
        sceneBName,
        span,
        diagnostics,
      );
      if (val !== "Unaware" || baseCh.knowledge[fk] !== undefined) {
        setOwn(mCh.knowledge, fk, val);
      }
    }

    if (baseCh.beliefs || aCh.beliefs || bCh.beliefs) {
      const targetIds = new Set([
        ...Object.keys(baseCh.beliefs ?? {}),
        ...Object.keys(aCh.beliefs ?? {}),
        ...Object.keys(bCh.beliefs ?? {}),
      ]);
      const mergedBeliefs: Record<string, Record<string, import("../types.js").EpistemicState>> = {};
      for (const tId of targetIds) {
        const bMap = getOwn(baseCh.beliefs, tId) ?? {};
        const aMap = getOwn(aCh.beliefs, tId) ?? {};
        const cMap = getOwn(bCh.beliefs, tId) ?? {};
        const fKeys = new Set([...Object.keys(bMap), ...Object.keys(aMap), ...Object.keys(cMap)]);
        const outMap: Record<string, import("../types.js").EpistemicState> = {};
        for (const fk of fKeys) {
          const val = mergeScalarField(
            `${charId}.thinks(${tId}.knowledge[${fk}])`,
            getOwn(bMap, fk) ?? "Unaware",
            getOwn(aMap, fk) ?? "Unaware",
            getOwn(cMap, fk) ?? "Unaware",
            sceneAName,
            sceneBName,
            span,
            diagnostics,
          );
          if (val !== "Unaware" || getOwn(bMap, fk) !== undefined) {
            setOwn(outMap, fk, val);
          }
        }
        if (Object.keys(outMap).length > 0) {
          setOwn(mergedBeliefs, tId, outMap);
        }
      }
      if (Object.keys(mergedBeliefs).length > 0) {
        mCh.beliefs = mergedBeliefs;
      } else {
        delete mCh.beliefs;
      }
    }

    const cKeys = new Set([
      ...Object.keys(baseCh.custom),
      ...Object.keys(aCh.custom),
      ...Object.keys(bCh.custom),
    ]);
    for (const ck of cKeys) {
      setOwn(
        mCh.custom,
        ck,
        mergeScalarField(
          `${charId}.${ck}`,
          getOwn(baseCh.custom, ck) ?? null,
          getOwn(aCh.custom, ck) ?? null,
          getOwn(bCh.custom, ck) ?? null,
          sceneAName,
          sceneBName,
          span,
          diagnostics,
        ) as RuntimeValue,
      );
    }
  }

  // Items
  for (const itemId of Object.keys(merged.items)) {
    const baseIt = getOwn(baseSnap.items, itemId);
    const aIt = getOwn(branchASnap.items, itemId);
    const bIt = getOwn(branchBSnap.items, itemId);
    const mIt = getOwn(merged.items, itemId);
    if (!baseIt || !aIt || !bIt || !mIt) continue;

    mIt.owner = mergeScalarField(
      `${itemId}.owner`,
      baseIt.owner,
      aIt.owner,
      bIt.owner,
      sceneAName,
      sceneBName,
      span,
      diagnostics,
    );
    mIt.container = mergeScalarField(
      `${itemId}.container`,
      baseIt.container,
      aIt.container,
      bIt.container,
      sceneAName,
      sceneBName,
      span,
      diagnostics,
    );
    mIt.location = mergeScalarField(
      `${itemId}.location`,
      baseIt.location,
      aIt.location,
      bIt.location,
      sceneAName,
      sceneBName,
      span,
      diagnostics,
    );
    const destroyed = mergeScalarField(
      `${itemId}.destroyed`,
      Boolean(baseIt.destroyed),
      Boolean(aIt.destroyed),
      Boolean(bIt.destroyed),
      sceneAName,
      sceneBName,
      span,
      diagnostics,
    );
    if (destroyed) mIt.destroyed = true;
    else delete mIt.destroyed;

    const cKeys = new Set([
      ...Object.keys(baseIt.custom),
      ...Object.keys(aIt.custom),
      ...Object.keys(bIt.custom),
    ]);
    for (const ck of cKeys) {
      setOwn(
        mIt.custom,
        ck,
        mergeScalarField(
          `${itemId}.${ck}`,
          getOwn(baseIt.custom, ck) ?? null,
          getOwn(aIt.custom, ck) ?? null,
          getOwn(bIt.custom, ck) ?? null,
          sceneAName,
          sceneBName,
          span,
          diagnostics,
        ) as RuntimeValue,
      );
    }
  }

  // Public facts & fact truths
  for (const fk of Object.keys(merged.publicFacts)) {
    setOwn(
      merged.publicFacts,
      fk,
      mergeScalarField(
        `facts.${fk}.public`,
        getOwn(baseSnap.publicFacts, fk) ?? false,
        getOwn(branchASnap.publicFacts, fk) ?? false,
        getOwn(branchBSnap.publicFacts, fk) ?? false,
        sceneAName,
        sceneBName,
        span,
        diagnostics,
      ),
    );
  }
  for (const fk of Object.keys(merged.factTruths)) {
    setOwn(
      merged.factTruths,
      fk,
      mergeScalarField(
        `facts.${fk}.truth`,
        getOwn(baseSnap.factTruths, fk) ?? false,
        getOwn(branchASnap.factTruths, fk) ?? false,
        getOwn(branchBSnap.factTruths, fk) ?? false,
        sceneAName,
        sceneBName,
        span,
        diagnostics,
      ),
    );
  }

  // Relations
  if (merged.relations || branchASnap.relations || branchBSnap.relations) {
    merged.relations = merged.relations ?? {};
    const relIds = new Set([
      ...Object.keys(baseSnap.relations ?? {}),
      ...Object.keys(branchASnap.relations ?? {}),
      ...Object.keys(branchBSnap.relations ?? {}),
    ]);
    for (const relId of relIds) {
      const bMap = getOwn(baseSnap.relations, relId) ?? {};
      const aMap = getOwn(branchASnap.relations, relId) ?? {};
      const cMap = getOwn(branchBSnap.relations, relId) ?? {};
      const out: Record<string, RuntimeValue> = cloneRecord(bMap);
      const pairs = new Set([...Object.keys(bMap), ...Object.keys(aMap), ...Object.keys(cMap)]);
      for (const pair of pairs) {
        const val = mergeScalarField(
          `${relId}(${pair})`,
          getOwn(bMap, pair) ?? null,
          getOwn(aMap, pair) ?? null,
          getOwn(cMap, pair) ?? null,
          sceneAName,
          sceneBName,
          span,
          diagnostics,
        );
        if (val !== null) setOwn(out, pair, val);
      }
      setOwn(merged.relations, relId, out);
    }
  }

  // Factions (per-member set 3-way merge so disjoint joins/leaves merge cleanly!)
  if (merged.factions || branchASnap.factions || branchBSnap.factions) {
    merged.factions = merged.factions ?? {};
    const facIds = new Set([
      ...Object.keys(baseSnap.factions ?? {}),
      ...Object.keys(branchASnap.factions ?? {}),
      ...Object.keys(branchBSnap.factions ?? {}),
    ]);
    for (const facId of facIds) {
      const bSet = new Set(getOwn(baseSnap.factions, facId) ?? []);
      const aSet = new Set(getOwn(branchASnap.factions, facId) ?? []);
      const cSet = new Set(getOwn(branchBSnap.factions, facId) ?? []);
      const allMembers = new Set([...bSet, ...aSet, ...cSet]);
      const out: string[] = [];
      for (const m of allMembers) {
        const present = mergeScalarField(
          `in_faction(${m}, ${facId})`,
          bSet.has(m),
          aSet.has(m),
          cSet.has(m),
          sceneAName,
          sceneBName,
          span,
          diagnostics,
        );
        if (present) out.push(m);
      }
      out.sort();
      setOwn(merged.factions, facId, out);
    }
  }

  // Resources
  if (merged.resources || branchASnap.resources || branchBSnap.resources) {
    merged.resources = merged.resources ?? {};
    const resIds = new Set([
      ...Object.keys(baseSnap.resources ?? {}),
      ...Object.keys(branchASnap.resources ?? {}),
      ...Object.keys(branchBSnap.resources ?? {}),
    ]);
    for (const resId of resIds) {
      const bMap = getOwn(baseSnap.resources, resId) ?? {};
      const aMap = getOwn(branchASnap.resources, resId) ?? {};
      const cMap = getOwn(branchBSnap.resources, resId) ?? {};
      const out: Record<string, number> = cloneRecord(bMap);
      const owners = new Set([...Object.keys(bMap), ...Object.keys(aMap), ...Object.keys(cMap)]);
      for (const owner of owners) {
        const val = mergeScalarField(
          `${resId}(${owner})`,
          getOwn(bMap, owner) ?? null,
          getOwn(aMap, owner) ?? null,
          getOwn(cMap, owner) ?? null,
          sceneAName,
          sceneBName,
          span,
          diagnostics,
        );
        if (typeof val === "number") setOwn(out, owner, val);
      }
      setOwn(merged.resources, resId, out);
    }
  }

  // Clock minutes: advance to max of both branches if defined
  const maxClock = [branchASnap.clockMinutes, branchBSnap.clockMinutes].filter(
    (x): x is number => x !== undefined,
  );
  if (maxClock.length > 0) {
    merged.clockMinutes = Math.max(...maxClock);
  }

  return merged;
}
