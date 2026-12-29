import {
  type AuditDialogueItem,
  type AuditItem,
  type AuditOverrideItem,
  type AuditSceneItem,
  buildDialoguePrompt,
  buildOverridePrompt,
  buildScenePrompt,
  collectExprRefs,
  computeAuditItemId,
  computeSnapshotDiff,
  finalizeAuditPayload,
  type OverrideParticipantContext,
  type OpenSetupContextEntry,
  type ParticipantBeliefEntry,
  type RecentOverrideSummary,
  type RelationContextEntry,
  type RuleStateValue,
  type SceneActionSummary,
  type SceneAllowSummary,
  type SceneArrivalSummary,
  type SceneParticipantSummary,
  type SceneRelationHistoryEntry,
  selectRelevantFacts,
  selectRelevantItems,
  selectRelevantWorldVars,
  summarizeFacts,
} from "../auditPayload.js";
import type { Expr, IdentNode, InlineOverrideNode, OverrideStmt } from "../ast.js";
import {
  BUILTIN_LAWS,
  type CharacterMeta,
  type CheckedProgram,
  type Snapshot,
} from "../checker.js";
import type { Diagnostic } from "../diagnostics.js";
import { cloneRecord, getOwn, hasOwn, setOwn, sha256Hex } from "../safeRecord.js";
import type { Span } from "../span.js";
import {
  type KanonStateCheckpoint,
  type RelationHistoryEntry,
  type SerializedCheckpointMark,
  type SerializedOpenSetup,
  type SerializedPermanentOverride,
  type SerializedSeriesObligation,
  STATE_CHECKPOINT_SCHEMA_VERSION,
} from "../stateCheckpoint.js";
import type { EpistemicState, RuntimeValue } from "../types.js";
import {
  checkConcurrentUbiquity,
  computeShortestTravelMinutes,
  formatMinutesAsClock,
  intervalsOverlap,
  mergeConcurrentSnapshots,
  resolveSceneTime,
  type SceneTimeInterval,
} from "./clock.js";
import {
  executeBroadcastStmt,
  executeDeceiveStmt,
  executeForgetStmt,
  executeInferStmt,
  executeLearnStmt,
  executeObserveStmt,
} from "./epistemic.js";
import {
  buildOnceLatchKey,
  collectRuleStateValues,
  collectUnquantifiedOnceExprs,
  evaluateExpr,
  explainFailure,
  exprUsesFuture,
  exprUsesPrev,
  exprUsesPrevPersona,
  findTrackedImplies,
  isEntityActiveAtScene,
  isRuntimeValueAssignable,
} from "./eval.js";
import {
  cloneSnapshot,
  formatCharacterForObserver,
  isItemHiddenFromObserver,
  isSameOrAdjacentLocation,
  resolveEffectiveItemLocation,
  resolveItemRootOwner,
  syncContainedItemLocations,
} from "./snapshot.js";
import { executeCoreStmt } from "./statements.js";
import { evaluateTemporalLawsAndVacuity } from "./temporalLaws.js";
import {
  type AppliedOverrideRecord,
  EvalRuntimeError,
  type ExecuteOptions,
  type ExecutionResult,
  type MainSceneEntry,
  type OpenSetupState,
  type PendingDialogueDraft,
  type RecountReport,
  type SavedCheckpoint,
  type SceneDialogueRecord,
  type SceneOverrideEntry,
  type SceneTimelineEvent,
  type StepTraceEntry,
  type StmtExecContext,
  type TraceContext,
  type VacuityTracker,
} from "./types.js";

export { cloneSnapshot } from "./snapshot.js";
export { evaluateExpr } from "./eval.js";
export {
  EvalRuntimeError,
  type ExecuteOptions,
  type ExecutionResult,
  type RecountContradiction,
  type RecountReport,
  type StepTraceEntry,
  type TraceContext,
  type VacuityTracker,
} from "./types.js";

export function execute(program: CheckedProgram, options?: ExecuteOptions): ExecutionResult {
  const targetStartSceneIndex = options?.targetStartSceneIndex ?? 0;
  const finale = options?.finale ?? false;
  const strict = options?.strict ?? false;
  const initialState = options?.initialState;
  const maxAuditFacts = Math.max(1, Math.floor(options?.maxAuditFacts ?? 25));
  const auditScopeMode = options?.auditScope ?? "auto";
  const shouldScopeAudit = (
    totalFacts: number,
    totalWorldVars: number,
    totalItems = 0,
  ): boolean => {
    if (auditScopeMode === "full") return false;
    if (auditScopeMode === "scoped") return true;
    return totalFacts > 15 || totalWorldVars > 10 || totalItems > 8;
  };
  const getLawStartScene = (lawId: string): number =>
    options?.lawActiveFromScene?.get(lawId) ?? 0;

  const diagnostics: Diagnostic[] = [];
  const initSnap = cloneSnapshot(program.initialSnapshot, program.initialSnapshot.sceneName);
  const cpSyntheticSpan: Span = {
    file: initialState?.sourceFile ?? program.file,
    start: { line: 1, column: 1, offset: 0 },
    end: { line: 1, column: 1, offset: 0 },
  };
  const locationSet = new Set(program.locations);

  const overlayCheckpointSnapshot = (
    targetSnap: Snapshot,
    cpSnap: Snapshot,
    contextLabel: string,
    emitDiagnostics: boolean,
  ): void => {
    targetSnap.sceneName = cpSnap.sceneName;
    for (const [k, v] of Object.entries(cpSnap.world)) {
      const schemaType = getOwn(program.worldSchema, k);
      if (!schemaType) continue;
      if (!isRuntimeValueAssignable(schemaType, v, program)) {
        if (emitDiagnostics) {
          diagnostics.push({
            code: "CheckpointLoadError",
            severity: "error",
            message: `Checkpoint schema mismatch in ${contextLabel}: 'world.${k}' value ${JSON.stringify(v)} does not match expected type.`,
            span: cpSyntheticSpan,
          });
        }
        continue;
      }
      setOwn(targetSnap.world, k, v);
    }
    for (const [charId, cpChar] of Object.entries(cpSnap.characters)) {
      const target = getOwn(targetSnap.characters, charId);
      const schema = getOwn(program.characterSchemas, charId);
      if (!target) continue;
      target.alive = cpChar.alive;
      if (cpChar.location !== null && !locationSet.has(cpChar.location)) {
        if (emitDiagnostics) {
          diagnostics.push({
            code: "TransientLocationResetWarning",
            severity: "warning",
            message: `Checkpoint ${contextLabel}: character '${charId}' was in transient location '${cpChar.location}' (not declared in current script); reset location to null.`,
            span: cpSyntheticSpan,
            hint: "Declare the location in the bible if it should persist across blocks, or move the character at the start of this episode.",
          });
        }
        target.location = null;
      } else {
        target.location = cpChar.location;
      }
      if (cpChar.persona !== null) {
        const pMeta = getOwn(program.personas, cpChar.persona);
        if (!pMeta || pMeta.character !== charId) {
          if (emitDiagnostics) {
            diagnostics.push({
              code: "CheckpointLoadError",
              severity: "error",
              message: `Checkpoint reference error in ${contextLabel}: character '${charId}' references invalid/removed persona '${cpChar.persona}'.`,
              span: cpSyntheticSpan,
            });
          }
          target.persona = null;
        } else {
          target.persona = cpChar.persona;
        }
      } else {
        target.persona = null;
      }
      if (cpChar.attached_to) {
        if (!hasOwn(targetSnap.characters, cpChar.attached_to) || cpChar.attached_to === charId) {
          if (emitDiagnostics) {
            diagnostics.push({
              code: "CheckpointLoadError",
              severity: "error",
              message: `Checkpoint reference error in ${contextLabel}: character '${charId}' references invalid/removed attachment host '${cpChar.attached_to}'.`,
              span: cpSyntheticSpan,
            });
          }
          delete target.attached_to;
        } else {
          target.attached_to = cpChar.attached_to;
        }
      } else {
        delete target.attached_to;
      }
      target.goal = cpChar.goal;
      if (cpChar.arc !== undefined && cpChar.arc.length > 0) target.arc = cpChar.arc;
      else delete target.arc;
      // Merge checkpointed knowledge ONLY for facts that still exist, preserving newly added bible initial knowledge
      for (const [fId, fState] of Object.entries(cpChar.knowledge)) {
        if (hasOwn(program.facts, fId)) {
          setOwn(target.knowledge, fId, fState);
        }
      }
      if (cpChar.beliefs) {
        const beliefs: Record<string, Record<string, EpistemicState>> = {};
        for (const [tId, fMap] of Object.entries(cpChar.beliefs)) {
          if (!hasOwn(targetSnap.characters, tId)) continue;
          const outMap: Record<string, EpistemicState> = {};
          for (const [fId, fState] of Object.entries(fMap)) {
            if (!hasOwn(program.facts, fId)) continue;
            setOwn(outMap, fId, fState);
          }
          if (Object.keys(outMap).length > 0) setOwn(beliefs, tId, outMap);
        }
        if (Object.keys(beliefs).length > 0) target.beliefs = beliefs;
        else delete target.beliefs;
      }
      for (const [ck, cv] of Object.entries(cpChar.custom)) {
        const varType = getOwn(schema?.varTypes, ck);
        if (!varType) continue;
        if (!isRuntimeValueAssignable(varType, cv, program)) {
          if (emitDiagnostics) {
            diagnostics.push({
              code: "CheckpointLoadError",
              severity: "error",
              message: `Checkpoint schema mismatch in ${contextLabel}: '${charId}.${ck}' value ${JSON.stringify(cv)} does not match expected type.`,
              span: cpSyntheticSpan,
            });
          }
          continue;
        }
        setOwn(target.custom, ck, cv);
      }
    }
    for (const [itemId, cpItem] of Object.entries(cpSnap.items)) {
      const target = getOwn(targetSnap.items, itemId);
      const schema = getOwn(program.itemSchemas, itemId);
      if (!target) continue;
      if (cpItem.owner !== null && !hasOwn(targetSnap.characters, cpItem.owner)) {
        if (emitDiagnostics) {
          diagnostics.push({
            code: "CheckpointLoadError",
            severity: "error",
            message: `Checkpoint reference error in ${contextLabel}: item '${itemId}' owner '${cpItem.owner}' does not exist in current bible.`,
            span: cpSyntheticSpan,
          });
        }
        target.owner = null;
      } else {
        target.owner = cpItem.owner;
      }
      if (cpItem.container !== null && !hasOwn(targetSnap.items, cpItem.container)) {
        if (emitDiagnostics) {
          diagnostics.push({
            code: "CheckpointLoadError",
            severity: "error",
            message: `Checkpoint reference error in ${contextLabel}: item '${itemId}' container '${cpItem.container}' does not exist in current bible.`,
            span: cpSyntheticSpan,
          });
        }
        target.container = null;
      } else {
        target.container = cpItem.container;
      }
      if (cpItem.location !== null && !locationSet.has(cpItem.location)) {
        if (emitDiagnostics) {
          diagnostics.push({
            code: "TransientLocationResetWarning",
            severity: "warning",
            message: `Checkpoint ${contextLabel}: item '${itemId}' was in transient location '${cpItem.location}' (not declared in current script); reset location to null.`,
            span: cpSyntheticSpan,
            hint: "Declare the location in the bible if it should persist across blocks, or reposition the item in this episode.",
          });
        }
        target.location = null;
      } else {
        target.location = cpItem.location;
      }
      if (cpItem.destroyed) {
        target.destroyed = true;
      } else {
        delete target.destroyed;
      }
      for (const [ik, iv] of Object.entries(cpItem.custom)) {
        const varType = getOwn(schema?.varTypes, ik);
        if (!varType) continue;
        if (!isRuntimeValueAssignable(varType, iv, program)) {
          if (emitDiagnostics) {
            diagnostics.push({
              code: "CheckpointLoadError",
              severity: "error",
              message: `Checkpoint schema mismatch in ${contextLabel}: '${itemId}.${ik}' value ${JSON.stringify(iv)} does not match expected type.`,
              span: cpSyntheticSpan,
            });
          }
          continue;
        }
        setOwn(target.custom, ik, iv);
      }
    }
    for (const [fId, fTruth] of Object.entries(cpSnap.factTruths)) {
      if (hasOwn(program.facts, fId)) setOwn(targetSnap.factTruths, fId, fTruth);
    }
    for (const [fId, fPub] of Object.entries(cpSnap.publicFacts)) {
      if (hasOwn(program.facts, fId)) setOwn(targetSnap.publicFacts, fId, fPub);
    }
    if (cpSnap.clockMinutes !== undefined) {
      targetSnap.clockMinutes = cpSnap.clockMinutes;
    }
    if (cpSnap.relations) {
      if (!targetSnap.relations) targetSnap.relations = {};
      for (const [relId, map] of Object.entries(cpSnap.relations)) {
        if (!hasOwn(program.relations, relId)) continue;
        setOwn(targetSnap.relations, relId, cloneRecord(map));
      }
    }
    if (cpSnap.factions) {
      if (!targetSnap.factions) targetSnap.factions = {};
      for (const [facId, members] of Object.entries(cpSnap.factions)) {
        if (!hasOwn(program.factions, facId)) continue;
        setOwn(targetSnap.factions, facId, [...members]);
      }
    }
    if (cpSnap.resources) {
      if (!targetSnap.resources) targetSnap.resources = {};
      for (const [resId, map] of Object.entries(cpSnap.resources)) {
        if (!hasOwn(program.resources, resId)) continue;
        setOwn(targetSnap.resources, resId, cloneRecord(map));
      }
    }
  };

  // Overlay serialized checkpoint state (preserving newly declared entities in new seasons)
  if (initialState) {
    overlayCheckpointSnapshot(initSnap, initialState.snapshot, "snapshot", true);
  }

  const snapshots: Snapshot[] = [initSnap];
  const recountReports: RecountReport[] = [];
  const mainSnapshots: Snapshot[] = [initSnap];
  const mainSnapshotSceneIndices: number[] = [0];
  const mainSceneEntries: MainSceneEntry[] = [];
  const auditItems: AuditItem[] = [];
  const permanentlyOverridden = new Map<string, { sceneName: string; stmt: OverrideStmt }>();
  if (initialState) {
    for (const [lawId, ov] of Object.entries(initialState.permanentlyOverridden)) {
      const syntheticSpan: Span = {
        file: ov.file,
        start: { line: 1, column: 1, offset: 0 },
        end: { line: 1, column: 1, offset: 0 },
      };
      permanentlyOverridden.set(lawId, {
        sceneName: ov.sceneName,
        stmt: {
          kind: "OverrideStmt",
          permanent: true,
          law: { name: lawId, span: syntheticSpan },
          reason: ov.reason,
          reasonSpan: syntheticSpan,
          span: syntheticSpan,
        },
      });
    }
  }
  const appliedOverrideRecords: AppliedOverrideRecord[] = [];
  if (initialState) {
    for (const rec of initialState.recentOverrides) {
      appliedOverrideRecords.push({
        summary: { ...rec },
        sceneIndex: -1,
        effectiveOffset: 0,
      });
    }
  }
  const occurrenceCounts = new Map<string, number>();

  const openSetups = new Map<string, OpenSetupState>();
  const paidOffSetups = new Set<string>();
  const relationHistory = new Map<string, RelationHistoryEntry[]>();
  const recordRelationChange = (
    relId: string,
    pairKey: string,
    before: RuntimeValue,
    after: RuntimeValue,
    sceneName: string,
  ): void => {
    if (before === after) return;
    const key = `${relId}:${pairKey}`;
    let hist = relationHistory.get(key);
    if (!hist) {
      hist = [];
      relationHistory.set(key, hist);
    }
    hist.push({ scene: sceneName, before, after });
    if (hist.length > 10) hist.splice(0, hist.length - 10);
  };
  if (initialState?.openSetups) {
    for (const s of initialState.openSetups) {
      openSetups.set(s.id, {
        id: s.id,
        description: s.description,
        originScene: s.originScene,
        originSceneIndex: -1,
        priorScenesOpen: s.scenesOpen,
        involving: [...s.involving],
        span: cpSyntheticSpan,
      });
    }
  }
  if (initialState?.relationHistory) {
    for (const [k, entries] of Object.entries(initialState.relationHistory)) {
      relationHistory.set(k, entries.map((e) => ({ ...e })));
    }
  }

  const mainCheckpoints = new Map<string, SavedCheckpoint>();
  if (initialState) {
    const allLoadedLabels = Object.keys(initialState.activeCheckpoints);
    for (const [label, mark] of Object.entries(initialState.activeCheckpoints)) {
      const permMap = new Map<string, { sceneName: string; stmt: OverrideStmt }>();
      for (const [lawId, ov] of Object.entries(mark.permanentlyOverridden)) {
        const syntheticSpan: Span = {
          file: ov.file,
          start: { line: 1, column: 1, offset: 0 },
          end: { line: 1, column: 1, offset: 0 },
        };
        permMap.set(lawId, {
          sceneName: ov.sceneName,
          stmt: {
            kind: "OverrideStmt",
            permanent: true,
            law: { name: lawId, span: syntheticSpan },
            reason: ov.reason,
            reasonSpan: syntheticSpan,
            span: syntheticSpan,
          },
        });
      }
      const mergedCpSnap = cloneSnapshot(program.initialSnapshot, mark.snapshot.sceneName);
      overlayCheckpointSnapshot(mergedCpSnap, mark.snapshot, `activeCheckpoints.${label}`, false);
      mainCheckpoints.set(label, {
        label,
        snapshot: mergedCpSnap,
        factLatches: new Map(Object.entries(mark.eventFactLatches)),
        onceLatches: new Map(Object.entries(mark.onceLatches)),
        permanentlyOverridden: permMap,
        checkpointKeys: new Set<string>(allLoadedLabels),
        appliedOverridesLength: mark.recentOverridesCount ?? appliedOverrideRecords.length,
        mainSnapshotsLength: 1,
        mainSceneEntriesLength: 0,
      });
    }
  }

  // Blame / provenance tracking: last statement Span that mutated each snapshot path
  const blameMap = new Map<string, { span: Span; sceneIndex: number }>();
  const recordBlame = (path: string, span: Span, sceneIndex: number): void => {
    blameMap.set(path, { span, sceneIndex });
  };
  const resolveBlameSpan = (
    touchedPaths: Set<string>,
    sceneIndex: number,
    fallbackSpan: Span,
  ): Span => {
    let best: Span | null = null;
    for (const path of touchedPaths) {
      const entry = blameMap.get(path);
      if (!entry || entry.sceneIndex !== sceneIndex) continue;
      if (!best || entry.span.start.offset > best.start.offset) {
        best = entry.span;
      }
    }
    return best ?? fallbackSpan;
  };

  // Travinha #1 (B1): Single-pass topological recalculation + incremental O(1) monotonic event/once latches + immediate epistemic degradation
  const initFactLatches = new Map<string, boolean>(
    initialState ? Object.entries(initialState.eventFactLatches) : [],
  );
  const initOnceLatches = new Map<string, boolean>(
    initialState ? Object.entries(initialState.onceLatches) : [],
  );
  const syncDerivedFactsAndDegrade = (
    snap: Snapshot,
    stmtSpan: Span | null,
    sceneIndex: number,
    degrade: boolean,
    factLatches: Map<string, boolean>,
    onceLatches: Map<string, boolean>,
    baseSnapshots: Snapshot[],
    activeSceneIdx?: number,
  ): void => {
    const incrementalTraceCtx: TraceContext = {
      snapshots: [snap],
      currentIndex: 0,
      latchedOnce: onceLatches,
      incrementalOnly: true,
      ...(activeSceneIdx !== undefined ? { activeSceneIdx } : {}),
    };
    const fullHistorySnaps = baseSnapshots.length > 0 ? [...baseSnapshots, snap] : [snap];
    const firstEvalTraceCtx: TraceContext = {
      snapshots: fullHistorySnaps,
      currentIndex: fullHistorySnaps.length - 1,
      latchedOnce: onceLatches,
      incrementalOnly: baseSnapshots.length === 0,
      ...(activeSceneIdx !== undefined ? { activeSceneIdx } : {}),
    };
    for (const factId of program.derivedFactOrder) {
      if (!isEntityActiveAtScene(program, "facts", factId, activeSceneIdx)) continue;
      const fact = getOwn(program.facts, factId);
      if (!fact || !fact.isDerived) continue;
      const oldTruth = getOwn(snap.factTruths, factId);
      let newTruth: boolean;
      if (fact.isEvent && factLatches.get(factId) === true) {
        newTruth = true;
      } else {
        const evalCtx = oldTruth === undefined && baseSnapshots.length > 0
          ? firstEvalTraceCtx
          : incrementalTraceCtx;
        try {
          newTruth = Boolean(
            evaluateExpr(fact.truthExpr, program, snap, snap, undefined, undefined, evalCtx),
          );
        } catch (err) {
          if (err instanceof EvalRuntimeError) {
            diagnostics.push({
              code: err.code,
              severity: "error",
              message: `Runtime error while evaluating derived fact '${factId}': ${err.message}`,
              span: err.span,
              related: [{ message: `Fact '${factId}' is defined here.`, span: fact.span }],
              ...(err.hint ? { hint: err.hint } : {}),
            });
            continue;
          }
          throw err;
        }
        if (fact.isEvent && newTruth) {
          factLatches.set(factId, true);
        }
      }
      setOwn(snap.factTruths, factId, newTruth);

      // Apply common = true on newly true derived fact when not degrading
      if (fact.isCommon && newTruth && oldTruth === undefined) {
        for (const [charId, ch] of Object.entries(snap.characters)) {
          if (!isEntityActiveAtScene(program, "characters", charId, activeSceneIdx)) continue;
          if (!hasOwn(ch.knowledge, factId)) {
            setOwn(ch.knowledge, factId, "Knows");
          }
        }
      }
      // Apply known_by = [...] on newly true derived fact when not degrading
      if (fact.knownBy && fact.knownBy.length > 0 && newTruth && oldTruth === undefined) {
        for (const target of fact.knownBy) {
          const sym = program.symbols.get(target);
          if (sym?.kind === "Character") {
            const ch = getOwn(snap.characters, sym.name);
            if (ch && !hasOwn(ch.knowledge, factId)) {
              setOwn(ch.knowledge, factId, "Knows");
            }
          } else if (sym?.kind === "Trait") {
            const members = getOwn(program.traitMembers, sym.name) ?? [];
            for (const mId of members) {
              const ch = getOwn(snap.characters, mId);
              if (ch && !hasOwn(ch.knowledge, factId)) {
                setOwn(ch.knowledge, factId, "Knows");
              }
            }
          }
        }
      }

      if (degrade && oldTruth !== undefined && newTruth !== oldTruth) {
        if (stmtSpan) recordBlame(`facts.${factId}.truth`, stmtSpan, sceneIndex);
        // Immediately degrade affected characters BEFORE evaluating the next fact in topological order!
        for (const [charId, ch] of Object.entries(snap.characters)) {
          const curState = getOwn(ch.knowledge, factId);
          if (oldTruth === true && newTruth === false && curState === "Knows") {
            setOwn(ch.knowledge, factId, "Believes");
            if (stmtSpan) recordBlame(`characters.${charId}.knowledge[${factId}]`, stmtSpan, sceneIndex);
          } else if (oldTruth === false && newTruth === true && curState === "KnowsFalse") {
            setOwn(ch.knowledge, factId, "Disbelieves");
            if (stmtSpan) recordBlame(`characters.${charId}.knowledge[${factId}]`, stmtSpan, sceneIndex);
          }
        }
      }
    }
  };

  // Evaluate derived facts on <initial> snapshot (without degrading initial declarations)
  const initialActiveSceneIdx = program.entityActiveFromScene ? 0 : undefined;
  syncDerivedFactsAndDegrade(
    initSnap,
    null,
    -1,
    false,
    initFactLatches,
    initOnceLatches,
    [],
    initialActiveSceneIdx,
  );
  const mainFactLatches = new Map<string, boolean>(initFactLatches);
  const mainOnceLatches = new Map<string, boolean>(initOnceLatches);

  // Validate initial knowledge entries on derived facts against evaluated <initial> truths
  for (const [charId, ch] of Object.entries(initSnap.characters)) {
    const spansForChar = getOwn(program.initialKnowledgeSpans, charId);
    if (!spansForChar) continue;
    for (const [factId, span] of Object.entries(spansForChar)) {
      const truth = getOwn(initSnap.factTruths, factId);
      const state = getOwn(ch.knowledge, factId);
      const fact = getOwn(program.facts, factId);
      if (truth === undefined || !fact) continue;
      if (state === "Knows" && truth === false) {
        diagnostics.push({
          code: "EpistemicError",
          severity: "error",
          message: `Character '${charId}' cannot have 'Knows' on false derived fact '${factId}' in initial state.`,
          span,
          related: [{ message: `Fact '${factId}' is defined here: ${fact.truthSource}`, span: fact.span }],
          hint: "Nobody can 'Know' a falsehood. Use 'Believes' or 'Suspects'.",
        });
      } else if (state === "KnowsFalse" && truth === true) {
        diagnostics.push({
          code: "EpistemicError",
          severity: "error",
          message: `Character '${charId}' cannot have 'KnowsFalse' on true derived fact '${factId}' in initial state.`,
          span,
          related: [{ message: `Fact '${factId}' is defined here: ${fact.truthSource}`, span: fact.span }],
          hint: "Nobody can 'KnowFalse' a true fact. Use 'Disbelieves'.",
        });
      }
    }
  }

  // Vacuity trackers for every user-declared law/axiom (Travinha #3)
  const vacuityFiredFromState = new Set<string>(initialState?.vacuityFired ?? []);
  const vacuityTrackers = new Map<string, VacuityTracker>();
  for (const law of program.laws) {
    vacuityTrackers.set(law.id, {
      targetImplies: findTrackedImplies(law.rule),
      fired: vacuityFiredFromState.has(law.id),
      evaluatedCount: vacuityFiredFromState.has(law.id) ? 1 : 0,
    });
  }

  // Validate state invariants (laws/axioms without `prev.*` and without future temporal operators) against <initial>
  const initialTraceCtx: TraceContext = {
    snapshots: [initSnap],
    currentIndex: 0,
    latchedOnce: mainOnceLatches,
    ...(initialActiveSceneIdx !== undefined ? { activeSceneIdx: initialActiveSceneIdx } : {}),
  };
  for (const law of program.laws) {
    if (
      initialState ||
      getLawStartScene(law.id) > 0 ||
      exprUsesPrev(law.rule) ||
      exprUsesFuture(law.rule)
    ) {
      continue;
    }
    const tracker = vacuityTrackers.get(law.id)!;
    tracker.evaluatedCount += 1;
    try {
      const holds = Boolean(
        evaluateExpr(law.rule, program, initSnap, initSnap, undefined, tracker, initialTraceCtx),
      );
      if (!holds) {
        const explanation = explainFailure(law.rule, program, initSnap, initSnap, undefined, initialTraceCtx);
        const kindLabel = law.isAxiom ? "axiom" : "law";
        diagnostics.push({
          code: law.isAxiom ? "AxiomViolationError" : "LawViolationError",
          severity: "error",
          message: `Initial state violates ${kindLabel} '${law.id}': ${law.ruleSource}`,
          span: law.span,
          ...(Object.keys(explanation.counterexample).length > 0
            ? { counterexample: explanation.counterexample }
            : {}),
          ...(explanation.trace.length > 0 ? { trace: explanation.trace } : {}),
          hint: "Adjust the initial declarations so this state invariant holds before the first scene.",
        });
      }
    } catch (err) {
      if (err instanceof EvalRuntimeError) {
        diagnostics.push({
          code: err.code,
          severity: "error",
          message: `Runtime error while evaluating ${law.isAxiom ? "axiom" : "law"} '${law.id}' on initial state: ${err.message}`,
          span: err.span,
          related: [{ message: `${law.isAxiom ? "Axiom" : "Law"} '${law.id}' is defined here.`, span: law.span }],
          ...(err.hint ? { hint: err.hint } : {}),
        });
      } else {
        throw err;
      }
    }
  }

  let prevSnap = initSnap;
  const preSceneSnapshots = new Map<string, Snapshot>();
  const postSceneSnapshots = new Map<string, Snapshot>();
  const concurrentGroups = new Map<string, string[]>();
  const sceneIntervals = new Map<string, SceneTimeInterval>();
  const recordSteps = Boolean(options?.recordSteps);
  const stepTrace: StepTraceEntry[] = [];
  const lastTimedLocation = new Map<string, { loc: string; endMin: number; sceneName: string }>();
  let prevTimedInterval: SceneTimeInterval | null = null;
  const sceneOverridesByScene: Map<string, SceneOverrideEntry>[] = [];
  const collectOverrideParticipants = (
    stateDiff: ReturnType<typeof computeSnapshotDiff>,
    ruleStateValues: RuleStateValue[],
    afterSnap: Snapshot,
  ): OverrideParticipantContext[] => {
    const ids = new Set<string>();
    for (const ch of stateDiff) {
      const m = /^characters\.([^.[]+)/.exec(ch.path);
      if (m && hasOwn(program.characterMeta, m[1]!)) {
        ids.add(m[1]!);
      }
    }
    for (const rv of ruleStateValues) {
      const root = rv.path.replace(/^prev\./, "").split(/[.[?]/)[0];
      if (root && hasOwn(program.characterMeta, root)) {
        ids.add(root);
      }
      if (typeof rv.value === "string" && hasOwn(program.characterMeta, rv.value)) {
        ids.add(rv.value);
      }
    }
    const out: OverrideParticipantContext[] = [];
    for (const id of ids) {
      const meta = getOwn(program.characterMeta, id);
      const st = getOwn(afterSnap.characters, id);
      if (!meta) continue;
      out.push({
        id: meta.id,
        name: meta.name,
        bio: meta.bio,
        ...(st && st.arc && st.arc.length > 0 ? { arc: st.arc } : {}),
        ...(st && st.goal.length > 0 ? { goal: st.goal } : {}),
      });
    }
    return out;
  };

  // Pre-collect unquantified `once(...)` subexpressions from declared laws so short-circuiting never misses latches across checkpoints
  const trackedOnceExprs: { lawId: string; expr: Extract<Expr, { kind: "TemporalExpr" }> }[] = [];
  for (const law of program.laws) {
    const found: Extract<Expr, { kind: "TemporalExpr" }>[] = [];
    collectUnquantifiedOnceExprs(law.rule, found);
    for (const ex of found) {
      trackedOnceExprs.push({ lawId: law.id, expr: ex });
    }
  }
  const eagerLatchOnceExprs = (snap: Snapshot, sceneIdx: number, latches: Map<string, boolean>): void => {
    const ctx: TraceContext = {
      snapshots: [snap],
      currentIndex: 0,
      latchedOnce: latches,
      incrementalOnly: true,
      activeSceneIdx: sceneIdx,
    };
    for (const entry of trackedOnceExprs) {
      if (sceneIdx < getLawStartScene(entry.lawId)) continue;
      const key = buildOnceLatchKey(entry.expr);
      if (latches.get(key) === true) continue;
      try {
        if (Boolean(evaluateExpr(entry.expr.expr, program, snap, snap, undefined, undefined, ctx))) {
          latches.set(key, true);
        }
      } catch {
        // Ignore errors from short-circuited guards (e.g. division by zero / null access)
      }
    }
  };

  const emittedPendingLaws = new Set<string>();
  const emittedSeriesFinaleErrors = new Set<string>();
  const openSeriesObligationsMap = new Map<string, SerializedSeriesObligation>();
  const makeObligationKey = (lawId: string, bindings?: Record<string, RuntimeValue>): string => {
    if (!bindings || Object.keys(bindings).length === 0) return lawId;
    const parts = Object.entries(bindings)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${k}=${String(v)}`);
    return `${lawId}|${parts.join(",")}`;
  };

  for (let sceneIdx = 0; sceneIdx < program.scenes.length; sceneIdx++) {
    const scene = program.scenes[sceneIdx]!;
    const isIsolatedTimeline = scene.timeline !== "main";
    const timelineTag: "flashback" | "flashforward" | "recount" | undefined =
      scene.timeline === "main" ? undefined : scene.timeline;
    const isTargetScene = sceneIdx >= targetStartSceneIndex;
    const concurrentTarget =
      !isIsolatedTimeline && scene.concurrentWith
        ? scene.concurrentWith.sceneName
        : null;
    const concurrentBaseSnap =
      concurrentTarget !== null ? preSceneSnapshots.get(concurrentTarget) ?? null : null;
    const baseSnap =
      isIsolatedTimeline && scene.fromInitial
        ? initSnap
        : concurrentBaseSnap ?? prevSnap;
    const sceneInterval: SceneTimeInterval | null = !isIsolatedTimeline
      ? resolveSceneTime(scene, prevTimedInterval, sceneIntervals, diagnostics)
      : null;
    if (!isIsolatedTimeline) {
      preSceneSnapshots.set(scene.name, cloneSnapshot(baseSnap, scene.name));
    }
    const currSnap = cloneSnapshot(baseSnap, scene.name);
    if (sceneInterval) {
      currSnap.clockMinutes = sceneInterval.endMin;
    }

    // Clone monotonic latches on isolated timelines so flashback/flashforward NEVER leaks to main timeline
    const sceneFactLatches = isIsolatedTimeline
      ? new Map<string, boolean>(scene.fromInitial ? initFactLatches : mainFactLatches)
      : mainFactLatches;
    const sceneOnceLatches = isIsolatedTimeline
      ? new Map<string, boolean>(scene.fromInitial ? initOnceLatches : mainOnceLatches)
      : mainOnceLatches;
    const sceneBaseSnapshots =
      isIsolatedTimeline && scene.fromInitial ? [initSnap] : mainSnapshots;
    const activeCheckpoints = isIsolatedTimeline
      ? new Map<string, SavedCheckpoint>()
      : mainCheckpoints;
    let sceneEvalPrevSnap: Snapshot =
      isIsolatedTimeline || concurrentBaseSnap ? baseSnap : prevSnap;
    let rewoundInScene = false;
    const sceneTouchedFacts = new Set<string>();
    const sceneTouchedItems = new Set<string>();
    const sceneChangedWorldVars = new Set<string>();

    const collectOverrideItemRefs = (overrides: readonly RecentOverrideSummary[]): Set<string> => {
      const refs = new Set<string>();
      const dummyWorld = new Set<string>();
      for (const ov of overrides) {
        const lawObj = getOwn(program.lawsById, ov.lawId);
        if (!lawObj) continue;
        const idents = new Set<string>();
        collectExprRefs(lawObj.rule, idents, dummyWorld, program.predicates);
        for (const id of idents) {
          if (program.symbols.get(id)?.kind === "Item") refs.add(id);
        }
      }
      return refs;
    };

    // Evaluate newly introduced derived facts when an episode introduces new entities at sceneIdx
    if (program.entityActiveFromScene) {
      let hasNewFacts = false;
      for (const fId of program.derivedFactOrder) {
        if (getOwn(program.entityActiveFromScene.facts, fId) === sceneIdx) {
          hasNewFacts = true;
          break;
        }
      }
      if (hasNewFacts) {
        syncDerivedFactsAndDegrade(
          currSnap,
          null,
          sceneIdx,
          false,
          sceneFactLatches,
          sceneOnceLatches,
          sceneBaseSnapshots,
          sceneIdx,
        );
      }
    }

    // Apply isolated flashback/flashforward cast & location header before recording sceneStartSnap
    if (isIsolatedTimeline && scene.presentCharacters !== undefined) {
      const presentSet = new Set(scene.presentCharacters.map((c) => c.name));
      for (const [charId, ch] of Object.entries(currSnap.characters)) {
        if (!presentSet.has(charId)) {
          ch.location = null;
          for (const [itemId, it] of Object.entries(currSnap.items)) {
            if (it.owner === charId) {
              it.location = null;
              syncContainedItemLocations(itemId, null, currSnap, scene.presentSpan ?? scene.nameSpan, sceneIdx, () => {});
            }
          }
        } else if (scene.atLocation) {
          ch.location = scene.atLocation.name;
          for (const [itemId, it] of Object.entries(currSnap.items)) {
            if (it.owner === charId) {
              it.location = scene.atLocation.name;
              syncContainedItemLocations(itemId, scene.atLocation.name, currSnap, scene.atLocation.span, sceneIdx, () => {});
            }
          }
        }
      }
      syncDerivedFactsAndDegrade(
        currSnap,
        null,
        sceneIdx,
        false,
        sceneFactLatches,
        sceneOnceLatches,
        sceneBaseSnapshots,
        sceneIdx,
      );
    }

    const sceneStartSnap = cloneSnapshot(currSnap, baseSnap.sceneName);
    if (isIsolatedTimeline) {
      sceneEvalPrevSnap = sceneStartSnap;
    }
    const liveTraceCtx: TraceContext = {
      snapshots: [...sceneBaseSnapshots, currSnap],
      currentIndex: sceneBaseSnapshots.length,
      latchedOnce: sceneOnceLatches,
      activeSceneIdx: sceneIdx,
      snapshotSceneIndices: [
        ...(isIsolatedTimeline && scene.fromInitial ? [0] : mainSnapshotSceneIndices),
        sceneIdx,
      ],
    };
    const isolatedOverrides: AppliedOverrideRecord[] = [];
    const sceneAllows: SceneAllowSummary[] = [];
    const activeCharacterIds = new Set<string>();
    const sceneStepLog: string[] = [];
    const sceneActions: SceneActionSummary[] = [];
    const sceneTimelineEvents: {
      kind: "action" | "dialogue";
      actorId: string | null;
      personaId: string | null;
      text: string;
    }[] = [];

    const sceneOverrides = new Map<string, SceneOverrideEntry>();
    sceneOverridesByScene.push(sceneOverrides);
    const pendingDialogues: PendingDialogueDraft[] = [];
    const sceneDialogueHistory: { speakerId: string; personaId: string | null; text: string }[] = [];
    const sceneAuditItems: AuditItem[] = [];

    const syncSceneFacts = (stmtSpan: Span | null, degrade = true): void => {
      syncDerivedFactsAndDegrade(
        currSnap,
        stmtSpan,
        sceneIdx,
        degrade,
        sceneFactLatches,
        sceneOnceLatches,
        sceneBaseSnapshots,
        sceneIdx,
      );
    };

    const resolveSceneActor = (
      ident: IdentNode,
      stmtSpan: Span,
      verb: "action" | "set" | "broadcast" | "destroy",
    ): { actorId: string; activePersona: string | null; displayName: string } | null => {
      const sym = program.symbols.get(ident.name);
      let actorId = ident.name;
      let activePersona: string | null = null;
      if (sym?.kind === "Persona") {
        const pMeta = getOwn(program.personas, sym.name);
        if (!pMeta) return null;
        actorId = pMeta.character;
        activePersona = pMeta.id;
        const ownerState = getOwn(currSnap.characters, actorId);
        if (!ownerState) return null;
        if (!ownerState.alive) {
          diagnostics.push({
            code: "DeadActorError",
            severity: "error",
            message: `Dead character '${actorId}' (persona '${pMeta.id}') cannot perform '${verb}' in scene "${scene.name}".`,
            span: stmtSpan,
          });
          return null;
        }
        if (ownerState.persona !== pMeta.id) {
          diagnostics.push({
            code: "InactivePersonaError",
            severity: "error",
            message: `Persona '${pMeta.id}' is not active for '${actorId}' in scene "${scene.name}".`,
            span: stmtSpan,
            hint: `Use \`assume ${actorId} as ${pMeta.id}\` before referencing '${pMeta.id}'.`,
          });
          return null;
        }
      } else {
        const state = getOwn(currSnap.characters, actorId);
        if (!state) return null;
        if (state.persona !== null) {
          diagnostics.push({
            code: "MaskedActorError",
            severity: "error",
            message: `Character '${actorId}' is currently masked as persona '${state.persona}' in scene "${scene.name}".`,
            span: stmtSpan,
            hint: `Use persona '${state.persona}' while masked, or \`unmask ${actorId}\` first.`,
          });
          return null;
        }
        if (!state.alive) {
          diagnostics.push({
            code: "DeadActorError",
            severity: "error",
            message: `Dead character '${actorId}' cannot perform '${verb}' in scene "${scene.name}".`,
            span: stmtSpan,
            hint: "Check where this character died earlier in the timeline, or keep them alive before this statement.",
          });
          return null;
        }
      }
      activeCharacterIds.add(actorId);
      return {
        actorId,
        activePersona,
        displayName: activePersona ?? actorId,
      };
    };

    // Pre-collect `allow` justifications (NEVER blind-skip; always sent to Gemini for grounding check)
    for (const stmt of scene.statements) {
      if (stmt.kind === "AllowStmt") {
        sceneAllows.push({
          category: stmt.category.name as SceneAllowSummary["category"],
          reason: stmt.reason,
        });
      }
    }
    const oocAllows = sceneAllows.filter((a) => a.category === "ooc");

    // Travinha #2: Pre-collect all overrides in this scene BEFORE executing statements
    const sceneHasRewind = scene.statements.some((s) => s.kind === "RewindStmt");
    for (const stmt of scene.statements) {
      if (stmt.kind !== "OverrideStmt") continue;
      const lawId = stmt.law.name;
      const permInfo = permanentlyOverridden.get(lawId);
      if (permInfo && !sceneHasRewind) {
        if (isTargetScene) {
          diagnostics.push({
            code: "RedundantOverride",
            severity: "warning",
            message: `Redundant override for law '${lawId}' in scene "${scene.name}" (already permanently overridden in scene "${permInfo.sceneName}").`,
            span: stmt.span,
            related: [
              {
                message: `Permanent override declared in scene "${permInfo.sceneName}" here.`,
                span: permInfo.stmt.span,
              },
            ],
          });
        }
        sceneOverrides.set(lawId, { stmt, used: false, redundant: true, auditWarned: false });
        continue;
      }

      const existing = sceneOverrides.get(lawId);
      if (existing) {
        if (isTargetScene) {
          diagnostics.push({
            code: "DuplicateOverride",
            severity: "warning",
            message: `Duplicate override for law '${lawId}' in scene "${scene.name}". Keeping the first one.`,
            span: stmt.span,
            related: [
              {
                message: `First override for '${lawId}' in this scene is here.`,
                span: existing.stmt.span,
              },
            ],
          });
        }
        continue;
      }

      sceneOverrides.set(lawId, { stmt, used: false, redundant: false, auditWarned: false });
    }

    const makeInlineOverrideEntry = (
      lawId: "PhysicalTransfer" | "NoTelepathicKnowledge",
      inlineOv: InlineOverrideNode,
    ): SceneOverrideEntry => ({
      stmt: {
        kind: "OverrideStmt",
        permanent: false,
        law: { name: lawId, span: inlineOv.span },
        reason: inlineOv.reason,
        reasonSpan: inlineOv.reasonSpan,
        span: inlineOv.span,
      },
      used: false,
      redundant: false,
      auditWarned: false,
    });

    const recordOverrideUse = (
      ov: { stmt: OverrideStmt; used: boolean; redundant: boolean; auditWarned: boolean },
      lawMeta: { id: string; ruleSource: string; description: string; span?: Span },
      beforeSnap: Snapshot,
      afterSnap: Snapshot,
      ruleStateValues: RuleStateValue[],
      effectiveOffset: number,
    ): void => {
      ov.used = true;
      if (isTargetScene && !ov.auditWarned) {
        ov.auditWarned = true;
        diagnostics.push({
          code: "OverrideAuditPending",
          severity: "warning",
          message: `Law '${lawMeta.id}' was ${ov.stmt.permanent ? "permanently overridden" : "overridden"} in scene "${scene.name}" and is pending semantic audit.`,
          span: ov.stmt.span,
          ...(lawMeta.span
            ? {
                related: [
                  {
                    message: `Law '${lawMeta.id}' is defined here: ${lawMeta.ruleSource}`,
                    span: lawMeta.span,
                  },
                ],
              }
            : {}),
          hint: `Reason: "${ov.stmt.reason}". Run \`kanon audit <file.kn> --dry-run\` to inspect the audit payload.`,
        });
      }

      if (!isIsolatedTimeline && ov.stmt.permanent && !permanentlyOverridden.has(lawMeta.id)) {
        permanentlyOverridden.set(lawMeta.id, { sceneName: scene.name, stmt: ov.stmt });
      }

      const ovRecord: AppliedOverrideRecord = {
        summary: {
          scene: scene.name,
          lawId: lawMeta.id,
          permanent: ov.stmt.permanent,
          reason: ov.stmt.reason,
        },
        sceneIndex: sceneIdx,
        effectiveOffset,
      };
      if (isIsolatedTimeline) {
        isolatedOverrides.push(ovRecord);
      } else {
        appliedOverrideRecords.push(ovRecord);
      }

      if (!isTargetScene) {
        return;
      }

      const beforeCopy = cloneSnapshot(beforeSnap, beforeSnap.sceneName);
      const afterCopy = cloneSnapshot(afterSnap, afterSnap.sceneName);
      const stateDiff = computeSnapshotDiff(beforeCopy, afterCopy);
      const totalFactsCount = Object.keys(program.facts).length;
      const totalWorldCount = Object.keys(afterCopy.world).length;
      const useScoped = shouldScopeAudit(
        totalFactsCount,
        totalWorldCount,
        Object.keys(afterCopy.items).length,
      );
      const participantContext = collectOverrideParticipants(
        stateDiff,
        ruleStateValues,
        afterCopy,
      );
      let liveFacts: { id: string; truth: boolean; description: string }[];
      if (useScoped) {
        const tier1 = new Set<string>(sceneTouchedFacts);
        const lawObj = getOwn(program.lawsById, lawMeta.id);
        const ruleRefs = new Set<string>();
        const ruleWorldRefs = new Set<string>();
        if (lawObj) collectExprRefs(lawObj.rule, ruleRefs, ruleWorldRefs, program.predicates);
        for (const r of ruleRefs) {
          if (hasOwn(program.facts, r)) tier1.add(r);
        }
        for (const ch of stateDiff) {
          const fm = /^facts\.([^.[]+)/.exec(ch.path);
          if (fm) tier1.add(fm[1]!);
          const km = /\.knowledge\[([^\]]+)\]/.exec(ch.path);
          if (km) tier1.add(km[1]!);
        }
        const ctxChars = participantContext.map((p) => p.id);
        const sceneEntities = new Set<string>(ctxChars);
        for (const r of ruleRefs) sceneEntities.add(r);
        const activeFactIds = program.entityActiveFromScene
          ? new Set(
              Object.keys(program.facts).filter((id) =>
                isEntityActiveAtScene(program, "facts", id, sceneIdx),
              ),
            )
          : undefined;
        liveFacts = selectRelevantFacts({
          facts: program.facts,
          factTruths: afterCopy.factTruths,
          tier1Ids: tier1,
          narrativeTexts: [
            ov.stmt.reason,
            lawMeta.description,
            lawMeta.ruleSource,
            ...participantContext.flatMap((p) => [p.bio, p.arc ?? "", p.goal ?? ""]),
          ],
          contextCharIds: ctxChars,
          characters: afterCopy.characters,
          sceneEntityIds: sceneEntities,
          sceneWorldVars: ruleWorldRefs,
          predicates: program.predicates,
          ...(activeFactIds ? { allowedFactIds: activeFactIds } : {}),
          maxFacts: maxAuditFacts,
        });
      } else {
        const activeFactIds = program.entityActiveFromScene
          ? new Set(
              Object.keys(program.facts).filter((id) =>
                isEntityActiveAtScene(program, "facts", id, sceneIdx),
              ),
            )
          : undefined;
        liveFacts = summarizeFacts(program.facts, afterCopy.factTruths, activeFactIds);
      }

      const ovId = computeAuditItemId(
        "override",
        {
          scene: scene.name,
          ...(timelineTag ? { timeline: timelineTag } : {}),
          lawId: lawMeta.id,
          permanent: ov.stmt.permanent,
          lawRule: lawMeta.ruleSource,
          lawDescription: lawMeta.description,
          reason: ov.stmt.reason,
          stateDiff,
          ruleStateValues,
          ...(participantContext.length > 0 ? { participantContext } : {}),
          relevantFacts: liveFacts,
        },
        occurrenceCounts,
      );

      const ovItem: AuditOverrideItem = {
        id: ovId,
        kind: "override",
        scene: scene.name,
        ...(timelineTag ? { timeline: timelineTag } : {}),
        permanent: ov.stmt.permanent,
        lawId: lawMeta.id,
        lawRule: lawMeta.ruleSource,
        lawDescription: lawMeta.description,
        reason: ov.stmt.reason,
        span: ov.stmt.span,
        stateDiff,
        ruleStateValues,
        ...(participantContext.length > 0 ? { participantContext } : {}),
        beforeSnapshot: beforeCopy,
        afterSnapshot: afterCopy,
        relevantFacts: liveFacts,
        ...(useScoped ? { scoped: true } : {}),
        suggestedPrompt: buildOverridePrompt({
          scene: scene.name,
          ...(timelineTag ? { timeline: timelineTag } : {}),
          permanent: ov.stmt.permanent,
          lawId: lawMeta.id,
          lawRule: lawMeta.ruleSource,
          lawDescription: lawMeta.description,
          reason: ov.stmt.reason,
          stateDiff,
          ruleStateValues,
          ...(participantContext.length > 0 ? { participantContext } : {}),
          beforeSnapshot: beforeCopy,
          afterSnapshot: afterCopy,
          relevantFacts: liveFacts,
          ...(useScoped ? { scoped: true } : {}),
        }),
      };
      sceneAuditItems.push(ovItem);
    };

    const hasOverriddenActiveStepLaws = (): boolean =>
      program.laws.some(
        (l) =>
          l.scope === "step" &&
          sceneIdx >= getLawStartScene(l.id) &&
          !permanentlyOverridden.has(l.id) &&
          sceneOverrides.has(l.id),
      );

    const hasActiveStepLawsWithPrev = (): boolean =>
      program.laws.some(
        (l) =>
          l.scope === "step" &&
          sceneIdx >= getLawStartScene(l.id) &&
          !permanentlyOverridden.has(l.id) &&
          exprUsesPrev(l.rule),
      );

    const needsStepSnapshot = (): boolean =>
      hasOverriddenActiveStepLaws() || hasActiveStepLawsWithPrev();

    const collectAttachedFollowers = (rootIds: ReadonlySet<string>): string[] => {
      const visited = new Set<string>(rootIds);
      const queue: string[] = [...rootIds];
      const followers: string[] = [];
      while (queue.length > 0) {
        const hostId = queue.shift()!;
        for (const [childId, child] of Object.entries(currSnap.characters)) {
          if (child.attached_to === hostId && !visited.has(childId)) {
            visited.add(childId);
            followers.push(childId);
            queue.push(childId);
          }
        }
      }
      return followers;
    };

    const resolveCharIdOrPersona = (
      ident: IdentNode,
      stmtSpan: Span,
      verb: "observe" | "attach" | "detach",
    ): { charId: string; personaId: string | null; displayName: string } | null => {
      const sym = program.symbols.get(ident.name);
      if (sym?.kind === "Persona") {
        const pMeta = getOwn(program.personas, sym.name);
        if (!pMeta) return null;
        const ownerState = getOwn(currSnap.characters, pMeta.character);
        if (!ownerState) return null;
        if (verb === "observe" && ownerState.persona !== pMeta.id) {
          diagnostics.push({
            code: "InactivePersonaError",
            severity: "error",
            message: `Persona '${pMeta.id}' is not active for '${pMeta.character}' in scene "${scene.name}".`,
            span: stmtSpan,
            hint: `Use \`assume ${pMeta.character} as ${pMeta.id}\` before referencing '${pMeta.id}'.`,
          });
          return null;
        }
        return { charId: pMeta.character, personaId: pMeta.id, displayName: pMeta.id };
      }
      const ch = getOwn(currSnap.characters, ident.name);
      if (!ch) return null;
      return { charId: ident.name, personaId: null, displayName: ch.persona ?? ident.name };
    };

    const isAncestorAttached = (possibleAncestorId: string, charId: string): boolean => {
      const visited = new Set<string>();
      let cur: string | null = charId;
      while (cur !== null && !visited.has(cur)) {
        visited.add(cur);
        const ch: Snapshot["characters"][string] | undefined = getOwn(currSnap.characters, cur);
        if (!ch || !ch.attached_to) return false;
        if (ch.attached_to === possibleAncestorId) return true;
        cur = ch.attached_to;
      }
      return false;
    };

    const moveCharAndOwnedItems = (charId: string, newLoc: string | null, stmtSpan: Span): void => {
      const ch = getOwn(currSnap.characters, charId);
      if (!ch) return;
      activeCharacterIds.add(charId);
      ch.location = newLoc;
      recordBlame(`characters.${charId}.location`, stmtSpan, sceneIdx);
      for (const [itemId, it] of Object.entries(currSnap.items)) {
        if (it.owner === charId && !it.destroyed) {
          it.location = newLoc;
          recordBlame(`items.${itemId}.location`, stmtSpan, sceneIdx);
          syncContainedItemLocations(itemId, newLoc, currSnap, stmtSpan, sceneIdx, recordBlame);
        }
      }
    };

    const moveCharactersWithAttachments = (
      charIds: string[],
      newLoc: string | null,
      stmtSpan: Span,
    ): { moved: string[]; followers: string[]; blocked: boolean } => {
      const explicitSet = new Set(charIds);
      const validRoots: string[] = [];
      let blocked = false;
      for (const cId of charIds) {
        const ch = getOwn(currSnap.characters, cId);
        if (!ch) continue;
        if (ch.attached_to) {
          const hostId = ch.attached_to;
          const hostState = getOwn(currSnap.characters, hostId);
          // Allowed iff host is moving together in the same command OR destination already equals host's location
          if (!explicitSet.has(hostId) && hostState && hostState.location !== newLoc) {
            diagnostics.push({
              code: "AttachedCharacterMoveError",
              severity: "error",
              message: `Character '${cId}' is attached to '${hostId}' and cannot move independently to '${newLoc ?? "null"}' in scene "${scene.name}".`,
              span: stmtSpan,
              hint: `Call \`detach ${cId}\` before moving '${cId}', or move '${hostId}' (or both \`[${hostId}, ${cId}]\`) instead.`,
            });
            blocked = true;
            continue;
          }
        }
        validRoots.push(cId);
      }
      if (validRoots.length === 0) {
        return { moved: [], followers: [], blocked };
      }
      const rootSet = new Set(validRoots);
      const followers = collectAttachedFollowers(rootSet);
      const movedLabels: string[] = [];
      for (const cId of validRoots) {
        moveCharAndOwnedItems(cId, newLoc, stmtSpan);
        const ch = getOwn(currSnap.characters, cId);
        movedLabels.push(ch?.persona ?? cId);
      }
      const followerLabels: string[] = [];
      for (const fId of followers) {
        moveCharAndOwnedItems(fId, newLoc, stmtSpan);
        const ch = getOwn(currSnap.characters, fId);
        followerLabels.push(ch?.persona ?? fId);
      }
      return { moved: movedLabels, followers: followerLabels, blocked };
    };

    const unmaskViolatedLaws = new Set<string>();
    const checkUnmaskLaws = (charId: string, stmtSpan: Span, beforeStep: Snapshot): void => {
      for (const law of program.laws) {
        if (
          law.scope !== "scene" ||
          sceneIdx < getLawStartScene(law.id) ||
          permanentlyOverridden.has(law.id) ||
          !exprUsesPrevPersona(law.rule, charId)
        ) {
          continue;
        }
        const tracker = vacuityTrackers.get(law.id)!;
        const evalCtx: TraceContext = {
          snapshots: [beforeStep, currSnap],
          currentIndex: 1,
          latchedOnce: sceneOnceLatches,
          activeSceneIdx: sceneIdx,
        };
        let holds: boolean;
        try {
          holds = Boolean(
            evaluateExpr(law.rule, program, beforeStep, currSnap, undefined, tracker, evalCtx),
          );
        } catch (err) {
          if (err instanceof EvalRuntimeError) {
            continue;
          }
          throw err;
        }
        if (holds) continue;
        const explanation = explainFailure(law.rule, program, beforeStep, currSnap, undefined, evalCtx);
        if (law.isAxiom) {
          unmaskViolatedLaws.add(law.id);
          diagnostics.push({
            code: "AxiomViolationError",
            severity: "error",
            message: `Scene "${scene.name}" violates axiom '${law.id}' at unmask of '${charId}': ${law.ruleSource}`,
            span: stmtSpan,
            related: [
              {
                message: `Axiom '${law.id}' is defined here${law.description ? `: ${law.description}` : "."}`,
                span: law.span,
              },
            ],
            ...(Object.keys(explanation.counterexample).length > 0
              ? { counterexample: explanation.counterexample }
              : {}),
            ...(explanation.trace.length > 0 ? { trace: explanation.trace } : {}),
            hint: `Axioms cannot be overridden. Move '${charId}' to a safe location before \`unmask ${charId}\`.`,
          });
        } else {
          const ov = sceneOverrides.get(law.id);
          if (!ov) {
            unmaskViolatedLaws.add(law.id);
            diagnostics.push({
              code: "LawViolationError",
              severity: "error",
              message: `Scene "${scene.name}" violates law '${law.id}' at unmask of '${charId}': ${law.ruleSource}`,
              span: stmtSpan,
              related: [
                {
                  message: `Law '${law.id}' is defined here${law.description ? `: ${law.description}` : "."}`,
                  span: law.span,
                },
              ],
              ...(Object.keys(explanation.counterexample).length > 0
                ? { counterexample: explanation.counterexample }
                : {}),
              ...(explanation.trace.length > 0 ? { trace: explanation.trace } : {}),
              hint: `Move '${charId}' to an isolated location before \`unmask ${charId}\`, or add \`override ${law.id} because "..."\`.`,
            });
          } else if (!ov.used) {
            const ruleStateValues = collectRuleStateValues(law.rule, program, beforeStep, currSnap);
            recordOverrideUse(ov, law, beforeStep, currSnap, ruleStateValues, stmtSpan.start.offset);
          }
        }
      }
    };

    const checkStepLaws = (stmtSpan: Span, beforeStep: Snapshot): void => {
      for (const law of program.laws) {
        if (
          law.scope !== "step" ||
          sceneIdx < getLawStartScene(law.id) ||
          permanentlyOverridden.has(law.id)
        ) {
          continue;
        }
        const tracker = vacuityTrackers.get(law.id)!;
        tracker.evaluatedCount += 1;
        let holds: boolean;
        try {
          holds = Boolean(
            evaluateExpr(law.rule, program, beforeStep, currSnap, undefined, tracker, {
              snapshots: [beforeStep, currSnap],
              currentIndex: 1,
              latchedOnce: sceneOnceLatches,
              activeSceneIdx: sceneIdx,
            }),
          );
        } catch (err) {
          if (err instanceof EvalRuntimeError) {
            diagnostics.push({
              code: err.code,
              severity: "error",
              message: `Runtime error while evaluating ${law.isAxiom ? "axiom" : "law"} '${law.id}' in scene "${scene.name}": ${err.message}`,
              span: err.span,
              related: [{ message: `${law.isAxiom ? "Axiom" : "Law"} '${law.id}' is defined here.`, span: law.span }],
              ...(err.hint ? { hint: err.hint } : {}),
            });
            continue;
          }
          throw err;
        }
        if (holds) continue;

        const explanation = explainFailure(law.rule, program, beforeStep, currSnap, undefined, {
          snapshots: [beforeStep, currSnap],
          currentIndex: 1,
          latchedOnce: sceneOnceLatches,
          activeSceneIdx: sceneIdx,
        });
        const kindLabel = law.isAxiom ? "axiom" : "law";
        if (law.isAxiom) {
          diagnostics.push({
            code: "AxiomViolationError",
            severity: "error",
            message: `Scene "${scene.name}" violates axiom '${law.id}' (scope = step): ${law.ruleSource}`,
            span: stmtSpan,
            related: [
              {
                message: `Axiom '${law.id}' is defined here${law.description ? `: ${law.description}` : "."}`,
                span: law.span,
              },
            ],
            ...(Object.keys(explanation.counterexample).length > 0
              ? { counterexample: explanation.counterexample }
              : {}),
            ...(explanation.trace.length > 0 ? { trace: explanation.trace } : {}),
            hint: `Axioms cannot be overridden. Fix this state mutation in "${scene.name}".`,
          });
        } else {
          if (unmaskViolatedLaws.has(law.id)) continue;
          const ov = sceneOverrides.get(law.id);
          if (!ov) {
            diagnostics.push({
              code: "LawViolationError",
              severity: "error",
              message: `Scene "${scene.name}" violates ${kindLabel} '${law.id}' (scope = step): ${law.ruleSource}`,
              span: stmtSpan,
              related: [
                {
                  message: `Law '${law.id}' is defined here${law.description ? `: ${law.description}` : "."}`,
                  span: law.span,
                },
              ],
              ...(Object.keys(explanation.counterexample).length > 0
                ? { counterexample: explanation.counterexample }
                : {}),
              ...(explanation.trace.length > 0 ? { trace: explanation.trace } : {}),
              hint: `Fix the state mutation in "${scene.name}", or add \`override ${law.id} because "..."\`.`,
            });
          } else if (!ov.used) {
            const ruleStateValues = collectRuleStateValues(law.rule, program, beforeStep, currSnap);
            recordOverrideUse(ov, law, beforeStep, currSnap, ruleStateValues, stmtSpan.start.offset);
          }
        }
      }
    };

    // Execute scene statements in order
      const stmtCtx: StmtExecContext = {
        program,
        diagnostics,
        scene,
        sceneIdx,
        isIsolatedTimeline,
        timelineTag,
        isTargetScene,
        blameMap,
        initSnap,
        prevSnap,
        currSnap,
        liveTraceCtx,
        sceneBaseSnapshots,
        sceneFactLatches,
        sceneOnceLatches,
        mainSnapshots,
        mainSnapshotSceneIndices,
        mainSceneEntries,
        activeCheckpoints,
        permanentlyOverridden,
        appliedOverrideRecords,
        isolatedOverrides,
        sceneOverrides,
        sceneAllows,
        activeCharacterIds,
        sceneTouchedFacts,
        sceneTouchedItems,
        sceneChangedWorldVars,
        sceneStepLog,
        sceneActions,
        sceneTimelineEvents,
        pendingDialogues,
        sceneDialogueHistory,
        unmaskViolatedLaws,
        getRewoundInScene: () => rewoundInScene,
        setRewoundInScene: (val) => {
          rewoundInScene = val;
        },
        getSceneEvalPrevSnap: () => sceneEvalPrevSnap,
        setSceneEvalPrevSnap: (snap) => {
          sceneEvalPrevSnap = snap;
        },
        recordBlame,
        syncSceneFacts,
        resolveSceneActor,
        makeInlineOverrideEntry,
        recordOverrideUse,
        needsStepSnapshot,
        resolveCharIdOrPersona,
        isAncestorAttached,
        moveCharactersWithAttachments,
        checkUnmaskLaws,
        checkStepLaws,
        openSetups,
        paidOffSetups,
        relationHistory,
        recordRelationChange,
      };
      for (let stmtIdx = 0; stmtIdx < scene.statements.length; stmtIdx++) {
        const stmt = scene.statements[stmtIdx]!;
        const snapBeforeStmt =
          recordSteps && isTargetScene ? cloneSnapshot(currSnap, scene.name) : null;
        switch (stmt.kind) {
          case "LearnStmt":
            executeLearnStmt(stmtCtx, stmt);
            break;
          case "InferStmt":
            executeInferStmt(stmtCtx, stmt);
            break;
          case "DeceiveStmt":
            executeDeceiveStmt(stmtCtx, stmt);
            break;
          case "ObserveStmt":
            executeObserveStmt(stmtCtx, stmt);
            break;
          case "ForgetStmt":
            executeForgetStmt(stmtCtx, stmt);
            break;
          case "BroadcastStmt":
            executeBroadcastStmt(stmtCtx, stmt);
            break;
          default:
            executeCoreStmt(stmtCtx, stmt);
            break;
        }
        if (snapBeforeStmt !== null) {
          stepTrace.push({
            sceneName: scene.name,
            sceneIndex: sceneIdx,
            stmtIndex: stmtIdx,
            stmtKind: stmt.kind,
            span: stmt.span,
            snapshotBefore: snapBeforeStmt,
            snapshotAfter: cloneSnapshot(currSnap, scene.name),
          });
        }
      }

    // End of scene: check every active non-future `scope = scene` / `scope = series` law/axiom.
    // On isolated flashback/flashforward timelines, skip `prev.*` transition laws (check state invariants only).
    for (const law of program.laws) {
      if (
        law.scope === "step" ||
        sceneIdx < getLawStartScene(law.id) ||
        permanentlyOverridden.has(law.id) ||
        exprUsesFuture(law.rule) ||
        (isIsolatedTimeline && exprUsesPrev(law.rule))
      ) {
        continue;
      }

      const evalPrevSnap = isIsolatedTimeline || rewoundInScene || concurrentBaseSnap ? sceneEvalPrevSnap : prevSnap;
      const tracker = vacuityTrackers.get(law.id)!;
      tracker.evaluatedCount += 1;

      let holds: boolean;
      try {
        holds = Boolean(
          evaluateExpr(law.rule, program, evalPrevSnap, currSnap, undefined, tracker, liveTraceCtx),
        );
      } catch (err) {
        if (err instanceof EvalRuntimeError) {
          diagnostics.push({
            code: err.code,
            severity: "error",
            message: `Runtime error while evaluating ${law.isAxiom ? "axiom" : "law"} '${law.id}' in scene "${scene.name}": ${err.message}`,
            span: err.span,
            related: [{ message: `${law.isAxiom ? "Axiom" : "Law"} '${law.id}' is defined here.`, span: law.span }],
            ...(err.hint ? { hint: err.hint } : {}),
          });
          continue;
        }
        throw err;
      }

      if (!holds) {
        const explanation = explainFailure(law.rule, program, evalPrevSnap, currSnap, undefined, liveTraceCtx);
        const primarySpan = resolveBlameSpan(
          explanation.touchedPaths,
          sceneIdx,
          scene.nameSpan,
        );
        if (law.isAxiom) {
          diagnostics.push({
            code: "AxiomViolationError",
            severity: "error",
            message: `Scene "${scene.name}" violates axiom '${law.id}': ${law.ruleSource}`,
            span: primarySpan,
            related: [
              {
                message: `Axiom '${law.id}' is defined here${law.description ? `: ${law.description}` : "."}`,
                span: law.span,
              },
            ],
            ...(Object.keys(explanation.counterexample).length > 0
              ? { counterexample: explanation.counterexample }
              : {}),
            ...(explanation.trace.length > 0 ? { trace: explanation.trace } : {}),
            hint: `Axioms are irrevocable and cannot be overridden. Fix the state transition in "${scene.name}".`,
          });
        } else {
          if (unmaskViolatedLaws.has(law.id)) continue;
          const ov = sceneOverrides.get(law.id);
          if (!ov) {
            diagnostics.push({
              code: "LawViolationError",
              severity: "error",
              message: `Scene "${scene.name}" violates law '${law.id}': ${law.ruleSource}`,
              span: primarySpan,
              related: [
                {
                  message: `Law '${law.id}' is defined here${law.description ? `: ${law.description}` : "."}`,
                  span: law.span,
                },
              ],
              ...(Object.keys(explanation.counterexample).length > 0
                ? { counterexample: explanation.counterexample }
                : {}),
              ...(explanation.trace.length > 0 ? { trace: explanation.trace } : {}),
              hint: `Fix the state transition in "${scene.name}", or add \`override ${law.id} because "..."\` (or \`override permanent ${law.id} because "..."\`) to flag it for semantic audit.`,
            });
          } else {
            const ruleStateValues = collectRuleStateValues(law.rule, program, evalPrevSnap, currSnap);
            recordOverrideUse(ov, law, evalPrevSnap, currSnap, ruleStateValues, primarySpan.start.offset);
          }
        }
      }
    }

    const prevMainSceneIdx =
      mainSceneEntries.length > 0 ? mainSceneEntries[mainSceneEntries.length - 1]!.sceneIdx : -1;
    // Finalize pending dialogue audit items using short-window override visibility + optional deterministic relevance scoping.
    const totalFactsInProg = Object.keys(program.facts).length;
    const totalWorldInProg = Object.keys(currSnap.world).length;
    const totalItemsInProg = Object.keys(currSnap.items).length;
    const useScopedDialogue = shouldScopeAudit(totalFactsInProg, totalWorldInProg, totalItemsInProg);
    const activeFactIdsForScene = program.entityActiveFromScene
      ? new Set(
          Object.keys(program.facts).filter((id) =>
            isEntityActiveAtScene(program, "facts", id, sceneIdx),
          ),
        )
      : undefined;

    for (const draft of pendingDialogues) {
      const recentOverrides: RecentOverrideSummary[] = [
        ...appliedOverrideRecords.filter((rec) => {
          if (isIsolatedTimeline) {
            return rec.summary.permanent;
          }
          if (rec.sceneIndex < sceneIdx) {
            return rec.summary.permanent || rec.sceneIndex === prevMainSceneIdx;
          }
          return rec.sceneIndex === sceneIdx && rec.effectiveOffset <= draft.span.start.offset;
        }),
        ...isolatedOverrides.filter((rec) => rec.effectiveOffset <= draft.span.start.offset),
      ].map((rec) => rec.summary);

      const narrativeTexts = [
        draft.text,
        draft.meta.bio,
        draft.activePersonaBio ?? "",
        draft.speakerStateSnapshot.arc ?? "",
        draft.speakerStateSnapshot.goal ?? "",
        ...draft.sceneDialogueHistory.map((d) => d.text),
        ...(draft.sceneEvents?.map((e) => e.text) ?? []),
        ...recentOverrides.map((o) => o.reason),
        ...oocAllows.map((a) => a.reason),
      ];

      let scopedFacts: { id: string; truth: boolean; description: string }[];
      let scopedWorldState: Record<string, RuntimeValue>;
      let scopedSpeakerKnowledge: Record<string, EpistemicState>;
      let scopedItemOwnership: Record<string, string | null>;
      let scopedItemStates: Record<string, Record<string, RuntimeValue>>;

      if (useScopedDialogue) {
        const candidateItemIds = Object.keys(draft.itemOwnership);
        const overrideItemRefs = collectOverrideItemRefs(recentOverrides);
        const prelimItems = selectRelevantItems({
          candidateItemIds,
          itemMeta: program.itemMeta,
          sceneTouchedItems,
          extraTier1Items: overrideItemRefs,
          narrativeTexts,
          itemsSnapshot: draft.itemsAtLine,
        });
        const effectiveTier1 = new Set<string>(draft.tier1FactIds);
        for (const itemId of prelimItems) {
          const iMeta = getOwn(program.itemMeta, itemId);
          if (iMeta && typeof iMeta.secret === "string") {
            effectiveTier1.add(iMeta.secret);
          }
        }
        const sceneEntities = new Set<string>([
          draft.meta.id,
          ...draft.presentRawIds,
          ...prelimItems,
        ]);
        if (draft.speakerStateSnapshot.location) {
          sceneEntities.add(draft.speakerStateSnapshot.location);
        }
        if (draft.activePersona) sceneEntities.add(draft.activePersona);
        scopedFacts = selectRelevantFacts({
          facts: program.facts,
          factTruths: draft.factTruthsAtLine,
          tier1Ids: effectiveTier1,
          narrativeTexts,
          contextCharIds: [draft.meta.id, ...draft.presentRawIds],
          characters: draft.charactersAtLine,
          sceneEntityIds: sceneEntities,
          sceneWorldVars: sceneChangedWorldVars,
          predicates: program.predicates,
          ...(activeFactIdsForScene ? { allowedFactIds: activeFactIdsForScene } : {}),
          maxFacts: maxAuditFacts,
        });
        const finalItems = selectRelevantItems({
          candidateItemIds,
          itemMeta: program.itemMeta,
          sceneTouchedItems,
          extraTier1Items: overrideItemRefs,
          includedFacts: scopedFacts,
          facts: program.facts,
          predicates: program.predicates,
          narrativeTexts,
          itemsSnapshot: draft.itemsAtLine,
        });
        scopedItemOwnership = {};
        scopedItemStates = {};
        for (const itemId of finalItems) {
          setOwn(scopedItemOwnership, itemId, getOwn(draft.itemOwnership, itemId) ?? null);
          const st = getOwn(draft.itemStates, itemId);
          if (st) setOwn(scopedItemStates, itemId, st);
        }
        scopedWorldState = selectRelevantWorldVars({
          world: draft.worldState,
          changedVars: sceneChangedWorldVars,
          includedFacts: scopedFacts,
          facts: program.facts,
          narrativeTexts,
          predicates: program.predicates,
        });
        scopedSpeakerKnowledge = {};
        for (const sf of scopedFacts) {
          const kVal = getOwn(draft.speakerKnowledgeFull, sf.id);
          if (kVal && kVal !== "Unaware") {
            setOwn(scopedSpeakerKnowledge, sf.id, kVal);
          }
        }
      } else {
        scopedFacts = summarizeFacts(program.facts, draft.factTruthsAtLine, activeFactIdsForScene);
        scopedWorldState = draft.worldState;
        scopedSpeakerKnowledge = draft.speakerKnowledgeFull;
        scopedItemOwnership = draft.itemOwnership;
        scopedItemStates = draft.itemStates;
      }

      const relevantFacts = scopedFacts.map((f) => ({
        ...f,
        speakerKnowledge: (getOwn(draft.speakerKnowledgeFull, f.id) ?? "Unaware") as EpistemicState,
      }));
      const finalSpeakerState: AuditDialogueItem["speaker"] = {
        ...draft.speakerStateSnapshot,
        knowledge: scopedSpeakerKnowledge,
      };

      const hasDraftItemStates = Object.keys(scopedItemStates).length > 0;

      // Deepened Layer 2 context: 2nd-order beliefs, relations (+ lastChange), factions, resources (mask-safe)
      const speakerId = draft.meta.id;
      const speakerCharAtLine = getOwn(draft.charactersAtLine, speakerId);
      const allowedFactIdSet = new Set(relevantFacts.map((f) => f.id));
      const relevantTargetIds = new Set<string>(draft.presentRawIds);
      for (const chId of Object.keys(draft.charactersAtLine)) {
        if (chId === speakerId) continue;
        const cState = getOwn(draft.charactersAtLine, chId);
        if (!cState) continue;
        const display = formatCharacterForObserver(
          chId,
          cState.persona,
          speakerId,
          draft.speakerKnowledgeFull,
          program,
        );
        if (
          draft.nearbyCharacters.includes(chId) ||
          draft.nearbyCharacters.includes(display) ||
          draft.monitoredCharacters.includes(chId) ||
          draft.monitoredCharacters.includes(display) ||
          draft.text.toLowerCase().includes(chId.toLowerCase()) ||
          (cState.persona !== null && draft.text.toLowerCase().includes(cState.persona.toLowerCase()))
        ) {
          relevantTargetIds.add(chId);
        }
      }

      const speakerBeliefs: Record<string, Record<string, EpistemicState>> = {};
      if (speakerCharAtLine?.beliefs) {
        for (const [tId, fMap] of Object.entries(speakerCharAtLine.beliefs)) {
          if (!relevantTargetIds.has(tId)) continue;
          const tState = getOwn(draft.charactersAtLine, tId);
          if (!tState) continue;
          const filteredMap: Record<string, EpistemicState> = {};
          for (const [fId, st] of Object.entries(fMap)) {
            if (st !== "Unaware" && allowedFactIdSet.has(fId)) {
              setOwn(filteredMap, fId, st);
            }
          }
          if (Object.keys(filteredMap).length > 0) {
            const safeDisplay = formatCharacterForObserver(
              tId,
              tState.persona,
              speakerId,
              draft.speakerKnowledgeFull,
              program,
            );
            setOwn(speakerBeliefs, safeDisplay, filteredMap);
          }
        }
      }
      const hasSpeakerBeliefs = Object.keys(speakerBeliefs).length > 0;

      const relevantRelations: RelationContextEntry[] = [];
      const relsSnap = draft.relationsAtLine ?? currSnap.relations;
      for (const relInfo of Object.values(program.relations)) {
        const relMap = relsSnap ? getOwn(relsSnap, relInfo.id) : undefined;
        for (const otherId of relevantTargetIds) {
          if (otherId === speakerId) continue;
          const otherChar = getOwn(draft.charactersAtLine, otherId);
          if (!otherChar) continue;
          const pairKey = `${speakerId}->${otherId}`;
          const curVal = relMap ? (getOwn(relMap, pairKey) ?? relInfo.defaultValue) : relInfo.defaultValue;
          const hist = relationHistory.get(`${relInfo.id}:${pairKey}`);
          const lastChange = hist && hist.length > 0 ? hist[hist.length - 1] : undefined;
          if (curVal !== relInfo.defaultValue || lastChange !== undefined) {
            const safeOther = formatCharacterForObserver(
              otherId,
              otherChar.persona,
              speakerId,
              draft.speakerKnowledgeFull,
              program,
            );
            relevantRelations.push({
              relation: relInfo.id,
              other: safeOther,
              value: curVal,
              ...(lastChange ? { lastChange: { ...lastChange } } : {}),
            });
          }
        }
      }
      relevantRelations.sort((a, b) =>
        a.relation !== b.relation
          ? a.relation.localeCompare(b.relation)
          : a.other.localeCompare(b.other),
      );

      const speakerFactions: string[] = [];
      const facSnap = draft.factionsAtLine ?? currSnap.factions;
      if (facSnap) {
        for (const [facId, members] of Object.entries(facSnap)) {
          if (members.includes(speakerId)) speakerFactions.push(facId);
        }
        speakerFactions.sort();
      }

      const speakerResources: Record<string, number> = {};
      const resSnap = draft.resourcesAtLine ?? currSnap.resources;
      if (resSnap) {
        for (const [resId, resInfo] of Object.entries(program.resources)) {
          const balances = getOwn(resSnap, resId);
          const val = balances ? (getOwn(balances, speakerId) ?? resInfo.defaultValue) : resInfo.defaultValue;
          if (val !== resInfo.defaultValue) {
            setOwn(speakerResources, resId, val);
          }
        }
      }
      const hasSpeakerResources = Object.keys(speakerResources).length > 0;

      const dlgId = computeAuditItemId(
        "dialogue",
        {
          scene: draft.scene,
          ...(draft.timeline ? { timeline: draft.timeline } : {}),
          speaker: finalSpeakerState,
          ...(draft.activePersona !== undefined ? { activePersona: draft.activePersona } : {}),
          ...(draft.activePersonaName !== undefined ? { activePersonaName: draft.activePersonaName } : {}),
          ...(draft.activePersonaBio !== undefined ? { activePersonaBio: draft.activePersonaBio } : {}),
          ...(draft.spokenAs !== undefined ? { spokenAs: draft.spokenAs } : {}),
          ...(draft.mediatedThrough !== undefined ? { mediatedThrough: draft.mediatedThrough } : {}),
          ...(draft.audiencePerception !== undefined
            ? { audiencePerception: draft.audiencePerception }
            : {}),
          presentCharacters: draft.presentCharacters,
          ...(draft.nearbyCharacters.length > 0
            ? { nearbyCharacters: draft.nearbyCharacters }
            : {}),
          ...(draft.monitoredCharacters.length > 0
            ? { monitoredCharacters: draft.monitoredCharacters }
            : {}),
          deceasedAtLocation: draft.deceasedAtLocation,
          worldState: scopedWorldState,
          itemOwnership: scopedItemOwnership,
          ...(hasDraftItemStates ? { itemStates: scopedItemStates } : {}),
          ...(hasSpeakerBeliefs ? { speakerBeliefs } : {}),
          ...(relevantRelations.length > 0 ? { relevantRelations } : {}),
          ...(speakerFactions.length > 0 ? { speakerFactions } : {}),
          ...(hasSpeakerResources ? { speakerResources } : {}),
          sceneDialogueHistory: draft.sceneDialogueHistory,
          ...(draft.sceneEvents ? { sceneEvents: draft.sceneEvents } : {}),
          recentOverrides,
          ...(oocAllows.length > 0 ? { allows: oocAllows } : {}),
          text: draft.text,
          relevantFacts,
        },
        occurrenceCounts,
      );

      const dlgItem: AuditDialogueItem = {
        id: dlgId,
        kind: "dialogue",
        scene: draft.scene,
        ...(draft.timeline ? { timeline: draft.timeline } : {}),
        speaker: finalSpeakerState,
        ...(draft.activePersona !== undefined ? { activePersona: draft.activePersona } : {}),
        ...(draft.activePersonaName !== undefined ? { activePersonaName: draft.activePersonaName } : {}),
        ...(draft.activePersonaBio !== undefined ? { activePersonaBio: draft.activePersonaBio } : {}),
        ...(draft.spokenAs !== undefined ? { spokenAs: draft.spokenAs } : {}),
        ...(draft.mediatedThrough !== undefined ? { mediatedThrough: draft.mediatedThrough } : {}),
        ...(draft.audiencePerception !== undefined
          ? { audiencePerception: draft.audiencePerception }
          : {}),
        presentCharacters: draft.presentCharacters,
        ...(draft.nearbyCharacters.length > 0
          ? { nearbyCharacters: draft.nearbyCharacters }
          : {}),
        ...(draft.monitoredCharacters.length > 0
          ? { monitoredCharacters: draft.monitoredCharacters }
          : {}),
        deceasedAtLocation: draft.deceasedAtLocation,
        worldState: scopedWorldState,
        itemOwnership: scopedItemOwnership,
        ...(hasDraftItemStates ? { itemStates: scopedItemStates } : {}),
        ...(hasSpeakerBeliefs ? { speakerBeliefs } : {}),
        ...(relevantRelations.length > 0 ? { relevantRelations } : {}),
        ...(speakerFactions.length > 0 ? { speakerFactions } : {}),
        ...(hasSpeakerResources ? { speakerResources } : {}),
        sceneDialogueHistory: draft.sceneDialogueHistory,
        ...(draft.sceneEvents ? { sceneEvents: draft.sceneEvents } : {}),
        recentOverrides,
        ...(oocAllows.length > 0 ? { allows: oocAllows } : {}),
        text: draft.text,
        span: draft.span,
        relevantFacts,
        suggestedPrompt: buildDialoguePrompt({
          scene: draft.scene,
          ...(draft.timeline ? { timeline: draft.timeline } : {}),
          speaker: draft.meta,
          speakerState: finalSpeakerState,
          ...(draft.activePersona !== undefined ? { activePersona: draft.activePersona } : {}),
          ...(draft.activePersonaName !== undefined ? { activePersonaName: draft.activePersonaName } : {}),
          ...(draft.activePersonaBio !== undefined ? { activePersonaBio: draft.activePersonaBio } : {}),
          ...(draft.spokenAs !== undefined ? { spokenAs: draft.spokenAs } : {}),
          ...(draft.mediatedThrough !== undefined ? { mediatedThrough: draft.mediatedThrough } : {}),
          ...(draft.audiencePerception !== undefined
            ? { audiencePerception: draft.audiencePerception }
            : {}),
          presentCharacters: draft.presentCharacters,
          ...(draft.nearbyCharacters.length > 0
            ? { nearbyCharacters: draft.nearbyCharacters }
            : {}),
          ...(draft.monitoredCharacters.length > 0
            ? { monitoredCharacters: draft.monitoredCharacters }
            : {}),
          deceasedAtLocation: draft.deceasedAtLocation,
          worldState: scopedWorldState,
          itemOwnership: scopedItemOwnership,
          ...(hasDraftItemStates ? { itemStates: scopedItemStates } : {}),
          ...(hasSpeakerBeliefs ? { speakerBeliefs } : {}),
          ...(relevantRelations.length > 0 ? { relevantRelations } : {}),
          ...(speakerFactions.length > 0 ? { speakerFactions } : {}),
          ...(hasSpeakerResources ? { speakerResources } : {}),
          sceneDialogueHistory: draft.sceneDialogueHistory,
          ...(draft.sceneEvents ? { sceneEvents: draft.sceneEvents } : {}),
          recentOverrides,
          ...(oocAllows.length > 0 ? { allows: oocAllows } : {}),
          text: draft.text,
          relevantFacts,
        }),
      };
      sceneAuditItems.push(dlgItem);
    }

    // Emit 1 AuditSceneItem per target scene (Modo Chato por Padrão)
    if (isTargetScene) {
      const sceneStateDiff = computeSnapshotDiff(sceneStartSnap, currSnap);
      const arrivals: SceneArrivalSummary[] = [];
      for (const [charId, cNow] of Object.entries(currSnap.characters)) {
        if (!isEntityActiveAtScene(program, "characters", charId, sceneIdx)) continue;
        const cPrev = getOwn(sceneStartSnap.characters, charId);
        if (!cPrev) continue;
        if (cPrev.location !== cNow.location && cNow.location !== null) {
          activeCharacterIds.add(charId);
          const priorKnowledge: Record<string, EpistemicState> = {};
          for (const [fId, fState] of Object.entries(cPrev.knowledge)) {
            if (fState !== "Unaware") {
              setOwn(priorKnowledge, fId, fState);
            }
          }
          arrivals.push({
            character: charId,
            fromLocation: cPrev.location,
            toLocation: cNow.location,
            priorKnowledge,
          });
        }
      }

      // Include any living character sharing a non-null location with an active participant
      const activeLocs = new Set<string>();
      for (const charId of activeCharacterIds) {
        const loc = getOwn(currSnap.characters, charId)?.location ?? null;
        if (loc !== null) activeLocs.add(loc);
      }
      const participantIds = new Set<string>(activeCharacterIds);
      for (const [charId, cNow] of Object.entries(currSnap.characters)) {
        if (!isEntityActiveAtScene(program, "characters", charId, sceneIdx)) continue;
        if (cNow.alive && cNow.location !== null && activeLocs.has(cNow.location)) {
          participantIds.add(charId);
        }
      }

      const participants: SceneParticipantSummary[] = [];
      for (const charId of participantIds) {
        const meta = getOwn(program.characterMeta, charId);
        const cNow = getOwn(currSnap.characters, charId);
        if (!meta || !cNow) continue;
        const accessibleItems: string[] = [];
        for (const [itemId, it] of Object.entries(currSnap.items)) {
          if (it.destroyed) continue;
          if (!isEntityActiveAtScene(program, "items", itemId, sceneIdx)) continue;
          const effLoc = resolveEffectiveItemLocation(itemId, currSnap);
          const rootOwner = resolveItemRootOwner(itemId, currSnap);
          const isOwned = rootOwner === charId;
          const isCoLoc = cNow.location !== null && effLoc === cNow.location;
          if (!isOwned && !isCoLoc) continue;
          if (isItemHiddenFromObserver(itemId, charId, cNow.knowledge, currSnap, program)) {
            continue;
          }
          accessibleItems.push(itemId);
        }
        const pMeta = cNow.persona ? getOwn(program.personas, cNow.persona) : undefined;
        participants.push({
          id: meta.id,
          name: meta.name,
          bio: meta.bio,
          ...(cNow.arc && cNow.arc.length > 0 ? { arc: cNow.arc } : {}),
          ...(cNow.goal.length > 0 ? { goal: cNow.goal } : {}),
          alive: cNow.alive,
          location: cNow.location,
          ...(cNow.persona !== null ? { activePersona: cNow.persona } : {}),
          ...(pMeta && pMeta.name !== pMeta.id ? { activePersonaName: pMeta.name } : {}),
          ...(pMeta && pMeta.bio.length > 0 ? { activePersonaBio: pMeta.bio } : {}),
          items: accessibleItems,
        });
      }

      const dialogueSummary = sceneDialogueHistory.map((entry) => ({
        speaker: entry.personaId ?? entry.speakerId,
        text: entry.text,
      }));
      const sceneRecentOverrides: RecentOverrideSummary[] = [
        ...appliedOverrideRecords.filter((rec) => {
          if (isIsolatedTimeline) return rec.summary.permanent;
          return (
            rec.summary.permanent ||
            rec.sceneIndex === prevMainSceneIdx ||
            rec.sceneIndex === sceneIdx
          );
        }),
        ...isolatedOverrides,
      ].map((rec) => rec.summary);
      let sceneLiveFacts: { id: string; truth: boolean; description: string }[];
      if (useScopedDialogue) {
        const sceneNarrativeTexts = [
          scene.name,
          ...dialogueSummary.map((d) => d.text),
          ...sceneActions.map((a) => a.text),
          ...sceneAllows.map((a) => a.reason),
          ...sceneRecentOverrides.map((o) => o.reason),
          ...participants.flatMap((p) => [p.bio, p.activePersonaBio ?? "", p.arc ?? "", p.goal ?? ""]),
        ];
        const candidateSceneItems = [...new Set(participants.flatMap((p) => p.items))];
        const overrideItemRefs = collectOverrideItemRefs(sceneRecentOverrides);
        const prelimSceneItems = selectRelevantItems({
          candidateItemIds: candidateSceneItems,
          itemMeta: program.itemMeta,
          sceneTouchedItems,
          extraTier1Items: overrideItemRefs,
          narrativeTexts: sceneNarrativeTexts,
          itemsSnapshot: currSnap.items,
        });

        const tier1 = new Set<string>(sceneTouchedFacts);
        for (const ch of sceneStateDiff) {
          const fm = /^facts\.([^.[]+)/.exec(ch.path);
          if (fm) tier1.add(fm[1]!);
          const km = /\.knowledge\[([^\]]+)\]/.exec(ch.path);
          if (km) tier1.add(km[1]!);
        }
        for (const p of participants) {
          if (p.activePersona) {
            const pMeta = getOwn(program.personas, p.activePersona);
            if (pMeta) tier1.add(pMeta.secret);
          }
          for (const itId of p.items) {
            if (!prelimSceneItems.has(itId)) continue;
            const iMeta = getOwn(program.itemMeta, itId);
            if (iMeta && typeof iMeta.secret === "string") tier1.add(iMeta.secret);
          }
        }
        const sceneEntities = new Set<string>(participants.map((p) => p.id));
        for (const p of participants) {
          if (p.location) sceneEntities.add(p.location);
          if (p.activePersona) sceneEntities.add(p.activePersona);
          for (const itId of p.items) {
            if (prelimSceneItems.has(itId)) sceneEntities.add(itId);
          }
        }
        sceneLiveFacts = selectRelevantFacts({
          facts: program.facts,
          factTruths: currSnap.factTruths,
          tier1Ids: tier1,
          narrativeTexts: sceneNarrativeTexts,
          contextCharIds: participants.map((p) => p.id),
          characters: currSnap.characters,
          sceneEntityIds: sceneEntities,
          sceneWorldVars: sceneChangedWorldVars,
          predicates: program.predicates,
          ...(activeFactIdsForScene ? { allowedFactIds: activeFactIdsForScene } : {}),
          maxFacts: maxAuditFacts,
        });
        const finalSceneItems = selectRelevantItems({
          candidateItemIds: candidateSceneItems,
          itemMeta: program.itemMeta,
          sceneTouchedItems,
          extraTier1Items: overrideItemRefs,
          includedFacts: sceneLiveFacts,
          facts: program.facts,
          predicates: program.predicates,
          narrativeTexts: sceneNarrativeTexts,
          itemsSnapshot: currSnap.items,
        });
        for (const p of participants) {
          p.items = p.items.filter((itId) => finalSceneItems.has(itId));
        }
        // Filter out passive item-location rides (e.g. moving Hero drags 20 untouched gadgets) so
        // adding/destroying an unrelated gadget in ep01 does not invalidate ep02 scene hashes.
        const prunedStateDiff = sceneStateDiff.filter((ch) => {
          const m = /^items\.([^.[]+)\.location$/.exec(ch.path);
          return !m || finalSceneItems.has(m[1]!);
        });
        sceneStateDiff.length = 0;
        sceneStateDiff.push(...prunedStateDiff);
        // Keep arrival priorKnowledge aligned with scoped relevantFacts so citations never fail auditCage
        const allowedSceneFactIds = new Set(sceneLiveFacts.map((f) => f.id));
        for (const arr of arrivals) {
          for (const fId of Object.keys(arr.priorKnowledge)) {
            if (!allowedSceneFactIds.has(fId)) {
              delete arr.priorKnowledge[fId];
            }
          }
        }
      } else {
        sceneLiveFacts = summarizeFacts(program.facts, currSnap.factTruths, activeFactIdsForScene);
      }

      const participantIdSet = new Set(participants.map((p) => p.id));
      const allowedSceneFactIdsForContext = new Set(sceneLiveFacts.map((f) => f.id));
      const participantBeliefs: ParticipantBeliefEntry[] = [];
      for (const p of participants) {
        const ch = getOwn(currSnap.characters, p.id);
        if (!ch?.beliefs) continue;
        for (const [tId, fMap] of Object.entries(ch.beliefs)) {
          if (!participantIdSet.has(tId)) continue;
          for (const [fId, st] of Object.entries(fMap)) {
            if (st !== "Unaware" && allowedSceneFactIdsForContext.has(fId)) {
              participantBeliefs.push({ observer: p.id, target: tId, fact: fId, state: st });
            }
          }
        }
      }

      const sceneRelationHistory: SceneRelationHistoryEntry[] = [];
      for (const relInfo of Object.values(program.relations)) {
        const relMap = currSnap.relations ? getOwn(currSnap.relations, relInfo.id) : undefined;
        const seenPairs = new Set<string>();
        if (relMap) {
          for (const pk of Object.keys(relMap)) seenPairs.add(pk);
        }
        const prefix = `${relInfo.id}:`;
        for (const hk of relationHistory.keys()) {
          if (hk.startsWith(prefix)) seenPairs.add(hk.slice(prefix.length));
        }
        for (const pairKey of seenPairs) {
          const arrow = pairKey.indexOf("->");
          if (arrow < 0) continue;
          const fromId = pairKey.slice(0, arrow);
          const toId = pairKey.slice(arrow + 2);
          if (!participantIdSet.has(fromId) && !participantIdSet.has(toId)) continue;
          const current = relMap ? (getOwn(relMap, pairKey) ?? relInfo.defaultValue) : relInfo.defaultValue;
          const hist = relationHistory.get(`${relInfo.id}:${pairKey}`) ?? [];
          if (current !== relInfo.defaultValue || hist.length > 0) {
            sceneRelationHistory.push({
              relation: relInfo.id,
              pair: pairKey,
              current,
              recentChanges: hist.slice(-3).map((h) => ({ ...h })),
            });
          }
        }
      }
      sceneRelationHistory.sort((a, b) =>
        a.relation !== b.relation ? a.relation.localeCompare(b.relation) : a.pair.localeCompare(b.pair),
      );

      const isLastSceneOfEp = sceneIdx === program.scenes.length - 1;
      const sceneOpenSetups: OpenSetupContextEntry[] = [];
      for (const s of openSetups.values()) {
        const overlapsScene =
          s.involving.length === 0 ||
          s.involving.some(
            (ent) =>
              participantIdSet.has(ent) ||
              allowedSceneFactIdsForContext.has(ent) ||
              sceneTouchedItems.has(ent) ||
              sceneTouchedFacts.has(ent),
          );
        if (overlapsScene || (isLastSceneOfEp && finale)) {
          const scenesOpen =
            s.originSceneIndex >= 0
              ? s.priorScenesOpen + Math.max(0, sceneIdx - s.originSceneIndex)
              : s.priorScenesOpen + sceneIdx + 1;
          sceneOpenSetups.push({
            id: s.id,
            originScene: s.originScene,
            description: s.description,
            scenesOpen,
            involving: [...s.involving],
          });
        }
      }

      const scnId = computeAuditItemId(
        "scene",
        {
          scene: scene.name,
          ...(timelineTag ? { timeline: timelineTag } : {}),
          participants,
          arrivals,
          stateDiff: sceneStateDiff,
          ...(sceneActions.length > 0 ? { actions: sceneActions } : {}),
          ...(sceneStepLog.length > 0 ? { stepLog: sceneStepLog } : {}),
          dialogueSummary,
          recentOverrides: sceneRecentOverrides,
          allows: sceneAllows,
          ...(participantBeliefs.length > 0 ? { participantBeliefs } : {}),
          ...(sceneRelationHistory.length > 0 ? { relationHistory: sceneRelationHistory } : {}),
          ...(sceneOpenSetups.length > 0 ? { openSetups: sceneOpenSetups } : {}),
          relevantFacts: sceneLiveFacts,
        },
        occurrenceCounts,
      );

      const scnItem: AuditSceneItem = {
        id: scnId,
        kind: "scene",
        scene: scene.name,
        ...(timelineTag ? { timeline: timelineTag } : {}),
        span: scene.nameSpan,
        participants,
        arrivals,
        stateDiff: sceneStateDiff,
        ...(sceneActions.length > 0 ? { actions: sceneActions } : {}),
        ...(sceneStepLog.length > 0 ? { stepLog: sceneStepLog } : {}),
        dialogueSummary,
        recentOverrides: sceneRecentOverrides,
        allows: sceneAllows,
        ...(participantBeliefs.length > 0 ? { participantBeliefs } : {}),
        ...(sceneRelationHistory.length > 0 ? { relationHistory: sceneRelationHistory } : {}),
        ...(sceneOpenSetups.length > 0 ? { openSetups: sceneOpenSetups } : {}),
        relevantFacts: sceneLiveFacts,
        suggestedPrompt: buildScenePrompt({
          scene: scene.name,
          ...(timelineTag ? { timeline: timelineTag } : {}),
          participants,
          arrivals,
          stateDiff: sceneStateDiff,
          ...(sceneActions.length > 0 ? { actions: sceneActions } : {}),
          ...(sceneStepLog.length > 0 ? { stepLog: sceneStepLog } : {}),
          dialogueSummary,
          recentOverrides: sceneRecentOverrides,
          allows: sceneAllows,
          ...(participantBeliefs.length > 0 ? { participantBeliefs } : {}),
          ...(sceneRelationHistory.length > 0 ? { relationHistory: sceneRelationHistory } : {}),
          ...(sceneOpenSetups.length > 0 ? { openSetups: sceneOpenSetups } : {}),
          relevantFacts: sceneLiveFacts,
        }),
      };
      sceneAuditItems.push(scnItem);
    }

    sceneAuditItems.sort((a, b) => a.span.start.offset - b.span.start.offset);
    auditItems.push(...sceneAuditItems);

    snapshots.push(currSnap);
    if (scene.timeline === "recount" && isTargetScene) {
      const diffEntries = computeSnapshotDiff(prevSnap, currSnap).filter(
        (d) => d.path !== "sceneName",
      );
      recountReports.push({
        scene: scene.name,
        witness: scene.recountBy?.name ?? "unknown",
        baseScene: prevSnap.sceneName,
        contradictions: diffEntries.map((d) => ({
          path: d.path,
          recountValue: d.after,
          canonValue: d.before,
        })),
      });
    }
    if (!isIsolatedTimeline) {
      const branchSnap = cloneSnapshot(currSnap, scene.name);
      postSceneSnapshots.set(scene.name, branchSnap);

      if (sceneInterval) {
        for (const [otherName, otherInterval] of sceneIntervals.entries()) {
          if (intervalsOverlap(sceneInterval, otherInterval)) {
            const otherSnap = postSceneSnapshots.get(otherName);
            if (otherSnap) {
              checkConcurrentUbiquity(
                otherSnap,
                branchSnap,
                otherName,
                scene.name,
                scene.span,
                program,
                diagnostics,
              );
            }
          }
        }
        if (Object.keys(program.locationTravel).length > 0) {
          for (const charId of Object.keys(program.characterMeta)) {
            const ch = getOwn(branchSnap.characters, charId);
            if (!ch || !ch.alive || ch.location === null) continue;
            const prevLocInfo = lastTimedLocation.get(charId);
            if (!prevLocInfo) continue;
            if (sceneInterval.startMin < prevLocInfo.endMin) continue; // Handled by UbiquityError
            if (ch.location === prevLocInfo.loc) continue;
            const requiredMin = computeShortestTravelMinutes(
              prevLocInfo.loc,
              ch.location,
              program.locationTravel,
            );
            const elapsedMin = sceneInterval.startMin - prevLocInfo.endMin;
            if (requiredMin !== null && elapsedMin < requiredMin) {
              if (permanentlyOverridden.has("ImpossibleTravel")) {
                continue;
              }
              const ov = sceneOverrides.get("ImpossibleTravel");
              if (ov && !ov.redundant) {
                recordOverrideUse(ov, BUILTIN_LAWS.ImpossibleTravel, prevSnap, branchSnap, [], scene.span.start.offset);
              } else {
                diagnostics.push({
                  code: "ImpossibleTravelError",
                  severity: "error",
                  message: `Impossible travel for '${charId}' in scene "${scene.name}": moving from '${prevLocInfo.loc}' (${formatMinutesAsClock(prevLocInfo.endMin)} in "${prevLocInfo.sceneName}") to '${ch.location}' (${formatMinutesAsClock(sceneInterval.startMin)}) takes at least ${requiredMin}m, but only ${elapsedMin}m elapsed.`,
                  span: scene.span,
                  hint: `Adjust 'at_time' / 'after', shorten 'location.travel', or add \`override ImpossibleTravel because "..."\`.`,
                });
              }
            }
          }
        }
        for (const charId of Object.keys(program.characterMeta)) {
          const ch = getOwn(branchSnap.characters, charId);
          if (!ch || !ch.alive || ch.location === null) continue;
          const prevLocInfo = lastTimedLocation.get(charId);
          if (!prevLocInfo || sceneInterval.endMin >= prevLocInfo.endMin) {
            lastTimedLocation.set(charId, {
              loc: ch.location,
              endMin: sceneInterval.endMin,
              sceneName: scene.name,
            });
          }
        }
        sceneIntervals.set(scene.name, sceneInterval);
        if (!prevTimedInterval || sceneInterval.endMin > prevTimedInterval.endMin) {
          prevTimedInterval = sceneInterval;
        }
      }

      let finalSnap = currSnap;
      if (concurrentTarget !== null && concurrentBaseSnap !== null) {
        const groupMembers = concurrentGroups.get(concurrentTarget) ?? [concurrentTarget];
        if (!sceneInterval) {
          for (const memberName of groupMembers) {
            const otherSnap = postSceneSnapshots.get(memberName);
            if (otherSnap) {
              checkConcurrentUbiquity(
                otherSnap,
                branchSnap,
                memberName,
                scene.name,
                scene.span,
                program,
                diagnostics,
              );
            }
          }
        }
        concurrentGroups.set(concurrentTarget, [...groupMembers, scene.name]);
        finalSnap = mergeConcurrentSnapshots(
          concurrentBaseSnap,
          prevSnap,
          branchSnap,
          concurrentTarget,
          scene.name,
          scene.span,
          diagnostics,
        );
        if (sceneInterval) {
          finalSnap.clockMinutes = Math.max(
            finalSnap.clockMinutes ?? sceneInterval.endMin,
            sceneInterval.endMin,
          );
        }
        syncDerivedFactsAndDegrade(
          finalSnap,
          null,
          sceneIdx,
          false,
          mainFactLatches,
          mainOnceLatches,
          mainSnapshots,
          sceneIdx,
        );
      }

      if (finalSnap !== currSnap) {
        snapshots[snapshots.length - 1] = finalSnap;
      }
      eagerLatchOnceExprs(finalSnap, sceneIdx, mainOnceLatches);
      mainSnapshots.push(finalSnap);
      mainSnapshotSceneIndices.push(sceneIdx);
      mainSceneEntries.push({
        sceneIdx,
        scene,
        mainSnapIdx: mainSnapshots.length - 1,
        evalPrevSnap: rewoundInScene ? sceneEvalPrevSnap : concurrentBaseSnap ?? prevSnap,
      });
      prevSnap = finalSnap;
    }
  }

  evaluateTemporalLawsAndVacuity({
    program,
    diagnostics,
    finale,
    initialState,
    initSnap,
    mainSnapshots,
    mainSnapshotSceneIndices,
    mainSceneEntries,
    mainOnceLatches,
    permanentlyOverridden,
    appliedOverrideRecords,
    sceneOverridesByScene,
    vacuityTrackers,
    targetStartSceneIndex,
    emittedPendingLaws,
    emittedSeriesFinaleErrors,
    openSeriesObligationsMap,
    auditItems,
    occurrenceCounts,
    maxAuditFacts,
    shouldScopeAudit,
    collectOverrideParticipants,
    getLawStartScene,
    resolveBlameSpan,
    makeObligationKey,
  });

  const serializePermMap = (
    map: ReadonlyMap<string, { sceneName: string; stmt: OverrideStmt }>,
  ): Record<string, SerializedPermanentOverride> => {
    const out: Record<string, SerializedPermanentOverride> = {};
    for (const [lawId, info] of map.entries()) {
      setOwn(out, lawId, {
        lawId,
        sceneName: info.sceneName,
        reason: info.stmt.reason,
        file: info.stmt.span.file,
      });
    }
    return out;
  };

  const mapToBoolRecord = (m: ReadonlyMap<string, boolean>): Record<string, boolean> => {
    const out: Record<string, boolean> = {};
    for (const [k, v] of m.entries()) {
      if (v) setOwn(out, k, true);
    }
    return out;
  };

  const serializedCheckpoints: Record<string, SerializedCheckpointMark> = {};
  for (const [label, cp] of mainCheckpoints.entries()) {
    setOwn(serializedCheckpoints, label, {
      label,
      snapshot: cloneSnapshot(cp.snapshot, cp.snapshot.sceneName),
      eventFactLatches: mapToBoolRecord(cp.factLatches),
      onceLatches: mapToBoolRecord(cp.onceLatches),
      permanentlyOverridden: serializePermMap(cp.permanentlyOverridden),
      recentOverridesCount: cp.appliedOverridesLength,
    });
  }

  const finalVacuityFired: string[] = [];
  for (const [lawId, tr] of vacuityTrackers.entries()) {
    if (tr.fired) finalVacuityFired.push(lawId);
  }
  finalVacuityFired.sort();

  const lastMainSnap = mainSnapshots[mainSnapshots.length - 1] ?? initSnap;
  const lastMainSceneIdx =
    mainSceneEntries.length > 0 ? mainSceneEntries[mainSceneEntries.length - 1]!.sceneIdx : -1;

  // End-of-episode hygiene check for ephemeral locations
  const ephemeralLocationList = [...program.ephemeralLocations].sort();
  if (ephemeralLocationList.length > 0) {
    const endSpan =
      lastMainSceneIdx >= 0 ? program.scenes[lastMainSceneIdx]!.nameSpan : cpSyntheticSpan;
    const ephSeverity = finale || strict ? "error" : "warning";
    for (const [charId, ch] of Object.entries(lastMainSnap.characters)) {
      if (ch.location !== null && program.ephemeralLocations.has(ch.location)) {
        diagnostics.push({
          code: "EphemeralLocationOccupiedWarning",
          severity: ephSeverity,
          message: `Character '${charId}' remained in ephemeral location '${ch.location}' at the end of the episode.`,
          span: endSpan,
          hint: `Move '${charId}' out of '${ch.location}' before the episode ends (or keep the location non-ephemeral if persistent).`,
        });
      }
    }
    for (const [itemId, it] of Object.entries(lastMainSnap.items)) {
      if (
        !it.destroyed &&
        it.owner === null &&
        it.container === null &&
        it.location !== null &&
        program.ephemeralLocations.has(it.location)
      ) {
        diagnostics.push({
          code: "EphemeralLocationOccupiedWarning",
          severity: ephSeverity,
          message: `Item '${itemId}' remained in ephemeral location '${it.location}' at the end of the episode.`,
          span: endSpan,
          hint: `Transfer or move '${itemId}' out of '${it.location}' (or 'destroy ${itemId}') before the episode ends.`,
        });
      }
    }
  }

  const serializedOpenSetups: SerializedOpenSetup[] = [];
  for (const s of openSetups.values()) {
    const scenesOpen =
      s.originSceneIndex >= 0
        ? s.priorScenesOpen + Math.max(0, lastMainSceneIdx - s.originSceneIndex)
        : s.priorScenesOpen + program.scenes.length;
    serializedOpenSetups.push({
      id: s.id,
      description: s.description,
      originScene: s.originScene,
      involving: [...s.involving],
      scenesOpen,
    });
    diagnostics.push({
      code: finale || strict ? "UnresolvedSetupError" : "UnresolvedSetupWarning",
      severity: finale || strict ? "error" : "warning",
      message: `Unresolved narrative setup '${s.id}' (opened in scene "${s.originScene}", open ${scenesOpen} scene(s)): ${s.description}`,
      span: s.span,
      hint: `Add \`payoff ${s.id}\` in a later scene (or in a continuing episode before running with --finale).`,
    });
  }

  const serializedRelationHistory: Record<string, RelationHistoryEntry[]> = {};
  for (const [k, entries] of relationHistory.entries()) {
    if (entries.length > 0) {
      setOwn(serializedRelationHistory, k, entries.map((e) => ({ ...e })));
    }
  }

  if (options?.lint) {
    const readWorldVars = new Set<string>();
    const readFacts = new Set<string>();
    const readItems = new Set<string>();
    const writtenWorldVars = new Set<string>();
    const touchedItems = new Set<string>();
    const learnedFacts = new Set<string>();

    const collectRefsFromExpr = (expr: Expr | null | undefined): void => {
      if (!expr) return;
      const idents = new Set<string>();
      const wVars = new Set<string>();
      collectExprRefs(expr, idents, wVars, program.predicates);
      for (const w of wVars) readWorldVars.add(w);
      for (const id of idents) {
        if (hasOwn(program.facts, id)) readFacts.add(id);
        if (hasOwn(program.itemMeta, id)) readItems.add(id);
      }
    };

    for (const law of program.laws) collectRefsFromExpr(law.rule);
    for (const f of Object.values(program.facts)) {
      if (f.isDerived) collectRefsFromExpr(f.truthExpr);
    }
    for (const sc of program.scenes) {
      for (const st of sc.statements) {
        switch (st.kind) {
          case "RequiresStmt":
            collectRefsFromExpr(st.expr);
            break;
          case "SetStmt":
            collectRefsFromExpr(st.value);
            if (st.target.object.name === "world") writtenWorldVars.add(st.target.field.name);
            else if (hasOwn(program.itemMeta, st.target.object.name)) touchedItems.add(st.target.object.name);
            break;
          case "BatchSetStmt":
            collectRefsFromExpr(st.value);
            for (const o of st.objects) {
              if (hasOwn(program.itemMeta, o.name)) touchedItems.add(o.name);
            }
            break;
          case "TransferStmt":
          case "DestroyStmt":
            touchedItems.add(st.item.name);
            break;
          case "LearnStmt":
            learnedFacts.add(st.fact.name);
            break;
          case "ObserveStmt":
            learnedFacts.add(st.fact.name);
            if (st.target && hasOwn(program.itemMeta, st.target.name)) readItems.add(st.target.name);
            break;
          case "DeceiveStmt":
            learnedFacts.add(st.fact.name);
            break;
          case "InferStmt":
            readFacts.add(st.fact.name);
            break;
          case "BroadcastStmt":
            learnedFacts.add(st.fact.name);
            break;
          case "DialogueStmt":
            if (st.through?.kind === "entity" && hasOwn(program.itemMeta, st.through.target.name)) {
              readItems.add(st.through.target.name);
            }
            break;
          case "SetupStmt":
            for (const inv of st.involving ?? []) {
              if (hasOwn(program.itemMeta, inv.name)) readItems.add(inv.name);
              if (hasOwn(program.facts, inv.name)) readFacts.add(inv.name);
            }
            break;
          default:
            break;
        }
      }
    }

    for (const wVar of writtenWorldVars) {
      if (!readWorldVars.has(wVar)) {
        diagnostics.push({
          code: "UnusedEntityLintWarning",
          severity: "warning",
          message: `World variable 'world.${wVar}' is written in scenes but never read by any 'requires', law, or derived fact.`,
          span: getOwn(program.worldVarSpans ?? {}, wVar) ?? cpSyntheticSpan,
          hint: `Reference 'world.${wVar}' in a rule/precondition or remove it if unused.`,
        });
      }
    }
    for (const f of Object.values(program.facts)) {
      if (f.isEvent && !readFacts.has(f.id) && !learnedFacts.has(f.id)) {
        diagnostics.push({
          code: "UnusedEntityLintWarning",
          severity: "warning",
          message: `Event fact '${f.id}' is never learned, observed, deceived, or checked in any law/'requires'.`,
          span: f.span,
        });
      }
    }
    for (const item of Object.values(program.itemMeta)) {
      const hasNarrativeHook =
        (item.keywords && item.keywords.length > 0) || item.secret !== false;
      if (
        hasNarrativeHook &&
        !touchedItems.has(item.id) &&
        !readItems.has(item.id)
      ) {
        diagnostics.push({
          code: "UnusedEntityLintWarning",
          severity: "warning",
          message: `Item '${item.id}' declares narrative metadata (keywords/secret) but is never transferred, destroyed, mutated, or checked.`,
          span: item.span ?? cpSyntheticSpan,
        });
      }
    }
  }

  const finalState: KanonStateCheckpoint = {
    schemaVersion: STATE_CHECKPOINT_SCHEMA_VERSION,
    sourceFile: program.file,
    sourceHash: options?.sourceHash ?? sha256Hex(`${program.file}:${program.scenes.length}:${lastMainSnap.sceneName}`),
    scenesExecuted: (initialState?.scenesExecuted ?? 0) + program.scenes.length,
    snapshot: cloneSnapshot(lastMainSnap, lastMainSnap.sceneName),
    eventFactLatches: mapToBoolRecord(mainFactLatches),
    onceLatches: mapToBoolRecord(mainOnceLatches),
    permanentlyOverridden: serializePermMap(permanentlyOverridden),
    recentOverrides: appliedOverrideRecords
      .filter((r) => r.summary.permanent || r.sceneIndex === lastMainSceneIdx)
      .map((r) => ({ ...r.summary })),
    vacuityFired: finalVacuityFired,
    openSeriesObligations: [...openSeriesObligationsMap.values()],
    ...(serializedOpenSetups.length > 0 ? { openSetups: serializedOpenSetups } : {}),
    ...(Object.keys(serializedRelationHistory).length > 0
      ? { relationHistory: serializedRelationHistory }
      : {}),
    activeCheckpoints: serializedCheckpoints,
    ...(ephemeralLocationList.length > 0 ? { ephemeralLocations: ephemeralLocationList } : {}),
  };

  const sceneIntervalsRecord: Record<string, SceneTimeInterval> = {};
  for (const [k, v] of sceneIntervals.entries()) {
    setOwn(sceneIntervalsRecord, k, v);
  }

  return {
    snapshots,
    auditPayload: finalizeAuditPayload(program.file, auditItems),
    diagnostics,
    finalState,
    ...(recountReports.length > 0 ? { recountReports } : {}),
    ...(recordSteps ? { stepTrace } : {}),
    ...(sceneIntervals.size > 0 ? { sceneIntervals: sceneIntervalsRecord } : {}),
  };
}
