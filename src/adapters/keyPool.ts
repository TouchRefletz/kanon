export const DEFAULT_WINDOW_MS = 60_000;
export const DEFAULT_RPM_PER_KEY = 15;
export const DEFAULT_TPM_PER_KEY = 45_000;
export const MAX_RETRY_DELAY_MS = 120_000;
export const MIN_RATE_LIMIT_COOLDOWN_MS = 1_000;

export function parseApiKeys(envKeys?: string, fallbackKey?: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const pushKey = (raw: string): void => {
    const clean = raw.trim();
    if (clean.length === 0 || seen.has(clean)) return;
    seen.add(clean);
    out.push(clean);
  };
  if (envKeys) {
    for (const part of envKeys.split(/[,\r\n;]+/)) {
      pushKey(part);
    }
  }
  if (out.length === 0 && fallbackKey) {
    for (const part of fallbackKey.split(/[,\r\n;]+/)) {
      pushKey(part);
    }
  }
  return out;
}

export function redactSecrets(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const s of secrets) {
    if (s && s.length >= 4) {
      out = out.split(s).join("[REDACTED]");
    }
  }
  return out;
}

export function estimateRequestTokens(bodyJson: string): number {
  return Math.max(1, Math.ceil(bodyJson.length / 3.5));
}

export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new Error("Audit aborted by caller."));
  }
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      reject(new Error("Audit aborted by caller."));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export function parseRetryDelayMs(
  retryAfterHeader: string | null,
  errorMessage?: string,
): number | null {
  if (retryAfterHeader) {
    const trimmed = retryAfterHeader.trim();
    if (trimmed.length > 0) {
      const seconds = Number(trimmed);
      if (Number.isFinite(seconds) && seconds >= 0) {
        return Math.min(MAX_RETRY_DELAY_MS, Math.ceil(seconds * 1000));
      }
      const dateMs = Date.parse(trimmed);
      if (Number.isFinite(dateMs)) {
        return Math.min(MAX_RETRY_DELAY_MS, Math.max(0, dateMs - Date.now()));
      }
    }
  }
  if (errorMessage) {
    // e.g. "Please retry in 42.356s." or "retryDelay": "38s"
    const m1 = /retry\s+in\s+([0-9]+(?:\.[0-9]+)?)\s*(ms|s)/i.exec(errorMessage);
    if (m1) {
      const val = Number(m1[1]);
      if (Number.isFinite(val) && val >= 0) {
        return Math.min(
          MAX_RETRY_DELAY_MS,
          Math.ceil(m1[2]!.toLowerCase() === "ms" ? val : val * 1000),
        );
      }
    }
    const m2 = /retryDelay["']?\s*[:=]\s*["']?([0-9]+(?:\.[0-9]+)?)(ms|s)/i.exec(errorMessage);
    if (m2) {
      const val = Number(m2[1]);
      if (Number.isFinite(val) && val >= 0) {
        return Math.min(
          MAX_RETRY_DELAY_MS,
          Math.ceil(m2[2]!.toLowerCase() === "ms" ? val : val * 1000),
        );
      }
    }
  }
  return null;
}

export type KeyPoolEvent =
  | { type: "throttle_wait"; keyIndex: number; waitMs: number; reason: "rpm" | "tpm" | "cooldown" }
  | { type: "rate_limit"; keyIndex: number; cooldownMs: number; isDaily: boolean }
  | { type: "key_retired"; keyIndex: number; reason: string };

export type ProviderLogEvent =
  | KeyPoolEvent
  | { type: "retry"; attempt: number; maxAttempts: number; delayMs: number; reason: string }
  | { type: "timeout"; attempt: number; timeoutMs: number };

export interface KeyPoolOptions {
  apiKeys: readonly string[];
  rpmPerKey?: number;
  tpmPerKey?: number;
  windowMs?: number;
  nowMs?: () => number;
  sleepImpl?: (ms: number, signal?: AbortSignal) => Promise<void>;
  onEvent?: (event: KeyPoolEvent) => void;
}

interface KeySlot {
  key: string;
  requests: { ts: number; tokens: number }[];
  cooldownUntil: number;
  strikes: number;
  retired: boolean;
}

export interface AcquiredKeyLease {
  key: string;
  keyIndex: number;
  release: (actualTokens?: number) => void;
  cancel: () => void;
}

export class RateLimitedKeyPool {
  readonly secrets: string[];
  private readonly slots: KeySlot[];
  private readonly rpmPerKey: number;
  private readonly tpmPerKey: number;
  private readonly windowMs: number;
  private readonly nowMs: () => number;
  private readonly sleepImpl: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly onEvent?: (event: KeyPoolEvent) => void;
  private roundRobin = 0;

  constructor(options: KeyPoolOptions) {
    const cleanKeys = parseApiKeys(options.apiKeys.join(","));
    if (cleanKeys.length === 0) {
      throw new Error("At least one non-empty API key is required.");
    }
    this.secrets = cleanKeys;
    this.slots = cleanKeys.map((key) => ({
      key,
      requests: [],
      cooldownUntil: 0,
      strikes: 0,
      retired: false,
    }));
    this.rpmPerKey = Math.max(0, Math.floor(options.rpmPerKey ?? 0));
    this.tpmPerKey = Math.max(0, Math.floor(options.tpmPerKey ?? 0));
    this.windowMs = Math.max(1000, Math.floor(options.windowMs ?? DEFAULT_WINDOW_MS));
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.sleepImpl = options.sleepImpl ?? abortableSleep;
    if (options.onEvent) this.onEvent = options.onEvent;
  }

  get size(): number {
    return this.slots.length;
  }

  private prune(slot: KeySlot, now: number): void {
    const cutoff = now - this.windowMs;
    while (slot.requests.length > 0 && slot.requests[0]!.ts <= cutoff) {
      slot.requests.shift();
    }
  }

  private slotUsage(slot: KeySlot, now: number): { rpm: number; tpm: number } {
    this.prune(slot, now);
    let tpm = 0;
    for (const r of slot.requests) tpm += r.tokens;
    return { rpm: slot.requests.length, tpm };
  }

  private canAccept(slot: KeySlot, estimatedTokens: number, now: number): boolean {
    if (slot.retired || slot.cooldownUntil > now) return false;
    const { rpm, tpm } = this.slotUsage(slot, now);
    if (this.rpmPerKey > 0 && rpm + 1 > this.rpmPerKey) return false;
    // Allow a single request exceeding tpmPerKey when the window is empty so we never deadlock.
    if (this.tpmPerKey > 0 && tpm > 0 && tpm + estimatedTokens > this.tpmPerKey) return false;
    return true;
  }

  private estimateWaitMs(slot: KeySlot, estimatedTokens: number, now: number): number {
    if (slot.retired) return Number.POSITIVE_INFINITY;
    if (slot.cooldownUntil > now) return slot.cooldownUntil - now;
    this.prune(slot, now);
    if (slot.requests.length === 0) return 0;

    let waitRpm = 0;
    if (this.rpmPerKey > 0 && slot.requests.length + 1 > this.rpmPerKey) {
      const oldest = slot.requests[0]!;
      waitRpm = Math.max(0, oldest.ts + this.windowMs - now);
    }

    let waitTpm = 0;
    if (this.tpmPerKey > 0) {
      let running = slot.requests.reduce((acc, r) => acc + r.tokens, 0);
      if (running > 0 && running + estimatedTokens > this.tpmPerKey) {
        for (const r of slot.requests) {
          running -= r.tokens;
          waitTpm = Math.max(waitTpm, r.ts + this.windowMs - now);
          if (running === 0 || running + estimatedTokens <= this.tpmPerKey) break;
        }
      }
    }

    return Math.max(waitRpm, waitTpm);
  }

  async acquire(estimatedTokens: number, signal?: AbortSignal): Promise<AcquiredKeyLease> {
    while (true) {
      if (signal?.aborted) {
        throw new Error("Audit aborted by caller.");
      }
      const now = this.nowMs();

      // Check round-robin across keys for even load balancing
      for (let offset = 0; offset < this.slots.length; offset++) {
        const idx = (this.roundRobin + offset) % this.slots.length;
        const slot = this.slots[idx]!;
        if (this.canAccept(slot, estimatedTokens, now)) {
          this.roundRobin = (idx + 1) % this.slots.length;
          const record = { ts: now, tokens: Math.max(0, Math.floor(estimatedTokens)) };
          slot.requests.push(record);
          let released = false;
          return {
            key: slot.key,
            keyIndex: idx,
            release: (actualTokens?: number): void => {
              if (released) return;
              released = true;
              if (actualTokens !== undefined && Number.isFinite(actualTokens) && actualTokens >= 0) {
                record.tokens = Math.floor(actualTokens);
              }
            },
            cancel: (): void => {
              if (released) return;
              released = true;
              const recIdx = slot.requests.indexOf(record);
              if (recIdx !== -1) {
                slot.requests.splice(recIdx, 1);
              }
            },
          };
        }
      }

      // Compute earliest time any non-retired key becomes ready
      let minWait = Number.POSITIVE_INFINITY;
      let waitKeyIndex = 0;
      let waitReason: "rpm" | "tpm" | "cooldown" = "cooldown";
      for (let i = 0; i < this.slots.length; i++) {
        const slot = this.slots[i]!;
        const w = this.estimateWaitMs(slot, estimatedTokens, now);
        if (w < minWait) {
          minWait = w;
          waitKeyIndex = i;
          if (slot.cooldownUntil > now) {
            waitReason = "cooldown";
          } else {
            const { rpm } = this.slotUsage(slot, now);
            waitReason =
              this.rpmPerKey > 0 && rpm + 1 > this.rpmPerKey ? "rpm" : "tpm";
          }
        }
      }

      if (!Number.isFinite(minWait)) {
        throw new Error("All API keys in the pool are exhausted or retired.");
      }

      const sleepMs = Math.max(10, Math.ceil(minWait));
      this.onEvent?.({
        type: "throttle_wait",
        keyIndex: waitKeyIndex,
        waitMs: sleepMs,
        reason: waitReason,
      });
      await this.sleepImpl(sleepMs, signal);
    }
  }

  retireKey(keyIndex: number, reason = "invalid or unauthorized key"): void {
    const slot = this.slots[keyIndex];
    if (!slot) return;
    slot.retired = true;
    this.onEvent?.({ type: "key_retired", keyIndex, reason });
  }

  hasActiveKeys(): boolean {
    return this.slots.some((s) => !s.retired);
  }

  reportRateLimit(keyIndex: number, retryAfterMs: number | null, isDailyExhausted = false): void {
    const slot = this.slots[keyIndex];
    if (!slot) return;
    if (isDailyExhausted) {
      slot.retired = true;
      this.onEvent?.({ type: "rate_limit", keyIndex, cooldownMs: 0, isDaily: true });
      this.onEvent?.({ type: "key_retired", keyIndex, reason: "daily quota exhausted" });
      return;
    }
    const now = this.nowMs();
    const rawBackoff =
      retryAfterMs !== null ? retryAfterMs : Math.min(65_000, 15_000 * 2 ** slot.strikes);
    const backoff = Math.min(MAX_RETRY_DELAY_MS, Math.max(MIN_RATE_LIMIT_COOLDOWN_MS, rawBackoff));
    slot.strikes += 1;
    slot.cooldownUntil = Math.max(slot.cooldownUntil, now + backoff);
    this.onEvent?.({ type: "rate_limit", keyIndex, cooldownMs: backoff, isDaily: false });
  }

  reportSuccess(keyIndex: number): void {
    const slot = this.slots[keyIndex];
    if (!slot) return;
    slot.strikes = 0;
  }
}
