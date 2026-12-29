import {
  type AudiencePerception,
  type AuditDialogueItem,
  collectExprRefs,
  computeSnapshotDiff,
  type MediatedThroughInfo,
  type RuleStateValue,
  type SceneTimelineEventSummary,
} from "../auditPayload.js";
import type { SceneStmt } from "../ast.js";
import { BUILTIN_LAWS, type Snapshot } from "../checker.js";
import { cloneRecord, getOwn, hasOwn, setOwn } from "../safeRecord.js";
import type { Span } from "../span.js";
import type { EpistemicState, RuntimeValue } from "../types.js";
import {
  collectRuleStateValues,
  evaluateExpr,
  isEntityActiveAtScene,
} from "./eval.js";
import {
  cloneSnapshot,
  formatCharacterForObserver,
  isItemAncestorOf,
  isItemHiddenFromObserver,
  resolveEffectiveItemLocation,
  resolveItemRootOwner,
  syncContainedItemLocations,
} from "./snapshot.js";
import {
  EvalRuntimeError,
  type StmtExecContext,
} from "./types.js";

export function executeCoreStmt(
  ctx: StmtExecContext,
  stmt: Exclude<
    SceneStmt,
    { kind: "LearnStmt" | "InferStmt" | "DeceiveStmt" | "ObserveStmt" | "ForgetStmt" | "BroadcastStmt" }
  >,
): void {
  const {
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
  } = ctx;

  switch (stmt.kind) {
        case "RequiresStmt": {
          const reqIdents = new Set<string>();
          const reqWorld = new Set<string>();
          collectExprRefs(stmt.expr, reqIdents, reqWorld, program.predicates);
          for (const id of reqIdents) {
            if (program.symbols.get(id)?.kind === "Item") sceneTouchedItems.add(id);
          }
          try {
            const ok = Boolean(
              evaluateExpr(stmt.expr, program, prevSnap, currSnap, undefined, undefined, liveTraceCtx),
            );
            if (!ok) {
              diagnostics.push({
                code: "RequiresFailedError",
                severity: "error",
                message: `Precondition failed in scene "${scene.name}": ${stmt.exprSource}`,
                span: stmt.span,
                hint: "Ensure the required world/character/item state holds before this point in the scene.",
              });
            }
          } catch (err) {
            if (err instanceof EvalRuntimeError) {
              diagnostics.push({
                code: err.code,
                severity: "error",
                message: `Runtime error in scene "${scene.name}": ${err.message}`,
                span: err.span,
                ...(err.hint ? { hint: err.hint } : {}),
              });
            } else {
              throw err;
            }
          }
          break;
        }
        case "SetStmt": {
          const objName = stmt.target.object.name;
          const fieldName = stmt.target.field.name;
          let value: RuntimeValue;
          try {
            value = evaluateExpr(stmt.value, program, prevSnap, currSnap, undefined, undefined, liveTraceCtx) as RuntimeValue;
          } catch (err) {
            if (err instanceof EvalRuntimeError) {
              diagnostics.push({
                code: err.code,
                severity: "error",
                message: `Runtime error in scene "${scene.name}": ${err.message}`,
                span: err.span,
                ...(err.hint ? { hint: err.hint } : {}),
              });
              break;
            }
            throw err;
          }

          const resolvedActor = stmt.actor
            ? resolveSceneActor(stmt.actor, stmt.span, "set")
            : null;
          if (stmt.actor && !resolvedActor) {
            break;
          }

          // Trava #1: spatial validation for `set Item.prop = val by Actor`
          if (resolvedActor) {
            const targetSym = program.symbols.get(objName);
            if (targetSym?.kind === "Item") {
              const rootOwner = resolveItemRootOwner(objName, currSnap);
              const itemLoc = resolveEffectiveItemLocation(objName, currSnap);
              const actorLoc = getOwn(currSnap.characters, resolvedActor.actorId)?.location ?? null;
              if (rootOwner !== resolvedActor.actorId && (actorLoc === null || itemLoc !== actorLoc)) {
                diagnostics.push({
                  code: "RemoteItemMutationError",
                  severity: "error",
                  message: `Actor '${resolvedActor.displayName}' (at '${actorLoc ?? "null"}') cannot modify item '${objName}' (at '${itemLoc ?? "null"}', owner='${rootOwner ?? "null"}') remotely in scene "${scene.name}".`,
                  span: stmt.span,
                  hint: "Move the actor to the item's location or transfer ownership before mutating its state.",
                });
                break;
              }
            }
          }

          // Prevent changing `goal` or `arc` of a deceased character
          if (objName !== "world") {
            const targetSym = program.symbols.get(objName);
            if (targetSym?.kind === "Character" && (fieldName === "goal" || fieldName === "arc")) {
              const chState = getOwn(currSnap.characters, objName);
              if (chState && !chState.alive) {
                diagnostics.push({
                  code: "DeadActorError",
                  severity: "error",
                  message: `Dead character '${objName}' cannot change '${fieldName}' in scene "${scene.name}".`,
                  span: stmt.span,
                  hint: `Only living characters can update their '${fieldName}'.`,
                });
                break;
              }
            }
          }

          const hasStepLaws = needsStepSnapshot();
          const beforeStep = hasStepLaws ? cloneSnapshot(currSnap, scene.name) : currSnap;
          const beforeFactTruths = resolvedActor ? cloneRecord(currSnap.factTruths) : null;
          const bySuffix = resolvedActor ? ` (by ${resolvedActor.displayName})` : "";

          if (objName === "world") {
            setOwn(currSnap.world, fieldName, value);
            sceneChangedWorldVars.add(fieldName);
            recordBlame(`world.${fieldName}`, stmt.span, sceneIdx);
            sceneStepLog.push(`[set] world.${fieldName} = ${JSON.stringify(value)}${bySuffix}`);
          } else {
            const sym = program.symbols.get(objName);
            if (sym?.kind === "Item") {
              const it = getOwn(currSnap.items, objName);
              if (it?.destroyed) {
                diagnostics.push({
                  code: "DestroyedItemError",
                  severity: "error",
                  message: `Cannot modify destroyed item '${objName}' in scene "${scene.name}".`,
                  span: stmt.span,
                });
                break;
              }
              if (it) {
                sceneTouchedItems.add(objName);
                setOwn(it.custom, fieldName, value);
                recordBlame(`items.${objName}.custom.${fieldName}`, stmt.span, sceneIdx);
                sceneStepLog.push(`[set] ${objName}.${fieldName} = ${JSON.stringify(value)}${bySuffix}`);
              }
            } else {
              const ch = getOwn(currSnap.characters, objName);
              if (ch) {
                activeCharacterIds.add(objName);
                if (fieldName === "alive") {
                  ch.alive = Boolean(value);
                  recordBlame(`characters.${objName}.alive`, stmt.span, sceneIdx);
                  sceneStepLog.push(`[set] ${objName}.alive = ${String(ch.alive)}${bySuffix}`);
                } else if (fieldName === "goal") {
                  ch.goal = String(value);
                  recordBlame(`characters.${objName}.goal`, stmt.span, sceneIdx);
                  sceneStepLog.push(`[set] ${objName}.goal = ${JSON.stringify(ch.goal)}${bySuffix}`);
                } else if (fieldName === "arc") {
                  ch.arc = String(value);
                  recordBlame(`characters.${objName}.arc`, stmt.span, sceneIdx);
                  sceneStepLog.push(`[set] ${objName}.arc = ${JSON.stringify(ch.arc)}${bySuffix}`);
                } else if (fieldName === "location") {
                  const oldLoc = ch.location;
                  const newLoc = value as string | null;
                  const res = moveCharactersWithAttachments([objName], newLoc, stmt.span);
                  if (res.moved.length > 0) {
                    const attNote =
                      res.followers.length > 0 ? ` (+attached: ${res.followers.join(", ")})` : "";
                    sceneStepLog.push(
                      `[move] ${ch.persona ?? objName}: ${oldLoc ?? "null"} -> ${newLoc ?? "null"}${attNote}${bySuffix}`,
                    );
                  }
                } else {
                  setOwn(ch.custom, fieldName, value);
                  recordBlame(`characters.${objName}.custom.${fieldName}`, stmt.span, sceneIdx);
                  sceneStepLog.push(`[set] ${objName}.${fieldName} = ${JSON.stringify(value)}${bySuffix}`);
                }
              }
            }
          }
          syncSceneFacts(stmt.span, true);
          // Causal self-knowledge: actor automatically knows derived facts whose truth flipped by their action (iterate to fixed point)
          if (resolvedActor && beforeFactTruths) {
            const actorState = getOwn(currSnap.characters, resolvedActor.actorId);
            if (actorState && actorState.alive) {
              let prevTruthSnapshot = beforeFactTruths;
              for (let pass = 0; pass < 8; pass++) {
                let learnedAny = false;
                for (const factId of program.derivedFactOrder) {
                  const prevT = getOwn(prevTruthSnapshot, factId);
                  const nowT = getOwn(currSnap.factTruths, factId);
                  if (nowT !== undefined && prevT !== nowT) {
                    setOwn(actorState.knowledge, factId, nowT ? "Knows" : "KnowsFalse");
                    sceneTouchedFacts.add(factId);
                    recordBlame(`characters.${resolvedActor.actorId}.knowledge[${factId}]`, stmt.span, sceneIdx);
                    learnedAny = true;
                  }
                }
                if (!learnedAny) break;
                prevTruthSnapshot = cloneRecord(currSnap.factTruths);
                syncSceneFacts(stmt.span, true);
              }
            }
          }
          checkStepLaws(stmt.span, beforeStep);
          break;
        }
        case "BatchSetStmt": {
          const fieldName = stmt.field.name;
          let value: RuntimeValue;
          try {
            value = evaluateExpr(stmt.value, program, ctx.getSceneEvalPrevSnap(), currSnap, undefined, undefined, liveTraceCtx) as RuntimeValue;
          } catch (err) {
            if (err instanceof EvalRuntimeError) {
              diagnostics.push({
                code: err.code,
                severity: "error",
                message: `Runtime error in scene "${scene.name}": ${err.message}`,
                span: err.span,
                ...(err.hint ? { hint: err.hint } : {}),
              });
              break;
            }
            throw err;
          }
          const resolvedActor = stmt.actor
            ? resolveSceneActor(stmt.actor, stmt.span, "set")
            : null;
          if (stmt.actor && !resolvedActor) break;

          const beforeStep = needsStepSnapshot() ? cloneSnapshot(currSnap, scene.name) : currSnap;
          const beforeFactTruths = resolvedActor ? cloneRecord(currSnap.factTruths) : null;
          const bySuffix = resolvedActor ? ` (by ${resolvedActor.displayName})` : "";
          const mutatedLabels: string[] = [];
          const batchMoveCharIds: string[] = [];

          for (const obj of stmt.objects) {
            const objName = obj.name;
            if (objName === "world") {
              setOwn(currSnap.world, fieldName, value);
              sceneChangedWorldVars.add(fieldName);
              recordBlame(`world.${fieldName}`, stmt.span, sceneIdx);
              mutatedLabels.push("world");
              continue;
            }
            const sym = program.symbols.get(objName);
            if (sym?.kind === "Item") {
              if (resolvedActor) {
                const rootOwner = resolveItemRootOwner(objName, currSnap);
                const itemLoc = resolveEffectiveItemLocation(objName, currSnap);
                const actorLoc = getOwn(currSnap.characters, resolvedActor.actorId)?.location ?? null;
                if (rootOwner !== resolvedActor.actorId && (actorLoc === null || itemLoc !== actorLoc)) {
                  diagnostics.push({
                    code: "RemoteItemMutationError",
                    severity: "error",
                    message: `Actor '${resolvedActor.displayName}' cannot modify item '${objName}' remotely in scene "${scene.name}".`,
                    span: stmt.span,
                  });
                  continue;
                }
              }
              const it = getOwn(currSnap.items, objName);
              if (it?.destroyed) {
                diagnostics.push({
                  code: "DestroyedItemError",
                  severity: "error",
                  message: `Cannot modify destroyed item '${objName}' in scene "${scene.name}".`,
                  span: stmt.span,
                });
                continue;
              }
              if (it) {
                sceneTouchedItems.add(objName);
                setOwn(it.custom, fieldName, value);
                recordBlame(`items.${objName}.custom.${fieldName}`, stmt.span, sceneIdx);
                mutatedLabels.push(objName);
              }
            } else if (sym?.kind === "Character") {
              const ch = getOwn(currSnap.characters, objName);
              if (!ch) continue;
              if ((fieldName === "goal" || fieldName === "arc") && !ch.alive) {
                diagnostics.push({
                  code: "DeadActorError",
                  severity: "error",
                  message: `Dead character '${objName}' cannot change '${fieldName}' in scene "${scene.name}".`,
                  span: stmt.span,
                });
                continue;
              }
              activeCharacterIds.add(objName);
              if (fieldName === "alive") {
                ch.alive = Boolean(value);
                recordBlame(`characters.${objName}.alive`, stmt.span, sceneIdx);
              } else if (fieldName === "goal") {
                ch.goal = String(value);
                recordBlame(`characters.${objName}.goal`, stmt.span, sceneIdx);
              } else if (fieldName === "arc") {
                ch.arc = String(value);
                recordBlame(`characters.${objName}.arc`, stmt.span, sceneIdx);
              } else if (fieldName === "location") {
                batchMoveCharIds.push(objName);
                continue;
              } else {
                setOwn(ch.custom, fieldName, value);
                recordBlame(`characters.${objName}.custom.${fieldName}`, stmt.span, sceneIdx);
              }
              mutatedLabels.push(ch.persona ?? objName);
            }
          }
          if (batchMoveCharIds.length > 0) {
            const newLoc = value as string | null;
            const res = moveCharactersWithAttachments(batchMoveCharIds, newLoc, stmt.span);
            if (res.moved.length > 0) {
              const attNote =
                res.followers.length > 0 ? ` (+attached: ${res.followers.join(", ")})` : "";
              sceneStepLog.push(
                `[move] ${res.moved.join(", ")} -> ${newLoc ?? "null"}${attNote}${bySuffix}`,
              );
            }
          }
          if (mutatedLabels.length > 0) {
            sceneStepLog.push(`[set] [${mutatedLabels.join(", ")}].${fieldName} = ${JSON.stringify(value)}${bySuffix}`);
          }
          syncSceneFacts(stmt.span, true);
          if (resolvedActor && beforeFactTruths) {
            const actorState = getOwn(currSnap.characters, resolvedActor.actorId);
            if (actorState && actorState.alive) {
              let learnedAny = false;
              for (const factId of program.derivedFactOrder) {
                const prevT = getOwn(beforeFactTruths, factId);
                const nowT = getOwn(currSnap.factTruths, factId);
                if (nowT !== undefined && prevT !== nowT) {
                  setOwn(actorState.knowledge, factId, nowT ? "Knows" : "KnowsFalse");
                  sceneTouchedFacts.add(factId);
                  recordBlame(`characters.${resolvedActor.actorId}.knowledge[${factId}]`, stmt.span, sceneIdx);
                  learnedAny = true;
                }
              }
              if (learnedAny) syncSceneFacts(stmt.span, true);
            }
          }
          checkStepLaws(stmt.span, beforeStep);
          break;
        }
        case "MoveStmt": {
          const newLoc = stmt.to ? stmt.to.name : null;
          const beforeStep = needsStepSnapshot() ? cloneSnapshot(currSnap, scene.name) : currSnap;
          const res = moveCharactersWithAttachments(
            stmt.characters.map((c) => c.name),
            newLoc,
            stmt.span,
          );
          if (res.moved.length > 0) {
            const attNote =
              res.followers.length > 0 ? ` (+attached: ${res.followers.join(", ")})` : "";
            sceneStepLog.push(`[move] ${res.moved.join(", ")} -> ${newLoc ?? "null"}${attNote}`);
          }
          syncSceneFacts(stmt.span, true);
          checkStepLaws(stmt.span, beforeStep);
          break;
        }
        case "TransferStmt": {
          const item = getOwn(currSnap.items, stmt.item.name);
          if (item) {
            if (item.destroyed) {
              diagnostics.push({
                code: "DestroyedItemError",
                severity: "error",
                message: `Cannot transfer destroyed item '${stmt.item.name}' in scene "${scene.name}".`,
                span: stmt.span,
              });
              break;
            }
            const fromId = item.owner;
            if (fromId !== null) activeCharacterIds.add(fromId);
            const fromContainerId = item.container;
            sceneTouchedItems.add(stmt.item.name);
            if (fromContainerId !== null) sceneTouchedItems.add(fromContainerId);
            if (stmt.to && program.symbols.get(stmt.to.name)?.kind === "Item") {
              sceneTouchedItems.add(stmt.to.name);
            }
            const fromLoc = resolveEffectiveItemLocation(stmt.item.name, currSnap);
            const stepLawsActive = needsStepSnapshot();
            // Lazy snapshot clone: avoid full deep copy unless step laws are active or an override triggers
            let beforeStep: Snapshot = currSnap;
            if (stepLawsActive || stmt.inlineOverride || sceneOverrides.has("PhysicalTransfer")) {
              beforeStep = cloneSnapshot(currSnap, scene.name);
            }

            let physicalViolation: string | null = null;
            let ruleStateValues: RuleStateValue[] = [];

            if (stmt.to) {
              const toId = stmt.to.name;
              const toSym = program.symbols.get(toId);
              if (toSym?.kind === "Character") activeCharacterIds.add(toId);
              if (toSym?.kind === "Item") {
                const toItem = getOwn(currSnap.items, toId);
                if (toItem?.destroyed) {
                  diagnostics.push({
                    code: "DestroyedItemError",
                    severity: "error",
                    message: `Cannot transfer '${stmt.item.name}' into destroyed item '${toId}' in scene "${scene.name}".`,
                    span: stmt.span,
                  });
                  break;
                }
                if (toId === stmt.item.name || isItemAncestorOf(stmt.item.name, toId, currSnap)) {
                  diagnostics.push({
                    code: "CyclicItemContainerError",
                    severity: "error",
                    message: `Cannot transfer '${stmt.item.name}' into '${toId}': would create a container cycle.`,
                    span: stmt.span,
                    hint: "Items cannot contain themselves directly or indirectly.",
                  });
                  break;
                }
                const toRootOwner = resolveItemRootOwner(toId, currSnap);
                const toOwnerState = toRootOwner ? getOwn(currSnap.characters, toRootOwner) : undefined;
                const toLoc = resolveEffectiveItemLocation(toId, currSnap);
                if (toOwnerState && !toOwnerState.alive) {
                  if (isTargetScene && permanentlyOverridden.has("PhysicalTransfer")) {
                    diagnostics.push({
                      code: "TransferToDead",
                      severity: "warning",
                      message: `Transferring item '${stmt.item.name}' into container '${toId}' owned by deceased character '${toRootOwner}' in scene "${scene.name}".`,
                      span: stmt.span,
                    });
                  }
                  physicalViolation = `Container '${toId}' is owned by deceased character '${toRootOwner}'.`;
                } else if (
                  (fromId !== null || fromContainerId !== null || fromLoc !== null) &&
                  (fromLoc === null || toLoc === null || fromLoc !== toLoc)
                ) {
                  physicalViolation = `Cannot place '${stmt.item.name}' (${fromLoc ?? "null"}) inside '${toId}' (${toLoc ?? "null"}): different or unknown locations.`;
                }
                ruleStateValues = [
                  { path: `${stmt.item.name}.owner`, value: fromId },
                  { path: `${stmt.item.name}.container`, value: fromContainerId },
                  { path: `${stmt.item.name}.location`, value: fromLoc },
                  { path: `${toId}.location`, value: toLoc },
                ];

                item.owner = null;
                item.container = toId;
                item.location = toLoc;
                recordBlame(`items.${stmt.item.name}.owner`, stmt.span, sceneIdx);
                recordBlame(`items.${stmt.item.name}.container`, stmt.span, sceneIdx);
                recordBlame(`items.${stmt.item.name}.location`, stmt.span, sceneIdx);
                syncContainedItemLocations(
                  stmt.item.name,
                  toLoc,
                  currSnap,
                  stmt.span,
                  sceneIdx,
                  recordBlame,
                );
              } else {
                const recipient = getOwn(currSnap.characters, toId);
                if (recipient && !recipient.alive) {
                  if (isTargetScene && permanentlyOverridden.has("PhysicalTransfer")) {
                    diagnostics.push({
                      code: "TransferToDead",
                      severity: "warning",
                      message: `Transferring item '${stmt.item.name}' to deceased character '${toId}' in scene "${scene.name}".`,
                      span: stmt.span,
                      hint: "Verify if placing an item on a deceased character is intentional, or add a law to forbid it.",
                    });
                  }
                  physicalViolation = `Recipient '${toId}' is deceased.`;
                } else if (recipient && fromId !== null && fromId !== toId) {
                  // Looting from a deceased owner IS allowed as long as locations match!
                  const fromChar = getOwn(currSnap.characters, fromId);
                  const fLoc = fromChar?.location ?? null;
                  const tLoc = recipient.location;
                  if (fLoc === null || tLoc === null || fLoc !== tLoc) {
                    physicalViolation = `Cannot transfer '${stmt.item.name}' from '${fromId}' (${fLoc ?? "null"}) to '${toId}' (${tLoc ?? "null"}): different or unknown locations.`;
                  }
                  ruleStateValues = [
                    { path: `${stmt.item.name}.owner`, value: fromId },
                    { path: `${fromId}.location`, value: fLoc },
                    { path: `${toId}.location`, value: tLoc },
                    { path: `${toId}.alive`, value: recipient.alive },
                  ];
                } else if (recipient && fromId === null && (fromContainerId !== null || fromLoc !== null)) {
                  if (fromLoc === null || recipient.location === null || fromLoc !== recipient.location) {
                    physicalViolation = `Cannot pick up '${stmt.item.name}' (${fromContainerId ? `in ${fromContainerId}, ` : ""}at '${fromLoc ?? "null"}') from '${recipient.location ?? "null"}'.`;
                  }
                  ruleStateValues = [
                    { path: `${stmt.item.name}.owner`, value: null },
                    { path: `${stmt.item.name}.container`, value: fromContainerId },
                    { path: `${stmt.item.name}.location`, value: fromLoc },
                    { path: `${toId}.location`, value: recipient.location },
                    { path: `${toId}.alive`, value: recipient.alive },
                  ];
                }
                if (ruleStateValues.length === 0 && recipient) {
                  ruleStateValues = [
                    { path: `${stmt.item.name}.owner`, value: fromId },
                    { path: `${stmt.item.name}.location`, value: fromLoc },
                    { path: `${toId}.location`, value: recipient.location },
                    { path: `${toId}.alive`, value: recipient.alive },
                  ];
                }

                const newLoc = recipient?.location ?? null;
                item.owner = toId;
                item.container = null;
                item.location = newLoc;
                recordBlame(`items.${stmt.item.name}.owner`, stmt.span, sceneIdx);
                recordBlame(`items.${stmt.item.name}.container`, stmt.span, sceneIdx);
                recordBlame(`items.${stmt.item.name}.location`, stmt.span, sceneIdx);
                syncContainedItemLocations(
                  stmt.item.name,
                  newLoc,
                  currSnap,
                  stmt.span,
                  sceneIdx,
                  recordBlame,
                );
              }

              if (stmt.inlineOverride && permanentlyOverridden.has("PhysicalTransfer")) {
                if (isTargetScene) {
                  const permInfo = permanentlyOverridden.get("PhysicalTransfer")!;
                  diagnostics.push({
                    code: "RedundantOverride",
                    severity: "warning",
                    message: `Redundant inline override for law 'PhysicalTransfer' in scene "${scene.name}" (already permanently overridden in scene "${permInfo.sceneName}").`,
                    span: stmt.inlineOverride.span,
                    related: [
                      {
                        message: `Permanent override declared in scene "${permInfo.sceneName}" here.`,
                        span: permInfo.stmt.span,
                      },
                    ],
                  });
                }
              } else if (physicalViolation && !permanentlyOverridden.has("PhysicalTransfer")) {
                if (stmt.inlineOverride) {
                  const inlineEntry = makeInlineOverrideEntry("PhysicalTransfer", stmt.inlineOverride);
                  recordOverrideUse(
                    inlineEntry,
                    BUILTIN_LAWS.PhysicalTransfer,
                    beforeStep,
                    currSnap,
                    ruleStateValues,
                    stmt.span.start.offset,
                  );
                } else {
                  const ov = sceneOverrides.get("PhysicalTransfer");
                  if (ov) {
                    recordOverrideUse(
                      ov,
                      BUILTIN_LAWS.PhysicalTransfer,
                      beforeStep,
                      currSnap,
                      ruleStateValues,
                      stmt.span.start.offset,
                    );
                  } else {
                    diagnostics.push({
                      code: "LawViolationError",
                      severity: "error",
                      message: `Scene "${scene.name}" violates built-in law 'PhysicalTransfer': ${physicalViolation}`,
                      span: stmt.span,
                      hint: `Move the entities to the same location, add inline \`override because "..."\`, or add \`override PhysicalTransfer because "..."\`.`,
                    });
                  }
                }
              } else if (stmt.inlineOverride && isTargetScene) {
                diagnostics.push({
                  code: "UnnecessaryOverride",
                  severity: "warning",
                  message: `Unnecessary override: built-in law 'PhysicalTransfer' was not violated by this transfer in scene "${scene.name}".`,
                  span: stmt.inlineOverride.span,
                  hint: `Built-in law 'PhysicalTransfer' rule held (${BUILTIN_LAWS.PhysicalTransfer.ruleSource}). Remove this inline override to keep the script clean.`,
                });
              }
            } else {
              // When dropped, item inherits its previous owner/container effective location
              item.location = fromLoc;
              item.owner = null;
              item.container = null;
              recordBlame(`items.${stmt.item.name}.owner`, stmt.span, sceneIdx);
              recordBlame(`items.${stmt.item.name}.container`, stmt.span, sceneIdx);
              recordBlame(`items.${stmt.item.name}.location`, stmt.span, sceneIdx);
              syncContainedItemLocations(
                stmt.item.name,
                fromLoc,
                currSnap,
                stmt.span,
                sceneIdx,
                recordBlame,
              );
              if (stmt.inlineOverride && isTargetScene) {
                if (permanentlyOverridden.has("PhysicalTransfer")) {
                  const permInfo = permanentlyOverridden.get("PhysicalTransfer")!;
                  diagnostics.push({
                    code: "RedundantOverride",
                    severity: "warning",
                    message: `Redundant inline override for law 'PhysicalTransfer' in scene "${scene.name}" (already permanently overridden in scene "${permInfo.sceneName}").`,
                    span: stmt.inlineOverride.span,
                    related: [
                      {
                        message: `Permanent override declared in scene "${permInfo.sceneName}" here.`,
                        span: permInfo.stmt.span,
                      },
                    ],
                  });
                } else {
                  diagnostics.push({
                    code: "UnnecessaryOverride",
                    severity: "warning",
                    message: `Unnecessary override: built-in law 'PhysicalTransfer' was not violated by this transfer in scene "${scene.name}".`,
                    span: stmt.inlineOverride.span,
                    hint: `Built-in law 'PhysicalTransfer' rule held (${BUILTIN_LAWS.PhysicalTransfer.ruleSource}). Remove this inline override to keep the script clean.`,
                  });
                }
              }
            }
            sceneStepLog.push(
              `[transfer] ${stmt.item.name}: ${fromId ?? (fromContainerId ? `in ${fromContainerId}` : fromLoc ?? "null")} -> ${stmt.to ? stmt.to.name : "null"}`,
            );
            syncSceneFacts(stmt.span, true);
            checkStepLaws(stmt.span, beforeStep);
          }
          break;
        }
        case "AttachStmt": {
          const resolvedHost = resolveCharIdOrPersona(stmt.host, stmt.span, "attach");
          if (!resolvedHost) break;
          const hostCharId = resolvedHost.charId;
          const hostState = getOwn(currSnap.characters, hostCharId);
          if (!hostState) break;
          activeCharacterIds.add(hostCharId);
          const beforeStep = needsStepSnapshot() ? cloneSnapshot(currSnap, scene.name) : currSnap;
          const attachedLabels: string[] = [];
          for (const ent of stmt.entities) {
            const resolvedEnt = resolveCharIdOrPersona(ent, stmt.span, "attach");
            if (!resolvedEnt) continue;
            const entCharId = resolvedEnt.charId;
            const entState = getOwn(currSnap.characters, entCharId);
            if (!entState) continue;
            if (entCharId === hostCharId || isAncestorAttached(entCharId, hostCharId)) {
              diagnostics.push({
                code: "CyclicAttachmentError",
                severity: "error",
                message: `Cannot attach '${entCharId}' to '${hostCharId}': would create an attachment cycle.`,
                span: stmt.span,
                hint: "Attached entities must form an acyclic tree.",
              });
              continue;
            }
            if (entState.location !== hostState.location) {
              diagnostics.push({
                code: "AttachmentLocationError",
                severity: "error",
                message: `Cannot attach '${entCharId}' (at '${entState.location ?? "null"}') to '${hostCharId}' (at '${hostState.location ?? "null"}'): different locations in scene "${scene.name}".`,
                span: stmt.span,
                hint: "Move both characters to the same location before calling 'attach'.",
              });
              continue;
            }
            activeCharacterIds.add(entCharId);
            entState.attached_to = hostCharId;
            recordBlame(`characters.${entCharId}.attached_to`, stmt.span, sceneIdx);
            attachedLabels.push(resolvedEnt.displayName);
          }
          if (attachedLabels.length > 0) {
            sceneStepLog.push(`[attach] ${attachedLabels.join(", ")} -> ${resolvedHost.displayName}`);
          }
          syncSceneFacts(stmt.span, true);
          checkStepLaws(stmt.span, beforeStep);
          break;
        }
        case "DetachStmt": {
          const beforeStep = needsStepSnapshot() ? cloneSnapshot(currSnap, scene.name) : currSnap;
          const detachedLabels: string[] = [];
          for (const ent of stmt.entities) {
            const resolvedEnt = resolveCharIdOrPersona(ent, stmt.span, "detach");
            if (!resolvedEnt) continue;
            const entCharId = resolvedEnt.charId;
            const entState = getOwn(currSnap.characters, entCharId);
            if (!entState) continue;
            activeCharacterIds.add(entCharId);
            delete entState.attached_to;
            recordBlame(`characters.${entCharId}.attached_to`, stmt.span, sceneIdx);
            detachedLabels.push(resolvedEnt.displayName);
          }
          if (detachedLabels.length > 0) {
            sceneStepLog.push(`[detach] ${detachedLabels.join(", ")}`);
          }
          syncSceneFacts(stmt.span, true);
          checkStepLaws(stmt.span, beforeStep);
          break;
        }
        case "DestroyStmt": {
          const itemId = stmt.item.name;
          const item = getOwn(currSnap.items, itemId);
          if (!item) break;
          if (item.destroyed) {
            diagnostics.push({
              code: "AlreadyDestroyedError",
              severity: "error",
              message: `Item '${itemId}' is already destroyed in scene "${scene.name}".`,
              span: stmt.span,
            });
            break;
          }
          const resolvedActor = stmt.actor
            ? resolveSceneActor(stmt.actor, stmt.span, "destroy")
            : null;
          if (stmt.actor && !resolvedActor) break;
          if (resolvedActor) {
            const rootOwner = resolveItemRootOwner(itemId, currSnap);
            const itemLoc = resolveEffectiveItemLocation(itemId, currSnap);
            const actorLoc = getOwn(currSnap.characters, resolvedActor.actorId)?.location ?? null;
            if (rootOwner !== resolvedActor.actorId && (actorLoc === null || itemLoc !== actorLoc)) {
              diagnostics.push({
                code: "RemoteItemMutationError",
                severity: "error",
                message: `Actor '${resolvedActor.displayName}' (at '${actorLoc ?? "null"}') cannot destroy item '${itemId}' (at '${itemLoc ?? "null"}', owner='${rootOwner ?? "null"}') remotely in scene "${scene.name}".`,
                span: stmt.span,
                hint: "Move the actor to the item's location or transfer ownership before destroying it.",
              });
              break;
            }
          }
          const beforeStep = needsStepSnapshot() ? cloneSnapshot(currSnap, scene.name) : currSnap;
          const beforeFactTruths = resolvedActor ? cloneRecord(currSnap.factTruths) : null;
          const fromLoc = resolveEffectiveItemLocation(itemId, currSnap);
          if (item.owner !== null) activeCharacterIds.add(item.owner);
          // Release any directly contained items onto the destroyed container's effective location
          sceneTouchedItems.add(itemId);
          for (const [childId, child] of Object.entries(currSnap.items)) {
            if (child.container === itemId) {
              sceneTouchedItems.add(childId);
              child.container = null;
              child.location = fromLoc;
              recordBlame(`items.${childId}.container`, stmt.span, sceneIdx);
              recordBlame(`items.${childId}.location`, stmt.span, sceneIdx);
              syncContainedItemLocations(childId, fromLoc, currSnap, stmt.span, sceneIdx, recordBlame);
            }
          }
          item.destroyed = true;
          item.owner = null;
          item.container = null;
          item.location = null;
          recordBlame(`items.${itemId}.destroyed`, stmt.span, sceneIdx);
          recordBlame(`items.${itemId}.owner`, stmt.span, sceneIdx);
          recordBlame(`items.${itemId}.container`, stmt.span, sceneIdx);
          recordBlame(`items.${itemId}.location`, stmt.span, sceneIdx);
          const bySuffix = resolvedActor ? ` (by ${resolvedActor.displayName})` : "";
          sceneStepLog.push(`[destroy] ${itemId}${bySuffix}`);
          syncSceneFacts(stmt.span, true);
          if (resolvedActor && beforeFactTruths) {
            const actorState = getOwn(currSnap.characters, resolvedActor.actorId);
            if (actorState && actorState.alive) {
              let prevTruthSnapshot = beforeFactTruths;
              for (let pass = 0; pass < 8; pass++) {
                let learnedAny = false;
                for (const factId of program.derivedFactOrder) {
                  const prevT = getOwn(prevTruthSnapshot, factId);
                  const nowT = getOwn(currSnap.factTruths, factId);
                  if (nowT !== undefined && prevT !== nowT) {
                    setOwn(actorState.knowledge, factId, nowT ? "Knows" : "KnowsFalse");
                    sceneTouchedFacts.add(factId);
                    recordBlame(`characters.${resolvedActor.actorId}.knowledge[${factId}]`, stmt.span, sceneIdx);
                    learnedAny = true;
                  }
                }
                if (!learnedAny) break;
                prevTruthSnapshot = cloneRecord(currSnap.factTruths);
                syncSceneFacts(stmt.span, true);
              }
            }
          }
          checkStepLaws(stmt.span, beforeStep);
          break;
        }
        case "CheckpointStmt": {
          const label = stmt.label.name;
          const cpKeys = new Set<string>(activeCheckpoints.keys());
          cpKeys.add(label);
          activeCheckpoints.set(label, {
            label,
            snapshot: cloneSnapshot(currSnap, scene.name),
            factLatches: new Map(sceneFactLatches),
            onceLatches: new Map(sceneOnceLatches),
            permanentlyOverridden: new Map(permanentlyOverridden),
            checkpointKeys: cpKeys,
            appliedOverridesLength: appliedOverrideRecords.length,
            mainSnapshotsLength: mainSnapshots.length,
            mainSceneEntriesLength: mainSceneEntries.length,
            openSetups: new Map(openSetups),
            paidOffSetups: new Set(paidOffSetups),
            relationHistory: new Map(
              [...relationHistory.entries()].map(([k, v]) => [k, [...v]]),
            ),
          });
          sceneStepLog.push(`[checkpoint] ${label}`);
          break;
        }
        case "RewindStmt": {
          const cp = activeCheckpoints.get(stmt.label.name);
          if (!cp) {
            diagnostics.push({
              code: "UndefinedCheckpointError",
              severity: "error",
              message: `Cannot rewind to undefined checkpoint '${stmt.label.name}' in scene "${scene.name}".`,
              span: stmt.label.span,
              hint: `Declare \`checkpoint ${stmt.label.name}\` earlier on the same timeline before calling \`rewind ${stmt.label.name}\`.`,
            });
            break;
          }

          const beforeRewindSnap = cloneSnapshot(currSnap, scene.name);

          // Capture kept characters' knowledge BEFORE resetting world state (selective time-loop semantics)
          const keptCharIds = new Set<string>();
          if (stmt.keepKnowledge.kind === "all") {
            for (const cId of Object.keys(currSnap.characters)) {
              keptCharIds.add(cId);
            }
          } else if (stmt.keepKnowledge.kind === "characters") {
            for (const target of stmt.keepKnowledge.targets) {
              const sym = program.symbols.get(target.name);
              if (sym?.kind === "Persona") {
                const pMeta = getOwn(program.personas, sym.name);
                if (pMeta) keptCharIds.add(pMeta.character);
              } else {
                keptCharIds.add(target.name);
              }
            }
          }
          const savedKnowledge = new Map<string, Record<string, EpistemicState>>();
          for (const cId of keptCharIds) {
            const c = getOwn(currSnap.characters, cId);
            if (c) savedKnowledge.set(cId, cloneRecord(c.knowledge));
          }

          // Full reset of world, characters, items, truths, publicFacts, and monotonic latches to checkpoint
          const restored = cloneSnapshot(cp.snapshot, scene.name);
          const rewindDiff = computeSnapshotDiff(beforeRewindSnap, restored);
          for (const ch of rewindDiff) {
            if (ch.path.startsWith("world.")) {
              sceneChangedWorldVars.add(ch.path.slice("world.".length));
            } else if (ch.path.startsWith("facts.")) {
              const m = /^facts\.([^.[]+)/.exec(ch.path);
              if (m) sceneTouchedFacts.add(m[1]!);
            } else if (ch.path.startsWith("items.")) {
              const m = /^items\.([^.[]+)/.exec(ch.path);
              if (m) sceneTouchedItems.add(m[1]!);
            } else if (ch.path.includes(".knowledge[")) {
              const m = /\.knowledge\[([^\]]+)\]/.exec(ch.path);
              if (m) sceneTouchedFacts.add(m[1]!);
            }
          }

          currSnap.world = restored.world;
          currSnap.characters = restored.characters;
          currSnap.items = restored.items;
          currSnap.factTruths = restored.factTruths;
          currSnap.publicFacts = restored.publicFacts;

          sceneFactLatches.clear();
          for (const [k, v] of cp.factLatches.entries()) sceneFactLatches.set(k, v);
          sceneOnceLatches.clear();
          for (const [k, v] of cp.onceLatches.entries()) sceneOnceLatches.set(k, v);
          if (cp.openSetups) {
            openSetups.clear();
            for (const [k, v] of cp.openSetups.entries()) openSetups.set(k, v);
          }
          if (cp.paidOffSetups) {
            paidOffSetups.clear();
            for (const k of cp.paidOffSetups.values()) paidOffSetups.add(k);
          }
          if (cp.relationHistory) {
            relationHistory.clear();
            for (const [k, v] of cp.relationHistory.entries()) relationHistory.set(k, [...v]);
          }

          // Prune future checkpoints created after the target checkpoint
          for (const existingLabel of [...activeCheckpoints.keys()]) {
            if (!cp.checkpointKeys.has(existingLabel)) {
              activeCheckpoints.delete(existingLabel);
            }
          }

          // Clear same-scene blame entries so post-rewind diagnostics don't point at erased mutations
          for (const [path, info] of [...blameMap.entries()]) {
            if (info.sceneIndex === sceneIdx) {
              blameMap.delete(path);
            }
          }

          if (!isIsolatedTimeline) {
            permanentlyOverridden.clear();
            for (const [k, v] of cp.permanentlyOverridden.entries()) {
              permanentlyOverridden.set(k, v);
            }
            mainSnapshots.length = Math.min(mainSnapshots.length, cp.mainSnapshotsLength);
            mainSnapshotSceneIndices.length = Math.min(
              mainSnapshotSceneIndices.length,
              cp.mainSnapshotsLength,
            );
            mainSceneEntries.length = Math.min(mainSceneEntries.length, cp.mainSceneEntriesLength);
            appliedOverrideRecords.length = Math.min(
              appliedOverrideRecords.length,
              cp.appliedOverridesLength,
            );
            ctx.setSceneEvalPrevSnap(cloneSnapshot(cp.snapshot, cp.snapshot.sceneName));
            ctx.setRewoundInScene(true);
            // Rebuild liveTraceCtx immediately so `once(...)` never reads erased snapshots!
            liveTraceCtx.snapshots = [...mainSnapshots, currSnap];
            liveTraceCtx.currentIndex = mainSnapshots.length;
            liveTraceCtx.snapshotSceneIndices = [...mainSnapshotSceneIndices, sceneIdx];
          } else {
            liveTraceCtx.snapshots = [cp.snapshot, currSnap];
            liveTraceCtx.currentIndex = 1;
            liveTraceCtx.snapshotSceneIndices = [sceneIdx, sceneIdx];
          }

          // Re-apply kept characters' knowledge first, update derived facts depending on kept knowledge, then degrade remaining conflicts
          for (const [cId, preKnow] of savedKnowledge.entries()) {
            const ch = getOwn(currSnap.characters, cId);
            if (!ch) continue;
            activeCharacterIds.add(cId);
            for (const [fId, kState] of Object.entries(preKnow)) {
              setOwn(ch.knowledge, fId, kState);
              if (kState !== "Unaware") sceneTouchedFacts.add(fId);
              recordBlame(`characters.${cId}.knowledge[${fId}]`, stmt.span, sceneIdx);
            }
          }
          syncSceneFacts(stmt.span, false);
          for (const [cId, preKnow] of savedKnowledge.entries()) {
            const ch = getOwn(currSnap.characters, cId);
            if (!ch) continue;
            for (const [fId, kState] of Object.entries(preKnow)) {
              const restoredTruth = getOwn(currSnap.factTruths, fId);
              let finalState: EpistemicState = kState;
              if (kState === "Knows" && restoredTruth === false) {
                finalState = "Believes";
              } else if (kState === "KnowsFalse" && restoredTruth === true) {
                finalState = "Disbelieves";
              }
              setOwn(ch.knowledge, fId, finalState);
            }
          }
          syncSceneFacts(stmt.span, true);

          const keptDesc =
            stmt.keepKnowledge.kind === "all"
              ? " (keeping knowledge of all)"
              : stmt.keepKnowledge.kind === "characters"
                ? ` (keeping knowledge of [${stmt.keepKnowledge.targets.map((t) => t.name).join(", ")}])`
                : "";
          sceneStepLog.push(`[rewind] ${cp.label}${keptDesc}`);
          // Rewind restores an already-validated temporal anchor: validate state invariants
          // on the restored snapshot without firing forward-transition `prev.*` step laws.
          checkStepLaws(stmt.span, currSnap);
          break;
        }
        case "AllowStmt":
          // Already pre-collected at the start of the scene (NEVER blind-skips audit)
          break;
        case "AssumeStmt": {
          const ch = getOwn(currSnap.characters, stmt.character.name);
          if (ch) {
            activeCharacterIds.add(stmt.character.name);
            if (!ch.alive) {
              diagnostics.push({
                code: "DeadAssumeError",
                severity: "error",
                message: `Dead character '${stmt.character.name}' cannot assume persona '${stmt.persona.name}' in scene "${scene.name}".`,
                span: stmt.span,
                hint: "Deceased characters cannot put on a mask or adopt a persona.",
              });
              break;
            }
            const hasStepLaws = needsStepSnapshot();
            const beforeStep = hasStepLaws ? cloneSnapshot(currSnap, scene.name) : currSnap;
            ch.persona = stmt.persona.name;
            recordBlame(`characters.${stmt.character.name}.persona`, stmt.span, sceneIdx);
            sceneStepLog.push(`[assume] ${stmt.character.name} as ${stmt.persona.name}`);
            syncSceneFacts(stmt.span, true);
            checkStepLaws(stmt.span, beforeStep);
          }
          break;
        }
        case "UnmaskStmt": {
          const ch = getOwn(currSnap.characters, stmt.character.name);
          if (ch) {
            activeCharacterIds.add(stmt.character.name);
            // Unmasking works on BOTH living and deceased characters!
            const prevPersona = ch.persona;
            const beforeStep =
              needsStepSnapshot() || prevPersona !== null
                ? cloneSnapshot(currSnap, scene.name)
                : currSnap;
            ch.persona = null;
            recordBlame(`characters.${stmt.character.name}.persona`, stmt.span, sceneIdx);
            sceneStepLog.push(`[unmask] ${stmt.character.name}`);
            syncSceneFacts(stmt.span, true);
            checkStepLaws(stmt.span, beforeStep);
            if (prevPersona !== null) {
              checkUnmaskLaws(stmt.character.name, stmt.span, beforeStep);
            }
          }
          break;
        }
        case "OverrideStmt":
          // Already pre-collected at the start of the scene (Travinha #2)
          break;
        case "ActionStmt": {
          let actorId: string | null = null;
          let personaId: string | null = null;
          let displayName: string | undefined;
          if (stmt.actor) {
            const resolved = resolveSceneActor(stmt.actor, stmt.span, "action");
            if (!resolved) break;
            actorId = resolved.actorId;
            personaId = resolved.activePersona;
            displayName = resolved.displayName;
          }
          sceneActions.push({
            ...(displayName ? { actor: displayName } : {}),
            text: stmt.text,
          });
          sceneTimelineEvents.push({
            kind: "action",
            actorId,
            personaId,
            text: stmt.text,
          });
          sceneStepLog.push(
            displayName
              ? `[action] ${displayName}: ${JSON.stringify(stmt.text)}`
              : `[action] ${JSON.stringify(stmt.text)}`,
          );
          break;
        }
        case "DialogueStmt": {
          const speakerSym = program.symbols.get(stmt.character.name);
          let speakerId = stmt.character.name;
          let spokenAs: string | undefined;

          if (speakerSym?.kind === "Persona") {
            const pMeta = getOwn(program.personas, speakerSym.name);
            if (!pMeta) break;
            speakerId = pMeta.character;
            spokenAs = pMeta.id;
            const pOwnerState = getOwn(currSnap.characters, speakerId);
            if (!pOwnerState) break;
            if (!pOwnerState.alive) {
              diagnostics.push({
                code: "DeadSpeakerError",
                severity: "error",
                message: `Dead character '${speakerId}' (persona '${pMeta.id}') cannot speak in scene "${scene.name}".`,
                span: stmt.span,
              });
              break;
            }
            if (pOwnerState.persona !== pMeta.id) {
              diagnostics.push({
                code: "InactivePersonaError",
                severity: "error",
                message: `Persona '${pMeta.id}' is not active for '${speakerId}' in scene "${scene.name}".`,
                span: stmt.span,
                hint: `Use \`assume ${speakerId} as ${pMeta.id}\` before speaking as '${pMeta.id}'.`,
              });
              break;
            }
          }

          const meta = getOwn(program.characterMeta, speakerId);
          const state = getOwn(currSnap.characters, speakerId);
          if (!meta || !state) break;

          // B1 leak fix #2: forbid speaking under civil name while masked as a persona
          if (speakerSym?.kind === "Character" && state.persona !== null) {
            diagnostics.push({
              code: "MaskedSpeakerError",
              severity: "error",
              message: `Character '${speakerId}' is currently masked as persona '${state.persona}' in scene "${scene.name}".`,
              span: stmt.span,
              hint: `Use \`dialogue ${state.persona}: "..."\` while masked, or \`unmask ${speakerId}\` first.`,
            });
            break;
          }

          if (!state.alive) {
            diagnostics.push({
              code: "DeadSpeakerError",
              severity: "error",
              message: `Dead character '${speakerId}' cannot speak in scene "${scene.name}".`,
              span: stmt.span,
              hint: "Check where this character died earlier in the timeline, or keep them alive before this dialogue.",
            });
            break;
          }

          if (!isTargetScene) {
            break;
          }
          activeCharacterIds.add(speakerId);

          let mediatedThrough: MediatedThroughInfo | undefined;
          let deliveryLocation: string | null = state.location;
          if (stmt.through) {
            if (stmt.through.kind === "channel") {
              mediatedThrough = {
                kind: "channel",
                id: stmt.through.value,
                location: state.location,
              };
            } else {
              const vId = stmt.through.target.name;
              const vSym = program.symbols.get(vId);
              if (vSym?.kind === "Character") {
                const vState = getOwn(currSnap.characters, vId);
                if (!vState || !vState.alive) {
                  diagnostics.push({
                    code: "DeadSpeakerError",
                    severity: "error",
                    message: `Dead character '${vId}' cannot serve as a dialogue vessel in scene "${scene.name}".`,
                    span: stmt.through.span,
                  });
                  break;
                }
                if (vState.persona !== null) {
                  diagnostics.push({
                    code: "MaskedActorError",
                    severity: "error",
                    message: `Character '${vId}' is currently masked as persona '${vState.persona}' in scene "${scene.name}".`,
                    span: stmt.through.span,
                    hint: `Use persona '${vState.persona}' as the 'through' vessel while masked, or \`unmask ${vId}\` first.`,
                  });
                  break;
                }
                deliveryLocation = vState.location;
                mediatedThrough = { kind: "character", id: vId, location: deliveryLocation };
                activeCharacterIds.add(vId);
              } else if (vSym?.kind === "Persona") {
                const pMeta = getOwn(program.personas, vId);
                if (!pMeta) break;
                const ownerState = getOwn(currSnap.characters, pMeta.character);
                if (!ownerState || !ownerState.alive) {
                  diagnostics.push({
                    code: "DeadSpeakerError",
                    severity: "error",
                    message: `Dead character '${pMeta.character}' (persona '${pMeta.id}') cannot serve as a dialogue vessel in scene "${scene.name}".`,
                    span: stmt.through.span,
                  });
                  break;
                }
                if (ownerState.persona !== pMeta.id) {
                  diagnostics.push({
                    code: "InactivePersonaError",
                    severity: "error",
                    message: `Persona '${pMeta.id}' is not active for '${pMeta.character}' in scene "${scene.name}".`,
                    span: stmt.through.span,
                  });
                  break;
                }
                deliveryLocation = ownerState.location;
                mediatedThrough = { kind: "persona", id: pMeta.id, location: deliveryLocation };
                activeCharacterIds.add(pMeta.character);
              } else if (vSym?.kind === "Item") {
                const it = getOwn(currSnap.items, vId);
                if (it?.destroyed) {
                  diagnostics.push({
                    code: "DestroyedItemError",
                    severity: "error",
                    message: `Cannot speak through destroyed item '${vId}' in scene "${scene.name}".`,
                    span: stmt.through.span,
                  });
                  break;
                }
                deliveryLocation = resolveEffectiveItemLocation(vId, currSnap);
                mediatedThrough = { kind: "item", id: vId, location: deliveryLocation };
                sceneTouchedItems.add(vId);
              }
            }
          }

          const activePersona = state.persona ?? undefined;
          const activePersonaMeta = activePersona
            ? getOwn(program.personas, activePersona)
            : undefined;

          // Travinha #2 (B1) + leak fix #1: consistent two-way masking across presentCharacters, itemOwnership & history
          const presentCharacters: string[] = [];
          const presentRawIdSet = new Set<string>();
          const deceasedAtLocation: string[] = [];
          const audiencePerception: AudiencePerception[] = [];

          if (deliveryLocation !== null) {
            for (const [id, c] of Object.entries(currSnap.characters)) {
              if (!isEntityActiveAtScene(program, "characters", id, sceneIdx)) continue;
              if (id === speakerId || c.location !== deliveryLocation) continue;
              const displayId = formatCharacterForObserver(
                id,
                c.persona,
                speakerId,
                state.knowledge,
                program,
              );
              if (c.alive) {
                presentCharacters.push(displayId);
                presentRawIdSet.add(id);
                if (activePersonaMeta) {
                  const obsKnows =
                    (getOwn(c.knowledge, activePersonaMeta.secret) ?? "Unaware") === "Knows";
                  audiencePerception.push({
                    observer: displayId,
                    knowsSecret: obsKnows,
                    perceivesAs: obsKnows
                      ? `${activePersonaMeta.id} (${speakerId})`
                      : activePersonaMeta.id,
                  });
                }
              } else {
                deceasedAtLocation.push(displayId);
              }
            }
          }

          const nearbyCharacters: string[] = [];
          if (deliveryLocation !== null) {
            const adjLocs = getOwn(program.locationAdjacency, deliveryLocation) ?? [];
            if (adjLocs.length > 0) {
              for (const [id, c] of Object.entries(currSnap.characters)) {
                if (!isEntityActiveAtScene(program, "characters", id, sceneIdx)) continue;
                if (id === speakerId || !c.alive || c.location === null) continue;
                if (!adjLocs.includes(c.location)) continue;
                const displayId = formatCharacterForObserver(
                  id,
                  c.persona,
                  speakerId,
                  state.knowledge,
                  program,
                );
                nearbyCharacters.push(`${displayId} (at ${c.location})`);
                presentRawIdSet.add(id);
              }
            }
          }

          // Trava #3: strictly unidirectional monitors (observer sees monitored rooms, NEVER reverse)
          const monitoredCharacters: string[] = [];
          if (deliveryLocation !== null) {
            const adjLocs = getOwn(program.locationAdjacency, deliveryLocation) ?? [];
            const monLocs = getOwn(program.locationMonitors, deliveryLocation) ?? [];
            if (monLocs.length > 0) {
              for (const [id, c] of Object.entries(currSnap.characters)) {
                if (!isEntityActiveAtScene(program, "characters", id, sceneIdx)) continue;
                if (id === speakerId || !c.alive || c.location === null) continue;
                if (!monLocs.includes(c.location) || adjLocs.includes(c.location)) continue;
                const displayId = formatCharacterForObserver(
                  id,
                  c.persona,
                  speakerId,
                  state.knowledge,
                  program,
                );
                monitoredCharacters.push(`${displayId} (at ${c.location})`);
                presentRawIdSet.add(id);
              }
            }
          }
          const presentRawIds = [...presentRawIdSet];

          const worldState: Record<string, RuntimeValue> = cloneRecord(currSnap.world);
          const itemOwnership: Record<string, string | null> = {};
          const itemStates: Record<string, Record<string, RuntimeValue>> = {};
          for (const [itemId, it] of Object.entries(currSnap.items)) {
            if (it.destroyed) continue;
            if (!isEntityActiveAtScene(program, "items", itemId, sceneIdx)) continue;
            const effectiveLoc = resolveEffectiveItemLocation(itemId, currSnap);
            const rootOwner = resolveItemRootOwner(itemId, currSnap);
            const isOwnedBySpeaker = rootOwner === speakerId;
            const isCoLocated = deliveryLocation !== null && effectiveLoc === deliveryLocation;
            if (!isOwnedBySpeaker && !isCoLocated) {
              continue;
            }
            if (isItemHiddenFromObserver(itemId, speakerId, state.knowledge, currSnap, program)) {
              continue;
            }
            if (it.owner !== null) {
              if (it.owner === speakerId) {
                setOwn(itemOwnership, itemId, it.owner);
              } else {
                const ownerState = getOwn(currSnap.characters, it.owner);
                const maskedOwner = ownerState
                  ? formatCharacterForObserver(
                      it.owner,
                      ownerState.persona,
                      speakerId,
                      state.knowledge,
                      program,
                    )
                  : it.owner;
                setOwn(itemOwnership, itemId, maskedOwner);
              }
            } else if (it.container !== null) {
              setOwn(itemOwnership, itemId, `in ${it.container}`);
            } else {
              setOwn(itemOwnership, itemId, null);
            }
            if (Object.keys(it.custom).length > 0) {
              setOwn(itemStates, itemId, cloneRecord(it.custom));
            }
          }

          const speakerTier1 = new Set<string>(sceneTouchedFacts);
          if (activePersonaMeta) speakerTier1.add(activePersonaMeta.secret);
          for (const rawId of presentRawIds) {
            const otherPersona = getOwn(currSnap.characters, rawId)?.persona;
            if (otherPersona) {
              const pMeta = getOwn(program.personas, otherPersona);
              if (pMeta) speakerTier1.add(pMeta.secret);
            }
          }

          const speakerKnowledgeFull = cloneRecord(state.knowledge);
          const speakerStateSnapshot: AuditDialogueItem["speaker"] = {
            id: meta.id,
            name: meta.name,
            bio: meta.bio,
            ...(state.arc && state.arc.length > 0 ? { arc: state.arc } : {}),
            ...(state.goal.length > 0 ? { goal: state.goal } : {}),
            consts: cloneRecord(meta.consts),
            alive: state.alive,
            location: state.location,
            knowledge: speakerKnowledgeFull,
            custom: cloneRecord(state.custom),
          };

          const maskedHistory = sceneDialogueHistory.map((entry) => ({
            speaker: formatCharacterForObserver(
              entry.speakerId,
              entry.personaId,
              speakerId,
              state.knowledge,
              program,
            ),
            text: entry.text,
          }));

          const hasPriorAction = sceneTimelineEvents.some((e) => e.kind === "action");
          const maskedSceneEvents: SceneTimelineEventSummary[] | undefined = hasPriorAction
            ? sceneTimelineEvents.map((ev) => ({
                kind: ev.kind,
                ...(ev.actorId !== null
                  ? {
                      actor: formatCharacterForObserver(
                        ev.actorId,
                        ev.personaId,
                        speakerId,
                        state.knowledge,
                        program,
                      ),
                    }
                  : {}),
                text: ev.text,
              }))
            : undefined;

          pendingDialogues.push({
            scene: scene.name,
            ...(timelineTag ? { timeline: timelineTag } : {}),
            meta,
            speakerStateSnapshot,
            ...(activePersona !== undefined ? { activePersona } : {}),
            ...(activePersonaMeta && activePersonaMeta.name !== activePersonaMeta.id
              ? { activePersonaName: activePersonaMeta.name }
              : {}),
            ...(activePersonaMeta && activePersonaMeta.bio.length > 0
              ? { activePersonaBio: activePersonaMeta.bio }
              : {}),
            ...(spokenAs !== undefined ? { spokenAs } : {}),
            ...(mediatedThrough !== undefined ? { mediatedThrough } : {}),
            ...(audiencePerception.length > 0 ? { audiencePerception } : {}),
            presentCharacters,
            nearbyCharacters,
            monitoredCharacters,
            deceasedAtLocation,
            presentRawIds,
            worldState,
            itemOwnership,
            itemStates,
            itemsAtLine: cloneSnapshot(currSnap, scene.name).items,
            ...(currSnap.relations ? { relationsAtLine: cloneSnapshot(currSnap, scene.name).relations } : {}),
            ...(currSnap.factions ? { factionsAtLine: cloneSnapshot(currSnap, scene.name).factions } : {}),
            ...(currSnap.resources ? { resourcesAtLine: cloneSnapshot(currSnap, scene.name).resources } : {}),
            sceneDialogueHistory: maskedHistory,
            ...(maskedSceneEvents ? { sceneEvents: maskedSceneEvents } : {}),
            text: stmt.text,
            span: stmt.span,
            relevantFacts: [],
            speakerKnowledgeFull,
            factTruthsAtLine: cloneRecord(currSnap.factTruths),
            charactersAtLine: cloneSnapshot(currSnap, scene.name).characters,
            tier1FactIds: speakerTier1,
          });

          sceneDialogueHistory.push({
            speakerId,
            personaId: activePersona ?? null,
            text: stmt.text,
          });
          sceneTimelineEvents.push({
            kind: "dialogue",
            actorId: speakerId,
            personaId: activePersona ?? null,
            text: stmt.text,
          });
          const throughSuffix = mediatedThrough ? ` (through ${mediatedThrough.id})` : "";
          sceneStepLog.push(
            `[dialogue] ${activePersona ?? speakerId}${throughSuffix}: ${JSON.stringify(stmt.text)}`,
          );
          break;
        }
        case "SetRelationStmt": {
          const relInfo = getOwn(program.relations, stmt.relation.name);
          if (!relInfo) break;
          if (stmt.actor) {
            const actorInfo = resolveSceneActor(stmt.actor, stmt.span, "set");
            if (!actorInfo) break;
          }
          const val = evaluateExpr(stmt.value, program, prevSnap, currSnap, undefined, undefined, liveTraceCtx);
          if (!currSnap.relations) currSnap.relations = {};
          let relMap = getOwn(currSnap.relations, relInfo.id);
          if (!relMap) {
            relMap = {};
            setOwn(currSnap.relations, relInfo.id, relMap);
          }
          const beforeStep = needsStepSnapshot() ? cloneSnapshot(currSnap, scene.name) : null;
          const pairFwd = `${stmt.from.name}->${stmt.to.name}`;
          const prevFwd = getOwn(relMap, pairFwd) ?? relInfo.defaultValue;
          setOwn(relMap, pairFwd, val as RuntimeValue);
          recordRelationChange(relInfo.id, pairFwd, prevFwd, val as RuntimeValue, scene.name);
          if (relInfo.symmetric && stmt.to.name !== stmt.from.name) {
            const pairRev = `${stmt.to.name}->${stmt.from.name}`;
            const prevRev = getOwn(relMap, pairRev) ?? relInfo.defaultValue;
            setOwn(relMap, pairRev, val as RuntimeValue);
            recordRelationChange(relInfo.id, pairRev, prevRev, val as RuntimeValue, scene.name);
          }
          recordBlame(`${relInfo.id}(${pairFwd})`, stmt.span, sceneIdx);
          syncSceneFacts(stmt.span);
          sceneStepLog.push(`[set] ${relInfo.id}(${stmt.from.name}, ${stmt.to.name}) = ${JSON.stringify(val)}`);
          if (beforeStep) checkStepLaws(stmt.span, beforeStep);
          break;
        }
        case "SetupStmt": {
          const setupId = stmt.id.name;
          if (openSetups.has(setupId)) {
            if (isTargetScene) {
              diagnostics.push({
                code: "DuplicateSetupWarning",
                severity: "warning",
                message: `Setup '${setupId}' is already open in scene "${scene.name}".`,
                span: stmt.span,
                hint: `Close it with \`payoff ${setupId}\` before re-opening or use a distinct setup identifier.`,
              });
            }
          } else {
            const involving = stmt.involving ? stmt.involving.map((e) => e.name) : [];
            openSetups.set(setupId, {
              id: setupId,
              description: stmt.description.value,
              originScene: scene.name,
              originSceneIndex: sceneIdx,
              priorScenesOpen: 0,
              involving,
              span: stmt.span,
            });
            for (const ent of involving) {
              if (hasOwn(program.facts, ent)) sceneTouchedFacts.add(ent);
              else if (hasOwn(program.itemMeta, ent)) sceneTouchedItems.add(ent);
              else if (hasOwn(program.characterMeta, ent)) activeCharacterIds.add(ent);
            }
            sceneStepLog.push(`[setup] ${setupId}: ${JSON.stringify(stmt.description.value)}`);
          }
          break;
        }
        case "PayoffStmt": {
          const setupId = stmt.id.name;
          if (openSetups.has(setupId)) {
            const closed = openSetups.get(setupId)!;
            openSetups.delete(setupId);
            paidOffSetups.add(setupId);
            for (const ent of closed.involving) {
              if (hasOwn(program.facts, ent)) sceneTouchedFacts.add(ent);
              else if (hasOwn(program.itemMeta, ent)) sceneTouchedItems.add(ent);
              else if (hasOwn(program.characterMeta, ent)) activeCharacterIds.add(ent);
            }
            sceneStepLog.push(`[payoff] ${setupId}`);
          } else if (paidOffSetups.has(setupId)) {
            if (isTargetScene) {
              diagnostics.push({
                code: "DuplicatePayoffWarning",
                severity: "warning",
                message: `Setup '${setupId}' was already paid off before scene "${scene.name}".`,
                span: stmt.span,
              });
            }
          } else {
            diagnostics.push({
              code: "UndefinedSetupError",
              severity: "error",
              message: `Cannot pay off undefined setup '${setupId}' in scene "${scene.name}".`,
              span: stmt.span,
              hint: `Declare \`setup ${setupId} "..."\` in an earlier scene (or inherit it via checkpoint/continues).`,
            });
          }
          break;
        }
        case "JoinFactionStmt": {
          if (!hasOwn(program.factions, stmt.faction.name)) break;
          if (!currSnap.factions) currSnap.factions = {};
          let members = getOwn(currSnap.factions, stmt.faction.name);
          if (!members) {
            members = [];
            setOwn(currSnap.factions, stmt.faction.name, members);
          }
          const beforeStep = needsStepSnapshot() ? cloneSnapshot(currSnap, scene.name) : null;
          if (!members.includes(stmt.character.name)) {
            members.push(stmt.character.name);
            members.sort();
          }
          recordBlame(`in_faction(${stmt.character.name}, ${stmt.faction.name})`, stmt.span, sceneIdx);
          syncSceneFacts(stmt.span);
          sceneStepLog.push(`[join] ${stmt.character.name} -> ${stmt.faction.name}`);
          if (beforeStep) checkStepLaws(stmt.span, beforeStep);
          break;
        }
        case "LeaveFactionStmt": {
          if (!hasOwn(program.factions, stmt.faction.name)) break;
          if (!currSnap.factions) currSnap.factions = {};
          const members = getOwn(currSnap.factions, stmt.faction.name);
          const beforeStep = needsStepSnapshot() ? cloneSnapshot(currSnap, scene.name) : null;
          if (members) {
            const idx = members.indexOf(stmt.character.name);
            if (idx >= 0) members.splice(idx, 1);
          }
          recordBlame(`in_faction(${stmt.character.name}, ${stmt.faction.name})`, stmt.span, sceneIdx);
          syncSceneFacts(stmt.span);
          sceneStepLog.push(`[leave] ${stmt.character.name} <- ${stmt.faction.name}`);
          if (beforeStep) checkStepLaws(stmt.span, beforeStep);
          break;
        }
        case "TransferResourceStmt": {
          const resInfo = getOwn(program.resources, stmt.resource.name);
          const fromCh = getOwn(currSnap.characters, stmt.from.name);
          const toCh = getOwn(currSnap.characters, stmt.to.name);
          if (!resInfo || !fromCh || !toCh) break;
          const amount = Number(
            evaluateExpr(stmt.amount, program, prevSnap, currSnap, undefined, undefined, liveTraceCtx),
          );
          if (!Number.isSafeInteger(amount) || amount < 0) {
            diagnostics.push({
              code: "InsufficientResourceError",
              severity: "error",
              message: `Invalid resource transfer amount ${amount} for '${resInfo.id}' in scene "${scene.name}".`,
              span: stmt.amount.span,
              hint: "Transfer amount must be a non-negative integer.",
            });
            break;
          }
          if (!currSnap.resources) currSnap.resources = {};
          let resMap = getOwn(currSnap.resources, resInfo.id);
          if (!resMap) {
            resMap = {};
            setOwn(currSnap.resources, resInfo.id, resMap);
          }
          const fromBal = getOwn(resMap, stmt.from.name) ?? resInfo.defaultValue;
          const toBal = getOwn(resMap, stmt.to.name) ?? resInfo.defaultValue;
          if (fromBal - amount < resInfo.minValue) {
            diagnostics.push({
              code: "InsufficientResourceError",
              severity: "error",
              message: `Cannot transfer ${amount} ${resInfo.id} from '${stmt.from.name}' (balance: ${fromBal}, min: ${resInfo.minValue}) in scene "${scene.name}".`,
              span: stmt.span,
              hint: `Ensure '${stmt.from.name}' holds at least ${amount + resInfo.minValue} ${resInfo.id} before transferring.`,
            });
            break;
          }
          const physicalViolation = !toCh.alive
            ? `recipient '${stmt.to.name}' is deceased`
            : fromCh.location !== null && toCh.location !== null && fromCh.location !== toCh.location
              ? `'${stmt.from.name}' (${fromCh.location}) and '${stmt.to.name}' (${toCh.location}) are at different locations`
              : null;
          if (physicalViolation && !permanentlyOverridden.has("PhysicalTransfer")) {
            if (stmt.inlineOverride) {
              const inlineEntry = makeInlineOverrideEntry("PhysicalTransfer", stmt.inlineOverride);
              recordOverrideUse(inlineEntry, BUILTIN_LAWS.PhysicalTransfer, currSnap, currSnap, [], stmt.span.start.offset);
            } else {
              const ov = sceneOverrides.get("PhysicalTransfer");
              if (ov && !ov.redundant) {
                recordOverrideUse(ov, BUILTIN_LAWS.PhysicalTransfer, currSnap, currSnap, [], stmt.span.start.offset);
              } else {
                diagnostics.push({
                  code: "LawViolationError",
                  severity: "error",
                  message: `Scene "${scene.name}" violates built-in law 'PhysicalTransfer': ${physicalViolation}.`,
                  span: stmt.span,
                  hint: `Move both characters to the same location, add inline \`override because "..."\`, or add \`override PhysicalTransfer because "..."\`.`,
                });
              }
            }
          }
          const beforeStep = needsStepSnapshot() ? cloneSnapshot(currSnap, scene.name) : null;
          setOwn(resMap, stmt.from.name, fromBal - amount);
          setOwn(resMap, stmt.to.name, toBal + amount);
          recordBlame(`${resInfo.id}(${stmt.from.name})`, stmt.span, sceneIdx);
          recordBlame(`${resInfo.id}(${stmt.to.name})`, stmt.span, sceneIdx);
          syncSceneFacts(stmt.span);
          sceneStepLog.push(`[transfer] ${amount} ${resInfo.id}: ${stmt.from.name} -> ${stmt.to.name}`);
          if (beforeStep) checkStepLaws(stmt.span, beforeStep);
          break;
        }
        case "ConsumeResourceStmt": {
          const resInfo = getOwn(program.resources, stmt.resource.name);
          if (!resInfo) break;
          const amount = Number(
            evaluateExpr(stmt.amount, program, prevSnap, currSnap, undefined, undefined, liveTraceCtx),
          );
          if (!Number.isSafeInteger(amount) || amount < 0) {
            diagnostics.push({
              code: "InsufficientResourceError",
              severity: "error",
              message: `Invalid resource consume amount ${amount} for '${resInfo.id}' in scene "${scene.name}".`,
              span: stmt.amount.span,
            });
            break;
          }
          if (!currSnap.resources) currSnap.resources = {};
          let resMap = getOwn(currSnap.resources, resInfo.id);
          if (!resMap) {
            resMap = {};
            setOwn(currSnap.resources, resInfo.id, resMap);
          }
          const curBal = getOwn(resMap, stmt.owner.name) ?? resInfo.defaultValue;
          if (curBal - amount < resInfo.minValue) {
            diagnostics.push({
              code: "InsufficientResourceError",
              severity: "error",
              message: `Cannot consume ${amount} ${resInfo.id} from '${stmt.owner.name}' (balance: ${curBal}, min: ${resInfo.minValue}) in scene "${scene.name}".`,
              span: stmt.span,
            });
            break;
          }
          const beforeStep = needsStepSnapshot() ? cloneSnapshot(currSnap, scene.name) : null;
          setOwn(resMap, stmt.owner.name, curBal - amount);
          recordBlame(`${resInfo.id}(${stmt.owner.name})`, stmt.span, sceneIdx);
          syncSceneFacts(stmt.span);
          sceneStepLog.push(`[consume] ${amount} ${resInfo.id} from ${stmt.owner.name}`);
          if (beforeStep) checkStepLaws(stmt.span, beforeStep);
          break;
        }
        case "GrantResourceStmt": {
          const resInfo = getOwn(program.resources, stmt.resource.name);
          if (!resInfo) break;
          const amount = Number(
            evaluateExpr(stmt.amount, program, prevSnap, currSnap, undefined, undefined, liveTraceCtx),
          );
          if (!Number.isSafeInteger(amount) || amount < 0) {
            diagnostics.push({
              code: "InsufficientResourceError",
              severity: "error",
              message: `Invalid resource grant amount ${amount} for '${resInfo.id}' in scene "${scene.name}".`,
              span: stmt.amount.span,
            });
            break;
          }
          if (!currSnap.resources) currSnap.resources = {};
          let resMap = getOwn(currSnap.resources, resInfo.id);
          if (!resMap) {
            resMap = {};
            setOwn(currSnap.resources, resInfo.id, resMap);
          }
          const curBal = getOwn(resMap, stmt.owner.name) ?? resInfo.defaultValue;
          const beforeStep = needsStepSnapshot() ? cloneSnapshot(currSnap, scene.name) : null;
          setOwn(resMap, stmt.owner.name, curBal + amount);
          recordBlame(`${resInfo.id}(${stmt.owner.name})`, stmt.span, sceneIdx);
          syncSceneFacts(stmt.span);
          sceneStepLog.push(`[grant] ${amount} ${resInfo.id} to ${stmt.owner.name}`);
          if (beforeStep) checkStepLaws(stmt.span, beforeStep);
          break;
        }
      }
}
