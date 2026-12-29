import {
  ALLOWABLE_AUDIT_CATEGORIES,
  type CharacterDecl,
  Expr,
  FactDecl,
  FactionDecl,
  FieldDeclNode,
  ItemDecl,
  LawDecl,
  LawScope,
  LocationDecl,
  PersonaDecl,
  PredDecl,
  Program,
  RelationDecl,
  ResourceDecl,
  SceneDecl,
  TraitDecl,
  TypeAnnotationNode,
  WorldDecl,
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
  TYPE_KNOWLEDGE_MAP,
  TYPE_LOCATION,
  TYPE_NULL,
  TYPE_PERSONA,
  TYPE_STRING,
  typeToString,
} from "../types.js";

export type SymbolKind =
  | "Location"
  | "Fact"
  | "Persona"
  | "Character"
  | "Item"
  | "Law"
  | "Trait"
  | "Pred"
  | "Relation"
  | "Faction"
  | "Resource";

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
  span?: Span;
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

export interface RelationInfo {
  id: string;
  valueType: KanonType;
  defaultValue: RuntimeValue;
  symmetric: boolean;
  span: Span;
}

export interface FactionInfo {
  id: string;
  description: string;
  span: Span;
}

export interface ResourceInfo {
  id: string;
  defaultValue: number;
  minValue: number;
  span: Span;
}

export interface BuiltInLawMeta {
  id: "PhysicalTransfer" | "NoTelepathicKnowledge" | "ImpossibleTravel";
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
  ImpossibleTravel: {
    id: "ImpossibleTravel",
    ruleSource:
      "elapsed_minutes(prev_scene, cur_scene) >= shortest_travel_minutes(prev_location, cur_location)",
    description:
      "A living character cannot move between two locations in less time than the shortest weighted travel path (Dijkstra) between them.",
  },
};

export function isBuiltInLaw(name: string): name is BuiltInLawMeta["id"] {
  return (
    name === "PhysicalTransfer" ||
    name === "NoTelepathicKnowledge" ||
    name === "ImpossibleTravel"
  );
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
  beliefs?: Record<string, Record<string, EpistemicState>>;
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
  clockMinutes?: number;
  world: Record<string, RuntimeValue>;
  characters: Record<string, CharacterSnapshot>;
  items: Record<string, ItemSnapshot>;
  factTruths: Record<string, boolean>;
  publicFacts: Record<string, boolean>;
  relations?: Record<string, Record<string, RuntimeValue>>;
  factions?: Record<string, string[]>;
  resources?: Record<string, Record<string, number>>;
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
  locationTravel: Record<string, Record<string, number>>;
  relations: Record<string, RelationInfo>;
  factions: Record<string, FactionInfo>;
  resources: Record<string, ResourceInfo>;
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
  worldVarSpans?: Record<string, Span>;
  scenes: SceneDecl[];
  initialSnapshot: Snapshot;
  exprTypes?: Map<Expr, KanonType>;
  entityActiveFromScene?: EntityActiveFromScene;
}

export interface CheckOptions {
  explicit?: boolean;
  strict?: boolean;
  targetStartSceneIndex?: number;
  targetFile?: string;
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


export type ScopeEntry = { type: KanonType; span: Span };
export type PrevContext = "none" | "law" | "inside_prev" | "pred" | "step" | "fact";
export type TemporalContext = "none" | "scene_law" | "requires" | "fact_truth" | "inside_temporal";

export interface NullFacts {
  nonNullWhenTrue: Set<string>;
  nonNullWhenFalse: Set<string>;
}

export interface CheckerContext {
  program: Program;
  diagnostics: Diagnostic[];
  symbols: Map<string, SymbolEntry>;

  locationDecls: LocationDecl[];
  relationDecls: RelationDecl[];
  factionDecls: FactionDecl[];
  resourceDecls: ResourceDecl[];
  factDecls: FactDecl[];
  personaDecls: PersonaDecl[];
  traitDecls: TraitDecl[];
  predDecls: PredDecl[];
  characterDecls: CharacterDecl[];
  itemDecls: ItemDecl[];
  worldDecls: WorldDecl[];
  lawDecls: LawDecl[];
  sceneDecls: SceneDecl[];
  seenScenes: Map<string, Span>;

  locations: string[];
  ephemeralLocations: Set<string>;
  locationAdjacency: Record<string, string[]>;
  locationMonitors: Record<string, string[]>;
  locationTravel: Record<string, Record<string, number>>;
  relations: Record<string, RelationInfo>;
  factions: Record<string, FactionInfo>;
  resources: Record<string, ResourceInfo>;

  facts: Record<string, FactInfo>;
  personas: Record<string, PersonaMeta>;
  initialKnowledgeSpans: Record<string, Record<string, Span>>;
  initialFactTruths: Record<string, boolean>;
  initialPublicFacts: Record<string, boolean>;
  derivedFactOrder: string[];
  traits: Record<string, TraitInfo>;
  traitMembers: Record<string, string[]>;
  predicates: Record<string, PredInfo>;
  characterMeta: Record<string, CharacterMeta>;
  characterSchemas: Record<string, CharacterSchema>;
  itemMeta: Record<string, ItemMeta>;
  itemSchemas: Record<string, ItemSchema>;
  worldSchema: Record<string, KanonType>;
  worldVarSpans: Record<string, Span>;
  laws: LawInfo[];
  lawsById: Record<string, LawInfo>;

  initialWorld: Record<string, RuntimeValue>;
  initialCharacters: Record<string, CharacterSnapshot>;
  initialItems: Record<string, ItemSnapshot>;
  initialRelations: Record<string, Record<string, RuntimeValue>>;
  initialFactions: Record<string, string[]>;
  initialResources: Record<string, Record<string, number>>;

  traitTargetByName: Map<string, TraitTarget>;
  declaredEntityTraits: Map<string, Set<string>>;
  emptyScope: Map<string, ScopeEntry>;
  emptyNonNull: Set<string>;
  exprTypes: Map<Expr, KanonType>;

  registerSymbol: (kind: SymbolKind, name: string, span: Span) => boolean;
  isExprAssignable: (
    expected: KanonType,
    actualType: KanonType,
    expr: Expr,
    scope: ReadonlyMap<string, ScopeEntry>,
  ) => boolean;
  resolveTypeAnnotation: (ann: TypeAnnotationNode) => KanonType | null;
  checkEpistemicAgainstTruth: (
    factInfo: FactInfo,
    epistemic: EpistemicState,
    span: Span,
    contextLabel: string,
  ) => void;
  checkFieldDecl: (
    field: FieldDeclNode,
    existing: Record<string, KanonType>,
    ownerLabel: string,
  ) => { type: KanonType; value: RuntimeValue } | null;
}

export { levenshtein, suggestClosest, evaluateStaticLiteral };
