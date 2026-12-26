import {
  buildOverridePrompt,
  collectExprRefs,
  computeAuditItemId,
  computeSnapshotDiff,
  selectRelevantFacts,
  summarizeFacts,
} from "../auditPayload.js";
import type { Expr } from "../ast.js";
import { BUILTIN_LAWS } from "../checker.js";
import { cloneRecord, getOwn, hasOwn } from "../safeRecord.js";
import type { RuntimeValue } from "../types.js";
import {
  collectFutureExprs,
  collectRuleStateValues,
  evaluateExpr,
  explainFailure,
  exprUsesFuture,
  exprUsesPrev,
  findFirstFutureExpr,
  isEntityActiveAtScene,
} from "./eval.js";
import { cloneSnapshot } from "./snapshot.js";
import { EvalRuntimeError, type TemporalLawsContext, type TraceContext } from "./types.js";

export function evaluateTemporalLawsAndVacuity(ctx: TemporalLawsContext): void {
  const {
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
  } = ctx;


  for (const law of program.laws) {
    if (law.scope === "step" || !exprUsesFuture(law.rule) || permanentlyOverridden.has(law.id)) continue;
    const lawStartScene = getLawStartScene(law.id);
    const tracker = vacuityTrackers.get(law.id)!;

    // Check <initial> (t = 0) if the law starts at episode 1, not resumed from checkpoint, and does not use `prev.*`
    if (!initialState && lawStartScene === 0 && !exprUsesPrev(law.rule)) {
      const ctx0: TraceContext = {
        snapshots: mainSnapshots,
        currentIndex: 0,
        latchedOnce: mainOnceLatches,
        activeSceneIdx: 0,
        snapshotSceneIndices: mainSnapshotSceneIndices,
      };
      tracker.evaluatedCount += 1;
      try {
        const holds0 = Boolean(
          evaluateExpr(law.rule, program, initSnap, initSnap, undefined, tracker, ctx0),
        );
        if (!holds0) {
          let openFuture0 = false;
          if (law.scope === "series") {
            try {
              openFuture0 = Boolean(
                evaluateExpr(law.rule, program, initSnap, initSnap, undefined, tracker, {
                  ...ctx0,
                  optimisticOpenFuture: true,
                }),
              );
            } catch (optErr) {
              if (optErr instanceof EvalRuntimeError) {
                diagnostics.push({
                  code: optErr.code,
                  severity: "error",
                  message: `Runtime error while evaluating temporal ${law.isAxiom ? "axiom" : "law"} '${law.id}' on initial state: ${optErr.message}`,
                  span: optErr.span,
                  related: [{ message: `${law.isAxiom ? "Axiom" : "Law"} '${law.id}' is defined here.`, span: law.span }],
                  ...(optErr.hint ? { hint: optErr.hint } : {}),
                });
                continue;
              }
              throw optErr;
            }
          }
          const holdsOptimistic0 = openFuture0 && !finale;
          const explanation = explainFailure(law.rule, program, initSnap, initSnap, undefined, ctx0);
          const kindLabel = law.isAxiom ? "axiom" : "law";
          if (holdsOptimistic0) {
            const obBindings = Object.keys(explanation.counterexample).length > 0
              ? cloneRecord(explanation.counterexample)
              : undefined;
            const obKey = makeObligationKey(law.id, obBindings);
            if (!emittedPendingLaws.has(obKey)) {
              emittedPendingLaws.add(obKey);
              const futureNode0 = findFirstFutureExpr(law.rule);
              const remainingSteps0 =
                futureNode0?.kind === "WithinExpr"
                  ? Math.max(0, futureNode0.steps - (mainSnapshots.length - 1))
                  : undefined;
              openSeriesObligationsMap.set(obKey, {
                lawId: law.id,
                originScene: initSnap.sceneName,
                ...(remainingSteps0 !== undefined ? { remainingSteps: remainingSteps0 } : {}),
                ...(obBindings ? { bindings: obBindings } : {}),
              });
              diagnostics.push({
                code: "PendingSeriesObligation",
                severity: "warning",
                message: `Initial state has an open series ${kindLabel} obligation '${law.id}': ${law.ruleSource}`,
                span: law.span,
                ...(Object.keys(explanation.counterexample).length > 0
                  ? { counterexample: explanation.counterexample }
                  : {}),
                ...(explanation.trace.length > 0 ? { trace: explanation.trace } : {}),
                hint: "This series-scoped temporal obligation is still open. Fulfill it in a continuing episode or run with --finale to enforce closure.",
              });
            }
          } else {
            let skipDuplicate = false;
            if (law.scope === "series" && finale && openFuture0) {
              const obBindings = Object.keys(explanation.counterexample).length > 0
                ? cloneRecord(explanation.counterexample)
                : undefined;
              const obKey = makeObligationKey(law.id, obBindings);
              if (emittedSeriesFinaleErrors.has(obKey)) {
                skipDuplicate = true;
              } else {
                emittedSeriesFinaleErrors.add(obKey);
              }
            }
            if (!skipDuplicate) {
              diagnostics.push({
                code: law.isAxiom ? "AxiomViolationError" : "LawViolationError",
                severity: "error",
                message: `Initial state violates temporal ${kindLabel} '${law.id}': ${law.ruleSource}`,
                span: law.span,
                ...(Object.keys(explanation.counterexample).length > 0
                  ? { counterexample: explanation.counterexample }
                  : {}),
                ...(explanation.trace.length > 0 ? { trace: explanation.trace } : {}),
                hint: "Ensure this temporal obligation is fulfilled before the end of the script.",
              });
            }
          }
        }
      } catch (err) {
        if (err instanceof EvalRuntimeError) {
          diagnostics.push({
            code: err.code,
            severity: "error",
            message: `Runtime error while evaluating temporal ${law.isAxiom ? "axiom" : "law"} '${law.id}' on initial state: ${err.message}`,
            span: err.span,
            related: [{ message: `${law.isAxiom ? "Axiom" : "Law"} '${law.id}' is defined here.`, span: law.span }],
            ...(err.hint ? { hint: err.hint } : {}),
          });
        } else {
          throw err;
        }
      }
    }

    let futurePermOverridden = false;
    for (const entry of mainSceneEntries) {
      if (futurePermOverridden) break;
      if (entry.sceneIdx < lawStartScene) continue;
      const sceneIdx = entry.sceneIdx;
      const isTargetScene = sceneIdx >= targetStartSceneIndex;
      const scene = entry.scene;
      const t = entry.mainSnapIdx;
      const sPrev = entry.evalPrevSnap;
      const sCurr = mainSnapshots[t]!;
      const ctxT: TraceContext = {
        snapshots: mainSnapshots,
        currentIndex: t,
        latchedOnce: mainOnceLatches,
        activeSceneIdx: sceneIdx,
        snapshotSceneIndices: mainSnapshotSceneIndices,
      };
      tracker.evaluatedCount += 1;

      let holds: boolean;
      try {
        holds = Boolean(
          evaluateExpr(law.rule, program, sPrev, sCurr, undefined, tracker, ctxT),
        );
      } catch (err) {
        if (err instanceof EvalRuntimeError) {
          diagnostics.push({
            code: err.code,
            severity: "error",
            message: `Runtime error while evaluating temporal ${law.isAxiom ? "axiom" : "law"} '${law.id}' in scene "${scene.name}": ${err.message}`,
            span: err.span,
            related: [{ message: `${law.isAxiom ? "Axiom" : "Law"} '${law.id}' is defined here.`, span: law.span }],
            ...(err.hint ? { hint: err.hint } : {}),
          });
          continue;
        }
        throw err;
      }

      if (!holds) {
        let openFuture = false;
        if (law.scope === "series") {
          try {
            openFuture = Boolean(
              evaluateExpr(law.rule, program, sPrev, sCurr, undefined, tracker, {
                ...ctxT,
                optimisticOpenFuture: true,
              }),
            );
          } catch (optErr) {
            if (optErr instanceof EvalRuntimeError) {
              diagnostics.push({
                code: optErr.code,
                severity: "error",
                message: `Runtime error while evaluating temporal ${law.isAxiom ? "axiom" : "law"} '${law.id}' in scene "${scene.name}": ${optErr.message}`,
                span: optErr.span,
                related: [{ message: `${law.isAxiom ? "Axiom" : "Law"} '${law.id}' is defined here.`, span: law.span }],
                ...(optErr.hint ? { hint: optErr.hint } : {}),
              });
              continue;
            }
            throw optErr;
          }
        }
        const holdsOptimistic = openFuture && !finale;
        const explanation = explainFailure(law.rule, program, sPrev, sCurr, undefined, ctxT);
        const primarySpan = resolveBlameSpan(explanation.touchedPaths, sceneIdx, scene.nameSpan);
        const ov = sceneOverridesByScene[sceneIdx]!.get(law.id);
        if (holdsOptimistic && !ov) {
          const obBindings = Object.keys(explanation.counterexample).length > 0
            ? cloneRecord(explanation.counterexample)
            : undefined;
          const obKey = makeObligationKey(law.id, obBindings);
          if (!emittedPendingLaws.has(obKey)) {
            emittedPendingLaws.add(obKey);
            const futureNodeT = findFirstFutureExpr(law.rule);
            const remainingStepsT =
              futureNodeT?.kind === "WithinExpr"
                ? Math.max(0, t + futureNodeT.steps - (mainSnapshots.length - 1))
                : undefined;
            openSeriesObligationsMap.set(obKey, {
              lawId: law.id,
              originScene: scene.name,
              ...(remainingStepsT !== undefined ? { remainingSteps: remainingStepsT } : {}),
              ...(obBindings ? { bindings: obBindings } : {}),
            });
            const kindLabel = law.isAxiom ? "axiom" : "law";
            diagnostics.push({
              code: "PendingSeriesObligation",
              severity: "warning",
              message: `Scene "${scene.name}" has an open series ${kindLabel} obligation '${law.id}': ${law.ruleSource}`,
              span: primarySpan,
              related: [
                {
                  message: `${law.isAxiom ? "Axiom" : "Law"} '${law.id}' is defined here${law.description ? `: ${law.description}` : "."}`,
                  span: law.span,
                },
              ],
              ...(Object.keys(explanation.counterexample).length > 0
                ? { counterexample: explanation.counterexample }
                : {}),
              ...(explanation.trace.length > 0 ? { trace: explanation.trace } : {}),
              hint: "This series-scoped temporal obligation is still open. Fulfill it in a continuing episode or run with --finale to enforce closure.",
            });
          }
          continue;
        }
        if (law.isAxiom) {
          if (law.scope === "series" && finale && openFuture) {
            const obBindings = Object.keys(explanation.counterexample).length > 0
              ? cloneRecord(explanation.counterexample)
              : undefined;
            const obKey = makeObligationKey(law.id, obBindings);
            if (emittedSeriesFinaleErrors.has(obKey)) continue;
            emittedSeriesFinaleErrors.add(obKey);
          }
          diagnostics.push({
            code: "AxiomViolationError",
            severity: "error",
            message: `Scene "${scene.name}" violates temporal axiom '${law.id}': ${law.ruleSource}`,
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
            hint: `Axioms are irrevocable and cannot be overridden. Fulfill this temporal obligation after "${scene.name}".`,
          });
        } else {
          if (!ov) {
            if (law.scope === "series" && finale && openFuture) {
              const obBindings = Object.keys(explanation.counterexample).length > 0
                ? cloneRecord(explanation.counterexample)
                : undefined;
              const obKey = makeObligationKey(law.id, obBindings);
              if (emittedSeriesFinaleErrors.has(obKey)) continue;
              emittedSeriesFinaleErrors.add(obKey);
            }
            diagnostics.push({
              code: "LawViolationError",
              severity: "error",
              message: `Scene "${scene.name}" violates temporal law '${law.id}': ${law.ruleSource}`,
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
              hint: `Fulfill this temporal obligation in a later scene, or add \`override ${law.id} because "..."\` in "${scene.name}".`,
            });
          } else {
            ov.used = true;
            if (isTargetScene && !ov.auditWarned) {
              ov.auditWarned = true;
              diagnostics.push({
                code: "OverrideAuditPending",
                severity: "warning",
                message: `Law '${law.id}' was ${ov.stmt.permanent ? "permanently overridden" : "overridden"} in scene "${scene.name}" and is pending semantic audit.`,
                span: ov.stmt.span,
                related: [{ message: `Law '${law.id}' is defined here: ${law.ruleSource}`, span: law.span }],
                hint: `Reason: "${ov.stmt.reason}". Run \`kanon audit <file.kn> --dry-run\` to inspect the audit payload.`,
              });
            }
            if (ov.stmt.permanent) {
              futurePermOverridden = true;
              if (!permanentlyOverridden.has(law.id)) {
                permanentlyOverridden.set(law.id, { sceneName: scene.name, stmt: ov.stmt });
              }
            }
            appliedOverrideRecords.push({
              summary: {
                scene: scene.name,
                lawId: law.id,
                permanent: ov.stmt.permanent,
                reason: ov.stmt.reason,
              },
              sceneIndex: sceneIdx,
              effectiveOffset: primarySpan.start.offset,
            });
            if (isTargetScene) {
              const beforeCopy = cloneSnapshot(sPrev, sPrev.sceneName);
              const afterCopy = cloneSnapshot(sCurr, sCurr.sceneName);
              const stateDiff = computeSnapshotDiff(beforeCopy, afterCopy);
              const ruleStateValues = collectRuleStateValues(law.rule, program, sPrev, sCurr);
              const participantContext = collectOverrideParticipants(
                stateDiff,
                ruleStateValues,
                afterCopy,
              );
              const totalFactsCount = Object.keys(program.facts).length;
              const totalWorldCount = Object.keys(afterCopy.world).length;
              const useScoped = shouldScopeAudit(
        totalFactsCount,
        totalWorldCount,
        Object.keys(afterCopy.items).length,
      );
              const activeFactIds = program.entityActiveFromScene
                ? new Set(
                    Object.keys(program.facts).filter((id) =>
                      isEntityActiveAtScene(program, "facts", id, sceneIdx),
                    ),
                  )
                : undefined;
              let liveFacts: { id: string; truth: boolean; description: string }[];
              if (useScoped) {
                const tier1 = new Set<string>();
                const ruleRefs = new Set<string>();
                const ruleWorldRefs = new Set<string>();
                collectExprRefs(law.rule, ruleRefs, ruleWorldRefs, program.predicates);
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
                liveFacts = selectRelevantFacts({
                  facts: program.facts,
                  factTruths: afterCopy.factTruths,
                  tier1Ids: tier1,
                  narrativeTexts: [
                    ov.stmt.reason,
                    law.description,
                    law.ruleSource,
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
                liveFacts = summarizeFacts(program.facts, afterCopy.factTruths, activeFactIds);
              }
              const ovId = computeAuditItemId(
                "override",
                {
                  scene: scene.name,
                  lawId: law.id,
                  permanent: ov.stmt.permanent,
                  lawRule: law.ruleSource,
                  lawDescription: law.description,
                  reason: ov.stmt.reason,
                  stateDiff,
                  ruleStateValues,
                  ...(participantContext.length > 0 ? { participantContext } : {}),
                  relevantFacts: liveFacts,
                },
                occurrenceCounts,
              );
              auditItems.push({
                id: ovId,
                kind: "override",
                scene: scene.name,
                permanent: ov.stmt.permanent,
                lawId: law.id,
                lawRule: law.ruleSource,
                lawDescription: law.description,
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
                  permanent: ov.stmt.permanent,
                  lawId: law.id,
                  lawRule: law.ruleSource,
                  lawDescription: law.description,
                  reason: ov.stmt.reason,
                  stateDiff,
                  ruleStateValues,
                  ...(participantContext.length > 0 ? { participantContext } : {}),
                  beforeSnapshot: beforeCopy,
                  afterSnapshot: afterCopy,
                  relevantFacts: liveFacts,
                  ...(useScoped ? { scoped: true } : {}),
                }),
              });
            }
          }
        }
      }
    }
  }

  auditItems.sort((a, b) => a.span.start.offset - b.span.start.offset);

  // Warn about unnecessary overrides across target episode scenes (now including future-temporal laws)
  for (let sceneIdx = targetStartSceneIndex; sceneIdx < program.scenes.length; sceneIdx++) {
    const scene = program.scenes[sceneIdx]!;
    const sceneOverrides = sceneOverridesByScene[sceneIdx]!;
    for (const [lawId, ov] of sceneOverrides.entries()) {
      if (!ov.used && !ov.redundant) {
        const law = getOwn(program.lawsById, lawId);
        const builtIn = getOwn(BUILTIN_LAWS, lawId);
        diagnostics.push({
          code: "UnnecessaryOverride",
          severity: "warning",
          message: `Unnecessary override: law '${lawId}' was not violated in scene "${scene.name}".`,
          span: ov.stmt.span,
          ...(law
            ? {
                related: [
                  {
                    message: `Law '${lawId}' rule held: ${law.ruleSource}`,
                    span: law.span,
                  },
                ],
              }
            : builtIn
              ? {
                  hint: `Built-in law '${lawId}' rule held (${builtIn.ruleSource}). Remove this override to keep the script clean.`,
                }
              : {}),
          ...(!builtIn
            ? {
                hint: "Remove this override to keep the script clean. It has been excluded from the audit payload.",
              }
            : {}),
        });
      }
    }
  }

  // Re-check carried `scope = series` obligations from initialState checkpoint
  if (initialState && initialState.openSeriesObligations.length > 0) {
    const newMainSteps = mainSnapshots.length - 1;
    for (const ob of initialState.openSeriesObligations) {
      const law = getOwn(program.lawsById, ob.lawId);
      if (!law || permanentlyOverridden.has(ob.lawId)) continue;
      const futureNodes: Extract<Expr, { kind: "TemporalExpr" | "WithinExpr" }>[] = [];
      collectFutureExprs(law.rule, futureNodes);
      if (futureNodes.length === 0) continue;

      const env = ob.bindings ? new Map<string, RuntimeValue>(Object.entries(ob.bindings)) : undefined;
      const maxIdx =
        ob.remainingSteps !== undefined
          ? Math.min(ob.remainingSteps, mainSnapshots.length - 1)
          : mainSnapshots.length - 1;
      const startK = mainSnapshots.length > 1 ? 1 : 0;

      let allFulfilled = true;
      let hadRuntimeErr = false;
      for (const futureNode of futureNodes) {
        let nodeFulfilled = false;
        for (let k = startK; k <= maxIdx; k++) {
          const s = mainSnapshots[k]!;
          const sPrevK = k > 0 ? mainSnapshots[k - 1]! : s;
          const kCtx: TraceContext = {
            snapshots: mainSnapshots,
            currentIndex: k,
            latchedOnce: mainOnceLatches,
            activeSceneIdx: mainSnapshotSceneIndices[k] ?? 0,
            snapshotSceneIndices: mainSnapshotSceneIndices,
          };
          try {
            if (Boolean(evaluateExpr(futureNode.expr, program, sPrevK, s, env, undefined, kCtx))) {
              nodeFulfilled = true;
              break;
            }
          } catch (err) {
            if (err instanceof EvalRuntimeError) {
              diagnostics.push({
                code: err.code,
                severity: "error",
                message: `Runtime error while checking carried series obligation '${law.id}': ${err.message}`,
                span: err.span,
                ...(err.hint ? { hint: err.hint } : {}),
              });
              hadRuntimeErr = true;
              break;
            }
            throw err;
          }
        }
        if (hadRuntimeErr) break;
        if (!nodeFulfilled) {
          allFulfilled = false;
          break;
        }
      }
      if (allFulfilled || hadRuntimeErr) continue;

      const kindLabel = law.isAxiom ? "axiom" : "law";
      const budgetExpired =
        ob.remainingSteps !== undefined && newMainSteps >= ob.remainingSteps;
      const obKey = makeObligationKey(law.id, ob.bindings);
      if (finale || budgetExpired) {
        if (finale && !budgetExpired) {
          if (emittedSeriesFinaleErrors.has(obKey)) continue;
          emittedSeriesFinaleErrors.add(obKey);
        }
        diagnostics.push({
          code: law.isAxiom ? "AxiomViolationError" : "LawViolationError",
          severity: "error",
          message: `Carried series ${kindLabel} obligation '${law.id}' (opened in ${JSON.stringify(ob.originScene)}) was ${budgetExpired ? "not fulfilled within its step window" : "still unfulfilled at finale"}: ${law.ruleSource}`,
          span: law.span,
          ...(ob.bindings ? { counterexample: cloneRecord(ob.bindings) } : {}),
          hint: "Fulfill this carried obligation in the continuing episode before running with --finale.",
        });
      } else if (!emittedPendingLaws.has(obKey)) {
        emittedPendingLaws.add(obKey);
        const nextRemaining =
          ob.remainingSteps !== undefined
            ? Math.max(0, ob.remainingSteps - newMainSteps)
            : undefined;
        openSeriesObligationsMap.set(obKey, {
          lawId: law.id,
          originScene: ob.originScene,
          ...(nextRemaining !== undefined ? { remainingSteps: nextRemaining } : {}),
          ...(ob.bindings ? { bindings: cloneRecord(ob.bindings) } : {}),
        });
        diagnostics.push({
          code: "PendingSeriesObligation",
          severity: "warning",
          message: `Carried series ${kindLabel} obligation '${law.id}' (opened in ${JSON.stringify(ob.originScene)}) is still open: ${law.ruleSource}`,
          span: law.span,
          ...(ob.bindings ? { counterexample: cloneRecord(ob.bindings) } : {}),
          hint: "Fulfill this obligation in a continuing episode or run with --finale to enforce closure.",
        });
      }
    }
  }

  // Travinha #3: Warn about vacuous implication laws whose premise never fired
  for (const law of program.laws) {
    const tracker = vacuityTrackers.get(law.id);
    if (
      tracker &&
      tracker.targetImplies !== null &&
      tracker.evaluatedCount > 0 &&
      !tracker.fired &&
      !permanentlyOverridden.has(law.id)
    ) {
      diagnostics.push({
        code: "VacuousLawWarning",
        severity: "warning",
        message: `${law.isAxiom ? "Axiom" : "Law"} '${law.id}' was vacuously true: its implication premise never triggered across the script.`,
        span: law.span,
        hint: "Check if the condition has a typo or is unreachable, or remove the unused rule.",
      });
    }
  }

}
