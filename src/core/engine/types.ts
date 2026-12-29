import type {
  AudiencePerception,
  AuditDialogueItem,
  AuditItem,
  AuditPayload,
  computeSnapshotDiff,
  MediatedThroughInfo,
  OverrideParticipantContext,
  RecentOverrideSummary,
  RuleStateValue,
  SceneActionSummary,
  SceneAllowSummary,
  SceneTimelineEventSummary,
} from "../auditPayload.js";
import type {
  Expr,
  IdentNode,
  InlineOverrideNode,
  OverrideStmt,
  SceneDecl,
  SceneStmt,
} from "../ast.js";
import type { CharacterMeta, CheckedProgram, Snapshot } from "../checker.js";
import type { Diagnostic, DiagnosticCode } from "../diagnostics.js";
import type { Span } from "../span.js";
import type {
  KanonStateCheckpoint,
  RelationHistoryEntry,
  SerializedSeriesObligation,
} from "../stateCheckpoint.js";
import type { EpistemicState, RuntimeValue } from "../types.js";
import type { SceneTimeInterval } from "./clock.js";

export interface StepTraceEntry {
  sceneName: string;
  sceneIndex: number;
  stmtIndex: number;
  stmtKind: SceneStmt["kind"];
  span: Span;
  snapshotBefore: Snapshot;
  snapshotAfter: Snapshot;
}

export interface RecountContradiction {
  path: string;
  recountValue: unknown;
  canonValue: unknown;
}

export interface RecountReport {
  scene: string;
  witness: string;
  baseScene: string;
  contradictions: RecountContradiction[];
}

export interface ExecutionResult {
  snapshots: Snapshot[];
  auditPayload: AuditPayload;
  diagnostics: Diagnostic[];
  finalState: KanonStateCheckpoint;
  recountReports?: RecountReport[];
  stepTrace?: StepTraceEntry[];
  sceneIntervals?: Record<string, SceneTimeInterval>;
}

export interface ExecuteOptions {
  /** Index in program.scenes where the target episode's scenes begin (default 0). */
  targetStartSceneIndex?: number;
  /** Map from lawId -> earliest scene index where that law is active (default 0). */
  lawActiveFromScene?: ReadonlyMap<string, number>;
  /** When true, open `scope = series` temporal obligations fail as hard errors instead of PendingSeriesObligation warnings. */
  finale?: boolean;
  /** When true, hygiene warnings such as EphemeralLocationOccupiedWarning fail as hard errors. */
  strict?: boolean;
  /** When true, run extra deterministic lint checks (unused/write-only entities). */
  lint?: boolean;
  /** Optional serialized state checkpoint to resume execution from. */
  initialState?: KanonStateCheckpoint;
  /** Audit payload scoping strategy: "auto" (default), "scoped", or "full". */
  auditScope?: "auto" | "scoped" | "full";
  /** Maximum relevant facts included per scoped audit item (default 25). */
  maxAuditFacts?: number;
  /** Source content hash embedded in finalState checkpoint (computed if omitted). */
  sourceHash?: string;
  /** When true, captures cloned before/after snapshots for every statement in target scenes. */
  recordSteps?: boolean;
}

export class EvalRuntimeError extends Error {
  readonly code: DiagnosticCode;
  readonly span: Span;
  readonly hint?: string;

  constructor(code: DiagnosticCode, message: string, span: Span, hint?: string) {
    super(message);
    this.name = "EvalRuntimeError";
    this.code = code;
    this.span = span;
    if (hint !== undefined) {
      this.hint = hint;
    }
  }
}


export type EvalValue = RuntimeValue | Record<string, EpistemicState>;

export interface VacuityTracker {
  targetImplies: Expr | null;
  fired: boolean;
  evaluatedCount: number;
}


export interface TraceContext {
  snapshots: Snapshot[];
  currentIndex: number;
  optimisticOpenFuture?: boolean;
  /** Optional monotonic latch table used for `once(...)` inside derived facts or checkpoints. */
  latchedOnce?: Map<string, boolean>;
  /** When true, `once(...)` evaluates only the current snapshot + latch table (O(1) per statement). */
  incrementalOnly?: boolean;
  /** Active scene index used to filter hoisted entities introduced in future episodes. */
  activeSceneIdx?: number;
  /** Optional map from snapshot index in `snapshots` -> scene index for historical temporal scans. */
  snapshotSceneIndices?: number[];
}


export interface PendingDialogueDraft {
  scene: string;
  timeline?: "flashback" | "flashforward" | "recount";
  meta: CharacterMeta;
  speakerStateSnapshot: AuditDialogueItem["speaker"];
  activePersona?: string;
  activePersonaName?: string;
  activePersonaBio?: string;
  spokenAs?: string;
  mediatedThrough?: MediatedThroughInfo;
  audiencePerception?: AudiencePerception[];
  presentCharacters: string[];
  nearbyCharacters: string[];
  monitoredCharacters: string[];
  deceasedAtLocation: string[];
  presentRawIds: string[];
  worldState: Record<string, RuntimeValue>;
  itemOwnership: Record<string, string | null>;
  itemStates: Record<string, Record<string, RuntimeValue>>;
  itemsAtLine: Snapshot["items"];
  relationsAtLine?: Snapshot["relations"];
  factionsAtLine?: Snapshot["factions"];
  resourcesAtLine?: Snapshot["resources"];
  sceneDialogueHistory: { speaker: string; text: string }[];
  sceneEvents?: SceneTimelineEventSummary[];
  text: string;
  span: Span;
  relevantFacts: AuditDialogueItem["relevantFacts"];
  speakerKnowledgeFull: Record<string, EpistemicState>;
  factTruthsAtLine: Record<string, boolean>;
  charactersAtLine: Snapshot["characters"];
  tier1FactIds: Set<string>;
}

export interface FailureExplanation {
  counterexample: Record<string, RuntimeValue>;
  trace: string[];
  touchedPaths: Set<string>;
}


export interface SceneOverrideEntry {
  stmt: OverrideStmt;
  used: boolean;
  redundant: boolean;
  auditWarned: boolean;
}

export interface AppliedOverrideRecord {
  summary: RecentOverrideSummary;
  sceneIndex: number;
  effectiveOffset: number;
}

export interface OpenSetupState {
  id: string;
  description: string;
  originScene: string;
  originSceneIndex: number;
  priorScenesOpen: number;
  involving: string[];
  span: Span;
}

export interface SavedCheckpoint {
  label: string;
  snapshot: Snapshot;
  factLatches: Map<string, boolean>;
  onceLatches: Map<string, boolean>;
  permanentlyOverridden: Map<string, { sceneName: string; stmt: OverrideStmt }>;
  checkpointKeys: Set<string>;
  appliedOverridesLength: number;
  mainSnapshotsLength: number;
  mainSceneEntriesLength: number;
  openSetups?: Map<string, OpenSetupState>;
  paidOffSetups?: Set<string>;
  relationHistory?: Map<string, RelationHistoryEntry[]>;
}

export interface MainSceneEntry {
  sceneIdx: number;
  scene: SceneDecl;
  mainSnapIdx: number;
  evalPrevSnap: Snapshot;
}

export interface SceneTimelineEvent {
  kind: "action" | "dialogue";
  actorId: string | null;
  personaId: string | null;
  text: string;
}

export interface SceneDialogueRecord {
  speakerId: string;
  personaId: string | null;
  text: string;
}

export interface StmtExecContext {
  program: CheckedProgram;
  diagnostics: Diagnostic[];
  scene: SceneDecl;
  sceneIdx: number;
  isIsolatedTimeline: boolean;
  timelineTag: "flashback" | "flashforward" | "recount" | undefined;
  isTargetScene: boolean;
  blameMap: Map<string, { span: Span; sceneIndex: number }>;
  initSnap: Snapshot;
  prevSnap: Snapshot;
  currSnap: Snapshot;
  liveTraceCtx: TraceContext;
  sceneBaseSnapshots: Snapshot[];
  sceneFactLatches: Map<string, boolean>;
  sceneOnceLatches: Map<string, boolean>;
  mainSnapshots: Snapshot[];
  mainSnapshotSceneIndices: number[];
  mainSceneEntries: MainSceneEntry[];
  activeCheckpoints: Map<string, SavedCheckpoint>;
  permanentlyOverridden: Map<string, { sceneName: string; stmt: OverrideStmt }>;
  appliedOverrideRecords: AppliedOverrideRecord[];
  isolatedOverrides: AppliedOverrideRecord[];
  sceneOverrides: Map<string, SceneOverrideEntry>;
  sceneAllows: SceneAllowSummary[];
  activeCharacterIds: Set<string>;
  sceneTouchedFacts: Set<string>;
  sceneTouchedItems: Set<string>;
  sceneChangedWorldVars: Set<string>;
  sceneStepLog: string[];
  sceneActions: SceneActionSummary[];
  sceneTimelineEvents: SceneTimelineEvent[];
  pendingDialogues: PendingDialogueDraft[];
  sceneDialogueHistory: SceneDialogueRecord[];
  unmaskViolatedLaws: Set<string>;
  getRewoundInScene: () => boolean;
  setRewoundInScene: (val: boolean) => void;
  getSceneEvalPrevSnap: () => Snapshot;
  setSceneEvalPrevSnap: (snap: Snapshot) => void;
  recordBlame: (path: string, span: Span, sceneIndex: number) => void;
  syncSceneFacts: (stmtSpan: Span | null, degrade?: boolean) => void;
  resolveSceneActor: (
    ident: IdentNode,
    stmtSpan: Span,
    verb: "action" | "set" | "broadcast" | "destroy",
  ) => { actorId: string; activePersona: string | null; displayName: string } | null;
  makeInlineOverrideEntry: (
    lawId: "PhysicalTransfer" | "NoTelepathicKnowledge",
    inlineOv: InlineOverrideNode,
  ) => SceneOverrideEntry;
  recordOverrideUse: (
    ov: SceneOverrideEntry,
    lawMeta: { id: string; ruleSource: string; description: string; span?: Span },
    beforeSnap: Snapshot,
    afterSnap: Snapshot,
    ruleStateValues: RuleStateValue[],
    effectiveOffset: number,
  ) => void;
  needsStepSnapshot: () => boolean;
  resolveCharIdOrPersona: (
    ident: IdentNode,
    stmtSpan: Span,
    verb: "observe" | "attach" | "detach",
  ) => { charId: string; personaId: string | null; displayName: string } | null;
  isAncestorAttached: (possibleAncestorId: string, charId: string) => boolean;
  moveCharactersWithAttachments: (
    charIds: string[],
    newLoc: string | null,
    stmtSpan: Span,
  ) => { moved: string[]; followers: string[]; blocked: boolean };
  checkUnmaskLaws: (charId: string, stmtSpan: Span, beforeStep: Snapshot) => void;
  checkStepLaws: (stmtSpan: Span, beforeStep: Snapshot) => void;
  openSetups: Map<string, OpenSetupState>;
  paidOffSetups: Set<string>;
  relationHistory: Map<string, RelationHistoryEntry[]>;
  recordRelationChange: (
    relId: string,
    pairKey: string,
    before: RuntimeValue,
    after: RuntimeValue,
    sceneName: string,
  ) => void;
}

export interface TemporalLawsContext {
  program: CheckedProgram;
  diagnostics: Diagnostic[];
  finale: boolean;
  initialState: KanonStateCheckpoint | undefined;
  initSnap: Snapshot;
  mainSnapshots: Snapshot[];
  mainSnapshotSceneIndices: number[];
  mainSceneEntries: MainSceneEntry[];
  mainOnceLatches: Map<string, boolean>;
  permanentlyOverridden: Map<string, { sceneName: string; stmt: OverrideStmt }>;
  appliedOverrideRecords: AppliedOverrideRecord[];
  sceneOverridesByScene: Map<string, SceneOverrideEntry>[];
  vacuityTrackers: Map<string, VacuityTracker>;
  targetStartSceneIndex: number;
  emittedPendingLaws: Set<string>;
  emittedSeriesFinaleErrors: Set<string>;
  openSeriesObligationsMap: Map<string, SerializedSeriesObligation>;
  auditItems: AuditItem[];
  occurrenceCounts: Map<string, number>;
  maxAuditFacts: number;
  shouldScopeAudit: (
    totalFacts: number,
    totalWorld: number,
    totalItems: number,
  ) => boolean;
  collectOverrideParticipants: (
    stateDiff: ReturnType<typeof computeSnapshotDiff>,
    ruleStateValues: RuleStateValue[],
    afterSnap: Snapshot,
  ) => OverrideParticipantContext[];
  getLawStartScene: (lawId: string) => number;
  resolveBlameSpan: (
    touchedPaths: Set<string>,
    sceneIndex: number,
    fallbackSpan: Span,
  ) => Span;
  makeObligationKey: (lawId: string, bindings?: Record<string, RuntimeValue>) => string;
}

export type { DiagnosticCode, AuditItem };
