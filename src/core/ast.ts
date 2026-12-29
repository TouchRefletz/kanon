import type { Span } from "./span.js";
import type { TraitTarget } from "./types.js";

export interface IdentNode {
  name: string;
  span: Span;
}

export interface TypeAnnotationNode {
  baseName: string;
  optional: boolean;
  span: Span;
}

export interface FieldDeclNode {
  mutability: "const" | "var";
  name: IdentNode;
  typeAnnotation: TypeAnnotationNode;
  initialValue: Expr;
  span: Span;
}

export interface KnowledgeEntryNode {
  fact: IdentNode;
  state: IdentNode;
  span: Span;
}

export interface CharacterStateFieldNode {
  name: IdentNode;
  value: Expr;
  span: Span;
}

export interface BeliefEntryNode {
  target: IdentNode;
  fact: IdentNode;
  state: IdentNode;
  span: Span;
}

export interface CharacterStateBlockNode {
  builtIns: CharacterStateFieldNode[];
  knowledge: KnowledgeEntryNode[] | null;
  knowledgeSpan: Span | null;
  beliefs?: BeliefEntryNode[] | null;
  beliefsSpan?: Span | null;
  customVars: FieldDeclNode[];
  span: Span;
}

export interface TravelEdgeNode {
  target: IdentNode;
  durationMinutes: number;
  span: Span;
}

export interface LocationDecl {
  kind: "LocationDecl";
  id: IdentNode;
  isEphemeral?: boolean;
  isExtension?: boolean;
  isDeclare?: boolean;
  adjacent: IdentNode[];
  adjacentSpan: Span | null;
  monitors: IdentNode[];
  monitorsSpan: Span | null;
  travel?: TravelEdgeNode[];
  travelSpan?: Span | null;
  span: Span;
}

export interface RelationInitialEntry {
  from: IdentNode;
  to: IdentNode;
  value: Expr;
  span: Span;
}

export interface RelationDecl {
  kind: "RelationDecl";
  id: IdentNode;
  valueType: TypeAnnotationNode;
  defaultValue: Expr;
  symmetric: boolean;
  initial: RelationInitialEntry[];
  span: Span;
}

export interface FactionDecl {
  kind: "FactionDecl";
  id: IdentNode;
  members: IdentNode[];
  description: { value: string; span: Span } | null;
  span: Span;
}

export interface ResourceInitialEntry {
  owner: IdentNode;
  amount: number;
  span: Span;
}

export interface ResourceDecl {
  kind: "ResourceDecl";
  id: IdentNode;
  defaultValue: number;
  minValue: number;
  initial: ResourceInitialEntry[];
  span: Span;
}

export interface FactDecl {
  kind: "FactDecl";
  id: IdentNode;
  isEvent: boolean;
  isExtension?: boolean;
  isDeclare?: boolean;
  truth: Expr | null;
  truthSource: string;
  description: { value: string; span: Span } | null;
  isPublic: { value: boolean; span: Span } | null;
  isCommon?: { value: boolean; span: Span } | null;
  knownBy?: { targets: IdentNode[]; span: Span } | null;
  keywords?: { values: string[]; span: Span } | null;
  span: Span;
}

export interface PersonaDecl {
  kind: "PersonaDecl";
  id: IdentNode;
  character: IdentNode;
  name: { value: string; span: Span } | null;
  bio: { value: string; span: Span } | null;
  secret: IdentNode | null;
  span: Span;
}

export interface TraitDecl {
  kind: "TraitDecl";
  id: IdentNode;
  target: TraitTarget;
  fields: FieldDeclNode[];
  knowledge?: KnowledgeEntryNode[] | null;
  knowledgeSpan?: Span | null;
  span: Span;
}

export interface PredParamNode {
  name: IdentNode;
  typeAnnotation: TypeAnnotationNode;
  span: Span;
}

export interface PredDecl {
  kind: "PredDecl";
  id: IdentNode;
  params: PredParamNode[];
  body: Expr;
  bodySource: string;
  span: Span;
}

export interface CharacterDecl {
  kind: "CharacterDecl";
  id: IdentNode;
  isExtension?: boolean;
  isDeclare?: boolean;
  traits: IdentNode[];
  name: { value: string; span: Span } | null;
  bio: { value: string; span: Span } | null;
  arc?: { value: string; span: Span } | null;
  goal: { value: string; span: Span } | null;
  constFields: FieldDeclNode[];
  constOverrides: CharacterStateFieldNode[];
  state: CharacterStateBlockNode | null;
  span: Span;
}

export type ItemSecretSpec =
  | { kind: "bool"; value: boolean; span: Span }
  | { kind: "fact"; fact: IdentNode; span: Span };

export interface ItemDecl {
  kind: "ItemDecl";
  id: IdentNode;
  isExtension?: boolean;
  isDeclare?: boolean;
  traits: IdentNode[];
  owner: IdentNode | null; // null if omitted or explicit null
  ownerIsExplicitNull: boolean;
  ownerSpan: Span | null;
  container: IdentNode | null; // null if omitted or explicit null
  containerIsExplicitNull: boolean;
  containerSpan: Span | null;
  containerDeclared: boolean;
  location: IdentNode | null; // null if omitted or explicit null
  locationIsExplicitNull: boolean;
  locationSpan: Span | null;
  secret: ItemSecretSpec | null;
  name?: { value: string; span: Span } | null;
  keywords?: { values: string[]; span: Span } | null;
  fieldOverrides: CharacterStateFieldNode[];
  span: Span;
}

export interface WorldDecl {
  kind: "WorldDecl";
  vars: FieldDeclNode[];
  span: Span;
}

export type LawScope = "step" | "scene" | "series";

export interface LawDecl {
  kind: "LawDecl";
  id: IdentNode;
  isAxiom: boolean;
  scope: LawScope;
  scopeSpan: Span | null;
  explicitScope?: boolean;
  rule: Expr | null;
  ruleSource: string;
  description: { value: string; span: Span } | null;
  span: Span;
}

export interface RequiresStmt {
  kind: "RequiresStmt";
  expr: Expr;
  exprSource: string;
  span: Span;
}

export interface SetTarget {
  object: IdentNode;
  field: IdentNode;
  span: Span;
}

export interface SetStmt {
  kind: "SetStmt";
  target: SetTarget;
  value: Expr;
  actor?: IdentNode;
  span: Span;
}

export interface BatchSetStmt {
  kind: "BatchSetStmt";
  objects: IdentNode[];
  field: IdentNode;
  value: Expr;
  actor?: IdentNode;
  span: Span;
}

export interface MoveStmt {
  kind: "MoveStmt";
  characters: IdentNode[];
  to: IdentNode | null;
  toSpan: Span;
  span: Span;
}

export type ForgetFactsSpec =
  | { kind: "list"; facts: IdentNode[]; span: Span }
  | { kind: "all"; except: IdentNode[]; span: Span };

export interface ForgetStmt {
  kind: "ForgetStmt";
  characters: IdentNode[];
  facts: ForgetFactsSpec;
  actor?: IdentNode;
  span: Span;
}

export interface CheckpointStmt {
  kind: "CheckpointStmt";
  label: IdentNode;
  span: Span;
}

export type RewindKeepSpec =
  | { kind: "none" }
  | { kind: "all"; span: Span }
  | { kind: "characters"; targets: IdentNode[]; span: Span };

export interface RewindStmt {
  kind: "RewindStmt";
  label: IdentNode;
  keepKnowledge: RewindKeepSpec;
  span: Span;
}

export interface InlineOverrideNode {
  reason: string;
  reasonSpan: Span;
  span: Span;
}

export interface TransferStmt {
  kind: "TransferStmt";
  item: IdentNode;
  to: IdentNode | null; // null means `to null`
  toSpan: Span;
  inlineOverride?: InlineOverrideNode;
  span: Span;
}

export interface LearnStmt {
  kind: "LearnStmt";
  character: IdentNode;
  fact: IdentNode;
  state: IdentNode;
  source?: IdentNode;
  via?: { value: string; span: Span };
  inlineOverride?: InlineOverrideNode;
  span: Span;
}

export interface OverrideStmt {
  kind: "OverrideStmt";
  permanent: boolean;
  law: IdentNode;
  reason: string;
  reasonSpan: Span;
  span: Span;
}

export interface AssumeStmt {
  kind: "AssumeStmt";
  character: IdentNode;
  persona: IdentNode;
  span: Span;
}

export interface UnmaskStmt {
  kind: "UnmaskStmt";
  character: IdentNode;
  span: Span;
}

export interface ObserveStmt {
  kind: "ObserveStmt";
  observer: IdentNode;
  fact: IdentNode;
  state?: IdentNode;
  explicitState?: boolean;
  target?: IdentNode;
  via?: { value: string; span: Span };
  span: Span;
}

export interface AttachStmt {
  kind: "AttachStmt";
  entities: IdentNode[];
  host: IdentNode;
  span: Span;
}

export interface DetachStmt {
  kind: "DetachStmt";
  entities: IdentNode[];
  span: Span;
}

export interface DestroyStmt {
  kind: "DestroyStmt";
  item: IdentNode;
  actor?: IdentNode;
  span: Span;
}

export type DialogueThroughNode =
  | { kind: "entity"; target: IdentNode; span: Span }
  | { kind: "channel"; value: string; span: Span };

export interface DialogueStmt {
  kind: "DialogueStmt";
  character: IdentNode;
  through?: DialogueThroughNode;
  text: string;
  textSpan: Span;
  span: Span;
}

export interface ActionStmt {
  kind: "ActionStmt";
  actor: IdentNode | null;
  text: string;
  textSpan: Span;
  span: Span;
}

export const ALLOWABLE_AUDIT_CATEGORIES = [
  "idiot_plot",
  "unexplained_arrival",
  "convenient_coincidence",
  "unexplained_shift",
  "ooc",
] as const;

export type AllowableAuditCategory = (typeof ALLOWABLE_AUDIT_CATEGORIES)[number];

export interface AllowStmt {
  kind: "AllowStmt";
  category: IdentNode;
  reason: string;
  reasonSpan: Span;
  span: Span;
}

export type BroadcastTarget =
  | { kind: "none" }
  | { kind: "all"; span: Span }
  | { kind: "locations"; locations: IdentNode[]; span: Span };

export interface BroadcastStmt {
  kind: "BroadcastStmt";
  fact: IdentNode;
  actor?: IdentNode;
  target: BroadcastTarget;
  span: Span;
}

export interface SetRelationStmt {
  kind: "SetRelationStmt";
  relation: IdentNode;
  from: IdentNode;
  to: IdentNode;
  value: Expr;
  actor?: IdentNode;
  span: Span;
}

export interface JoinFactionStmt {
  kind: "JoinFactionStmt";
  character: IdentNode;
  faction: IdentNode;
  span: Span;
}

export interface LeaveFactionStmt {
  kind: "LeaveFactionStmt";
  character: IdentNode;
  faction: IdentNode;
  span: Span;
}

export interface TransferResourceStmt {
  kind: "TransferResourceStmt";
  amount: Expr;
  resource: IdentNode;
  from: IdentNode;
  to: IdentNode;
  inlineOverride?: InlineOverrideNode;
  span: Span;
}

export interface ConsumeResourceStmt {
  kind: "ConsumeResourceStmt";
  amount: Expr;
  resource: IdentNode;
  owner: IdentNode;
  span: Span;
}

export interface GrantResourceStmt {
  kind: "GrantResourceStmt";
  amount: Expr;
  resource: IdentNode;
  owner: IdentNode;
  span: Span;
}

export interface InferStmt {
  kind: "InferStmt";
  observer: IdentNode;
  target: IdentNode;
  fact: IdentNode;
  state: IdentNode;
  via?: { value: string; span: Span };
  span: Span;
}

export interface DeceiveStmt {
  kind: "DeceiveStmt";
  deceiver: IdentNode;
  target: IdentNode;
  fact: IdentNode;
  state: IdentNode;
  via?: { value: string; span: Span };
  inlineOverride?: InlineOverrideNode;
  span: Span;
}

export interface SetupStmt {
  kind: "SetupStmt";
  id: IdentNode;
  description: { value: string; span: Span };
  involving?: IdentNode[];
  span: Span;
}

export interface PayoffStmt {
  kind: "PayoffStmt";
  id: IdentNode;
  span: Span;
}

export interface ShotAnnotationNode {
  shotType: string;
  target?: IdentNode;
  angle?: string;
  mood?: string;
  note?: string;
  span: Span;
}

export type SceneStmt = (
  | RequiresStmt
  | SetStmt
  | SetRelationStmt
  | BatchSetStmt
  | MoveStmt
  | TransferStmt
  | TransferResourceStmt
  | ConsumeResourceStmt
  | GrantResourceStmt
  | JoinFactionStmt
  | LeaveFactionStmt
  | LearnStmt
  | InferStmt
  | DeceiveStmt
  | SetupStmt
  | PayoffStmt
  | ObserveStmt
  | AttachStmt
  | DetachStmt
  | DestroyStmt
  | ForgetStmt
  | CheckpointStmt
  | RewindStmt
  | BroadcastStmt
  | AllowStmt
  | AssumeStmt
  | UnmaskStmt
  | OverrideStmt
  | ActionStmt
  | DialogueStmt
) & { shot?: ShotAnnotationNode };

export type SceneTimeline = "main" | "flashback" | "flashforward" | "recount";

export interface SourceAnchorNode {
  startLine: number;
  endLine: number;
  span: Span;
}

export interface SceneDecl {
  kind: "SceneDecl";
  name: string;
  nameSpan: Span;
  timeline: SceneTimeline;
  recountBy?: IdentNode;
  fromInitial?: boolean;
  fromInitialSpan?: Span;
  atLocation?: IdentNode;
  presentCharacters?: IdentNode[];
  presentSpan?: Span;
  atTime?: { raw: string; minutes: number; span: Span };
  duration?: { raw: string; minutes: number; span: Span };
  after?: { sceneName: string; sceneNameSpan: Span; offsetMinutes: number; span: Span };
  concurrentWith?: { sceneName: string; sceneNameSpan: Span; span: Span };
  sourceAnchor?: SourceAnchorNode;
  statements: SceneStmt[];
  span: Span;
}

export interface ImportDecl {
  kind: "ImportDecl";
  path: string;
  pathSpan: Span;
  span: Span;
}

export interface ContinuesDecl {
  kind: "ContinuesDecl";
  path: string;
  pathSpan: Span;
  span: Span;
}

export type Declaration =
  | ImportDecl
  | ContinuesDecl
  | LocationDecl
  | RelationDecl
  | FactionDecl
  | ResourceDecl
  | FactDecl
  | PersonaDecl
  | TraitDecl
  | PredDecl
  | CharacterDecl
  | ItemDecl
  | WorldDecl
  | LawDecl
  | SceneDecl;

export interface Program {
  file: string;
  declarations: Declaration[];
}

export type BinaryOp =
  | "implies"
  | "||"
  | "&&"
  | "=="
  | "!="
  | "<"
  | "<="
  | ">"
  | ">="
  | "+"
  | "-"
  | "*"
  | "/";

export type UnaryOp = "!" | "-";

export interface QuantifierBinding {
  name: IdentNode;
  domain: IdentNode;
  span: Span;
}

export type Expr =
  | { kind: "BoolLit"; value: boolean; span: Span }
  | { kind: "IntLit"; value: number; span: Span }
  | { kind: "FloatLit"; value: number; span: Span }
  | { kind: "StringLit"; value: string; span: Span }
  | { kind: "NullLit"; span: Span }
  | { kind: "IdentExpr"; name: string; span: Span }
  | { kind: "PrevExpr"; target: Expr; span: Span }
  | { kind: "MemberExpr"; object: Expr; property: IdentNode; optional: boolean; span: Span }
  | { kind: "IndexExpr"; object: Expr; index: Expr; span: Span }
  | { kind: "ThinksExpr"; observer: Expr; target: Expr; fact: Expr; span: Span }
  | { kind: "CallExpr"; callee: IdentNode; args: Expr[]; span: Span }
  | {
      kind: "QuantifierExpr";
      quantifier: "forall" | "exists";
      bindings: QuantifierBinding[];
      filter: Expr | null;
      body: Expr;
      span: Span;
    }
  | {
      kind: "CountExpr";
      bindings: QuantifierBinding[];
      filter: Expr | null;
      span: Span;
    }
  | {
      kind: "TemporalExpr";
      op: "once" | "eventually";
      expr: Expr;
      span: Span;
    }
  | {
      kind: "WithinExpr";
      steps: number;
      stepsSpan: Span;
      durationMinutes?: number;
      expr: Expr;
      span: Span;
    }
  | { kind: "UnaryExpr"; op: UnaryOp; operand: Expr; span: Span }
  | { kind: "BinaryExpr"; op: BinaryOp; left: Expr; right: Expr; span: Span };
