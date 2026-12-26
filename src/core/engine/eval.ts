import type { RuleStateValue } from "../auditPayload.js";
import type { Expr } from "../ast.js";
import type { CheckedProgram, Snapshot } from "../checker.js";
import { getOwn, hasOwn, setOwn } from "../safeRecord.js";
import type { Span } from "../span.js";
import {
  type EpistemicState,
  isAssignable,
  type KanonType,
  type RuntimeValue,
  TYPE_BOOL,
  TYPE_CHARACTER,
  TYPE_EPISTEMIC,
  TYPE_FACT,
  TYPE_FLOAT,
  TYPE_INT,
  TYPE_ITEM,
  TYPE_LOCATION,
  TYPE_NULL,
  TYPE_PERSONA,
  TYPE_STRING,
} from "../types.js";
import {
  resolveEffectiveItemLocation,
  resolveItemRootOwner,
} from "./snapshot.js";
import {
  EvalRuntimeError,
  type EvalValue,
  type FailureExplanation,
  type TraceContext,
  type VacuityTracker,
} from "./types.js";

export function isKnowledgeMap(value: EvalValue): value is Record<string, EpistemicState> {
  return value !== null && typeof value === "object";
}

export function knowledgeMapsEqual(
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

export function exprUsesPrev(expr: Expr): boolean {
  switch (expr.kind) {
    case "PrevExpr":
      return true;
    case "MemberExpr":
      return exprUsesPrev(expr.object);
    case "IndexExpr":
      return exprUsesPrev(expr.object) || exprUsesPrev(expr.index);
    case "ThinksExpr":
      return exprUsesPrev(expr.observer) || exprUsesPrev(expr.target) || exprUsesPrev(expr.fact);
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

export function exprUsesFuture(expr: Expr): boolean {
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
    case "ThinksExpr":
      return exprUsesFuture(expr.observer) || exprUsesFuture(expr.target) || exprUsesFuture(expr.fact);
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


export function formatExprPath(expr: Expr): string | null {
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
    case "ThinksExpr": {
      const obs = formatExprPath(expr.observer);
      const tgt = formatExprPath(expr.target);
      const fct = formatExprPath(expr.fact);
      return obs && tgt && fct ? `${obs}.thinks(${tgt}.knowledge[${fct}])` : null;
    }
    default:
      return null;
  }
}

export function collectRuleStateValues(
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
      case "ThinksExpr":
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

export function isEntityActiveAtScene(
  program: CheckedProgram,
  kind: "characters" | "items" | "facts" | "personas",
  id: string,
  activeSceneIdx: number | undefined,
): boolean {
  if (activeSceneIdx === undefined || !program.entityActiveFromScene) return true;
  const start = getOwn(program.entityActiveFromScene[kind], id);
  return start === undefined || start <= activeSceneIdx;
}

export function resolveRuntimeDomain(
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


export function findTrackedImplies(expr: Expr): Expr | null {
  let curr = expr;
  while (curr.kind === "QuantifierExpr" && curr.quantifier === "forall") {
    curr = curr.body;
  }
  if (curr.kind === "BinaryExpr" && curr.op === "implies") {
    return curr;
  }
  return null;
}


const CANONICAL_EXPR_KEY_CACHE = new WeakMap<Expr, string>();

export function formatCanonicalExprKey(expr: Expr): string {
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
    case "ThinksExpr":
      result = `(${formatCanonicalExprKey(expr.observer)}.thinks(${formatCanonicalExprKey(expr.target)}.knowledge[${formatCanonicalExprKey(expr.fact)}]))`;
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
      result =
        expr.durationMinutes !== undefined
          ? `within(${expr.durationMinutes}m,${formatCanonicalExprKey(expr.expr)})`
          : `within(${expr.steps},${formatCanonicalExprKey(expr.expr)})`;
      break;
  }
  CANONICAL_EXPR_KEY_CACHE.set(expr, result);
  return result;
}

export function buildOnceLatchKey(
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

export function inferRuntimeValueType(val: RuntimeValue, program: CheckedProgram): KanonType {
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

export function isRuntimeValueAssignable(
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

export function isExprFreeOfBoundVars(expr: Expr, bound: ReadonlySet<string>): boolean {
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

export function collectUnquantifiedOnceExprs(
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
    case "ThinksExpr": {
      const obs = evaluateExpr(expr.observer, program, prevSnap, currSnap, env, undefined, traceCtx);
      const tgt = evaluateExpr(expr.target, program, prevSnap, currSnap, env, undefined, traceCtx);
      const fct = evaluateExpr(expr.fact, program, prevSnap, currSnap, env, undefined, traceCtx);
      if (typeof obs === "string" && typeof tgt === "string" && typeof fct === "string") {
        const obsCh = getOwn(currSnap.characters, obs);
        return getOwn(getOwn(obsCh?.beliefs, tgt), fct) ?? "Unaware";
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
      if (expr.callee.name === "in_faction") {
        const charVal = evaluateExpr(expr.args[0]!, program, prevSnap, currSnap, env, undefined, traceCtx);
        const facArg = expr.args[1]!;
        const facName = facArg.kind === "IdentExpr" ? facArg.name : String(evaluateExpr(facArg, program, prevSnap, currSnap, env, undefined, traceCtx));
        if (typeof charVal !== "string") return false;
        const members = getOwn(currSnap.factions, facName);
        return members ? members.includes(charVal) : false;
      }
      if (hasOwn(program.relations, expr.callee.name)) {
        const rel = getOwn(program.relations, expr.callee.name)!;
        const fromVal = evaluateExpr(expr.args[0]!, program, prevSnap, currSnap, env, undefined, traceCtx);
        const toVal = evaluateExpr(expr.args[1]!, program, prevSnap, currSnap, env, undefined, traceCtx);
        if (typeof fromVal !== "string" || typeof toVal !== "string") return rel.defaultValue;
        const relMap = getOwn(currSnap.relations, rel.id);
        const val = getOwn(relMap, `${fromVal}->${toVal}`);
        return val !== undefined ? val : rel.defaultValue;
      }
      if (hasOwn(program.resources, expr.callee.name)) {
        const res = getOwn(program.resources, expr.callee.name)!;
        const ownerVal = evaluateExpr(expr.args[0]!, program, prevSnap, currSnap, env, undefined, traceCtx);
        if (typeof ownerVal !== "string") return res.defaultValue;
        const resMap = getOwn(currSnap.resources, res.id);
        const val = getOwn(resMap, ownerVal);
        return val !== undefined ? val : res.defaultValue;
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
      if (expr.durationMinutes !== undefined) {
        const originSnap = traceCtx.snapshots[traceCtx.currentIndex];
        const originMin = originSnap?.clockMinutes;
        if (originMin === undefined) {
          return Boolean(traceCtx.optimisticOpenFuture);
        }
        let sawPastWindow = false;
        for (let k = traceCtx.currentIndex; k < traceCtx.snapshots.length; k++) {
          const s = traceCtx.snapshots[k]!;
          if (s.clockMinutes !== undefined && s.clockMinutes - originMin > expr.durationMinutes) {
            sawPastWindow = true;
            break;
          }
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
        if (traceCtx.optimisticOpenFuture && !sawPastWindow) {
          return true;
        }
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


export function formatConcreteValue(val: EvalValue): string {
  if (val === null) return "null";
  if (typeof val === "object") return JSON.stringify(val);
  return String(val);
}

export function formatExprText(expr: Expr): string {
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
    case "ThinksExpr":
      return `${formatExprText(expr.observer)}.thinks(${formatExprText(expr.target)}.knowledge[${formatExprText(expr.fact)}])`;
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

export function collectBlamePaths(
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
    case "ThinksExpr": {
      const obsId = resolveObj(expr.observer);
      const tgtId = resolveObj(expr.target);
      const factId = resolveObj(expr.fact);
      if (obsId && tgtId && factId) {
        out.add(`characters.${obsId}.beliefs.${tgtId}[${factId}]`);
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

export function formatConcreteDetails(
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
      case "ThinksExpr":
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

export function explainFailure(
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


export function exprUsesPrevPersona(expr: Expr, charId: string): boolean {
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
      case "ThinksExpr":
        walk(node.observer);
        walk(node.target);
        walk(node.fact);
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

export const findFirstFutureExpr = (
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
      case "ThinksExpr":
        return (
          findFirstFutureExpr(expr.observer) ??
          findFirstFutureExpr(expr.target) ??
          findFirstFutureExpr(expr.fact)
        );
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


export const collectFutureExprs = (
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
      case "ThinksExpr":
        collectFutureExprs(expr.observer, out);
        collectFutureExprs(expr.target, out);
        collectFutureExprs(expr.fact, out);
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
