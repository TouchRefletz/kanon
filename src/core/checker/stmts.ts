import {
  ALLOWABLE_AUDIT_CATEGORIES,
  type Expr,
} from "../ast.js";
import { getOwn, hasOwn } from "../safeRecord.js";
import type { Span } from "../span.js";
import {
  EPISTEMIC_VALUES,
  isAssignable,
  isEpistemicState,
  type KanonType,
  optionalType,
  TYPE_BOOL,
  TYPE_CHARACTER,
  TYPE_INT,
  TYPE_ITEM,
  TYPE_LOCATION,
  TYPE_STRING,
  typeToString,
} from "../types.js";
import type { ExprChecker } from "./exprs.js";
import {
  type CheckerContext,
  isBuiltInLaw,
  suggestClosest,
} from "./types.js";

export function validateScenes(
  ctx: CheckerContext,
  exprChecker: ExprChecker,
): void {
  const {
    diagnostics,
    symbols,
    sceneDecls,
    locations,
    facts,
    personas,
    relations,
    factions,
    resources,
    characterMeta,
    characterSchemas,
    itemMeta,
    itemSchemas,
    worldSchema,
    laws,
    lawsById,
    emptyScope,
    emptyNonNull,
    isExprAssignable,
    checkEpistemicAgainstTruth,
  } = ctx;
  const { inferExprType, resolvePropertyType, unwrapOptional, areComparable } = exprChecker;

  // Precompute secret facts bound to personas or items (for observe protection)
  const secretFactsRequiringTarget = new Map<string, string>();
  for (const p of Object.values(personas)) {
    secretFactsRequiringTarget.set(p.secret, `persona '${p.id}'`);
  }
  for (const it of Object.values(itemMeta)) {
    if (typeof it.secret === "string") {
      secretFactsRequiringTarget.set(it.secret, `item '${it.id}'`);
    }
  }

  // Track earlier main-timeline scene names for clock/concurrency header validation
  const seenMainSceneNames = new Map<string, Span>();

  // Scenes
  for (const scene of sceneDecls) {
    if (
      scene.sourceAnchor &&
      (scene.sourceAnchor.startLine < 1 ||
        scene.sourceAnchor.endLine < scene.sourceAnchor.startLine)
    ) {
      diagnostics.push({
        code: "InvalidSourceRangeError",
        severity: "error",
        message: `Invalid '@source' line range L${scene.sourceAnchor.startLine}-L${scene.sourceAnchor.endLine} on scene "${scene.name}".`,
        span: scene.sourceAnchor.span,
        hint: "Start line must be >= 1 and end line must be >= start line.",
      });
    }
    if (scene.timeline === "recount" && scene.recountBy) {
      const wSym = symbols.get(scene.recountBy.name);
      if (!wSym) {
        diagnostics.push({
          code: "UndefinedSymbolError",
          severity: "error",
          message: `Undefined witness '${scene.recountBy.name}' on recount scene "${scene.name}".`,
          span: scene.recountBy.span,
        });
      } else if (wSym.kind !== "Character" && wSym.kind !== "Persona") {
        diagnostics.push({
          code: "TypeMismatchError",
          severity: "error",
          message: `Recount witness '${scene.recountBy.name}' must be a Character or Persona, got ${wSym.kind}.`,
          span: scene.recountBy.span,
        });
      }
    }
    if (scene.timeline === "main") {
      if (scene.fromInitial) {
        diagnostics.push({
          code: "TemporalContextError",
          severity: "error",
          message: `'from initial' is only allowed on 'flashback', 'flashforward', or 'recount' scenes, not scene "${scene.name}".`,
          span: scene.fromInitialSpan ?? scene.nameSpan,
        });
      }
      if (scene.atLocation) {
        diagnostics.push({
          code: "TemporalContextError",
          severity: "error",
          message: `'at <Location>' is only allowed on 'flashback', 'flashforward', or 'recount' scenes, not scene "${scene.name}".`,
          span: scene.atLocation.span,
        });
      }
      if (scene.presentCharacters !== undefined) {
        diagnostics.push({
          code: "TemporalContextError",
          severity: "error",
          message: `'with [...]' is only allowed on 'flashback', 'flashforward', or 'recount' scenes, not scene "${scene.name}".`,
          span: scene.presentSpan ?? scene.nameSpan,
        });
      }
      if (scene.after) {
        if (!seenMainSceneNames.has(scene.after.sceneName)) {
          diagnostics.push({
            code: "ClockError",
            severity: "error",
            message: `Scene "${scene.name}" declares 'after "${scene.after.sceneName}"', which is not an earlier main-timeline scene.`,
            span: scene.after.sceneNameSpan,
          });
        }
      }
      if (scene.concurrentWith) {
        if (!seenMainSceneNames.has(scene.concurrentWith.sceneName)) {
          diagnostics.push({
            code: "ClockError",
            severity: "error",
            message: `Scene "${scene.name}" declares 'concurrent with "${scene.concurrentWith.sceneName}"', which is not an earlier main-timeline scene.`,
            span: scene.concurrentWith.sceneNameSpan,
          });
        }
      }
      if (scene.after && scene.atTime) {
        diagnostics.push({
          code: "ClockError",
          severity: "error",
          message: `Scene "${scene.name}" cannot specify both 'at_time' and 'after'.`,
          span: scene.atTime.span,
        });
      }
      if (scene.concurrentWith && (scene.atTime || scene.after)) {
        diagnostics.push({
          code: "ClockError",
          severity: "error",
          message: `Scene "${scene.name}" cannot specify 'concurrent with' together with 'at_time' or 'after'.`,
          span: scene.concurrentWith.span,
        });
      }
      seenMainSceneNames.set(scene.name, scene.nameSpan);
    }
    if (scene.atLocation) {
      const locSym = symbols.get(scene.atLocation.name);
      if (!locSym) {
        diagnostics.push({
          code: "UndefinedSymbolError",
          severity: "error",
          message: `Undefined location '${scene.atLocation.name}' in 'at' clause of scene "${scene.name}".`,
          span: scene.atLocation.span,
        });
      } else if (locSym.kind !== "Location") {
        diagnostics.push({
          code: "TypeMismatchError",
          severity: "error",
          message: `'at' clause in scene "${scene.name}" expects a Location, got ${locSym.kind} '${locSym.name}'.`,
          span: scene.atLocation.span,
        });
      }
      if (scene.presentCharacters === undefined) {
        diagnostics.push({
          code: "TypeMismatchError",
          severity: "error",
          message: `Scene "${scene.name}" specifies 'at ${scene.atLocation.name}' without 'with [...]'.`,
          span: scene.atLocation.span,
          hint: `Use 'at ${scene.atLocation.name} with [Char1, ...]' to specify which characters start at that location.`,
        });
      }
    }
    if (scene.presentCharacters !== undefined) {
      const seenPresent = new Map<string, Span>();
      for (const chRef of scene.presentCharacters) {
        const prevSpan = seenPresent.get(chRef.name);
        if (prevSpan) {
          diagnostics.push({
            code: "DuplicateSymbolError",
            severity: "error",
            message: `Duplicate character '${chRef.name}' in 'with [...]' header of scene "${scene.name}".`,
            span: chRef.span,
            related: [{ message: `Previous entry for '${chRef.name}' is here.`, span: prevSpan }],
          });
          continue;
        }
        seenPresent.set(chRef.name, chRef.span);
        const sym = symbols.get(chRef.name);
        if (!sym) {
          diagnostics.push({
            code: "UndefinedSymbolError",
            severity: "error",
            message: `Undefined character '${chRef.name}' in 'with [...]' header of scene "${scene.name}".`,
            span: chRef.span,
          });
        } else if (sym.kind !== "Character") {
          diagnostics.push({
            code: "TypeMismatchError",
            severity: "error",
            message: `'with [...]' header of scene "${scene.name}" expects Character, got ${sym.kind} '${sym.name}'.`,
            span: chRef.span,
          });
        }
      }
    }

    for (const stmt of scene.statements) {
      if (stmt.shot?.target) {
        const shotSym = symbols.get(stmt.shot.target.name);
        if (!shotSym) {
          diagnostics.push({
            code: "UndefinedSymbolError",
            severity: "error",
            message: `Undefined target '${stmt.shot.target.name}' in '@shot' annotation.`,
            span: stmt.shot.target.span,
          });
        } else if (
          shotSym.kind !== "Character" &&
          shotSym.kind !== "Persona" &&
          shotSym.kind !== "Item" &&
          shotSym.kind !== "Location"
        ) {
          diagnostics.push({
            code: "TypeMismatchError",
            severity: "error",
            message: `'@shot ... on' expects a Character, Persona, Item, or Location, got ${shotSym.kind} '${shotSym.name}'.`,
            span: stmt.shot.target.span,
          });
        }
      }
      switch (stmt.kind) {
        case "RequiresStmt": {
          const t = inferExprType(stmt.expr, "none", emptyScope, emptyNonNull, "requires");
          if (t && !isAssignable(TYPE_BOOL, t)) {
            diagnostics.push({
              code: "TypeMismatchError",
              severity: "error",
              message: `'requires' condition must evaluate to 'Bool', got '${typeToString(t)}'.`,
              span: stmt.expr.span,
            });
          }
          break;
        }
        case "SetStmt": {
          const objName = stmt.target.object.name;
          const fieldName = stmt.target.field.name;
          const rhsType = inferExprType(stmt.value, "none");

          if (stmt.actor) {
            const actorSym = symbols.get(stmt.actor.name);
            if (!actorSym) {
              diagnostics.push({
                code: "UndefinedSymbolError",
                severity: "error",
                message: `Undefined actor '${stmt.actor.name}' in 'set ... by'.`,
                span: stmt.actor.span,
              });
            } else if (actorSym.kind !== "Character" && actorSym.kind !== "Persona") {
              diagnostics.push({
                code: "TypeMismatchError",
                severity: "error",
                message: `'set ... by' actor must be a Character or Persona, got ${actorSym.kind} '${actorSym.name}'.`,
                span: stmt.actor.span,
              });
            }
          }

          if (objName === "world") {
            const targetType = getOwn(worldSchema, fieldName);
            if (!targetType) {
              const suggestion = suggestClosest(fieldName, Object.keys(worldSchema));
              diagnostics.push({
                code: "UnknownFieldError",
                severity: "error",
                message: `Unknown field '${fieldName}' on 'world'.`,
                span: stmt.target.field.span,
                ...(suggestion ? { hint: `Did you mean '${suggestion}'?` } : {}),
              });
              break;
            }
            if (rhsType && !isExprAssignable(targetType, rhsType, stmt.value, emptyScope)) {
              diagnostics.push({
                code: "TypeMismatchError",
                severity: "error",
                message: `Cannot assign '${typeToString(rhsType)}' to 'world.${fieldName}' of type '${typeToString(targetType)}'.`,
                span: stmt.value.span,
              });
            }
            break;
          }

          const sym = symbols.get(objName);
          if (!sym) {
            diagnostics.push({
              code: "UndefinedSymbolError",
              severity: "error",
              message: `Undefined symbol '${objName}'.`,
              span: stmt.target.object.span,
            });
            break;
          }

          if (sym.kind === "Item") {
            const schema = getOwn(itemSchemas, sym.name);
            if (fieldName === "owner") {
              diagnostics.push({
                code: "InvalidSetTargetError",
                severity: "error",
                message: `Cannot use 'set' to modify '${objName}.owner'.`,
                span: stmt.target.span,
                hint: `Use \`transfer ${objName} to <Character | Item | null>\` to change item ownership.`,
              });
              break;
            }
            if (fieldName === "container") {
              diagnostics.push({
                code: "InvalidSetTargetError",
                severity: "error",
                message: `Cannot use 'set' to modify '${objName}.container'.`,
                span: stmt.target.span,
                hint: `Use \`transfer ${objName} to <Item | Character | null>\` to move items in or out of containers.`,
              });
              break;
            }
            if (fieldName === "location") {
              diagnostics.push({
                code: "InvalidSetTargetError",
                severity: "error",
                message: `Cannot use 'set' to modify '${objName}.location'.`,
                span: stmt.target.span,
                hint: "An item's location automatically follows its owner or is set when dropped with `transfer`.",
              });
              break;
            }
            if (fieldName === "destroyed") {
              diagnostics.push({
                code: "InvalidSetTargetError",
                severity: "error",
                message: `Cannot use 'set' to modify '${objName}.destroyed'.`,
                span: stmt.target.span,
                hint: `Use \`destroy ${objName}\` instead.`,
              });
              break;
            }
            if (fieldName === "name") {
              diagnostics.push({
                code: "ImmutableFieldError",
                severity: "error",
                message: `Field 'name' on item '${objName}' is immutable.`,
                span: stmt.target.span,
              });
              break;
            }
            if (hasOwn(schema?.constTypes, fieldName)) {
              diagnostics.push({
                code: "ImmutableFieldError",
                severity: "error",
                message: `Field '${fieldName}' on item '${objName}' is declared 'const' and cannot be modified.`,
                span: stmt.target.span,
              });
              break;
            }
            const targetType = getOwn(schema?.varTypes, fieldName) ?? null;
            if (!targetType) {
              diagnostics.push({
                code: "UnknownFieldError",
                severity: "error",
                message: `Item '${objName}' does not have mutable field '${fieldName}'.`,
                span: stmt.target.span,
                hint: `Use \`transfer ${objName} to <Character | null>\` to change item ownership, or declare a 'var' trait field.`,
              });
              break;
            }
            if (rhsType && !isExprAssignable(targetType, rhsType, stmt.value, emptyScope)) {
              diagnostics.push({
                code: "TypeMismatchError",
                severity: "error",
                message: `Cannot assign '${typeToString(rhsType)}' to '${objName}.${fieldName}' of type '${typeToString(targetType)}'.`,
                span: stmt.value.span,
              });
            }
            break;
          }

          if (sym.kind === "Character") {
            const schema = getOwn(characterSchemas, sym.name);
            if (fieldName === "name" || fieldName === "bio") {
              diagnostics.push({
                code: "ImmutableFieldError",
                severity: "error",
                message: `Field '${fieldName}' on character '${objName}' is immutable.`,
                span: stmt.target.span,
                hint: "Character metadata ('name', 'bio') and 'const' fields cannot be modified inside scenes.",
              });
              break;
            }
            if (hasOwn(schema?.constTypes, fieldName)) {
              diagnostics.push({
                code: "ImmutableFieldError",
                severity: "error",
                message: `Field '${fieldName}' on character '${objName}' is declared 'const' and cannot be modified.`,
                span: stmt.target.span,
              });
              break;
            }
            if (fieldName === "persona") {
              diagnostics.push({
                code: "InvalidSetTargetError",
                severity: "error",
                message: `Cannot use 'set' to modify '${objName}.persona'.`,
                span: stmt.target.span,
                hint: `Use \`assume ${objName} as <Persona>\` or \`unmask ${objName}\` instead.`,
              });
              break;
            }
            if (fieldName === "attached_to") {
              diagnostics.push({
                code: "InvalidSetTargetError",
                severity: "error",
                message: `Cannot use 'set' to modify '${objName}.attached_to'.`,
                span: stmt.target.span,
                hint: `Use \`attach ${objName} to <Host>\` or \`detach ${objName}\` instead.`,
              });
              break;
            }
            if (fieldName === "knowledge") {
              diagnostics.push({
                code: "InvalidSetTargetError",
                severity: "error",
                message: `Cannot use 'set' to modify '${objName}.knowledge'.`,
                span: stmt.target.span,
                hint: `Use \`learn ${objName} <Fact> as <Epistemic>\` to update knowledge.`,
              });
              break;
            }

            let targetType: KanonType | null = null;
            if (fieldName === "alive") targetType = TYPE_BOOL;
            else if (fieldName === "location") targetType = optionalType(TYPE_LOCATION);
            else if (fieldName === "arc" || fieldName === "goal") targetType = TYPE_STRING;
            else targetType = getOwn(schema?.varTypes, fieldName) ?? null;

            if (!targetType) {
              const suggestion = suggestClosest(fieldName, [
                "alive",
                "location",
                "arc",
                "goal",
                ...Object.keys(schema?.varTypes ?? {}),
              ]);
              diagnostics.push({
                code: "UnknownFieldError",
                severity: "error",
                message: `Unknown mutable field '${fieldName}' on character '${objName}'.`,
                span: stmt.target.field.span,
                ...(suggestion ? { hint: `Did you mean '${suggestion}'?` } : {}),
              });
              break;
            }

            if (rhsType && !isExprAssignable(targetType, rhsType, stmt.value, emptyScope)) {
              diagnostics.push({
                code: "TypeMismatchError",
                severity: "error",
                message: `Cannot assign '${typeToString(rhsType)}' to '${objName}.${fieldName}' of type '${typeToString(targetType)}'.`,
                span: stmt.value.span,
              });
            }
            break;
          }

          diagnostics.push({
            code: "InvalidSetTargetError",
            severity: "error",
            message: `'set' can only mutate fields on 'world', 'character.state', or mutable 'item' fields, got ${sym.kind} '${objName}'.`,
            span: stmt.target.object.span,
          });
          break;
        }
        case "TransferStmt": {
          const itemSym = symbols.get(stmt.item.name);
          if (!itemSym) {
            diagnostics.push({
              code: "UndefinedSymbolError",
              severity: "error",
              message: `Undefined item '${stmt.item.name}'.`,
              span: stmt.item.span,
            });
          } else if (itemSym.kind !== "Item") {
            diagnostics.push({
              code: "TypeMismatchError",
              severity: "error",
              message: `'transfer' expects an Item, got ${itemSym.kind} '${itemSym.name}'.`,
              span: stmt.item.span,
            });
          }
          if (stmt.to) {
            const targetSym = symbols.get(stmt.to.name);
            if (!targetSym) {
              diagnostics.push({
                code: "UndefinedSymbolError",
                severity: "error",
                message: `Undefined character or item '${stmt.to.name}'.`,
                span: stmt.to.span,
              });
            } else if (targetSym.kind !== "Character" && targetSym.kind !== "Item") {
              diagnostics.push({
                code: "TypeMismatchError",
                severity: "error",
                message: `'transfer' recipient must be a Character, Item, or null, got ${targetSym.kind} '${targetSym.name}'.`,
                span: stmt.to.span,
              });
            } else if (targetSym.kind === "Item" && targetSym.name === stmt.item.name) {
              diagnostics.push({
                code: "CyclicItemContainerError",
                severity: "error",
                message: `Item '${stmt.item.name}' cannot be transferred into itself.`,
                span: stmt.span,
              });
            }
          }
          if (stmt.inlineOverride && stmt.inlineOverride.reason.trim().length === 0) {
            diagnostics.push({
              code: "EmptyOverrideReasonError",
              severity: "error",
              message: `'transfer ${stmt.item.name}' inline override must provide a non-empty justification string.`,
              span: stmt.inlineOverride.reasonSpan,
              hint: "Explain why PhysicalTransfer is intentionally broken on this transfer so semantic auditing can evaluate it.",
            });
          }
          break;
        }
        case "LearnStmt": {
          const charSym = symbols.get(stmt.character.name);
          if (!charSym) {
            diagnostics.push({
              code: "UndefinedSymbolError",
              severity: "error",
              message: `Undefined character '${stmt.character.name}'.`,
              span: stmt.character.span,
            });
          } else if (charSym.kind !== "Character") {
            diagnostics.push({
              code: "TypeMismatchError",
              severity: "error",
              message: `'learn' expects a Character, got ${charSym.kind} '${charSym.name}'.`,
              span: stmt.character.span,
            });
          }
          const factSym = symbols.get(stmt.fact.name);
          if (!factSym) {
            diagnostics.push({
              code: "UndefinedSymbolError",
              severity: "error",
              message: `Undefined fact '${stmt.fact.name}'.`,
              span: stmt.fact.span,
            });
          } else if (factSym.kind !== "Fact") {
            diagnostics.push({
              code: "TypeMismatchError",
              severity: "error",
              message: `'learn' expects a Fact, got ${factSym.kind} '${factSym.name}'.`,
              span: stmt.fact.span,
            });
          }
          const factInfo = factSym?.kind === "Fact" ? getOwn(facts, factSym.name) : undefined;
          if (!isEpistemicState(stmt.state.name)) {
            diagnostics.push({
              code: "TypeMismatchError",
              severity: "error",
              message: `Invalid epistemic state '${stmt.state.name}'.`,
              span: stmt.state.span,
              hint: `Valid values: ${EPISTEMIC_VALUES.join(", ")}.`,
            });
          } else if (factInfo && factInfo.staticTruth !== null) {
            checkEpistemicAgainstTruth(
              factInfo,
              stmt.state.name,
              stmt.state.span,
              `Character '${stmt.character.name}'`,
            );
          }
          if (stmt.inlineOverride && stmt.inlineOverride.reason.trim().length === 0) {
            diagnostics.push({
              code: "EmptyOverrideReasonError",
              severity: "error",
              message: `'learn ${stmt.character.name} ${stmt.fact.name}' inline override must provide a non-empty justification string.`,
              span: stmt.inlineOverride.reasonSpan,
              hint: "Explain why NoTelepathicKnowledge is intentionally broken on this learn statement so semantic auditing can evaluate it.",
            });
          }
          if (stmt.source) {
            const srcSym = symbols.get(stmt.source.name);
            if (!srcSym) {
              diagnostics.push({
                code: "UndefinedSymbolError",
                severity: "error",
                message: `Undefined source '${stmt.source.name}' in 'learn ... from'.`,
                span: stmt.source.span,
              });
            } else if (srcSym.kind !== "Character" && srcSym.kind !== "Persona") {
              diagnostics.push({
                code: "TypeMismatchError",
                severity: "error",
                message: `'learn ... from' source must be a Character or Persona, got ${srcSym.kind} '${srcSym.name}'.`,
                span: stmt.source.span,
              });
            } else if (charSym?.kind === "Character") {
              const srcCharId =
                srcSym.kind === "Persona" ? getOwn(personas, srcSym.name)?.character : srcSym.name;
              if (srcCharId && srcCharId === charSym.name) {
                diagnostics.push({
                  code: "SelfSourceLearnError",
                  severity: "error",
                  message: `Character '${charSym.name}' cannot learn a fact from themselves ('${srcSym.name}').`,
                  span: stmt.source.span,
                });
              }
            }
          }
          if (stmt.via && stmt.via.value.trim().length === 0) {
            diagnostics.push({
              code: "EmptyChannelError",
              severity: "error",
              message: `Communication channel in 'learn ... via' cannot be empty.`,
              span: stmt.via.span,
              hint: 'Provide a non-empty channel description, e.g. `via "phone"` or `via "communicator"`.',
            });
          }
          break;
        }
        case "BatchSetStmt": {
          const rhsType = inferExprType(stmt.value, "none");
          if (stmt.actor) {
            const actorSym = symbols.get(stmt.actor.name);
            if (!actorSym) {
              diagnostics.push({
                code: "UndefinedSymbolError",
                severity: "error",
                message: `Undefined actor '${stmt.actor.name}' in batch 'set ... by'.`,
                span: stmt.actor.span,
              });
            } else if (actorSym.kind !== "Character" && actorSym.kind !== "Persona") {
              diagnostics.push({
                code: "TypeMismatchError",
                severity: "error",
                message: `Batch 'set ... by' actor must be a Character or Persona, got ${actorSym.kind} '${actorSym.name}'.`,
                span: stmt.actor.span,
              });
            }
          }
          if (stmt.objects.length === 0) {
            diagnostics.push({
              code: "TypeMismatchError",
              severity: "error",
              message: "Batch 'set' target list cannot be empty.",
              span: stmt.span,
            });
            break;
          }
          const fieldName = stmt.field.name;
          const seenBatchObjs = new Map<string, Span>();
          for (const obj of stmt.objects) {
            const objName = obj.name;
            const prevBatchSpan = seenBatchObjs.get(objName);
            if (prevBatchSpan) {
              diagnostics.push({
                code: "DuplicateSymbolError",
                severity: "error",
                message: `Duplicate target '${objName}' in batch 'set'.`,
                span: obj.span,
                related: [{ message: `Previous target '${objName}' is here.`, span: prevBatchSpan }],
              });
              continue;
            }
            seenBatchObjs.set(objName, obj.span);
            if (objName === "world") {
              const targetType = getOwn(worldSchema, fieldName);
              if (!targetType) {
                diagnostics.push({
                  code: "UnknownFieldError",
                  severity: "error",
                  message: `Unknown field '${fieldName}' on 'world'.`,
                  span: stmt.field.span,
                });
              } else if (rhsType && !isExprAssignable(targetType, rhsType, stmt.value, emptyScope)) {
                diagnostics.push({
                  code: "TypeMismatchError",
                  severity: "error",
                  message: `Cannot assign '${typeToString(rhsType)}' to 'world.${fieldName}' of type '${typeToString(targetType)}'.`,
                  span: stmt.value.span,
                });
              }
              continue;
            }
            const sym = symbols.get(objName);
            if (!sym) {
              diagnostics.push({
                code: "UndefinedSymbolError",
                severity: "error",
                message: `Undefined symbol '${objName}' in batch 'set'.`,
                span: obj.span,
              });
              continue;
            }
            if (sym.kind === "Item") {
              const schema = getOwn(itemSchemas, sym.name);
              if (
                fieldName === "owner" ||
                fieldName === "container" ||
                fieldName === "location" ||
                fieldName === "destroyed"
              ) {
                diagnostics.push({
                  code: "InvalidSetTargetError",
                  severity: "error",
                  message: `Cannot use 'set' to modify '${objName}.${fieldName}'.`,
                  span: stmt.field.span,
                });
              } else if (fieldName === "name") {
                diagnostics.push({
                  code: "ImmutableFieldError",
                  severity: "error",
                  message: `Field 'name' on item '${objName}' is immutable.`,
                  span: stmt.field.span,
                });
              } else if (hasOwn(schema?.constTypes, fieldName)) {
                diagnostics.push({
                  code: "ImmutableFieldError",
                  severity: "error",
                  message: `Field '${fieldName}' on item '${objName}' is declared 'const' and cannot be modified.`,
                  span: stmt.field.span,
                });
              } else {
                const targetType = getOwn(schema?.varTypes, fieldName) ?? null;
                if (!targetType) {
                  diagnostics.push({
                    code: "UnknownFieldError",
                    severity: "error",
                    message: `Item '${objName}' does not have mutable field '${fieldName}'.`,
                    span: stmt.field.span,
                  });
                } else if (rhsType && !isExprAssignable(targetType, rhsType, stmt.value, emptyScope)) {
                  diagnostics.push({
                    code: "TypeMismatchError",
                    severity: "error",
                    message: `Cannot assign '${typeToString(rhsType)}' to '${objName}.${fieldName}' of type '${typeToString(targetType)}'.`,
                    span: stmt.value.span,
                  });
                }
              }
              continue;
            }
            if (sym.kind === "Character") {
              const schema = getOwn(characterSchemas, sym.name);
              if (fieldName === "name" || fieldName === "bio" || hasOwn(schema?.constTypes, fieldName)) {
                diagnostics.push({
                  code: "ImmutableFieldError",
                  severity: "error",
                  message: `Field '${fieldName}' on character '${objName}' is immutable.`,
                  span: stmt.field.span,
                });
              } else if (
                fieldName === "persona" ||
                fieldName === "knowledge" ||
                fieldName === "attached_to"
              ) {
                diagnostics.push({
                  code: "InvalidSetTargetError",
                  severity: "error",
                  message: `Cannot use 'set' to modify '${objName}.${fieldName}'.`,
                  span: stmt.field.span,
                });
              } else {
                let targetType: KanonType | null = null;
                if (fieldName === "alive") targetType = TYPE_BOOL;
                else if (fieldName === "location") targetType = optionalType(TYPE_LOCATION);
                else if (fieldName === "arc" || fieldName === "goal") targetType = TYPE_STRING;
                else targetType = getOwn(schema?.varTypes, fieldName) ?? null;
                if (!targetType) {
                  diagnostics.push({
                    code: "UnknownFieldError",
                    severity: "error",
                    message: `Unknown mutable field '${fieldName}' on character '${objName}'.`,
                    span: stmt.field.span,
                  });
                } else if (rhsType && !isExprAssignable(targetType, rhsType, stmt.value, emptyScope)) {
                  diagnostics.push({
                    code: "TypeMismatchError",
                    severity: "error",
                    message: `Cannot assign '${typeToString(rhsType)}' to '${objName}.${fieldName}' of type '${typeToString(targetType)}'.`,
                    span: stmt.value.span,
                  });
                }
              }
              continue;
            }
            diagnostics.push({
              code: "InvalidSetTargetError",
              severity: "error",
              message: `'set' can only mutate fields on 'world', 'character.state', or mutable 'item' fields, got ${sym.kind} '${objName}'.`,
              span: obj.span,
            });
          }
          break;
        }
        case "MoveStmt": {
          if (stmt.characters.length === 0) {
            diagnostics.push({
              code: "TypeMismatchError",
              severity: "error",
              message: "'move' character list cannot be empty.",
              span: stmt.span,
            });
          }
          const seenMoveChars = new Map<string, Span>();
          for (const c of stmt.characters) {
            const prevMoveSpan = seenMoveChars.get(c.name);
            if (prevMoveSpan) {
              diagnostics.push({
                code: "DuplicateSymbolError",
                severity: "error",
                message: `Duplicate character '${c.name}' in 'move'.`,
                span: c.span,
                related: [{ message: `Previous character '${c.name}' is here.`, span: prevMoveSpan }],
              });
              continue;
            }
            seenMoveChars.set(c.name, c.span);
            const sym = symbols.get(c.name);
            if (!sym) {
              diagnostics.push({
                code: "UndefinedSymbolError",
                severity: "error",
                message: `Undefined character '${c.name}' in 'move'.`,
                span: c.span,
              });
            } else if (sym.kind !== "Character") {
              diagnostics.push({
                code: "TypeMismatchError",
                severity: "error",
                message: `'move' expects Character, got ${sym.kind} '${sym.name}'.`,
                span: c.span,
              });
            }
          }
          if (stmt.to) {
            const locSym = symbols.get(stmt.to.name);
            if (!locSym) {
              diagnostics.push({
                code: "UndefinedSymbolError",
                severity: "error",
                message: `Undefined location '${stmt.to.name}' in 'move'.`,
                span: stmt.to.span,
              });
            } else if (locSym.kind !== "Location") {
              diagnostics.push({
                code: "TypeMismatchError",
                severity: "error",
                message: `'move' destination must be a Location or null, got ${locSym.kind} '${locSym.name}'.`,
                span: stmt.to.span,
              });
            }
          }
          break;
        }
        case "ForgetStmt": {
          if (stmt.characters.length === 0) {
            diagnostics.push({
              code: "TypeMismatchError",
              severity: "error",
              message: "'forget' character list cannot be empty.",
              span: stmt.span,
            });
          }
          const seenForgetChars = new Map<string, Span>();
          for (const c of stmt.characters) {
            const prevForgetSpan = seenForgetChars.get(c.name);
            if (prevForgetSpan) {
              diagnostics.push({
                code: "DuplicateSymbolError",
                severity: "error",
                message: `Duplicate character '${c.name}' in 'forget'.`,
                span: c.span,
                related: [{ message: `Previous character '${c.name}' is here.`, span: prevForgetSpan }],
              });
              continue;
            }
            seenForgetChars.set(c.name, c.span);
            const sym = symbols.get(c.name);
            if (!sym) {
              diagnostics.push({
                code: "UndefinedSymbolError",
                severity: "error",
                message: `Undefined character '${c.name}' in 'forget'.`,
                span: c.span,
              });
            } else if (sym.kind !== "Character") {
              diagnostics.push({
                code: "TypeMismatchError",
                severity: "error",
                message: `'forget' expects Character, got ${sym.kind} '${sym.name}'.`,
                span: c.span,
              });
            }
          }
          if (stmt.facts.kind === "list") {
            if (stmt.facts.facts.length === 0) {
              diagnostics.push({
                code: "TypeMismatchError",
                severity: "error",
                message: "'forget' fact list cannot be empty.",
                span: stmt.facts.span,
              });
            }
            const seenForgetFacts = new Map<string, Span>();
            for (const f of stmt.facts.facts) {
              const prevFFSpan = seenForgetFacts.get(f.name);
              if (prevFFSpan) {
                diagnostics.push({
                  code: "DuplicateSymbolError",
                  severity: "error",
                  message: `Duplicate fact '${f.name}' in 'forget'.`,
                  span: f.span,
                  related: [{ message: `Previous fact '${f.name}' is here.`, span: prevFFSpan }],
                });
                continue;
              }
              seenForgetFacts.set(f.name, f.span);
              const fSym = symbols.get(f.name);
              if (!fSym) {
                diagnostics.push({
                  code: "UndefinedSymbolError",
                  severity: "error",
                  message: `Undefined fact '${f.name}' in 'forget'.`,
                  span: f.span,
                });
              } else if (fSym.kind !== "Fact") {
                diagnostics.push({
                  code: "TypeMismatchError",
                  severity: "error",
                  message: `'forget' expects Fact, got ${fSym.kind} '${fSym.name}'.`,
                  span: f.span,
                });
              }
            }
          } else {
            const seenExceptFacts = new Map<string, Span>();
            for (const f of stmt.facts.except) {
              const prevExSpan = seenExceptFacts.get(f.name);
              if (prevExSpan) {
                diagnostics.push({
                  code: "DuplicateSymbolError",
                  severity: "error",
                  message: `Duplicate fact '${f.name}' in 'forget ... all except'.`,
                  span: f.span,
                  related: [{ message: `Previous fact '${f.name}' is here.`, span: prevExSpan }],
                });
                continue;
              }
              seenExceptFacts.set(f.name, f.span);
              const fSym = symbols.get(f.name);
              if (!fSym) {
                diagnostics.push({
                  code: "UndefinedSymbolError",
                  severity: "error",
                  message: `Undefined fact '${f.name}' in 'forget ... all except'.`,
                  span: f.span,
                });
              } else if (fSym.kind !== "Fact") {
                diagnostics.push({
                  code: "TypeMismatchError",
                  severity: "error",
                  message: `'forget ... all except' expects Fact, got ${fSym.kind} '${fSym.name}'.`,
                  span: f.span,
                });
              }
            }
          }
          if (stmt.actor) {
            const actorSym = symbols.get(stmt.actor.name);
            if (!actorSym) {
              diagnostics.push({
                code: "UndefinedSymbolError",
                severity: "error",
                message: `Undefined actor '${stmt.actor.name}' in 'forget ... by'.`,
                span: stmt.actor.span,
              });
            } else if (actorSym.kind !== "Character" && actorSym.kind !== "Persona") {
              diagnostics.push({
                code: "TypeMismatchError",
                severity: "error",
                message: `'forget ... by' actor must be a Character or Persona, got ${actorSym.kind} '${actorSym.name}'.`,
                span: stmt.actor.span,
              });
            }
          }
          break;
        }
        case "CheckpointStmt":
          break;
        case "RewindStmt": {
          if (stmt.keepKnowledge.kind === "characters") {
            if (stmt.keepKnowledge.targets.length === 0) {
              diagnostics.push({
                code: "TypeMismatchError",
                severity: "error",
                message: "'rewind ... keeping knowledge of [...]' list cannot be empty.",
                span: stmt.keepKnowledge.span,
              });
            }
            const seenTargets = new Map<string, Span>();
            for (const t of stmt.keepKnowledge.targets) {
              const tSym = symbols.get(t.name);
              if (!tSym) {
                diagnostics.push({
                  code: "UndefinedSymbolError",
                  severity: "error",
                  message: `Undefined character or persona '${t.name}' in 'rewind ... keeping knowledge of'.`,
                  span: t.span,
                });
              } else if (tSym.kind !== "Character" && tSym.kind !== "Persona") {
                diagnostics.push({
                  code: "TypeMismatchError",
                  severity: "error",
                  message: `'rewind ... keeping knowledge of' expects Character or Persona, got ${tSym.kind} '${tSym.name}'.`,
                  span: t.span,
                });
              } else {
                const resolvedCharId =
                  tSym.kind === "Persona" ? (getOwn(personas, tSym.name)?.character ?? tSym.name) : tSym.name;
                const prevTSpan = seenTargets.get(resolvedCharId);
                if (prevTSpan) {
                  diagnostics.push({
                    code: "DuplicateSymbolError",
                    severity: "error",
                    message: `Duplicate target '${t.name}' (resolves to character '${resolvedCharId}') in 'rewind ... keeping knowledge of'.`,
                    span: t.span,
                    related: [{ message: `Previous target for '${resolvedCharId}' is here.`, span: prevTSpan }],
                  });
                } else {
                  seenTargets.set(resolvedCharId, t.span);
                }
              }
            }
          }
          break;
        }
        case "AllowStmt": {
          if (!(ALLOWABLE_AUDIT_CATEGORIES as readonly string[]).includes(stmt.category.name)) {
            diagnostics.push({
              code: "TypeMismatchError",
              severity: "error",
              message: `Unknown 'allow' category '${stmt.category.name}'.`,
              span: stmt.category.span,
              hint: `Valid categories for 'allow': ${ALLOWABLE_AUDIT_CATEGORIES.join(", ")}.`,
            });
          }
          if (stmt.reason.trim().length === 0) {
            diagnostics.push({
              code: "EmptyOverrideReasonError",
              severity: "error",
              message: `'allow ${stmt.category.name}' must provide a non-empty justification string.`,
              span: stmt.reasonSpan,
              hint: "Explain why this potential continuity tension is intentional; Gemini will verify whether the justification is grounded in canon.",
            });
          }
          break;
        }
        case "BroadcastStmt": {
          const factSym = symbols.get(stmt.fact.name);
          if (!factSym) {
            diagnostics.push({
              code: "UndefinedSymbolError",
              severity: "error",
              message: `Undefined fact '${stmt.fact.name}' in 'broadcast'.`,
              span: stmt.fact.span,
            });
          } else if (factSym.kind !== "Fact") {
            diagnostics.push({
              code: "TypeMismatchError",
              severity: "error",
              message: `'broadcast' expects a Fact, got ${factSym.kind} '${factSym.name}'.`,
              span: stmt.fact.span,
            });
          } else {
            const factInfo = getOwn(facts, factSym.name);
            if (factInfo && factInfo.staticTruth === false) {
              diagnostics.push({
                code: "BroadcastFalseFactError",
                severity: "error",
                message: `Cannot broadcast false fact '${factInfo.id}': 'broadcast' models true alerts/facts, not falsehoods.`,
                span: stmt.span,
                related: [
                  {
                    message: `Fact '${factInfo.id}' is declared with truth = false here.`,
                    span: factInfo.span,
                  },
                ],
                hint: "Use `learn <Char> <Fact> as Believes` to spread a false belief or rumor instead of `broadcast`.",
              });
            }
          }
          if (stmt.actor) {
            const actorSym = symbols.get(stmt.actor.name);
            if (!actorSym) {
              diagnostics.push({
                code: "UndefinedSymbolError",
                severity: "error",
                message: `Undefined actor '${stmt.actor.name}' in 'broadcast ... by'.`,
                span: stmt.actor.span,
              });
            } else if (actorSym.kind !== "Character" && actorSym.kind !== "Persona") {
              diagnostics.push({
                code: "TypeMismatchError",
                severity: "error",
                message: `'broadcast ... by' actor must be a Character or Persona, got ${actorSym.kind} '${actorSym.name}'.`,
                span: stmt.actor.span,
              });
            }
          }
          if (stmt.target.kind === "locations") {
            if (stmt.target.locations.length === 0) {
              diagnostics.push({
                code: "TypeMismatchError",
                severity: "error",
                message: "'broadcast to [...]' location list cannot be empty.",
                span: stmt.target.span,
              });
            }
            const seenLocs = new Map<string, Span>();
            for (const locRef of stmt.target.locations) {
              const prevLocSpan = seenLocs.get(locRef.name);
              if (prevLocSpan) {
                diagnostics.push({
                  code: "DuplicateSymbolError",
                  severity: "error",
                  message: `Duplicate location '${locRef.name}' in 'broadcast to [...]' list.`,
                  span: locRef.span,
                  related: [{ message: `Previous entry for '${locRef.name}' is here.`, span: prevLocSpan }],
                });
                continue;
              }
              seenLocs.set(locRef.name, locRef.span);
              const locSym = symbols.get(locRef.name);
              if (!locSym) {
                diagnostics.push({
                  code: "UndefinedSymbolError",
                  severity: "error",
                  message: `Undefined location '${locRef.name}' in 'broadcast to [...]'.`,
                  span: locRef.span,
                });
              } else if (locSym.kind !== "Location") {
                diagnostics.push({
                  code: "TypeMismatchError",
                  severity: "error",
                  message: `'broadcast to [...]' expects Location, got ${locSym.kind} '${locSym.name}'.`,
                  span: locRef.span,
                });
              }
            }
          }
          break;
        }
        case "AssumeStmt": {
          const charSym = symbols.get(stmt.character.name);
          if (!charSym) {
            diagnostics.push({
              code: "UndefinedSymbolError",
              severity: "error",
              message: `Undefined character '${stmt.character.name}'.`,
              span: stmt.character.span,
            });
          } else if (charSym.kind !== "Character") {
            diagnostics.push({
              code: "TypeMismatchError",
              severity: "error",
              message: `'assume' expects a Character, got ${charSym.kind} '${charSym.name}'.`,
              span: stmt.character.span,
            });
          }
          const personaSym = symbols.get(stmt.persona.name);
          if (!personaSym) {
            diagnostics.push({
              code: "UndefinedSymbolError",
              severity: "error",
              message: `Undefined persona '${stmt.persona.name}'.`,
              span: stmt.persona.span,
            });
          } else if (personaSym.kind !== "Persona") {
            diagnostics.push({
              code: "TypeMismatchError",
              severity: "error",
              message: `'assume' expects a Persona, got ${personaSym.kind} '${personaSym.name}'.`,
              span: stmt.persona.span,
            });
          } else if (charSym?.kind === "Character") {
            const pMeta = getOwn(personas, personaSym.name);
            if (pMeta && pMeta.character !== charSym.name) {
              diagnostics.push({
                code: "TypeMismatchError",
                severity: "error",
                message: `Persona '${pMeta.id}' belongs to '${pMeta.character}', not '${charSym.name}'.`,
                span: stmt.persona.span,
                related: [{ message: `Persona '${pMeta.id}' is declared here.`, span: pMeta.span }],
              });
            }
          }
          break;
        }
        case "UnmaskStmt": {
          const charSym = symbols.get(stmt.character.name);
          if (!charSym) {
            diagnostics.push({
              code: "UndefinedSymbolError",
              severity: "error",
              message: `Undefined character '${stmt.character.name}'.`,
              span: stmt.character.span,
            });
          } else if (charSym.kind !== "Character") {
            diagnostics.push({
              code: "TypeMismatchError",
              severity: "error",
              message: `'unmask' expects a Character, got ${charSym.kind} '${charSym.name}'.`,
              span: stmt.character.span,
            });
          }
          break;
        }
        case "OverrideStmt": {
          if (stmt.permanent && scene.timeline !== "main") {
            diagnostics.push({
              code: "TemporalContextError",
              severity: "warning",
              message: `'override permanent' inside isolated ${scene.timeline} scene "${scene.name}" only applies to this isolated scene and will not persist on the main timeline.`,
              span: stmt.span,
              hint: "Use a single-scene `override <Law> because \"...\"` inside flashbacks/flashforwards.",
            });
          }
          if (isBuiltInLaw(stmt.law.name)) {
            // Built-in laws (PhysicalTransfer, NoTelepathicKnowledge) are valid override targets
          } else {
            const lawSym = symbols.get(stmt.law.name);
            if (!lawSym) {
              diagnostics.push({
                code: "UndefinedSymbolError",
                severity: "error",
                message: `Undefined law '${stmt.law.name}'.`,
                span: stmt.law.span,
              });
            } else if (lawSym.kind !== "Law") {
              diagnostics.push({
                code: "TypeMismatchError",
                severity: "error",
                message: `'override' expects a Law, got ${lawSym.kind} '${lawSym.name}'.`,
                span: stmt.law.span,
              });
            } else {
              const lawInfo = getOwn(lawsById, lawSym.name);
              if (lawInfo?.isAxiom) {
                diagnostics.push({
                  code: "CannotOverrideAxiomError",
                  severity: "error",
                  message: `Cannot override axiom '${lawInfo.id}': axioms are irrevocable.`,
                  span: stmt.span,
                  related: [
                    {
                      message: `Axiom '${lawInfo.id}' is defined here.`,
                      span: lawInfo.span,
                    },
                  ],
                  hint: "Fix the state transition so the axiom holds, or declare it as 'law' instead of 'axiom' if overrides should be allowed.",
                });
              }
            }
          }
          if (stmt.reason.trim().length === 0) {
            diagnostics.push({
              code: "EmptyOverrideReasonError",
              severity: "error",
              message: `'override ${stmt.law.name}' must provide a non-empty justification string.`,
              span: stmt.reasonSpan,
              hint: "Explain why this law is intentionally broken so semantic auditing can evaluate it.",
            });
          }
          break;
        }
        case "ActionStmt": {
          if (stmt.actor) {
            const actorSym = symbols.get(stmt.actor.name);
            if (!actorSym) {
              diagnostics.push({
                code: "UndefinedSymbolError",
                severity: "error",
                message: `Undefined actor or persona '${stmt.actor.name}' in 'action'.`,
                span: stmt.actor.span,
              });
            } else if (actorSym.kind !== "Character" && actorSym.kind !== "Persona") {
              diagnostics.push({
                code: "TypeMismatchError",
                severity: "error",
                message: `'action' actor must be a Character or Persona, got ${actorSym.kind} '${actorSym.name}'.`,
                span: stmt.actor.span,
              });
            }
          }
          if (stmt.text.trim().length === 0) {
            diagnostics.push({
              code: "EmptyActionError",
              severity: "error",
              message: stmt.actor
                ? `Action text for '${stmt.actor.name}' cannot be empty.`
                : "Action text cannot be empty.",
              span: stmt.textSpan,
            });
          }
          break;
        }
        case "ObserveStmt": {
          const obsSym = symbols.get(stmt.observer.name);
          if (!obsSym) {
            diagnostics.push({
              code: "UndefinedSymbolError",
              severity: "error",
              message: `Undefined observer '${stmt.observer.name}' in 'observe'.`,
              span: stmt.observer.span,
            });
          } else if (obsSym.kind !== "Character" && obsSym.kind !== "Persona") {
            diagnostics.push({
              code: "TypeMismatchError",
              severity: "error",
              message: `'observe' expects a Character or Persona, got ${obsSym.kind} '${obsSym.name}'.`,
              span: stmt.observer.span,
            });
          }
          const factSym = symbols.get(stmt.fact.name);
          if (!factSym) {
            diagnostics.push({
              code: "UndefinedSymbolError",
              severity: "error",
              message: `Undefined fact '${stmt.fact.name}' in 'observe'.`,
              span: stmt.fact.span,
            });
          } else if (factSym.kind !== "Fact") {
            diagnostics.push({
              code: "TypeMismatchError",
              severity: "error",
              message: `'observe' expects a Fact, got ${factSym.kind} '${factSym.name}'.`,
              span: stmt.fact.span,
            });
          }
          const factInfo = factSym?.kind === "Fact" ? getOwn(facts, factSym.name) : undefined;
          const epStateName = stmt.state ? stmt.state.name : "Knows";
          const epStateSpan = stmt.state ? stmt.state.span : stmt.fact.span;
          if (!isEpistemicState(epStateName)) {
            diagnostics.push({
              code: "TypeMismatchError",
              severity: "error",
              message: `Invalid epistemic state '${epStateName}' in 'observe'.`,
              span: epStateSpan,
              hint: `Valid values: ${EPISTEMIC_VALUES.join(", ")}.`,
            });
          } else if (factInfo && factInfo.staticTruth !== null) {
            checkEpistemicAgainstTruth(
              factInfo,
              epStateName,
              epStateSpan,
              `Character '${stmt.observer.name}'`,
            );
          }
          if (stmt.target) {
            const tSym = symbols.get(stmt.target.name);
            if (!tSym) {
              diagnostics.push({
                code: "UndefinedSymbolError",
                severity: "error",
                message: `Undefined target '${stmt.target.name}' in 'observe ... of'.`,
                span: stmt.target.span,
              });
            } else if (
              tSym.kind !== "Character" &&
              tSym.kind !== "Persona" &&
              tSym.kind !== "Item" &&
              tSym.kind !== "Location"
            ) {
              diagnostics.push({
                code: "TypeMismatchError",
                severity: "error",
                message: `'observe ... of' target must be a Character, Persona, Item, or Location, got ${tSym.kind} '${tSym.name}'.`,
                span: stmt.target.span,
              });
            }
          } else {
            if (factSym?.kind === "Fact" && secretFactsRequiringTarget.has(factSym.name)) {
              const ownerLabel = secretFactsRequiringTarget.get(factSym.name)!;
              diagnostics.push({
                code: "SecretObservationRequiresTargetError",
                severity: "error",
                message: `Cannot 'observe' secret fact '${factSym.name}' (bound to ${ownerLabel}) without 'of <Target>'.`,
                span: stmt.span,
                hint: `Specify 'of <Target>' so spatial line-of-sight can be verified, or use 'learn ... override because "..."'.`,
              });
            }
            if (!stmt.via) {
              diagnostics.push({
                code: "MissingObservationEvidenceError",
                severity: "error",
                message: `'observe ${stmt.observer.name} ${stmt.fact.name}' without 'of <Target>' requires 'via "<evidence>"'.`,
                span: stmt.span,
                hint: `Specify 'of <Target>' for spatial verification or 'via "<evidence>"' to document what was directly observed.`,
              });
            }
          }
          if (stmt.via && stmt.via.value.trim().length === 0) {
            diagnostics.push({
              code: "EmptyChannelError",
              severity: "error",
              message: `Observation evidence in 'observe ... via' cannot be empty.`,
              span: stmt.via.span,
              hint: 'Provide a non-empty evidence description, e.g. `via "saw broken lock"`.',
            });
          }
          break;
        }
        case "AttachStmt": {
          if (stmt.entities.length === 0) {
            diagnostics.push({
              code: "TypeMismatchError",
              severity: "error",
              message: "'attach' entity list cannot be empty.",
              span: stmt.span,
            });
          }
          const hostSym = symbols.get(stmt.host.name);
          let resolvedHostCharId: string | null = null;
          if (!hostSym) {
            diagnostics.push({
              code: "UndefinedSymbolError",
              severity: "error",
              message: `Undefined host '${stmt.host.name}' in 'attach'.`,
              span: stmt.host.span,
            });
          } else if (hostSym.kind === "Character") {
            resolvedHostCharId = hostSym.name;
          } else if (hostSym.kind === "Persona") {
            resolvedHostCharId = getOwn(personas, hostSym.name)?.character ?? null;
          } else {
            diagnostics.push({
              code: "TypeMismatchError",
              severity: "error",
              message: `'attach' host must be a Character or Persona, got ${hostSym.kind} '${hostSym.name}'.`,
              span: stmt.host.span,
            });
          }
          const seenAttach = new Map<string, Span>();
          for (const ent of stmt.entities) {
            const sym = symbols.get(ent.name);
            if (!sym) {
              diagnostics.push({
                code: "UndefinedSymbolError",
                severity: "error",
                message: `Undefined entity '${ent.name}' in 'attach'.`,
                span: ent.span,
              });
              continue;
            }
            if (sym.kind !== "Character" && sym.kind !== "Persona") {
              diagnostics.push({
                code: "TypeMismatchError",
                severity: "error",
                message: `'attach' expects a Character or Persona, got ${sym.kind} '${sym.name}'.`,
                span: ent.span,
                ...(sym.kind === "Item"
                  ? { hint: `Use \`transfer ${sym.name} to <Character>\` instead.` }
                  : {}),
              });
              continue;
            }
            const resolvedEntCharId =
              sym.kind === "Persona" ? (getOwn(personas, sym.name)?.character ?? sym.name) : sym.name;
            const prevSpan = seenAttach.get(resolvedEntCharId);
            if (prevSpan) {
              diagnostics.push({
                code: "DuplicateSymbolError",
                severity: "error",
                message: `Duplicate entity '${ent.name}' (resolves to '${resolvedEntCharId}') in 'attach'.`,
                span: ent.span,
                related: [{ message: `Previous entry for '${resolvedEntCharId}' is here.`, span: prevSpan }],
              });
              continue;
            }
            seenAttach.set(resolvedEntCharId, ent.span);
            if (resolvedHostCharId && resolvedEntCharId === resolvedHostCharId) {
              diagnostics.push({
                code: "CyclicAttachmentError",
                severity: "error",
                message: `Character '${resolvedEntCharId}' cannot be attached to themselves.`,
                span: stmt.span,
              });
            }
          }
          break;
        }
        case "DetachStmt": {
          if (stmt.entities.length === 0) {
            diagnostics.push({
              code: "TypeMismatchError",
              severity: "error",
              message: "'detach' entity list cannot be empty.",
              span: stmt.span,
            });
          }
          const seenDetach = new Map<string, Span>();
          for (const ent of stmt.entities) {
            const sym = symbols.get(ent.name);
            if (!sym) {
              diagnostics.push({
                code: "UndefinedSymbolError",
                severity: "error",
                message: `Undefined entity '${ent.name}' in 'detach'.`,
                span: ent.span,
              });
              continue;
            }
            if (sym.kind !== "Character" && sym.kind !== "Persona") {
              diagnostics.push({
                code: "TypeMismatchError",
                severity: "error",
                message: `'detach' expects a Character or Persona, got ${sym.kind} '${sym.name}'.`,
                span: ent.span,
              });
              continue;
            }
            const resolvedEntCharId =
              sym.kind === "Persona" ? (getOwn(personas, sym.name)?.character ?? sym.name) : sym.name;
            const prevSpan = seenDetach.get(resolvedEntCharId);
            if (prevSpan) {
              diagnostics.push({
                code: "DuplicateSymbolError",
                severity: "error",
                message: `Duplicate entity '${ent.name}' (resolves to '${resolvedEntCharId}') in 'detach'.`,
                span: ent.span,
                related: [{ message: `Previous entry for '${resolvedEntCharId}' is here.`, span: prevSpan }],
              });
              continue;
            }
            seenDetach.set(resolvedEntCharId, ent.span);
          }
          break;
        }
        case "DestroyStmt": {
          const itemSym = symbols.get(stmt.item.name);
          if (!itemSym) {
            diagnostics.push({
              code: "UndefinedSymbolError",
              severity: "error",
              message: `Undefined item '${stmt.item.name}' in 'destroy'.`,
              span: stmt.item.span,
            });
          } else if (itemSym.kind !== "Item") {
            diagnostics.push({
              code: "TypeMismatchError",
              severity: "error",
              message: `'destroy' expects an Item, got ${itemSym.kind} '${itemSym.name}'.`,
              span: stmt.item.span,
            });
          }
          if (stmt.actor) {
            const actorSym = symbols.get(stmt.actor.name);
            if (!actorSym) {
              diagnostics.push({
                code: "UndefinedSymbolError",
                severity: "error",
                message: `Undefined actor '${stmt.actor.name}' in 'destroy ... by'.`,
                span: stmt.actor.span,
              });
            } else if (actorSym.kind !== "Character" && actorSym.kind !== "Persona") {
              diagnostics.push({
                code: "TypeMismatchError",
                severity: "error",
                message: `'destroy ... by' actor must be a Character or Persona, got ${actorSym.kind} '${actorSym.name}'.`,
                span: stmt.actor.span,
              });
            }
          }
          break;
        }
        case "SetRelationStmt": {
          const relInfo = getOwn(relations, stmt.relation.name);
          if (!relInfo) {
            diagnostics.push({
              code: symbols.has(stmt.relation.name) ? "TypeMismatchError" : "UndefinedSymbolError",
              severity: "error",
              message: symbols.has(stmt.relation.name)
                ? `'${stmt.relation.name}' is not a relation.`
                : `Undefined relation '${stmt.relation.name}'.`,
              span: stmt.relation.span,
            });
            break;
          }
          for (const charRef of [stmt.from, stmt.to]) {
            const cSym = symbols.get(charRef.name);
            if (!cSym || cSym.kind !== "Character") {
              diagnostics.push({
                code: cSym ? "TypeMismatchError" : "UndefinedSymbolError",
                severity: "error",
                message: cSym
                  ? `Relation '${relInfo.id}' expects Character, got ${cSym.kind} '${charRef.name}'.`
                  : `Undefined character '${charRef.name}'.`,
                span: charRef.span,
              });
            }
          }
          const rhsType = inferExprType(stmt.value, "none");
          if (rhsType && !isAssignable(relInfo.valueType, rhsType)) {
            diagnostics.push({
              code: "TypeMismatchError",
              severity: "error",
              message: `Cannot assign '${typeToString(rhsType)}' to relation '${relInfo.id}' of type '${typeToString(relInfo.valueType)}'.`,
              span: stmt.value.span,
            });
          }
          if (stmt.actor) {
            const actorSym = symbols.get(stmt.actor.name);
            if (!actorSym || (actorSym.kind !== "Character" && actorSym.kind !== "Persona")) {
              diagnostics.push({
                code: actorSym ? "TypeMismatchError" : "UndefinedSymbolError",
                severity: "error",
                message: actorSym
                  ? `'set ... by' actor must be a Character or Persona, got ${actorSym.kind} '${actorSym.name}'.`
                  : `Undefined actor '${stmt.actor.name}' in 'set ... by'.`,
                span: stmt.actor.span,
              });
            }
          }
          break;
        }
        case "JoinFactionStmt":
        case "LeaveFactionStmt": {
          const cSym = symbols.get(stmt.character.name);
          if (!cSym || cSym.kind !== "Character") {
            diagnostics.push({
              code: cSym ? "TypeMismatchError" : "UndefinedSymbolError",
              severity: "error",
              message: cSym
                ? `'${stmt.kind === "JoinFactionStmt" ? "join" : "leave"}' expects a Character, got ${cSym.kind} '${stmt.character.name}'.`
                : `Undefined character '${stmt.character.name}'.`,
              span: stmt.character.span,
            });
          }
          if (!hasOwn(factions, stmt.faction.name)) {
            const fSym = symbols.get(stmt.faction.name);
            diagnostics.push({
              code: fSym ? "TypeMismatchError" : "UndefinedSymbolError",
              severity: "error",
              message: fSym
                ? `'${stmt.kind === "JoinFactionStmt" ? "join" : "leave"}' expects a Faction, got ${fSym.kind} '${stmt.faction.name}'.`
                : `Undefined faction '${stmt.faction.name}'.`,
              span: stmt.faction.span,
            });
          }
          break;
        }
        case "TransferResourceStmt": {
          const resInfo = getOwn(resources, stmt.resource.name);
          if (!resInfo) {
            diagnostics.push({
              code: symbols.has(stmt.resource.name) ? "TypeMismatchError" : "UndefinedSymbolError",
              severity: "error",
              message: symbols.has(stmt.resource.name)
                ? `'${stmt.resource.name}' is not a resource.`
                : `Undefined resource '${stmt.resource.name}'.`,
              span: stmt.resource.span,
            });
          }
          const amtType = inferExprType(stmt.amount, "none");
          if (amtType && !isAssignable(TYPE_INT, amtType)) {
            diagnostics.push({
              code: "TypeMismatchError",
              severity: "error",
              message: `Resource transfer amount must be 'Int', got '${typeToString(amtType)}'.`,
              span: stmt.amount.span,
            });
          }
          for (const charRef of [stmt.from, stmt.to]) {
            const cSym = symbols.get(charRef.name);
            if (!cSym || cSym.kind !== "Character") {
              diagnostics.push({
                code: cSym ? "TypeMismatchError" : "UndefinedSymbolError",
                severity: "error",
                message: cSym
                  ? `Resource transfer expects Character, got ${cSym.kind} '${charRef.name}'.`
                  : `Undefined character '${charRef.name}'.`,
                span: charRef.span,
              });
            }
          }
          if (stmt.inlineOverride && stmt.inlineOverride.reason.trim().length === 0) {
            diagnostics.push({
              code: "EmptyOverrideReasonError",
              severity: "error",
              message: "Inline override reason cannot be empty.",
              span: stmt.inlineOverride.reasonSpan,
            });
          }
          break;
        }
        case "ConsumeResourceStmt":
        case "GrantResourceStmt": {
          const resInfo = getOwn(resources, stmt.resource.name);
          if (!resInfo) {
            diagnostics.push({
              code: symbols.has(stmt.resource.name) ? "TypeMismatchError" : "UndefinedSymbolError",
              severity: "error",
              message: symbols.has(stmt.resource.name)
                ? `'${stmt.resource.name}' is not a resource.`
                : `Undefined resource '${stmt.resource.name}'.`,
              span: stmt.resource.span,
            });
          }
          const amtType = inferExprType(stmt.amount, "none");
          if (amtType && !isAssignable(TYPE_INT, amtType)) {
            diagnostics.push({
              code: "TypeMismatchError",
              severity: "error",
              message: `Resource amount must be 'Int', got '${typeToString(amtType)}'.`,
              span: stmt.amount.span,
            });
          }
          const cSym = symbols.get(stmt.owner.name);
          if (!cSym || cSym.kind !== "Character") {
            diagnostics.push({
              code: cSym ? "TypeMismatchError" : "UndefinedSymbolError",
              severity: "error",
              message: cSym
                ? `Resource statement expects Character, got ${cSym.kind} '${stmt.owner.name}'.`
                : `Undefined character '${stmt.owner.name}'.`,
              span: stmt.owner.span,
            });
          }
          break;
        }
        case "InferStmt": {
          const obsSym = symbols.get(stmt.observer.name);
          let obsCharId: string | null = null;
          if (!obsSym) {
            diagnostics.push({
              code: "UndefinedSymbolError",
              severity: "error",
              message: `Undefined observer '${stmt.observer.name}' in 'infer'.`,
              span: stmt.observer.span,
            });
          } else if (obsSym.kind === "Character") {
            obsCharId = obsSym.name;
          } else if (obsSym.kind === "Persona") {
            obsCharId = getOwn(personas, obsSym.name)?.character ?? null;
          } else {
            diagnostics.push({
              code: "TypeMismatchError",
              severity: "error",
              message: `'infer' observer must be a Character or Persona, got ${obsSym.kind} '${obsSym.name}'.`,
              span: stmt.observer.span,
            });
          }
          const tgtSym = symbols.get(stmt.target.name);
          if (!tgtSym || tgtSym.kind !== "Character") {
            diagnostics.push({
              code: tgtSym ? "TypeMismatchError" : "UndefinedSymbolError",
              severity: "error",
              message: tgtSym
                ? `'infer' target must be a Character, got ${tgtSym.kind} '${stmt.target.name}'.`
                : `Undefined target character '${stmt.target.name}' in 'infer'.`,
              span: stmt.target.span,
            });
          } else if (obsCharId !== null && obsCharId === tgtSym.name) {
            diagnostics.push({
              code: "SelfSourceLearnError",
              severity: "error",
              message: `Character '${obsCharId}' cannot infer their own knowledge in 'infer'.`,
              span: stmt.target.span,
            });
          }
          const fSym = symbols.get(stmt.fact.name);
          if (!fSym || fSym.kind !== "Fact") {
            diagnostics.push({
              code: fSym ? "TypeMismatchError" : "UndefinedSymbolError",
              severity: "error",
              message: fSym
                ? `'infer' fact must be a Fact, got ${fSym.kind} '${stmt.fact.name}'.`
                : `Undefined fact '${stmt.fact.name}' in 'infer'.`,
              span: stmt.fact.span,
            });
          }
          if (!isEpistemicState(stmt.state.name)) {
            diagnostics.push({
              code: "TypeMismatchError",
              severity: "error",
              message: `Invalid epistemic state '${stmt.state.name}' in 'infer'.`,
              span: stmt.state.span,
              hint: `Valid values: ${EPISTEMIC_VALUES.join(", ")}.`,
            });
          }
          if (stmt.via && stmt.via.value.trim().length === 0) {
            diagnostics.push({
              code: "EmptyChannelError",
              severity: "error",
              message: "Evidence string after 'via' in 'infer' cannot be empty.",
              span: stmt.via.span,
            });
          }
          break;
        }
        case "DeceiveStmt": {
          const decSym = symbols.get(stmt.deceiver.name);
          let decCharId: string | null = null;
          if (!decSym) {
            diagnostics.push({
              code: "UndefinedSymbolError",
              severity: "error",
              message: `Undefined deceiver '${stmt.deceiver.name}' in 'deceive'.`,
              span: stmt.deceiver.span,
            });
          } else if (decSym.kind === "Character") {
            decCharId = decSym.name;
          } else if (decSym.kind === "Persona") {
            decCharId = getOwn(personas, decSym.name)?.character ?? null;
          } else {
            diagnostics.push({
              code: "TypeMismatchError",
              severity: "error",
              message: `'deceive' deceiver must be a Character or Persona, got ${decSym.kind} '${decSym.name}'.`,
              span: stmt.deceiver.span,
            });
          }
          const tgtSym = symbols.get(stmt.target.name);
          if (!tgtSym || tgtSym.kind !== "Character") {
            diagnostics.push({
              code: tgtSym ? "TypeMismatchError" : "UndefinedSymbolError",
              severity: "error",
              message: tgtSym
                ? `'deceive' target must be a Character, got ${tgtSym.kind} '${stmt.target.name}'.`
                : `Undefined target character '${stmt.target.name}' in 'deceive'.`,
              span: stmt.target.span,
            });
          } else if (decCharId !== null && decCharId === tgtSym.name) {
            diagnostics.push({
              code: "SelfSourceLearnError",
              severity: "error",
              message: `Character '${decCharId}' cannot deceive themselves.`,
              span: stmt.target.span,
            });
          }
          const fSym = symbols.get(stmt.fact.name);
          if (!fSym || fSym.kind !== "Fact") {
            diagnostics.push({
              code: fSym ? "TypeMismatchError" : "UndefinedSymbolError",
              severity: "error",
              message: fSym
                ? `'deceive' fact must be a Fact, got ${fSym.kind} '${stmt.fact.name}'.`
                : `Undefined fact '${stmt.fact.name}' in 'deceive'.`,
              span: stmt.fact.span,
            });
          }
          if (!isEpistemicState(stmt.state.name)) {
            diagnostics.push({
              code: "TypeMismatchError",
              severity: "error",
              message: `Invalid epistemic state '${stmt.state.name}' in 'deceive'.`,
              span: stmt.state.span,
              hint: `Valid values: ${EPISTEMIC_VALUES.join(", ")}.`,
            });
          } else if (fSym && fSym.kind === "Fact") {
            const factInfo = getOwn(facts, fSym.name);
            if (factInfo && factInfo.staticTruth !== null) {
              checkEpistemicAgainstTruth(
                factInfo,
                stmt.state.name,
                stmt.state.span,
                `Target '${stmt.target.name}' of 'deceive'`,
              );
            }
          }
          if (stmt.via && stmt.via.value.trim().length === 0) {
            diagnostics.push({
              code: "EmptyChannelError",
              severity: "error",
              message: "Channel string after 'via' in 'deceive' cannot be empty.",
              span: stmt.via.span,
            });
          }
          if (stmt.inlineOverride && stmt.inlineOverride.reason.trim().length === 0) {
            diagnostics.push({
              code: "EmptyOverrideReasonError",
              severity: "error",
              message: "Inline override reason cannot be empty.",
              span: stmt.inlineOverride.reasonSpan,
            });
          }
          break;
        }
        case "SetupStmt": {
          if (stmt.description.value.trim().length === 0) {
            diagnostics.push({
              code: "MissingRequiredFieldError",
              severity: "error",
              message: `Setup '${stmt.id.name}' description cannot be empty.`,
              span: stmt.description.span,
            });
          }
          if (stmt.involving) {
            for (const ent of stmt.involving) {
              if (!symbols.has(ent.name)) {
                const hint = suggestClosest(ent.name, [...symbols.keys()]);
                diagnostics.push({
                  code: "UndefinedSymbolError",
                  severity: "error",
                  message: `Undefined entity '${ent.name}' in 'setup ${stmt.id.name} ... involving [...]'.`,
                  span: ent.span,
                  ...(hint ? { hint } : {}),
                });
              }
            }
          }
          break;
        }
        case "PayoffStmt": {
          // Resolved dynamically at execution time so cross-episode/checkpoint setups work.
          break;
        }
        case "DialogueStmt": {
          const charSym = symbols.get(stmt.character.name);
          let resolvedSpeakerCharId: string | null = null;
          if (!charSym) {
            diagnostics.push({
              code: "UndefinedSymbolError",
              severity: "error",
              message: `Undefined character or persona '${stmt.character.name}'.`,
              span: stmt.character.span,
            });
          } else if (charSym.kind === "Character") {
            resolvedSpeakerCharId = charSym.name;
          } else if (charSym.kind === "Persona") {
            resolvedSpeakerCharId = getOwn(personas, charSym.name)?.character ?? null;
          } else {
            diagnostics.push({
              code: "TypeMismatchError",
              severity: "error",
              message: `'dialogue' speaker must be a Character or Persona, got ${charSym.kind} '${charSym.name}'.`,
              span: stmt.character.span,
            });
          }
          if (stmt.through) {
            if (stmt.through.kind === "channel") {
              if (stmt.through.value.trim().length === 0) {
                diagnostics.push({
                  code: "EmptyChannelError",
                  severity: "error",
                  message: `Dialogue medium in 'dialogue ... through' cannot be empty.`,
                  span: stmt.through.span,
                  hint: 'Provide a non-empty channel description, e.g. `through "speakerphone"`.',
                });
              }
            } else {
              const vesselSym = symbols.get(stmt.through.target.name);
              if (!vesselSym) {
                diagnostics.push({
                  code: "UndefinedSymbolError",
                  severity: "error",
                  message: `Undefined vessel or medium '${stmt.through.target.name}' in 'dialogue ... through'.`,
                  span: stmt.through.span,
                });
              } else if (
                vesselSym.kind !== "Character" &&
                vesselSym.kind !== "Persona" &&
                vesselSym.kind !== "Item"
              ) {
                diagnostics.push({
                  code: "TypeMismatchError",
                  severity: "error",
                  message: `'dialogue ... through' target must be a Character, Persona, Item, or String, got ${vesselSym.kind} '${vesselSym.name}'.`,
                  span: stmt.through.span,
                });
              } else if (resolvedSpeakerCharId !== null) {
                const resolvedVesselCharId =
                  vesselSym.kind === "Character"
                    ? vesselSym.name
                    : vesselSym.kind === "Persona"
                      ? (getOwn(personas, vesselSym.name)?.character ?? null)
                      : null;
                if (resolvedVesselCharId === resolvedSpeakerCharId) {
                  diagnostics.push({
                    code: "SelfMediatedDialogueError",
                    severity: "error",
                    message: `Speaker '${stmt.character.name}' cannot speak through themselves ('${stmt.through.target.name}').`,
                    span: stmt.through.span,
                  });
                }
              }
            }
          }
          if (stmt.text.trim().length === 0) {
            diagnostics.push({
              code: "EmptyDialogueError",
              severity: "error",
              message: `Dialogue text for '${stmt.character.name}' cannot be empty.`,
              span: stmt.textSpan,
            });
          }
          break;
        }
      }
    }
  }
}
