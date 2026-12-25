import {
  type AuditItem,
  extractAllowedFacts,
  extractVisibleEntities,
} from "./auditPayload.js";
import { getOwn, hasOwn } from "./safeRecord.js";

export { extractAllowedFacts, extractVisibleEntities };

export const AUDIT_CATEGORIES = [
  "epistemic_leak",
  "ooc",
  "weak_override",
  "ungrounded_excuse",
  "idiot_plot",
  "unexplained_arrival",
  "convenient_coincidence",
  "unexplained_shift",
  "none",
] as const;

export type AuditCategory = (typeof AUDIT_CATEGORIES)[number];

export const AUDIT_VERDICTS = ["PASS", "WARN", "FAIL"] as const;

export type AuditVerdict = (typeof AUDIT_VERDICTS)[number];

/**
 * Mandatory field order for skeptical Chain-of-Thought receipts.
 * Tensions and defense MUST precede category, verdict, and explanation.
 */
export const SKEPTICAL_SCHEMA_FIELD_ORDER = [
  "tensions_found",
  "defense_argument",
  "cited_facts",
  "cited_entities",
  "category",
  "verdict",
  "explanation",
] as const;

export interface AuditReceipt {
  tensions_found: string[];
  defense_argument: string;
  cited_facts: string[];
  cited_entities: string[];
  category: AuditCategory;
  verdict: AuditVerdict;
  explanation: string;
}

/**
 * Ready-to-send JSON Schema for Gemini Structured Outputs (Bloco C2).
 */
export const AUDIT_RECEIPT_JSON_SCHEMA = {
  type: "object",
  additionalProperties: false,
  propertyOrdering: [...SKEPTICAL_SCHEMA_FIELD_ORDER],
  required: [...SKEPTICAL_SCHEMA_FIELD_ORDER],
  properties: {
    tensions_found: {
      type: "array",
      items: { type: "string" },
      description:
        "Concrete continuity, epistemic, or character-consistency tensions found before judging. Must be non-empty for WARN or FAIL.",
    },
    defense_argument: {
      type: "string",
      description:
        "Strongest plausible defense or in-universe reading of the dialogue/override before deciding the verdict.",
    },
    cited_facts: {
      type: "array",
      items: { type: "string" },
      description:
        "Exact fact IDs from the provided payload that support this judgment.",
    },
    cited_entities: {
      type: "array",
      items: { type: "string" },
      description:
        "Exact visible entity IDs (characters, personas, items, locations, laws) from the provided payload.",
    },
    category: {
      type: "string",
      enum: [...AUDIT_CATEGORIES],
      description:
        "Issue category. Must be 'none' when verdict is 'PASS', and must NOT be 'none' when verdict is 'FAIL'.",
    },
    verdict: {
      type: "string",
      enum: [...AUDIT_VERDICTS],
    },
    explanation: {
      type: "string",
      description: "Concise final rationale consistent with tensions_found and category.",
    },
  },
} as const;

export type AuditUnreliableReason =
  | "InvalidJson"
  | "InvalidSchema"
  | "WrongFieldOrder"
  | "HallucinatedFact"
  | "HallucinatedOrHiddenEntity"
  | "ContradictoryVerdict"
  | "ProviderError";

export interface AuditUnreliableIssue {
  code: "AuditUnreliableError";
  reason: AuditUnreliableReason;
  message: string;
}

export class AuditUnreliableError extends Error {
  readonly code = "AuditUnreliableError" as const;
  readonly itemId: string;
  readonly issues: AuditUnreliableIssue[];

  constructor(itemId: string, issues: AuditUnreliableIssue[]) {
    const summary = issues.map((i) => `[${i.reason}] ${i.message}`).join("; ");
    super(`Audit receipt for '${itemId}' is unreliable: ${summary}`);
    this.name = "AuditUnreliableError";
    this.itemId = itemId;
    this.issues = issues;
  }
}

export type VerifyReceiptResult =
  | { ok: true; receipt: AuditReceipt }
  | { ok: false; issues: AuditUnreliableIssue[] };

export interface VerifyReceiptOptions {
  /**
   * When true (default), enforces exact JSON key insertion order matching
   * SKEPTICAL_SCHEMA_FIELD_ORDER. Set to false only when re-checking canonically
   * sorted receipts loaded from `kanon.lock`.
   */
  enforceFieldOrder?: boolean;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isNonEmptyStringArray(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.every((entry) => typeof entry === "string" && entry.trim().length > 0)
  );
}

function isAuditCategory(value: unknown): value is AuditCategory {
  return (
    typeof value === "string" &&
    (AUDIT_CATEGORIES as readonly string[]).includes(value)
  );
}

function isAuditVerdict(value: unknown): value is AuditVerdict {
  return (
    typeof value === "string" &&
    (AUDIT_VERDICTS as readonly string[]).includes(value)
  );
}

function pushIssue(
  issues: AuditUnreliableIssue[],
  reason: AuditUnreliableReason,
  message: string,
): void {
  issues.push({
    code: "AuditUnreliableError",
    reason,
    message,
  });
}

/**
 * Validates raw schema structure (without item grounding or field-order checks).
 * Used by lockfile parsing to verify persisted receipts are structurally sound.
 */
export function validateReceiptStructure(raw: unknown): VerifyReceiptResult {
  const issues: AuditUnreliableIssue[] = [];
  if (!isPlainObject(raw)) {
    pushIssue(issues, "InvalidSchema", "Audit receipt must be a JSON object.");
    return { ok: false, issues };
  }

  const requiredSet = new Set<string>(SKEPTICAL_SCHEMA_FIELD_ORDER);
  for (const req of SKEPTICAL_SCHEMA_FIELD_ORDER) {
    if (!hasOwn(raw, req)) {
      pushIssue(issues, "InvalidSchema", `Missing required receipt field '${req}'.`);
    }
  }
  for (const key of Object.keys(raw)) {
    if (!requiredSet.has(key)) {
      pushIssue(issues, "InvalidSchema", `Unexpected extra receipt field '${key}'.`);
    }
  }

  const tensions = getOwn(raw, "tensions_found");
  const defense = getOwn(raw, "defense_argument");
  const citedFacts = getOwn(raw, "cited_facts");
  const citedEntities = getOwn(raw, "cited_entities");
  const category = getOwn(raw, "category");
  const verdict = getOwn(raw, "verdict");
  const explanation = getOwn(raw, "explanation");

  if (!isNonEmptyStringArray(tensions)) {
    pushIssue(
      issues,
      "InvalidSchema",
      "Field 'tensions_found' must be an array of non-empty strings.",
    );
  }
  if (typeof defense !== "string") {
    pushIssue(issues, "InvalidSchema", "Field 'defense_argument' must be a string.");
  }
  if (!isNonEmptyStringArray(citedFacts)) {
    pushIssue(
      issues,
      "InvalidSchema",
      "Field 'cited_facts' must be an array of non-empty strings.",
    );
  }
  if (!isNonEmptyStringArray(citedEntities)) {
    pushIssue(
      issues,
      "InvalidSchema",
      "Field 'cited_entities' must be an array of non-empty strings.",
    );
  }
  if (!isAuditCategory(category)) {
    pushIssue(
      issues,
      "InvalidSchema",
      `Field 'category' must be one of ${AUDIT_CATEGORIES.join(" | ")}.`,
    );
  }
  if (!isAuditVerdict(verdict)) {
    pushIssue(
      issues,
      "InvalidSchema",
      `Field 'verdict' must be one of ${AUDIT_VERDICTS.join(" | ")}.`,
    );
  }
  if (typeof explanation !== "string" || explanation.trim().length === 0) {
    pushIssue(
      issues,
      "InvalidSchema",
      "Field 'explanation' must be a non-empty string.",
    );
  }

  if (issues.length > 0) {
    return { ok: false, issues };
  }

  return {
    ok: true,
    receipt: {
      tensions_found: [...(tensions as string[])],
      defense_argument: defense as string,
      cited_facts: [...(citedFacts as string[])],
      cited_entities: [...(citedEntities as string[])],
      category: category as AuditCategory,
      verdict: verdict as AuditVerdict,
      explanation: explanation as string,
    },
  };
}

/**
 * Deterministic verification cage for AI audit receipts.
 * Enforces JSON syntax, mandatory skeptical field order, schema validity,
 * fact/entity grounding (respecting persona masking), and verdict consistency.
 */
export function verifyAuditReceipt(
  item: AuditItem,
  raw: string | unknown,
  options?: VerifyReceiptOptions,
): VerifyReceiptResult {
  const issues: AuditUnreliableIssue[] = [];
  let parsed: unknown = raw;

  if (typeof raw === "string") {
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      pushIssue(issues, "InvalidJson", `Malformed JSON receipt: ${msg}`);
      return { ok: false, issues };
    }
  }

  if (!isPlainObject(parsed)) {
    pushIssue(issues, "InvalidSchema", "Audit receipt must be a JSON object.");
    return { ok: false, issues };
  }

  const struct = validateReceiptStructure(parsed);
  if (!struct.ok) {
    return struct;
  }

  const enforceFieldOrder = options?.enforceFieldOrder !== false;
  if (enforceFieldOrder) {
    const keys = Object.keys(parsed);
    const orderMatches =
      keys.length === SKEPTICAL_SCHEMA_FIELD_ORDER.length &&
      keys.every((k, i) => k === SKEPTICAL_SCHEMA_FIELD_ORDER[i]);
    if (!orderMatches) {
      pushIssue(
        issues,
        "WrongFieldOrder",
        `Receipt fields must appear in exact order [${SKEPTICAL_SCHEMA_FIELD_ORDER.join(", ")}], got [${keys.join(", ")}].`,
      );
      return { ok: false, issues };
    }
  }

  const receipt = struct.receipt;

  // Grounding check 1: cited_facts must exist in item.relevantFacts
  const allowedFacts = extractAllowedFacts(item);
  for (const factId of receipt.cited_facts) {
    if (!allowedFacts.has(factId)) {
      pushIssue(
        issues,
        "HallucinatedFact",
        `Cited fact '${factId}' is not present in the audit payload for '${item.id}'.`,
      );
    }
  }

  // Grounding check 2: cited_entities must exist in the mask-aware visible whitelist
  const visibleEntities = extractVisibleEntities(item);
  for (const entityId of receipt.cited_entities) {
    if (!visibleEntities.has(entityId)) {
      pushIssue(
        issues,
        "HallucinatedOrHiddenEntity",
        `Cited entity '${entityId}' is either nonexistent or hidden behind a mask from this item's perspective ('${item.id}').`,
      );
    }
  }

  // Logical consistency checks between tensions_found, category, and verdict
  issues.push(...validateReceiptConsistency(receipt));

  if (issues.length > 0) {
    return { ok: false, issues };
  }

  return { ok: true, receipt };
}

/**
 * Validates logical consistency between verdict, category, and tensions_found.
 */
export function validateReceiptConsistency(
  receipt: AuditReceipt,
): AuditUnreliableIssue[] {
  const issues: AuditUnreliableIssue[] = [];
  if (receipt.verdict === "FAIL" && receipt.tensions_found.length === 0) {
    pushIssue(
      issues,
      "ContradictoryVerdict",
      "Verdict 'FAIL' requires at least one entry in 'tensions_found'.",
    );
  }
  if (receipt.verdict === "FAIL" && receipt.category === "none") {
    pushIssue(
      issues,
      "ContradictoryVerdict",
      "Verdict 'FAIL' cannot have category 'none'.",
    );
  }
  if (receipt.verdict === "WARN" && receipt.tensions_found.length === 0) {
    pushIssue(
      issues,
      "ContradictoryVerdict",
      "Verdict 'WARN' requires at least one entry in 'tensions_found'.",
    );
  }
  if (receipt.verdict === "WARN" && receipt.category === "none") {
    pushIssue(
      issues,
      "ContradictoryVerdict",
      "Verdict 'WARN' cannot have category 'none'.",
    );
  }
  if (receipt.verdict === "PASS" && receipt.category !== "none") {
    pushIssue(
      issues,
      "ContradictoryVerdict",
      `Verdict 'PASS' cannot report non-'none' category '${receipt.category}'.`,
    );
  }
  return issues;
}
