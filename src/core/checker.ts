import {
  ALLOWABLE_AUDIT_CATEGORIES,
  type CharacterDecl,
  Expr,
  FactDecl,
  FieldDeclNode,
  ItemDecl,
  LawDecl,
  LawScope,
  LocationDecl,
  PersonaDecl,
  PredDecl,
  Program,
  SceneDecl,
  TraitDecl,
  TypeAnnotationNode,
  WorldDecl,
} from "./ast.js";
import type { Diagnostic } from "./diagnostics.js";
import { getOwn, hasOwn, setOwn } from "./safeRecord.js";
import type { Span } from "./span.js";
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
  TYPE_KNOWLEDGE_MAP,
  TYPE_LOCATION,
  TYPE_NULL,
  TYPE_PERSONA,
  TYPE_STRING,
  typeToString,
} from "./types.js";

export type SymbolKind =
  | "Location"
  | "Fact"
  | "Persona"
  | "Character"
  | "Item"
  | "Law"
  | "Trait"
  | "Pred";

export interface SymbolEntry {
  kind: SymbolKind;
  name: string;
  span: Span;
}

export interface TraitInfo {
  id: string;
  target: TraitTarget;
  constTypes: Record<string, KanonType>;
  constDefaults: Record<string, RuntimeValue>;
  varTypes: Record<string, KanonType>;
  varDefaults: Record<string, RuntimeValue>;
  knowledge: Record<string, EpistemicState>;
  knowledgeSpans: Record<string, Span>;
  fieldSpans: Record<string, Span>;
  span: Span;
}

export interface PredInfo {
  id: string;
  params: { name: string; type: KanonType; span: Span }[];
  body: Expr;
  bodySource: string;
  span: Span;
}

export interface CharacterMeta {
  id: string;
  name: string;
  bio: string;
  traits: string[];
  consts: Record<string, RuntimeValue>;
}

export interface CharacterSchema {
  constTypes: Record<string, KanonType>;
  varTypes: Record<string, KanonType>;
}

export interface ItemMeta {
  id: string;
  name?: string;
  keywords?: string[];
  traits: string[];
  consts: Record<string, RuntimeValue>;
  /** false = always visible; true = hidden except to root owner; string = Fact ID whose Knows reveals it */
  secret: boolean | string;
}

export interface ItemSchema {
  constTypes: Record<string, KanonType>;
  varTypes: Record<string, KanonType>;
}

export interface FactInfo {
  id: string;
  isEvent: boolean;
  isDerived: boolean;
  staticTruth: boolean | null;
  truthExpr: Expr;
  truthSource: string;
  description: string;
  initialPublic: boolean;
  isCommon?: boolean;
  knownBy?: string[];
  knownBySpans?: Record<string, Span>;
  keywords?: string[];
  span: Span;
}

export interface PersonaMeta {
  id: string;
  character: string;
  name: string;
  bio: string;
  secret: string;
  span: Span;
}

export interface BuiltInLawMeta {
  id: "PhysicalTransfer" | "NoTelepathicKnowledge";
  ruleSource: string;
  description: string;
}

export const BUILTIN_LAWS: Record<BuiltInLawMeta["id"], BuiltInLawMeta> = {
  PhysicalTransfer: {
    id: "PhysicalTransfer",
    ruleSource:
      "transfer(item, from, to) requires to.alive && (from != null implies same_location(from, to)) && (from == null && item.location != null implies item.location == to.location)",
    description:
      "Physical item transfer requires a living recipient at the same location as the previous owner (living or deceased) or dropped item.",
  },
  NoTelepathicKnowledge: {
    id: "NoTelepathicKnowledge",
    ruleSource:
      "learn(char, fact, state in {Knows, KnowsFalse}) requires fact.public || exists source != char: source.alive && (same_location(char, source) || adjacent(char.location, source.location)) && source.knowledge[fact] == state",
    description:
      "A character cannot gain certain knowledge (Knows / KnowsFalse) unless the fact is public/broadcast or a living source in the same or an adjacent location already holds it.",
  },
};

export function isBuiltInLaw(name: string): name is BuiltInLawMeta["id"] {
  return name === "PhysicalTransfer" || name === "NoTelepathicKnowledge";
}

export interface LawInfo {
  id: string;
  isAxiom: boolean;
  scope: LawScope;
  rule: Expr;
  ruleSource: string;
  description: string;
  span: Span;
}

export interface CharacterSnapshot {
  alive: boolean;
  location: string | null;
  persona: string | null;
  attached_to?: string | null;
  goal: string;
  arc?: string;
  knowledge: Record<string, EpistemicState>;
  custom: Record<string, RuntimeValue>;
}

export interface ItemSnapshot {
  owner: string | null;
  container: string | null;
  location: string | null;
  destroyed?: boolean;
  custom: Record<string, RuntimeValue>;
}

/**
 * Pure-data snapshot at a point in the timeline (no repeated type metadata).
 */
export interface Snapshot {
  sceneName: string;
  world: Record<string, RuntimeValue>;
  characters: Record<string, CharacterSnapshot>;
  items: Record<string, ItemSnapshot>;
  factTruths: Record<string, boolean>;
  publicFacts: Record<string, boolean>;
}

export interface EntityActiveFromScene {
  characters: Record<string, number>;
  items: Record<string, number>;
  facts: Record<string, number>;
  personas: Record<string, number>;
}

export interface CheckedProgram {
  file: string;
  symbols: Map<string, SymbolEntry>;
  locations: string[];
  ephemeralLocations: ReadonlySet<string>;
  locationAdjacency: Record<string, string[]>;
  locationMonitors: Record<string, string[]>;
  facts: Record<string, FactInfo>;
  derivedFactOrder: string[];
  personas: Record<string, PersonaMeta>;
  initialKnowledgeSpans: Record<string, Record<string, Span>>;
  traits: Record<string, TraitInfo>;
  traitMembers: Record<string, string[]>;
  predicates: Record<string, PredInfo>;
  laws: LawInfo[];
  lawsById: Record<string, LawInfo>;
  characterMeta: Record<string, CharacterMeta>;
  characterSchemas: Record<string, CharacterSchema>;
  itemMeta: Record<string, ItemMeta>;
  itemSchemas: Record<string, ItemSchema>;
  worldSchema: Record<string, KanonType>;
  scenes: SceneDecl[];
  initialSnapshot: Snapshot;
  exprTypes?: Map<Expr, KanonType>;
  entityActiveFromScene?: EntityActiveFromScene;
}

export interface CheckResult {
  checked: CheckedProgram;
  diagnostics: Diagnostic[];
}

function levenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  const dp: number[][] = Array.from({ length: m + 1 }, () =>
    new Array<number>(n + 1).fill(0),
  );
  for (let i = 0; i <= m; i++) dp[i]![0] = i;
  for (let j = 0; j <= n; j++) dp[0]![j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[i]![j] = Math.min(
        dp[i - 1]![j]! + 1,
        dp[i]![j - 1]! + 1,
        dp[i - 1]![j - 1]! + cost,
      );
    }
  }
  return dp[m]![n]!;
}

function suggestClosest(name: string, candidates: string[]): string | null {
  let best: string | null = null;
  let bestDist = Infinity;
  for (const c of candidates) {
    const d = levenshtein(name.toLowerCase(), c.toLowerCase());
    if (d < bestDist) {
      bestDist = d;
      best = c;
    }
  }
  return best && bestDist <= 2 ? best : null;
}

function evaluateStaticLiteral(
  expr: Expr,
  symbols: Map<string, SymbolEntry>,
): { value: RuntimeValue; type: KanonType } | null {
  switch (expr.kind) {
    case "BoolLit":
      return { value: expr.value, type: TYPE_BOOL };
    case "IntLit":
      return { value: expr.value, type: TYPE_INT };
    case "FloatLit":
      return { value: expr.value, type: TYPE_FLOAT };
    case "StringLit":
      return { value: expr.value, type: TYPE_STRING };
    case "NullLit":
      return { value: null, type: TYPE_NULL };
    case "UnaryExpr": {
      if (expr.op === "-" && (expr.operand.kind === "IntLit" || expr.operand.kind === "FloatLit")) {
        const neg = -expr.operand.value;
        return {
          value: Object.is(neg, -0) ? 0 : neg,
          type: expr.operand.kind === "IntLit" ? TYPE_INT : TYPE_FLOAT,
        };
      }
      if (expr.op === "!" && expr.operand.kind === "BoolLit") {
        return { value: !expr.operand.value, type: TYPE_BOOL };
      }
      return null;
    }
    case "IdentExpr": {
      if (isEpistemicState(expr.name)) {
        return { value: expr.name, type: TYPE_EPISTEMIC };
      }
      const sym = symbols.get(expr.name);
      if (!sym) return null;
      if (sym.kind === "Location") return { value: sym.name, type: TYPE_LOCATION };
      if (sym.kind === "Character") return { value: sym.name, type: TYPE_CHARACTER };
      if (sym.kind === "Item") return { value: sym.name, type: TYPE_ITEM };
      if (sym.kind === "Fact") return { value: sym.name, type: TYPE_FACT };
      if (sym.kind === "Persona") return { value: sym.name, type: TYPE_PERSONA };
      return null;
    }
    default:
      return null;
  }
}

export function check(program: Program): CheckResult {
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

  // --- Pass 1: Collect symbols ---
  const locationDecls: LocationDecl[] = [];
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

  for (const decl of program.declarations) {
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

  // --- Pass 2: Build schemas, validate types & static invariants ---
  const locations = locationDecls.map((l) => l.id.name);
  const ephemeralLocations = new Set<string>(
    locationDecls.filter((l) => l.isEphemeral).map((l) => l.id.name),
  );
  const locationAdjacency: Record<string, string[]> = {};
  const locationMonitors: Record<string, string[]> = {};
  for (const loc of locations) {
    setOwn(locationAdjacency, loc, []);
    setOwn(locationMonitors, loc, []);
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
  }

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
  const laws: LawInfo[] = [];
  const lawsById: Record<string, LawInfo> = {};

  const initialWorld: Record<string, RuntimeValue> = {};
  const initialCharacters: Record<string, CharacterSnapshot> = {};
  const initialItems: Record<string, ItemSnapshot> = {};

  // Build map of trait targets and declared entity traits early so field initializers & type annotations can reference them
  const traitTargetByName = new Map<string, TraitTarget>();
  for (const td of traitDecls) {
    traitTargetByName.set(td.id.name, td.target);
  }
  const declaredEntityTraits = new Map<string, Set<string>>();
  for (const cd of characterDecls) {
    declaredEntityTraits.set(cd.id.name, new Set(cd.traits.map((t) => t.name)));
  }
  for (const id of itemDecls) {
    declaredEntityTraits.set(id.id.name, new Set(id.traits.map((t) => t.name)));
  }
  const emptyScope = new Map<string, ScopeEntry>();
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
      diagnostics.push({
        code: "MissingRequiredFieldError",
        severity: "error",
        message: `Fact '${decl.id.name}' is missing required field 'truth'.`,
        span: decl.span,
        hint: "Add `truth = true`, `truth = false`, or a boolean expression inside the fact block.",
      });
      continue;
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
    setOwn(characterSchemas, id, { constTypes, varTypes });
    setOwn(initialCharacters, id, {
      alive,
      location,
      persona,
      ...(attachedTo !== null ? { attached_to: attachedTo } : {}),
      goal,
      ...(arc.length > 0 ? { arc } : {}),
      knowledge,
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

  // Expression type checker
  const exprTypes = new Map<Expr, KanonType>();
  type ScopeEntry = { type: KanonType; span: Span };
  type PrevContext = "none" | "law" | "inside_prev" | "pred" | "step" | "fact";

  const unwrapOptional = (t: KanonType): KanonType =>
    t.kind === "Optional" ? unwrapOptional(t.inner) : t;

  const isTraitCompatibleWithEntity = (t: KanonType, e: KanonType): boolean => {
    if (t.kind !== "Trait") return false;
    if (e.kind === "Entity") {
      if (t.target === "any") return e.name === "Character" || e.name === "Item";
      return (
        (t.target === "character" && e.name === "Character") ||
        (t.target === "item" && e.name === "Item")
      );
    }
    if (e.kind === "Trait") {
      if (t.name === e.name) return true;
      if (t.target === "any" || e.target === "any") return true;
      return t.target === e.target;
    }
    return false;
  };

  const areComparable = (left: KanonType, right: KanonType): boolean => {
    if (left.kind === "Null" && right.kind === "Null") return true;
    if (left.kind === "Null") return right.kind === "Optional";
    if (right.kind === "Null") return left.kind === "Optional";
    const uLeft = unwrapOptional(left);
    const uRight = unwrapOptional(right);
    if (isTraitCompatibleWithEntity(uLeft, uRight) || isTraitCompatibleWithEntity(uRight, uLeft)) {
      return true;
    }
    return isAssignable(uLeft, uRight) || isAssignable(uRight, uLeft);
  };

  const extractPathKey = (expr: Expr): string | null => {
    switch (expr.kind) {
      case "IdentExpr":
        return expr.name;
      case "PrevExpr": {
        const inner = extractPathKey(expr.target);
        return inner ? `prev.${inner}` : null;
      }
      case "MemberExpr": {
        if (expr.optional) return null;
        const obj = extractPathKey(expr.object);
        return obj ? `${obj}.${expr.property.name}` : null;
      }
      case "IndexExpr": {
        const obj = extractPathKey(expr.object);
        const idx = extractPathKey(expr.index);
        return obj && idx ? `${obj}[${idx}]` : null;
      }
      default:
        return null;
    }
  };

  const unionSets = (a: ReadonlySet<string>, b: ReadonlySet<string>): Set<string> => {
    const out = new Set<string>(a);
    for (const v of b) out.add(v);
    return out;
  };

  const intersectSets = (a: ReadonlySet<string>, b: ReadonlySet<string>): Set<string> => {
    const out = new Set<string>();
    for (const v of a) {
      if (b.has(v)) out.add(v);
    }
    return out;
  };

  interface NullFacts {
    nonNullWhenTrue: Set<string>;
    nonNullWhenFalse: Set<string>;
  }

  const EMPTY_NULL_FACTS = (): NullFacts => ({
    nonNullWhenTrue: new Set<string>(),
    nonNullWhenFalse: new Set<string>(),
  });

  const extractNullFacts = (expr: Expr): NullFacts => {
    switch (expr.kind) {
      case "UnaryExpr":
        if (expr.op === "!") {
          const inner = extractNullFacts(expr.operand);
          return {
            nonNullWhenTrue: inner.nonNullWhenFalse,
            nonNullWhenFalse: inner.nonNullWhenTrue,
          };
        }
        return EMPTY_NULL_FACTS();
      case "BinaryExpr": {
        if (expr.op === "!=" || expr.op === "==") {
          let path: string | null = null;
          if (expr.right.kind === "NullLit") {
            path = extractPathKey(expr.left);
          } else if (expr.left.kind === "NullLit") {
            path = extractPathKey(expr.right);
          }
          if (!path) return EMPTY_NULL_FACTS();
          const set = new Set<string>([path]);
          return expr.op === "!="
            ? { nonNullWhenTrue: set, nonNullWhenFalse: new Set<string>() }
            : { nonNullWhenTrue: new Set<string>(), nonNullWhenFalse: set };
        }
        if (expr.op === "&&") {
          const l = extractNullFacts(expr.left);
          const r = extractNullFacts(expr.right);
          return {
            nonNullWhenTrue: unionSets(l.nonNullWhenTrue, r.nonNullWhenTrue),
            nonNullWhenFalse: intersectSets(l.nonNullWhenFalse, r.nonNullWhenFalse),
          };
        }
        if (expr.op === "||") {
          const l = extractNullFacts(expr.left);
          const r = extractNullFacts(expr.right);
          return {
            nonNullWhenTrue: intersectSets(l.nonNullWhenTrue, r.nonNullWhenTrue),
            nonNullWhenFalse: unionSets(l.nonNullWhenFalse, r.nonNullWhenFalse),
          };
        }
        if (expr.op === "implies") {
          // A implies B  ===  !A || B
          const l = extractNullFacts(expr.left);
          const r = extractNullFacts(expr.right);
          return {
            nonNullWhenTrue: intersectSets(l.nonNullWhenFalse, r.nonNullWhenTrue),
            nonNullWhenFalse: unionSets(l.nonNullWhenTrue, r.nonNullWhenFalse),
          };
        }
        return EMPTY_NULL_FACTS();
      }
      default:
        return EMPTY_NULL_FACTS();
    }
  };

  const resolvePropertyType = (
    objExpr: Expr,
    objType: KanonType,
    propIdent: { name: string; span: Span },
    scope: ReadonlyMap<string, ScopeEntry>,
  ): KanonType | null => {
    const prop = propIdent.name;
    const isConcreteGlobal =
      objExpr.kind === "IdentExpr" && !scope.has(objExpr.name);

    if (objType.kind === "Entity") {
      if (objType.name === "Character") {
        if (prop === "alive") return TYPE_BOOL;
        if (prop === "location") return optionalType(TYPE_LOCATION);
        if (prop === "persona") return optionalType(TYPE_PERSONA);
        if (prop === "attached_to") return optionalType(TYPE_CHARACTER);
        if (prop === "knowledge") return TYPE_KNOWLEDGE_MAP;
        if (prop === "name" || prop === "bio" || prop === "arc" || prop === "goal") return TYPE_STRING;
        if (isConcreteGlobal) {
          const sym = symbols.get(objExpr.name);
          if (sym?.kind === "Character") {
            const schema = getOwn(characterSchemas, sym.name);
            const constT = getOwn(schema?.constTypes, prop);
            if (constT) return constT;
            const varT = getOwn(schema?.varTypes, prop);
            if (varT) return varT;
            const candidates = [
              "alive",
              "location",
              "persona",
              "attached_to",
              "arc",
              "goal",
              "knowledge",
              "name",
              "bio",
              ...Object.keys(schema?.constTypes ?? {}),
              ...Object.keys(schema?.varTypes ?? {}),
            ];
            const suggestion = suggestClosest(prop, candidates);
            diagnostics.push({
              code: "UnknownFieldError",
              severity: "error",
              message: `Unknown field '${prop}' on character '${sym.name}'.`,
              span: propIdent.span,
              ...(suggestion ? { hint: `Did you mean '${suggestion}'?` } : {}),
            });
            return null;
          }
        }
        const suggestion = suggestClosest(prop, ["alive", "location", "persona", "arc", "goal", "knowledge", "name", "bio"]);
        diagnostics.push({
          code: "UnknownFieldError",
          severity: "error",
          message: `Unknown field '${prop}' on type 'Character'.`,
          span: propIdent.span,
          hint: suggestion
            ? `Did you mean '${suggestion}'?`
            : `To access custom field '${prop}' uniformly, declare a 'trait' and quantify over it.`,
        });
        return null;
      }

      if (objType.name === "Item") {
        if (prop === "owner") return optionalType(TYPE_CHARACTER);
        if (prop === "container") return optionalType(TYPE_ITEM);
        if (prop === "location") return optionalType(TYPE_LOCATION);
        if (prop === "destroyed") return TYPE_BOOL;
        if (prop === "name") return TYPE_STRING;
        if (isConcreteGlobal) {
          const sym = symbols.get(objExpr.name);
          if (sym?.kind === "Item") {
            const schema = getOwn(itemSchemas, sym.name);
            const constT = getOwn(schema?.constTypes, prop);
            if (constT) return constT;
            const varT = getOwn(schema?.varTypes, prop);
            if (varT) return varT;
            const candidates = [
              "owner",
              "container",
              "location",
              "destroyed",
              "name",
              ...Object.keys(schema?.constTypes ?? {}),
              ...Object.keys(schema?.varTypes ?? {}),
            ];
            const suggestion = suggestClosest(prop, candidates);
            diagnostics.push({
              code: "UnknownFieldError",
              severity: "error",
              message: `Unknown field '${prop}' on item '${sym.name}'.`,
              span: propIdent.span,
              hint: suggestion
                ? `Did you mean '${suggestion}'?`
                : "Valid built-in fields on 'item' are 'owner', 'container', and 'location', plus fields from applied traits.",
            });
            return null;
          }
        }
        const suggestion = suggestClosest(prop, ["owner", "container", "location"]);
        diagnostics.push({
          code: "UnknownFieldError",
          severity: "error",
          message: `Unknown field '${prop}' on type 'Item'.`,
          span: propIdent.span,
          hint: suggestion
            ? `Did you mean '${suggestion}'?`
            : `To access custom field '${prop}' uniformly, declare a 'trait' and quantify over it.`,
        });
        return null;
      }

      if (objType.name === "Fact") {
        if (prop === "truth") return TYPE_BOOL;
        if (prop === "public") return TYPE_BOOL;
        if (prop === "description") return TYPE_STRING;
        diagnostics.push({
          code: "UnknownFieldError",
          severity: "error",
          message: `Unknown field '${prop}' on type 'Fact'.`,
          span: propIdent.span,
        });
        return null;
      }

      if (objType.name === "Persona") {
        if (prop === "character") return TYPE_CHARACTER;
        if (prop === "active") return TYPE_BOOL;
        if (prop === "secret") return TYPE_FACT;
        if (prop === "name" || prop === "bio") return TYPE_STRING;
        if (prop === "alive") return TYPE_BOOL;
        if (prop === "location") return optionalType(TYPE_LOCATION);
        diagnostics.push({
          code: "UnknownFieldError",
          severity: "error",
          message: `Unknown field '${prop}' on type 'Persona'.`,
          span: propIdent.span,
          hint: "Valid fields on 'Persona': character, active, secret, name, bio, alive, location.",
        });
        return null;
      }
    }

    if (objType.kind === "Trait") {
      if (objType.target === "character") {
        if (prop === "alive") return TYPE_BOOL;
        if (prop === "location") return optionalType(TYPE_LOCATION);
        if (prop === "persona") return optionalType(TYPE_PERSONA);
        if (prop === "attached_to") return optionalType(TYPE_CHARACTER);
        if (prop === "knowledge") return TYPE_KNOWLEDGE_MAP;
        if (prop === "name" || prop === "bio" || prop === "arc" || prop === "goal") return TYPE_STRING;
      } else if (objType.target === "item") {
        if (prop === "owner") return optionalType(TYPE_CHARACTER);
        if (prop === "container") return optionalType(TYPE_ITEM);
        if (prop === "location") return optionalType(TYPE_LOCATION);
        if (prop === "destroyed") return TYPE_BOOL;
        if (prop === "name") return TYPE_STRING;
      } else if (objType.target === "any") {
        if (prop === "location") return optionalType(TYPE_LOCATION);
      }
      const tr = getOwn(traits, objType.name);
      if (tr) {
        const constT = getOwn(tr.constTypes, prop);
        if (constT) return constT;
        const varT = getOwn(tr.varTypes, prop);
        if (varT) return varT;
      }
      diagnostics.push({
        code: "UnknownFieldError",
        severity: "error",
        message: `Unknown field '${prop}' on trait '${objType.name}'.`,
        span: propIdent.span,
      });
      return null;
    }

    diagnostics.push({
      code: "TypeMismatchError",
      severity: "error",
      message: `Type '${typeToString(objType)}' does not have field '${prop}'.`,
      span: propIdent.span,
    });
    return null;
  };

  const resolveQuantifierDomain = (domainName: string, span: Span): KanonType | null => {
    switch (domainName) {
      case "Character":
        return TYPE_CHARACTER;
      case "Item":
        return TYPE_ITEM;
      case "Location":
        return TYPE_LOCATION;
      case "Fact":
        return TYPE_FACT;
      case "Persona":
        return TYPE_PERSONA;
      default: {
        const sym = symbols.get(domainName);
        if (!sym) {
          diagnostics.push({
            code: "UndefinedSymbolError",
            severity: "error",
            message: `Undefined quantifier domain '${domainName}'.`,
            span,
            hint: "Valid domains: Character, Item, Location, Fact, Persona, or a declared trait.",
          });
          return null;
        }
        if (sym.kind !== "Trait") {
          diagnostics.push({
            code: "TypeMismatchError",
            severity: "error",
            message: `Cannot quantify over ${sym.kind} '${domainName}'.`,
            span,
            hint: "Valid domains: Character, Item, Location, Fact, Persona, or a declared trait.",
          });
          return null;
        }
        const tr = getOwn(traits, domainName);
        return tr ? traitType(tr.id, tr.target) : null;
      }
    }
  };

  const entityHasTrait = (entityName: string, traitName: string): boolean => {
    const charM = getOwn(characterMeta, entityName);
    if (charM) return charM.traits.includes(traitName);
    const itemM = getOwn(itemMeta, entityName);
    if (itemM) return itemM.traits.includes(traitName);
    return false;
  };

  const checkBindingName = (
    name: string,
    span: Span,
    activeScope: ReadonlyMap<string, ScopeEntry>,
    label: string,
  ): boolean => {
    if (isBuiltInLaw(name)) {
      diagnostics.push({
        code: "ReservedSymbolError",
        severity: "error",
        message: `${label} '${name}' cannot use reserved built-in law name.`,
        span,
        hint: "Choose a different name; built-in laws are PhysicalTransfer and NoTelepathicKnowledge.",
      });
      return false;
    }
    if (isEpistemicState(name)) {
      diagnostics.push({
        code: "ReservedSymbolError",
        severity: "error",
        message: `${label} '${name}' cannot use reserved epistemic state name.`,
        span,
      });
      return false;
    }
    if (name === "world") {
      diagnostics.push({
        code: "ReservedSymbolError",
        severity: "error",
        message: `${label} '${name}' cannot shadow reserved keyword 'world'.`,
        span,
      });
      return false;
    }
    const outer = activeScope.get(name);
    if (outer) {
      diagnostics.push({
        code: "ShadowingError",
        severity: "error",
        message: `${label} '${name}' shadows an outer or duplicate binding.`,
        span,
        related: [{ message: `Previous binding '${name}' is here.`, span: outer.span }],
      });
      return false;
    }
    const globalSym = symbols.get(name);
    if (globalSym) {
      diagnostics.push({
        code: "ShadowingError",
        severity: "error",
        message: `${label} '${name}' shadows global ${globalSym.kind} '${name}'.`,
        span,
        related: [{ message: `Global ${globalSym.kind} '${name}' is declared here.`, span: globalSym.span }],
      });
      return false;
    }
    return true;
  };

  const emptyNonNull = new Set<string>();

  type TemporalContext = "none" | "scene_law" | "requires" | "fact_truth" | "inside_temporal";

  const MAX_EXPR_DEPTH = 512;

  const maybeNarrowType = (
    expr: Expr,
    rawType: KanonType,
    prevContext: PrevContext,
    nonNullPaths: ReadonlySet<string>,
  ): KanonType => {
    if (rawType.kind !== "Optional") return rawType;
    const rawPathKey = extractPathKey(expr);
    if (rawPathKey === null) return rawType;
    const pathKey = prevContext === "inside_prev" ? `prev.${rawPathKey}` : rawPathKey;
    return nonNullPaths.has(pathKey) ? unwrapOptional(rawType) : rawType;
  };

  const inferExprType = (
    expr: Expr,
    prevContext: PrevContext,
    scope: ReadonlyMap<string, ScopeEntry> = emptyScope,
    nonNullPaths: ReadonlySet<string> = emptyNonNull,
    temporalContext: TemporalContext = "none",
    depth = 0,
    skipNarrow = false,
  ): KanonType | null => {
    if (depth > MAX_EXPR_DEPTH) {
      diagnostics.push({
        code: "TypeMismatchError",
        severity: "error",
        message: `Expression nesting depth exceeded maximum limit (${MAX_EXPR_DEPTH}).`,
        span: expr.span,
        hint: "Simplify or extract parts of this expression into a 'pred' helper.",
      });
      return null;
    }
    const record = (t: KanonType | null): KanonType | null => {
      if (t !== null) {
        const finalType = skipNarrow ? t : maybeNarrowType(expr, t, prevContext, nonNullPaths);
        exprTypes.set(expr, finalType);
        return finalType;
      }
      return null;
    };
    switch (expr.kind) {
      case "BoolLit":
        return record(TYPE_BOOL);
      case "IntLit":
        return record(TYPE_INT);
      case "FloatLit":
        return record(TYPE_FLOAT);
      case "StringLit":
        return record(TYPE_STRING);
      case "NullLit":
        return record(TYPE_NULL);
      case "IdentExpr": {
        const bound = scope.get(expr.name);
        if (bound) {
          return record(bound.type);
        }
        if (expr.name === "world") {
          diagnostics.push({
            code: "TypeMismatchError",
            severity: "error",
            message: "'world' cannot be used as a standalone value; access a field like 'world.<var>'.",
            span: expr.span,
          });
          return null;
        }
        if (isEpistemicState(expr.name)) {
          return record(TYPE_EPISTEMIC);
        }
        const sym = symbols.get(expr.name);
        if (!sym) {
          diagnostics.push({
            code: "UndefinedSymbolError",
            severity: "error",
            message: `Undefined symbol '${expr.name}'.`,
            span: expr.span,
          });
          return null;
        }
        switch (sym.kind) {
          case "Location":
            return record(TYPE_LOCATION);
          case "Character":
            return record(TYPE_CHARACTER);
          case "Item":
            return record(TYPE_ITEM);
          case "Fact":
            return record(TYPE_FACT);
          case "Persona":
            return record(TYPE_PERSONA);
          case "Law":
            diagnostics.push({
              code: "TypeMismatchError",
              severity: "error",
              message: `Law '${sym.name}' cannot be used inside an expression.`,
              span: expr.span,
            });
            return null;
          case "Trait":
            diagnostics.push({
              code: "TypeMismatchError",
              severity: "error",
              message: `Trait '${sym.name}' cannot be used as a standalone value.`,
              span: expr.span,
            });
            return null;
          case "Pred":
            diagnostics.push({
              code: "TypeMismatchError",
              severity: "error",
              message: `Predicate '${sym.name}' must be called with arguments (e.g. '${sym.name}(...)').`,
              span: expr.span,
            });
            return null;
        }
      }
      case "PrevExpr": {
        if (temporalContext === "inside_temporal") {
          diagnostics.push({
            code: "TemporalContextError",
            severity: "error",
            message: "'prev.*' is not allowed inside temporal operators (once/eventually/within).",
            span: expr.span,
            hint: "Evaluate the state condition inside the temporal operator without 'prev.*'.",
          });
          return null;
        }
        if (prevContext === "fact") {
          diagnostics.push({
            code: "PrevOutsideLawError",
            severity: "error",
            message: "'prev.*' is not allowed inside a derived 'fact' truth expression.",
            span: expr.span,
            hint: "Facts describe truth at a single instant; use a 'law' with 'on scene' or 'on step' for transitions.",
          });
          return null;
        }
        if (prevContext === "pred") {
          diagnostics.push({
            code: "PrevOutsideLawError",
            severity: "error",
            message: "'prev.*' is not allowed inside a 'pred' definition.",
            span: expr.span,
            hint: "Predicates must be pure over a single state snapshot so they can be reused anywhere.",
          });
          return null;
        }
        if (prevContext === "none") {
          diagnostics.push({
            code: "PrevOutsideLawError",
            severity: "error",
            message: "'prev.*' is only allowed inside a 'law' rule expression.",
            span: expr.span,
            hint: "Move this transition condition into a `law { rule = ... }` block.",
          });
          return null;
        }
        if (prevContext === "inside_prev") {
          diagnostics.push({
            code: "PrevOutsideLawError",
            severity: "error",
            message: "Nested 'prev.*' inside another 'prev.*' expression is not allowed.",
            span: expr.span,
            hint: "'prev.*' only accesses values from the previous scene snapshot.",
          });
          return null;
        }
        if (expr.target.kind === "IdentExpr") {
          diagnostics.push({
            code: "TypeMismatchError",
            severity: "error",
            message: `'prev.${expr.target.name}' must access a field (e.g. 'prev.world.x' or 'prev.Alice.alive').`,
            span: expr.span,
          });
          return null;
        }
        return record(
          inferExprType(expr.target, "inside_prev", scope, nonNullPaths, temporalContext, depth + 1, skipNarrow),
        );
      }
      case "MemberExpr": {
        const prop = expr.property.name;
        if (expr.object.kind === "IdentExpr" && expr.object.name === "world" && !scope.has("world")) {
          if (expr.optional) {
            diagnostics.push({
              code: "TypeMismatchError",
              severity: "error",
              message: "Cannot use '?.' on 'world'.",
              span: expr.span,
            });
            return null;
          }
          const t = getOwn(worldSchema, prop);
          if (!t) {
            const suggestion = suggestClosest(prop, Object.keys(worldSchema));
            diagnostics.push({
              code: "UnknownFieldError",
              severity: "error",
              message: `Unknown field '${prop}' on 'world'.`,
              span: expr.property.span,
              ...(suggestion ? { hint: `Did you mean '${suggestion}'?` } : {}),
            });
            return null;
          }
          return record(t);
        }

        const rawObjType = inferExprType(
          expr.object,
          prevContext,
          scope,
          nonNullPaths,
          temporalContext,
          depth + 1,
          true,
        );
        if (!rawObjType) return null;

        if (rawObjType.kind === "Null") {
          diagnostics.push({
            code: "NullableAccessError",
            severity: "error",
            message: `Cannot access property '${prop}' on 'null'.`,
            span: expr.span,
          });
          return null;
        }

        if (rawObjType.kind === "Optional") {
          const rawPathKey = extractPathKey(expr.object);
          const pathKey =
            rawPathKey !== null
              ? prevContext === "inside_prev"
                ? `prev.${rawPathKey}`
                : rawPathKey
              : null;
          const isNarrowed = pathKey !== null && nonNullPaths.has(pathKey);
          if (expr.optional) {
            const propType = resolvePropertyType(
              expr.object,
              unwrapOptional(rawObjType),
              expr.property,
              scope,
            );
            return propType ? record(optionalType(propType)) : null;
          }
          if (!isNarrowed) {
            const displayPath = pathKey ?? "this expression";
            diagnostics.push({
              code: "NullableAccessError",
              severity: "error",
              message: `Cannot access property '${prop}' on nullable type '${typeToString(rawObjType)}' without a null check.`,
              span: expr.span,
              hint: pathKey
                ? `Guard this access with '${pathKey} != null implies ...' / '${pathKey} != null && ...', or use optional chaining '${pathKey}?.${prop}'.`
                : `Guard ${displayPath} against null or use optional chaining '?.${prop}'.`,
            });
            return null;
          }
          const propType = resolvePropertyType(
            expr.object,
            unwrapOptional(rawObjType),
            expr.property,
            scope,
          );
          return record(propType);
        }

        if (expr.optional) {
          diagnostics.push({
            code: "TypeMismatchError",
            severity: "error",
            message: `Cannot use '?.' on non-nullable type '${typeToString(rawObjType)}'.`,
            span: expr.span,
            hint: `Use '.${prop}' instead of '?.${prop}'.`,
          });
          return null;
        }

        const propType = resolvePropertyType(expr.object, rawObjType, expr.property, scope);
        return record(propType);
      }
      case "IndexExpr": {
        const objType = inferExprType(expr.object, prevContext, scope, nonNullPaths, temporalContext, depth + 1);
        const idxType = inferExprType(expr.index, prevContext, scope, nonNullPaths, temporalContext, depth + 1);
        if (!objType || !idxType) return null;
        if (objType.kind === "Optional") {
          diagnostics.push({
            code: "NullableAccessError",
            severity: "error",
            message: `Cannot index nullable type '${typeToString(objType)}' without a null check.`,
            span: expr.object.span,
            hint: "Guard the owner with '<obj> != null implies <obj>.knowledge[<Fact>] ...' instead of indexing through '?.knowledge'.",
          });
          return null;
        }
        if (objType.kind !== "Map") {
          diagnostics.push({
            code: "TypeMismatchError",
            severity: "error",
            message: `Type '${typeToString(objType)}' is not indexable.`,
            span: expr.object.span,
          });
          return null;
        }
        if (!isAssignable(TYPE_FACT, idxType)) {
          diagnostics.push({
            code: "TypeMismatchError",
            severity: "error",
            message: `Knowledge map index must be a Fact, got '${typeToString(idxType)}'.`,
            span: expr.index.span,
          });
          return null;
        }
        return record(TYPE_EPISTEMIC);
      }
      case "CallExpr": {
        if (expr.callee.name === "adjacent") {
          if (expr.args.length !== 2) {
            diagnostics.push({
              code: "TypeMismatchError",
              severity: "error",
              message: `Built-in predicate 'adjacent' expects 2 argument(s), got ${expr.args.length}.`,
              span: expr.span,
            });
            for (const arg of expr.args) inferExprType(arg, prevContext, scope, nonNullPaths, temporalContext, depth + 1);
            return record(TYPE_BOOL);
          }
          for (const argExpr of expr.args) {
            const argType = inferExprType(argExpr, prevContext, scope, nonNullPaths, temporalContext, depth + 1);
            if (argType && !isAssignable(optionalType(TYPE_LOCATION), argType)) {
              diagnostics.push({
                code: "TypeMismatchError",
                severity: "error",
                message: `Built-in predicate 'adjacent' expects 'Location?', got '${typeToString(argType)}'.`,
                span: argExpr.span,
              });
            }
          }
          return record(TYPE_BOOL);
        }
        const sym = symbols.get(expr.callee.name);
        if (!sym) {
          diagnostics.push({
            code: "UndefinedSymbolError",
            severity: "error",
            message: `Undefined predicate '${expr.callee.name}'.`,
            span: expr.callee.span,
          });
          for (const arg of expr.args) inferExprType(arg, prevContext, scope, nonNullPaths, temporalContext, depth + 1);
          return null;
        }
        if (sym.kind !== "Pred") {
          diagnostics.push({
            code: "TypeMismatchError",
            severity: "error",
            message: `'${sym.name}' is a ${sym.kind}, not a predicate, and cannot be called.`,
            span: expr.callee.span,
          });
          for (const arg of expr.args) inferExprType(arg, prevContext, scope, nonNullPaths, temporalContext, depth + 1);
          return null;
        }
        const predInfo = getOwn(predicates, sym.name);
        if (!predInfo) {
          // Predicate failed to build cleanly; infer args so errors inside args are still reported
          for (const arg of expr.args) inferExprType(arg, prevContext, scope, nonNullPaths, temporalContext, depth + 1);
          return null;
        }
        if (expr.args.length !== predInfo.params.length) {
          diagnostics.push({
            code: "TypeMismatchError",
            severity: "error",
            message: `Predicate '${predInfo.id}' expects ${predInfo.params.length} argument(s), got ${expr.args.length}.`,
            span: expr.span,
            related: [{ message: `Predicate '${predInfo.id}' is defined here.`, span: predInfo.span }],
          });
          for (const arg of expr.args) inferExprType(arg, prevContext, scope, nonNullPaths, temporalContext, depth + 1);
          return record(TYPE_BOOL);
        }
        for (let i = 0; i < expr.args.length; i++) {
          const argExpr = expr.args[i]!;
          const param = predInfo.params[i]!;
          const argType = inferExprType(argExpr, prevContext, scope, nonNullPaths, temporalContext, depth + 1);
          if (!argType) continue;

          const ok = isExprAssignable(param.type, argType, argExpr, scope);
          if (!ok) {
            diagnostics.push({
              code: "TypeMismatchError",
              severity: "error",
              message: `Argument '${param.name}' of predicate '${predInfo.id}' expects '${typeToString(param.type)}', got '${typeToString(argType)}'.`,
              span: argExpr.span,
            });
          }
        }
        return record(TYPE_BOOL);
      }
      case "QuantifierExpr": {
        const innerScope = new Map<string, ScopeEntry>(scope);
        for (const b of expr.bindings) {
          const domainType = resolveQuantifierDomain(b.domain.name, b.domain.span);
          const nameOk = checkBindingName(b.name.name, b.name.span, innerScope, "Quantifier variable");
          if (nameOk && domainType) {
            innerScope.set(b.name.name, { type: domainType, span: b.name.span });
          }
        }
        let bodyNonNull = nonNullPaths;
        if (expr.filter) {
          const filterType = inferExprType(expr.filter, prevContext, innerScope, nonNullPaths, temporalContext, depth + 1);
          if (filterType && !isAssignable(TYPE_BOOL, filterType)) {
            diagnostics.push({
              code: "TypeMismatchError",
              severity: "error",
              message: `'where' filter in '${expr.quantifier}' must evaluate to 'Bool', got '${typeToString(filterType)}'.`,
              span: expr.filter.span,
            });
          }
          const factsFromFilter = extractNullFacts(expr.filter);
          if (factsFromFilter.nonNullWhenTrue.size > 0) {
            bodyNonNull = unionSets(nonNullPaths, factsFromFilter.nonNullWhenTrue);
          }
        }
        const bodyType = inferExprType(expr.body, prevContext, innerScope, bodyNonNull, temporalContext, depth + 1);
        if (bodyType && !isAssignable(TYPE_BOOL, bodyType)) {
          diagnostics.push({
            code: "TypeMismatchError",
            severity: "error",
            message: `Body of '${expr.quantifier}' must evaluate to 'Bool', got '${typeToString(bodyType)}'.`,
            span: expr.body.span,
          });
        }
        return record(TYPE_BOOL);
      }
      case "CountExpr": {
        const innerScope = new Map<string, ScopeEntry>(scope);
        for (const b of expr.bindings) {
          const domainType = resolveQuantifierDomain(b.domain.name, b.domain.span);
          const nameOk = checkBindingName(b.name.name, b.name.span, innerScope, "Quantifier variable");
          if (nameOk && domainType) {
            innerScope.set(b.name.name, { type: domainType, span: b.name.span });
          }
        }
        if (expr.filter) {
          const filterType = inferExprType(expr.filter, prevContext, innerScope, nonNullPaths, temporalContext, depth + 1);
          if (filterType && !isAssignable(TYPE_BOOL, filterType)) {
            diagnostics.push({
              code: "TypeMismatchError",
              severity: "error",
              message: `'where' filter in 'count' must evaluate to 'Bool', got '${typeToString(filterType)}'.`,
              span: expr.filter.span,
            });
          }
        }
        return record(TYPE_INT);
      }
      case "TemporalExpr": {
        if (temporalContext === "inside_temporal") {
          diagnostics.push({
            code: "TemporalContextError",
            severity: "error",
            message: `Nested temporal operator '${expr.op}(...)' is not allowed.`,
            span: expr.span,
          });
        } else if (prevContext === "inside_prev") {
          diagnostics.push({
            code: "TemporalContextError",
            severity: "error",
            message: `'${expr.op}(...)' cannot be used inside 'prev.*'.`,
            span: expr.span,
          });
        } else if (expr.op === "once") {
          if (
            temporalContext !== "scene_law" &&
            temporalContext !== "requires" &&
            temporalContext !== "fact_truth"
          ) {
            diagnostics.push({
              code: "TemporalContextError",
              severity: "error",
              message: "'once(...)' is only allowed in 'scope = scene' or 'scope = series' laws/axioms, 'requires' statements, or derived 'fact' truth expressions.",
              span: expr.span,
            });
          }
        } else if (temporalContext !== "scene_law") {
          diagnostics.push({
            code: "TemporalContextError",
            severity: "error",
            message: "'eventually(...)' is only allowed in 'scope = scene' or 'scope = series' laws/axioms.",
            span: expr.span,
          });
        }
        const innerType = inferExprType(expr.expr, "none", scope, emptyNonNull, "inside_temporal", depth + 1);
        if (innerType && !isAssignable(TYPE_BOOL, innerType)) {
          diagnostics.push({
            code: "TypeMismatchError",
            severity: "error",
            message: `Argument of '${expr.op}(...)' must evaluate to 'Bool', got '${typeToString(innerType)}'.`,
            span: expr.expr.span,
          });
        }
        return record(TYPE_BOOL);
      }
      case "WithinExpr": {
        if (temporalContext === "inside_temporal") {
          diagnostics.push({
            code: "TemporalContextError",
            severity: "error",
            message: "Nested temporal operator 'within(...)' is not allowed.",
            span: expr.span,
          });
        } else if (prevContext === "inside_prev") {
          diagnostics.push({
            code: "TemporalContextError",
            severity: "error",
            message: "'within(...)' cannot be used inside 'prev.*'.",
            span: expr.span,
          });
        } else if (temporalContext !== "scene_law") {
          diagnostics.push({
            code: "TemporalContextError",
            severity: "error",
            message: "'within(...)' is only allowed in 'scope = scene' or 'scope = series' laws/axioms.",
            span: expr.span,
          });
        }
        const innerType = inferExprType(expr.expr, "none", scope, emptyNonNull, "inside_temporal", depth + 1);
        if (innerType && !isAssignable(TYPE_BOOL, innerType)) {
          diagnostics.push({
            code: "TypeMismatchError",
            severity: "error",
            message: `Condition of 'within(...)' must evaluate to 'Bool', got '${typeToString(innerType)}'.`,
            span: expr.expr.span,
          });
        }
        return record(TYPE_BOOL);
      }
      case "UnaryExpr": {
        const operandType = inferExprType(expr.operand, prevContext, scope, nonNullPaths, temporalContext, depth + 1);
        if (!operandType) return null;
        if (expr.op === "!") {
          if (!isAssignable(TYPE_BOOL, operandType)) {
            diagnostics.push({
              code: "TypeMismatchError",
              severity: "error",
              message: `Operator '!' expects 'Bool', got '${typeToString(operandType)}'.`,
              span: expr.operand.span,
            });
            return null;
          }
          return record(TYPE_BOOL);
        }
        if (expr.op === "-") {
          if (
            operandType.kind === "Primitive" &&
            (operandType.name === "Int" || operandType.name === "Float")
          ) {
            return record(operandType);
          }
          diagnostics.push({
            code: "TypeMismatchError",
            severity: "error",
            message: `Unary '-' expects 'Int' or 'Float', got '${typeToString(operandType)}'.`,
            span: expr.operand.span,
          });
          return null;
        }
        return null;
      }
      case "BinaryExpr": {
        const left = inferExprType(expr.left, prevContext, scope, nonNullPaths, temporalContext, depth + 1);
        let rightNonNull = nonNullPaths;
        if (expr.op === "&&" || expr.op === "implies") {
          const lf = extractNullFacts(expr.left);
          if (lf.nonNullWhenTrue.size > 0) {
            rightNonNull = unionSets(nonNullPaths, lf.nonNullWhenTrue);
          }
        } else if (expr.op === "||") {
          const lf = extractNullFacts(expr.left);
          if (lf.nonNullWhenFalse.size > 0) {
            rightNonNull = unionSets(nonNullPaths, lf.nonNullWhenFalse);
          }
        }
        const right = inferExprType(expr.right, prevContext, scope, rightNonNull, temporalContext, depth + 1);
        if (!left || !right) return null;

        if (expr.op === "implies" || expr.op === "&&" || expr.op === "||") {
          if (!isAssignable(TYPE_BOOL, left)) {
            diagnostics.push({
              code: "TypeMismatchError",
              severity: "error",
              message: `Left side of '${expr.op}' must be 'Bool', got '${typeToString(left)}'.`,
              span: expr.left.span,
            });
          }
          if (!isAssignable(TYPE_BOOL, right)) {
            diagnostics.push({
              code: "TypeMismatchError",
              severity: "error",
              message: `Right side of '${expr.op}' must be 'Bool', got '${typeToString(right)}'.`,
              span: expr.right.span,
            });
          }
          return record(TYPE_BOOL);
        }

        if (expr.op === "==" || expr.op === "!=") {
          if (!areComparable(left, right)) {
            diagnostics.push({
              code: "TypeMismatchError",
              severity: "error",
              message: `Cannot compare '${typeToString(left)}' with '${typeToString(right)}'.`,
              span: expr.span,
            });
          }
          return record(TYPE_BOOL);
        }

        const isNum = (t: KanonType): boolean =>
          t.kind === "Primitive" && (t.name === "Int" || t.name === "Float");

        if (expr.op === "<" || expr.op === "<=" || expr.op === ">" || expr.op === ">=") {
          if (!isNum(left) || !isNum(right)) {
            diagnostics.push({
              code: "TypeMismatchError",
              severity: "error",
              message: `Operator '${expr.op}' expects numeric operands, got '${typeToString(left)}' and '${typeToString(right)}'.`,
              span: expr.span,
            });
          }
          return record(TYPE_BOOL);
        }

        // Arithmetic + - * /
        if (!isNum(left) || !isNum(right)) {
          diagnostics.push({
            code: "TypeMismatchError",
            severity: "error",
            message: `Operator '${expr.op}' expects numeric operands, got '${typeToString(left)}' and '${typeToString(right)}'.`,
            span: expr.span,
          });
          return null;
        }
        return record(
          (left.kind === "Primitive" && left.name === "Float") ||
            (right.kind === "Primitive" && right.name === "Float")
            ? TYPE_FLOAT
            : TYPE_INT,
        );
      }
    }
  };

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
    if (scene.timeline === "main") {
      if (scene.fromInitial) {
        diagnostics.push({
          code: "TemporalContextError",
          severity: "error",
          message: `'from initial' is only allowed on 'flashback' or 'flashforward' scenes, not scene "${scene.name}".`,
          span: scene.fromInitialSpan ?? scene.nameSpan,
        });
      }
      if (scene.atLocation) {
        diagnostics.push({
          code: "TemporalContextError",
          severity: "error",
          message: `'at <Location>' is only allowed on 'flashback' or 'flashforward' scenes, not scene "${scene.name}".`,
          span: scene.atLocation.span,
        });
      }
      if (scene.presentCharacters !== undefined) {
        diagnostics.push({
          code: "TemporalContextError",
          severity: "error",
          message: `'with [...]' is only allowed on 'flashback' or 'flashforward' scenes, not scene "${scene.name}".`,
          span: scene.presentSpan ?? scene.nameSpan,
        });
      }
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

  const initialSnapshot: Snapshot = {
    sceneName: "<initial>",
    world: initialWorld,
    characters: initialCharacters,
    items: initialItems,
    factTruths: initialFactTruths,
    publicFacts: initialPublicFacts,
  };

  return {
    checked: {
      file: program.file,
      symbols,
      locations,
      ephemeralLocations,
      locationAdjacency,
      locationMonitors,
      facts,
      derivedFactOrder,
      personas,
      initialKnowledgeSpans,
      traits,
      traitMembers,
      predicates,
      laws,
      lawsById,
      characterMeta,
      characterSchemas,
      itemMeta,
      itemSchemas,
      worldSchema,
      scenes: sceneDecls,
      initialSnapshot,
      exprTypes,
    },
    diagnostics,
  };
}
