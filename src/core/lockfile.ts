import { type AuditReceipt, validateReceiptConsistency, validateReceiptStructure } from "./auditCage.js";
import { canonicalStringify } from "./canonicalJson.js";
import { cloneRecord, getOwn, hasOwn, setOwn } from "./safeRecord.js";

export const LOCKFILE_SCHEMA_VERSION = "kanon.lock.v1" as const;

export interface AuditItemMetrics {
  severity?: number;
  pPass?: number;
  pWarn?: number;
  pFail?: number;
  isGroundedInCanon?: number;
  hasPlausibleDefense?: number;
  inputTokens?: number;
  totalTokens?: number;
}

export interface LockAuditEntry {
  id: string;
  kind: "override" | "dialogue" | "scene";
  promptVersion: string;
  model: string;
  recordedAt: string;
  file?: string;
  scene?: string;
  metrics?: AuditItemMetrics;
  receipt: AuditReceipt;
}

export interface LockDismissEntry {
  id: string;
  reason: string;
  dismissedAt: string;
  file?: string;
}

export interface KanonLockfile {
  schemaVersion: typeof LOCKFILE_SCHEMA_VERSION;
  entries: Record<string, LockAuditEntry>;
  dismissed: Record<string, LockDismissEntry>;
}

export class LockfileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LockfileError";
  }
}

export function createEmptyLockfile(): KanonLockfile {
  return {
    schemaVersion: LOCKFILE_SCHEMA_VERSION,
    entries: {},
    dismissed: {},
  };
}

export function cloneLockfile(lock: KanonLockfile): KanonLockfile {
  const entries: Record<string, LockAuditEntry> = {};
  for (const [id, entry] of Object.entries(lock.entries)) {
    setOwn(entries, id, {
      id: entry.id,
      kind: entry.kind,
      promptVersion: entry.promptVersion,
      model: entry.model,
      recordedAt: entry.recordedAt,
      ...(entry.file !== undefined ? { file: entry.file } : {}),
      ...(entry.scene !== undefined ? { scene: entry.scene } : {}),
      ...(entry.metrics !== undefined ? { metrics: { ...entry.metrics } } : {}),
      receipt: {
        tensions_found: [...entry.receipt.tensions_found],
        defense_argument: entry.receipt.defense_argument,
        cited_facts: [...entry.receipt.cited_facts],
        cited_entities: [...entry.receipt.cited_entities],
        category: entry.receipt.category,
        verdict: entry.receipt.verdict,
        explanation: entry.receipt.explanation,
      },
    });
  }
  const dismissed: Record<string, LockDismissEntry> = {};
  for (const [id, entry] of Object.entries(lock.dismissed)) {
    setOwn(dismissed, id, { ...entry });
  }
  return {
    schemaVersion: LOCKFILE_SCHEMA_VERSION,
    entries,
    dismissed,
  };
}

/**
 * Serializes `kanon.lock` deterministically with lexicographically sorted keys
 * for clean, minimal git diffs.
 */
export function serializeLockfile(lock: KanonLockfile): string {
  return `${canonicalStringify(lock, 2)}\n`;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Parses and strictly validates a `kanon.lock` JSON string.
 */
export function parseLockfile(raw: string): KanonLockfile {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new LockfileError(`Invalid kanon.lock JSON: ${msg}`);
  }

  if (!isPlainObject(parsed)) {
    throw new LockfileError("Invalid kanon.lock: root value must be an object.");
  }

  if (getOwn(parsed, "schemaVersion") !== LOCKFILE_SCHEMA_VERSION) {
    throw new LockfileError(
      `Unsupported kanon.lock schemaVersion '${String(getOwn(parsed, "schemaVersion"))}'. Expected '${LOCKFILE_SCHEMA_VERSION}'.`,
    );
  }

  const rawEntries = getOwn(parsed, "entries");
  const rawDismissed = getOwn(parsed, "dismissed");
  if (!isPlainObject(rawEntries)) {
    throw new LockfileError("Invalid kanon.lock: 'entries' must be an object.");
  }
  if (!isPlainObject(rawDismissed)) {
    throw new LockfileError("Invalid kanon.lock: 'dismissed' must be an object.");
  }

  const entries: Record<string, LockAuditEntry> = {};
  for (const [key, value] of Object.entries(rawEntries)) {
    if (!isPlainObject(value)) {
      throw new LockfileError(`Invalid kanon.lock entry '${key}': expected object.`);
    }
    const id = getOwn(value, "id");
    const kind = getOwn(value, "kind");
    const promptVersion = getOwn(value, "promptVersion");
    const model = getOwn(value, "model");
    const recordedAt = getOwn(value, "recordedAt");
    const rawReceipt = getOwn(value, "receipt");

    if (typeof id !== "string" || id !== key) {
      throw new LockfileError(`Invalid kanon.lock entry '${key}': 'id' must match map key.`);
    }
    if (kind !== "override" && kind !== "dialogue" && kind !== "scene") {
      throw new LockfileError(`Invalid kanon.lock entry '${key}': 'kind' must be 'override', 'dialogue', or 'scene'.`);
    }
    if (typeof promptVersion !== "string" || promptVersion.trim().length === 0) {
      throw new LockfileError(`Invalid kanon.lock entry '${key}': missing 'promptVersion'.`);
    }
    if (typeof model !== "string" || model.trim().length === 0) {
      throw new LockfileError(`Invalid kanon.lock entry '${key}': missing 'model'.`);
    }
    if (typeof recordedAt !== "string" || recordedAt.trim().length === 0) {
      throw new LockfileError(`Invalid kanon.lock entry '${key}': missing 'recordedAt'.`);
    }

    const receiptCheck = validateReceiptStructure(rawReceipt);
    if (!receiptCheck.ok) {
      const detail = receiptCheck.issues.map((i) => i.message).join("; ");
      throw new LockfileError(`Invalid kanon.lock entry '${key}' receipt: ${detail}`);
    }
    const consistencyIssues = validateReceiptConsistency(receiptCheck.receipt);
    if (consistencyIssues.length > 0) {
      const detail = consistencyIssues.map((i) => i.message).join("; ");
      throw new LockfileError(`Invalid kanon.lock entry '${key}' receipt: ${detail}`);
    }

    const rawMetrics = getOwn(value, "metrics");
    let metrics: AuditItemMetrics | undefined;
    if (rawMetrics !== undefined) {
      if (!isPlainObject(rawMetrics)) {
        throw new LockfileError(`Invalid kanon.lock entry '${key}': 'metrics' must be an object.`);
      }
      metrics = {};
      for (const mk of [
        "severity",
        "pPass",
        "pWarn",
        "pFail",
        "isGroundedInCanon",
        "hasPlausibleDefense",
        "inputTokens",
        "totalTokens",
      ] as const) {
        const mv = getOwn(rawMetrics, mk);
        if (mv === undefined) continue;
        if (typeof mv !== "number" || !Number.isFinite(mv)) {
          throw new LockfileError(
            `Invalid kanon.lock entry '${key}': 'metrics.${mk}' must be a finite number.`,
          );
        }
        if (mk === "severity" && (mv < 0 || mv > 2)) {
          throw new LockfileError(
            `Invalid kanon.lock entry '${key}': 'metrics.severity' must be in [0, 2].`,
          );
        }
        if (
          (mk === "pPass" ||
            mk === "pWarn" ||
            mk === "pFail" ||
            mk === "isGroundedInCanon" ||
            mk === "hasPlausibleDefense") &&
          (mv < 0 || mv > 1)
        ) {
          throw new LockfileError(
            `Invalid kanon.lock entry '${key}': 'metrics.${mk}' must be in [0, 1].`,
          );
        }
        if ((mk === "inputTokens" || mk === "totalTokens") && mv < 0) {
          throw new LockfileError(
            `Invalid kanon.lock entry '${key}': 'metrics.${mk}' must be non-negative.`,
          );
        }
        metrics[mk] = mv;
      }
      if (Object.keys(metrics).length === 0) metrics = undefined;
    }
    const fileVal = getOwn(value, "file");
    if (fileVal !== undefined && typeof fileVal !== "string") {
      throw new LockfileError(`Invalid kanon.lock entry '${key}': 'file' must be a string.`);
    }
    const sceneVal = getOwn(value, "scene");
    if (sceneVal !== undefined && typeof sceneVal !== "string") {
      throw new LockfileError(`Invalid kanon.lock entry '${key}': 'scene' must be a string.`);
    }

    setOwn(entries, key, {
      id,
      kind,
      promptVersion,
      model,
      recordedAt,
      ...(typeof fileVal === "string" ? { file: fileVal } : {}),
      ...(typeof sceneVal === "string" ? { scene: sceneVal } : {}),
      ...(metrics ? { metrics } : {}),
      receipt: receiptCheck.receipt,
    });
  }

  const dismissed: Record<string, LockDismissEntry> = {};
  for (const [key, value] of Object.entries(rawDismissed)) {
    if (!isPlainObject(value)) {
      throw new LockfileError(`Invalid kanon.lock dismiss '${key}': expected object.`);
    }
    const id = getOwn(value, "id");
    const reason = getOwn(value, "reason");
    const dismissedAt = getOwn(value, "dismissedAt");
    const fileVal = getOwn(value, "file");

    if (typeof id !== "string" || id !== key) {
      throw new LockfileError(`Invalid kanon.lock dismiss '${key}': 'id' must match map key.`);
    }
    if (typeof reason !== "string" || reason.trim().length === 0) {
      throw new LockfileError(`Invalid kanon.lock dismiss '${key}': 'reason' must be a non-empty string.`);
    }
    if (typeof dismissedAt !== "string" || dismissedAt.trim().length === 0) {
      throw new LockfileError(`Invalid kanon.lock dismiss '${key}': missing 'dismissedAt'.`);
    }

    setOwn(dismissed, key, {
      id,
      reason: reason.trim(),
      dismissedAt,
      ...(typeof fileVal === "string" ? { file: fileVal } : {}),
    });
  }

  return {
    schemaVersion: LOCKFILE_SCHEMA_VERSION,
    entries,
    dismissed,
  };
}

/**
 * Records a human dismissal locked strictly to the item's hash ID.
 * Whenever the item's text, state, or relevant facts change, its hash changes
 * and this dismissal automatically expires.
 */
export function dismissAuditItem(
  lock: KanonLockfile,
  id: string,
  reason: string,
  now?: string,
  file?: string,
): KanonLockfile {
  const cleanId = id.trim();
  const cleanReason = reason.trim();
  if (cleanId.length === 0) {
    throw new LockfileError("Dismiss item ID cannot be empty.");
  }
  if (cleanReason.length === 0) {
    throw new LockfileError("Dismiss reason cannot be empty.");
  }
  const next = cloneLockfile(lock);
  setOwn(next.dismissed, cleanId, {
    id: cleanId,
    reason: cleanReason,
    dismissedAt: now ?? new Date().toISOString(),
    ...(file !== undefined ? { file } : {}),
  });
  return next;
}

export function undismissAuditItem(lock: KanonLockfile, id: string): KanonLockfile {
  const next = cloneLockfile(lock);
  if (hasOwn(next.dismissed, id)) {
    delete next.dismissed[id];
  }
  return next;
}

/**
 * Removes cached audit entries whose IDs are not present in `activeIds`.
 * Preserves human dismissals untouched (expired dismissals are reported separately).
 */
export function pruneLockfile(
  lock: KanonLockfile,
  activeIds: ReadonlySet<string>,
): { lockfile: KanonLockfile; prunedEntries: number } {
  const next = cloneLockfile(lock);
  let prunedEntries = 0;
  for (const id of Object.keys(next.entries)) {
    if (!activeIds.has(id)) {
      delete next.entries[id];
      prunedEntries += 1;
    }
  }
  return { lockfile: next, prunedEntries };
}
