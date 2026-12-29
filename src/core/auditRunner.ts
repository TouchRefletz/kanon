import {
  type AuditReceipt,
  type AuditUnreliableIssue,
  verifyAuditReceipt,
} from "./auditCage.js";
import type { AuditItem, AuditPayload } from "./auditPayload.js";
import {
  type AuditItemMetrics,
  cloneLockfile,
  createEmptyLockfile,
  type KanonLockfile,
  type LockDismissEntry,
} from "./lockfile.js";
import { getOwn, setOwn } from "./safeRecord.js";

export interface AuditProviderCallResult {
  raw: string | unknown;
  metrics?: AuditItemMetrics;
}

export interface AuditProvider {
  readonly name: string;
  readonly model: string;
  auditItem(
    item: AuditItem,
    promptVersion: string,
    signal?: AbortSignal,
  ): Promise<string | unknown>;
  /** Optional rich method returning raw receipt JSON plus structured numeric metrics. */
  auditItemWithMetrics?(
    item: AuditItem,
    promptVersion: string,
    signal?: AbortSignal,
  ): Promise<AuditProviderCallResult>;
}

export interface AuditRunOptions {
  /** Ignore cached audit receipts (does NOT bypass human dismissals). */
  refresh?: boolean;
  /** Clock override for deterministic timestamps in tests. */
  now?: () => string;
  /** Maximum concurrent provider requests (default: 4, clamped >= 1). */
  concurrency?: number;
  /** Full unfiltered item ID set so filtered runs (--scene / --only-overrides) do not falsely expire other scenes' dismissals. */
  allItemIds?: ReadonlySet<string>;
  /** Called immediately after each newly verified item updates the lockfile (enables incremental disk persistence). */
  onLockfileUpdate?: (
    lock: KanonLockfile,
    outcome: AuditItemVerifiedOutcome,
  ) => void | Promise<void>;
  /** Called after each item resolves (dismissed, cached, verified, or unreliable). */
  onItemComplete?: (
    outcome: AuditItemOutcome,
    completed: number,
    total: number,
  ) => void;
  /** When true, do not reject receipts whose JSON keys appear out of SKEPTICAL_SCHEMA_FIELD_ORDER. */
  relaxedFieldOrder?: boolean;
  /** Optional AbortSignal (e.g. Ctrl+C) to stop scheduling new provider calls while keeping partial results. */
  signal?: AbortSignal;
}

export interface AuditItemDismissedOutcome {
  status: "dismissed";
  id: string;
  kind: "override" | "dialogue" | "scene";
  scene: string;
  dismiss: LockDismissEntry;
}

export interface AuditItemVerifiedOutcome {
  status: "verified";
  id: string;
  kind: "override" | "dialogue" | "scene";
  scene: string;
  fromCache: boolean;
  model: string;
  promptVersion: string;
  metrics?: AuditItemMetrics;
  receipt: AuditReceipt;
}

export interface AuditItemUnreliableOutcome {
  status: "unreliable";
  id: string;
  kind: "override" | "dialogue" | "scene";
  scene: string;
  issues: AuditUnreliableIssue[];
  rawResponse?: string;
}

export type AuditItemOutcome =
  | AuditItemDismissedOutcome
  | AuditItemVerifiedOutcome
  | AuditItemUnreliableOutcome;

export interface AuditRunSummary {
  total: number;
  pass: number;
  warn: number;
  fail: number;
  unreliable: number;
  dismissed: number;
  cacheHits: number;
  providerCalls: number;
}

export interface AuditRunReport {
  ok: boolean;
  aborted: boolean;
  file: string;
  promptVersion: string;
  model: string;
  summary: AuditRunSummary;
  results: AuditItemOutcome[];
  expiredDismissals: LockDismissEntry[];
  updatedLockfile: KanonLockfile;
  lockfileDirty: boolean;
}

function stringifyRawResponse(raw: unknown): string {
  if (typeof raw === "string") return raw;
  try {
    return JSON.stringify(raw);
  } catch {
    return String(raw);
  }
}

export class AuditRunner {
  async run(
    payload: AuditPayload,
    provider: AuditProvider,
    lockfile?: KanonLockfile,
    options?: AuditRunOptions,
  ): Promise<AuditRunReport> {
    const nextLock = lockfile ? cloneLockfile(lockfile) : createEmptyLockfile();
    const nowFn = options?.now ?? (() => new Date().toISOString());
    const refresh = Boolean(options?.refresh);
    const signal = options?.signal;
    const total = payload.items.length;
    const requestedConcurrency = options?.concurrency ?? 4;
    const safeConcurrency =
      Number.isFinite(requestedConcurrency) ? Math.floor(requestedConcurrency) : 4;
    const workerCount = Math.min(
      Math.max(1, safeConcurrency),
      Math.max(1, total),
    );

    const slots: (AuditItemOutcome | undefined)[] = new Array(total);
    const seenIds = new Set<string>();

    let pass = 0;
    let warn = 0;
    let fail = 0;
    let unreliable = 0;
    let dismissed = 0;
    let cacheHits = 0;
    let providerCalls = 0;
    let completed = 0;
    let lockfileDirty = false;
    let nextIndex = 0;

    // Serialize onLockfileUpdate calls so concurrent workers never interleave writes.
    let persistQueue: Promise<void> = Promise.resolve();

    const finishItem = (idx: number, outcome: AuditItemOutcome): void => {
      slots[idx] = outcome;
      completed += 1;
      options?.onItemComplete?.(outcome, completed, total);
    };

    const runWorker = async (): Promise<void> => {
      while (true) {
        if (signal?.aborted) break;
        const idx = nextIndex;
        if (idx >= total) break;
        nextIndex += 1;

        const item = payload.items[idx]!;
        seenIds.add(item.id);

        // 1. Human dismiss locked strictly to item hash ID (survives model/refresh changes).
        const dismissEntry = getOwn(nextLock.dismissed, item.id);
        if (dismissEntry) {
          dismissed += 1;
          finishItem(idx, {
            status: "dismissed",
            id: item.id,
            kind: item.kind,
            scene: item.scene,
            dismiss: dismissEntry,
          });
          continue;
        }

        // 2. Cache hit requires exact match of (id, promptVersion, model) + valid receipt.
        if (!refresh) {
          const cached = getOwn(nextLock.entries, item.id);
          if (
            cached &&
            cached.id === item.id &&
            cached.promptVersion === payload.promptVersion &&
            cached.model === provider.model
          ) {
            const recheck = verifyAuditReceipt(item, cached.receipt, {
              enforceFieldOrder: false,
            });
            if (recheck.ok) {
              cacheHits += 1;
              if (recheck.receipt.verdict === "PASS") pass += 1;
              else if (recheck.receipt.verdict === "WARN") warn += 1;
              else fail += 1;

              finishItem(idx, {
                status: "verified",
                id: item.id,
                kind: item.kind,
                scene: item.scene,
                fromCache: true,
                model: cached.model,
                promptVersion: cached.promptVersion,
                ...(cached.metrics ? { metrics: cached.metrics } : {}),
                receipt: recheck.receipt,
              });
              continue;
            }
            // Evict corrupted cached entry so stale bad data does not persist in lockfile.
            delete nextLock.entries[item.id];
            lockfileDirty = true;
          }
        }

        if (signal?.aborted) break;

        // 3. Call provider and verify receipt through the deterministic cage.
        //    NEVER cache AuditUnreliableError / thrown provider errors in kanon.lock!
        providerCalls += 1;
        let raw: unknown;
        let callMetrics: AuditItemMetrics | undefined;
        try {
          if (provider.auditItemWithMetrics) {
            const callRes = await provider.auditItemWithMetrics(
              item,
              payload.promptVersion,
              signal,
            );
            raw = callRes.raw;
            callMetrics = callRes.metrics;
          } else {
            raw = await provider.auditItem(item, payload.promptVersion, signal);
          }
        } catch (err) {
          if (signal?.aborted) {
            providerCalls -= 1;
            break;
          }
          const msg = err instanceof Error ? err.message : String(err);
          unreliable += 1;
          finishItem(idx, {
            status: "unreliable",
            id: item.id,
            kind: item.kind,
            scene: item.scene,
            issues: [
              {
                code: "AuditUnreliableError",
                reason: "ProviderError",
                message: msg,
              },
            ],
          });
          continue;
        }

        const verified = verifyAuditReceipt(item, raw, {
          enforceFieldOrder: !options?.relaxedFieldOrder,
        });
        if (!verified.ok) {
          unreliable += 1;
          finishItem(idx, {
            status: "unreliable",
            id: item.id,
            kind: item.kind,
            scene: item.scene,
            issues: verified.issues,
            rawResponse: stringifyRawResponse(raw),
          });
          continue;
        }

        setOwn(nextLock.entries, item.id, {
          id: item.id,
          kind: item.kind,
          promptVersion: payload.promptVersion,
          model: provider.model,
          recordedAt: nowFn(),
          file: payload.file,
          scene: item.scene,
          ...(callMetrics ? { metrics: callMetrics } : {}),
          receipt: verified.receipt,
        });
        lockfileDirty = true;

        if (verified.receipt.verdict === "PASS") pass += 1;
        else if (verified.receipt.verdict === "WARN") warn += 1;
        else fail += 1;

        const outcome: AuditItemVerifiedOutcome = {
          status: "verified",
          id: item.id,
          kind: item.kind,
          scene: item.scene,
          fromCache: false,
          model: provider.model,
          promptVersion: payload.promptVersion,
          ...(callMetrics ? { metrics: callMetrics } : {}),
          receipt: verified.receipt,
        };

        if (options?.onLockfileUpdate) {
          const snapshotForSave = cloneLockfile(nextLock);
          persistQueue = persistQueue.then(async () => {
            try {
              await options.onLockfileUpdate!(snapshotForSave, outcome);
            } catch {
              // Isolate transient disk persistence failures so in-flight audit results are never lost.
            }
          });
          await persistQueue;
        }

        finishItem(idx, outcome);
      }
    };

    const workers: Promise<void>[] = [];
    for (let i = 0; i < workerCount; i++) {
      workers.push(runWorker());
    }
    await Promise.all(workers);
    await persistQueue;

    const results = slots.filter((r): r is AuditItemOutcome => r !== undefined);
    const aborted = Boolean(signal?.aborted && results.length < total);

    const expiredDismissals: LockDismissEntry[] = [];
    const activeIdSet = options?.allItemIds ?? (aborted ? null : seenIds);
    if (activeIdSet !== null) {
      for (const entry of Object.values(nextLock.dismissed)) {
        if (!activeIdSet.has(entry.id)) {
          expiredDismissals.push(entry);
        }
      }
    }

    return {
      ok: !aborted && fail === 0 && unreliable === 0,
      aborted,
      file: payload.file,
      promptVersion: payload.promptVersion,
      model: provider.model,
      summary: {
        total,
        pass,
        warn,
        fail,
        unreliable,
        dismissed,
        cacheHits,
        providerCalls,
      },
      results,
      expiredDismissals,
      updatedLockfile: nextLock,
      lockfileDirty,
    };
  }
}

export type MockAuditResponder = (
  item: AuditItem,
  promptVersion: string,
  signal?: AbortSignal,
) => string | unknown | Promise<string | unknown>;

/**
 * Deterministic offline AuditProvider for unit tests and CI without API calls.
 */
export class MockAuditProvider implements AuditProvider {
  readonly name = "mock";
  readonly model: string;
  readonly calls: { itemId: string; promptVersion: string }[] = [];
  private readonly responder: MockAuditResponder;

  constructor(responder: MockAuditResponder, model = "mock-gemini-2.5") {
    this.model = model;
    this.responder = responder;
  }

  async auditItem(
    item: AuditItem,
    promptVersion: string,
    signal?: AbortSignal,
  ): Promise<string | unknown> {
    this.calls.push({ itemId: item.id, promptVersion });
    return await this.responder(item, promptVersion, signal);
  }
}

/**
 * AuditProvider backed by pre-generated results imported from an external LLM/agent.
 * Every receipt still passes through verifyAuditReceipt (auditCage).
 */
export class ExternalResultsAuditProvider implements AuditProvider {
  readonly name = "external";
  readonly model: string;
  private readonly resultsById: ReadonlyMap<string, unknown>;

  constructor(resultsById: ReadonlyMap<string, unknown>, model = "external-llm") {
    this.resultsById = resultsById;
    this.model = model;
  }

  async auditItem(item: AuditItem): Promise<unknown> {
    if (!this.resultsById.has(item.id)) {
      throw new Error(`No imported result found for audit item '${item.id}'.`);
    }
    return this.resultsById.get(item.id);
  }
}
