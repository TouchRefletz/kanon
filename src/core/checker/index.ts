import type { Program } from "../ast.js";
import {
  collectSymbols,
  createCheckerContext,
  validateDeclarations,
  validatePredicatesFactsAndLaws,
} from "./decls.js";
import { createExprChecker } from "./exprs.js";
import { validateScenes } from "./stmts.js";
import type { CheckResult, Snapshot } from "./types.js";

export * from "./types.js";

export function check(program: Program): CheckResult {
  const ctx = createCheckerContext(program);
  collectSymbols(ctx);
  validateDeclarations(ctx);
  const exprChecker = createExprChecker(ctx);
  validatePredicatesFactsAndLaws(ctx, exprChecker);
  validateScenes(ctx, exprChecker);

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
