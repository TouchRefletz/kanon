import { hasOwn } from "./safeRecord.js";

function compareLex(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function serializeValue(
  value: unknown,
  indentStep: number,
  depth: number,
  ancestors: Set<object>,
): string | undefined {
  if (value === null) return "null";

  const t = typeof value;
  if (t === "string") return JSON.stringify(value);
  if (t === "boolean") return value ? "true" : "false";
  if (t === "number") return Number.isFinite(value) ? String(value) : "null";
  if (t === "undefined" || t === "function" || t === "symbol") return undefined;
  if (t === "bigint") {
    throw new TypeError("canonicalStringify does not support BigInt values.");
  }

  const objRef = value as object;
  if (ancestors.has(objRef)) {
    throw new TypeError("Circular reference detected in canonicalStringify.");
  }
  ancestors.add(objRef);
  try {
    if (Array.isArray(value)) {
      if (value.length === 0) return "[]";
      if (indentStep <= 0) {
        const items = value.map((item) => serializeValue(item, 0, depth + 1, ancestors) ?? "null");
        return `[${items.join(",")}]`;
      }
      const pad = " ".repeat(indentStep * (depth + 1));
      const closePad = " ".repeat(indentStep * depth);
      const items = value.map(
        (item) => `${pad}${serializeValue(item, indentStep, depth + 1, ancestors) ?? "null"}`,
      );
      return `[\n${items.join(",\n")}\n${closePad}]`;
    }

    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj).sort(compareLex);
    const parts: string[] = [];

    for (const key of keys) {
      if (!hasOwn(obj, key)) continue;
      const rawVal = obj[key];
      const encoded = serializeValue(rawVal, indentStep, depth + 1, ancestors);
      if (encoded === undefined) continue;
      if (indentStep <= 0) {
        parts.push(`${JSON.stringify(key)}:${encoded}`);
      } else {
        const pad = " ".repeat(indentStep * (depth + 1));
        parts.push(`${pad}${JSON.stringify(key)}: ${encoded}`);
      }
    }

    if (parts.length === 0) return "{}";
    if (indentStep <= 0) return `{${parts.join(",")}}`;
    const closePad = " ".repeat(indentStep * depth);
    return `{\n${parts.join(",\n")}\n${closePad}}`;
  } finally {
    ancestors.delete(objRef);
  }
}

/**
 * Deterministic, locale-independent JSON serialization with lexicographically
 * sorted object keys. Safe for `__proto__` own properties and zero runtime deps.
 */
export function canonicalStringify(value: unknown, indent?: number): string {
  const step = indent !== undefined && indent > 0 ? Math.floor(indent) : 0;
  return serializeValue(value, step, 0, new Set<object>()) ?? "null";
}
