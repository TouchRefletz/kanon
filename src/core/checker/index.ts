import type { Program } from "../ast.js";
import {
  collectSymbols,
  createCheckerContext,
  validateDeclarations,
  validatePredicatesFactsAndLaws,
} from "./decls.js";
import { createExprChecker } from "./exprs.js";
import { validateScenes } from "./stmts.js";
import type { CheckOptions, CheckResult, Snapshot } from "./types.js";

export * from "./types.js";

export function check(program: Program, options?: CheckOptions): CheckResult {
  const ctx = createCheckerContext(program);
  collectSymbols(ctx);
  validateDeclarations(ctx);
  const exprChecker = createExprChecker(ctx);
  validatePredicatesFactsAndLaws(ctx, exprChecker);
  validateScenes(ctx, exprChecker);

  if (options?.explicit) {
    const code = options.strict ? "ImplicitClauseError" : "ImplicitClauseWarning";
    const severity = options.strict ? "error" : "warning";
    for (const decl of program.declarations) {
      if (decl.kind === "LawDecl" && !decl.explicitScope) {
        ctx.diagnostics.push({
          code,
          severity,
          message: `${decl.isAxiom ? "Axiom" : "Law"} '${decl.id.name}' omits an explicit scope ('on step | scene | series').`,
          span: decl.span,
          hint: `Add 'on scene' (or 'on step' / 'on series') to '${decl.id.name}'.`,
        });
      } else if (decl.kind === "SceneDecl") {
        for (const stmt of decl.statements) {
          if (stmt.kind === "ObserveStmt") {
            if (!stmt.explicitState) {
              ctx.diagnostics.push({
                code,
                severity,
                message: `'observe' statement omits explicit epistemic state ('as <State>').`,
                span: stmt.span,
                hint: `Write 'observe ${stmt.observer.name} ${stmt.fact.name} as Knows ...' explicitly.`,
              });
            }
            if (!stmt.via) {
              ctx.diagnostics.push({
                code,
                severity,
                message: `'observe' statement omits explicit evidence ('via "..."').`,
                span: stmt.span,
                hint: `Add 'via "<evidence>"' to clarify how '${stmt.observer.name}' observed '${stmt.fact.name}'.`,
              });
            }
          } else if (stmt.kind === "ActionStmt" && stmt.actor === null) {
            ctx.diagnostics.push({
              code,
              severity,
              message: `'action' statement omits an explicit actor.`,
              span: stmt.span,
              hint: `Write 'action <Actor>: "..."' explicitly.`,
            });
          } else if (
            stmt.kind === "SetStmt" &&
            stmt.target.object.name === "world" &&
            !stmt.actor
          ) {
            ctx.diagnostics.push({
              code,
              severity,
              message: `'set world.${stmt.target.field.name}' omits an explicit actor ('by <Actor>').`,
              span: stmt.span,
              hint: `Add 'by <Actor>' to document who caused this world state change.`,
            });
          }
        }
      }
    }
  }

  const initialSnapshot: Snapshot = {
    sceneName: "<initial>",
    world: ctx.initialWorld,
    characters: ctx.initialCharacters,
    items: ctx.initialItems,
    factTruths: ctx.initialFactTruths,
    publicFacts: ctx.initialPublicFacts,
    ...(Object.keys(ctx.relations).length > 0 ? { relations: ctx.initialRelations } : {}),
    ...(Object.keys(ctx.factions).length > 0 ? { factions: ctx.initialFactions } : {}),
    ...(Object.keys(ctx.resources).length > 0 ? { resources: ctx.initialResources } : {}),
  };

  return {
    checked: {
      file: program.file,
      symbols: ctx.symbols,
      locations: ctx.locations,
      ephemeralLocations: ctx.ephemeralLocations,
      locationAdjacency: ctx.locationAdjacency,
      locationMonitors: ctx.locationMonitors,
      locationTravel: ctx.locationTravel,
      relations: ctx.relations,
      factions: ctx.factions,
      resources: ctx.resources,
      facts: ctx.facts,
      derivedFactOrder: ctx.derivedFactOrder,
      personas: ctx.personas,
      initialKnowledgeSpans: ctx.initialKnowledgeSpans,
      traits: ctx.traits,
      traitMembers: ctx.traitMembers,
      predicates: ctx.predicates,
      laws: ctx.laws,
      lawsById: ctx.lawsById,
      characterMeta: ctx.characterMeta,
      characterSchemas: ctx.characterSchemas,
      itemMeta: ctx.itemMeta,
      itemSchemas: ctx.itemSchemas,
      worldSchema: ctx.worldSchema,
      scenes: ctx.sceneDecls,
      initialSnapshot,
      exprTypes: ctx.exprTypes,
    },
    diagnostics: ctx.diagnostics,
  };
}
