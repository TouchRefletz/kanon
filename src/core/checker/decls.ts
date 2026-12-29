import {
  type CharacterDecl,
  type Expr,
  type FactDecl,
  type FactionDecl,
  type FieldDeclNode,
  type ItemDecl,
  type LawDecl,
  type LocationDecl,
  type PersonaDecl,
  type PredDecl,
  type Program,
  type RelationDecl,
  type ResourceDecl,
  type SceneDecl,
  type TraitDecl,
  type TypeAnnotationNode,
  type WorldDecl,
} from "../ast.js";
import type { Diagnostic } from "../diagnostics.js";
import { getOwn, hasOwn, setOwn } from "../safeRecord.js";
import type { Span } from "../span.js";
import {
  EPISTEMIC_VALUES,
  type EpistemicState,
  isAssignable,
  isEpistemicState,
  type KanonType,
  optionalType,
  resolveNamedType,
  type RuntimeValue,
  type TraitTarget,
  traitType,
  TYPE_BOOL,
  TYPE_CHARACTER,
  TYPE_EPISTEMIC,
  TYPE_FACT,
  TYPE_FLOAT,
  TYPE_INT,
  TYPE_ITEM,
  TYPE_LOCATION,
  TYPE_STRING,
  typeToString,
} from "../types.js";
import type { ExprChecker } from "./exprs.js";
import {
  type CharacterMeta,
  type CharacterSchema,
  type CharacterSnapshot,
  type CheckerContext,
  evaluateStaticLiteral,
  type FactInfo,
  type FactionInfo,
  isBuiltInLaw,
  type ItemMeta,
  type ItemSchema,
  type ItemSnapshot,
  type LawInfo,
  type PersonaMeta,
  type PredInfo,
  type RelationInfo,
  type ResourceInfo,
  type ScopeEntry,
  suggestClosest,
  type SymbolEntry,
  type SymbolKind,
  type TraitInfo,
} from "./types.js";

export function createCheckerContext(program: Program): CheckerContext {
  const diagnostics: Diagnostic[] = [];
  const symbols = new Map<string, SymbolEntry>();

  const registerSymbol = (kind: SymbolKind, name: string, span: Span): boolean => {
    if (isBuiltInLaw(name)) {
      diagnostics.push({
        code: "ReservedSymbolError",
        severity: "error",
        message: `Cannot declare ${kind} '${name}': '${name}' is a reserved built-in law.`,
        span,
        hint: "Choose a different name; built-in laws are PhysicalTransfer and NoTelepathicKnowledge.",
      });
      return false;
    }
    if (isEpistemicState(name)) {
      diagnostics.push({
        code: "ReservedSymbolError",
        severity: "error",
        message: `Cannot declare ${kind} '${name}': '${name}' is a reserved epistemic state.`,
        span,
        hint: `Choose a different name; epistemic states (${EPISTEMIC_VALUES.join(", ")}) are reserved.`,
      });
      return false;
    }
    if (resolveNamedType(name) !== null) {
      diagnostics.push({
        code: "ReservedSymbolError",
        severity: "error",
        message: `Cannot declare ${kind} '${name}': '${name}' is a reserved built-in type/domain name.`,
        span,
        hint: "Choose a different name that does not collide with built-in types (Bool, Int, Float, String, Location, Character, Item, Fact, Persona, Epistemic).",
      });
      return false;
    }
    if (kind === "Pred" && name === "adjacent") {
      diagnostics.push({
        code: "ReservedSymbolError",
        severity: "error",
        message: `Cannot declare predicate 'adjacent': 'adjacent' is a reserved built-in predicate.`,
        span,
        hint: "Use adjacent(locA, locB) directly to check symmetric location adjacency.",
      });
      return false;
    }
    if (kind === "Pred" && name === "in_faction") {
      diagnostics.push({
        code: "ReservedSymbolError",
        severity: "error",
        message: `Cannot declare predicate 'in_faction': 'in_faction' is a reserved built-in predicate.`,
        span,
        hint: "Use in_faction(character, Faction) directly to check faction membership.",
      });
      return false;
    }
    const existing = symbols.get(name);
    if (existing) {
      diagnostics.push({
        code: "DuplicateSymbolError",
        severity: "error",
        message: `Duplicate symbol '${name}' (already declared as ${existing.kind}).`,
        span,
        related: [
          {
            message: `Previous declaration of '${name}' is here.`,
            span: existing.span,
          },
        ],
      });
      return false;
    }
    symbols.set(name, { kind, name, span });
    return true;
  };

  const locationDecls: LocationDecl[] = [];
  const relationDecls: RelationDecl[] = [];
  const factionDecls: FactionDecl[] = [];
  const resourceDecls: ResourceDecl[] = [];
  const factDecls: FactDecl[] = [];
  const personaDecls: PersonaDecl[] = [];
  const traitDecls: TraitDecl[] = [];
  const predDecls: PredDecl[] = [];
  const characterDecls: CharacterDecl[] = [];
  const itemDecls: ItemDecl[] = [];
  const worldDecls: WorldDecl[] = [];
  const lawDecls: LawDecl[] = [];
  const sceneDecls: SceneDecl[] = [];
  const seenScenes = new Map<string, Span>();

  const locations: string[] = [];
  const ephemeralLocations = new Set<string>();
  const locationAdjacency: Record<string, string[]> = {};
  const locationMonitors: Record<string, string[]> = {};
  const locationTravel: Record<string, Record<string, number>> = {};
  const relations: Record<string, RelationInfo> = {};
  const factions: Record<string, FactionInfo> = {};
  const resources: Record<string, ResourceInfo> = {};

  const facts: Record<string, FactInfo> = {};
  const personas: Record<string, PersonaMeta> = {};
  const initialKnowledgeSpans: Record<string, Record<string, Span>> = {};
  const initialFactTruths: Record<string, boolean> = {};
  const initialPublicFacts: Record<string, boolean> = {};
  const derivedFactOrder: string[] = [];
  const traits: Record<string, TraitInfo> = {};
  const traitMembers: Record<string, string[]> = {};
  const predicates: Record<string, PredInfo> = {};
  const characterMeta: Record<string, CharacterMeta> = {};
  const characterSchemas: Record<string, CharacterSchema> = {};
  const itemMeta: Record<string, ItemMeta> = {};
  const itemSchemas: Record<string, ItemSchema> = {};
  const worldSchema: Record<string, KanonType> = {};
  const worldVarSpans: Record<string, Span> = {};
  const laws: LawInfo[] = [];
  const lawsById: Record<string, LawInfo> = {};

  const initialWorld: Record<string, RuntimeValue> = {};
  const initialCharacters: Record<string, CharacterSnapshot> = {};
  const initialItems: Record<string, ItemSnapshot> = {};
  const initialRelations: Record<string, Record<string, RuntimeValue>> = {};
  const initialFactions: Record<string, string[]> = {};
  const initialResources: Record<string, Record<string, number>> = {};

  const traitTargetByName = new Map<string, TraitTarget>();
  const declaredEntityTraits = new Map<string, Set<string>>();
  const emptyScope = new Map<string, ScopeEntry>();
  const emptyNonNull = new Set<string>();
  const exprTypes = new Map<Expr, KanonType>();

  const isExprAssignable = (
    expected: KanonType,
    actualType: KanonType,
    expr: Expr,
    scope: ReadonlyMap<string, ScopeEntry>,
  ): boolean => {
    if (isAssignable(expected, actualType)) return true;
    const innerExpected = expected.kind === "Optional" ? expected.inner : expected;
    if (
      innerExpected.kind === "Trait" &&
      expr.kind === "IdentExpr" &&
      !scope.has(expr.name)
    ) {
      return declaredEntityTraits.get(expr.name)?.has(innerExpected.name) ?? false;
    }
    return false;
  };

  const resolveTypeAnnotation = (ann: TypeAnnotationNode): KanonType | null => {
    const base = resolveNamedType(ann.baseName);
    if (base) {
      return ann.optional ? optionalType(base) : base;
    }
    const traitTarget = traitTargetByName.get(ann.baseName);
    if (traitTarget !== undefined) {
      const tt = traitType(ann.baseName, traitTarget);
      return ann.optional ? optionalType(tt) : tt;
    }
    diagnostics.push({
      code: "UndefinedSymbolError",
      severity: "error",
      message: `Unknown type '${ann.baseName}'.`,
      span: ann.span,
      hint: "Valid types: Bool, Int, Float, String, Location, Character, Item, Fact, Persona, Epistemic, or a declared trait (with optional '?').",
    });
    return null;
  };

  const checkEpistemicAgainstTruth = (
    factInfo: FactInfo,
    epistemic: EpistemicState,
    span: Span,
    contextLabel: string,
  ): void => {
    if (epistemic === "Knows" && factInfo.staticTruth === false) {
      diagnostics.push({
        code: "EpistemicError",
        severity: "error",
        message: `${contextLabel} cannot have 'Knows' on false fact '${factInfo.id}'.`,
        span,
        hint: "Nobody can 'Know' a falsehood. Use 'Believes' or 'Suspects' (or 'KnowsFalse' if they know it is false).",
        related: [
          {
            message: `Fact '${factInfo.id}' is declared with truth = false here.`,
            span: factInfo.span,
          },
        ],
      });
    } else if (epistemic === "KnowsFalse" && factInfo.staticTruth === true) {
      diagnostics.push({
        code: "EpistemicError",
        severity: "error",
        message: `${contextLabel} cannot have 'KnowsFalse' on true fact '${factInfo.id}'.`,
        span,
        hint: "Nobody can 'KnowFalse' a true fact. Use 'Disbelieves' (or 'Knows' if they know it is true).",
        related: [
          {
            message: `Fact '${factInfo.id}' is declared with truth = true here.`,
            span: factInfo.span,
          },
        ],
      });
    }
  };

  const checkFieldDecl = (
    field: FieldDeclNode,
    existing: Record<string, KanonType>,
    ownerLabel: string,
  ): { type: KanonType; value: RuntimeValue } | null => {
    if (hasOwn(existing, field.name.name)) {
      diagnostics.push({
        code: "DuplicateSymbolError",
        severity: "error",
        message: `Duplicate field '${field.name.name}' on ${ownerLabel}.`,
        span: field.name.span,
      });
      return null;
    }
    const type = resolveTypeAnnotation(field.typeAnnotation);
    if (!type) return null;

    const evaluated = evaluateStaticLiteral(field.initialValue, symbols);
    if (!evaluated) {
      if (
        field.initialValue.kind === "IdentExpr" &&
        !isEpistemicState(field.initialValue.name) &&
        !symbols.has(field.initialValue.name)
      ) {
        diagnostics.push({
          code: "UndefinedSymbolError",
          severity: "error",
          message: `Undefined symbol '${field.initialValue.name}'.`,
          span: field.initialValue.span,
        });
      } else {
        diagnostics.push({
          code: "TypeMismatchError",
          severity: "error",
          message: `Initial value for '${field.name.name}' on ${ownerLabel} must be a literal or valid entity reference.`,
          span: field.initialValue.span,
        });
      }
      return null;
    }
    if (!isExprAssignable(type, evaluated.type, field.initialValue, emptyScope)) {
      diagnostics.push({
        code: "TypeMismatchError",
        severity: "error",
        message: `Cannot assign value of type '${typeToString(evaluated.type)}' to '${field.name.name}' of type '${typeToString(type)}'.`,
        span: field.initialValue.span,
      });
      return null;
    }
    return { type, value: evaluated.value };
  };

  // Traits (must run before Characters and Items)

  return {
    program,
    diagnostics,
    symbols,
    locationDecls,
    relationDecls,
    factionDecls,
    resourceDecls,
    factDecls,
    personaDecls,
    traitDecls,
    predDecls,
    characterDecls,
    itemDecls,
    worldDecls,
    lawDecls,
    sceneDecls,
    seenScenes,
    locations,
    ephemeralLocations,
    locationAdjacency,
    locationMonitors,
    locationTravel,
    relations,
    factions,
    resources,
    facts,
    personas,
    initialKnowledgeSpans,
    initialFactTruths,
    initialPublicFacts,
    derivedFactOrder,
    traits,
    traitMembers,
    predicates,
    characterMeta,
    characterSchemas,
    itemMeta,
    itemSchemas,
    worldSchema,
    worldVarSpans,
    laws,
    lawsById,
    initialWorld,
    initialCharacters,
    initialItems,
    initialRelations,
    initialFactions,
    initialResources,
    traitTargetByName,
    declaredEntityTraits,
    emptyScope,
    emptyNonNull,
    exprTypes,
    registerSymbol,
    isExprAssignable,
    resolveTypeAnnotation,
    checkEpistemicAgainstTruth,
    checkFieldDecl,
  };
}

export function collectSymbols(ctx: CheckerContext): void {
  const {
    program,
    diagnostics,
    locationDecls,
    relationDecls,
    factionDecls,
    resourceDecls,
    factDecls,
    personaDecls,
    traitDecls,
    predDecls,
    characterDecls,
    itemDecls,
    worldDecls,
    lawDecls,
    sceneDecls,
    seenScenes,
    registerSymbol,
  } = ctx;

  // Pre-pass: resolve `declare` forward stubs (.knh headers) and merge `extend` partial blocks
  // without mutating original cached AST nodes.
  const fullByNameKind = new Map<string, Set<string>>();
  for (const decl of program.declarations) {
    if (
      (decl.kind === "LocationDecl" ||
        decl.kind === "FactDecl" ||
        decl.kind === "CharacterDecl" ||
        decl.kind === "ItemDecl") &&
      !decl.isDeclare &&
      !decl.isExtension
    ) {
      let set = fullByNameKind.get(decl.id.name);
      if (!set) {
        set = new Set();
        fullByNameKind.set(decl.id.name, set);
      }
      set.add(decl.kind);
    }
  }

  const seenDeclareKeys = new Set<string>();
  const baseDeclsByName = new Map<string, { kind: string; index: number }>();
  const normalizedDecls: Program["declarations"] = [];
  const pendingExtensions: (LocationDecl | FactDecl | CharacterDecl | ItemDecl)[] = [];

  const dedupIdents = (a: { name: string; span: Span }[], b: { name: string; span: Span }[]) => {
    const seen = new Set(a.map((x) => x.name));
    const out = [...a];
    for (const item of b) {
      if (!seen.has(item.name)) {
        seen.add(item.name);
        out.push(item);
      }
    }
    return out;
  };

  for (const decl of program.declarations) {
    if (
      decl.kind === "LocationDecl" ||
      decl.kind === "FactDecl" ||
      decl.kind === "CharacterDecl" ||
      decl.kind === "ItemDecl"
    ) {
      if (decl.isExtension) {
        pendingExtensions.push(decl);
        continue;
      }
      if (decl.isDeclare) {
        const sameKindFull = fullByNameKind.get(decl.id.name)?.has(decl.kind) ?? false;
        if (sameKindFull) {
          // Superseded by full definition in the same compilation unit
          continue;
        }
        const declKey = `${decl.kind}\0${decl.id.name}`;
        if (seenDeclareKeys.has(declKey)) {
          // Repeated header include deduplication
          continue;
        }
        seenDeclareKeys.add(declKey);
        const cloned = { ...decl };
        if (!baseDeclsByName.has(decl.id.name)) {
          baseDeclsByName.set(decl.id.name, { kind: decl.kind, index: normalizedDecls.length });
        }
        normalizedDecls.push(cloned);
        continue;
      }
      const cloned = { ...decl };
      if (!baseDeclsByName.has(decl.id.name)) {
        baseDeclsByName.set(decl.id.name, { kind: decl.kind, index: normalizedDecls.length });
      }
      normalizedDecls.push(cloned);
      continue;
    }
    normalizedDecls.push(decl);
  }

  for (const ext of pendingExtensions) {
    const baseRef = baseDeclsByName.get(ext.id.name);
    if (!baseRef || baseRef.kind !== ext.kind) {
      const kindLabel =
        ext.kind === "LocationDecl"
          ? "location"
          : ext.kind === "FactDecl"
            ? "fact"
            : ext.kind === "CharacterDecl"
              ? "character"
              : "item";
      diagnostics.push({
        code: "UndefinedSymbolError",
        severity: "error",
        message: `Cannot extend unknown ${kindLabel} '${ext.id.name}'.`,
        span: ext.id.span,
        hint: `Declare '${kindLabel} ${ext.id.name}' before extending it (or import the file containing its base declaration).`,
      });
      continue;
    }
    const base = normalizedDecls[baseRef.index]!;
    if (ext.kind === "LocationDecl" && base.kind === "LocationDecl") {
      const mergedTravel = [...(base.travel ?? [])];
      for (const edge of ext.travel ?? []) {
        const idx = mergedTravel.findIndex((e) => e.target.name === edge.target.name);
        if (idx >= 0) mergedTravel[idx] = edge;
        else mergedTravel.push(edge);
      }
      normalizedDecls[baseRef.index] = {
        ...base,
        adjacent: dedupIdents(base.adjacent, ext.adjacent),
        adjacentSpan: base.adjacentSpan ?? ext.adjacentSpan,
        monitors: dedupIdents(base.monitors, ext.monitors),
        monitorsSpan: base.monitorsSpan ?? ext.monitorsSpan,
        ...(mergedTravel.length > 0 ? { travel: mergedTravel, travelSpan: base.travelSpan ?? ext.travelSpan } : {}),
      };
    } else if (ext.kind === "FactDecl" && base.kind === "FactDecl") {
      const mergedKnown =
        base.knownBy || ext.knownBy
          ? {
              targets: dedupIdents(base.knownBy?.targets ?? [], ext.knownBy?.targets ?? []),
              span: base.knownBy?.span ?? ext.knownBy!.span,
            }
          : null;
      const mergedKeywords =
        base.keywords || ext.keywords
          ? {
              values: [...new Set([...(base.keywords?.values ?? []), ...(ext.keywords?.values ?? [])])],
              span: base.keywords?.span ?? ext.keywords!.span,
            }
          : null;
      normalizedDecls[baseRef.index] = {
        ...base,
        truth: base.truth ?? ext.truth,
        truthSource: base.truthSource || ext.truthSource,
        description: base.description ?? ext.description,
        isPublic: base.isPublic ?? ext.isPublic,
        isCommon: base.isCommon ?? ext.isCommon ?? null,
        knownBy: mergedKnown,
        keywords: mergedKeywords,
      };
    } else if (ext.kind === "CharacterDecl" && base.kind === "CharacterDecl") {
      let mergedState = base.state;
      if (ext.state) {
        if (!mergedState) {
          mergedState = {
            builtIns: [...ext.state.builtIns],
            knowledge: ext.state.knowledge ? [...ext.state.knowledge] : null,
            knowledgeSpan: ext.state.knowledgeSpan,
            beliefs: ext.state.beliefs ? [...ext.state.beliefs] : null,
            beliefsSpan: ext.state.beliefsSpan ?? null,
            customVars: [...ext.state.customVars],
            span: ext.state.span,
          };
        } else {
          mergedState = {
            builtIns: [...mergedState.builtIns, ...ext.state.builtIns],
            knowledge:
              mergedState.knowledge || ext.state.knowledge
                ? [...(mergedState.knowledge ?? []), ...(ext.state.knowledge ?? [])]
                : null,
            knowledgeSpan: mergedState.knowledgeSpan ?? ext.state.knowledgeSpan,
            beliefs:
              mergedState.beliefs || ext.state.beliefs
                ? [...(mergedState.beliefs ?? []), ...(ext.state.beliefs ?? [])]
                : null,
            beliefsSpan: mergedState.beliefsSpan ?? ext.state.beliefsSpan ?? null,
            customVars: [...mergedState.customVars, ...ext.state.customVars],
            span: mergedState.span,
          };
        }
      }
      normalizedDecls[baseRef.index] = {
        ...base,
        traits: dedupIdents(base.traits, ext.traits),
        name: base.name ?? ext.name,
        bio: base.bio ?? ext.bio,
        arc: base.arc ?? ext.arc ?? null,
        goal: base.goal ?? ext.goal,
        constFields: [...base.constFields, ...ext.constFields],
        constOverrides: [...base.constOverrides, ...ext.constOverrides],
        state: mergedState,
      };
    } else if (ext.kind === "ItemDecl" && base.kind === "ItemDecl") {
      const mergedKeywords =
        base.keywords || ext.keywords
          ? {
              values: [...new Set([...(base.keywords?.values ?? []), ...(ext.keywords?.values ?? [])])],
              span: base.keywords?.span ?? ext.keywords!.span,
            }
          : null;
      normalizedDecls[baseRef.index] = {
        ...base,
        traits: dedupIdents(base.traits, ext.traits),
        name: base.name ?? ext.name ?? null,
        keywords: mergedKeywords,
        secret: base.secret ?? ext.secret,
        owner: base.owner ?? ext.owner,
        ownerIsExplicitNull: base.ownerIsExplicitNull || ext.ownerIsExplicitNull,
        ownerSpan: base.ownerSpan ?? ext.ownerSpan,
        container: base.container ?? ext.container,
        containerIsExplicitNull: base.containerIsExplicitNull || ext.containerIsExplicitNull,
        containerSpan: base.containerSpan ?? ext.containerSpan,
        containerDeclared: base.containerDeclared || ext.containerDeclared,
        location: base.location ?? ext.location,
        locationIsExplicitNull: base.locationIsExplicitNull || ext.locationIsExplicitNull,
        locationSpan: base.locationSpan ?? ext.locationSpan,
        fieldOverrides: [...base.fieldOverrides, ...ext.fieldOverrides],
      };
    }
  }

  for (const decl of normalizedDecls) {
    switch (decl.kind) {
      case "ImportDecl":
      case "ContinuesDecl":
        // Resolved and merged by the module linker prior to check()
        break;
      case "LocationDecl":
        if (registerSymbol("Location", decl.id.name, decl.id.span)) {
          locationDecls.push(decl);
        }
        break;
      case "RelationDecl":
        if (registerSymbol("Relation", decl.id.name, decl.id.span)) {
          relationDecls.push(decl);
        }
        break;
      case "FactionDecl":
        if (registerSymbol("Faction", decl.id.name, decl.id.span)) {
          factionDecls.push(decl);
        }
        break;
      case "ResourceDecl":
        if (registerSymbol("Resource", decl.id.name, decl.id.span)) {
          resourceDecls.push(decl);
        }
        break;
      case "FactDecl":
        if (registerSymbol("Fact", decl.id.name, decl.id.span)) {
          factDecls.push(decl);
        }
        break;
      case "PersonaDecl":
        if (registerSymbol("Persona", decl.id.name, decl.id.span)) {
          personaDecls.push(decl);
        }
        break;
      case "TraitDecl":
        if (registerSymbol("Trait", decl.id.name, decl.id.span)) {
          traitDecls.push(decl);
        }
        break;
      case "PredDecl":
        if (registerSymbol("Pred", decl.id.name, decl.id.span)) {
          predDecls.push(decl);
        }
        break;
      case "CharacterDecl":
        if (registerSymbol("Character", decl.id.name, decl.id.span)) {
          characterDecls.push(decl);
        }
        break;
      case "ItemDecl":
        if (registerSymbol("Item", decl.id.name, decl.id.span)) {
          itemDecls.push(decl);
        }
        break;
      case "LawDecl":
        if (registerSymbol("Law", decl.id.name, decl.id.span)) {
          lawDecls.push(decl);
        }
        break;
      case "WorldDecl": {
        const sameFileWorld = worldDecls.find((w) => w.span.file === decl.span.file);
        if (sameFileWorld) {
          diagnostics.push({
            code: "DuplicateSymbolError",
            severity: "error",
            message: "Duplicate 'world' block declaration.",
            span: decl.span,
            related: [
              {
                message: "Previous 'world' block is here.",
                span: sameFileWorld.span,
              },
            ],
          });
        } else {
          worldDecls.push(decl);
        }
        break;
      }
      case "SceneDecl": {
        if (decl.name.trim().length === 0) {
          diagnostics.push({
            code: "EmptySceneNameError",
            severity: "error",
            message: "Scene name cannot be empty.",
            span: decl.nameSpan,
          });
          break;
        }
        if (decl.name === "<initial>") {
          diagnostics.push({
            code: "ReservedSymbolError",
            severity: "error",
            message: 'Scene name "<initial>" is reserved for the initial state snapshot.',
            span: decl.nameSpan,
          });
          break;
        }
        const sceneKey = `${decl.span.file}\0${decl.name}`;
        const prevScene = seenScenes.get(sceneKey);
        if (prevScene) {
          diagnostics.push({
            code: "DuplicateSymbolError",
            severity: "error",
            message: `Duplicate scene name "${decl.name}".`,
            span: decl.nameSpan,
            related: [
              {
                message: `Previous scene "${decl.name}" is here.`,
                span: prevScene,
              },
            ],
          });
        } else {
          seenScenes.set(sceneKey, decl.nameSpan);
          sceneDecls.push(decl);
        }
        break;
      }
    }
  }
}

export function validateDeclarations(ctx: CheckerContext): void {
  const {
    diagnostics,
    symbols,
    locationDecls,
    relationDecls,
    factionDecls,
    resourceDecls,
    factDecls,
    personaDecls,
    traitDecls,
    characterDecls,
    itemDecls,
    worldDecls,
    locations,
    ephemeralLocations,
    locationAdjacency,
    locationMonitors,
    locationTravel,
    relations,
    factions,
    resources,
    facts,
    personas,
    initialKnowledgeSpans,
    initialFactTruths,
    initialPublicFacts,
    traits,
    traitMembers,
    characterMeta,
    characterSchemas,
    itemMeta,
    itemSchemas,
    worldSchema,
    initialWorld,
    initialCharacters,
    initialItems,
    initialRelations,
    initialFactions,
    initialResources,
    traitTargetByName,
    declaredEntityTraits,
    emptyScope,
    resolveTypeAnnotation,
    checkEpistemicAgainstTruth,
    checkFieldDecl,
    isExprAssignable,
  } = ctx;

  for (const l of locationDecls) {
    locations.push(l.id.name);
    if (l.isEphemeral) ephemeralLocations.add(l.id.name);
  }
  for (const loc of locations) {
    setOwn(locationAdjacency, loc, []);
    setOwn(locationMonitors, loc, []);
    setOwn(locationTravel, loc, {});
  }
  const addAdjEdge = (a: string, b: string): void => {
    const listA = getOwn(locationAdjacency, a);
    if (listA && !listA.includes(b)) listA.push(b);
  };
  const addMonitorEdge = (observer: string, target: string): void => {
    const listObs = getOwn(locationMonitors, observer);
    if (listObs && !listObs.includes(target)) listObs.push(target);
  };
  for (const decl of locationDecls) {
    const seenAdj = new Map<string, Span>();
    for (const ref of decl.adjacent) {
      if (ref.name === decl.id.name) {
        diagnostics.push({
          code: "TypeMismatchError",
          severity: "error",
          message: `Location '${decl.id.name}' cannot be adjacent to itself.`,
          span: ref.span,
        });
        continue;
      }
      const prevSpan = seenAdj.get(ref.name);
      if (prevSpan) {
        diagnostics.push({
          code: "DuplicateSymbolError",
          severity: "error",
          message: `Duplicate adjacent location '${ref.name}' on location '${decl.id.name}'.`,
          span: ref.span,
          related: [{ message: `Previous entry for '${ref.name}' is here.`, span: prevSpan }],
        });
        continue;
      }
      seenAdj.set(ref.name, ref.span);
      const sym = symbols.get(ref.name);
      if (!sym) {
        diagnostics.push({
          code: "UndefinedSymbolError",
          severity: "error",
          message: `Undefined adjacent location '${ref.name}' on location '${decl.id.name}'.`,
          span: ref.span,
        });
        continue;
      }
      if (sym.kind !== "Location") {
        diagnostics.push({
          code: "TypeMismatchError",
          severity: "error",
          message: `Adjacent entry '${ref.name}' on location '${decl.id.name}' must be a Location, got ${sym.kind}.`,
          span: ref.span,
        });
        continue;
      }
      addAdjEdge(decl.id.name, ref.name);
      addAdjEdge(ref.name, decl.id.name);
    }

    // Strictly UNIDIRECTIONAL monitoring (observer -> target, never reverse)
    const seenMon = new Map<string, Span>();
    for (const ref of decl.monitors) {
      if (ref.name === decl.id.name) {
        diagnostics.push({
          code: "TypeMismatchError",
          severity: "error",
          message: `Location '${decl.id.name}' cannot monitor itself.`,
          span: ref.span,
        });
        continue;
      }
      const prevSpan = seenMon.get(ref.name);
      if (prevSpan) {
        diagnostics.push({
          code: "DuplicateSymbolError",
          severity: "error",
          message: `Duplicate monitored location '${ref.name}' on location '${decl.id.name}'.`,
          span: ref.span,
          related: [{ message: `Previous entry for '${ref.name}' is here.`, span: prevSpan }],
        });
        continue;
      }
      seenMon.set(ref.name, ref.span);
      const sym = symbols.get(ref.name);
      if (!sym) {
        diagnostics.push({
          code: "UndefinedSymbolError",
          severity: "error",
          message: `Undefined monitored location '${ref.name}' on location '${decl.id.name}'.`,
          span: ref.span,
        });
        continue;
      }
      if (sym.kind !== "Location") {
        diagnostics.push({
          code: "TypeMismatchError",
          severity: "error",
          message: `Monitored entry '${ref.name}' on location '${decl.id.name}' must be a Location, got ${sym.kind}.`,
          span: ref.span,
        });
        continue;
      }
      addMonitorEdge(decl.id.name, ref.name);
    }

    if (decl.travel) {
      const seenTravel = new Map<string, Span>();
      for (const edge of decl.travel) {
        if (edge.target.name === decl.id.name) {
          diagnostics.push({
            code: "TypeMismatchError",
            severity: "error",
            message: `Location '${decl.id.name}' cannot declare a travel time to itself.`,
            span: edge.target.span,
          });
          continue;
        }
        const prevSpan = seenTravel.get(edge.target.name);
        if (prevSpan) {
          diagnostics.push({
            code: "DuplicateSymbolError",
            severity: "error",
            message: `Duplicate travel edge to '${edge.target.name}' on location '${decl.id.name}'.`,
            span: edge.target.span,
            related: [{ message: `Previous entry for '${edge.target.name}' is here.`, span: prevSpan }],
          });
          continue;
        }
        seenTravel.set(edge.target.name, edge.target.span);
        const sym = symbols.get(edge.target.name);
        if (!sym) {
          diagnostics.push({
            code: "UndefinedSymbolError",
            severity: "error",
            message: `Undefined travel destination '${edge.target.name}' on location '${decl.id.name}'.`,
            span: edge.target.span,
          });
          continue;
        }
        if (sym.kind !== "Location") {
          diagnostics.push({
            code: "TypeMismatchError",
            severity: "error",
            message: `Travel destination '${edge.target.name}' on location '${decl.id.name}' must be a Location, got ${sym.kind}.`,
            span: edge.target.span,
          });
          continue;
        }
        const fromMap = getOwn(locationTravel, decl.id.name)!;
        setOwn(fromMap, edge.target.name, edge.durationMinutes);
      }
    }
  }

  // Symmetrically fill missing reverse travel edges (preserve explicit directional overrides)
  for (const [fromLoc, edges] of Object.entries(locationTravel)) {
    for (const [toLoc, mins] of Object.entries(edges)) {
      const revMap = getOwn(locationTravel, toLoc);
      if (revMap && !hasOwn(revMap, fromLoc)) {
        setOwn(revMap, fromLoc, mins);
      }
    }
  }


  // Build map of trait targets and declared entity traits early so field initializers & type annotations can reference them
  for (const td of traitDecls) {
    traitTargetByName.set(td.id.name, td.target);
  }
  for (const cd of characterDecls) {
    declaredEntityTraits.set(cd.id.name, new Set(cd.traits.map((t) => t.name)));
  }
  for (const id of itemDecls) {
    declaredEntityTraits.set(id.id.name, new Set(id.traits.map((t) => t.name)));
  }
  const RESERVED_TRAIT_FIELD_NAMES = new Set([
    "alive",
    "owner",
    "container",
    "location",
    "persona",
    "attached_to",
    "destroyed",
    "name",
    "bio",
    "arc",
    "goal",
    "knowledge",
    "secret",
  ]);
  for (const decl of traitDecls) {
    const constTypes: Record<string, KanonType> = {};
    const constDefaults: Record<string, RuntimeValue> = {};
    const varTypes: Record<string, KanonType> = {};
    const varDefaults: Record<string, RuntimeValue> = {};
    const allTraitFields: Record<string, KanonType> = {};
    const fieldSpans: Record<string, Span> = {};

    for (const f of decl.fields) {
      if (RESERVED_TRAIT_FIELD_NAMES.has(f.name.name)) {
        diagnostics.push({
          code: "TraitConflictError",
          severity: "error",
          message: `Trait '${decl.id.name}' cannot declare field '${f.name.name}': collides with a built-in entity field.`,
          span: f.name.span,
          hint: "Reserved built-in field names: alive, owner, container, location, persona, name, bio, arc, goal, knowledge, secret.",
        });
        continue;
      }
      if (hasOwn(allTraitFields, f.name.name)) {
        diagnostics.push({
          code: "DuplicateSymbolError",
          severity: "error",
          message: `Duplicate field '${f.name.name}' on trait '${decl.id.name}'.`,
          span: f.name.span,
          related: [
            {
              message: `Previous field '${f.name.name}' is here.`,
              span: getOwn(fieldSpans, f.name.name)!,
            },
          ],
        });
        continue;
      }
      const checked = checkFieldDecl(f, allTraitFields, `trait '${decl.id.name}'`);
      if (!checked) continue;
      setOwn(allTraitFields, f.name.name, checked.type);
      setOwn(fieldSpans, f.name.name, f.name.span);
      if (f.mutability === "const") {
        setOwn(constTypes, f.name.name, checked.type);
        setOwn(constDefaults, f.name.name, checked.value);
      } else {
        setOwn(varTypes, f.name.name, checked.type);
        setOwn(varDefaults, f.name.name, checked.value);
      }
    }

    const traitKnowledge: Record<string, EpistemicState> = {};
    const traitKnowledgeSpans: Record<string, Span> = {};
    if (decl.knowledge) {
      if (decl.target === "item") {
        diagnostics.push({
          code: "TypeMismatchError",
          severity: "error",
          message: `Trait '${decl.id.name}' is restricted to 'item' and cannot declare 'knowledge'.`,
          span: decl.knowledgeSpan ?? decl.span,
          hint: "Only character traits ('for character' or untargeted) can declare initial knowledge.",
        });
      } else {
        for (const entry of decl.knowledge) {
          if (hasOwn(traitKnowledgeSpans, entry.fact.name)) {
            diagnostics.push({
              code: "DuplicateSymbolError",
              severity: "error",
              message: `Duplicate fact '${entry.fact.name}' in knowledge map of trait '${decl.id.name}'.`,
              span: entry.fact.span,
              related: [
                {
                  message: `Previous entry for '${entry.fact.name}' is here.`,
                  span: getOwn(traitKnowledgeSpans, entry.fact.name)!,
                },
              ],
            });
            continue;
          }
          const factSym = symbols.get(entry.fact.name);
          if (!factSym || factSym.kind !== "Fact") {
            diagnostics.push({
              code: factSym ? "TypeMismatchError" : "UndefinedSymbolError",
              severity: "error",
              message: factSym
                ? `Expected '${entry.fact.name}' to be a Fact, got ${factSym.kind}.`
                : `Undefined fact '${entry.fact.name}' in trait '${decl.id.name}'.`,
              span: entry.fact.span,
            });
            continue;
          }
          if (!isEpistemicState(entry.state.name)) {
            diagnostics.push({
              code: "TypeMismatchError",
              severity: "error",
              message: `Invalid epistemic state '${entry.state.name}' in trait '${decl.id.name}'.`,
              span: entry.state.span,
              hint: `Valid values: ${EPISTEMIC_VALUES.join(", ")}.`,
            });
            continue;
          }
          setOwn(traitKnowledge, entry.fact.name, entry.state.name);
          setOwn(traitKnowledgeSpans, entry.fact.name, entry.state.span);
        }
      }
    }

    setOwn(traits, decl.id.name, {
      id: decl.id.name,
      target: decl.target,
      constTypes,
      constDefaults,
      varTypes,
      varDefaults,
      knowledge: traitKnowledge,
      knowledgeSpans: traitKnowledgeSpans,
      fieldSpans,
      span: decl.span,
    });
    setOwn(traitMembers, decl.id.name, []);
  }

  // Facts (metadata pass; derived expressions are type-checked & sorted in Pass 2.6)
  for (const decl of factDecls) {
    if (!decl.truth) {
      if (decl.isDeclare) {
        decl.truth = { kind: "BoolLit", value: true, span: decl.span };
        decl.truthSource = "true";
      } else {
        diagnostics.push({
          code: "MissingRequiredFieldError",
          severity: "error",
          message: `Fact '${decl.id.name}' is missing required field 'truth'.`,
          span: decl.span,
          hint: "Add `truth = true`, `truth = false`, or a boolean expression inside the fact block.",
        });
        continue;
      }
    }
    const isBoolLit = decl.truth.kind === "BoolLit";
    const boolLitVal = isBoolLit ? (decl.truth as Extract<Expr, { kind: "BoolLit" }>).value : null;
    const isDerived = !isBoolLit || decl.isEvent;
    const staticTruth = isBoolLit ? boolLitVal : null;
    const initialPublic = decl.isPublic?.value ?? false;
    const isCommon = decl.isCommon?.value ?? false;
    const keywords = decl.keywords?.values ?? [];
    if (isCommon && staticTruth === false) {
      diagnostics.push({
        code: "EpistemicError",
        severity: "error",
        message: `Fact '${decl.id.name}' cannot declare 'common = true' with truth = false.`,
        span: decl.isCommon?.span ?? decl.span,
        hint: "Common knowledge initializes every character to 'Knows', which is only valid for true facts.",
      });
    }
    const knownBy: string[] = [];
    const knownBySpans: Record<string, Span> = {};
    if (decl.knownBy) {
      if (staticTruth === false) {
        diagnostics.push({
          code: "EpistemicError",
          severity: "error",
          message: `Fact '${decl.id.name}' cannot declare 'known_by' with truth = false.`,
          span: decl.knownBy.span,
          hint: "'known_by' initializes characters to 'Knows', which is only valid for true facts.",
        });
      }
      const seenKnownBy = new Map<string, Span>();
      for (const ref of decl.knownBy.targets) {
        const prevRef = seenKnownBy.get(ref.name);
        if (prevRef) {
          diagnostics.push({
            code: "DuplicateSymbolError",
            severity: "error",
            message: `Duplicate target '${ref.name}' in 'known_by' on fact '${decl.id.name}'.`,
            span: ref.span,
            related: [{ message: `Previous target '${ref.name}' is here.`, span: prevRef }],
          });
          continue;
        }
        seenKnownBy.set(ref.name, ref.span);
        const sym = symbols.get(ref.name);
        if (!sym) {
          diagnostics.push({
            code: "UndefinedSymbolError",
            severity: "error",
            message: `Undefined character or trait '${ref.name}' in 'known_by' on fact '${decl.id.name}'.`,
            span: ref.span,
          });
          continue;
        }
        if (sym.kind === "Trait") {
          const tr = getOwn(traits, sym.name);
          if (tr && tr.target === "item") {
            diagnostics.push({
              code: "TypeMismatchError",
              severity: "error",
              message: `Trait '${sym.name}' in 'known_by' on fact '${decl.id.name}' is restricted to 'item' and cannot hold knowledge.`,
              span: ref.span,
            });
            continue;
          }
          knownBy.push(sym.name);
          setOwn(knownBySpans, sym.name, ref.span);
        } else if (sym.kind === "Character") {
          knownBy.push(sym.name);
          setOwn(knownBySpans, sym.name, ref.span);
        } else {
          diagnostics.push({
            code: "TypeMismatchError",
            severity: "error",
            message: `'known_by' entry '${ref.name}' on fact '${decl.id.name}' must be a Character or Trait, got ${sym.kind}.`,
            span: ref.span,
          });
        }
      }
    }
    setOwn(facts, decl.id.name, {
      id: decl.id.name,
      isEvent: decl.isEvent,
      isDerived,
      staticTruth,
      truthExpr: decl.truth,
      truthSource: decl.truthSource,
      description: decl.description?.value ?? "",
      initialPublic,
      ...(isCommon ? { isCommon: true } : {}),
      ...(knownBy.length > 0 ? { knownBy, knownBySpans } : {}),
      ...(keywords.length > 0 ? { keywords } : {}),
      span: decl.span,
    });
    if (!isDerived && staticTruth !== null) {
      setOwn(initialFactTruths, decl.id.name, staticTruth);
    }
    setOwn(initialPublicFacts, decl.id.name, initialPublic);
  }

  // Validate trait.knowledge against fact staticTruth now that all facts are registered
  for (const tr of Object.values(traits)) {
    for (const [fId, fState] of Object.entries(tr.knowledge)) {
      const fInfo = getOwn(facts, fId);
      const fSpan = getOwn(tr.knowledgeSpans, fId) ?? tr.span;
      if (fInfo && fInfo.staticTruth !== null) {
        checkEpistemicAgainstTruth(fInfo, fState, fSpan, `Trait '${tr.id}'`);
      }
    }
  }

  // Personas (must run before Characters so character.state.persona can validate ownership)
  for (const decl of personaDecls) {
    const charSym = symbols.get(decl.character.name);
    let validOwner = false;
    if (!charSym) {
      diagnostics.push({
        code: "UndefinedSymbolError",
        severity: "error",
        message: `Undefined character '${decl.character.name}' for persona '${decl.id.name}'.`,
        span: decl.character.span,
      });
    } else if (charSym.kind !== "Character") {
      diagnostics.push({
        code: "TypeMismatchError",
        severity: "error",
        message: `Persona '${decl.id.name}' must belong to a Character, got ${charSym.kind} '${charSym.name}'.`,
        span: decl.character.span,
      });
    } else {
      validOwner = true;
    }

    if (!decl.secret) {
      diagnostics.push({
        code: "MissingRequiredFieldError",
        severity: "error",
        message: `Persona '${decl.id.name}' is missing required field 'secret'.`,
        span: decl.span,
        hint: "Add `secret = <Fact>` inside the persona block.",
      });
      continue;
    }

    const secretSym = symbols.get(decl.secret.name);
    if (!secretSym) {
      diagnostics.push({
        code: "UndefinedSymbolError",
        severity: "error",
        message: `Undefined fact '${decl.secret.name}' for secret of persona '${decl.id.name}'.`,
        span: decl.secret.span,
      });
      continue;
    }
    if (secretSym.kind !== "Fact") {
      diagnostics.push({
        code: "TypeMismatchError",
        severity: "error",
        message: `Persona '${decl.id.name}' secret must be a Fact, got ${secretSym.kind} '${secretSym.name}'.`,
        span: decl.secret.span,
      });
      continue;
    }
    const secretFact = getOwn(facts, secretSym.name);
    if (secretFact && secretFact.staticTruth === false) {
      diagnostics.push({
        code: "EpistemicError",
        severity: "error",
        message: `Persona '${decl.id.name}' secret fact '${secretFact.id}' must have truth = true.`,
        span: decl.secret.span,
        related: [{ message: `Fact '${secretFact.id}' is declared with truth = false here.`, span: secretFact.span }],
      });
      continue;
    }

    if (validOwner) {
      setOwn(personas, decl.id.name, {
        id: decl.id.name,
        character: decl.character.name,
        name: decl.name?.value ?? decl.id.name,
        bio: decl.bio?.value ?? "",
        secret: decl.secret.name,
        span: decl.span,
      });
    }
  }

  // World
  for (const decl of worldDecls) {
    for (const v of decl.vars) {
      const checked = checkFieldDecl(v, worldSchema, "world");
      if (checked) {
        setOwn(worldSchema, v.name.name, checked.type);
        setOwn(ctx.worldVarSpans, v.name.name, v.name.span);
        setOwn(initialWorld, v.name.name, checked.value);
      }
    }
  }

  // Characters
  const CHARACTER_BUILT_IN_STATE_FIELDS = ["alive", "location", "persona", "attached_to", "arc", "goal", "knowledge"];
  const ALL_CHARACTER_BUILT_IN_FIELDS = ["name", "bio", "arc", "goal", "alive", "location", "persona", "attached_to", "knowledge"];

  const mergeEntityTraits = (
    entityKind: "character" | "item",
    entityId: string,
    traitRefs: { name: string; span: Span }[],
  ): {
    appliedTraits: string[];
    constTypes: Record<string, KanonType>;
    constValues: Record<string, RuntimeValue>;
    varTypes: Record<string, KanonType>;
    customValues: Record<string, RuntimeValue>;
    traitKnowledge: Record<string, EpistemicState>;
    traitKnowledgeSpans: Record<string, Span>;
    fieldOrigin: Record<string, { traitId: string; span: Span }>;
  } => {
    const appliedTraits: string[] = [];
    const seen = new Set<string>();
    const constTypes: Record<string, KanonType> = {};
    const constValues: Record<string, RuntimeValue> = {};
    const varTypes: Record<string, KanonType> = {};
    const customValues: Record<string, RuntimeValue> = {};
    const traitKnowledge: Record<string, EpistemicState> = {};
    const traitKnowledgeSpans: Record<string, Span> = {};
    const traitKnowledgeOrigin: Record<string, { traitId: string; span: Span }> = {};
    const fieldOrigin: Record<string, { traitId: string; span: Span }> = {};

    for (const ref of traitRefs) {
      const sym = symbols.get(ref.name);
      if (!sym) {
        diagnostics.push({
          code: "UndefinedSymbolError",
          severity: "error",
          message: `Undefined trait '${ref.name}' on ${entityKind} '${entityId}'.`,
          span: ref.span,
        });
        continue;
      }
      if (sym.kind !== "Trait") {
        diagnostics.push({
          code: "TypeMismatchError",
          severity: "error",
          message: `Expected '${ref.name}' to be a Trait, got ${sym.kind}.`,
          span: ref.span,
        });
        continue;
      }
      if (seen.has(ref.name)) {
        diagnostics.push({
          code: "DuplicateSymbolError",
          severity: "error",
          message: `Duplicate trait '${ref.name}' on ${entityKind} '${entityId}'.`,
          span: ref.span,
        });
        continue;
      }
      const tr = getOwn(traits, ref.name);
      if (!tr) continue;
      if (tr.target !== "any" && tr.target !== entityKind) {
        diagnostics.push({
          code: "TypeMismatchError",
          severity: "error",
          message: `Trait '${ref.name}' is restricted to '${tr.target}' and cannot be applied to ${entityKind} '${entityId}'.`,
          span: ref.span,
          related: [{ message: `Trait '${ref.name}' is declared here.`, span: tr.span }],
        });
        continue;
      }
      seen.add(ref.name);
      appliedTraits.push(ref.name);
      getOwn(traitMembers, ref.name)?.push(entityId);

      for (const [k, t] of Object.entries(tr.constTypes)) {
        if (hasOwn(fieldOrigin, k)) {
          const prev = getOwn(fieldOrigin, k)!;
          diagnostics.push({
            code: "TraitConflictError",
            severity: "error",
            message: `Field '${k}' on ${entityKind} '${entityId}' collides between trait '${prev.traitId}' and trait '${tr.id}'.`,
            span: ref.span,
            related: [
              { message: `Declared in trait '${prev.traitId}' here.`, span: prev.span },
              { message: `Declared in trait '${tr.id}' here.`, span: getOwn(tr.fieldSpans, k)! },
            ],
          });
          continue;
        }
        setOwn(fieldOrigin, k, { traitId: tr.id, span: getOwn(tr.fieldSpans, k)! });
        setOwn(constTypes, k, t);
        setOwn(constValues, k, getOwn(tr.constDefaults, k)!);
      }

      for (const [k, t] of Object.entries(tr.varTypes)) {
        if (hasOwn(fieldOrigin, k)) {
          const prev = getOwn(fieldOrigin, k)!;
          diagnostics.push({
            code: "TraitConflictError",
            severity: "error",
            message: `Field '${k}' on ${entityKind} '${entityId}' collides between trait '${prev.traitId}' and trait '${tr.id}'.`,
            span: ref.span,
            related: [
              { message: `Declared in trait '${prev.traitId}' here.`, span: prev.span },
              { message: `Declared in trait '${tr.id}' here.`, span: getOwn(tr.fieldSpans, k)! },
            ],
          });
          continue;
        }
        setOwn(fieldOrigin, k, { traitId: tr.id, span: getOwn(tr.fieldSpans, k)! });
        setOwn(varTypes, k, t);
        setOwn(customValues, k, getOwn(tr.varDefaults, k)!);
      }

      if (entityKind === "character") {
        for (const [fId, fState] of Object.entries(tr.knowledge)) {
          const fSpan = getOwn(tr.knowledgeSpans, fId) ?? tr.span;
          const prevOrig = getOwn(traitKnowledgeOrigin, fId);
          if (prevOrig && getOwn(traitKnowledge, fId) !== fState) {
            diagnostics.push({
              code: "TraitConflictError",
              severity: "error",
              message: `Initial knowledge for fact '${fId}' on character '${entityId}' conflicts between trait '${prevOrig.traitId}' ('${getOwn(traitKnowledge, fId)}') and trait '${tr.id}' ('${fState}').`,
              span: ref.span,
              related: [
                { message: `Declared in trait '${prevOrig.traitId}' here.`, span: prevOrig.span },
                { message: `Declared in trait '${tr.id}' here.`, span: fSpan },
              ],
              hint: `Override '${fId}' explicitly inside '${entityId}.state.knowledge'.`,
            });
            continue;
          }
          setOwn(traitKnowledgeOrigin, fId, { traitId: tr.id, span: fSpan });
          setOwn(traitKnowledge, fId, fState);
          setOwn(traitKnowledgeSpans, fId, fSpan);
        }
      }
    }

    return {
      appliedTraits,
      constTypes,
      constValues,
      varTypes,
      customValues,
      traitKnowledge,
      traitKnowledgeSpans,
      fieldOrigin,
    };
  };

  const explicitCharLocation = new Set<string>();
  const initialAttachedToSpans = new Map<string, Span>();
  for (const decl of characterDecls) {
    const id = decl.id.name;
    const merged = mergeEntityTraits("character", id, decl.traits);
    const constTypes = merged.constTypes;
    const constValues = merged.constValues;
    const varTypes = merged.varTypes;
    const customValues = merged.customValues;
    const traitFieldOrigin = merged.fieldOrigin;
    const overriddenConstTraits = new Map<string, Span>();
    const overriddenVarTraits = new Map<string, Span>();

    for (const c of decl.constFields) {
      if (ALL_CHARACTER_BUILT_IN_FIELDS.includes(c.name.name)) {
        diagnostics.push({
          code: "DuplicateSymbolError",
          severity: "error",
          message: `Cannot redeclare built-in field '${c.name.name}' as custom const on character '${id}'.`,
          span: c.name.span,
        });
        continue;
      }
      if (hasOwn(traitFieldOrigin, c.name.name)) {
        const origin = getOwn(traitFieldOrigin, c.name.name)!;
        diagnostics.push({
          code: "TraitConflictError",
          severity: "error",
          message: `Custom const '${c.name.name}' on character '${id}' collides with trait '${origin.traitId}'.`,
          span: c.name.span,
          related: [{ message: `Field '${c.name.name}' declared in trait '${origin.traitId}' here.`, span: origin.span }],
          hint: `To override its value, write \`${c.name.name} = <value>\` instead of redeclaring it.`,
        });
        continue;
      }
      const checked = checkFieldDecl(c, constTypes, `character '${id}'`);
      if (checked) {
        setOwn(constTypes, c.name.name, checked.type);
        setOwn(constValues, c.name.name, checked.value);
      }
    }

    for (const ov of decl.constOverrides) {
      const fieldName = ov.name.name;
      if (hasOwn(constTypes, fieldName) && hasOwn(traitFieldOrigin, fieldName)) {
        const prevSpan = overriddenConstTraits.get(fieldName);
        if (prevSpan) {
          diagnostics.push({
            code: "DuplicateSymbolError",
            severity: "error",
            message: `Duplicate override for field '${fieldName}' on character '${id}'.`,
            span: ov.name.span,
            related: [{ message: `Previous override for '${fieldName}' is here.`, span: prevSpan }],
          });
          continue;
        }
        overriddenConstTraits.set(fieldName, ov.name.span);
        const ev = evaluateStaticLiteral(ov.value, symbols);
        const expected = getOwn(constTypes, fieldName)!;
        if (!ev) {
          if (
            ov.value.kind === "IdentExpr" &&
            !isEpistemicState(ov.value.name) &&
            !symbols.has(ov.value.name)
          ) {
            diagnostics.push({
              code: "UndefinedSymbolError",
              severity: "error",
              message: `Undefined symbol '${ov.value.name}'.`,
              span: ov.value.span,
            });
          } else {
            diagnostics.push({
              code: "TypeMismatchError",
              severity: "error",
              message: `Value for '${fieldName}' on character '${id}' must be a literal or valid entity reference.`,
              span: ov.value.span,
            });
          }
        } else if (!isExprAssignable(expected, ev.type, ov.value, emptyScope)) {
          diagnostics.push({
            code: "TypeMismatchError",
            severity: "error",
            message: `Cannot assign '${typeToString(ev.type)}' to '${fieldName}' of type '${typeToString(expected)}'.`,
            span: ov.value.span,
          });
        } else {
          setOwn(constValues, fieldName, ev.value);
        }
      } else if (hasOwn(varTypes, fieldName) && hasOwn(traitFieldOrigin, fieldName)) {
        diagnostics.push({
          code: "UnknownFieldError",
          severity: "error",
          message: `Trait 'var' field '${fieldName}' must be overridden inside the 'state { ... }' block of character '${id}'.`,
          span: ov.name.span,
        });
      } else {
        diagnostics.push({
          code: "UnknownFieldError",
          severity: "error",
          message: `Unknown immutable field '${fieldName}' on character '${id}'.`,
          span: ov.name.span,
          hint: "Valid top-level fields are 'name', 'bio', 'arc', 'goal', 'state', trait const overrides, or custom 'const <name>: <Type> = <value>'.",
        });
      }
    }

    let alive = true;
    let location: string | null = null;
    let persona: string | null = null;
    let attachedTo: string | null = null;
    let arc = decl.arc?.value ?? "";
    let goal = decl.goal?.value ?? "";
    const knowledge: Record<string, EpistemicState> = {};
    for (const [fId, fState] of Object.entries(merged.traitKnowledge)) {
      setOwn(knowledge, fId, fState);
    }

    if (decl.state) {
      let seenAliveSpan: Span | null = null;
      let seenLocationSpan: Span | null = null;
      let seenPersonaSpan: Span | null = null;
      let seenAttachedToSpan: Span | null = null;
      let seenArcSpan: Span | null = decl.arc?.span ?? null;
      let seenGoalSpan: Span | null = decl.goal?.span ?? null;
      for (const bf of decl.state.builtIns) {
        const fieldName = bf.name.name;
        if (fieldName === "alive") {
          if (seenAliveSpan) {
            diagnostics.push({
              code: "DuplicateSymbolError",
              severity: "error",
              message: `Duplicate field 'alive' on character '${id}'.`,
              span: bf.name.span,
              related: [{ message: "Previous 'alive' field is here.", span: seenAliveSpan }],
            });
            continue;
          }
          seenAliveSpan = bf.name.span;
          const ev = evaluateStaticLiteral(bf.value, symbols);
          if (!ev) {
            if (
              bf.value.kind === "IdentExpr" &&
              !isEpistemicState(bf.value.name) &&
              !symbols.has(bf.value.name)
            ) {
              diagnostics.push({
                code: "UndefinedSymbolError",
                severity: "error",
                message: `Undefined symbol '${bf.value.name}'.`,
                span: bf.value.span,
              });
            } else {
              diagnostics.push({
                code: "TypeMismatchError",
                severity: "error",
                message: `Field 'alive' on character '${id}' expects 'Bool'.`,
                span: bf.value.span,
              });
            }
          } else if (!isAssignable(TYPE_BOOL, ev.type)) {
            diagnostics.push({
              code: "TypeMismatchError",
              severity: "error",
              message: `Field 'alive' on character '${id}' expects 'Bool'.`,
              span: bf.value.span,
            });
          } else {
            alive = ev.value as boolean;
          }
        } else if (fieldName === "location") {
          if (seenLocationSpan) {
            diagnostics.push({
              code: "DuplicateSymbolError",
              severity: "error",
              message: `Duplicate field 'location' on character '${id}'.`,
              span: bf.name.span,
              related: [{ message: "Previous 'location' field is here.", span: seenLocationSpan }],
            });
            continue;
          }
          seenLocationSpan = bf.name.span;
          const ev = evaluateStaticLiteral(bf.value, symbols);
          if (!ev) {
            if (bf.value.kind === "IdentExpr") {
              diagnostics.push({
                code: "UndefinedSymbolError",
                severity: "error",
                message: `Undefined location '${bf.value.name}'.`,
                span: bf.value.span,
                hint: `Declare \`location ${bf.value.name}\` before referencing it.`,
              });
            } else {
              diagnostics.push({
                code: "TypeMismatchError",
                severity: "error",
                message: `Field 'location' on character '${id}' expects 'Location?'.`,
                span: bf.value.span,
              });
            }
          } else if (!isAssignable(optionalType(TYPE_LOCATION), ev.type)) {
            diagnostics.push({
              code: "TypeMismatchError",
              severity: "error",
              message: `Field 'location' on character '${id}' expects 'Location?', got '${typeToString(ev.type)}'.`,
              span: bf.value.span,
            });
          } else {
            location = ev.value as string | null;
            explicitCharLocation.add(id);
          }
        } else if (fieldName === "attached_to") {
          if (seenAttachedToSpan) {
            diagnostics.push({
              code: "DuplicateSymbolError",
              severity: "error",
              message: `Duplicate field 'attached_to' on character '${id}'.`,
              span: bf.name.span,
              related: [{ message: "Previous 'attached_to' field is here.", span: seenAttachedToSpan }],
            });
            continue;
          }
          seenAttachedToSpan = bf.name.span;
          if (bf.value.kind === "NullLit") {
            attachedTo = null;
          } else if (bf.value.kind === "IdentExpr") {
            const hSym = symbols.get(bf.value.name);
            if (!hSym) {
              diagnostics.push({
                code: "UndefinedSymbolError",
                severity: "error",
                message: `Undefined character or persona '${bf.value.name}' for 'attached_to'.`,
                span: bf.value.span,
              });
            } else if (hSym.kind === "Persona") {
              const pMeta = getOwn(personas, hSym.name);
              if (pMeta) {
                if (pMeta.character === id) {
                  diagnostics.push({
                    code: "CyclicAttachmentError",
                    severity: "error",
                    message: `Character '${id}' cannot be attached to themselves (via persona '${pMeta.id}').`,
                    span: bf.value.span,
                  });
                } else {
                  attachedTo = pMeta.character;
                  initialAttachedToSpans.set(id, bf.value.span);
                }
              }
            } else if (hSym.kind === "Character") {
              if (hSym.name === id) {
                diagnostics.push({
                  code: "CyclicAttachmentError",
                  severity: "error",
                  message: `Character '${id}' cannot be attached to themselves.`,
                  span: bf.value.span,
                });
              } else {
                attachedTo = hSym.name;
                initialAttachedToSpans.set(id, bf.value.span);
              }
            } else {
              diagnostics.push({
                code: "TypeMismatchError",
                severity: "error",
                message: `Field 'attached_to' on character '${id}' expects 'Character?', got ${hSym.kind} '${hSym.name}'.`,
                span: bf.value.span,
              });
            }
          } else {
            diagnostics.push({
              code: "TypeMismatchError",
              severity: "error",
              message: `Field 'attached_to' on character '${id}' expects 'Character?'.`,
              span: bf.value.span,
            });
          }
        } else if (fieldName === "persona") {
          if (seenPersonaSpan) {
            diagnostics.push({
              code: "DuplicateSymbolError",
              severity: "error",
              message: `Duplicate field 'persona' on character '${id}'.`,
              span: bf.name.span,
              related: [{ message: "Previous 'persona' field is here.", span: seenPersonaSpan }],
            });
            continue;
          }
          seenPersonaSpan = bf.name.span;
          if (bf.value.kind === "NullLit") {
            persona = null;
          } else if (bf.value.kind === "IdentExpr") {
            const pSym = symbols.get(bf.value.name);
            if (!pSym) {
              diagnostics.push({
                code: "UndefinedSymbolError",
                severity: "error",
                message: `Undefined persona '${bf.value.name}'.`,
                span: bf.value.span,
              });
            } else if (pSym.kind !== "Persona") {
              diagnostics.push({
                code: "TypeMismatchError",
                severity: "error",
                message: `Field 'persona' on character '${id}' expects 'Persona?', got ${pSym.kind} '${pSym.name}'.`,
                span: bf.value.span,
              });
            } else {
              const pMeta = getOwn(personas, pSym.name);
              if (pMeta && pMeta.character !== id) {
                diagnostics.push({
                  code: "TypeMismatchError",
                  severity: "error",
                  message: `Persona '${pSym.name}' belongs to '${pMeta.character}', not '${id}'.`,
                  span: bf.value.span,
                  related: [{ message: `Persona '${pSym.name}' is declared here.`, span: pMeta.span }],
                });
              } else {
                persona = pSym.name;
              }
            }
          } else {
            diagnostics.push({
              code: "TypeMismatchError",
              severity: "error",
              message: `Field 'persona' on character '${id}' expects 'Persona?'.`,
              span: bf.value.span,
            });
          }
        } else if (fieldName === "arc") {
          if (seenArcSpan) {
            diagnostics.push({
              code: "DuplicateSymbolError",
              severity: "error",
              message: `Duplicate field 'arc' on character '${id}'.`,
              span: bf.name.span,
              related: [{ message: "Previous 'arc' field is here.", span: seenArcSpan }],
            });
            continue;
          }
          seenArcSpan = bf.name.span;
          const ev = evaluateStaticLiteral(bf.value, symbols);
          if (!ev || !isAssignable(TYPE_STRING, ev.type)) {
            diagnostics.push({
              code: "TypeMismatchError",
              severity: "error",
              message: `Field 'arc' on character '${id}' expects 'String'.`,
              span: bf.value.span,
            });
          } else {
            arc = ev.value as string;
          }
        } else if (fieldName === "goal") {
          if (seenGoalSpan) {
            diagnostics.push({
              code: "DuplicateSymbolError",
              severity: "error",
              message: `Duplicate field 'goal' on character '${id}'.`,
              span: bf.name.span,
              related: [{ message: "Previous 'goal' field is here.", span: seenGoalSpan }],
            });
            continue;
          }
          seenGoalSpan = bf.name.span;
          const ev = evaluateStaticLiteral(bf.value, symbols);
          if (!ev || !isAssignable(TYPE_STRING, ev.type)) {
            diagnostics.push({
              code: "TypeMismatchError",
              severity: "error",
              message: `Field 'goal' on character '${id}' expects 'String'.`,
              span: bf.value.span,
            });
          } else {
            goal = ev.value as string;
          }
        } else if (hasOwn(varTypes, fieldName) && hasOwn(traitFieldOrigin, fieldName)) {
          const prevSpan = overriddenVarTraits.get(fieldName);
          if (prevSpan) {
            diagnostics.push({
              code: "DuplicateSymbolError",
              severity: "error",
              message: `Duplicate override for field '${fieldName}' on character '${id}'.`,
              span: bf.name.span,
              related: [{ message: `Previous override for '${fieldName}' is here.`, span: prevSpan }],
            });
            continue;
          }
          overriddenVarTraits.set(fieldName, bf.name.span);
          const ev = evaluateStaticLiteral(bf.value, symbols);
          const expected = getOwn(varTypes, fieldName)!;
          if (!ev) {
            if (
              bf.value.kind === "IdentExpr" &&
              !isEpistemicState(bf.value.name) &&
              !symbols.has(bf.value.name)
            ) {
              diagnostics.push({
                code: "UndefinedSymbolError",
                severity: "error",
                message: `Undefined symbol '${bf.value.name}'.`,
                span: bf.value.span,
              });
            } else {
              diagnostics.push({
                code: "TypeMismatchError",
                severity: "error",
                message: `Value for '${fieldName}' on character '${id}' must be a literal or valid entity reference.`,
                span: bf.value.span,
              });
            }
          } else if (!isExprAssignable(expected, ev.type, bf.value, emptyScope)) {
            diagnostics.push({
              code: "TypeMismatchError",
              severity: "error",
              message: `Cannot assign '${typeToString(ev.type)}' to '${fieldName}' of type '${typeToString(expected)}'.`,
              span: bf.value.span,
            });
          } else {
            setOwn(customValues, fieldName, ev.value);
          }
        } else if (fieldName === "name" || fieldName === "bio") {
          diagnostics.push({
            code: "ImmutableFieldError",
            severity: "error",
            message: `Field '${fieldName}' on character '${id}' belongs directly inside 'character ${id} { ... }', not inside 'state { ... }'.`,
            span: bf.name.span,
            hint: `Move \`${fieldName} = ...\` outside the 'state' block.`,
          });
        } else if (hasOwn(constTypes, fieldName)) {
          diagnostics.push({
            code: "ImmutableFieldError",
            severity: "error",
            message: `Const field '${fieldName}' on character '${id}' must be declared/overridden directly inside 'character ${id} { ... }', not inside 'state { ... }'.`,
            span: bf.name.span,
            hint: `Move \`${fieldName} = ...\` outside the 'state' block.`,
          });
        } else {
          const suggestion = suggestClosest(fieldName, CHARACTER_BUILT_IN_STATE_FIELDS);
          diagnostics.push({
            code: "UnknownFieldError",
            severity: "error",
            message: `Unknown built-in field '${fieldName}' on character '${id}'.`,
            span: bf.name.span,
            hint: suggestion
              ? `Did you mean '${suggestion}'? Or declare a custom mutable field with \`var ${fieldName}: <Type> = <value>\`.`
              : `Declare custom mutable fields inside 'state' with \`var ${fieldName}: <Type> = <value>\`.`,
          });
        }
      }

      if (decl.state.knowledge) {
        const seenKnowledgeFacts = new Map<string, Span>();
        for (const entry of decl.state.knowledge) {
          const prevFactSpan = seenKnowledgeFacts.get(entry.fact.name);
          if (prevFactSpan) {
            diagnostics.push({
              code: "DuplicateSymbolError",
              severity: "error",
              message: `Duplicate fact '${entry.fact.name}' in knowledge map of character '${id}'.`,
              span: entry.fact.span,
              related: [
                {
                  message: `Previous entry for '${entry.fact.name}' is here.`,
                  span: prevFactSpan,
                },
              ],
            });
            continue;
          }
          seenKnowledgeFacts.set(entry.fact.name, entry.fact.span);
          const factSym = symbols.get(entry.fact.name);
          if (!factSym || factSym.kind !== "Fact") {
            diagnostics.push({
              code: factSym ? "TypeMismatchError" : "UndefinedSymbolError",
              severity: "error",
              message: factSym
                ? `Expected '${entry.fact.name}' to be a Fact, got ${factSym.kind}.`
                : `Undefined fact '${entry.fact.name}'.`,
              span: entry.fact.span,
            });
            continue;
          }
          if (!isEpistemicState(entry.state.name)) {
            diagnostics.push({
              code: "TypeMismatchError",
              severity: "error",
              message: `Invalid epistemic state '${entry.state.name}'.`,
              span: entry.state.span,
              hint: `Valid values: ${EPISTEMIC_VALUES.join(", ")}.`,
            });
            continue;
          }
          const factInfo = getOwn(facts, entry.fact.name);
          if (factInfo) {
            if (factInfo.staticTruth !== null) {
              checkEpistemicAgainstTruth(
                factInfo,
                entry.state.name,
                entry.state.span,
                `Character '${id}'`,
              );
            } else {
              let spansForChar = getOwn(initialKnowledgeSpans, id);
              if (!spansForChar) {
                spansForChar = {};
                setOwn(initialKnowledgeSpans, id, spansForChar);
              }
              setOwn(spansForChar, entry.fact.name, entry.state.span);
            }
          }
          setOwn(knowledge, entry.fact.name, entry.state.name);
        }
      }

      for (const v of decl.state.customVars) {
        if (ALL_CHARACTER_BUILT_IN_FIELDS.includes(v.name.name)) {
          diagnostics.push({
            code: "DuplicateSymbolError",
            severity: "error",
            message: `Cannot redeclare built-in field '${v.name.name}' as custom var on character '${id}'.`,
            span: v.name.span,
          });
          continue;
        }
        if (hasOwn(traitFieldOrigin, v.name.name)) {
          const origin = getOwn(traitFieldOrigin, v.name.name)!;
          diagnostics.push({
            code: "TraitConflictError",
            severity: "error",
            message: `Custom var '${v.name.name}' on character '${id}' collides with trait '${origin.traitId}'.`,
            span: v.name.span,
            related: [{ message: `Field '${v.name.name}' declared in trait '${origin.traitId}' here.`, span: origin.span }],
            hint: `To override its initial value, write \`${v.name.name} = <value>\` inside 'state { ... }'.`,
          });
          continue;
        }
        if (hasOwn(constTypes, v.name.name)) {
          diagnostics.push({
            code: "DuplicateSymbolError",
            severity: "error",
            message: `Field '${v.name.name}' already declared as const on character '${id}'.`,
            span: v.name.span,
          });
          continue;
        }
        const checked = checkFieldDecl(v, varTypes, `character '${id}'.state`);
        if (checked) {
          setOwn(varTypes, v.name.name, checked.type);
          setOwn(customValues, v.name.name, checked.value);
        }
      }
    }

    setOwn(characterMeta, id, {
      id,
      name: decl.name?.value ?? id,
      bio: decl.bio?.value ?? "",
      traits: merged.appliedTraits,
      consts: constValues,
    });
    const beliefs: Record<string, Record<string, EpistemicState>> = {};
    if (decl.state?.beliefs) {
      for (const entry of decl.state.beliefs) {
        if (entry.target.name === id) {
          diagnostics.push({
            code: "SelfSourceLearnError",
            severity: "error",
            message: `Character '${id}' cannot declare a 2nd-order belief about themselves.`,
            span: entry.target.span,
          });
          continue;
        }
        const tSym = symbols.get(entry.target.name);
        if (!tSym || tSym.kind !== "Character") {
          diagnostics.push({
            code: tSym ? "TypeMismatchError" : "UndefinedSymbolError",
            severity: "error",
            message: tSym
              ? `Belief target '${entry.target.name}' on character '${id}' must be a Character, got ${tSym.kind}.`
              : `Undefined target character '${entry.target.name}' in beliefs of '${id}'.`,
            span: entry.target.span,
          });
          continue;
        }
        const fSym = symbols.get(entry.fact.name);
        if (!fSym || fSym.kind !== "Fact") {
          diagnostics.push({
            code: fSym ? "TypeMismatchError" : "UndefinedSymbolError",
            severity: "error",
            message: fSym
              ? `Belief fact '${entry.fact.name}' on character '${id}' must be a Fact, got ${fSym.kind}.`
              : `Undefined fact '${entry.fact.name}' in beliefs of '${id}'.`,
            span: entry.fact.span,
          });
          continue;
        }
        if (!isEpistemicState(entry.state.name)) {
          diagnostics.push({
            code: "TypeMismatchError",
            severity: "error",
            message: `Invalid epistemic state '${entry.state.name}' in beliefs of '${id}'.`,
            span: entry.state.span,
            hint: `Valid values: ${EPISTEMIC_VALUES.join(", ")}.`,
          });
          continue;
        }
        let targetMap = getOwn(beliefs, entry.target.name);
        if (!targetMap) {
          targetMap = {};
          setOwn(beliefs, entry.target.name, targetMap);
        }
        setOwn(targetMap, entry.fact.name, entry.state.name);
      }
    }
    setOwn(characterSchemas, id, { constTypes, varTypes });
    setOwn(initialCharacters, id, {
      alive,
      location,
      persona,
      ...(attachedTo !== null ? { attached_to: attachedTo } : {}),
      goal,
      ...(arc.length > 0 ? { arc } : {}),
      knowledge,
      ...(Object.keys(beliefs).length > 0 ? { beliefs } : {}),
      custom: customValues,
    });
    // Record derived-fact knowledge spans from inherited traits not explicitly overridden
    for (const [fId, fSpan] of Object.entries(merged.traitKnowledgeSpans)) {
      const fInfo = getOwn(facts, fId);
      if (fInfo && fInfo.staticTruth === null && !hasOwn(getOwn(initialKnowledgeSpans, id), fId)) {
        let spansForChar = getOwn(initialKnowledgeSpans, id);
        if (!spansForChar) {
          spansForChar = {};
          setOwn(initialKnowledgeSpans, id, spansForChar);
        }
        setOwn(spansForChar, fId, fSpan);
      }
    }
  }

  // Validate initial attached_to cycles & propagate/validate initial host locations
  const reportedAttachCycles = new Set<string>();
  const resolveInitialAttachedLocation = (charId: string): string | null => {
    const visited = new Set<string>();
    const chain: string[] = [];
    let cur: string | null = charId;
    while (cur !== null) {
      if (visited.has(cur)) {
        const start = chain.indexOf(cur);
        const cycle = [...chain.slice(start), cur];
        const key = [...cycle].sort().join("->");
        if (!reportedAttachCycles.has(key)) {
          reportedAttachCycles.add(key);
          diagnostics.push({
            code: "CyclicAttachmentError",
            severity: "error",
            message: `Cyclic character attachment detected: ${cycle.join(" -> ")}.`,
            span: initialAttachedToSpans.get(cur) ?? characterDecls[0]!.span,
            hint: "Characters cannot form an attachment cycle.",
          });
        }
        return null;
      }
      visited.add(cur);
      chain.push(cur);
      const ch: CharacterSnapshot | undefined = getOwn(initialCharacters, cur);
      if (!ch) return null;
      const hostId: string | null = ch.attached_to ?? null;
      if (hostId === null) return ch.location;
      cur = hostId;
    }
    return null;
  };
  for (const [charId, ch] of Object.entries(initialCharacters)) {
    const hostId = ch.attached_to ?? null;
    if (hostId === null) continue;
    const hostLoc = resolveInitialAttachedLocation(charId);
    if (!explicitCharLocation.has(charId)) {
      ch.location = hostLoc;
    } else if (ch.location !== hostLoc) {
      diagnostics.push({
        code: "AttachmentLocationError",
        severity: "error",
        message: `Character '${charId}' starts attached to '${hostId}' (at '${hostLoc ?? "null"}') but declares conflicting location '${ch.location ?? "null"}'.`,
        span: initialAttachedToSpans.get(charId) ?? characterDecls[0]!.span,
        hint: `Remove the explicit 'location' on '${charId}' to inherit '${hostId}'s location, or set both to the same location.`,
      });
    }
  }

  // Initialize common = true static true facts to 'Knows' on every character unless explicitly overridden
  for (const fact of Object.values(facts)) {
    if (!fact.isCommon || fact.isDerived || fact.staticTruth !== true) continue;
    for (const ch of Object.values(initialCharacters)) {
      if (!hasOwn(ch.knowledge, fact.id)) {
        setOwn(ch.knowledge, fact.id, "Knows");
      }
    }
  }

  // Initialize known_by = [Char | Trait, ...] static true facts to 'Knows' unless explicitly overridden
  for (const fact of Object.values(facts)) {
    if (!fact.knownBy || fact.knownBy.length === 0 || fact.isDerived || fact.staticTruth !== true) {
      continue;
    }
    for (const target of fact.knownBy) {
      const sym = symbols.get(target);
      if (sym?.kind === "Character") {
        const ch = getOwn(initialCharacters, sym.name);
        if (ch && !hasOwn(ch.knowledge, fact.id)) {
          setOwn(ch.knowledge, fact.id, "Knows");
        }
      } else if (sym?.kind === "Trait") {
        const members = getOwn(traitMembers, sym.name) ?? [];
        for (const mId of members) {
          const ch = getOwn(initialCharacters, mId);
          if (ch && !hasOwn(ch.knowledge, fact.id)) {
            setOwn(ch.knowledge, fact.id, "Knows");
          }
        }
      }
    }
  }

  // Items
  for (const decl of itemDecls) {
    const merged = mergeEntityTraits("item", decl.id.name, decl.traits);
    const constTypes = merged.constTypes;
    const constValues = merged.constValues;
    const varTypes = merged.varTypes;
    const customValues = merged.customValues;
    const traitFieldOrigin = merged.fieldOrigin;
    const overriddenItemFields = new Map<string, Span>();

    let owner: string | null = null;
    if (decl.owner) {
      const sym = symbols.get(decl.owner.name);
      if (!sym) {
        diagnostics.push({
          code: "UndefinedSymbolError",
          severity: "error",
          message: `Undefined character '${decl.owner.name}' for owner of item '${decl.id.name}'.`,
          span: decl.owner.span,
        });
      } else if (sym.kind !== "Character") {
        diagnostics.push({
          code: "TypeMismatchError",
          severity: "error",
          message: `Item '${decl.id.name}' owner must be a Character or null, got ${sym.kind} '${sym.name}'.`,
          span: decl.owner.span,
        });
      } else {
        owner = sym.name;
      }
    }

    let container: string | null = null;
    if (decl.container) {
      const sym = symbols.get(decl.container.name);
      if (!sym) {
        diagnostics.push({
          code: "UndefinedSymbolError",
          severity: "error",
          message: `Undefined item '${decl.container.name}' for container of item '${decl.id.name}'.`,
          span: decl.container.span,
        });
      } else if (sym.kind !== "Item") {
        diagnostics.push({
          code: "TypeMismatchError",
          severity: "error",
          message: `Item '${decl.id.name}' container must be an Item or null, got ${sym.kind} '${sym.name}'.`,
          span: decl.container.span,
        });
      } else {
        container = sym.name;
      }
    }

    let secret: boolean | string = false;
    if (decl.secret) {
      if (decl.secret.kind === "bool") {
        secret = decl.secret.value;
      } else {
        const factSym = symbols.get(decl.secret.fact.name);
        if (!factSym) {
          diagnostics.push({
            code: "UndefinedSymbolError",
            severity: "error",
            message: `Undefined fact '${decl.secret.fact.name}' for secret of item '${decl.id.name}'.`,
            span: decl.secret.fact.span,
          });
        } else if (factSym.kind !== "Fact") {
          diagnostics.push({
            code: "TypeMismatchError",
            severity: "error",
            message: `Item '${decl.id.name}' secret must be a boolean or Fact, got ${factSym.kind} '${factSym.name}'.`,
            span: decl.secret.fact.span,
          });
        } else {
          const factInfo = getOwn(facts, factSym.name);
          if (factInfo && factInfo.staticTruth === false) {
            diagnostics.push({
              code: "EpistemicError",
              severity: "error",
              message: `Item '${decl.id.name}' secret fact '${factInfo.id}' must have truth = true.`,
              span: decl.secret.fact.span,
              related: [{ message: `Fact '${factInfo.id}' is declared with truth = false here.`, span: factInfo.span }],
            });
          } else {
            secret = factSym.name;
          }
        }
      }
    }

    let location: string | null = null;
    if (decl.owner !== null && decl.container !== null) {
      diagnostics.push({
        code: "ConflictingItemLocationError",
        severity: "error",
        message: `Cannot specify both 'owner' ('${decl.owner.name}') and 'container' ('${decl.container.name}') on item '${decl.id.name}'.`,
        span: decl.containerSpan ?? decl.container.span,
        related: [{ message: `Owner '${decl.owner.name}' is set here.`, span: decl.owner.span }],
        hint: "An item is either held by a character ('owner') or placed inside another item ('container'), not both.",
      });
    } else if (decl.owner !== null && decl.locationSpan !== null) {
      // Travinha #1: forbid manual location when item already starts with a non-null owner
      diagnostics.push({
        code: "ConflictingItemLocationError",
        severity: "error",
        message: `Cannot specify 'location' on item '${decl.id.name}' when 'owner' is set to '${decl.owner.name}'.`,
        span: decl.locationSpan,
        related: [{ message: `Owner '${decl.owner.name}' is set here.`, span: decl.owner.span }],
        hint: "Remove 'location' on owned items; their location automatically follows their owner.",
      });
    } else if (decl.container !== null && decl.locationSpan !== null) {
      diagnostics.push({
        code: "ConflictingItemLocationError",
        severity: "error",
        message: `Cannot specify 'location' on item '${decl.id.name}' when 'container' is set to '${decl.container.name}'.`,
        span: decl.locationSpan,
        related: [{ message: `Container '${decl.container.name}' is set here.`, span: decl.container.span }],
        hint: "Remove 'location' on contained items; their location automatically follows their container.",
      });
    } else if (decl.location !== null) {
      const locSym = symbols.get(decl.location.name);
      if (!locSym) {
        diagnostics.push({
          code: "UndefinedSymbolError",
          severity: "error",
          message: `Undefined location '${decl.location.name}' for item '${decl.id.name}'.`,
          span: decl.location.span,
        });
      } else if (locSym.kind !== "Location") {
        diagnostics.push({
          code: "TypeMismatchError",
          severity: "error",
          message: `Item '${decl.id.name}' location must be a Location or null, got ${locSym.kind} '${locSym.name}'.`,
          span: decl.location.span,
        });
      } else {
        location = locSym.name;
      }
    }

    // Owned items always derive their initial location from their owner
    if (owner !== null) {
      location = getOwn(initialCharacters, owner)?.location ?? null;
    }

    for (const ov of decl.fieldOverrides) {
      const fieldName = ov.name.name;
      const isConst = hasOwn(constTypes, fieldName) && hasOwn(traitFieldOrigin, fieldName);
      const isVar = hasOwn(varTypes, fieldName) && hasOwn(traitFieldOrigin, fieldName);
      if (!isConst && !isVar) {
        diagnostics.push({
          code: "UnknownFieldError",
          severity: "error",
          message: `Unknown field '${fieldName}' on item '${decl.id.name}'.`,
          span: ov.name.span,
          hint: "Valid fields on 'item' are 'owner', 'container', 'location' (only when unowned and uncontained), 'secret', 'name', 'keywords', or fields from applied traits.",
        });
        continue;
      }
      const prevSpan = overriddenItemFields.get(fieldName);
      if (prevSpan) {
        diagnostics.push({
          code: "DuplicateSymbolError",
          severity: "error",
          message: `Duplicate override for field '${fieldName}' on item '${decl.id.name}'.`,
          span: ov.name.span,
          related: [{ message: `Previous override for '${fieldName}' is here.`, span: prevSpan }],
        });
        continue;
      }
      overriddenItemFields.set(fieldName, ov.name.span);
      const expected = isConst ? getOwn(constTypes, fieldName)! : getOwn(varTypes, fieldName)!;
      const ev = evaluateStaticLiteral(ov.value, symbols);
      if (!ev) {
        if (
          ov.value.kind === "IdentExpr" &&
          !isEpistemicState(ov.value.name) &&
          !symbols.has(ov.value.name)
        ) {
          diagnostics.push({
            code: "UndefinedSymbolError",
            severity: "error",
            message: `Undefined symbol '${ov.value.name}'.`,
            span: ov.value.span,
          });
        } else {
          diagnostics.push({
            code: "TypeMismatchError",
            severity: "error",
            message: `Value for '${fieldName}' on item '${decl.id.name}' must be a literal or valid entity reference.`,
            span: ov.value.span,
          });
        }
      } else if (!isExprAssignable(expected, ev.type, ov.value, emptyScope)) {
        diagnostics.push({
          code: "TypeMismatchError",
          severity: "error",
          message: `Cannot assign '${typeToString(ev.type)}' to '${fieldName}' of type '${typeToString(expected)}'.`,
          span: ov.value.span,
        });
      } else if (isConst) {
        setOwn(constValues, fieldName, ev.value);
      } else {
        setOwn(customValues, fieldName, ev.value);
      }
    }

    setOwn(itemMeta, decl.id.name, {
      id: decl.id.name,
      ...(decl.name ? { name: decl.name.value } : {}),
      ...(decl.keywords && decl.keywords.values.length > 0
        ? { keywords: decl.keywords.values }
        : {}),
      traits: merged.appliedTraits,
      consts: constValues,
      secret,
      span: decl.id.span,
    });
    setOwn(itemSchemas, decl.id.name, { constTypes, varTypes });
    setOwn(initialItems, decl.id.name, { owner, container, location, custom: customValues });
  }

  // Detect item container cycles and propagate initial transitive locations
  const itemDeclById = new Map(itemDecls.map((d) => [d.id.name, d]));
  const reportedContainerCycles = new Set<string>();
  const resolveInitialContainerLoc = (itemId: string): string | null => {
    const visited = new Set<string>();
    const chain: string[] = [];
    let cur: string | null = itemId;
    while (cur !== null) {
      if (visited.has(cur)) {
        const cycleStart = chain.indexOf(cur);
        const cyclePath = [...chain.slice(cycleStart), cur];
        const key = [...cyclePath].sort().join("->");
        if (!reportedContainerCycles.has(key)) {
          reportedContainerCycles.add(key);
          const decl = itemDeclById.get(cur);
          diagnostics.push({
            code: "CyclicItemContainerError",
            severity: "error",
            message: `Cyclic item containment detected: ${cyclePath.join(" -> ")}.`,
            span: decl?.containerSpan ?? decl?.span ?? itemDecls[0]!.span,
            hint: "Items cannot contain themselves directly or indirectly.",
          });
        }
        return null;
      }
      visited.add(cur);
      chain.push(cur);
      const it: ItemSnapshot | undefined = getOwn(initialItems, cur);
      if (!it) return null;
      if (it.owner !== null) {
        return getOwn(initialCharacters, it.owner)?.location ?? null;
      }
      if (it.container === null) {
        return it.location;
      }
      cur = it.container;
    }
    return null;
  };
  for (const [itemId, it] of Object.entries(initialItems)) {
    if (it.container !== null) {
      it.location = resolveInitialContainerLoc(itemId);
    }
  }

  // Validate relations
  for (const rd of ctx.relationDecls) {
    const valType = resolveTypeAnnotation(rd.valueType);
    if (!valType) continue;
    if (
      valType.kind !== "Primitive" ||
      (valType.name !== "Int" &&
        valType.name !== "Float" &&
        valType.name !== "Bool" &&
        valType.name !== "String")
    ) {
      diagnostics.push({
        code: "TypeMismatchError",
        severity: "error",
        message: `Relation '${rd.id.name}' type must be Int, Float, Bool, or String (got '${typeToString(valType)}').`,
        span: rd.valueType.span,
      });
      continue;
    }
    const defLit = evaluateStaticLiteral(rd.defaultValue, symbols);
    if (!defLit || !isAssignable(valType, defLit.type)) {
      diagnostics.push({
        code: "TypeMismatchError",
        severity: "error",
        message: `Default value of relation '${rd.id.name}' must be a literal assignable to '${typeToString(valType)}'.`,
        span: rd.defaultValue.span,
      });
      continue;
    }
    setOwn(ctx.relations, rd.id.name, {
      id: rd.id.name,
      valueType: valType,
      defaultValue: defLit.value,
      symmetric: rd.symmetric,
      span: rd.span,
    });
    const relMap: Record<string, RuntimeValue> = {};
    for (const entry of rd.initial) {
      const fromSym = symbols.get(entry.from.name);
      const toSym = symbols.get(entry.to.name);
      if (!fromSym || fromSym.kind !== "Character") {
        diagnostics.push({
          code: fromSym ? "TypeMismatchError" : "UndefinedSymbolError",
          severity: "error",
          message: fromSym
            ? `Relation '${rd.id.name}' source '${entry.from.name}' must be a Character, got ${fromSym.kind}.`
            : `Undefined character '${entry.from.name}' in relation '${rd.id.name}'.`,
          span: entry.from.span,
        });
        continue;
      }
      if (!toSym || toSym.kind !== "Character") {
        diagnostics.push({
          code: toSym ? "TypeMismatchError" : "UndefinedSymbolError",
          severity: "error",
          message: toSym
            ? `Relation '${rd.id.name}' target '${entry.to.name}' must be a Character, got ${toSym.kind}.`
            : `Undefined character '${entry.to.name}' in relation '${rd.id.name}'.`,
          span: entry.to.span,
        });
        continue;
      }
      const lit = evaluateStaticLiteral(entry.value, symbols);
      if (!lit || !isAssignable(valType, lit.type)) {
        diagnostics.push({
          code: "TypeMismatchError",
          severity: "error",
          message: `Initial value of relation '${rd.id.name}(${entry.from.name}, ${entry.to.name})' must be a literal assignable to '${typeToString(valType)}'.`,
          span: entry.value.span,
        });
        continue;
      }
      setOwn(relMap, `${entry.from.name}->${entry.to.name}`, lit.value);
      if (rd.symmetric) {
        setOwn(relMap, `${entry.to.name}->${entry.from.name}`, lit.value);
      }
    }
    setOwn(ctx.initialRelations, rd.id.name, relMap);
  }

  // Validate factions
  for (const fd of ctx.factionDecls) {
    setOwn(ctx.factions, fd.id.name, {
      id: fd.id.name,
      description: fd.description?.value ?? "",
      span: fd.span,
    });
    const members: string[] = [];
    const seen = new Set<string>();
    for (const m of fd.members) {
      const sym = symbols.get(m.name);
      if (!sym || sym.kind !== "Character") {
        diagnostics.push({
          code: sym ? "TypeMismatchError" : "UndefinedSymbolError",
          severity: "error",
          message: sym
            ? `Faction '${fd.id.name}' member '${m.name}' must be a Character, got ${sym.kind}.`
            : `Undefined character '${m.name}' in faction '${fd.id.name}'.`,
          span: m.span,
        });
        continue;
      }
      if (!seen.has(m.name)) {
        seen.add(m.name);
        members.push(m.name);
      }
    }
    members.sort();
    setOwn(ctx.initialFactions, fd.id.name, members);
  }

  // Validate resources
  for (const resd of ctx.resourceDecls) {
    if (resd.defaultValue < resd.minValue) {
      diagnostics.push({
        code: "InsufficientResourceError",
        severity: "error",
        message: `Resource '${resd.id.name}' default (${resd.defaultValue}) cannot be less than min (${resd.minValue}).`,
        span: resd.span,
      });
    }
    setOwn(ctx.resources, resd.id.name, {
      id: resd.id.name,
      defaultValue: resd.defaultValue,
      minValue: resd.minValue,
      span: resd.span,
    });
    const resMap: Record<string, number> = {};
    for (const entry of resd.initial) {
      const sym = symbols.get(entry.owner.name);
      if (!sym || sym.kind !== "Character") {
        diagnostics.push({
          code: sym ? "TypeMismatchError" : "UndefinedSymbolError",
          severity: "error",
          message: sym
            ? `Resource '${resd.id.name}' owner '${entry.owner.name}' must be a Character, got ${sym.kind}.`
            : `Undefined character '${entry.owner.name}' in resource '${resd.id.name}'.`,
          span: entry.owner.span,
        });
        continue;
      }
      if (entry.amount < resd.minValue) {
        diagnostics.push({
          code: "InsufficientResourceError",
          severity: "error",
          message: `Initial amount (${entry.amount}) of resource '${resd.id.name}' for '${entry.owner.name}' is below min (${resd.minValue}).`,
          span: entry.span,
        });
        continue;
      }
      setOwn(resMap, entry.owner.name, entry.amount);
    }
    setOwn(ctx.initialResources, resd.id.name, resMap);
  }
}

export function validatePredicatesFactsAndLaws(
  ctx: CheckerContext,
  exprChecker: ExprChecker,
): void {
  const {
    diagnostics,
    symbols,
    predDecls,
    lawDecls,
    facts,
    personas,
    derivedFactOrder,
    predicates,
    laws,
    lawsById,
    emptyScope,
    emptyNonNull,
    exprTypes,
    resolveTypeAnnotation,
  } = ctx;
  const { inferExprType, unwrapOptional } = exprChecker;

  // --- Pass 2.5: Predicates (signature, body with no prev.*, and cycle detection) ---
  for (const decl of predDecls) {
    const params: PredInfo["params"] = [];
    const seenParams = new Map<string, Span>();
    let paramsValid = true;
    for (const p of decl.params) {
      if (isBuiltInLaw(p.name.name)) {
        diagnostics.push({
          code: "ReservedSymbolError",
          severity: "error",
          message: `Predicate parameter '${p.name.name}' cannot use reserved built-in law name.`,
          span: p.name.span,
        });
        paramsValid = false;
        continue;
      }
      if (isEpistemicState(p.name.name)) {
        diagnostics.push({
          code: "ReservedSymbolError",
          severity: "error",
          message: `Predicate parameter '${p.name.name}' cannot use reserved epistemic state name.`,
          span: p.name.span,
        });
        paramsValid = false;
        continue;
      }
      if (p.name.name === "world") {
        diagnostics.push({
          code: "ReservedSymbolError",
          severity: "error",
          message: `Predicate parameter 'world' cannot shadow reserved keyword 'world'.`,
          span: p.name.span,
        });
        paramsValid = false;
        continue;
      }
      const prevParam = seenParams.get(p.name.name);
      if (prevParam) {
        diagnostics.push({
          code: "DuplicateSymbolError",
          severity: "error",
          message: `Duplicate parameter '${p.name.name}' on predicate '${decl.id.name}'.`,
          span: p.name.span,
          related: [{ message: `Previous parameter '${p.name.name}' is here.`, span: prevParam }],
        });
        paramsValid = false;
        continue;
      }
      const globalSym = symbols.get(p.name.name);
      if (globalSym) {
        diagnostics.push({
          code: "ShadowingError",
          severity: "error",
          message: `Predicate parameter '${p.name.name}' shadows global ${globalSym.kind} '${p.name.name}'.`,
          span: p.name.span,
          related: [{ message: `Global ${globalSym.kind} '${p.name.name}' is declared here.`, span: globalSym.span }],
        });
        paramsValid = false;
        continue;
      }
      const resolvedType = resolveTypeAnnotation(p.typeAnnotation);
      if (!resolvedType) {
        paramsValid = false;
        continue;
      }
      seenParams.set(p.name.name, p.name.span);
      params.push({ name: p.name.name, type: resolvedType, span: p.name.span });
    }
    if (paramsValid) {
      setOwn(predicates, decl.id.name, {
        id: decl.id.name,
        params,
        body: decl.body,
        bodySource: decl.bodySource,
        span: decl.span,
      });
    }
  }

  // Check predicate bodies (after all signatures are registered so forward calls work)
  for (const decl of predDecls) {
    const info = getOwn(predicates, decl.id.name);
    if (!info) continue;
    const paramScope = new Map<string, ScopeEntry>();
    for (const p of info.params) {
      paramScope.set(p.name, { type: p.type, span: p.span });
    }
    // Travinha #2: prevContext = "pred" forbids prev.* inside predicates
    const bodyType = inferExprType(info.body, "pred", paramScope, emptyNonNull);
    if (bodyType && !isAssignable(TYPE_BOOL, bodyType)) {
      diagnostics.push({
        code: "TypeMismatchError",
        severity: "error",
        message: `Predicate '${info.id}' body must evaluate to 'Bool', got '${typeToString(bodyType)}'.`,
        span: info.body.span,
      });
    }
  }

  // Static cycle detection on predicate call graph (3-color DFS)
  const collectPredCalls = (expr: Expr, out: { name: string; span: Span }[]): void => {
    switch (expr.kind) {
      case "CallExpr":
        out.push({ name: expr.callee.name, span: expr.callee.span });
        for (const arg of expr.args) collectPredCalls(arg, out);
        return;
      case "PrevExpr":
        collectPredCalls(expr.target, out);
        return;
      case "MemberExpr":
        collectPredCalls(expr.object, out);
        return;
      case "IndexExpr":
        collectPredCalls(expr.object, out);
        collectPredCalls(expr.index, out);
        return;
      case "UnaryExpr":
        collectPredCalls(expr.operand, out);
        return;
      case "BinaryExpr":
        collectPredCalls(expr.left, out);
        collectPredCalls(expr.right, out);
        return;
      case "QuantifierExpr":
        if (expr.filter) collectPredCalls(expr.filter, out);
        collectPredCalls(expr.body, out);
        return;
      case "CountExpr":
        if (expr.filter) collectPredCalls(expr.filter, out);
        return;
      case "TemporalExpr":
      case "WithinExpr":
        collectPredCalls(expr.expr, out);
        return;
      default:
        return;
    }
  };

  const predColor = new Map<string, 0 | 1 | 2>(); // 0=unvisited, 1=visiting, 2=done
  const reportedCycles = new Set<string>();
  const dfsPred = (predId: string, stack: string[]): void => {
    predColor.set(predId, 1);
    stack.push(predId);
    const info = getOwn(predicates, predId);
    if (info) {
      const calls: { name: string; span: Span }[] = [];
      collectPredCalls(info.body, calls);
      for (const call of calls) {
        if (!hasOwn(predicates, call.name)) continue;
        const cColor = predColor.get(call.name) ?? 0;
        if (cColor === 1) {
          const cycleStart = stack.indexOf(call.name);
          const cyclePath = [...stack.slice(cycleStart), call.name];
          const cycleKey = cyclePath.join("->");
          if (!reportedCycles.has(cycleKey)) {
            reportedCycles.add(cycleKey);
            const targetInfo = getOwn(predicates, call.name)!;
            diagnostics.push({
              code: "CyclicPredicateError",
              severity: "error",
              message: `Recursive or cyclic predicate call detected: ${cyclePath.join(" -> ")}.`,
              span: call.span,
              related: [{ message: `Predicate '${call.name}' is defined here.`, span: targetInfo.span }],
              hint: "Predicates must form an acyclic graph (DAG) to guarantee termination.",
            });
          }
        } else if (cColor === 0) {
          dfsPred(call.name, stack);
        }
      }
    }
    stack.pop();
    predColor.set(predId, 2);
  };
  for (const predId of Object.keys(predicates)) {
    if ((predColor.get(predId) ?? 0) === 0) {
      dfsPred(predId, []);
    }
  }

  // --- Pass 2.6: Derived Facts (type-check without prev.*, cycle detection, topological order) ---
  const allDerivedFactIds = Object.values(facts)
    .filter((f) => f.isDerived)
    .map((f) => f.id);
  const collectFactDeps = (
    expr: Expr,
    visitedPreds: Set<string>,
    out: { name: string; span: Span }[],
    boundFactVars: ReadonlySet<string> = new Set<string>(),
  ): void => {
    const pushAllDerived = (span: Span): void => {
      for (const dfId of allDerivedFactIds) {
        out.push({ name: dfId, span });
      }
    };
    switch (expr.kind) {
      case "MemberExpr": {
        if (expr.property.name === "truth") {
          if (expr.object.kind === "IdentExpr") {
            const sym = symbols.get(expr.object.name);
            if (sym?.kind === "Fact") {
              out.push({ name: sym.name, span: expr.span });
              return;
            }
            if (boundFactVars.has(expr.object.name)) {
              pushAllDerived(expr.span);
              return;
            }
          } else if (
            expr.object.kind === "MemberExpr" &&
            expr.object.property.name === "secret" &&
            expr.object.object.kind === "IdentExpr"
          ) {
            const pSym = symbols.get(expr.object.object.name);
            if (pSym?.kind === "Persona") {
              const pMeta = getOwn(personas, pSym.name);
              if (pMeta) {
                out.push({ name: pMeta.secret, span: expr.span });
                return;
              }
            }
          } else {
            const objType = exprTypes.get(expr.object);
            if (objType && unwrapOptional(objType).kind === "Entity") {
              const ent = unwrapOptional(objType);
              if (ent.kind === "Entity" && ent.name === "Fact") {
                pushAllDerived(expr.span);
              }
            }
          }
        }
        collectFactDeps(expr.object, visitedPreds, out, boundFactVars);
        return;
      }
      case "IndexExpr":
        collectFactDeps(expr.object, visitedPreds, out, boundFactVars);
        if (expr.index.kind === "IdentExpr") {
          const sym = symbols.get(expr.index.name);
          if (sym?.kind === "Fact") {
            out.push({ name: sym.name, span: expr.index.span });
            return;
          }
          if (boundFactVars.has(expr.index.name)) {
            pushAllDerived(expr.index.span);
            return;
          }
        } else {
          const idxType = exprTypes.get(expr.index);
          if (idxType && unwrapOptional(idxType).kind === "Entity") {
            const ent = unwrapOptional(idxType);
            if (ent.kind === "Entity" && ent.name === "Fact") {
              pushAllDerived(expr.index.span);
            }
          }
        }
        collectFactDeps(expr.index, visitedPreds, out, boundFactVars);
        return;
      case "CallExpr": {
        for (const arg of expr.args) {
          if (arg.kind === "IdentExpr") {
            const sym = symbols.get(arg.name);
            if (sym?.kind === "Fact") out.push({ name: sym.name, span: arg.span });
          }
          collectFactDeps(arg, visitedPreds, out, boundFactVars);
        }
        const pred = getOwn(predicates, expr.callee.name);
        if (pred && !visitedPreds.has(pred.id)) {
          visitedPreds.add(pred.id);
          const predFactParams = new Set<string>(boundFactVars);
          for (const p of pred.params) {
            const ut = unwrapOptional(p.type);
            if (ut.kind === "Entity" && ut.name === "Fact") predFactParams.add(p.name);
          }
          collectFactDeps(pred.body, visitedPreds, out, predFactParams);
        }
        return;
      }
      case "PrevExpr":
        collectFactDeps(expr.target, visitedPreds, out, boundFactVars);
        return;
      case "UnaryExpr":
        collectFactDeps(expr.operand, visitedPreds, out, boundFactVars);
        return;
      case "BinaryExpr":
        collectFactDeps(expr.left, visitedPreds, out, boundFactVars);
        collectFactDeps(expr.right, visitedPreds, out, boundFactVars);
        return;
      case "QuantifierExpr": {
        const innerFactVars = new Set<string>(boundFactVars);
        for (const b of expr.bindings) {
          if (b.domain.name === "Fact") innerFactVars.add(b.name.name);
        }
        if (expr.filter) collectFactDeps(expr.filter, visitedPreds, out, innerFactVars);
        collectFactDeps(expr.body, visitedPreds, out, innerFactVars);
        return;
      }
      case "CountExpr": {
        const innerFactVars = new Set<string>(boundFactVars);
        for (const b of expr.bindings) {
          if (b.domain.name === "Fact") innerFactVars.add(b.name.name);
        }
        if (expr.filter) collectFactDeps(expr.filter, visitedPreds, out, innerFactVars);
        return;
      }
      case "TemporalExpr":
      case "WithinExpr":
        collectFactDeps(expr.expr, visitedPreds, out, boundFactVars);
        return;
      default:
        return;
    }
  };

  for (const fact of Object.values(facts)) {
    if (!fact.isDerived) continue;
    const t = inferExprType(fact.truthExpr, "fact", emptyScope, emptyNonNull, "fact_truth");
    if (t && !isAssignable(TYPE_BOOL, t)) {
      diagnostics.push({
        code: "TypeMismatchError",
        severity: "error",
        message: `Fact '${fact.id}' truth expression must evaluate to 'Bool', got '${typeToString(t)}'.`,
        span: fact.truthExpr.span,
      });
    }
  }

  const factColor = new Map<string, 0 | 1 | 2>(); // 0=unvisited, 1=visiting, 2=done
  const reportedFactCycles = new Set<string>();
  const dfsFact = (factId: string, stack: string[]): void => {
    factColor.set(factId, 1);
    stack.push(factId);
    const info = getOwn(facts, factId);
    if (info && info.isDerived) {
      const deps: { name: string; span: Span }[] = [];
      collectFactDeps(info.truthExpr, new Set<string>(), deps);
      for (const dep of deps) {
        const depInfo = getOwn(facts, dep.name);
        if (!depInfo || !depInfo.isDerived) continue;
        const dColor = factColor.get(dep.name) ?? 0;
        if (dColor === 1) {
          const cycleStart = stack.indexOf(dep.name);
          const cyclePath = [...stack.slice(cycleStart), dep.name];
          const cycleKey = cyclePath.join("->");
          if (!reportedFactCycles.has(cycleKey)) {
            reportedFactCycles.add(cycleKey);
            diagnostics.push({
              code: "CyclicFactError",
              severity: "error",
              message: `Cyclic derived fact dependency detected: ${cyclePath.join(" -> ")}.`,
              span: dep.span,
              related: [{ message: `Fact '${dep.name}' is defined here.`, span: depInfo.span }],
              hint: "Derived facts must form an acyclic graph (DAG) so epistemic degradation has a unique topological order.",
            });
          }
        } else if (dColor === 0) {
          dfsFact(dep.name, stack);
        }
      }
    }
    stack.pop();
    factColor.set(factId, 2);
    if (info && info.isDerived) {
      derivedFactOrder.push(factId);
    }
  };
  for (const fact of Object.values(facts)) {
    if (fact.isDerived && (factColor.get(fact.id) ?? 0) === 0) {
      dfsFact(fact.id, []);
    }
  }

  // Laws and Axioms
  for (const decl of lawDecls) {
    const kindLabel = decl.isAxiom ? "Axiom" : "Law";
    if (!decl.rule) {
      diagnostics.push({
        code: "MissingRequiredFieldError",
        severity: "error",
        message: `${kindLabel} '${decl.id.name}' is missing required field 'rule'.`,
        span: decl.span,
        hint: `Add \`rule = <boolean expression>\` inside the ${decl.isAxiom ? "axiom" : "law"} block.`,
      });
      continue;
    }
    const ruleType = inferExprType(
      decl.rule,
      decl.scope === "step" ? "step" : "law",
      emptyScope,
      emptyNonNull,
      decl.scope === "step" ? "none" : "scene_law",
    );
    if (ruleType && !isAssignable(TYPE_BOOL, ruleType)) {
      diagnostics.push({
        code: "TypeMismatchError",
        severity: "error",
        message: `${kindLabel} '${decl.id.name}' rule must evaluate to 'Bool', got '${typeToString(ruleType)}'.`,
        span: decl.rule.span,
      });
    }
    const info: LawInfo = {
      id: decl.id.name,
      isAxiom: decl.isAxiom,
      scope: decl.scope,
      rule: decl.rule,
      ruleSource: decl.ruleSource,
      description: decl.description?.value ?? "",
      span: decl.span,
    };
    laws.push(info);
    setOwn(lawsById, info.id, info);
  }
}
