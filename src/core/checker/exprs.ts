import {
  type Expr,
} from "../ast.js";
import { getOwn, hasOwn } from "../safeRecord.js";
import type { Span } from "../span.js";
import {
  isAssignable,
  isEpistemicState,
  type KanonType,
  optionalType,
  traitType,
  typeToString,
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
} from "../types.js";
import {
  type CheckerContext,
  isBuiltInLaw,
  type NullFacts,
  type PrevContext,
  type ScopeEntry,
  suggestClosest,
  type TemporalContext,
} from "./types.js";

export interface ExprChecker {
  unwrapOptional: (t: KanonType) => KanonType;
  areComparable: (left: KanonType, right: KanonType) => boolean;
  extractPathKey: (expr: Expr) => string | null;
  extractNullFacts: (expr: Expr) => NullFacts;
  resolvePropertyType: (
    objExpr: Expr,
    objType: KanonType,
    propIdent: { name: string; span: Span },
    scope: ReadonlyMap<string, ScopeEntry>,
  ) => KanonType | null;
  inferExprType: (
    expr: Expr,
    prevContext: PrevContext,
    scope?: ReadonlyMap<string, ScopeEntry>,
    nonNullPaths?: ReadonlySet<string>,
    temporalContext?: TemporalContext,
    depth?: number,
    skipNarrow?: boolean,
  ) => KanonType | null;
}

export function createExprChecker(ctx: CheckerContext): ExprChecker {
  const {
    diagnostics,
    symbols,
    locations,
    facts,
    personas,
    traits,
    predicates,
    relations,
    factions,
    resources,
    characterMeta,
    characterSchemas,
    itemMeta,
    itemSchemas,
    worldSchema,
    traitTargetByName,
    exprTypes,
    emptyScope,
    emptyNonNull,
    isExprAssignable,
  } = ctx;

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
      case "ThinksExpr": {
        const obs = extractPathKey(expr.observer);
        const tgt = extractPathKey(expr.target);
        const fct = extractPathKey(expr.fact);
        return obs && tgt && fct ? `${obs}.thinks(${tgt}.knowledge[${fct}])` : null;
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
          case "Relation":
            diagnostics.push({
              code: "TypeMismatchError",
              severity: "error",
              message: `Relation '${sym.name}' must be called with two characters (e.g. '${sym.name}(A, B)').`,
              span: expr.span,
            });
            return null;
          case "Faction":
            diagnostics.push({
              code: "TypeMismatchError",
              severity: "error",
              message: `Faction '${sym.name}' cannot be used as a standalone value. Use 'in_faction(Char, ${sym.name})'.`,
              span: expr.span,
            });
            return null;
          case "Resource":
            diagnostics.push({
              code: "TypeMismatchError",
              severity: "error",
              message: `Resource '${sym.name}' must be called with a character (e.g. '${sym.name}(A)').`,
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
      case "ThinksExpr": {
        const obsType = inferExprType(expr.observer, prevContext, scope, nonNullPaths, temporalContext, depth + 1);
        const tgtType = inferExprType(expr.target, prevContext, scope, nonNullPaths, temporalContext, depth + 1);
        const factType = inferExprType(expr.fact, prevContext, scope, nonNullPaths, temporalContext, depth + 1);
        if (obsType && !isAssignable(TYPE_CHARACTER, obsType)) {
          diagnostics.push({
            code: "TypeMismatchError",
            severity: "error",
            message: `'.thinks(...)' observer must be a Character, got '${typeToString(obsType)}'.`,
            span: expr.observer.span,
          });
        }
        if (tgtType && !isAssignable(TYPE_CHARACTER, tgtType)) {
          diagnostics.push({
            code: "TypeMismatchError",
            severity: "error",
            message: `'.thinks(...)' target must be a Character, got '${typeToString(tgtType)}'.`,
            span: expr.target.span,
          });
        }
        if (factType && !isAssignable(TYPE_FACT, factType)) {
          diagnostics.push({
            code: "TypeMismatchError",
            severity: "error",
            message: `'.thinks(...)' fact index must be a Fact, got '${typeToString(factType)}'.`,
            span: expr.fact.span,
          });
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
        if (expr.callee.name === "in_faction") {
          if (expr.args.length !== 2) {
            diagnostics.push({
              code: "TypeMismatchError",
              severity: "error",
              message: `Built-in predicate 'in_faction' expects 2 argument(s), got ${expr.args.length}.`,
              span: expr.span,
            });
            for (const arg of expr.args) inferExprType(arg, prevContext, scope, nonNullPaths, temporalContext, depth + 1);
            return record(TYPE_BOOL);
          }
          const charArg = expr.args[0]!;
          const charType = inferExprType(charArg, prevContext, scope, nonNullPaths, temporalContext, depth + 1);
          if (charType && !isAssignable(TYPE_CHARACTER, charType)) {
            diagnostics.push({
              code: "TypeMismatchError",
              severity: "error",
              message: `First argument of 'in_faction' must be a Character, got '${typeToString(charType)}'.`,
              span: charArg.span,
            });
          }
          const facArg = expr.args[1]!;
          if (facArg.kind !== "IdentExpr") {
            diagnostics.push({
              code: "TypeMismatchError",
              severity: "error",
              message: `Second argument of 'in_faction' must be a Faction identifier.`,
              span: facArg.span,
            });
          } else {
            const facSym = symbols.get(facArg.name);
            if (!facSym || facSym.kind !== "Faction" || !hasOwn(factions, facSym.name)) {
              diagnostics.push({
                code: facSym ? "TypeMismatchError" : "UndefinedSymbolError",
                severity: "error",
                message: facSym
                  ? `Second argument of 'in_faction' must be a Faction, got ${facSym.kind} '${facArg.name}'.`
                  : `Undefined faction '${facArg.name}' in 'in_faction'.`,
                span: facArg.span,
              });
            }
          }
          return record(TYPE_BOOL);
        }
        if (hasOwn(relations, expr.callee.name)) {
          const relInfo = getOwn(relations, expr.callee.name)!;
          if (expr.args.length !== 2) {
            diagnostics.push({
              code: "TypeMismatchError",
              severity: "error",
              message: `Relation '${relInfo.id}' expects 2 Character argument(s), got ${expr.args.length}.`,
              span: expr.span,
            });
            for (const arg of expr.args) inferExprType(arg, prevContext, scope, nonNullPaths, temporalContext, depth + 1);
            return record(relInfo.valueType);
          }
          for (const argExpr of expr.args) {
            const argType = inferExprType(argExpr, prevContext, scope, nonNullPaths, temporalContext, depth + 1);
            if (argType && !isAssignable(TYPE_CHARACTER, argType)) {
              diagnostics.push({
                code: "TypeMismatchError",
                severity: "error",
                message: `Relation '${relInfo.id}' expects 'Character' arguments, got '${typeToString(argType)}'.`,
                span: argExpr.span,
              });
            }
          }
          return record(relInfo.valueType);
        }
        if (hasOwn(resources, expr.callee.name)) {
          const resInfo = getOwn(resources, expr.callee.name)!;
          if (expr.args.length !== 1) {
            diagnostics.push({
              code: "TypeMismatchError",
              severity: "error",
              message: `Resource '${resInfo.id}' expects 1 Character argument, got ${expr.args.length}.`,
              span: expr.span,
            });
            for (const arg of expr.args) inferExprType(arg, prevContext, scope, nonNullPaths, temporalContext, depth + 1);
            return record(TYPE_INT);
          }
          const argExpr = expr.args[0]!;
          const argType = inferExprType(argExpr, prevContext, scope, nonNullPaths, temporalContext, depth + 1);
          if (argType && !isAssignable(TYPE_CHARACTER, argType)) {
            diagnostics.push({
              code: "TypeMismatchError",
              severity: "error",
              message: `Resource '${resInfo.id}' expects a 'Character' argument, got '${typeToString(argType)}'.`,
              span: argExpr.span,
            });
          }
          return record(TYPE_INT);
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


  return {
    unwrapOptional,
    areComparable,
    extractPathKey,
    extractNullFacts,
    resolvePropertyType,
    inferExprType,
  };
}
