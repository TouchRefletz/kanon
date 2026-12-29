import type { RuleStateValue } from "../auditPayload.js";
import type {
  BroadcastStmt,
  DeceiveStmt,
  ForgetStmt,
  InferStmt,
  LearnStmt,
  ObserveStmt,
} from "../ast.js";
import { BUILTIN_LAWS } from "../checker.js";
import { getOwn, hasOwn, setOwn } from "../safeRecord.js";
import type { Span } from "../span.js";
import type { EpistemicState } from "../types.js";
import { collectRuleStateValues, evaluateExpr, isEntityActiveAtScene } from "./eval.js";
import {
  canObserveLocation,
  cloneSnapshot,
  formatCharacterForObserver,
  isItemHiddenFromObserver,
  isSameOrAdjacentLocation,
  resolveEffectiveItemLocation,
  resolveItemRootOwner,
} from "./snapshot.js";
import { EvalRuntimeError, type StmtExecContext } from "./types.js";

export function executeLearnStmt(ctx: StmtExecContext, stmt: LearnStmt): void {
  const {
    program,
    diagnostics,
    scene,
    sceneIdx,
    isTargetScene,
    prevSnap,
    currSnap,
    liveTraceCtx,
    permanentlyOverridden,
    sceneOverrides,
    activeCharacterIds,
    sceneTouchedFacts,
    sceneTouchedItems,
    sceneStepLog,
    recordBlame,
    syncSceneFacts,
    makeInlineOverrideEntry,
    recordOverrideUse,
    needsStepSnapshot,
    checkStepLaws,
  } = ctx;
  switch (stmt.kind) {
        case "LearnStmt": {
          const ch = getOwn(currSnap.characters, stmt.character.name);
          if (ch) {
            activeCharacterIds.add(stmt.character.name);
            if (!ch.alive) {
              diagnostics.push({
                code: "DeadLearnerError",
                severity: "error",
                message: `Dead character '${stmt.character.name}' cannot learn fact '${stmt.fact.name}' in scene "${scene.name}".`,
                span: stmt.span,
                hint: "Check where this character died earlier in the timeline, or keep them alive before this 'learn' statement.",
              });
              break;
            }
            const stepLawsActive = needsStepSnapshot();
            const beforeStep =
              stepLawsActive || stmt.inlineOverride || sceneOverrides.has("NoTelepathicKnowledge")
                ? cloneSnapshot(currSnap, scene.name)
                : currSnap;
            const charId = stmt.character.name;
            const factId = stmt.fact.name;
            const newState = stmt.state.name as EpistemicState;
            const prevState: EpistemicState = getOwn(ch.knowledge, factId) ?? "Unaware";

            // Travinha #2 (B1): enforce epistemic integrity against live fact truth (derived facts!)
            const factInfo = getOwn(program.facts, factId);
            const liveTruth = getOwn(currSnap.factTruths, factId) ?? factInfo?.staticTruth;
            if (factInfo && liveTruth !== undefined) {
              if (newState === "Knows" && liveTruth === false) {
                diagnostics.push({
                  code: "EpistemicError",
                  severity: "error",
                  message: `Character '${charId}' cannot learn 'Knows' on currently false fact '${factId}' in scene "${scene.name}".`,
                  span: stmt.span,
                  related: [{ message: `Fact '${factId}' is defined here: ${factInfo.truthSource}`, span: factInfo.span }],
                  hint: "Nobody can 'Know' a falsehood. Use 'Believes' or 'Suspects' (or 'KnowsFalse').",
                });
                break;
              }
              if (newState === "KnowsFalse" && liveTruth === true) {
                diagnostics.push({
                  code: "EpistemicError",
                  severity: "error",
                  message: `Character '${charId}' cannot learn 'KnowsFalse' on currently true fact '${factId}' in scene "${scene.name}".`,
                  span: stmt.span,
                  related: [{ message: `Fact '${factId}' is defined here: ${factInfo.truthSource}`, span: factInfo.span }],
                  hint: "Nobody can 'KnowFalse' a true fact. Use 'Disbelieves' (or 'Knows').",
                });
                break;
              }
            }

            let sourceLogSuffix = "";
            let epistemicViolation: string | null = null;
            let sourceRuleStateValues: RuleStateValue[] = [];
            if (stmt.source) {
              const srcSym = program.symbols.get(stmt.source.name);
              let srcCharId = stmt.source.name;
              let srcPersonaId: string | null = null;
              if (srcSym?.kind === "Persona") {
                const pMeta = getOwn(program.personas, srcSym.name);
                if (!pMeta) break;
                srcCharId = pMeta.character;
                srcPersonaId = pMeta.id;
              }
              const srcState = getOwn(currSnap.characters, srcCharId);
              if (!srcState || !srcState.alive) {
                diagnostics.push({
                  code: "DeadActorError",
                  severity: "error",
                  message: `Dead character '${srcCharId}'${srcPersonaId ? ` (persona '${srcPersonaId}')` : ""} cannot be the source of 'learn' in scene "${scene.name}".`,
                  span: stmt.source.span,
                });
                break;
              }
              if (srcPersonaId !== null && srcState.persona !== srcPersonaId) {
                diagnostics.push({
                  code: "InactivePersonaError",
                  severity: "error",
                  message: `Persona '${srcPersonaId}' is not active for '${srcCharId}' in scene "${scene.name}".`,
                  span: stmt.source.span,
                  hint: `Use \`assume ${srcCharId} as ${srcPersonaId}\` before citing '${srcPersonaId}' as a source.`,
                });
                break;
              }
              if (srcSym?.kind === "Character" && srcState.persona !== null) {
                diagnostics.push({
                  code: "MaskedActorError",
                  severity: "error",
                  message: `Character '${srcCharId}' is currently masked as persona '${srcState.persona}' in scene "${scene.name}".`,
                  span: stmt.source.span,
                  hint: `Use persona '${srcState.persona}' as the 'from' source while masked, or \`unmask ${srcCharId}\` first.`,
                });
                break;
              }
              activeCharacterIds.add(srcCharId);
              const srcKnowledgeState: EpistemicState = getOwn(srcState.knowledge, factId) ?? "Unaware";
              const isDirect = canObserveLocation(ch.location, srcState.location, program);
              const srcPersonaMeta = srcPersonaId ? getOwn(program.personas, srcPersonaId) : undefined;
              const isMaskedToTarget =
                srcPersonaMeta !== undefined &&
                (getOwn(ch.knowledge, srcPersonaMeta.secret) ?? "Unaware") !== "Knows";
              const srcDisplay = srcPersonaId ?? srcCharId;

              sourceRuleStateValues = [
                { path: `${srcDisplay}.location`, value: srcState.location },
                { path: `${srcDisplay}.knowledge[${factId}]`, value: srcKnowledgeState },
              ];

              if (!isDirect && !stmt.via && newState !== "Unaware") {
                epistemicViolation = `Source '${srcDisplay}' (at '${srcState.location ?? "null"}') is not at/adjacent/monitored from '${ch.location ?? "null"}'; specify \`via "<channel>"\` for remote communication.`;
              } else if ((newState === "Knows" || newState === "KnowsFalse") && prevState !== newState) {
                if (srcKnowledgeState !== newState) {
                  epistemicViolation = `Source '${srcDisplay}' does not hold '${newState}' on '${factId}' (holds '${srcKnowledgeState}').`;
                }
              }

              if (!isDirect && stmt.via) {
                if (isMaskedToTarget && isTargetScene) {
                  diagnostics.push({
                    code: "MaskedRemoteContactWarning",
                    severity: "warning",
                    message: `Masked persona '${srcPersonaId}' remotely informed '${charId}' about '${factId}' via ${JSON.stringify(stmt.via.value)} while '${charId}' does not know their civil identity.`,
                    span: stmt.span,
                    hint: "Confirm that using a masked channel/communicator without revealing identity is intentional.",
                  });
                }
                sourceLogSuffix = isMaskedToTarget
                  ? ` from ${srcPersonaId} (masked; target unaware of civil identity) via ${JSON.stringify(stmt.via.value)} (remote)`
                  : ` from ${srcDisplay} via ${JSON.stringify(stmt.via.value)} (remote)`;
              } else {
                sourceLogSuffix = ` from ${srcDisplay}${stmt.via ? ` via ${JSON.stringify(stmt.via.value)}` : ""}`;
              }

              if (
                isTargetScene &&
                (newState === "Knows" || newState === "KnowsFalse") &&
                srcState.beliefs
              ) {
                const srcBelieved = getOwn(getOwn(srcState.beliefs, charId), factId);
                if (srcBelieved === newState) {
                  diagnostics.push({
                    code: "RedundantLearnWarning",
                    severity: "warning",
                    message: `Source '${srcDisplay}' already believes '${charId}' holds '${newState}' on '${factId}', yet tells them as new in scene "${scene.name}".`,
                    span: stmt.span,
                    hint: "Confirm whether this repetition is intentional (e.g. recap/reminder) or remove the redundant 'learn'.",
                  });
                }
              }
            } else if (
              (newState === "Knows" || newState === "KnowsFalse") &&
              prevState !== newState
            ) {
              const isPublicFact =
                getOwn(currSnap.publicFacts, factId) === true ||
                (factInfo?.initialPublic === true && getOwn(currSnap.publicFacts, factId) !== false);
              const hasSource =
                isPublicFact ||
                (ch.location !== null &&
                  Object.entries(currSnap.characters).some(([otherId, other]) => {
                    if (otherId === charId) return false;
                    if (!isEntityActiveAtScene(program, "characters", otherId, sceneIdx)) return false;
                    if (!other.alive) return false;
                    if (!canObserveLocation(ch.location, other.location, program)) {
                      return false;
                    }
                    return (getOwn(other.knowledge, factId) ?? "Unaware") === newState;
                  }));
              if (!hasSource) {
                epistemicViolation = `No public broadcast or living source at/adjacent/monitored from '${ch.location ?? "null"}' holds '${newState}' on '${factId}' for '${charId}'.`;
              }
            }

            setOwn(ch.knowledge, factId, newState);
            sceneTouchedFacts.add(factId);
            recordBlame(`characters.${charId}.knowledge[${factId}]`, stmt.span, sceneIdx);
            sceneStepLog.push(`[learn] ${ch.persona ?? charId} ${factId} as ${newState}${sourceLogSuffix}`);

            if (stmt.inlineOverride && permanentlyOverridden.has("NoTelepathicKnowledge")) {
              if (isTargetScene) {
                const permInfo = permanentlyOverridden.get("NoTelepathicKnowledge")!;
                diagnostics.push({
                  code: "RedundantOverride",
                  severity: "warning",
                  message: `Redundant inline override for law 'NoTelepathicKnowledge' in scene "${scene.name}" (already permanently overridden in scene "${permInfo.sceneName}").`,
                  span: stmt.inlineOverride.span,
                  related: [
                    {
                      message: `Permanent override declared in scene "${permInfo.sceneName}" here.`,
                      span: permInfo.stmt.span,
                    },
                  ],
                });
              }
            } else if (epistemicViolation && !permanentlyOverridden.has("NoTelepathicKnowledge")) {
              const ruleStateValues: RuleStateValue[] = [
                { path: `${charId}.location`, value: ch.location },
                { path: `${charId}.knowledge[${factId}]`, value: newState },
                { path: `prev.${charId}.knowledge[${factId}]`, value: prevState },
                ...sourceRuleStateValues,
              ];
              if (stmt.inlineOverride) {
                const inlineEntry = makeInlineOverrideEntry("NoTelepathicKnowledge", stmt.inlineOverride);
                recordOverrideUse(
                  inlineEntry,
                  BUILTIN_LAWS.NoTelepathicKnowledge,
                  beforeStep,
                  currSnap,
                  ruleStateValues,
                  stmt.span.start.offset,
                );
              } else {
                const ov = sceneOverrides.get("NoTelepathicKnowledge");
                if (ov) {
                  recordOverrideUse(
                    ov,
                    BUILTIN_LAWS.NoTelepathicKnowledge,
                    beforeStep,
                    currSnap,
                    ruleStateValues,
                    stmt.span.start.offset,
                  );
                } else {
                  diagnostics.push({
                    code: "LawViolationError",
                    severity: "error",
                    message: `Scene "${scene.name}" violates built-in law 'NoTelepathicKnowledge': ${epistemicViolation}`,
                    span: stmt.span,
                    hint: `Ensure a living co-located character has '${newState}' on '${factId}', add inline \`override because "..."\`, or add \`override NoTelepathicKnowledge because "..."\`.`,
                  });
                }
              }
            } else if (stmt.inlineOverride && isTargetScene) {
              diagnostics.push({
                code: "UnnecessaryOverride",
                severity: "warning",
                message: `Unnecessary override: built-in law 'NoTelepathicKnowledge' was not violated by this learn statement in scene "${scene.name}".`,
                span: stmt.inlineOverride.span,
                hint: `Built-in law 'NoTelepathicKnowledge' rule held (${BUILTIN_LAWS.NoTelepathicKnowledge.ruleSource}). Remove this inline override to keep the script clean.`,
              });
            }
            syncSceneFacts(stmt.span, true);
            checkStepLaws(stmt.span, beforeStep);
          }
          break;
        }
  }
}

export function executeObserveStmt(ctx: StmtExecContext, stmt: ObserveStmt): void {
  const {
    program,
    diagnostics,
    scene,
    sceneIdx,
    currSnap,
    activeCharacterIds,
    sceneTouchedFacts,
    sceneTouchedItems,
    sceneStepLog,
    recordBlame,
    syncSceneFacts,
    resolveCharIdOrPersona,
    needsStepSnapshot,
    checkStepLaws,
  } = ctx;
  switch (stmt.kind) {
        case "ObserveStmt": {
          const resolvedObs = resolveCharIdOrPersona(stmt.observer, stmt.span, "observe");
          if (!resolvedObs) break;
          const obsCharId = resolvedObs.charId;
          const ch = getOwn(currSnap.characters, obsCharId);
          if (!ch) break;
          activeCharacterIds.add(obsCharId);
          if (!ch.alive) {
            diagnostics.push({
              code: "DeadLearnerError",
              severity: "error",
              message: `Dead character '${obsCharId}' cannot observe fact '${stmt.fact.name}' in scene "${scene.name}".`,
              span: stmt.span,
              hint: "Keep the character alive before this 'observe' statement.",
            });
            break;
          }
          if (ch.location === null) {
            diagnostics.push({
              code: "ObserverLocationError",
              severity: "error",
              message: `Character '${obsCharId}' has location 'null' and cannot observe fact '${stmt.fact.name}' in scene "${scene.name}".`,
              span: stmt.span,
              hint: `Move '${obsCharId}' to a physical location before using 'observe'.`,
            });
            break;
          }
          const factId = stmt.fact.name;
          const newState = (stmt.state ? stmt.state.name : "Knows") as EpistemicState;
          const factInfo = getOwn(program.facts, factId);
          const liveTruth = getOwn(currSnap.factTruths, factId) ?? factInfo?.staticTruth;
          if (factInfo && liveTruth !== undefined) {
            if (newState === "Knows" && liveTruth === false) {
              diagnostics.push({
                code: "EpistemicError",
                severity: "error",
                message: `Character '${obsCharId}' cannot observe 'Knows' on currently false fact '${factId}' in scene "${scene.name}".`,
                span: stmt.span,
                related: [{ message: `Fact '${factId}' is defined here: ${factInfo.truthSource}`, span: factInfo.span }],
                hint: "Nobody can 'Know' a falsehood. Use 'Believes' or 'Suspects' (or 'KnowsFalse').",
              });
              break;
            }
            if (newState === "KnowsFalse" && liveTruth === true) {
              diagnostics.push({
                code: "EpistemicError",
                severity: "error",
                message: `Character '${obsCharId}' cannot observe 'KnowsFalse' on currently true fact '${factId}' in scene "${scene.name}".`,
                span: stmt.span,
                related: [{ message: `Fact '${factId}' is defined here: ${factInfo.truthSource}`, span: factInfo.span }],
                hint: "Nobody can 'KnowFalse' a true fact. Use 'Disbelieves' (or 'Knows').",
              });
              break;
            }
          }
          let targetLogSuffix = "";
          if (stmt.target) {
            const tId = stmt.target.name;
            const tSym = program.symbols.get(tId);
            let targetLoc: string | null = null;
            if (tSym?.kind === "Character") {
              targetLoc = getOwn(currSnap.characters, tId)?.location ?? null;
              activeCharacterIds.add(tId);
            } else if (tSym?.kind === "Persona") {
              const pMeta = getOwn(program.personas, tId);
              if (pMeta) {
                targetLoc = getOwn(currSnap.characters, pMeta.character)?.location ?? null;
                activeCharacterIds.add(pMeta.character);
              }
            } else if (tSym?.kind === "Item") {
              const it = getOwn(currSnap.items, tId);
              if (it?.destroyed) {
                diagnostics.push({
                  code: "DestroyedItemError",
                  severity: "error",
                  message: `Cannot observe destroyed item '${tId}' in scene "${scene.name}".`,
                  span: stmt.target.span,
                });
                break;
              }
              targetLoc = resolveEffectiveItemLocation(tId, currSnap);
              sceneTouchedItems.add(tId);
            } else if (tSym?.kind === "Location") {
              targetLoc = tId;
            }
            if (!canObserveLocation(ch.location, targetLoc, program)) {
              diagnostics.push({
                code: "ObservationOutOfRangeError",
                severity: "error",
                message: `Character '${resolvedObs.displayName}' (at '${ch.location}') cannot observe target '${tId}' (at '${targetLoc ?? "null"}') in scene "${scene.name}".`,
                span: stmt.span,
                hint: "Move the observer to the same, adjacent, or a monitoring location before observing.",
              });
              break;
            }
            targetLogSuffix = ` of ${tId}`;
          }
          const beforeStep = needsStepSnapshot() ? cloneSnapshot(currSnap, scene.name) : currSnap;
          setOwn(ch.knowledge, factId, newState);
          sceneTouchedFacts.add(factId);
          recordBlame(`characters.${obsCharId}.knowledge[${factId}]`, stmt.span, sceneIdx);
          const viaSuffix = stmt.via ? ` via ${JSON.stringify(stmt.via.value)}` : "";
          sceneStepLog.push(`[observe] ${resolvedObs.displayName} ${factId} as ${newState}${targetLogSuffix}${viaSuffix}`);
          syncSceneFacts(stmt.span, true);
          checkStepLaws(stmt.span, beforeStep);
          break;
        }
  }
}

export function executeForgetStmt(ctx: StmtExecContext, stmt: ForgetStmt): void {
  const {
    program,
    diagnostics,
    scene,
    sceneIdx,
    currSnap,
    permanentlyOverridden,
    sceneOverrides,
    activeCharacterIds,
    sceneTouchedFacts,
    sceneStepLog,
    recordBlame,
    syncSceneFacts,
    resolveSceneActor,
    recordOverrideUse,
    needsStepSnapshot,
    checkStepLaws,
  } = ctx;
  switch (stmt.kind) {
        case "ForgetStmt": {
          const resolvedActor = stmt.actor
            ? resolveSceneActor(stmt.actor, stmt.span, "action")
            : null;
          if (stmt.actor && !resolvedActor) break;

          const beforeStep = needsStepSnapshot() ? cloneSnapshot(currSnap, scene.name) : currSnap;
          const forgottenChars: string[] = [];
          const exceptSet =
            stmt.facts.kind === "all"
              ? new Set(stmt.facts.except.map((f) => f.name))
              : null;

          for (const c of stmt.characters) {
            const ch = getOwn(currSnap.characters, c.name);
            if (!ch) continue;
            if (!ch.alive) {
              diagnostics.push({
                code: "DeadActorError",
                severity: "error",
                message: `Dead character '${c.name}' cannot forget facts in scene "${scene.name}".`,
                span: stmt.span,
              });
              continue;
            }
            activeCharacterIds.add(c.name);
            let factIds: string[];
            if (stmt.facts.kind === "list") {
              factIds = stmt.facts.facts.map((f) => f.name);
            } else {
              const allKnown = new Set(Object.keys(ch.knowledge));
              for (const f of Object.values(program.facts)) {
                if (f.isCommon) allKnown.add(f.id);
              }
              factIds = [...allKnown].filter((id) => !exceptSet!.has(id));
            }
            for (const fId of factIds) {
              setOwn(ch.knowledge, fId, "Unaware");
              sceneTouchedFacts.add(fId);
              recordBlame(`characters.${c.name}.knowledge[${fId}]`, stmt.span, sceneIdx);
            }
            forgottenChars.push(ch.persona ?? c.name);
          }

          const factsDesc =
            stmt.facts.kind === "all"
              ? stmt.facts.except.length > 0
                ? `all except [${stmt.facts.except.map((f) => f.name).join(", ")}]`
                : "all"
              : `[${stmt.facts.facts.map((f) => f.name).join(", ")}]`;
          const bySuffix = resolvedActor ? ` (by ${resolvedActor.displayName})` : "";
          if (forgottenChars.length > 0) {
            sceneStepLog.push(`[forget] ${forgottenChars.join(", ")} ${factsDesc}${bySuffix}`);
          }
          syncSceneFacts(stmt.span, true);
          checkStepLaws(stmt.span, beforeStep);
          break;
        }
  }
}

export function executeBroadcastStmt(ctx: StmtExecContext, stmt: BroadcastStmt): void {
  const {
    program,
    diagnostics,
    scene,
    sceneIdx,
    currSnap,
    permanentlyOverridden,
    sceneOverrides,
    activeCharacterIds,
    sceneTouchedFacts,
    sceneStepLog,
    recordBlame,
    syncSceneFacts,
    resolveSceneActor,
    recordOverrideUse,
    needsStepSnapshot,
    checkStepLaws,
  } = ctx;
  switch (stmt.kind) {
        case "BroadcastStmt": {
          const resolvedActor = stmt.actor
            ? resolveSceneActor(stmt.actor, stmt.span, "broadcast")
            : null;
          if (stmt.actor && !resolvedActor) {
            break;
          }
          const factId = stmt.fact.name;
          const factInfo = getOwn(program.facts, factId);
          const liveTruth = getOwn(currSnap.factTruths, factId) ?? factInfo?.staticTruth ?? false;
          // Trava #4: refuse broadcasting a fact whose current truth is false
          if (!liveTruth) {
            diagnostics.push({
              code: "BroadcastFalseFactError",
              severity: "error",
              message: `Cannot broadcast fact '${factId}' while its truth is false in scene "${scene.name}".`,
              span: stmt.span,
              ...(factInfo
                ? { related: [{ message: `Fact '${factId}' is defined here: ${factInfo.truthSource}`, span: factInfo.span }] }
                : {}),
              hint: "Ensure the fact evaluates to true before calling 'broadcast', or use `learn <Char> <Fact> as Believes` for falsehoods/rumors.",
            });
            break;
          }
          const beforeStep =
            needsStepSnapshot() || (resolvedActor && sceneOverrides.has("NoTelepathicKnowledge"))
              ? cloneSnapshot(currSnap, scene.name)
              : currSnap;
          // Trava #4b: broadcasting by an Actor requires that the Actor knows the fact (unless already public)
          if (resolvedActor) {
            const actorState = getOwn(currSnap.characters, resolvedActor.actorId);
            const alreadyPublic = getOwn(currSnap.publicFacts, factId) === true;
            const actorKnowledge: EpistemicState = actorState
              ? (getOwn(actorState.knowledge, factId) ?? "Unaware")
              : "Unaware";
            if (!alreadyPublic && actorKnowledge !== "Knows") {
              if (!permanentlyOverridden.has("NoTelepathicKnowledge")) {
                const ov = sceneOverrides.get("NoTelepathicKnowledge");
                const ruleStateValues: RuleStateValue[] = [
                  { path: `${resolvedActor.displayName}.knowledge[${factId}]`, value: actorKnowledge },
                  { path: `${factId}.public`, value: false },
                ];
                if (ov) {
                  recordOverrideUse(
                    ov,
                    BUILTIN_LAWS.NoTelepathicKnowledge,
                    beforeStep,
                    currSnap,
                    ruleStateValues,
                    stmt.span.start.offset,
                  );
                } else {
                  diagnostics.push({
                    code: "LawViolationError",
                    severity: "error",
                    message: `Scene "${scene.name}" violates built-in law 'NoTelepathicKnowledge': actor '${resolvedActor.displayName}' cannot broadcast fact '${factId}' without holding 'Knows' (holds '${actorKnowledge}').`,
                    span: stmt.span,
                    hint: `Have '${resolvedActor.displayName}' learn '${factId}' as 'Knows' (or trigger its state change \`by ${resolvedActor.displayName}\`) before broadcasting.`,
                  });
                }
              }
            }
          }
          // Only make fact globally public for unbounded broadcasts (not location-scoped broadcasts)
          if (stmt.target.kind === "none" || stmt.target.kind === "all") {
            setOwn(currSnap.publicFacts, factId, true);
            recordBlame(`facts.${factId}.public`, stmt.span, sceneIdx);
          }
          sceneTouchedFacts.add(factId);
          if (resolvedActor) {
            const actorState = getOwn(currSnap.characters, resolvedActor.actorId);
            if (actorState && actorState.alive) {
              setOwn(actorState.knowledge, factId, "Knows");
              recordBlame(`characters.${resolvedActor.actorId}.knowledge[${factId}]`, stmt.span, sceneIdx);
            }
          }
          if (stmt.target.kind === "all") {
            for (const [charId, c] of Object.entries(currSnap.characters)) {
              if (!isEntityActiveAtScene(program, "characters", charId, sceneIdx)) continue;
              if (!c.alive) continue;
              setOwn(c.knowledge, factId, "Knows");
              recordBlame(`characters.${charId}.knowledge[${factId}]`, stmt.span, sceneIdx);
            }
          } else if (stmt.target.kind === "locations") {
            const targetLocs = new Set(stmt.target.locations.map((l) => l.name));
            for (const [charId, c] of Object.entries(currSnap.characters)) {
              if (!isEntityActiveAtScene(program, "characters", charId, sceneIdx)) continue;
              if (!c.alive || c.location === null || !targetLocs.has(c.location)) continue;
              setOwn(c.knowledge, factId, "Knows");
              recordBlame(`characters.${charId}.knowledge[${factId}]`, stmt.span, sceneIdx);
            }
          }
          const bySuffix = resolvedActor ? ` by ${resolvedActor.displayName}` : "";
          const toSuffix =
            stmt.target.kind === "all"
              ? " to all"
              : stmt.target.kind === "locations"
                ? ` to [${stmt.target.locations.map((l) => l.name).join(", ")}]`
                : "";
          sceneStepLog.push(`[broadcast] ${factId}${bySuffix}${toSuffix}`);
          syncSceneFacts(stmt.span, true);
          checkStepLaws(stmt.span, beforeStep);
          break;
        }
  }
}

export function executeInferStmt(ctx: StmtExecContext, stmt: InferStmt): void {
  const {
    program,
    diagnostics,
    scene,
    sceneIdx,
    currSnap,
    activeCharacterIds,
    sceneTouchedFacts,
    sceneStepLog,
    recordBlame,
    syncSceneFacts,
    needsStepSnapshot,
    checkStepLaws,
  } = ctx;

  const obsSym = program.symbols.get(stmt.observer.name);
  let obsCharId = stmt.observer.name;
  let obsPersonaId: string | null = null;
  if (obsSym?.kind === "Persona") {
    const pMeta = getOwn(program.personas, obsSym.name);
    if (!pMeta) return;
    obsCharId = pMeta.character;
    obsPersonaId = pMeta.id;
  }
  const obsCh = getOwn(currSnap.characters, obsCharId);
  if (!obsCh) return;
  activeCharacterIds.add(obsCharId);
  if (!obsCh.alive) {
    diagnostics.push({
      code: "DeadLearnerError",
      severity: "error",
      message: `Dead character '${obsCharId}' cannot infer beliefs in scene "${scene.name}".`,
      span: stmt.span,
    });
    return;
  }
  if (obsPersonaId !== null && obsCh.persona !== obsPersonaId) {
    diagnostics.push({
      code: "InactivePersonaError",
      severity: "error",
      message: `Persona '${obsPersonaId}' is not currently active for '${obsCharId}' in scene "${scene.name}".`,
      span: stmt.observer.span,
    });
    return;
  }
  if (obsCharId === stmt.target.name) {
    diagnostics.push({
      code: "SelfSourceLearnError",
      severity: "error",
      message: `Character '${obsCharId}' cannot infer their own knowledge in scene "${scene.name}".`,
      span: stmt.target.span,
    });
    return;
  }

  const beforeStep = needsStepSnapshot() ? cloneSnapshot(currSnap, scene.name) : currSnap;
  if (!obsCh.beliefs) obsCh.beliefs = {};
  let targetBeliefs = getOwn(obsCh.beliefs, stmt.target.name);
  if (!targetBeliefs) {
    targetBeliefs = {};
    setOwn(obsCh.beliefs, stmt.target.name, targetBeliefs);
  }
  const newState = stmt.state.name as EpistemicState;
  setOwn(targetBeliefs, stmt.fact.name, newState);
  sceneTouchedFacts.add(stmt.fact.name);
  recordBlame(`characters.${obsCharId}.beliefs.${stmt.target.name}[${stmt.fact.name}]`, stmt.span, sceneIdx);
  const viaSuffix = stmt.via ? ` via "${stmt.via.value}"` : "";
  sceneStepLog.push(
    `[infer] ${obsPersonaId ?? obsCharId} believes ${stmt.target.name}.knowledge[${stmt.fact.name}] == ${newState}${viaSuffix}`,
  );
  syncSceneFacts(stmt.span, true);
  if (needsStepSnapshot()) checkStepLaws(stmt.span, beforeStep);
}

export function executeDeceiveStmt(ctx: StmtExecContext, stmt: DeceiveStmt): void {
  const {
    program,
    diagnostics,
    scene,
    sceneIdx,
    isTargetScene,
    currSnap,
    permanentlyOverridden,
    sceneOverrides,
    activeCharacterIds,
    sceneTouchedFacts,
    sceneStepLog,
    recordBlame,
    syncSceneFacts,
    makeInlineOverrideEntry,
    recordOverrideUse,
    needsStepSnapshot,
    checkStepLaws,
  } = ctx;

  const decSym = program.symbols.get(stmt.deceiver.name);
  let decCharId = stmt.deceiver.name;
  let decPersonaId: string | null = null;
  if (decSym?.kind === "Persona") {
    const pMeta = getOwn(program.personas, decSym.name);
    if (!pMeta) return;
    decCharId = pMeta.character;
    decPersonaId = pMeta.id;
  }
  const decCh = getOwn(currSnap.characters, decCharId);
  const tgtCh = getOwn(currSnap.characters, stmt.target.name);
  if (!decCh || !tgtCh) return;
  activeCharacterIds.add(decCharId);
  activeCharacterIds.add(stmt.target.name);

  if (!decCh.alive) {
    diagnostics.push({
      code: "DeadActorError",
      severity: "error",
      message: `Dead character '${decCharId}' cannot deceive '${stmt.target.name}' in scene "${scene.name}".`,
      span: stmt.span,
    });
    return;
  }
  if (decPersonaId !== null && decCh.persona !== decPersonaId) {
    diagnostics.push({
      code: "InactivePersonaError",
      severity: "error",
      message: `Persona '${decPersonaId}' is not currently active for '${decCharId}' in scene "${scene.name}".`,
      span: stmt.deceiver.span,
    });
    return;
  }
  if (!tgtCh.alive) {
    diagnostics.push({
      code: "DeadLearnerError",
      severity: "error",
      message: `Dead character '${stmt.target.name}' cannot be deceived in scene "${scene.name}".`,
      span: stmt.span,
    });
    return;
  }
  if (decCharId === stmt.target.name) {
    diagnostics.push({
      code: "SelfSourceLearnError",
      severity: "error",
      message: `Character '${decCharId}' cannot deceive themselves in scene "${scene.name}".`,
      span: stmt.target.span,
    });
    return;
  }

  const factId = stmt.fact.name;
  const newState = stmt.state.name as EpistemicState;
  const factInfo = getOwn(program.facts, factId);
  const liveTruth = getOwn(currSnap.factTruths, factId) ?? factInfo?.staticTruth;
  if (factInfo && liveTruth !== undefined) {
    if (newState === "Knows" && liveTruth === false) {
      diagnostics.push({
        code: "EpistemicError",
        severity: "error",
        message: `Target '${stmt.target.name}' cannot receive 'Knows' on currently false fact '${factId}' in 'deceive' (scene "${scene.name}").`,
        span: stmt.span,
      });
      return;
    }
    if (newState === "KnowsFalse" && liveTruth === true) {
      diagnostics.push({
        code: "EpistemicError",
        severity: "error",
        message: `Target '${stmt.target.name}' cannot receive 'KnowsFalse' on currently true fact '${factId}' in 'deceive' (scene "${scene.name}").`,
        span: stmt.span,
      });
      return;
    }
  }

  // Enforce spatial proximity when no communication channel `via` is provided
  if (!stmt.via && !isSameOrAdjacentLocation(decCh.location, tgtCh.location, program)) {
    const violation = `'${decCharId}' (${decCh.location ?? "null"}) and '${stmt.target.name}' (${tgtCh.location ?? "null"}) are neither in the same nor adjacent locations and no 'via' channel was specified`;
    if (!permanentlyOverridden.has("NoTelepathicKnowledge")) {
      if (stmt.inlineOverride) {
        const inlineEntry = makeInlineOverrideEntry("NoTelepathicKnowledge", stmt.inlineOverride);
        recordOverrideUse(
          inlineEntry,
          BUILTIN_LAWS.NoTelepathicKnowledge,
          currSnap,
          currSnap,
          [],
          stmt.span.start.offset,
        );
      } else {
        const ov = sceneOverrides.get("NoTelepathicKnowledge");
        if (ov && !ov.redundant) {
          recordOverrideUse(
            ov,
            BUILTIN_LAWS.NoTelepathicKnowledge,
            currSnap,
            currSnap,
            [],
            stmt.span.start.offset,
          );
        } else {
          diagnostics.push({
            code: "LawViolationError",
            severity: "error",
            message: `Scene "${scene.name}" violates built-in law 'NoTelepathicKnowledge' in 'deceive': ${violation}.`,
            span: stmt.span,
            hint: `Move both characters to the same/adjacent location, add \`via "<channel>"\`, or add \`override because "..."\`.`,
          });
          return;
        }
      }
    }
  }

  const prevTargetState: EpistemicState = getOwn(tgtCh.knowledge, factId) ?? "Unaware";
  if (
    isTargetScene &&
    (prevTargetState === "Knows" || prevTargetState === "KnowsFalse") &&
    prevTargetState !== newState
  ) {
    diagnostics.push({
      code: "DeceiveKnownFactWarning",
      severity: "warning",
      message: `Character '${decPersonaId ?? decCharId}' attempts to deceive '${stmt.target.name}' about '${factId}' as '${newState}', but '${stmt.target.name}' already holds '${prevTargetState}' in scene "${scene.name}".`,
      span: stmt.span,
      hint: "If the target already knows the truth, they may see through the deception (or update their knowledge via 'forget' / 'observe' first).",
    });
  }

  const beforeStep = needsStepSnapshot() ? cloneSnapshot(currSnap, scene.name) : currSnap;
  setOwn(tgtCh.knowledge, factId, newState);
  if (!decCh.beliefs) decCh.beliefs = {};
  let targetBeliefs = getOwn(decCh.beliefs, stmt.target.name);
  if (!targetBeliefs) {
    targetBeliefs = {};
    setOwn(decCh.beliefs, stmt.target.name, targetBeliefs);
  }
  setOwn(targetBeliefs, factId, newState);
  sceneTouchedFacts.add(factId);
  recordBlame(`characters.${stmt.target.name}.knowledge[${factId}]`, stmt.span, sceneIdx);
  recordBlame(`characters.${decCharId}.beliefs.${stmt.target.name}[${factId}]`, stmt.span, sceneIdx);
  const viaSuffix = stmt.via ? ` via "${stmt.via.value}"` : "";
  sceneStepLog.push(
    `[deceive] ${decPersonaId ?? decCharId} deceived ${stmt.target.name} about ${factId} as ${newState}${viaSuffix}`,
  );
  syncSceneFacts(stmt.span, true);
  if (needsStepSnapshot()) checkStepLaws(stmt.span, beforeStep);
}
