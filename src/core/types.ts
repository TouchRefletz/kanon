export const EPISTEMIC_VALUES = [
  "Unaware",
  "Suspects",
  "Believes",
  "Disbelieves",
  "Knows",
  "KnowsFalse",
] as const;

export type EpistemicState = (typeof EPISTEMIC_VALUES)[number];

export function isEpistemicState(value: string): value is EpistemicState {
  return (EPISTEMIC_VALUES as readonly string[]).includes(value);
}

export type PrimitiveTypeName = "Bool" | "Int" | "Float" | "String";
export type EntityTypeName =
  | "Location"
  | "Character"
  | "Item"
  | "Fact"
  | "Persona"
  | "Epistemic";

export type TraitTarget = "character" | "item" | "any";

export type KanonType =
  | { kind: "Primitive"; name: PrimitiveTypeName }
  | { kind: "Entity"; name: EntityTypeName }
  | { kind: "Trait"; name: string; target: TraitTarget }
  | { kind: "Optional"; inner: KanonType }
  | { kind: "Map"; key: "Fact"; value: "Epistemic" }
  | { kind: "Null" };

export function traitType(name: string, target: TraitTarget): KanonType {
  return { kind: "Trait", name, target };
}

export const TYPE_BOOL: KanonType = { kind: "Primitive", name: "Bool" };
export const TYPE_INT: KanonType = { kind: "Primitive", name: "Int" };
export const TYPE_FLOAT: KanonType = { kind: "Primitive", name: "Float" };
export const TYPE_STRING: KanonType = { kind: "Primitive", name: "String" };
export const TYPE_LOCATION: KanonType = { kind: "Entity", name: "Location" };
export const TYPE_CHARACTER: KanonType = { kind: "Entity", name: "Character" };
export const TYPE_ITEM: KanonType = { kind: "Entity", name: "Item" };
export const TYPE_FACT: KanonType = { kind: "Entity", name: "Fact" };
export const TYPE_PERSONA: KanonType = { kind: "Entity", name: "Persona" };
export const TYPE_EPISTEMIC: KanonType = { kind: "Entity", name: "Epistemic" };
export const TYPE_NULL: KanonType = { kind: "Null" };
export const TYPE_KNOWLEDGE_MAP: KanonType = {
  kind: "Map",
  key: "Fact",
  value: "Epistemic",
};

export function optionalType(inner: KanonType): KanonType {
  if (inner.kind === "Optional") return inner;
  return { kind: "Optional", inner };
}

export type RuntimeValue = boolean | number | string | null;

export function resolveNamedType(name: string): KanonType | null {
  switch (name) {
    case "Bool":
      return TYPE_BOOL;
    case "Int":
      return TYPE_INT;
    case "Float":
      return TYPE_FLOAT;
    case "String":
      return TYPE_STRING;
    case "Location":
      return TYPE_LOCATION;
    case "Character":
      return TYPE_CHARACTER;
    case "Item":
      return TYPE_ITEM;
    case "Fact":
      return TYPE_FACT;
    case "Persona":
      return TYPE_PERSONA;
    case "Epistemic":
      return TYPE_EPISTEMIC;
    default:
      return null;
  }
}

export function typeToString(t: KanonType): string {
  switch (t.kind) {
    case "Primitive":
      return t.name;
    case "Entity":
      return t.name;
    case "Trait":
      return t.name;
    case "Optional":
      return `${typeToString(t.inner)}?`;
    case "Map":
      return `Map<${t.key}, ${t.value}>`;
    case "Null":
      return "null";
  }
}

export function typesEqual(a: KanonType, b: KanonType): boolean {
  if (a.kind !== b.kind) return false;
  switch (a.kind) {
    case "Primitive":
      return b.kind === "Primitive" && a.name === b.name;
    case "Entity":
      return b.kind === "Entity" && a.name === b.name;
    case "Trait":
      return b.kind === "Trait" && a.name === b.name && a.target === b.target;
    case "Optional":
      return b.kind === "Optional" && typesEqual(a.inner, b.inner);
    case "Map":
      return b.kind === "Map" && a.key === b.key && a.value === b.value;
    case "Null":
      return true;
  }
}

export function isAssignable(expected: KanonType, actual: KanonType): boolean {
  if (typesEqual(expected, actual)) return true;

  if (expected.kind === "Optional") {
    if (actual.kind === "Null") return true;
    if (actual.kind === "Optional") return isAssignable(expected.inner, actual.inner);
    return isAssignable(expected.inner, actual);
  }

  // Allow Trait values where their target Entity type is expected
  if (expected.kind === "Entity" && actual.kind === "Trait") {
    if (expected.name === "Character" && actual.target === "character") return true;
    if (expected.name === "Item" && actual.target === "item") return true;
  }

  // Allow Int literal/value where Float is expected
  if (
    expected.kind === "Primitive" &&
    expected.name === "Float" &&
    actual.kind === "Primitive" &&
    actual.name === "Int"
  ) {
    return true;
  }

  return false;
}
