import {
  type AudiencePerception,
  type AuditDialogueItem,
  type AuditItem,
  type AuditOverrideItem,
  type AuditPayload,
  type AuditSceneItem,
  buildDialoguePrompt,
  buildOverridePrompt,
  buildScenePrompt,
  collectExprRefs,
  computeAuditItemId,
  computeSnapshotDiff,
  finalizeAuditPayload,
  type MediatedThroughInfo,
  type OverrideParticipantContext,
  type RecentOverrideSummary,
  type RuleStateValue,
  type SceneActionSummary,
  type SceneAllowSummary,
  type SceneArrivalSummary,
  type SceneParticipantSummary,
  type SceneTimelineEventSummary,
  selectRelevantFacts,
  selectRelevantItems,
  selectRelevantWorldVars,
  summarizeFacts,
} from "./auditPayload.js";
import type { Expr, IdentNode, InlineOverrideNode, OverrideStmt, SceneDecl } from "./ast.js";
import { BUILTIN_LAWS, type CharacterMeta, type CheckedProgram, type ItemSnapshot, type Snapshot } from "./checker.js";
import type { Diagnostic, DiagnosticCode } from "./diagnostics.js";
import { cloneRecord, getOwn, hasOwn, setOwn, sha256Hex } from "./safeRecord.js";
import type { Span } from "./span.js";
import {
  type KanonStateCheckpoint,
  type SerializedCheckpointMark,
  type SerializedPermanentOverride,
  type SerializedSeriesObligation,
  STATE_CHECKPOINT_SCHEMA_VERSION,
} from "./stateCheckpoint.js";
import { type EpistemicState, isAssignable, type KanonType, type RuntimeValue, TYPE_BOOL, TYPE_CHARACTER, TYPE_EPISTEMIC, TYPE_FACT, TYPE_FLOAT, TYPE_INT, TYPE_ITEM, TYPE_LOCATION, TYPE_NULL, TYPE_PERSONA, TYPE_STRING } from "./types.js";

export interface ExecutionResult {
  snapshots: Snapshot[];
  auditPayload: AuditPayload;
  diagnostics: Diagnostic[];
  finalState: KanonStateCheckpoint;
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
  /** Optional serialized state checkpoint to resume execution from. */
  initialState?: KanonStateCheckpoint;
  /** Audit payload scoping strategy: "auto" (default), "scoped", or "full". */
  auditScope?: "auto" | "scoped" | "full";
  /** Maximum relevant facts included per scoped audit item (default 25). */
  maxAuditFacts?: number;
  /** Source content hash embedded in finalState checkpoint (computed if omitted). */
  sourceHash?: string;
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

export function cloneSnapshot(snap: Snapshot, nextSceneName: string): Snapshot {
  const characters: Snapshot["characters"] = {};
  for (const [id, ch] of Object.entries(snap.characters)) {
    setOwn(characters, id, {
      alive: ch.alive,
      location: ch.location,
      persona: ch.persona,
      ...(ch.attached_to ? { attached_to: ch.attached_to } : {}),
      goal: ch.goal,
      ...(ch.arc !== undefined && ch.arc.length > 0 ? { arc: ch.arc } : {}),
      knowledge: cloneRecord(ch.knowledge),
      custom: cloneRecord(ch.custom),
    });
  }
  const items: Snapshot["items"] = {};
  for (const [id, it] of Object.entries(snap.items)) {
    setOwn(items, id, {
      owner: it.owner,
      container: it.container,
      location: it.location,
      ...(it.destroyed ? { destroyed: true } : {}),
      custom: cloneRecord(it.custom),
    });
  }
  return {
    sceneName: nextSceneName,
    world: cloneRecord(snap.world),
    characters,
    items,
    factTruths: cloneRecord(snap.factTruths),
    publicFacts: cloneRecord(snap.publicFacts),
  };
}

function resolveEffectiveItemLocation(itemId: string, snap: Snapshot): string | null {
  const visited = new Set<string>();
  let cur: string | null = itemId;
  while (cur !== null && !visited.has(cur)) {
    visited.add(cur);
    const it: ItemSnapshot | undefined = getOwn(snap.items, cur);
    if (!it) return null;
    if (it.owner !== null) {
      return getOwn(snap.characters, it.owner)?.location ?? null;
    }
    if (it.container === null) {
      return it.location;
    }
    cur = it.container;
  }
  return null;
}

function resolveItemRootOwner(itemId: string, snap: Snapshot): string | null {
  const visited = new Set<string>();
  let cur: string | null = itemId;
  while (cur !== null && !visited.has(cur)) {
    visited.add(cur);
    const it: ItemSnapshot | undefined = getOwn(snap.items, cur);
    if (!it) return null;
    if (it.owner !== null) return it.owner;
    cur = it.container;
  }
  return null;
}

function isItemAncestorOf(
  possibleAncestorId: string,
  itemId: string,
  snap: Snapshot,
): boolean {
  const visited = new Set<string>();
  let cur: string | null = itemId;
  while (cur !== null && !visited.has(cur)) {
    visited.add(cur);
    const it: ItemSnapshot | undefined = getOwn(snap.items, cur);
    if (!it || it.container === null) return false;
    if (it.container === possibleAncestorId) return true;
    cur = it.container;
  }
  return false;
}

function isItemHiddenFromObserver(
  itemId: string,
  observerId: string,
  observerKnowledge: Record<string, EpistemicState>,
  snap: Snapshot,
  program: CheckedProgram,
): boolean {
  const rootOwner = resolveItemRootOwner(itemId, snap);
  if (rootOwner === observerId) return false;

  const visited = new Set<string>();
  let cur: string | null = itemId;
  while (cur !== null && !visited.has(cur)) {
    visited.add(cur);
    const meta = getOwn(program.itemMeta, cur);
    if (meta) {
      if (meta.secret === true) return true;
      if (typeof meta.secret === "string") {
        if ((getOwn(observerKnowledge, meta.secret) ?? "Unaware") !== "Knows") {
          return true;
        }
      }
    }
    cur = getOwn(snap.items, cur)?.container ?? null;
  }
  return false;
}

function isSameOrAdjacentLocation(
  locA: string | null,
  locB: string | null,
  program: CheckedProgram,
): boolean {
  if (locA === null || locB === null) return false;
  if (locA === locB) return true;
  const adj = getOwn(program.locationAdjacency, locA);
  return adj ? adj.includes(locB) : false;
}

/**
 * Strictly unidirectional observation check:
 * true iff same location, symmetric adjacency, OR observerLoc explicitly monitors targetLoc.
 */
function canObserveLocation(
  observerLoc: string | null,
  targetLoc: string | null,
  program: CheckedProgram,
): boolean {
  if (isSameOrAdjacentLocation(observerLoc, targetLoc, program)) return true;
  if (observerLoc === null || targetLoc === null) return false;
  const monitored = getOwn(program.locationMonitors, observerLoc);
  return monitored ? monitored.includes(targetLoc) : false;
}

function syncContainedItemLocations(
  rootItemId: string,
  newLoc: string | null,
  snap: Snapshot,
  span: Span,
  sceneIdx: number,
  recordBlame: (path: string, span: Span, sceneIndex: number) => void,
): void {
  const queue: string[] = [rootItemId];
  const visited = new Set<string>([rootItemId]);
  while (queue.length > 0) {
    const parentId = queue.shift()!;
    for (const [childId, child] of Object.entries(snap.items)) {
      if (child.container !== parentId || visited.has(childId)) continue;
      visited.add(childId);
      child.location = newLoc;
      recordBlame(`items.${childId}.location`, span, sceneIdx);
      queue.push(childId);
    }
  }
}

type EvalValue = RuntimeValue | Record<string, EpistemicState>;

function isKnowledgeMap(value: EvalValue): value is Record<string, EpistemicState> {
  return value !== null && typeof value === "object";
}

function knowledgeMapsEqual(
  a: Record<string, EpistemicState>,
  b: Record<string, EpistemicState>,
): boolean {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const key of keys) {
    const av: EpistemicState = getOwn(a, key) ?? "Unaware";
    const bv: EpistemicState = getOwn(b, key) ?? "Unaware";
    if (av !== bv) return false;
  }
  return true;
}

function exprUsesPrev(expr: Expr): boolean {
  switch (expr.kind) {
    case "PrevExpr":
      return true;
    case "MemberExpr":
      return exprUsesPrev(expr.object);
    case "IndexExpr":
      return exprUsesPrev(expr.object) || exprUsesPrev(expr.index);
    case "CallExpr":
      return expr.args.some(exprUsesPrev);
    case "QuantifierExpr":
      return (expr.filter !== null && exprUsesPrev(expr.filter)) || exprUsesPrev(expr.body);
    case "CountExpr":
      return expr.filter !== null && exprUsesPrev(expr.filter);
    case "TemporalExpr":
    case "WithinExpr":
      return exprUsesPrev(expr.expr);
    case "UnaryExpr":
      return exprUsesPrev(expr.operand);
    case "BinaryExpr":
      return exprUsesPrev(expr.left) || exprUsesPrev(expr.right);
    default:
      return false;
  }
}

function exprUsesFuture(expr: Expr): boolean {
  switch (expr.kind) {
    case "TemporalExpr":
      return expr.op === "eventually" || exprUsesFuture(expr.expr);
    case "WithinExpr":
      return true;
    case "PrevExpr":
      return exprUsesFuture(expr.target);
    case "MemberExpr":
      return exprUsesFuture(expr.object);
    case "IndexExpr":
      return exprUsesFuture(expr.object) || exprUsesFuture(expr.index);
    case "CallExpr":
      return expr.args.some(exprUsesFuture);
    case "QuantifierExpr":
      return (expr.filter !== null && exprUsesFuture(expr.filter)) || exprUsesFuture(expr.body);
    case "CountExpr":
      return expr.filter !== null && exprUsesFuture(expr.filter);
    case "UnaryExpr":
      return exprUsesFuture(expr.operand);
    case "BinaryExpr":
      return exprUsesFuture(expr.left) || exprUsesFuture(expr.right);
    default:
      return false;
  }
}

function formatCharacterForObserver(
  targetId: string,
  targetPersonaId: string | null,
  observerId: string,
  observerKnowledge: Record<string, EpistemicState>,
  program: CheckedProgram,
): string {
  if (targetPersonaId === null) return targetId;
  if (targetId === observerId) return targetPersonaId;
  const personaMeta = getOwn(program.personas, targetPersonaId);
  if (!personaMeta) return targetId;
  const knowsSecret = (getOwn(observerKnowledge, personaMeta.secret) ?? "Unaware") === "Knows";
  return knowsSecret
    ? `${personaMeta.id} (known to speaker as ${targetId})`
    : personaMeta.id;
}

function formatExprPath(expr: Expr): string | null {
  switch (expr.kind) {
    case "IdentExpr":
      return expr.name;
    case "PrevExpr": {
      const inner = formatExprPath(expr.target);
      return inner ? `prev.${inner}` : null;
    }
    case "MemberExpr": {
      const obj = formatExprPath(expr.object);
      const sep = expr.optional ? "?." : ".";
      return obj ? `${obj}${sep}${expr.property.name}` : null;
    }
    case "IndexExpr": {
      const obj = formatExprPath(expr.object);
      const idx = formatExprPath(expr.index);
      return obj && idx ? `${obj}[${idx}]` : null;
    }
    default:
      return null;
  }
}

function collectRuleStateValues(
  expr: Expr,
  program: CheckedProgram,
  prevSnap: Snapshot,
  currSnap: Snapshot,
): RuleStateValue[] {
  const seen = new Set<string>();
  const values: RuleStateValue[] = [];

  const recordPath = (target: Expr): void => {
    const path = formatExprPath(target);
    if (!path || seen.has(path)) return;
    try {
      const val = evaluateExpr(target, program, prevSnap, currSnap);
      if (isKnowledgeMap(val)) return;
      seen.add(path);
      values.push({ path, value: val });
    } catch {
      // Skip paths that fail to evaluate
    }
  };

  const walk = (node: Expr): void => {
    switch (node.kind) {
      case "PrevExpr":
        recordPath(node);
        return;
      case "IndexExpr":
        recordPath(node);
        return;
      case "MemberExpr":
        recordPath(node);
        return;
      case "CallExpr":
        for (const arg of node.args) walk(arg);
        return;
      case "QuantifierExpr":
      case "CountExpr":
        // Bound variables are not top-level snapshot paths
        return;
      case "UnaryExpr":
        walk(node.operand);
        return;
      case "BinaryExpr":
        walk(node.left);
        walk(node.right);
        return;
      default:
        return;
    }
  };

  walk(expr);
  return values;
}

function isEntityActiveAtScene(
  program: CheckedProgram,
  kind: "characters" | "items" | "facts" | "personas",
  id: string,
  activeSceneIdx: number | undefined,
): boolean {
  if (activeSceneIdx === undefined || !program.entityActiveFromScene) return true;
  const start = getOwn(program.entityActiveFromScene[kind], id);
  return start === undefined || start <= activeSceneIdx;
}

function resolveRuntimeDomain(
  domainName: string,
  program: CheckedProgram,
  currSnap: Snapshot,
  activeSceneIdx?: number,
): string[] {
  switch (domainName) {
    case "Character":
      return Object.keys(currSnap.characters).filter((id) =>
        isEntityActiveAtScene(program, "characters", id, activeSceneIdx),
      );
    case "Item":
      return Object.keys(currSnap.items).filter((id) =>
        isEntityActiveAtScene(program, "items", id, activeSceneIdx),
      );
    case "Location":
      return program.locations;
    case "Fact":
      return Object.keys(program.facts).filter((id) =>
        isEntityActiveAtScene(program, "facts", id, activeSceneIdx),
      );
    case "Persona":
      return Object.keys(program.personas).filter((id) =>
        isEntityActiveAtScene(program, "personas", id, activeSceneIdx),
      );
    default: {
      const members = getOwn(program.traitMembers, domainName) ?? [];
      if (activeSceneIdx === undefined || !program.entityActiveFromScene) return members;
      return members.filter((id) => {
        const sym = program.symbols.get(id);
        if (sym?.kind === "Character") {
          return isEntityActiveAtScene(program, "characters", id, activeSceneIdx);
        }
        if (sym?.kind === "Item") {
          return isEntityActiveAtScene(program, "items", id, activeSceneIdx);
        }
        return true;
      });
    }
  }
}

export interface VacuityTracker {
  targetImplies: Expr | null;
  fired: boolean;
  evaluatedCount: number;
}

function findTrackedImplies(expr: Expr): Expr | null {
  let curr = expr;
  while (curr.kind === "QuantifierExpr" && curr.quantifier === "forall") {
    curr = curr.body;
  }
  if (curr.kind === "BinaryExpr" && curr.op === "implies") {
    return curr;
  }
  return null;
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

const CANONICAL_EXPR_KEY_CACHE = new WeakMap<Expr, string>();

function formatCanonicalExprKey(expr: Expr): string {
  const cached = CANONICAL_EXPR_KEY_CACHE.get(expr);
  if (cached !== undefined) return cached;
  let result: string;
  switch (expr.kind) {
    case "BoolLit":
    case "IntLit":
    case "FloatLit":
      result = String(expr.value);
      break;
    case "StringLit":
      result = JSON.stringify(expr.value);
      break;
    case "NullLit":
      result = "null";
      break;
    case "IdentExpr":
      result = expr.name;
      break;
    case "PrevExpr":
      result = `(prev.${formatCanonicalExprKey(expr.target)})`;
      break;
    case "MemberExpr":
      result = `(${formatCanonicalExprKey(expr.object)}${expr.optional ? "?." : "."}${expr.property.name})`;
      break;
    case "IndexExpr":
      result = `(${formatCanonicalExprKey(expr.object)}[${formatCanonicalExprKey(expr.index)}])`;
      break;
    case "CallExpr":
      result = `${expr.callee.name}(${expr.args.map(formatCanonicalExprKey).join(",")})`;
      break;
    case "UnaryExpr":
      result = `(${expr.op}${formatCanonicalExprKey(expr.operand)})`;
      break;
    case "BinaryExpr":
      result = `(${formatCanonicalExprKey(expr.left)} ${expr.op} ${formatCanonicalExprKey(expr.right)})`;
      break;
    case "QuantifierExpr": {
      const binds = expr.bindings.map((b) => `${b.name.name}:${b.domain.name}`).join(",");
      const flt = expr.filter ? ` where ${formatCanonicalExprKey(expr.filter)}` : "";
      result = `(${expr.quantifier} ${binds}${flt} => ${formatCanonicalExprKey(expr.body)})`;
      break;
    }
    case "CountExpr": {
      const binds = expr.bindings.map((b) => `${b.name.name}:${b.domain.name}`).join(",");
      const flt = expr.filter ? ` where ${formatCanonicalExprKey(expr.filter)}` : "";
      result = `count(${binds}${flt})`;
      break;
    }
    case "TemporalExpr":
      result = `${expr.op}(${formatCanonicalExprKey(expr.expr)})`;
      break;
    case "WithinExpr":
      result = `within(${expr.steps},${formatCanonicalExprKey(expr.expr)})`;
      break;
  }
  CANONICAL_EXPR_KEY_CACHE.set(expr, result);
  return result;
}

function buildOnceLatchKey(
  expr: Expr,
  env?: ReadonlyMap<string, RuntimeValue>,
): string {
  const base = `once:${formatCanonicalExprKey(expr)}`;
  if (!env || env.size === 0) return base;
  const parts = [...env.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([k, v]) => `${k}=${String(v)}`);
  return `${base}|${parts.join(",")}`;
}

function inferRuntimeValueType(val: RuntimeValue, program: CheckedProgram): KanonType {
  if (val === null) return TYPE_NULL;
  if (typeof val === "boolean") return TYPE_BOOL;
  if (typeof val === "number") return Number.isInteger(val) ? TYPE_INT : TYPE_FLOAT;
  const sym = program.symbols.get(val);
  if (sym?.kind === "Location") return TYPE_LOCATION;
  if (sym?.kind === "Character") return TYPE_CHARACTER;
  if (sym?.kind === "Item") return TYPE_ITEM;
  if (sym?.kind === "Fact") return TYPE_FACT;
  if (sym?.kind === "Persona") return TYPE_PERSONA;
  if (
    val === "Unaware" ||
    val === "Suspects" ||
    val === "Believes" ||
    val === "Disbelieves" ||
    val === "Knows" ||
    val === "KnowsFalse"
  ) {
    return TYPE_EPISTEMIC;
  }
  return TYPE_STRING;
}

function isRuntimeValueAssignable(
  expected: KanonType,
  val: RuntimeValue,
  program: CheckedProgram,
): boolean {
  const actual = inferRuntimeValueType(val, program);
  if (isAssignable(expected, actual)) return true;
  const inner = expected.kind === "Optional" ? expected.inner : expected;
  if (inner.kind === "Trait" && typeof val === "string") {
    const members = getOwn(program.traitMembers, inner.name);
    if (members && members.includes(val)) return true;
  }
  return false;
}

function isExprFreeOfBoundVars(expr: Expr, bound: ReadonlySet<string>): boolean {
  if (bound.size === 0) return true;
  switch (expr.kind) {
    case "IdentExpr":
      return !bound.has(expr.name);
    case "PrevExpr":
      return isExprFreeOfBoundVars(expr.target, bound);
    case "MemberExpr":
      return isExprFreeOfBoundVars(expr.object, bound);
    case "IndexExpr":
      return isExprFreeOfBoundVars(expr.object, bound) && isExprFreeOfBoundVars(expr.index, bound);
    case "CallExpr":
      return expr.args.every((a) => isExprFreeOfBoundVars(a, bound));
    case "QuantifierExpr": {
      const next = new Set(bound);
      for (const b of expr.bindings) next.delete(b.name.name);
      return (
        (expr.filter === null || isExprFreeOfBoundVars(expr.filter, next)) &&
        isExprFreeOfBoundVars(expr.body, next)
      );
    }
    case "CountExpr": {
      const next = new Set(bound);
      for (const b of expr.bindings) next.delete(b.name.name);
      return expr.filter === null || isExprFreeOfBoundVars(expr.filter, next);
    }
    case "TemporalExpr":
    case "WithinExpr":
      return isExprFreeOfBoundVars(expr.expr, bound);
    case "UnaryExpr":
      return isExprFreeOfBoundVars(expr.operand, bound);
    case "BinaryExpr":
      return isExprFreeOfBoundVars(expr.left, bound) && isExprFreeOfBoundVars(expr.right, bound);
    default:
      return true;
  }
}

function collectUnquantifiedOnceExprs(
  expr: Expr,
  out: Extract<Expr, { kind: "TemporalExpr" }>[],
  bound: ReadonlySet<string> = new Set<string>(),
): void {
  switch (expr.kind) {
    case "TemporalExpr":
      if (expr.op === "once" && isExprFreeOfBoundVars(expr.expr, bound)) {
        out.push(expr);
      } else {
        collectUnquantifiedOnceExprs(expr.expr, out, bound);
      }
      return;
    case "WithinExpr":
      collectUnquantifiedOnceExprs(expr.expr, out, bound);
      return;
    case "PrevExpr":
      collectUnquantifiedOnceExprs(expr.target, out, bound);
      return;
    case "MemberExpr":
      collectUnquantifiedOnceExprs(expr.object, out, bound);
      return;
    case "IndexExpr":
      collectUnquantifiedOnceExprs(expr.object, out, bound);
      collectUnquantifiedOnceExprs(expr.index, out, bound);
      return;
    case "CallExpr":
      for (const a of expr.args) collectUnquantifiedOnceExprs(a, out, bound);
      return;
    case "QuantifierExpr": {
      const next = new Set(bound);
      for (const b of expr.bindings) next.add(b.name.name);
      if (expr.filter) collectUnquantifiedOnceExprs(expr.filter, out, next);
      collectUnquantifiedOnceExprs(expr.body, out, next);
      return;
    }
    case "CountExpr": {
      const next = new Set(bound);
      for (const b of expr.bindings) next.add(b.name.name);
      if (expr.filter) collectUnquantifiedOnceExprs(expr.filter, out, next);
      return;
    }
    case "UnaryExpr":
      collectUnquantifiedOnceExprs(expr.operand, out, bound);
      return;
    case "BinaryExpr":
      collectUnquantifiedOnceExprs(expr.left, out, bound);
      collectUnquantifiedOnceExprs(expr.right, out, bound);
      return;
    default:
      return;
  }
}

export function evaluateExpr(
  expr: Expr,
  program: CheckedProgram,
  prevSnap: Snapshot,
  currSnap: Snapshot,
  env?: ReadonlyMap<string, RuntimeValue>,
  vacuityTracker?: VacuityTracker,
  traceCtx?: TraceContext,
): EvalValue {
  switch (expr.kind) {
    case "BoolLit":
      return expr.value;
    case "IntLit":
      return expr.value;
    case "FloatLit":
      return expr.value;
    case "StringLit":
      return expr.value;
    case "NullLit":
      return null;
    case "IdentExpr":
      if (env && env.has(expr.name)) {
        return env.get(expr.name)!;
      }
      // Entities and epistemic literals evaluate to their string IDs
      return expr.name;
    case "PrevExpr":
      return evaluateExpr(expr.target, program, prevSnap, prevSnap, env, vacuityTracker, traceCtx);
    case "MemberExpr": {
      const prop = expr.property.name;
      if (
        expr.object.kind === "IdentExpr" &&
        expr.object.name === "world" &&
        !(env && env.has("world"))
      ) {
        return getOwn(currSnap.world, prop) ?? null;
      }
      const objVal = evaluateExpr(expr.object, program, prevSnap, currSnap, env, vacuityTracker, traceCtx);
      if (objVal === null) {
        if (expr.optional) {
          return null;
        }
        throw new EvalRuntimeError(
          "NullableAccessError",
          `Cannot access property '${prop}' on null.`,
          expr.span,
          `Guard this access against null or use optional chaining '?.${prop}'.`,
        );
      }
      if (typeof objVal !== "string") {
        throw new EvalRuntimeError(
          "TypeMismatchError",
          `Cannot access property '${prop}' on value '${String(objVal)}'.`,
          expr.span,
        );
      }
      const sym = program.symbols.get(objVal);
      if (sym?.kind === "Character") {
        const ch = getOwn(currSnap.characters, sym.name);
        const meta = getOwn(program.characterMeta, sym.name);
        if (prop === "alive") return ch?.alive ?? false;
        if (prop === "location") return ch?.location ?? null;
        if (prop === "persona") return ch?.persona ?? null;
        if (prop === "attached_to") return ch?.attached_to ?? null;
        if (prop === "knowledge") return ch?.knowledge ?? {};
        if (prop === "name") return meta?.name ?? sym.name;
        if (prop === "bio") return meta?.bio ?? "";
        if (prop === "arc") return ch?.arc ?? "";
        if (prop === "goal") return ch?.goal ?? "";
        if (meta && hasOwn(meta.consts, prop)) return getOwn(meta.consts, prop) ?? null;
        if (ch && hasOwn(ch.custom, prop)) return getOwn(ch.custom, prop) ?? null;
        return null;
      }
      if (sym?.kind === "Item") {
        const it = getOwn(currSnap.items, sym.name);
        const meta = getOwn(program.itemMeta, sym.name);
        if (prop === "owner") return it?.owner ?? null;
        if (prop === "container") return it?.container ?? null;
        if (prop === "location") {
          return resolveEffectiveItemLocation(sym.name, currSnap);
        }
        if (prop === "destroyed") return Boolean(it?.destroyed);
        if (prop === "name") return meta?.name ?? sym.name;
        if (meta && hasOwn(meta.consts, prop)) return getOwn(meta.consts, prop) ?? null;
        if (it && hasOwn(it.custom, prop)) return getOwn(it.custom, prop) ?? null;
        return null;
      }
      if (sym?.kind === "Fact") {
        const fact = getOwn(program.facts, sym.name);
        if (prop === "truth") {
          return getOwn(currSnap.factTruths, sym.name) ?? fact?.staticTruth ?? false;
        }
        if (prop === "public") {
          return getOwn(currSnap.publicFacts, sym.name) ?? fact?.initialPublic ?? false;
        }
        if (prop === "description") return fact?.description ?? "";
        return null;
      }
      if (sym?.kind === "Persona") {
        const pMeta = getOwn(program.personas, sym.name);
        if (!pMeta) return null;
        const owner = getOwn(currSnap.characters, pMeta.character);
        if (prop === "character") return pMeta.character;
        if (prop === "active") return owner?.persona === pMeta.id;
        if (prop === "secret") return pMeta.secret;
        if (prop === "name") return pMeta.name;
        if (prop === "bio") return pMeta.bio;
        if (prop === "alive") return owner?.alive ?? false;
        if (prop === "location") return owner?.location ?? null;
        return null;
      }
      throw new EvalRuntimeError(
        "TypeMismatchError",
        `Cannot access property '${prop}' on '${objVal}'.`,
        expr.span,
      );
    }
    case "IndexExpr": {
      const obj = evaluateExpr(expr.object, program, prevSnap, currSnap, env, undefined, traceCtx);
      const idx = evaluateExpr(expr.index, program, prevSnap, currSnap, env, undefined, traceCtx);
      if (isKnowledgeMap(obj) && typeof idx === "string") {
        // Unlisted facts always default to "Unaware"
        return getOwn(obj, idx) ?? "Unaware";
      }
      return "Unaware";
    }
    case "CallExpr": {
      if (expr.callee.name === "adjacent") {
        const a = evaluateExpr(expr.args[0]!, program, prevSnap, currSnap, env, undefined, traceCtx);
        const b = evaluateExpr(expr.args[1]!, program, prevSnap, currSnap, env, undefined, traceCtx);
        if (typeof a !== "string" || typeof b !== "string") return false;
        const adj = getOwn(program.locationAdjacency, a);
        return adj ? adj.includes(b) : false;
      }
      const pred = getOwn(program.predicates, expr.callee.name);
      if (!pred) {
        throw new EvalRuntimeError(
          "UndefinedSymbolError",
          `Undefined predicate '${expr.callee.name}'.`,
          expr.callee.span,
        );
      }
      const callEnv = new Map<string, RuntimeValue>();
      for (let i = 0; i < pred.params.length; i++) {
        const param = pred.params[i]!;
        const argVal = evaluateExpr(expr.args[i]!, program, prevSnap, currSnap, env, undefined, traceCtx);
        callEnv.set(param.name, argVal as RuntimeValue);
      }
      return Boolean(evaluateExpr(pred.body, program, prevSnap, currSnap, callEnv, undefined, traceCtx));
    }
    case "QuantifierExpr": {
      const childEnv = new Map<string, RuntimeValue>(env);
      const domains = expr.bindings.map((b) =>
        resolveRuntimeDomain(b.domain.name, program, currSnap, traceCtx?.activeSceneIdx),
      );
      const evalAt = (depth: number): boolean => {
        if (depth === expr.bindings.length) {
          if (expr.filter !== null) {
            const match = Boolean(
              evaluateExpr(expr.filter, program, prevSnap, currSnap, childEnv, undefined, traceCtx),
            );
            if (!match) {
              return expr.quantifier === "forall";
            }
          }
          return Boolean(
            evaluateExpr(expr.body, program, prevSnap, currSnap, childEnv, vacuityTracker, traceCtx),
          );
        }
        const varName = expr.bindings[depth]!.name.name;
        const domain = domains[depth]!;
        for (const member of domain) {
          childEnv.set(varName, member);
          const result = evalAt(depth + 1);
          if (expr.quantifier === "forall" && !result) return false;
          if (expr.quantifier === "exists" && result) return true;
        }
        return expr.quantifier === "forall";
      };
      return evalAt(0);
    }
    case "CountExpr": {
      const childEnv = new Map<string, RuntimeValue>(env);
      const domains = expr.bindings.map((b) =>
        resolveRuntimeDomain(b.domain.name, program, currSnap, traceCtx?.activeSceneIdx),
      );
      let total = 0;
      const countAt = (depth: number): void => {
        if (depth === expr.bindings.length) {
          if (expr.filter === null) {
            total += 1;
            return;
          }
          if (Boolean(evaluateExpr(expr.filter, program, prevSnap, currSnap, childEnv, undefined, traceCtx))) {
            total += 1;
          }
          return;
        }
        const varName = expr.bindings[depth]!.name.name;
        const domain = domains[depth]!;
        for (const member of domain) {
          childEnv.set(varName, member);
          countAt(depth + 1);
        }
      };
      countAt(0);
      return total;
    }
    case "TemporalExpr": {
      if (!traceCtx) {
        return false;
      }
      if (expr.op === "once") {
        const latchKey = traceCtx.latchedOnce ? buildOnceLatchKey(expr, env) : null;
        if (latchKey !== null && traceCtx.latchedOnce!.get(latchKey) === true) {
          return true;
        }
        if (traceCtx.incrementalOnly) {
          const hit = Boolean(evaluateExpr(expr.expr, program, currSnap, currSnap, env, undefined, traceCtx));
          if (hit && latchKey !== null) {
            traceCtx.latchedOnce!.set(latchKey, true);
          }
          return hit;
        }
        for (let k = 0; k <= traceCtx.currentIndex; k++) {
          const s = traceCtx.snapshots[k]!;
          const histCtx: TraceContext = {
            ...traceCtx,
            currentIndex: k,
            ...(traceCtx.snapshotSceneIndices && traceCtx.snapshotSceneIndices[k] !== undefined
              ? { activeSceneIdx: traceCtx.snapshotSceneIndices[k] }
              : {}),
          };
          if (Boolean(evaluateExpr(expr.expr, program, s, s, env, undefined, histCtx))) {
            if (latchKey !== null) {
              traceCtx.latchedOnce!.set(latchKey, true);
            }
            return true;
          }
        }
        return false;
      }
      // eventually
      for (let k = traceCtx.currentIndex; k < traceCtx.snapshots.length; k++) {
        const s = traceCtx.snapshots[k]!;
        const histCtx: TraceContext = {
          ...traceCtx,
          currentIndex: k,
          ...(traceCtx.snapshotSceneIndices && traceCtx.snapshotSceneIndices[k] !== undefined
            ? { activeSceneIdx: traceCtx.snapshotSceneIndices[k] }
            : {}),
        };
        if (Boolean(evaluateExpr(expr.expr, program, s, s, env, undefined, histCtx))) {
          return true;
        }
      }
      if (traceCtx.optimisticOpenFuture) {
        return true;
      }
      return false;
    }
    case "WithinExpr": {
      if (!traceCtx) {
        return false;
      }
      const end = Math.min(traceCtx.currentIndex + expr.steps, traceCtx.snapshots.length - 1);
      for (let k = traceCtx.currentIndex; k <= end; k++) {
        const s = traceCtx.snapshots[k]!;
        const histCtx: TraceContext = {
          ...traceCtx,
          currentIndex: k,
          ...(traceCtx.snapshotSceneIndices && traceCtx.snapshotSceneIndices[k] !== undefined
            ? { activeSceneIdx: traceCtx.snapshotSceneIndices[k] }
            : {}),
        };
        if (Boolean(evaluateExpr(expr.expr, program, s, s, env, undefined, histCtx))) {
          return true;
        }
      }
      if (
        traceCtx.optimisticOpenFuture &&
        traceCtx.currentIndex + expr.steps >= traceCtx.snapshots.length
      ) {
        return true;
      }
      return false;
    }
    case "UnaryExpr": {
      const val = evaluateExpr(expr.operand, program, prevSnap, currSnap, env, undefined, traceCtx);
      if (expr.op === "!") return !Boolean(val);
      const neg = -Number(val);
      return Object.is(neg, -0) ? 0 : neg;
    }
    case "BinaryExpr": {
      // Short-circuit boolean operators
      if (expr.op === "implies") {
        const left = Boolean(evaluateExpr(expr.left, program, prevSnap, currSnap, env, undefined, traceCtx));
        if (!left) return true;
        if (vacuityTracker && vacuityTracker.targetImplies === expr) {
          vacuityTracker.fired = true;
        }
        return Boolean(evaluateExpr(expr.right, program, prevSnap, currSnap, env, undefined, traceCtx));
      }
      if (expr.op === "&&") {
        const left = Boolean(evaluateExpr(expr.left, program, prevSnap, currSnap, env, undefined, traceCtx));
        if (!left) return false;
        return Boolean(evaluateExpr(expr.right, program, prevSnap, currSnap, env, undefined, traceCtx));
      }
      if (expr.op === "||") {
        const left = Boolean(evaluateExpr(expr.left, program, prevSnap, currSnap, env, undefined, traceCtx));
        if (left) return true;
        return Boolean(evaluateExpr(expr.right, program, prevSnap, currSnap, env, undefined, traceCtx));
      }

      const left = evaluateExpr(expr.left, program, prevSnap, currSnap, env, undefined, traceCtx);
      const right = evaluateExpr(expr.right, program, prevSnap, currSnap, env, undefined, traceCtx);

      switch (expr.op) {
        case "==":
          if (isKnowledgeMap(left) && isKnowledgeMap(right)) {
            return knowledgeMapsEqual(left, right);
          }
          return left === right;
        case "!=":
          if (isKnowledgeMap(left) && isKnowledgeMap(right)) {
            return !knowledgeMapsEqual(left, right);
          }
          return left !== right;
        case "<":
          return Number(left) < Number(right);
        case "<=":
          return Number(left) <= Number(right);
        case ">":
          return Number(left) > Number(right);
        case ">=":
          return Number(left) >= Number(right);
        case "+": {
          const sum = Number(left) + Number(right);
          if (!Number.isFinite(sum)) {
            throw new EvalRuntimeError("NumericOverflowError", "Arithmetic addition overflowed finite range.", expr.span);
          }
          return Object.is(sum, -0) ? 0 : sum;
        }
        case "-": {
          const diff = Number(left) - Number(right);
          if (!Number.isFinite(diff)) {
            throw new EvalRuntimeError("NumericOverflowError", "Arithmetic subtraction overflowed finite range.", expr.span);
          }
          return Object.is(diff, -0) ? 0 : diff;
        }
        case "*": {
          const prod = Number(left) * Number(right);
          if (!Number.isFinite(prod)) {
            throw new EvalRuntimeError("NumericOverflowError", "Arithmetic multiplication overflowed finite range.", expr.span);
          }
          return Object.is(prod, -0) ? 0 : prod;
        }
        case "/": {
          const denom = Number(right);
          if (denom === 0) {
            throw new EvalRuntimeError(
              "DivisionByZeroError",
              "Division by zero.",
              expr.span,
              "Guard the denominator (e.g. `d != 0 implies ...`) or ensure it is non-zero before dividing.",
            );
          }
          const raw = Number(left) / denom;
          if (!Number.isFinite(raw)) {
            throw new EvalRuntimeError("NumericOverflowError", "Arithmetic division overflowed finite range.", expr.span);
          }
          const resolvedType = program.exprTypes?.get(expr);
          if (resolvedType?.kind === "Primitive" && resolvedType.name === "Int") {
            const truncated = Math.trunc(raw);
            return Object.is(truncated, -0) ? 0 : truncated;
          }
          return Object.is(raw, -0) ? 0 : raw;
        }
      }
    }
  }
}

interface PendingDialogueDraft {
  scene: string;
  timeline?: "flashback" | "flashforward";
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

interface FailureExplanation {
  counterexample: Record<string, RuntimeValue>;
  trace: string[];
  touchedPaths: Set<string>;
}

function formatConcreteValue(val: EvalValue): string {
  if (val === null) return "null";
  if (typeof val === "object") return JSON.stringify(val);
  return String(val);
}

function formatExprText(expr: Expr): string {
  switch (expr.kind) {
    case "BoolLit":
    case "IntLit":
    case "FloatLit":
      return String(expr.value);
    case "StringLit":
      return JSON.stringify(expr.value);
    case "NullLit":
      return "null";
    case "IdentExpr":
      return expr.name;
    case "PrevExpr":
      return `prev.${formatExprText(expr.target)}`;
    case "MemberExpr":
      return `${formatExprText(expr.object)}${expr.optional ? "?." : "."}${expr.property.name}`;
    case "IndexExpr":
      return `${formatExprText(expr.object)}[${formatExprText(expr.index)}]`;
    case "CallExpr":
      return `${expr.callee.name}(${expr.args.map(formatExprText).join(", ")})`;
    case "UnaryExpr":
      return `${expr.op}${formatExprText(expr.operand)}`;
    case "BinaryExpr":
      return `${formatExprText(expr.left)} ${expr.op} ${formatExprText(expr.right)}`;
    case "QuantifierExpr": {
      const binds = expr.bindings.map((b) => `${b.name.name}: ${b.domain.name}`).join(", ");
      const flt = expr.filter ? ` where ${formatExprText(expr.filter)}` : "";
      return `${expr.quantifier} ${binds}${flt} => ${formatExprText(expr.body)}`;
    }
    case "CountExpr": {
      const binds = expr.bindings.map((b) => `${b.name.name}: ${b.domain.name}`).join(", ");
      const flt = expr.filter ? ` where ${formatExprText(expr.filter)}` : "";
      return `count(${binds}${flt})`;
    }
    case "TemporalExpr":
      return `${expr.op}(${formatExprText(expr.expr)})`;
    case "WithinExpr":
      return `within(${expr.steps}, ${formatExprText(expr.expr)})`;
  }
}

function collectBlamePaths(
  expr: Expr,
  program: CheckedProgram,
  prevSnap: Snapshot,
  currSnap: Snapshot,
  env: ReadonlyMap<string, RuntimeValue> | undefined,
  out: Set<string>,
): void {
  const resolveObj = (node: Expr): string | null => {
    try {
      const v = evaluateExpr(node, program, prevSnap, currSnap, env);
      return typeof v === "string" ? v : null;
    } catch {
      return null;
    }
  };

  switch (expr.kind) {
    case "PrevExpr":
      // prev.* references the previous snapshot, not mutations in the current scene
      return;
    case "MemberExpr": {
      const prop = expr.property.name;
      if (
        expr.object.kind === "IdentExpr" &&
        expr.object.name === "world" &&
        !(env && env.has("world"))
      ) {
        out.add(`world.${prop}`);
        return;
      }
      collectBlamePaths(expr.object, program, prevSnap, currSnap, env, out);
      const objId = resolveObj(expr.object);
      if (!objId) return;
      const sym = program.symbols.get(objId);
      if (sym?.kind === "Character") {
        if (
          prop === "alive" ||
          prop === "location" ||
          prop === "persona" ||
          prop === "attached_to" ||
          prop === "goal" ||
          prop === "arc"
        ) {
          out.add(`characters.${sym.name}.${prop}`);
        } else if (prop !== "knowledge" && prop !== "name" && prop !== "bio") {
          out.add(`characters.${sym.name}.custom.${prop}`);
        }
      } else if (sym?.kind === "Item") {
        if (prop === "owner" || prop === "container" || prop === "location" || prop === "destroyed") {
          out.add(`items.${sym.name}.${prop}`);
        } else {
          out.add(`items.${sym.name}.custom.${prop}`);
        }
      } else if (sym?.kind === "Fact" && prop === "truth") {
        out.add(`facts.${sym.name}.truth`);
      } else if (sym?.kind === "Fact" && prop === "public") {
        out.add(`facts.${sym.name}.public`);
      } else if (sym?.kind === "Persona") {
        const pMeta = getOwn(program.personas, sym.name);
        if (pMeta) {
          if (prop === "active") out.add(`characters.${pMeta.character}.persona`);
          else if (prop === "alive" || prop === "location") {
            out.add(`characters.${pMeta.character}.${prop}`);
          }
        }
      }
      return;
    }
    case "IndexExpr": {
      if (expr.object.kind === "MemberExpr" && expr.object.property.name === "knowledge") {
        const charId = resolveObj(expr.object.object);
        const factId = resolveObj(expr.index);
        if (charId && factId) {
          out.add(`characters.${charId}.knowledge[${factId}]`);
        }
      }
      return;
    }
    case "CallExpr": {
      for (const arg of expr.args) {
        collectBlamePaths(arg, program, prevSnap, currSnap, env, out);
      }
      const pred = getOwn(program.predicates, expr.callee.name);
      if (pred) {
        const callEnv = new Map<string, RuntimeValue>();
        for (let i = 0; i < pred.params.length; i++) {
          const val = resolveObj(expr.args[i]!);
          if (val !== null) callEnv.set(pred.params[i]!.name, val);
        }
        collectBlamePaths(pred.body, program, prevSnap, currSnap, callEnv, out);
      }
      return;
    }
    case "UnaryExpr":
      collectBlamePaths(expr.operand, program, prevSnap, currSnap, env, out);
      return;
    case "BinaryExpr":
      collectBlamePaths(expr.left, program, prevSnap, currSnap, env, out);
      collectBlamePaths(expr.right, program, prevSnap, currSnap, env, out);
      return;
    case "TemporalExpr":
    case "WithinExpr":
      collectBlamePaths(expr.expr, program, prevSnap, currSnap, env, out);
      return;
    default:
      return;
  }
}

function formatConcreteDetails(
  expr: Expr,
  program: CheckedProgram,
  prevSnap: Snapshot,
  currSnap: Snapshot,
  env: ReadonlyMap<string, RuntimeValue> | undefined,
): string {
  const details: string[] = [];
  const seen = new Set<string>();

  const record = (node: Expr): void => {
    try {
      const label =
        node.kind === "MemberExpr" && node.object.kind === "IdentExpr" && env?.has(node.object.name)
          ? `${String(env.get(node.object.name))}${node.optional ? "?." : "."}${node.property.name}`
          : node.kind === "PrevExpr"
            ? formatExprText(node)
            : formatExprText(node);
      if (seen.has(label)) return;
      const val = evaluateExpr(node, program, prevSnap, currSnap, env);
      if (isKnowledgeMap(val)) return;
      seen.add(label);
      details.push(`${label} == ${formatConcreteValue(val)}`);
    } catch {
      // Ignore detail errors
    }
  };

  const walk = (node: Expr): void => {
    switch (node.kind) {
      case "PrevExpr":
      case "IndexExpr":
      case "MemberExpr":
        record(node);
        return;
      case "UnaryExpr":
        walk(node.operand);
        return;
      case "BinaryExpr":
        walk(node.left);
        walk(node.right);
        return;
      case "CallExpr":
        for (const a of node.args) walk(a);
        return;
      default:
        return;
    }
  };

  walk(expr);
  return details.join(", ");
}

function explainFailure(
  expr: Expr,
  program: CheckedProgram,
  prevSnap: Snapshot,
  currSnap: Snapshot,
  env?: ReadonlyMap<string, RuntimeValue>,
  traceCtx?: TraceContext,
): FailureExplanation {
  const counterexample: Record<string, RuntimeValue> = {};
  const trace: string[] = [];
  const touchedPaths = new Set<string>();

  const safeEval = (node: Expr, activeEnv: ReadonlyMap<string, RuntimeValue> | undefined): EvalValue | undefined => {
    try {
      return evaluateExpr(node, program, prevSnap, currSnap, activeEnv, undefined, traceCtx);
    } catch {
      return undefined;
    }
  };

  const visit = (node: Expr, activeEnv: ReadonlyMap<string, RuntimeValue> | undefined): void => {
    if (node.kind === "QuantifierExpr" && node.quantifier === "forall") {
      const childEnv = new Map<string, RuntimeValue>(activeEnv);
      const domains = node.bindings.map((b) =>
        resolveRuntimeDomain(b.domain.name, program, currSnap, traceCtx?.activeSceneIdx),
      );
      let witness: Map<string, RuntimeValue> | null = null;
      const findWitness = (depth: number): void => {
        if (witness) return;
        if (depth === node.bindings.length) {
          if (node.filter !== null) {
            const match = safeEval(node.filter, childEnv);
            if (!match) return;
          }
          const ok = safeEval(node.body, childEnv);
          if (ok === false) {
            witness = new Map(childEnv);
          }
          return;
        }
        const varName = node.bindings[depth]!.name.name;
        const domain = domains[depth]!;
        for (const member of domain) {
          childEnv.set(varName, member);
          findWitness(depth + 1);
          if (witness) return;
        }
      };
      findWitness(0);
      if (witness) {
        const w: Map<string, RuntimeValue> = witness;
        for (const b of node.bindings) {
          setOwn(counterexample, b.name.name, w.get(b.name.name) ?? null);
        }
        visit(node.body, w);
      }
      return;
    }

    if (node.kind === "BinaryExpr" && node.op === "implies") {
      const lVal = safeEval(node.left, activeEnv);
      const rVal = safeEval(node.right, activeEnv);
      if (lVal === true && rVal === false) {
        const lDetails = formatConcreteDetails(node.left, program, prevSnap, currSnap, activeEnv);
        trace.push(
          `${formatExprText(node.left)} => true${lDetails ? ` (${lDetails})` : ""}`,
        );
        collectBlamePaths(node.left, program, prevSnap, currSnap, activeEnv, touchedPaths);
        if (
          node.right.kind === "BinaryExpr" &&
          (node.right.op === "&&" || node.right.op === "||" || node.right.op === "implies")
        ) {
          visit(node.right, activeEnv);
        } else {
          const rDetails = formatConcreteDetails(node.right, program, prevSnap, currSnap, activeEnv);
          trace.push(
            `${formatExprText(node.right)} => false${rDetails ? ` (${rDetails})` : ""}`,
          );
          collectBlamePaths(node.right, program, prevSnap, currSnap, activeEnv, touchedPaths);
        }
        trace.push("(true implies false) => false");
        return;
      }
    }

    if (node.kind === "BinaryExpr" && node.op === "&&") {
      const lVal = safeEval(node.left, activeEnv);
      if (lVal === false) {
        visit(node.left, activeEnv);
        return;
      }
      const rVal = safeEval(node.right, activeEnv);
      if (rVal === false) {
        visit(node.right, activeEnv);
        return;
      }
    }

    if (node.kind === "BinaryExpr" && node.op === "||") {
      visit(node.left, activeEnv);
      visit(node.right, activeEnv);
      return;
    }

    const val = safeEval(node, activeEnv);
    const details = formatConcreteDetails(node, program, prevSnap, currSnap, activeEnv);
    trace.push(
      `${formatExprText(node)} => ${val === undefined ? "error" : formatConcreteValue(val)}${details ? ` (${details})` : ""}`,
    );
    collectBlamePaths(node, program, prevSnap, currSnap, activeEnv, touchedPaths);
  };

  visit(expr, env);
  return { counterexample, trace, touchedPaths };
}

export function execute(program: CheckedProgram, options?: ExecuteOptions): ExecutionResult {
  const targetStartSceneIndex = options?.targetStartSceneIndex ?? 0;
  const finale = options?.finale ?? false;
  const strict = options?.strict ?? false;
  const initialState = options?.initialState;
  const maxAuditFacts = Math.max(1, Math.floor(options?.maxAuditFacts ?? 25));
  const auditScopeMode = options?.auditScope ?? "auto";
  const shouldScopeAudit = (
    totalFacts: number,
    totalWorldVars: number,
    totalItems = 0,
  ): boolean => {
    if (auditScopeMode === "full") return false;
    if (auditScopeMode === "scoped") return true;
    return totalFacts > 15 || totalWorldVars > 10 || totalItems > 8;
  };
  const getLawStartScene = (lawId: string): number =>
    options?.lawActiveFromScene?.get(lawId) ?? 0;

  const diagnostics: Diagnostic[] = [];
  const initSnap = cloneSnapshot(program.initialSnapshot, program.initialSnapshot.sceneName);
  const cpSyntheticSpan: Span = {
    file: initialState?.sourceFile ?? program.file,
    start: { line: 1, column: 1, offset: 0 },
    end: { line: 1, column: 1, offset: 0 },
  };
  const locationSet = new Set(program.locations);

  const overlayCheckpointSnapshot = (
    targetSnap: Snapshot,
    cpSnap: Snapshot,
    contextLabel: string,
    emitDiagnostics: boolean,
  ): void => {
    targetSnap.sceneName = cpSnap.sceneName;
    for (const [k, v] of Object.entries(cpSnap.world)) {
      const schemaType = getOwn(program.worldSchema, k);
      if (!schemaType) continue;
      if (!isRuntimeValueAssignable(schemaType, v, program)) {
        if (emitDiagnostics) {
          diagnostics.push({
            code: "CheckpointLoadError",
            severity: "error",
            message: `Checkpoint schema mismatch in ${contextLabel}: 'world.${k}' value ${JSON.stringify(v)} does not match expected type.`,
            span: cpSyntheticSpan,
          });
        }
        continue;
      }
      setOwn(targetSnap.world, k, v);
    }
    for (const [charId, cpChar] of Object.entries(cpSnap.characters)) {
      const target = getOwn(targetSnap.characters, charId);
      const schema = getOwn(program.characterSchemas, charId);
      if (!target) continue;
      target.alive = cpChar.alive;
      if (cpChar.location !== null && !locationSet.has(cpChar.location)) {
        if (emitDiagnostics) {
          diagnostics.push({
            code: "TransientLocationResetWarning",
            severity: "warning",
            message: `Checkpoint ${contextLabel}: character '${charId}' was in transient location '${cpChar.location}' (not declared in current script); reset location to null.`,
            span: cpSyntheticSpan,
            hint: "Declare the location in the bible if it should persist across blocks, or move the character at the start of this episode.",
          });
        }
        target.location = null;
      } else {
        target.location = cpChar.location;
      }
      if (cpChar.persona !== null) {
        const pMeta = getOwn(program.personas, cpChar.persona);
        if (!pMeta || pMeta.character !== charId) {
          if (emitDiagnostics) {
            diagnostics.push({
              code: "CheckpointLoadError",
              severity: "error",
              message: `Checkpoint reference error in ${contextLabel}: character '${charId}' references invalid/removed persona '${cpChar.persona}'.`,
              span: cpSyntheticSpan,
            });
          }
          target.persona = null;
        } else {
          target.persona = cpChar.persona;
        }
      } else {
        target.persona = null;
      }
      if (cpChar.attached_to) {
        if (!hasOwn(targetSnap.characters, cpChar.attached_to) || cpChar.attached_to === charId) {
          if (emitDiagnostics) {
            diagnostics.push({
              code: "CheckpointLoadError",
              severity: "error",
              message: `Checkpoint reference error in ${contextLabel}: character '${charId}' references invalid/removed attachment host '${cpChar.attached_to}'.`,
              span: cpSyntheticSpan,
            });
          }
          delete target.attached_to;
        } else {
          target.attached_to = cpChar.attached_to;
        }
      } else {
        delete target.attached_to;
      }
      target.goal = cpChar.goal;
      if (cpChar.arc !== undefined && cpChar.arc.length > 0) target.arc = cpChar.arc;
      else delete target.arc;
      // Merge checkpointed knowledge ONLY for facts that still exist, preserving newly added bible initial knowledge
      for (const [fId, fState] of Object.entries(cpChar.knowledge)) {
        if (hasOwn(program.facts, fId)) {
          setOwn(target.knowledge, fId, fState);
        }
      }
      for (const [ck, cv] of Object.entries(cpChar.custom)) {
        const varType = getOwn(schema?.varTypes, ck);
        if (!varType) continue;
        if (!isRuntimeValueAssignable(varType, cv, program)) {
          if (emitDiagnostics) {
            diagnostics.push({
              code: "CheckpointLoadError",
              severity: "error",
              message: `Checkpoint schema mismatch in ${contextLabel}: '${charId}.${ck}' value ${JSON.stringify(cv)} does not match expected type.`,
              span: cpSyntheticSpan,
            });
          }
          continue;
        }
        setOwn(target.custom, ck, cv);
      }
    }
    for (const [itemId, cpItem] of Object.entries(cpSnap.items)) {
      const target = getOwn(targetSnap.items, itemId);
      const schema = getOwn(program.itemSchemas, itemId);
      if (!target) continue;
      if (cpItem.owner !== null && !hasOwn(targetSnap.characters, cpItem.owner)) {
        if (emitDiagnostics) {
          diagnostics.push({
            code: "CheckpointLoadError",
            severity: "error",
            message: `Checkpoint reference error in ${contextLabel}: item '${itemId}' owner '${cpItem.owner}' does not exist in current bible.`,
            span: cpSyntheticSpan,
          });
        }
        target.owner = null;
      } else {
        target.owner = cpItem.owner;
      }
      if (cpItem.container !== null && !hasOwn(targetSnap.items, cpItem.container)) {
        if (emitDiagnostics) {
          diagnostics.push({
            code: "CheckpointLoadError",
            severity: "error",
            message: `Checkpoint reference error in ${contextLabel}: item '${itemId}' container '${cpItem.container}' does not exist in current bible.`,
            span: cpSyntheticSpan,
          });
        }
        target.container = null;
      } else {
        target.container = cpItem.container;
      }
      if (cpItem.location !== null && !locationSet.has(cpItem.location)) {
        if (emitDiagnostics) {
          diagnostics.push({
            code: "TransientLocationResetWarning",
            severity: "warning",
            message: `Checkpoint ${contextLabel}: item '${itemId}' was in transient location '${cpItem.location}' (not declared in current script); reset location to null.`,
            span: cpSyntheticSpan,
            hint: "Declare the location in the bible if it should persist across blocks, or reposition the item in this episode.",
          });
        }
        target.location = null;
      } else {
        target.location = cpItem.location;
      }
      if (cpItem.destroyed) {
        target.destroyed = true;
      } else {
        delete target.destroyed;
      }
      for (const [ik, iv] of Object.entries(cpItem.custom)) {
        const varType = getOwn(schema?.varTypes, ik);
        if (!varType) continue;
        if (!isRuntimeValueAssignable(varType, iv, program)) {
          if (emitDiagnostics) {
            diagnostics.push({
              code: "CheckpointLoadError",
              severity: "error",
              message: `Checkpoint schema mismatch in ${contextLabel}: '${itemId}.${ik}' value ${JSON.stringify(iv)} does not match expected type.`,
              span: cpSyntheticSpan,
            });
          }
          continue;
        }
        setOwn(target.custom, ik, iv);
      }
    }
    for (const [fId, fTruth] of Object.entries(cpSnap.factTruths)) {
      if (hasOwn(program.facts, fId)) setOwn(targetSnap.factTruths, fId, fTruth);
    }
    for (const [fId, fPub] of Object.entries(cpSnap.publicFacts)) {
      if (hasOwn(program.facts, fId)) setOwn(targetSnap.publicFacts, fId, fPub);
    }
  };

  // Overlay serialized checkpoint state (preserving newly declared entities in new seasons)
  if (initialState) {
    overlayCheckpointSnapshot(initSnap, initialState.snapshot, "snapshot", true);
  }

  const snapshots: Snapshot[] = [initSnap];
  const mainSnapshots: Snapshot[] = [initSnap];
  const mainSnapshotSceneIndices: number[] = [0];
  const mainSceneEntries: {
    sceneIdx: number;
    scene: SceneDecl;
    mainSnapIdx: number;
    evalPrevSnap: Snapshot;
  }[] = [];
  const auditItems: AuditItem[] = [];
  const permanentlyOverridden = new Map<string, { sceneName: string; stmt: OverrideStmt }>();
  if (initialState) {
    for (const [lawId, ov] of Object.entries(initialState.permanentlyOverridden)) {
      const syntheticSpan: Span = {
        file: ov.file,
        start: { line: 1, column: 1, offset: 0 },
        end: { line: 1, column: 1, offset: 0 },
      };
      permanentlyOverridden.set(lawId, {
        sceneName: ov.sceneName,
        stmt: {
          kind: "OverrideStmt",
          permanent: true,
          law: { name: lawId, span: syntheticSpan },
          reason: ov.reason,
          reasonSpan: syntheticSpan,
          span: syntheticSpan,
        },
      });
    }
  }
  interface AppliedOverrideRecord {
    summary: RecentOverrideSummary;
    sceneIndex: number;
    effectiveOffset: number;
  }
  const appliedOverrideRecords: AppliedOverrideRecord[] = [];
  if (initialState) {
    for (const rec of initialState.recentOverrides) {
      appliedOverrideRecords.push({
        summary: { ...rec },
        sceneIndex: -1,
        effectiveOffset: 0,
      });
    }
  }
  const occurrenceCounts = new Map<string, number>();

  interface SavedCheckpoint {
    label: string;
    snapshot: Snapshot;
    factLatches: Map<string, boolean>;
    onceLatches: Map<string, boolean>;
    permanentlyOverridden: Map<string, { sceneName: string; stmt: OverrideStmt }>;
    checkpointKeys: Set<string>;
    appliedOverridesLength: number;
    mainSnapshotsLength: number;
    mainSceneEntriesLength: number;
  }
  const mainCheckpoints = new Map<string, SavedCheckpoint>();
  if (initialState) {
    const allLoadedLabels = Object.keys(initialState.activeCheckpoints);
    for (const [label, mark] of Object.entries(initialState.activeCheckpoints)) {
      const permMap = new Map<string, { sceneName: string; stmt: OverrideStmt }>();
      for (const [lawId, ov] of Object.entries(mark.permanentlyOverridden)) {
        const syntheticSpan: Span = {
          file: ov.file,
          start: { line: 1, column: 1, offset: 0 },
          end: { line: 1, column: 1, offset: 0 },
        };
        permMap.set(lawId, {
          sceneName: ov.sceneName,
          stmt: {
            kind: "OverrideStmt",
            permanent: true,
            law: { name: lawId, span: syntheticSpan },
            reason: ov.reason,
            reasonSpan: syntheticSpan,
            span: syntheticSpan,
          },
        });
      }
      const mergedCpSnap = cloneSnapshot(program.initialSnapshot, mark.snapshot.sceneName);
      overlayCheckpointSnapshot(mergedCpSnap, mark.snapshot, `activeCheckpoints.${label}`, false);
      mainCheckpoints.set(label, {
        label,
        snapshot: mergedCpSnap,
        factLatches: new Map(Object.entries(mark.eventFactLatches)),
        onceLatches: new Map(Object.entries(mark.onceLatches)),
        permanentlyOverridden: permMap,
        checkpointKeys: new Set<string>(allLoadedLabels),
        appliedOverridesLength: mark.recentOverridesCount ?? appliedOverrideRecords.length,
        mainSnapshotsLength: 1,
        mainSceneEntriesLength: 0,
      });
    }
  }

  // Blame / provenance tracking: last statement Span that mutated each snapshot path
  const blameMap = new Map<string, { span: Span; sceneIndex: number }>();
  const recordBlame = (path: string, span: Span, sceneIndex: number): void => {
    blameMap.set(path, { span, sceneIndex });
  };
  const resolveBlameSpan = (
    touchedPaths: Set<string>,
    sceneIndex: number,
    fallbackSpan: Span,
  ): Span => {
    let best: Span | null = null;
    for (const path of touchedPaths) {
      const entry = blameMap.get(path);
      if (!entry || entry.sceneIndex !== sceneIndex) continue;
      if (!best || entry.span.start.offset > best.start.offset) {
        best = entry.span;
      }
    }
    return best ?? fallbackSpan;
  };

  // Travinha #1 (B1): Single-pass topological recalculation + incremental O(1) monotonic event/once latches + immediate epistemic degradation
  const initFactLatches = new Map<string, boolean>(
    initialState ? Object.entries(initialState.eventFactLatches) : [],
  );
  const initOnceLatches = new Map<string, boolean>(
    initialState ? Object.entries(initialState.onceLatches) : [],
  );
  const syncDerivedFactsAndDegrade = (
    snap: Snapshot,
    stmtSpan: Span | null,
    sceneIndex: number,
    degrade: boolean,
    factLatches: Map<string, boolean>,
    onceLatches: Map<string, boolean>,
    baseSnapshots: Snapshot[],
    activeSceneIdx?: number,
  ): void => {
    const incrementalTraceCtx: TraceContext = {
      snapshots: [snap],
      currentIndex: 0,
      latchedOnce: onceLatches,
      incrementalOnly: true,
      ...(activeSceneIdx !== undefined ? { activeSceneIdx } : {}),
    };
    const fullHistorySnaps = baseSnapshots.length > 0 ? [...baseSnapshots, snap] : [snap];
    const firstEvalTraceCtx: TraceContext = {
      snapshots: fullHistorySnaps,
      currentIndex: fullHistorySnaps.length - 1,
      latchedOnce: onceLatches,
      incrementalOnly: baseSnapshots.length === 0,
      ...(activeSceneIdx !== undefined ? { activeSceneIdx } : {}),
    };
    for (const factId of program.derivedFactOrder) {
      if (!isEntityActiveAtScene(program, "facts", factId, activeSceneIdx)) continue;
      const fact = getOwn(program.facts, factId);
      if (!fact || !fact.isDerived) continue;
      const oldTruth = getOwn(snap.factTruths, factId);
      let newTruth: boolean;
      if (fact.isEvent && factLatches.get(factId) === true) {
        newTruth = true;
      } else {
        const evalCtx = oldTruth === undefined && baseSnapshots.length > 0
          ? firstEvalTraceCtx
          : incrementalTraceCtx;
        try {
          newTruth = Boolean(
            evaluateExpr(fact.truthExpr, program, snap, snap, undefined, undefined, evalCtx),
          );
        } catch (err) {
          if (err instanceof EvalRuntimeError) {
            diagnostics.push({
              code: err.code,
              severity: "error",
              message: `Runtime error while evaluating derived fact '${factId}': ${err.message}`,
              span: err.span,
              related: [{ message: `Fact '${factId}' is defined here.`, span: fact.span }],
              ...(err.hint ? { hint: err.hint } : {}),
            });
            continue;
          }
          throw err;
        }
        if (fact.isEvent && newTruth) {
          factLatches.set(factId, true);
        }
      }
      setOwn(snap.factTruths, factId, newTruth);

      // Apply common = true on newly true derived fact when not degrading
      if (fact.isCommon && newTruth && oldTruth === undefined) {
        for (const [charId, ch] of Object.entries(snap.characters)) {
          if (!isEntityActiveAtScene(program, "characters", charId, activeSceneIdx)) continue;
          if (!hasOwn(ch.knowledge, factId)) {
            setOwn(ch.knowledge, factId, "Knows");
          }
        }
      }
      // Apply known_by = [...] on newly true derived fact when not degrading
      if (fact.knownBy && fact.knownBy.length > 0 && newTruth && oldTruth === undefined) {
        for (const target of fact.knownBy) {
          const sym = program.symbols.get(target);
          if (sym?.kind === "Character") {
            const ch = getOwn(snap.characters, sym.name);
            if (ch && !hasOwn(ch.knowledge, factId)) {
              setOwn(ch.knowledge, factId, "Knows");
            }
          } else if (sym?.kind === "Trait") {
            const members = getOwn(program.traitMembers, sym.name) ?? [];
            for (const mId of members) {
              const ch = getOwn(snap.characters, mId);
              if (ch && !hasOwn(ch.knowledge, factId)) {
                setOwn(ch.knowledge, factId, "Knows");
              }
            }
          }
        }
      }

      if (degrade && oldTruth !== undefined && newTruth !== oldTruth) {
        if (stmtSpan) recordBlame(`facts.${factId}.truth`, stmtSpan, sceneIndex);
        // Immediately degrade affected characters BEFORE evaluating the next fact in topological order!
        for (const [charId, ch] of Object.entries(snap.characters)) {
          const curState = getOwn(ch.knowledge, factId);
          if (oldTruth === true && newTruth === false && curState === "Knows") {
            setOwn(ch.knowledge, factId, "Believes");
            if (stmtSpan) recordBlame(`characters.${charId}.knowledge[${factId}]`, stmtSpan, sceneIndex);
          } else if (oldTruth === false && newTruth === true && curState === "KnowsFalse") {
            setOwn(ch.knowledge, factId, "Disbelieves");
            if (stmtSpan) recordBlame(`characters.${charId}.knowledge[${factId}]`, stmtSpan, sceneIndex);
          }
        }
      }
    }
  };

  // Evaluate derived facts on <initial> snapshot (without degrading initial declarations)
  const initialActiveSceneIdx = program.entityActiveFromScene ? 0 : undefined;
  syncDerivedFactsAndDegrade(
    initSnap,
    null,
    -1,
    false,
    initFactLatches,
    initOnceLatches,
    [],
    initialActiveSceneIdx,
  );
  const mainFactLatches = new Map<string, boolean>(initFactLatches);
  const mainOnceLatches = new Map<string, boolean>(initOnceLatches);

  // Validate initial knowledge entries on derived facts against evaluated <initial> truths
  for (const [charId, ch] of Object.entries(initSnap.characters)) {
    const spansForChar = getOwn(program.initialKnowledgeSpans, charId);
    if (!spansForChar) continue;
    for (const [factId, span] of Object.entries(spansForChar)) {
      const truth = getOwn(initSnap.factTruths, factId);
      const state = getOwn(ch.knowledge, factId);
      const fact = getOwn(program.facts, factId);
      if (truth === undefined || !fact) continue;
      if (state === "Knows" && truth === false) {
        diagnostics.push({
          code: "EpistemicError",
          severity: "error",
          message: `Character '${charId}' cannot have 'Knows' on false derived fact '${factId}' in initial state.`,
          span,
          related: [{ message: `Fact '${factId}' is defined here: ${fact.truthSource}`, span: fact.span }],
          hint: "Nobody can 'Know' a falsehood. Use 'Believes' or 'Suspects'.",
        });
      } else if (state === "KnowsFalse" && truth === true) {
        diagnostics.push({
          code: "EpistemicError",
          severity: "error",
          message: `Character '${charId}' cannot have 'KnowsFalse' on true derived fact '${factId}' in initial state.`,
          span,
          related: [{ message: `Fact '${factId}' is defined here: ${fact.truthSource}`, span: fact.span }],
          hint: "Nobody can 'KnowFalse' a true fact. Use 'Disbelieves'.",
        });
      }
    }
  }

  // Vacuity trackers for every user-declared law/axiom (Travinha #3)
  const vacuityFiredFromState = new Set<string>(initialState?.vacuityFired ?? []);
  const vacuityTrackers = new Map<string, VacuityTracker>();
  for (const law of program.laws) {
    vacuityTrackers.set(law.id, {
      targetImplies: findTrackedImplies(law.rule),
      fired: vacuityFiredFromState.has(law.id),
      evaluatedCount: vacuityFiredFromState.has(law.id) ? 1 : 0,
    });
  }

  // Validate state invariants (laws/axioms without `prev.*` and without future temporal operators) against <initial>
  const initialTraceCtx: TraceContext = {
    snapshots: [initSnap],
    currentIndex: 0,
    latchedOnce: mainOnceLatches,
    ...(initialActiveSceneIdx !== undefined ? { activeSceneIdx: initialActiveSceneIdx } : {}),
  };
  for (const law of program.laws) {
    if (
      initialState ||
      getLawStartScene(law.id) > 0 ||
      exprUsesPrev(law.rule) ||
      exprUsesFuture(law.rule)
    ) {
      continue;
    }
    const tracker = vacuityTrackers.get(law.id)!;
    tracker.evaluatedCount += 1;
    try {
      const holds = Boolean(
        evaluateExpr(law.rule, program, initSnap, initSnap, undefined, tracker, initialTraceCtx),
      );
      if (!holds) {
        const explanation = explainFailure(law.rule, program, initSnap, initSnap, undefined, initialTraceCtx);
        const kindLabel = law.isAxiom ? "axiom" : "law";
        diagnostics.push({
          code: law.isAxiom ? "AxiomViolationError" : "LawViolationError",
          severity: "error",
          message: `Initial state violates ${kindLabel} '${law.id}': ${law.ruleSource}`,
          span: law.span,
          ...(Object.keys(explanation.counterexample).length > 0
            ? { counterexample: explanation.counterexample }
            : {}),
          ...(explanation.trace.length > 0 ? { trace: explanation.trace } : {}),
          hint: "Adjust the initial declarations so this state invariant holds before the first scene.",
        });
      }
    } catch (err) {
      if (err instanceof EvalRuntimeError) {
        diagnostics.push({
          code: err.code,
          severity: "error",
          message: `Runtime error while evaluating ${law.isAxiom ? "axiom" : "law"} '${law.id}' on initial state: ${err.message}`,
          span: err.span,
          related: [{ message: `${law.isAxiom ? "Axiom" : "Law"} '${law.id}' is defined here.`, span: law.span }],
          ...(err.hint ? { hint: err.hint } : {}),
        });
      } else {
        throw err;
      }
    }
  }

  let prevSnap = initSnap;
  type SceneOverrideEntry = {
    stmt: OverrideStmt;
    used: boolean;
    redundant: boolean;
    auditWarned: boolean;
  };
  const sceneOverridesByScene: Map<string, SceneOverrideEntry>[] = [];

  const collectOverrideParticipants = (
    stateDiff: ReturnType<typeof computeSnapshotDiff>,
    ruleStateValues: RuleStateValue[],
    afterSnap: Snapshot,
  ): OverrideParticipantContext[] => {
    const ids = new Set<string>();
    for (const ch of stateDiff) {
      const m = /^characters\.([^.[]+)/.exec(ch.path);
      if (m && hasOwn(program.characterMeta, m[1]!)) {
        ids.add(m[1]!);
      }
    }
    for (const rv of ruleStateValues) {
      const root = rv.path.replace(/^prev\./, "").split(/[.[?]/)[0];
      if (root && hasOwn(program.characterMeta, root)) {
        ids.add(root);
      }
      if (typeof rv.value === "string" && hasOwn(program.characterMeta, rv.value)) {
        ids.add(rv.value);
      }
    }
    const out: OverrideParticipantContext[] = [];
    for (const id of ids) {
      const meta = getOwn(program.characterMeta, id);
      const st = getOwn(afterSnap.characters, id);
      if (!meta) continue;
      out.push({
        id: meta.id,
        name: meta.name,
        bio: meta.bio,
        ...(st && st.arc && st.arc.length > 0 ? { arc: st.arc } : {}),
        ...(st && st.goal.length > 0 ? { goal: st.goal } : {}),
      });
    }
    return out;
  };

  // Pre-collect unquantified `once(...)` subexpressions from declared laws so short-circuiting never misses latches across checkpoints
  const trackedOnceExprs: { lawId: string; expr: Extract<Expr, { kind: "TemporalExpr" }> }[] = [];
  for (const law of program.laws) {
    const found: Extract<Expr, { kind: "TemporalExpr" }>[] = [];
    collectUnquantifiedOnceExprs(law.rule, found);
    for (const ex of found) {
      trackedOnceExprs.push({ lawId: law.id, expr: ex });
    }
  }
  const eagerLatchOnceExprs = (snap: Snapshot, sceneIdx: number, latches: Map<string, boolean>): void => {
    const ctx: TraceContext = {
      snapshots: [snap],
      currentIndex: 0,
      latchedOnce: latches,
      incrementalOnly: true,
      activeSceneIdx: sceneIdx,
    };
    for (const entry of trackedOnceExprs) {
      if (sceneIdx < getLawStartScene(entry.lawId)) continue;
      const key = buildOnceLatchKey(entry.expr);
      if (latches.get(key) === true) continue;
      try {
        if (Boolean(evaluateExpr(entry.expr.expr, program, snap, snap, undefined, undefined, ctx))) {
          latches.set(key, true);
        }
      } catch {
        // Ignore errors from short-circuited guards (e.g. division by zero / null access)
      }
    }
  };

  const emittedPendingLaws = new Set<string>();
  const emittedSeriesFinaleErrors = new Set<string>();
  const openSeriesObligationsMap = new Map<string, SerializedSeriesObligation>();
  const makeObligationKey = (lawId: string, bindings?: Record<string, RuntimeValue>): string => {
    if (!bindings || Object.keys(bindings).length === 0) return lawId;
    const parts = Object.entries(bindings)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${k}=${String(v)}`);
    return `${lawId}|${parts.join(",")}`;
  };

  for (let sceneIdx = 0; sceneIdx < program.scenes.length; sceneIdx++) {
    const scene = program.scenes[sceneIdx]!;
    const isIsolatedTimeline = scene.timeline !== "main";
    const timelineTag: "flashback" | "flashforward" | undefined =
      scene.timeline === "main" ? undefined : scene.timeline;
    const isTargetScene = sceneIdx >= targetStartSceneIndex;
    const baseSnap = isIsolatedTimeline && scene.fromInitial ? initSnap : prevSnap;
    const currSnap = cloneSnapshot(baseSnap, scene.name);

    // Clone monotonic latches on isolated timelines so flashback/flashforward NEVER leaks to main timeline
    const sceneFactLatches = isIsolatedTimeline
      ? new Map<string, boolean>(scene.fromInitial ? initFactLatches : mainFactLatches)
      : mainFactLatches;
    const sceneOnceLatches = isIsolatedTimeline
      ? new Map<string, boolean>(scene.fromInitial ? initOnceLatches : mainOnceLatches)
      : mainOnceLatches;
    const sceneBaseSnapshots =
      isIsolatedTimeline && scene.fromInitial ? [initSnap] : mainSnapshots;
    const activeCheckpoints = isIsolatedTimeline
      ? new Map<string, SavedCheckpoint>()
      : mainCheckpoints;
    let sceneEvalPrevSnap: Snapshot = isIsolatedTimeline ? currSnap : prevSnap;
    let rewoundInScene = false;
    const sceneTouchedFacts = new Set<string>();
    const sceneTouchedItems = new Set<string>();
    const sceneChangedWorldVars = new Set<string>();

    const collectOverrideItemRefs = (overrides: readonly RecentOverrideSummary[]): Set<string> => {
      const refs = new Set<string>();
      const dummyWorld = new Set<string>();
      for (const ov of overrides) {
        const lawObj = getOwn(program.lawsById, ov.lawId);
        if (!lawObj) continue;
        const idents = new Set<string>();
        collectExprRefs(lawObj.rule, idents, dummyWorld, program.predicates);
        for (const id of idents) {
          if (program.symbols.get(id)?.kind === "Item") refs.add(id);
        }
      }
      return refs;
    };

    // Evaluate newly introduced derived facts when an episode introduces new entities at sceneIdx
    if (program.entityActiveFromScene) {
      let hasNewFacts = false;
      for (const fId of program.derivedFactOrder) {
        if (getOwn(program.entityActiveFromScene.facts, fId) === sceneIdx) {
          hasNewFacts = true;
          break;
        }
      }
      if (hasNewFacts) {
        syncDerivedFactsAndDegrade(
          currSnap,
          null,
          sceneIdx,
          false,
          sceneFactLatches,
          sceneOnceLatches,
          sceneBaseSnapshots,
          sceneIdx,
        );
      }
    }

    // Apply isolated flashback/flashforward cast & location header before recording sceneStartSnap
    if (isIsolatedTimeline && scene.presentCharacters !== undefined) {
      const presentSet = new Set(scene.presentCharacters.map((c) => c.name));
      for (const [charId, ch] of Object.entries(currSnap.characters)) {
        if (!presentSet.has(charId)) {
          ch.location = null;
          for (const [itemId, it] of Object.entries(currSnap.items)) {
            if (it.owner === charId) {
              it.location = null;
              syncContainedItemLocations(itemId, null, currSnap, scene.presentSpan ?? scene.nameSpan, sceneIdx, () => {});
            }
          }
        } else if (scene.atLocation) {
          ch.location = scene.atLocation.name;
          for (const [itemId, it] of Object.entries(currSnap.items)) {
            if (it.owner === charId) {
              it.location = scene.atLocation.name;
              syncContainedItemLocations(itemId, scene.atLocation.name, currSnap, scene.atLocation.span, sceneIdx, () => {});
            }
          }
        }
      }
      syncDerivedFactsAndDegrade(
        currSnap,
        null,
        sceneIdx,
        false,
        sceneFactLatches,
        sceneOnceLatches,
        sceneBaseSnapshots,
        sceneIdx,
      );
    }

    const sceneStartSnap = cloneSnapshot(currSnap, baseSnap.sceneName);
    if (isIsolatedTimeline) {
      sceneEvalPrevSnap = sceneStartSnap;
    }
    const liveTraceCtx: TraceContext = {
      snapshots: [...sceneBaseSnapshots, currSnap],
      currentIndex: sceneBaseSnapshots.length,
      latchedOnce: sceneOnceLatches,
      activeSceneIdx: sceneIdx,
      snapshotSceneIndices: [
        ...(isIsolatedTimeline && scene.fromInitial ? [0] : mainSnapshotSceneIndices),
        sceneIdx,
      ],
    };
    const isolatedOverrides: AppliedOverrideRecord[] = [];
    const sceneAllows: SceneAllowSummary[] = [];
    const activeCharacterIds = new Set<string>();
    const sceneStepLog: string[] = [];
    const sceneActions: SceneActionSummary[] = [];
    const sceneTimelineEvents: {
      kind: "action" | "dialogue";
      actorId: string | null;
      personaId: string | null;
      text: string;
    }[] = [];

    const sceneOverrides = new Map<string, SceneOverrideEntry>();
    sceneOverridesByScene.push(sceneOverrides);
    const pendingDialogues: PendingDialogueDraft[] = [];
    const sceneDialogueHistory: { speakerId: string; personaId: string | null; text: string }[] = [];
    const sceneAuditItems: AuditItem[] = [];

    const syncSceneFacts = (stmtSpan: Span | null, degrade = true): void => {
      syncDerivedFactsAndDegrade(
        currSnap,
        stmtSpan,
        sceneIdx,
        degrade,
        sceneFactLatches,
        sceneOnceLatches,
        sceneBaseSnapshots,
        sceneIdx,
      );
    };

    const resolveSceneActor = (
      ident: IdentNode,
      stmtSpan: Span,
      verb: "action" | "set" | "broadcast" | "destroy",
    ): { actorId: string; activePersona: string | null; displayName: string } | null => {
      const sym = program.symbols.get(ident.name);
      let actorId = ident.name;
      let activePersona: string | null = null;
      if (sym?.kind === "Persona") {
        const pMeta = getOwn(program.personas, sym.name);
        if (!pMeta) return null;
        actorId = pMeta.character;
        activePersona = pMeta.id;
        const ownerState = getOwn(currSnap.characters, actorId);
        if (!ownerState) return null;
        if (!ownerState.alive) {
          diagnostics.push({
            code: "DeadActorError",
            severity: "error",
            message: `Dead character '${actorId}' (persona '${pMeta.id}') cannot perform '${verb}' in scene "${scene.name}".`,
            span: stmtSpan,
          });
          return null;
        }
        if (ownerState.persona !== pMeta.id) {
          diagnostics.push({
            code: "InactivePersonaError",
            severity: "error",
            message: `Persona '${pMeta.id}' is not active for '${actorId}' in scene "${scene.name}".`,
            span: stmtSpan,
            hint: `Use \`assume ${actorId} as ${pMeta.id}\` before referencing '${pMeta.id}'.`,
          });
          return null;
        }
      } else {
        const state = getOwn(currSnap.characters, actorId);
        if (!state) return null;
        if (state.persona !== null) {
          diagnostics.push({
            code: "MaskedActorError",
            severity: "error",
            message: `Character '${actorId}' is currently masked as persona '${state.persona}' in scene "${scene.name}".`,
            span: stmtSpan,
            hint: `Use persona '${state.persona}' while masked, or \`unmask ${actorId}\` first.`,
          });
          return null;
        }
        if (!state.alive) {
          diagnostics.push({
            code: "DeadActorError",
            severity: "error",
            message: `Dead character '${actorId}' cannot perform '${verb}' in scene "${scene.name}".`,
            span: stmtSpan,
            hint: "Check where this character died earlier in the timeline, or keep them alive before this statement.",
          });
          return null;
        }
      }
      activeCharacterIds.add(actorId);
      return {
        actorId,
        activePersona,
        displayName: activePersona ?? actorId,
      };
    };

    // Pre-collect `allow` justifications (NEVER blind-skip; always sent to Gemini for grounding check)
    for (const stmt of scene.statements) {
      if (stmt.kind === "AllowStmt") {
        sceneAllows.push({
          category: stmt.category.name as SceneAllowSummary["category"],
          reason: stmt.reason,
        });
      }
    }
    const oocAllows = sceneAllows.filter((a) => a.category === "ooc");

    // Travinha #2: Pre-collect all overrides in this scene BEFORE executing statements
    const sceneHasRewind = scene.statements.some((s) => s.kind === "RewindStmt");
    for (const stmt of scene.statements) {
      if (stmt.kind !== "OverrideStmt") continue;
      const lawId = stmt.law.name;
      const permInfo = permanentlyOverridden.get(lawId);
      if (permInfo && !sceneHasRewind) {
        if (isTargetScene) {
          diagnostics.push({
            code: "RedundantOverride",
            severity: "warning",
            message: `Redundant override for law '${lawId}' in scene "${scene.name}" (already permanently overridden in scene "${permInfo.sceneName}").`,
            span: stmt.span,
            related: [
              {
                message: `Permanent override declared in scene "${permInfo.sceneName}" here.`,
                span: permInfo.stmt.span,
              },
            ],
          });
        }
        sceneOverrides.set(lawId, { stmt, used: false, redundant: true, auditWarned: false });
        continue;
      }

      const existing = sceneOverrides.get(lawId);
      if (existing) {
        if (isTargetScene) {
          diagnostics.push({
            code: "DuplicateOverride",
            severity: "warning",
            message: `Duplicate override for law '${lawId}' in scene "${scene.name}". Keeping the first one.`,
            span: stmt.span,
            related: [
              {
                message: `First override for '${lawId}' in this scene is here.`,
                span: existing.stmt.span,
              },
            ],
          });
        }
        continue;
      }

      sceneOverrides.set(lawId, { stmt, used: false, redundant: false, auditWarned: false });
    }

    const makeInlineOverrideEntry = (
      lawId: "PhysicalTransfer" | "NoTelepathicKnowledge",
      inlineOv: InlineOverrideNode,
    ): SceneOverrideEntry => ({
      stmt: {
        kind: "OverrideStmt",
        permanent: false,
        law: { name: lawId, span: inlineOv.span },
        reason: inlineOv.reason,
        reasonSpan: inlineOv.reasonSpan,
        span: inlineOv.span,
      },
      used: false,
      redundant: false,
      auditWarned: false,
    });

    const recordOverrideUse = (
      ov: { stmt: OverrideStmt; used: boolean; redundant: boolean; auditWarned: boolean },
      lawMeta: { id: string; ruleSource: string; description: string; span?: Span },
      beforeSnap: Snapshot,
      afterSnap: Snapshot,
      ruleStateValues: RuleStateValue[],
      effectiveOffset: number,
    ): void => {
      ov.used = true;
      if (isTargetScene && !ov.auditWarned) {
        ov.auditWarned = true;
        diagnostics.push({
          code: "OverrideAuditPending",
          severity: "warning",
          message: `Law '${lawMeta.id}' was ${ov.stmt.permanent ? "permanently overridden" : "overridden"} in scene "${scene.name}" and is pending semantic audit.`,
          span: ov.stmt.span,
          ...(lawMeta.span
            ? {
                related: [
                  {
                    message: `Law '${lawMeta.id}' is defined here: ${lawMeta.ruleSource}`,
                    span: lawMeta.span,
                  },
                ],
              }
            : {}),
          hint: `Reason: "${ov.stmt.reason}". Run \`kanon audit <file.kn> --dry-run\` to inspect the audit payload.`,
        });
      }

      if (!isIsolatedTimeline && ov.stmt.permanent && !permanentlyOverridden.has(lawMeta.id)) {
        permanentlyOverridden.set(lawMeta.id, { sceneName: scene.name, stmt: ov.stmt });
      }

      const ovRecord: AppliedOverrideRecord = {
        summary: {
          scene: scene.name,
          lawId: lawMeta.id,
          permanent: ov.stmt.permanent,
          reason: ov.stmt.reason,
        },
        sceneIndex: sceneIdx,
        effectiveOffset,
      };
      if (isIsolatedTimeline) {
        isolatedOverrides.push(ovRecord);
      } else {
        appliedOverrideRecords.push(ovRecord);
      }

      if (!isTargetScene) {
        return;
      }

      const beforeCopy = cloneSnapshot(beforeSnap, beforeSnap.sceneName);
      const afterCopy = cloneSnapshot(afterSnap, afterSnap.sceneName);
      const stateDiff = computeSnapshotDiff(beforeCopy, afterCopy);
      const totalFactsCount = Object.keys(program.facts).length;
      const totalWorldCount = Object.keys(afterCopy.world).length;
      const useScoped = shouldScopeAudit(
        totalFactsCount,
        totalWorldCount,
        Object.keys(afterCopy.items).length,
      );
      const participantContext = collectOverrideParticipants(
        stateDiff,
        ruleStateValues,
        afterCopy,
      );
      let liveFacts: { id: string; truth: boolean; description: string }[];
      if (useScoped) {
        const tier1 = new Set<string>(sceneTouchedFacts);
        const lawObj = getOwn(program.lawsById, lawMeta.id);
        const ruleRefs = new Set<string>();
        const ruleWorldRefs = new Set<string>();
        if (lawObj) collectExprRefs(lawObj.rule, ruleRefs, ruleWorldRefs, program.predicates);
        for (const r of ruleRefs) {
          if (hasOwn(program.facts, r)) tier1.add(r);
        }
        for (const ch of stateDiff) {
          const fm = /^facts\.([^.[]+)/.exec(ch.path);
          if (fm) tier1.add(fm[1]!);
          const km = /\.knowledge\[([^\]]+)\]/.exec(ch.path);
          if (km) tier1.add(km[1]!);
        }
        const ctxChars = participantContext.map((p) => p.id);
        const sceneEntities = new Set<string>(ctxChars);
        for (const r of ruleRefs) sceneEntities.add(r);
        const activeFactIds = program.entityActiveFromScene
          ? new Set(
              Object.keys(program.facts).filter((id) =>
                isEntityActiveAtScene(program, "facts", id, sceneIdx),
              ),
            )
          : undefined;
        liveFacts = selectRelevantFacts({
          facts: program.facts,
          factTruths: afterCopy.factTruths,
          tier1Ids: tier1,
          narrativeTexts: [
            ov.stmt.reason,
            lawMeta.description,
            lawMeta.ruleSource,
            ...participantContext.flatMap((p) => [p.bio, p.arc ?? "", p.goal ?? ""]),
          ],
          contextCharIds: ctxChars,
          characters: afterCopy.characters,
          sceneEntityIds: sceneEntities,
          sceneWorldVars: ruleWorldRefs,
          predicates: program.predicates,
          ...(activeFactIds ? { allowedFactIds: activeFactIds } : {}),
          maxFacts: maxAuditFacts,
        });
      } else {
        const activeFactIds = program.entityActiveFromScene
          ? new Set(
              Object.keys(program.facts).filter((id) =>
                isEntityActiveAtScene(program, "facts", id, sceneIdx),
              ),
            )
          : undefined;
        liveFacts = summarizeFacts(program.facts, afterCopy.factTruths, activeFactIds);
      }

      const ovId = computeAuditItemId(
        "override",
        {
          scene: scene.name,
          ...(timelineTag ? { timeline: timelineTag } : {}),
          lawId: lawMeta.id,
          permanent: ov.stmt.permanent,
          lawRule: lawMeta.ruleSource,
          lawDescription: lawMeta.description,
          reason: ov.stmt.reason,
          stateDiff,
          ruleStateValues,
          ...(participantContext.length > 0 ? { participantContext } : {}),
          relevantFacts: liveFacts,
        },
        occurrenceCounts,
      );

      const ovItem: AuditOverrideItem = {
        id: ovId,
        kind: "override",
        scene: scene.name,
        ...(timelineTag ? { timeline: timelineTag } : {}),
        permanent: ov.stmt.permanent,
        lawId: lawMeta.id,
        lawRule: lawMeta.ruleSource,
        lawDescription: lawMeta.description,
        reason: ov.stmt.reason,
        span: ov.stmt.span,
        stateDiff,
        ruleStateValues,
        ...(participantContext.length > 0 ? { participantContext } : {}),
        beforeSnapshot: beforeCopy,
        afterSnapshot: afterCopy,
        relevantFacts: liveFacts,
        ...(useScoped ? { scoped: true } : {}),
        suggestedPrompt: buildOverridePrompt({
          scene: scene.name,
          ...(timelineTag ? { timeline: timelineTag } : {}),
          permanent: ov.stmt.permanent,
          lawId: lawMeta.id,
          lawRule: lawMeta.ruleSource,
          lawDescription: lawMeta.description,
          reason: ov.stmt.reason,
          stateDiff,
          ruleStateValues,
          ...(participantContext.length > 0 ? { participantContext } : {}),
          beforeSnapshot: beforeCopy,
          afterSnapshot: afterCopy,
          relevantFacts: liveFacts,
          ...(useScoped ? { scoped: true } : {}),
        }),
      };
      sceneAuditItems.push(ovItem);
    };

    const hasOverriddenActiveStepLaws = (): boolean =>
      program.laws.some(
        (l) =>
          l.scope === "step" &&
          sceneIdx >= getLawStartScene(l.id) &&
          !permanentlyOverridden.has(l.id) &&
          sceneOverrides.has(l.id),
      );

    const hasActiveStepLawsWithPrev = (): boolean =>
      program.laws.some(
        (l) =>
          l.scope === "step" &&
          sceneIdx >= getLawStartScene(l.id) &&
          !permanentlyOverridden.has(l.id) &&
          exprUsesPrev(l.rule),
      );

    const needsStepSnapshot = (): boolean =>
      hasOverriddenActiveStepLaws() || hasActiveStepLawsWithPrev();

    const collectAttachedFollowers = (rootIds: ReadonlySet<string>): string[] => {
      const visited = new Set<string>(rootIds);
      const queue: string[] = [...rootIds];
      const followers: string[] = [];
      while (queue.length > 0) {
        const hostId = queue.shift()!;
        for (const [childId, child] of Object.entries(currSnap.characters)) {
          if (child.attached_to === hostId && !visited.has(childId)) {
            visited.add(childId);
            followers.push(childId);
            queue.push(childId);
          }
        }
      }
      return followers;
    };

    const resolveCharIdOrPersona = (
      ident: IdentNode,
      stmtSpan: Span,
      verb: "observe" | "attach" | "detach",
    ): { charId: string; personaId: string | null; displayName: string } | null => {
      const sym = program.symbols.get(ident.name);
      if (sym?.kind === "Persona") {
        const pMeta = getOwn(program.personas, sym.name);
        if (!pMeta) return null;
        const ownerState = getOwn(currSnap.characters, pMeta.character);
        if (!ownerState) return null;
        if (verb === "observe" && ownerState.persona !== pMeta.id) {
          diagnostics.push({
            code: "InactivePersonaError",
            severity: "error",
            message: `Persona '${pMeta.id}' is not active for '${pMeta.character}' in scene "${scene.name}".`,
            span: stmtSpan,
            hint: `Use \`assume ${pMeta.character} as ${pMeta.id}\` before referencing '${pMeta.id}'.`,
          });
          return null;
        }
        return { charId: pMeta.character, personaId: pMeta.id, displayName: pMeta.id };
      }
      const ch = getOwn(currSnap.characters, ident.name);
      if (!ch) return null;
      return { charId: ident.name, personaId: null, displayName: ch.persona ?? ident.name };
    };

    const isAncestorAttached = (possibleAncestorId: string, charId: string): boolean => {
      const visited = new Set<string>();
      let cur: string | null = charId;
      while (cur !== null && !visited.has(cur)) {
        visited.add(cur);
        const ch: Snapshot["characters"][string] | undefined = getOwn(currSnap.characters, cur);
        if (!ch || !ch.attached_to) return false;
        if (ch.attached_to === possibleAncestorId) return true;
        cur = ch.attached_to;
      }
      return false;
    };

    const moveCharAndOwnedItems = (charId: string, newLoc: string | null, stmtSpan: Span): void => {
      const ch = getOwn(currSnap.characters, charId);
      if (!ch) return;
      activeCharacterIds.add(charId);
      ch.location = newLoc;
      recordBlame(`characters.${charId}.location`, stmtSpan, sceneIdx);
      for (const [itemId, it] of Object.entries(currSnap.items)) {
        if (it.owner === charId && !it.destroyed) {
          it.location = newLoc;
          recordBlame(`items.${itemId}.location`, stmtSpan, sceneIdx);
          syncContainedItemLocations(itemId, newLoc, currSnap, stmtSpan, sceneIdx, recordBlame);
        }
      }
    };

    const moveCharactersWithAttachments = (
      charIds: string[],
      newLoc: string | null,
      stmtSpan: Span,
    ): { moved: string[]; followers: string[]; blocked: boolean } => {
      const explicitSet = new Set(charIds);
      const validRoots: string[] = [];
      let blocked = false;
      for (const cId of charIds) {
        const ch = getOwn(currSnap.characters, cId);
        if (!ch) continue;
        if (ch.attached_to) {
          const hostId = ch.attached_to;
          const hostState = getOwn(currSnap.characters, hostId);
          // Allowed iff host is moving together in the same command OR destination already equals host's location
          if (!explicitSet.has(hostId) && hostState && hostState.location !== newLoc) {
            diagnostics.push({
              code: "AttachedCharacterMoveError",
              severity: "error",
              message: `Character '${cId}' is attached to '${hostId}' and cannot move independently to '${newLoc ?? "null"}' in scene "${scene.name}".`,
              span: stmtSpan,
              hint: `Call \`detach ${cId}\` before moving '${cId}', or move '${hostId}' (or both \`[${hostId}, ${cId}]\`) instead.`,
            });
            blocked = true;
            continue;
          }
        }
        validRoots.push(cId);
      }
      if (validRoots.length === 0) {
        return { moved: [], followers: [], blocked };
      }
      const rootSet = new Set(validRoots);
      const followers = collectAttachedFollowers(rootSet);
      const movedLabels: string[] = [];
      for (const cId of validRoots) {
        moveCharAndOwnedItems(cId, newLoc, stmtSpan);
        const ch = getOwn(currSnap.characters, cId);
        movedLabels.push(ch?.persona ?? cId);
      }
      const followerLabels: string[] = [];
      for (const fId of followers) {
        moveCharAndOwnedItems(fId, newLoc, stmtSpan);
        const ch = getOwn(currSnap.characters, fId);
        followerLabels.push(ch?.persona ?? fId);
      }
      return { moved: movedLabels, followers: followerLabels, blocked };
    };

function exprUsesPrevPersona(expr: Expr, charId: string): boolean {
  const targetMatches = (e: Expr): boolean => {
    if (e.kind === "MemberExpr" && e.property.name === "persona" && e.object.kind === "IdentExpr") {
      return e.object.name === charId;
    }
    return false;
  };
  let found = false;
  const walk = (node: Expr | null | undefined): void => {
    if (!node || found) return;
    switch (node.kind) {
      case "PrevExpr":
        if (targetMatches(node.target)) {
          found = true;
          return;
        }
        walk(node.target);
        return;
      case "MemberExpr":
        walk(node.object);
        return;
      case "IndexExpr":
        walk(node.object);
        walk(node.index);
        return;
      case "UnaryExpr":
        walk(node.operand);
        return;
      case "BinaryExpr":
        walk(node.left);
        walk(node.right);
        return;
      case "CallExpr":
        for (const a of node.args) walk(a);
        return;
      case "QuantifierExpr":
        walk(node.filter);
        walk(node.body);
        return;
      case "CountExpr":
        walk(node.filter);
        return;
      case "TemporalExpr":
      case "WithinExpr":
        walk(node.expr);
        return;
      default:
        return;
    }
  };
  walk(expr);
  return found;
}

    const unmaskViolatedLaws = new Set<string>();
    const checkUnmaskLaws = (charId: string, stmtSpan: Span, beforeStep: Snapshot): void => {
      for (const law of program.laws) {
        if (
          law.scope !== "scene" ||
          sceneIdx < getLawStartScene(law.id) ||
          permanentlyOverridden.has(law.id) ||
          !exprUsesPrevPersona(law.rule, charId)
        ) {
          continue;
        }
        const tracker = vacuityTrackers.get(law.id)!;
        const evalCtx: TraceContext = {
          snapshots: [beforeStep, currSnap],
          currentIndex: 1,
          latchedOnce: sceneOnceLatches,
          activeSceneIdx: sceneIdx,
        };
        let holds: boolean;
        try {
          holds = Boolean(
            evaluateExpr(law.rule, program, beforeStep, currSnap, undefined, tracker, evalCtx),
          );
        } catch (err) {
          if (err instanceof EvalRuntimeError) {
            continue;
          }
          throw err;
        }
        if (holds) continue;
        const explanation = explainFailure(law.rule, program, beforeStep, currSnap, undefined, evalCtx);
        if (law.isAxiom) {
          unmaskViolatedLaws.add(law.id);
          diagnostics.push({
            code: "AxiomViolationError",
            severity: "error",
            message: `Scene "${scene.name}" violates axiom '${law.id}' at unmask of '${charId}': ${law.ruleSource}`,
            span: stmtSpan,
            related: [
              {
                message: `Axiom '${law.id}' is defined here${law.description ? `: ${law.description}` : "."}`,
                span: law.span,
              },
            ],
            ...(Object.keys(explanation.counterexample).length > 0
              ? { counterexample: explanation.counterexample }
              : {}),
            ...(explanation.trace.length > 0 ? { trace: explanation.trace } : {}),
            hint: `Axioms cannot be overridden. Move '${charId}' to a safe location before \`unmask ${charId}\`.`,
          });
        } else {
          const ov = sceneOverrides.get(law.id);
          if (!ov) {
            unmaskViolatedLaws.add(law.id);
            diagnostics.push({
              code: "LawViolationError",
              severity: "error",
              message: `Scene "${scene.name}" violates law '${law.id}' at unmask of '${charId}': ${law.ruleSource}`,
              span: stmtSpan,
              related: [
                {
                  message: `Law '${law.id}' is defined here${law.description ? `: ${law.description}` : "."}`,
                  span: law.span,
                },
              ],
              ...(Object.keys(explanation.counterexample).length > 0
                ? { counterexample: explanation.counterexample }
                : {}),
              ...(explanation.trace.length > 0 ? { trace: explanation.trace } : {}),
              hint: `Move '${charId}' to an isolated location before \`unmask ${charId}\`, or add \`override ${law.id} because "..."\`.`,
            });
          } else if (!ov.used) {
            const ruleStateValues = collectRuleStateValues(law.rule, program, beforeStep, currSnap);
            recordOverrideUse(ov, law, beforeStep, currSnap, ruleStateValues, stmtSpan.start.offset);
          }
        }
      }
    };

    const checkStepLaws = (stmtSpan: Span, beforeStep: Snapshot): void => {
      for (const law of program.laws) {
        if (
          law.scope !== "step" ||
          sceneIdx < getLawStartScene(law.id) ||
          permanentlyOverridden.has(law.id)
        ) {
          continue;
        }
        const tracker = vacuityTrackers.get(law.id)!;
        tracker.evaluatedCount += 1;
        let holds: boolean;
        try {
          holds = Boolean(
            evaluateExpr(law.rule, program, beforeStep, currSnap, undefined, tracker, {
              snapshots: [beforeStep, currSnap],
              currentIndex: 1,
              latchedOnce: sceneOnceLatches,
              activeSceneIdx: sceneIdx,
            }),
          );
        } catch (err) {
          if (err instanceof EvalRuntimeError) {
            diagnostics.push({
              code: err.code,
              severity: "error",
              message: `Runtime error while evaluating ${law.isAxiom ? "axiom" : "law"} '${law.id}' in scene "${scene.name}": ${err.message}`,
              span: err.span,
              related: [{ message: `${law.isAxiom ? "Axiom" : "Law"} '${law.id}' is defined here.`, span: law.span }],
              ...(err.hint ? { hint: err.hint } : {}),
            });
            continue;
          }
          throw err;
        }
        if (holds) continue;

        const explanation = explainFailure(law.rule, program, beforeStep, currSnap, undefined, {
          snapshots: [beforeStep, currSnap],
          currentIndex: 1,
          latchedOnce: sceneOnceLatches,
          activeSceneIdx: sceneIdx,
        });
        const kindLabel = law.isAxiom ? "axiom" : "law";
        if (law.isAxiom) {
          diagnostics.push({
            code: "AxiomViolationError",
            severity: "error",
            message: `Scene "${scene.name}" violates axiom '${law.id}' (scope = step): ${law.ruleSource}`,
            span: stmtSpan,
            related: [
              {
                message: `Axiom '${law.id}' is defined here${law.description ? `: ${law.description}` : "."}`,
                span: law.span,
              },
            ],
            ...(Object.keys(explanation.counterexample).length > 0
              ? { counterexample: explanation.counterexample }
              : {}),
            ...(explanation.trace.length > 0 ? { trace: explanation.trace } : {}),
            hint: `Axioms cannot be overridden. Fix this state mutation in "${scene.name}".`,
          });
        } else {
          if (unmaskViolatedLaws.has(law.id)) continue;
          const ov = sceneOverrides.get(law.id);
          if (!ov) {
            diagnostics.push({
              code: "LawViolationError",
              severity: "error",
              message: `Scene "${scene.name}" violates ${kindLabel} '${law.id}' (scope = step): ${law.ruleSource}`,
              span: stmtSpan,
              related: [
                {
                  message: `Law '${law.id}' is defined here${law.description ? `: ${law.description}` : "."}`,
                  span: law.span,
                },
              ],
              ...(Object.keys(explanation.counterexample).length > 0
                ? { counterexample: explanation.counterexample }
                : {}),
              ...(explanation.trace.length > 0 ? { trace: explanation.trace } : {}),
              hint: `Fix the state mutation in "${scene.name}", or add \`override ${law.id} because "..."\`.`,
            });
          } else if (!ov.used) {
            const ruleStateValues = collectRuleStateValues(law.rule, program, beforeStep, currSnap);
            recordOverrideUse(ov, law, beforeStep, currSnap, ruleStateValues, stmtSpan.start.offset);
          }
        }
      }
    };

    // Execute scene statements in order
    for (const stmt of scene.statements) {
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
            value = evaluateExpr(stmt.value, program, sceneEvalPrevSnap, currSnap, undefined, undefined, liveTraceCtx) as RuntimeValue;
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
            sceneEvalPrevSnap = cloneSnapshot(cp.snapshot, cp.snapshot.sceneName);
            rewoundInScene = true;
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
      }
    }

    // End of scene: check every active non-future `scope = scene` / `scope = series` law/axiom.
    // On isolated flashback/flashforward timelines, skip `prev.*` transition laws (check state invariants only).
    for (const law of program.laws) {
      if (
        law.scope === "step" ||
        sceneIdx < getLawStartScene(law.id) ||
        permanentlyOverridden.has(law.id) ||
        exprUsesFuture(law.rule) ||
        (isIsolatedTimeline && exprUsesPrev(law.rule))
      ) {
        continue;
      }

      const evalPrevSnap = isIsolatedTimeline || rewoundInScene ? sceneEvalPrevSnap : prevSnap;
      const tracker = vacuityTrackers.get(law.id)!;
      tracker.evaluatedCount += 1;

      let holds: boolean;
      try {
        holds = Boolean(
          evaluateExpr(law.rule, program, evalPrevSnap, currSnap, undefined, tracker, liveTraceCtx),
        );
      } catch (err) {
        if (err instanceof EvalRuntimeError) {
          diagnostics.push({
            code: err.code,
            severity: "error",
            message: `Runtime error while evaluating ${law.isAxiom ? "axiom" : "law"} '${law.id}' in scene "${scene.name}": ${err.message}`,
            span: err.span,
            related: [{ message: `${law.isAxiom ? "Axiom" : "Law"} '${law.id}' is defined here.`, span: law.span }],
            ...(err.hint ? { hint: err.hint } : {}),
          });
          continue;
        }
        throw err;
      }

      if (!holds) {
        const explanation = explainFailure(law.rule, program, evalPrevSnap, currSnap, undefined, liveTraceCtx);
        const primarySpan = resolveBlameSpan(
          explanation.touchedPaths,
          sceneIdx,
          scene.nameSpan,
        );
        if (law.isAxiom) {
          diagnostics.push({
            code: "AxiomViolationError",
            severity: "error",
            message: `Scene "${scene.name}" violates axiom '${law.id}': ${law.ruleSource}`,
            span: primarySpan,
            related: [
              {
                message: `Axiom '${law.id}' is defined here${law.description ? `: ${law.description}` : "."}`,
                span: law.span,
              },
            ],
            ...(Object.keys(explanation.counterexample).length > 0
              ? { counterexample: explanation.counterexample }
              : {}),
            ...(explanation.trace.length > 0 ? { trace: explanation.trace } : {}),
            hint: `Axioms are irrevocable and cannot be overridden. Fix the state transition in "${scene.name}".`,
          });
        } else {
          if (unmaskViolatedLaws.has(law.id)) continue;
          const ov = sceneOverrides.get(law.id);
          if (!ov) {
            diagnostics.push({
              code: "LawViolationError",
              severity: "error",
              message: `Scene "${scene.name}" violates law '${law.id}': ${law.ruleSource}`,
              span: primarySpan,
              related: [
                {
                  message: `Law '${law.id}' is defined here${law.description ? `: ${law.description}` : "."}`,
                  span: law.span,
                },
              ],
              ...(Object.keys(explanation.counterexample).length > 0
                ? { counterexample: explanation.counterexample }
                : {}),
              ...(explanation.trace.length > 0 ? { trace: explanation.trace } : {}),
              hint: `Fix the state transition in "${scene.name}", or add \`override ${law.id} because "..."\` (or \`override permanent ${law.id} because "..."\`) to flag it for semantic audit.`,
            });
          } else {
            const ruleStateValues = collectRuleStateValues(law.rule, program, evalPrevSnap, currSnap);
            recordOverrideUse(ov, law, evalPrevSnap, currSnap, ruleStateValues, primarySpan.start.offset);
          }
        }
      }
    }

    const prevMainSceneIdx =
      mainSceneEntries.length > 0 ? mainSceneEntries[mainSceneEntries.length - 1]!.sceneIdx : -1;
    // Finalize pending dialogue audit items using short-window override visibility + optional deterministic relevance scoping.
    const totalFactsInProg = Object.keys(program.facts).length;
    const totalWorldInProg = Object.keys(currSnap.world).length;
    const totalItemsInProg = Object.keys(currSnap.items).length;
    const useScopedDialogue = shouldScopeAudit(totalFactsInProg, totalWorldInProg, totalItemsInProg);
    const activeFactIdsForScene = program.entityActiveFromScene
      ? new Set(
          Object.keys(program.facts).filter((id) =>
            isEntityActiveAtScene(program, "facts", id, sceneIdx),
          ),
        )
      : undefined;

    for (const draft of pendingDialogues) {
      const recentOverrides: RecentOverrideSummary[] = [
        ...appliedOverrideRecords.filter((rec) => {
          if (isIsolatedTimeline) {
            return rec.summary.permanent;
          }
          if (rec.sceneIndex < sceneIdx) {
            return rec.summary.permanent || rec.sceneIndex === prevMainSceneIdx;
          }
          return rec.sceneIndex === sceneIdx && rec.effectiveOffset <= draft.span.start.offset;
        }),
        ...isolatedOverrides.filter((rec) => rec.effectiveOffset <= draft.span.start.offset),
      ].map((rec) => rec.summary);

      const narrativeTexts = [
        draft.text,
        draft.meta.bio,
        draft.activePersonaBio ?? "",
        draft.speakerStateSnapshot.arc ?? "",
        draft.speakerStateSnapshot.goal ?? "",
        ...draft.sceneDialogueHistory.map((d) => d.text),
        ...(draft.sceneEvents?.map((e) => e.text) ?? []),
        ...recentOverrides.map((o) => o.reason),
        ...oocAllows.map((a) => a.reason),
      ];

      let scopedFacts: { id: string; truth: boolean; description: string }[];
      let scopedWorldState: Record<string, RuntimeValue>;
      let scopedSpeakerKnowledge: Record<string, EpistemicState>;
      let scopedItemOwnership: Record<string, string | null>;
      let scopedItemStates: Record<string, Record<string, RuntimeValue>>;

      if (useScopedDialogue) {
        const candidateItemIds = Object.keys(draft.itemOwnership);
        const overrideItemRefs = collectOverrideItemRefs(recentOverrides);
        const prelimItems = selectRelevantItems({
          candidateItemIds,
          itemMeta: program.itemMeta,
          sceneTouchedItems,
          extraTier1Items: overrideItemRefs,
          narrativeTexts,
          itemsSnapshot: draft.itemsAtLine,
        });
        const effectiveTier1 = new Set<string>(draft.tier1FactIds);
        for (const itemId of prelimItems) {
          const iMeta = getOwn(program.itemMeta, itemId);
          if (iMeta && typeof iMeta.secret === "string") {
            effectiveTier1.add(iMeta.secret);
          }
        }
        const sceneEntities = new Set<string>([
          draft.meta.id,
          ...draft.presentRawIds,
          ...prelimItems,
        ]);
        if (draft.speakerStateSnapshot.location) {
          sceneEntities.add(draft.speakerStateSnapshot.location);
        }
        if (draft.activePersona) sceneEntities.add(draft.activePersona);
        scopedFacts = selectRelevantFacts({
          facts: program.facts,
          factTruths: draft.factTruthsAtLine,
          tier1Ids: effectiveTier1,
          narrativeTexts,
          contextCharIds: [draft.meta.id, ...draft.presentRawIds],
          characters: draft.charactersAtLine,
          sceneEntityIds: sceneEntities,
          sceneWorldVars: sceneChangedWorldVars,
          predicates: program.predicates,
          ...(activeFactIdsForScene ? { allowedFactIds: activeFactIdsForScene } : {}),
          maxFacts: maxAuditFacts,
        });
        const finalItems = selectRelevantItems({
          candidateItemIds,
          itemMeta: program.itemMeta,
          sceneTouchedItems,
          extraTier1Items: overrideItemRefs,
          includedFacts: scopedFacts,
          facts: program.facts,
          predicates: program.predicates,
          narrativeTexts,
          itemsSnapshot: draft.itemsAtLine,
        });
        scopedItemOwnership = {};
        scopedItemStates = {};
        for (const itemId of finalItems) {
          setOwn(scopedItemOwnership, itemId, getOwn(draft.itemOwnership, itemId) ?? null);
          const st = getOwn(draft.itemStates, itemId);
          if (st) setOwn(scopedItemStates, itemId, st);
        }
        scopedWorldState = selectRelevantWorldVars({
          world: draft.worldState,
          changedVars: sceneChangedWorldVars,
          includedFacts: scopedFacts,
          facts: program.facts,
          narrativeTexts,
          predicates: program.predicates,
        });
        scopedSpeakerKnowledge = {};
        for (const sf of scopedFacts) {
          const kVal = getOwn(draft.speakerKnowledgeFull, sf.id);
          if (kVal && kVal !== "Unaware") {
            setOwn(scopedSpeakerKnowledge, sf.id, kVal);
          }
        }
      } else {
        scopedFacts = summarizeFacts(program.facts, draft.factTruthsAtLine, activeFactIdsForScene);
        scopedWorldState = draft.worldState;
        scopedSpeakerKnowledge = draft.speakerKnowledgeFull;
        scopedItemOwnership = draft.itemOwnership;
        scopedItemStates = draft.itemStates;
      }

      const relevantFacts = scopedFacts.map((f) => ({
        ...f,
        speakerKnowledge: (getOwn(draft.speakerKnowledgeFull, f.id) ?? "Unaware") as EpistemicState,
      }));
      const finalSpeakerState: AuditDialogueItem["speaker"] = {
        ...draft.speakerStateSnapshot,
        knowledge: scopedSpeakerKnowledge,
      };

      const hasDraftItemStates = Object.keys(scopedItemStates).length > 0;
      const dlgId = computeAuditItemId(
        "dialogue",
        {
          scene: draft.scene,
          ...(draft.timeline ? { timeline: draft.timeline } : {}),
          speaker: finalSpeakerState,
          ...(draft.activePersona !== undefined ? { activePersona: draft.activePersona } : {}),
          ...(draft.activePersonaName !== undefined ? { activePersonaName: draft.activePersonaName } : {}),
          ...(draft.activePersonaBio !== undefined ? { activePersonaBio: draft.activePersonaBio } : {}),
          ...(draft.spokenAs !== undefined ? { spokenAs: draft.spokenAs } : {}),
          ...(draft.mediatedThrough !== undefined ? { mediatedThrough: draft.mediatedThrough } : {}),
          ...(draft.audiencePerception !== undefined
            ? { audiencePerception: draft.audiencePerception }
            : {}),
          presentCharacters: draft.presentCharacters,
          ...(draft.nearbyCharacters.length > 0
            ? { nearbyCharacters: draft.nearbyCharacters }
            : {}),
          ...(draft.monitoredCharacters.length > 0
            ? { monitoredCharacters: draft.monitoredCharacters }
            : {}),
          deceasedAtLocation: draft.deceasedAtLocation,
          worldState: scopedWorldState,
          itemOwnership: scopedItemOwnership,
          ...(hasDraftItemStates ? { itemStates: scopedItemStates } : {}),
          sceneDialogueHistory: draft.sceneDialogueHistory,
          ...(draft.sceneEvents ? { sceneEvents: draft.sceneEvents } : {}),
          recentOverrides,
          ...(oocAllows.length > 0 ? { allows: oocAllows } : {}),
          text: draft.text,
          relevantFacts,
        },
        occurrenceCounts,
      );

      const dlgItem: AuditDialogueItem = {
        id: dlgId,
        kind: "dialogue",
        scene: draft.scene,
        ...(draft.timeline ? { timeline: draft.timeline } : {}),
        speaker: finalSpeakerState,
        ...(draft.activePersona !== undefined ? { activePersona: draft.activePersona } : {}),
        ...(draft.activePersonaName !== undefined ? { activePersonaName: draft.activePersonaName } : {}),
        ...(draft.activePersonaBio !== undefined ? { activePersonaBio: draft.activePersonaBio } : {}),
        ...(draft.spokenAs !== undefined ? { spokenAs: draft.spokenAs } : {}),
        ...(draft.mediatedThrough !== undefined ? { mediatedThrough: draft.mediatedThrough } : {}),
        ...(draft.audiencePerception !== undefined
          ? { audiencePerception: draft.audiencePerception }
          : {}),
        presentCharacters: draft.presentCharacters,
        ...(draft.nearbyCharacters.length > 0
          ? { nearbyCharacters: draft.nearbyCharacters }
          : {}),
        ...(draft.monitoredCharacters.length > 0
          ? { monitoredCharacters: draft.monitoredCharacters }
          : {}),
        deceasedAtLocation: draft.deceasedAtLocation,
        worldState: scopedWorldState,
        itemOwnership: scopedItemOwnership,
        ...(hasDraftItemStates ? { itemStates: scopedItemStates } : {}),
        sceneDialogueHistory: draft.sceneDialogueHistory,
        ...(draft.sceneEvents ? { sceneEvents: draft.sceneEvents } : {}),
        recentOverrides,
        ...(oocAllows.length > 0 ? { allows: oocAllows } : {}),
        text: draft.text,
        span: draft.span,
        relevantFacts,
        suggestedPrompt: buildDialoguePrompt({
          scene: draft.scene,
          ...(draft.timeline ? { timeline: draft.timeline } : {}),
          speaker: draft.meta,
          speakerState: finalSpeakerState,
          ...(draft.activePersona !== undefined ? { activePersona: draft.activePersona } : {}),
          ...(draft.activePersonaName !== undefined ? { activePersonaName: draft.activePersonaName } : {}),
          ...(draft.activePersonaBio !== undefined ? { activePersonaBio: draft.activePersonaBio } : {}),
          ...(draft.spokenAs !== undefined ? { spokenAs: draft.spokenAs } : {}),
          ...(draft.mediatedThrough !== undefined ? { mediatedThrough: draft.mediatedThrough } : {}),
          ...(draft.audiencePerception !== undefined
            ? { audiencePerception: draft.audiencePerception }
            : {}),
          presentCharacters: draft.presentCharacters,
          ...(draft.nearbyCharacters.length > 0
            ? { nearbyCharacters: draft.nearbyCharacters }
            : {}),
          ...(draft.monitoredCharacters.length > 0
            ? { monitoredCharacters: draft.monitoredCharacters }
            : {}),
          deceasedAtLocation: draft.deceasedAtLocation,
          worldState: scopedWorldState,
          itemOwnership: scopedItemOwnership,
          ...(hasDraftItemStates ? { itemStates: scopedItemStates } : {}),
          sceneDialogueHistory: draft.sceneDialogueHistory,
          ...(draft.sceneEvents ? { sceneEvents: draft.sceneEvents } : {}),
          recentOverrides,
          ...(oocAllows.length > 0 ? { allows: oocAllows } : {}),
          text: draft.text,
          relevantFacts,
        }),
      };
      sceneAuditItems.push(dlgItem);
    }

    // Emit 1 AuditSceneItem per target scene (Modo Chato por Padrão)
    if (isTargetScene) {
      const sceneStateDiff = computeSnapshotDiff(sceneStartSnap, currSnap);
      const arrivals: SceneArrivalSummary[] = [];
      for (const [charId, cNow] of Object.entries(currSnap.characters)) {
        if (!isEntityActiveAtScene(program, "characters", charId, sceneIdx)) continue;
        const cPrev = getOwn(sceneStartSnap.characters, charId);
        if (!cPrev) continue;
        if (cPrev.location !== cNow.location && cNow.location !== null) {
          activeCharacterIds.add(charId);
          const priorKnowledge: Record<string, EpistemicState> = {};
          for (const [fId, fState] of Object.entries(cPrev.knowledge)) {
            if (fState !== "Unaware") {
              setOwn(priorKnowledge, fId, fState);
            }
          }
          arrivals.push({
            character: charId,
            fromLocation: cPrev.location,
            toLocation: cNow.location,
            priorKnowledge,
          });
        }
      }

      // Include any living character sharing a non-null location with an active participant
      const activeLocs = new Set<string>();
      for (const charId of activeCharacterIds) {
        const loc = getOwn(currSnap.characters, charId)?.location ?? null;
        if (loc !== null) activeLocs.add(loc);
      }
      const participantIds = new Set<string>(activeCharacterIds);
      for (const [charId, cNow] of Object.entries(currSnap.characters)) {
        if (!isEntityActiveAtScene(program, "characters", charId, sceneIdx)) continue;
        if (cNow.alive && cNow.location !== null && activeLocs.has(cNow.location)) {
          participantIds.add(charId);
        }
      }

      const participants: SceneParticipantSummary[] = [];
      for (const charId of participantIds) {
        const meta = getOwn(program.characterMeta, charId);
        const cNow = getOwn(currSnap.characters, charId);
        if (!meta || !cNow) continue;
        const accessibleItems: string[] = [];
        for (const [itemId, it] of Object.entries(currSnap.items)) {
          if (it.destroyed) continue;
          if (!isEntityActiveAtScene(program, "items", itemId, sceneIdx)) continue;
          const effLoc = resolveEffectiveItemLocation(itemId, currSnap);
          const rootOwner = resolveItemRootOwner(itemId, currSnap);
          const isOwned = rootOwner === charId;
          const isCoLoc = cNow.location !== null && effLoc === cNow.location;
          if (!isOwned && !isCoLoc) continue;
          if (isItemHiddenFromObserver(itemId, charId, cNow.knowledge, currSnap, program)) {
            continue;
          }
          accessibleItems.push(itemId);
        }
        const pMeta = cNow.persona ? getOwn(program.personas, cNow.persona) : undefined;
        participants.push({
          id: meta.id,
          name: meta.name,
          bio: meta.bio,
          ...(cNow.arc && cNow.arc.length > 0 ? { arc: cNow.arc } : {}),
          ...(cNow.goal.length > 0 ? { goal: cNow.goal } : {}),
          alive: cNow.alive,
          location: cNow.location,
          ...(cNow.persona !== null ? { activePersona: cNow.persona } : {}),
          ...(pMeta && pMeta.name !== pMeta.id ? { activePersonaName: pMeta.name } : {}),
          ...(pMeta && pMeta.bio.length > 0 ? { activePersonaBio: pMeta.bio } : {}),
          items: accessibleItems,
        });
      }

      const dialogueSummary = sceneDialogueHistory.map((entry) => ({
        speaker: entry.personaId ?? entry.speakerId,
        text: entry.text,
      }));
      const sceneRecentOverrides: RecentOverrideSummary[] = [
        ...appliedOverrideRecords.filter((rec) => {
          if (isIsolatedTimeline) return rec.summary.permanent;
          return (
            rec.summary.permanent ||
            rec.sceneIndex === prevMainSceneIdx ||
            rec.sceneIndex === sceneIdx
          );
        }),
        ...isolatedOverrides,
      ].map((rec) => rec.summary);
      let sceneLiveFacts: { id: string; truth: boolean; description: string }[];
      if (useScopedDialogue) {
        const sceneNarrativeTexts = [
          scene.name,
          ...dialogueSummary.map((d) => d.text),
          ...sceneActions.map((a) => a.text),
          ...sceneAllows.map((a) => a.reason),
          ...sceneRecentOverrides.map((o) => o.reason),
          ...participants.flatMap((p) => [p.bio, p.activePersonaBio ?? "", p.arc ?? "", p.goal ?? ""]),
        ];
        const candidateSceneItems = [...new Set(participants.flatMap((p) => p.items))];
        const overrideItemRefs = collectOverrideItemRefs(sceneRecentOverrides);
        const prelimSceneItems = selectRelevantItems({
          candidateItemIds: candidateSceneItems,
          itemMeta: program.itemMeta,
          sceneTouchedItems,
          extraTier1Items: overrideItemRefs,
          narrativeTexts: sceneNarrativeTexts,
          itemsSnapshot: currSnap.items,
        });

        const tier1 = new Set<string>(sceneTouchedFacts);
        for (const ch of sceneStateDiff) {
          const fm = /^facts\.([^.[]+)/.exec(ch.path);
          if (fm) tier1.add(fm[1]!);
          const km = /\.knowledge\[([^\]]+)\]/.exec(ch.path);
          if (km) tier1.add(km[1]!);
        }
        for (const p of participants) {
          if (p.activePersona) {
            const pMeta = getOwn(program.personas, p.activePersona);
            if (pMeta) tier1.add(pMeta.secret);
          }
          for (const itId of p.items) {
            if (!prelimSceneItems.has(itId)) continue;
            const iMeta = getOwn(program.itemMeta, itId);
            if (iMeta && typeof iMeta.secret === "string") tier1.add(iMeta.secret);
          }
        }
        const sceneEntities = new Set<string>(participants.map((p) => p.id));
        for (const p of participants) {
          if (p.location) sceneEntities.add(p.location);
          if (p.activePersona) sceneEntities.add(p.activePersona);
          for (const itId of p.items) {
            if (prelimSceneItems.has(itId)) sceneEntities.add(itId);
          }
        }
        sceneLiveFacts = selectRelevantFacts({
          facts: program.facts,
          factTruths: currSnap.factTruths,
          tier1Ids: tier1,
          narrativeTexts: sceneNarrativeTexts,
          contextCharIds: participants.map((p) => p.id),
          characters: currSnap.characters,
          sceneEntityIds: sceneEntities,
          sceneWorldVars: sceneChangedWorldVars,
          predicates: program.predicates,
          ...(activeFactIdsForScene ? { allowedFactIds: activeFactIdsForScene } : {}),
          maxFacts: maxAuditFacts,
        });
        const finalSceneItems = selectRelevantItems({
          candidateItemIds: candidateSceneItems,
          itemMeta: program.itemMeta,
          sceneTouchedItems,
          extraTier1Items: overrideItemRefs,
          includedFacts: sceneLiveFacts,
          facts: program.facts,
          predicates: program.predicates,
          narrativeTexts: sceneNarrativeTexts,
          itemsSnapshot: currSnap.items,
        });
        for (const p of participants) {
          p.items = p.items.filter((itId) => finalSceneItems.has(itId));
        }
        // Filter out passive item-location rides (e.g. moving Hero drags 20 untouched gadgets) so
        // adding/destroying an unrelated gadget in ep01 does not invalidate ep02 scene hashes.
        const prunedStateDiff = sceneStateDiff.filter((ch) => {
          const m = /^items\.([^.[]+)\.location$/.exec(ch.path);
          return !m || finalSceneItems.has(m[1]!);
        });
        sceneStateDiff.length = 0;
        sceneStateDiff.push(...prunedStateDiff);
        // Keep arrival priorKnowledge aligned with scoped relevantFacts so citations never fail auditCage
        const allowedSceneFactIds = new Set(sceneLiveFacts.map((f) => f.id));
        for (const arr of arrivals) {
          for (const fId of Object.keys(arr.priorKnowledge)) {
            if (!allowedSceneFactIds.has(fId)) {
              delete arr.priorKnowledge[fId];
            }
          }
        }
      } else {
        sceneLiveFacts = summarizeFacts(program.facts, currSnap.factTruths, activeFactIdsForScene);
      }

      const scnId = computeAuditItemId(
        "scene",
        {
          scene: scene.name,
          ...(timelineTag ? { timeline: timelineTag } : {}),
          participants,
          arrivals,
          stateDiff: sceneStateDiff,
          ...(sceneActions.length > 0 ? { actions: sceneActions } : {}),
          ...(sceneStepLog.length > 0 ? { stepLog: sceneStepLog } : {}),
          dialogueSummary,
          recentOverrides: sceneRecentOverrides,
          allows: sceneAllows,
          relevantFacts: sceneLiveFacts,
        },
        occurrenceCounts,
      );

      const scnItem: AuditSceneItem = {
        id: scnId,
        kind: "scene",
        scene: scene.name,
        ...(timelineTag ? { timeline: timelineTag } : {}),
        span: scene.nameSpan,
        participants,
        arrivals,
        stateDiff: sceneStateDiff,
        ...(sceneActions.length > 0 ? { actions: sceneActions } : {}),
        ...(sceneStepLog.length > 0 ? { stepLog: sceneStepLog } : {}),
        dialogueSummary,
        recentOverrides: sceneRecentOverrides,
        allows: sceneAllows,
        relevantFacts: sceneLiveFacts,
        suggestedPrompt: buildScenePrompt({
          scene: scene.name,
          ...(timelineTag ? { timeline: timelineTag } : {}),
          participants,
          arrivals,
          stateDiff: sceneStateDiff,
          ...(sceneActions.length > 0 ? { actions: sceneActions } : {}),
          ...(sceneStepLog.length > 0 ? { stepLog: sceneStepLog } : {}),
          dialogueSummary,
          recentOverrides: sceneRecentOverrides,
          allows: sceneAllows,
          relevantFacts: sceneLiveFacts,
        }),
      };
      sceneAuditItems.push(scnItem);
    }

    sceneAuditItems.sort((a, b) => a.span.start.offset - b.span.start.offset);
    auditItems.push(...sceneAuditItems);

    snapshots.push(currSnap);
    if (!isIsolatedTimeline) {
      eagerLatchOnceExprs(currSnap, sceneIdx, mainOnceLatches);
      mainSnapshots.push(currSnap);
      mainSnapshotSceneIndices.push(sceneIdx);
      mainSceneEntries.push({
        sceneIdx,
        scene,
        mainSnapIdx: mainSnapshots.length - 1,
        evalPrevSnap: rewoundInScene ? sceneEvalPrevSnap : prevSnap,
      });
      prevSnap = currSnap;
    }
  }

  // Post-execution pass: evaluate future-temporal laws (`eventually`, `within`) over main-timeline trace
  const findFirstFutureExpr = (
    expr: Expr,
  ): Extract<Expr, { kind: "TemporalExpr" | "WithinExpr" }> | null => {
    switch (expr.kind) {
      case "TemporalExpr":
        return expr.op === "eventually" ? expr : findFirstFutureExpr(expr.expr);
      case "WithinExpr":
        return expr;
      case "PrevExpr":
        return findFirstFutureExpr(expr.target);
      case "MemberExpr":
        return findFirstFutureExpr(expr.object);
      case "IndexExpr":
        return findFirstFutureExpr(expr.object) ?? findFirstFutureExpr(expr.index);
      case "CallExpr":
        for (const a of expr.args) {
          const hit = findFirstFutureExpr(a);
          if (hit) return hit;
        }
        return null;
      case "QuantifierExpr":
        return (
          (expr.filter ? findFirstFutureExpr(expr.filter) : null) ??
          findFirstFutureExpr(expr.body)
        );
      case "CountExpr":
        return expr.filter ? findFirstFutureExpr(expr.filter) : null;
      case "UnaryExpr":
        return findFirstFutureExpr(expr.operand);
      case "BinaryExpr":
        return findFirstFutureExpr(expr.left) ?? findFirstFutureExpr(expr.right);
      default:
        return null;
    }
  };

  const collectFutureExprs = (
    expr: Expr,
    out: Extract<Expr, { kind: "TemporalExpr" | "WithinExpr" }>[],
  ): void => {
    switch (expr.kind) {
      case "TemporalExpr":
        if (expr.op === "eventually") {
          out.push(expr);
          return;
        }
        collectFutureExprs(expr.expr, out);
        return;
      case "WithinExpr":
        out.push(expr);
        return;
      case "PrevExpr":
        collectFutureExprs(expr.target, out);
        return;
      case "MemberExpr":
        collectFutureExprs(expr.object, out);
        return;
      case "IndexExpr":
        collectFutureExprs(expr.object, out);
        collectFutureExprs(expr.index, out);
        return;
      case "CallExpr":
        for (const a of expr.args) collectFutureExprs(a, out);
        return;
      case "QuantifierExpr":
        if (expr.filter) collectFutureExprs(expr.filter, out);
        collectFutureExprs(expr.body, out);
        return;
      case "CountExpr":
        if (expr.filter) collectFutureExprs(expr.filter, out);
        return;
      case "UnaryExpr":
        collectFutureExprs(expr.operand, out);
        return;
      case "BinaryExpr":
        collectFutureExprs(expr.left, out);
        collectFutureExprs(expr.right, out);
        return;
      default:
        return;
    }
  };

  for (const law of program.laws) {
    if (law.scope === "step" || !exprUsesFuture(law.rule) || permanentlyOverridden.has(law.id)) continue;
    const lawStartScene = getLawStartScene(law.id);
    const tracker = vacuityTrackers.get(law.id)!;

    // Check <initial> (t = 0) if the law starts at episode 1, not resumed from checkpoint, and does not use `prev.*`
    if (!initialState && lawStartScene === 0 && !exprUsesPrev(law.rule)) {
      const ctx0: TraceContext = {
        snapshots: mainSnapshots,
        currentIndex: 0,
        latchedOnce: mainOnceLatches,
        activeSceneIdx: 0,
        snapshotSceneIndices: mainSnapshotSceneIndices,
      };
      tracker.evaluatedCount += 1;
      try {
        const holds0 = Boolean(
          evaluateExpr(law.rule, program, initSnap, initSnap, undefined, tracker, ctx0),
        );
        if (!holds0) {
          let openFuture0 = false;
          if (law.scope === "series") {
            try {
              openFuture0 = Boolean(
                evaluateExpr(law.rule, program, initSnap, initSnap, undefined, tracker, {
                  ...ctx0,
                  optimisticOpenFuture: true,
                }),
              );
            } catch (optErr) {
              if (optErr instanceof EvalRuntimeError) {
                diagnostics.push({
                  code: optErr.code,
                  severity: "error",
                  message: `Runtime error while evaluating temporal ${law.isAxiom ? "axiom" : "law"} '${law.id}' on initial state: ${optErr.message}`,
                  span: optErr.span,
                  related: [{ message: `${law.isAxiom ? "Axiom" : "Law"} '${law.id}' is defined here.`, span: law.span }],
                  ...(optErr.hint ? { hint: optErr.hint } : {}),
                });
                continue;
              }
              throw optErr;
            }
          }
          const holdsOptimistic0 = openFuture0 && !finale;
          const explanation = explainFailure(law.rule, program, initSnap, initSnap, undefined, ctx0);
          const kindLabel = law.isAxiom ? "axiom" : "law";
          if (holdsOptimistic0) {
            const obBindings = Object.keys(explanation.counterexample).length > 0
              ? cloneRecord(explanation.counterexample)
              : undefined;
            const obKey = makeObligationKey(law.id, obBindings);
            if (!emittedPendingLaws.has(obKey)) {
              emittedPendingLaws.add(obKey);
              const futureNode0 = findFirstFutureExpr(law.rule);
              const remainingSteps0 =
                futureNode0?.kind === "WithinExpr"
                  ? Math.max(0, futureNode0.steps - (mainSnapshots.length - 1))
                  : undefined;
              openSeriesObligationsMap.set(obKey, {
                lawId: law.id,
                originScene: initSnap.sceneName,
                ...(remainingSteps0 !== undefined ? { remainingSteps: remainingSteps0 } : {}),
                ...(obBindings ? { bindings: obBindings } : {}),
              });
              diagnostics.push({
                code: "PendingSeriesObligation",
                severity: "warning",
                message: `Initial state has an open series ${kindLabel} obligation '${law.id}': ${law.ruleSource}`,
                span: law.span,
                ...(Object.keys(explanation.counterexample).length > 0
                  ? { counterexample: explanation.counterexample }
                  : {}),
                ...(explanation.trace.length > 0 ? { trace: explanation.trace } : {}),
                hint: "This series-scoped temporal obligation is still open. Fulfill it in a continuing episode or run with --finale to enforce closure.",
              });
            }
          } else {
            let skipDuplicate = false;
            if (law.scope === "series" && finale && openFuture0) {
              const obBindings = Object.keys(explanation.counterexample).length > 0
                ? cloneRecord(explanation.counterexample)
                : undefined;
              const obKey = makeObligationKey(law.id, obBindings);
              if (emittedSeriesFinaleErrors.has(obKey)) {
                skipDuplicate = true;
              } else {
                emittedSeriesFinaleErrors.add(obKey);
              }
            }
            if (!skipDuplicate) {
              diagnostics.push({
                code: law.isAxiom ? "AxiomViolationError" : "LawViolationError",
                severity: "error",
                message: `Initial state violates temporal ${kindLabel} '${law.id}': ${law.ruleSource}`,
                span: law.span,
                ...(Object.keys(explanation.counterexample).length > 0
                  ? { counterexample: explanation.counterexample }
                  : {}),
                ...(explanation.trace.length > 0 ? { trace: explanation.trace } : {}),
                hint: "Ensure this temporal obligation is fulfilled before the end of the script.",
              });
            }
          }
        }
      } catch (err) {
        if (err instanceof EvalRuntimeError) {
          diagnostics.push({
            code: err.code,
            severity: "error",
            message: `Runtime error while evaluating temporal ${law.isAxiom ? "axiom" : "law"} '${law.id}' on initial state: ${err.message}`,
            span: err.span,
            related: [{ message: `${law.isAxiom ? "Axiom" : "Law"} '${law.id}' is defined here.`, span: law.span }],
            ...(err.hint ? { hint: err.hint } : {}),
          });
        } else {
          throw err;
        }
      }
    }

    let futurePermOverridden = false;
    for (const entry of mainSceneEntries) {
      if (futurePermOverridden) break;
      if (entry.sceneIdx < lawStartScene) continue;
      const sceneIdx = entry.sceneIdx;
      const isTargetScene = sceneIdx >= targetStartSceneIndex;
      const scene = entry.scene;
      const t = entry.mainSnapIdx;
      const sPrev = entry.evalPrevSnap;
      const sCurr = mainSnapshots[t]!;
      const ctxT: TraceContext = {
        snapshots: mainSnapshots,
        currentIndex: t,
        latchedOnce: mainOnceLatches,
        activeSceneIdx: sceneIdx,
        snapshotSceneIndices: mainSnapshotSceneIndices,
      };
      tracker.evaluatedCount += 1;

      let holds: boolean;
      try {
        holds = Boolean(
          evaluateExpr(law.rule, program, sPrev, sCurr, undefined, tracker, ctxT),
        );
      } catch (err) {
        if (err instanceof EvalRuntimeError) {
          diagnostics.push({
            code: err.code,
            severity: "error",
            message: `Runtime error while evaluating temporal ${law.isAxiom ? "axiom" : "law"} '${law.id}' in scene "${scene.name}": ${err.message}`,
            span: err.span,
            related: [{ message: `${law.isAxiom ? "Axiom" : "Law"} '${law.id}' is defined here.`, span: law.span }],
            ...(err.hint ? { hint: err.hint } : {}),
          });
          continue;
        }
        throw err;
      }

      if (!holds) {
        let openFuture = false;
        if (law.scope === "series") {
          try {
            openFuture = Boolean(
              evaluateExpr(law.rule, program, sPrev, sCurr, undefined, tracker, {
                ...ctxT,
                optimisticOpenFuture: true,
              }),
            );
          } catch (optErr) {
            if (optErr instanceof EvalRuntimeError) {
              diagnostics.push({
                code: optErr.code,
                severity: "error",
                message: `Runtime error while evaluating temporal ${law.isAxiom ? "axiom" : "law"} '${law.id}' in scene "${scene.name}": ${optErr.message}`,
                span: optErr.span,
                related: [{ message: `${law.isAxiom ? "Axiom" : "Law"} '${law.id}' is defined here.`, span: law.span }],
                ...(optErr.hint ? { hint: optErr.hint } : {}),
              });
              continue;
            }
            throw optErr;
          }
        }
        const holdsOptimistic = openFuture && !finale;
        const explanation = explainFailure(law.rule, program, sPrev, sCurr, undefined, ctxT);
        const primarySpan = resolveBlameSpan(explanation.touchedPaths, sceneIdx, scene.nameSpan);
        const ov = sceneOverridesByScene[sceneIdx]!.get(law.id);
        if (holdsOptimistic && !ov) {
          const obBindings = Object.keys(explanation.counterexample).length > 0
            ? cloneRecord(explanation.counterexample)
            : undefined;
          const obKey = makeObligationKey(law.id, obBindings);
          if (!emittedPendingLaws.has(obKey)) {
            emittedPendingLaws.add(obKey);
            const futureNodeT = findFirstFutureExpr(law.rule);
            const remainingStepsT =
              futureNodeT?.kind === "WithinExpr"
                ? Math.max(0, t + futureNodeT.steps - (mainSnapshots.length - 1))
                : undefined;
            openSeriesObligationsMap.set(obKey, {
              lawId: law.id,
              originScene: scene.name,
              ...(remainingStepsT !== undefined ? { remainingSteps: remainingStepsT } : {}),
              ...(obBindings ? { bindings: obBindings } : {}),
            });
            const kindLabel = law.isAxiom ? "axiom" : "law";
            diagnostics.push({
              code: "PendingSeriesObligation",
              severity: "warning",
              message: `Scene "${scene.name}" has an open series ${kindLabel} obligation '${law.id}': ${law.ruleSource}`,
              span: primarySpan,
              related: [
                {
                  message: `${law.isAxiom ? "Axiom" : "Law"} '${law.id}' is defined here${law.description ? `: ${law.description}` : "."}`,
                  span: law.span,
                },
              ],
              ...(Object.keys(explanation.counterexample).length > 0
                ? { counterexample: explanation.counterexample }
                : {}),
              ...(explanation.trace.length > 0 ? { trace: explanation.trace } : {}),
              hint: "This series-scoped temporal obligation is still open. Fulfill it in a continuing episode or run with --finale to enforce closure.",
            });
          }
          continue;
        }
        if (law.isAxiom) {
          if (law.scope === "series" && finale && openFuture) {
            const obBindings = Object.keys(explanation.counterexample).length > 0
              ? cloneRecord(explanation.counterexample)
              : undefined;
            const obKey = makeObligationKey(law.id, obBindings);
            if (emittedSeriesFinaleErrors.has(obKey)) continue;
            emittedSeriesFinaleErrors.add(obKey);
          }
          diagnostics.push({
            code: "AxiomViolationError",
            severity: "error",
            message: `Scene "${scene.name}" violates temporal axiom '${law.id}': ${law.ruleSource}`,
            span: primarySpan,
            related: [
              {
                message: `Axiom '${law.id}' is defined here${law.description ? `: ${law.description}` : "."}`,
                span: law.span,
              },
            ],
            ...(Object.keys(explanation.counterexample).length > 0
              ? { counterexample: explanation.counterexample }
              : {}),
            ...(explanation.trace.length > 0 ? { trace: explanation.trace } : {}),
            hint: `Axioms are irrevocable and cannot be overridden. Fulfill this temporal obligation after "${scene.name}".`,
          });
        } else {
          if (!ov) {
            if (law.scope === "series" && finale && openFuture) {
              const obBindings = Object.keys(explanation.counterexample).length > 0
                ? cloneRecord(explanation.counterexample)
                : undefined;
              const obKey = makeObligationKey(law.id, obBindings);
              if (emittedSeriesFinaleErrors.has(obKey)) continue;
              emittedSeriesFinaleErrors.add(obKey);
            }
            diagnostics.push({
              code: "LawViolationError",
              severity: "error",
              message: `Scene "${scene.name}" violates temporal law '${law.id}': ${law.ruleSource}`,
              span: primarySpan,
              related: [
                {
                  message: `Law '${law.id}' is defined here${law.description ? `: ${law.description}` : "."}`,
                  span: law.span,
                },
              ],
              ...(Object.keys(explanation.counterexample).length > 0
                ? { counterexample: explanation.counterexample }
                : {}),
              ...(explanation.trace.length > 0 ? { trace: explanation.trace } : {}),
              hint: `Fulfill this temporal obligation in a later scene, or add \`override ${law.id} because "..."\` in "${scene.name}".`,
            });
          } else {
            ov.used = true;
            if (isTargetScene && !ov.auditWarned) {
              ov.auditWarned = true;
              diagnostics.push({
                code: "OverrideAuditPending",
                severity: "warning",
                message: `Law '${law.id}' was ${ov.stmt.permanent ? "permanently overridden" : "overridden"} in scene "${scene.name}" and is pending semantic audit.`,
                span: ov.stmt.span,
                related: [{ message: `Law '${law.id}' is defined here: ${law.ruleSource}`, span: law.span }],
                hint: `Reason: "${ov.stmt.reason}". Run \`kanon audit <file.kn> --dry-run\` to inspect the audit payload.`,
              });
            }
            if (ov.stmt.permanent) {
              futurePermOverridden = true;
              if (!permanentlyOverridden.has(law.id)) {
                permanentlyOverridden.set(law.id, { sceneName: scene.name, stmt: ov.stmt });
              }
            }
            appliedOverrideRecords.push({
              summary: {
                scene: scene.name,
                lawId: law.id,
                permanent: ov.stmt.permanent,
                reason: ov.stmt.reason,
              },
              sceneIndex: sceneIdx,
              effectiveOffset: primarySpan.start.offset,
            });
            if (isTargetScene) {
              const beforeCopy = cloneSnapshot(sPrev, sPrev.sceneName);
              const afterCopy = cloneSnapshot(sCurr, sCurr.sceneName);
              const stateDiff = computeSnapshotDiff(beforeCopy, afterCopy);
              const ruleStateValues = collectRuleStateValues(law.rule, program, sPrev, sCurr);
              const participantContext = collectOverrideParticipants(
                stateDiff,
                ruleStateValues,
                afterCopy,
              );
              const totalFactsCount = Object.keys(program.facts).length;
              const totalWorldCount = Object.keys(afterCopy.world).length;
              const useScoped = shouldScopeAudit(
        totalFactsCount,
        totalWorldCount,
        Object.keys(afterCopy.items).length,
      );
              const activeFactIds = program.entityActiveFromScene
                ? new Set(
                    Object.keys(program.facts).filter((id) =>
                      isEntityActiveAtScene(program, "facts", id, sceneIdx),
                    ),
                  )
                : undefined;
              let liveFacts: { id: string; truth: boolean; description: string }[];
              if (useScoped) {
                const tier1 = new Set<string>();
                const ruleRefs = new Set<string>();
                const ruleWorldRefs = new Set<string>();
                collectExprRefs(law.rule, ruleRefs, ruleWorldRefs, program.predicates);
                for (const r of ruleRefs) {
                  if (hasOwn(program.facts, r)) tier1.add(r);
                }
                for (const ch of stateDiff) {
                  const fm = /^facts\.([^.[]+)/.exec(ch.path);
                  if (fm) tier1.add(fm[1]!);
                  const km = /\.knowledge\[([^\]]+)\]/.exec(ch.path);
                  if (km) tier1.add(km[1]!);
                }
                const ctxChars = participantContext.map((p) => p.id);
                const sceneEntities = new Set<string>(ctxChars);
                for (const r of ruleRefs) sceneEntities.add(r);
                liveFacts = selectRelevantFacts({
                  facts: program.facts,
                  factTruths: afterCopy.factTruths,
                  tier1Ids: tier1,
                  narrativeTexts: [
                    ov.stmt.reason,
                    law.description,
                    law.ruleSource,
                    ...participantContext.flatMap((p) => [p.bio, p.arc ?? "", p.goal ?? ""]),
                  ],
                  contextCharIds: ctxChars,
                  characters: afterCopy.characters,
                  sceneEntityIds: sceneEntities,
                  sceneWorldVars: ruleWorldRefs,
                  predicates: program.predicates,
                  ...(activeFactIds ? { allowedFactIds: activeFactIds } : {}),
                  maxFacts: maxAuditFacts,
                });
              } else {
                liveFacts = summarizeFacts(program.facts, afterCopy.factTruths, activeFactIds);
              }
              const ovId = computeAuditItemId(
                "override",
                {
                  scene: scene.name,
                  lawId: law.id,
                  permanent: ov.stmt.permanent,
                  lawRule: law.ruleSource,
                  lawDescription: law.description,
                  reason: ov.stmt.reason,
                  stateDiff,
                  ruleStateValues,
                  ...(participantContext.length > 0 ? { participantContext } : {}),
                  relevantFacts: liveFacts,
                },
                occurrenceCounts,
              );
              auditItems.push({
                id: ovId,
                kind: "override",
                scene: scene.name,
                permanent: ov.stmt.permanent,
                lawId: law.id,
                lawRule: law.ruleSource,
                lawDescription: law.description,
                reason: ov.stmt.reason,
                span: ov.stmt.span,
                stateDiff,
                ruleStateValues,
                ...(participantContext.length > 0 ? { participantContext } : {}),
                beforeSnapshot: beforeCopy,
                afterSnapshot: afterCopy,
                relevantFacts: liveFacts,
                ...(useScoped ? { scoped: true } : {}),
                suggestedPrompt: buildOverridePrompt({
                  scene: scene.name,
                  permanent: ov.stmt.permanent,
                  lawId: law.id,
                  lawRule: law.ruleSource,
                  lawDescription: law.description,
                  reason: ov.stmt.reason,
                  stateDiff,
                  ruleStateValues,
                  ...(participantContext.length > 0 ? { participantContext } : {}),
                  beforeSnapshot: beforeCopy,
                  afterSnapshot: afterCopy,
                  relevantFacts: liveFacts,
                  ...(useScoped ? { scoped: true } : {}),
                }),
              });
            }
          }
        }
      }
    }
  }

  auditItems.sort((a, b) => a.span.start.offset - b.span.start.offset);

  // Warn about unnecessary overrides across target episode scenes (now including future-temporal laws)
  for (let sceneIdx = targetStartSceneIndex; sceneIdx < program.scenes.length; sceneIdx++) {
    const scene = program.scenes[sceneIdx]!;
    const sceneOverrides = sceneOverridesByScene[sceneIdx]!;
    for (const [lawId, ov] of sceneOverrides.entries()) {
      if (!ov.used && !ov.redundant) {
        const law = getOwn(program.lawsById, lawId);
        const builtIn = getOwn(BUILTIN_LAWS, lawId);
        diagnostics.push({
          code: "UnnecessaryOverride",
          severity: "warning",
          message: `Unnecessary override: law '${lawId}' was not violated in scene "${scene.name}".`,
          span: ov.stmt.span,
          ...(law
            ? {
                related: [
                  {
                    message: `Law '${lawId}' rule held: ${law.ruleSource}`,
                    span: law.span,
                  },
                ],
              }
            : builtIn
              ? {
                  hint: `Built-in law '${lawId}' rule held (${builtIn.ruleSource}). Remove this override to keep the script clean.`,
                }
              : {}),
          ...(!builtIn
            ? {
                hint: "Remove this override to keep the script clean. It has been excluded from the audit payload.",
              }
            : {}),
        });
      }
    }
  }

  // Re-check carried `scope = series` obligations from initialState checkpoint
  if (initialState && initialState.openSeriesObligations.length > 0) {
    const newMainSteps = mainSnapshots.length - 1;
    for (const ob of initialState.openSeriesObligations) {
      const law = getOwn(program.lawsById, ob.lawId);
      if (!law || permanentlyOverridden.has(ob.lawId)) continue;
      const futureNodes: Extract<Expr, { kind: "TemporalExpr" | "WithinExpr" }>[] = [];
      collectFutureExprs(law.rule, futureNodes);
      if (futureNodes.length === 0) continue;

      const env = ob.bindings ? new Map<string, RuntimeValue>(Object.entries(ob.bindings)) : undefined;
      const maxIdx =
        ob.remainingSteps !== undefined
          ? Math.min(ob.remainingSteps, mainSnapshots.length - 1)
          : mainSnapshots.length - 1;
      const startK = mainSnapshots.length > 1 ? 1 : 0;

      let allFulfilled = true;
      let hadRuntimeErr = false;
      for (const futureNode of futureNodes) {
        let nodeFulfilled = false;
        for (let k = startK; k <= maxIdx; k++) {
          const s = mainSnapshots[k]!;
          const sPrevK = k > 0 ? mainSnapshots[k - 1]! : s;
          const kCtx: TraceContext = {
            snapshots: mainSnapshots,
            currentIndex: k,
            latchedOnce: mainOnceLatches,
            activeSceneIdx: mainSnapshotSceneIndices[k] ?? 0,
            snapshotSceneIndices: mainSnapshotSceneIndices,
          };
          try {
            if (Boolean(evaluateExpr(futureNode.expr, program, sPrevK, s, env, undefined, kCtx))) {
              nodeFulfilled = true;
              break;
            }
          } catch (err) {
            if (err instanceof EvalRuntimeError) {
              diagnostics.push({
                code: err.code,
                severity: "error",
                message: `Runtime error while checking carried series obligation '${law.id}': ${err.message}`,
                span: err.span,
                ...(err.hint ? { hint: err.hint } : {}),
              });
              hadRuntimeErr = true;
              break;
            }
            throw err;
          }
        }
        if (hadRuntimeErr) break;
        if (!nodeFulfilled) {
          allFulfilled = false;
          break;
        }
      }
      if (allFulfilled || hadRuntimeErr) continue;

      const kindLabel = law.isAxiom ? "axiom" : "law";
      const budgetExpired =
        ob.remainingSteps !== undefined && newMainSteps >= ob.remainingSteps;
      const obKey = makeObligationKey(law.id, ob.bindings);
      if (finale || budgetExpired) {
        if (finale && !budgetExpired) {
          if (emittedSeriesFinaleErrors.has(obKey)) continue;
          emittedSeriesFinaleErrors.add(obKey);
        }
        diagnostics.push({
          code: law.isAxiom ? "AxiomViolationError" : "LawViolationError",
          severity: "error",
          message: `Carried series ${kindLabel} obligation '${law.id}' (opened in ${JSON.stringify(ob.originScene)}) was ${budgetExpired ? "not fulfilled within its step window" : "still unfulfilled at finale"}: ${law.ruleSource}`,
          span: law.span,
          ...(ob.bindings ? { counterexample: cloneRecord(ob.bindings) } : {}),
          hint: "Fulfill this carried obligation in the continuing episode before running with --finale.",
        });
      } else if (!emittedPendingLaws.has(obKey)) {
        emittedPendingLaws.add(obKey);
        const nextRemaining =
          ob.remainingSteps !== undefined
            ? Math.max(0, ob.remainingSteps - newMainSteps)
            : undefined;
        openSeriesObligationsMap.set(obKey, {
          lawId: law.id,
          originScene: ob.originScene,
          ...(nextRemaining !== undefined ? { remainingSteps: nextRemaining } : {}),
          ...(ob.bindings ? { bindings: cloneRecord(ob.bindings) } : {}),
        });
        diagnostics.push({
          code: "PendingSeriesObligation",
          severity: "warning",
          message: `Carried series ${kindLabel} obligation '${law.id}' (opened in ${JSON.stringify(ob.originScene)}) is still open: ${law.ruleSource}`,
          span: law.span,
          ...(ob.bindings ? { counterexample: cloneRecord(ob.bindings) } : {}),
          hint: "Fulfill this obligation in a continuing episode or run with --finale to enforce closure.",
        });
      }
    }
  }

  // Travinha #3: Warn about vacuous implication laws whose premise never fired
  for (const law of program.laws) {
    const tracker = vacuityTrackers.get(law.id);
    if (
      tracker &&
      tracker.targetImplies !== null &&
      tracker.evaluatedCount > 0 &&
      !tracker.fired &&
      !permanentlyOverridden.has(law.id)
    ) {
      diagnostics.push({
        code: "VacuousLawWarning",
        severity: "warning",
        message: `${law.isAxiom ? "Axiom" : "Law"} '${law.id}' was vacuously true: its implication premise never triggered across the script.`,
        span: law.span,
        hint: "Check if the condition has a typo or is unreachable, or remove the unused rule.",
      });
    }
  }

  const serializePermMap = (
    map: ReadonlyMap<string, { sceneName: string; stmt: OverrideStmt }>,
  ): Record<string, SerializedPermanentOverride> => {
    const out: Record<string, SerializedPermanentOverride> = {};
    for (const [lawId, info] of map.entries()) {
      setOwn(out, lawId, {
        lawId,
        sceneName: info.sceneName,
        reason: info.stmt.reason,
        file: info.stmt.span.file,
      });
    }
    return out;
  };

  const mapToBoolRecord = (m: ReadonlyMap<string, boolean>): Record<string, boolean> => {
    const out: Record<string, boolean> = {};
    for (const [k, v] of m.entries()) {
      if (v) setOwn(out, k, true);
    }
    return out;
  };

  const serializedCheckpoints: Record<string, SerializedCheckpointMark> = {};
  for (const [label, cp] of mainCheckpoints.entries()) {
    setOwn(serializedCheckpoints, label, {
      label,
      snapshot: cloneSnapshot(cp.snapshot, cp.snapshot.sceneName),
      eventFactLatches: mapToBoolRecord(cp.factLatches),
      onceLatches: mapToBoolRecord(cp.onceLatches),
      permanentlyOverridden: serializePermMap(cp.permanentlyOverridden),
      recentOverridesCount: cp.appliedOverridesLength,
    });
  }

  const finalVacuityFired: string[] = [];
  for (const [lawId, tr] of vacuityTrackers.entries()) {
    if (tr.fired) finalVacuityFired.push(lawId);
  }
  finalVacuityFired.sort();

  const lastMainSnap = mainSnapshots[mainSnapshots.length - 1] ?? initSnap;
  const lastMainSceneIdx =
    mainSceneEntries.length > 0 ? mainSceneEntries[mainSceneEntries.length - 1]!.sceneIdx : -1;

  // End-of-episode hygiene check for ephemeral locations
  const ephemeralLocationList = [...program.ephemeralLocations].sort();
  if (ephemeralLocationList.length > 0) {
    const endSpan =
      lastMainSceneIdx >= 0 ? program.scenes[lastMainSceneIdx]!.nameSpan : cpSyntheticSpan;
    const ephSeverity = finale || strict ? "error" : "warning";
    for (const [charId, ch] of Object.entries(lastMainSnap.characters)) {
      if (ch.location !== null && program.ephemeralLocations.has(ch.location)) {
        diagnostics.push({
          code: "EphemeralLocationOccupiedWarning",
          severity: ephSeverity,
          message: `Character '${charId}' remained in ephemeral location '${ch.location}' at the end of the episode.`,
          span: endSpan,
          hint: `Move '${charId}' out of '${ch.location}' before the episode ends (or keep the location non-ephemeral if persistent).`,
        });
      }
    }
    for (const [itemId, it] of Object.entries(lastMainSnap.items)) {
      if (
        !it.destroyed &&
        it.owner === null &&
        it.container === null &&
        it.location !== null &&
        program.ephemeralLocations.has(it.location)
      ) {
        diagnostics.push({
          code: "EphemeralLocationOccupiedWarning",
          severity: ephSeverity,
          message: `Item '${itemId}' remained in ephemeral location '${it.location}' at the end of the episode.`,
          span: endSpan,
          hint: `Transfer or move '${itemId}' out of '${it.location}' (or 'destroy ${itemId}') before the episode ends.`,
        });
      }
    }
  }

  const finalState: KanonStateCheckpoint = {
    schemaVersion: STATE_CHECKPOINT_SCHEMA_VERSION,
    sourceFile: program.file,
    sourceHash: options?.sourceHash ?? sha256Hex(`${program.file}:${program.scenes.length}:${lastMainSnap.sceneName}`),
    scenesExecuted: (initialState?.scenesExecuted ?? 0) + program.scenes.length,
    snapshot: cloneSnapshot(lastMainSnap, lastMainSnap.sceneName),
    eventFactLatches: mapToBoolRecord(mainFactLatches),
    onceLatches: mapToBoolRecord(mainOnceLatches),
    permanentlyOverridden: serializePermMap(permanentlyOverridden),
    recentOverrides: appliedOverrideRecords
      .filter((r) => r.summary.permanent || r.sceneIndex === lastMainSceneIdx)
      .map((r) => ({ ...r.summary })),
    vacuityFired: finalVacuityFired,
    openSeriesObligations: [...openSeriesObligationsMap.values()],
    activeCheckpoints: serializedCheckpoints,
    ...(ephemeralLocationList.length > 0 ? { ephemeralLocations: ephemeralLocationList } : {}),
  };

  return {
    snapshots,
    auditPayload: finalizeAuditPayload(program.file, auditItems),
    diagnostics,
    finalState,
  };
}
