import type { AuditItem } from "../core/auditPayload.js";
import type { AuditProvider, AuditProviderCallResult } from "../core/auditRunner.js";
import type { AuditItemMetrics } from "../core/lockfile.js";
import { GEMINI_SYSTEM_INSTRUCTION } from "./gemini.js";
import {
  abortableSleep,
  estimateRequestTokens,
  parseApiKeys,
  parseRetryDelayMs,
  type ProviderLogEvent,
  RateLimitedKeyPool,
  redactSecrets,
} from "./keyPool.js";

export const DEFAULT_OPENAI_COMPAT_BASE_URL = "https://api.openai.com/v1";
export const DEFAULT_OPENAI_COMPAT_MODEL = "gpt-4o-mini";

export interface OpenAICompatAuditProviderOptions {
  apiKey?: string;
  apiKeys?: string[];
  keyPool?: RateLimitedKeyPool;
  baseUrl?: string;
  model?: string;
  rpmLimit?: number;
  tpmLimit?: number;
  maxRetries?: number;
  initialRetryDelayMs?: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  sleepImpl?: (ms: number) => Promise<void>;
  onEvent?: (event: ProviderLogEvent) => void;
  /** Allow running without Authorization header (auto-enabled for localhost URLs). */
  allowNoAuth?: boolean;
}

interface ChatCompletionResponse {
  choices?: {
    message?: {
      content?: string | null;
    };
    finish_reason?: string;
  }[];
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
  };
  error?: {
    message?: string;
    type?: string;
    code?: string | number;
  };
}

export function isLocalhostUrl(urlStr: string): boolean {
  try {
    const u = new URL(urlStr);
    const host = u.hostname.toLowerCase();
    return host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host === "::1";
  } catch {
    return false;
  }
}

export function stripJsonCodeFence(raw: string): string {
  const trimmed = raw.trim();
  const match = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  return match ? match[1]!.trim() : trimmed;
}

/**
 * Generic OpenAI-compatible Chat Completions provider.
 * Works with OpenAI, OpenRouter, Groq, DeepSeek, Ollama, LM Studio, vLLM, etc.
 */
export class OpenAICompatAuditProvider implements AuditProvider {
  readonly name = "openai-compat";
  readonly model: string;

  private readonly keyPool: RateLimitedKeyPool | null;
  private readonly baseUrl: string;
  private readonly maxRetries: number;
  private readonly initialRetryDelayMs: number;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly sleepImpl: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly useJitter: boolean;
  private readonly onEvent?: (event: ProviderLogEvent) => void;

  constructor(options: OpenAICompatAuditProviderOptions) {
    this.baseUrl = (options.baseUrl?.trim() || DEFAULT_OPENAI_COMPAT_BASE_URL).replace(/\/+$/, "");
    this.model = options.model?.trim() || DEFAULT_OPENAI_COMPAT_MODEL;

    let virtualNowMs = Date.now();
    const customSleep = options.sleepImpl;
    const trackedSleep: (ms: number, signal?: AbortSignal) => Promise<void> = customSleep
      ? async (ms: number): Promise<void> => {
          await customSleep(ms);
          virtualNowMs += ms;
        }
      : abortableSleep;

    if (options.keyPool) {
      this.keyPool = options.keyPool;
    } else {
      const keys = options.apiKeys
        ? parseApiKeys(options.apiKeys.join(","), options.apiKey)
        : parseApiKeys(undefined, options.apiKey);
      const localNoAuth = options.allowNoAuth ?? isLocalhostUrl(this.baseUrl);
      if (keys.length === 0) {
        if (!localNoAuth) {
          throw new Error(
            "API key is missing for openai-compat provider (set KANON_LLM_API_KEY or OPENAI_API_KEY, or use a localhost --base-url for Ollama/LM Studio).",
          );
        }
        this.keyPool = null;
      } else {
        this.keyPool = new RateLimitedKeyPool({
          apiKeys: keys,
          ...(options.rpmLimit !== undefined ? { rpmPerKey: options.rpmLimit } : {}),
          ...(options.tpmLimit !== undefined ? { tpmPerKey: options.tpmLimit } : {}),
          ...(customSleep ? { nowMs: () => virtualNowMs } : {}),
          sleepImpl: trackedSleep,
          ...(options.onEvent ? { onEvent: options.onEvent } : {}),
        });
      }
    }

    this.maxRetries = Math.max(0, Math.floor(options.maxRetries ?? 6));
    this.initialRetryDelayMs = Math.max(0, Math.floor(options.initialRetryDelayMs ?? 800));
    this.timeoutMs = Math.max(1000, Math.floor(options.timeoutMs ?? 60_000));
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.useJitter = customSleep === undefined;
    this.sleepImpl = trackedSleep;
    if (options.onEvent) this.onEvent = options.onEvent;
  }

  async auditItem(
    item: AuditItem,
    promptVersion: string,
    outerSignal?: AbortSignal,
  ): Promise<string> {
    const res = await this.auditItemWithMetrics(item, promptVersion, outerSignal);
    return res.raw as string;
  }

  async auditItemWithMetrics(
    item: AuditItem,
    _promptVersion: string,
    outerSignal?: AbortSignal,
  ): Promise<AuditProviderCallResult> {
    const completed = await this.completeJson(
      GEMINI_SYSTEM_INSTRUCTION,
      item.suggestedPrompt,
      outerSignal,
    );
    const metrics: AuditItemMetrics = {};
    if (completed.inputTokens !== undefined) metrics.inputTokens = completed.inputTokens;
    if (completed.totalTokens !== undefined) metrics.totalTokens = completed.totalTokens;
    return {
      raw: completed.text,
      ...(Object.keys(metrics).length > 0 ? { metrics } : {}),
    };
  }

  async completeJson(
    systemInstruction: string,
    userPrompt: string,
    outerSignal?: AbortSignal,
  ): Promise<{ text: string; inputTokens?: number; totalTokens?: number }> {
    const endpoint = `${this.baseUrl}/chat/completions`;
    const bodyJson = JSON.stringify({
      model: this.model,
      temperature: 0,
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: systemInstruction },
        { role: "user", content: userPrompt },
      ],
    });
    const estTokens = estimateRequestTokens(bodyJson);
    const poolSize = this.keyPool ? this.keyPool.size : 1;
    const secrets = this.keyPool ? this.keyPool.secrets : [];
    const maxAttempts = this.maxRetries + Math.max(0, poolSize - 1);

    let lastError: Error | null = null;
    for (let attempt = 0; attempt <= maxAttempts; attempt++) {
      if (outerSignal?.aborted) {
        throw new Error("Audit aborted by caller.");
      }

      const lease = this.keyPool ? await this.keyPool.acquire(estTokens, outerSignal) : null;
      const timeoutCtrl = new AbortController();
      const timeoutId = setTimeout(() => timeoutCtrl.abort(), this.timeoutMs);
      const onOuterAbort = (): void => timeoutCtrl.abort();
      outerSignal?.addEventListener("abort", onOuterAbort, { once: true });

      try {
        const headers: Record<string, string> = {
          "content-type": "application/json",
        };
        if (lease) {
          headers["authorization"] = `Bearer ${lease.key}`;
        }

        const response = await this.fetchImpl(endpoint, {
          method: "POST",
          headers,
          body: bodyJson,
          signal: timeoutCtrl.signal,
        });

        const rawText = await response.text();
        let parsed: ChatCompletionResponse | null = null;
        try {
          parsed = JSON.parse(rawText) as ChatCompletionResponse;
        } catch {
          parsed = null;
        }

        if (!response.ok) {
          lease?.release(0);
          const apiMessage = parsed?.error?.message
            ? redactSecrets(parsed.error.message, secrets)
            : redactSecrets(rawText.slice(0, 300), secrets);
          const err = new Error(`OpenAI-compat HTTP ${response.status}: ${apiMessage}`);
          const isBadKey = response.status === 401 || response.status === 403;
          if (isBadKey && lease && this.keyPool) {
            this.keyPool.retireKey(lease.keyIndex, `HTTP ${response.status}`);
            if (this.keyPool.hasActiveKeys() && attempt < maxAttempts) {
              lastError = err;
              continue;
            }
            throw err;
          }
          const retryable = response.status === 429 || response.status >= 500;
          if (retryable && attempt < maxAttempts) {
            lastError = err;
            const redactedRaw = redactSecrets(rawText, secrets);
            const parsedDelay = parseRetryDelayMs(response.headers.get("retry-after"), redactedRaw);
            if (response.status === 429 && lease && this.keyPool) {
              const isDaily = /per\s*day|daily\s*quota|insufficient_quota/i.test(apiMessage);
              this.keyPool.reportRateLimit(lease.keyIndex, parsedDelay, isDaily);
              if (isDaily && !this.keyPool.hasActiveKeys()) {
                throw new Error(`All API keys in the pool exhausted their quota: ${apiMessage}`);
              }
              continue;
            }
            const expDelay = this.initialRetryDelayMs * 2 ** Math.min(attempt, 6);
            const jitter = this.useJitter ? Math.floor(Math.random() * 250) : 0;
            const delayMs = parsedDelay !== null ? parsedDelay : expDelay + jitter;
            this.onEvent?.({
              type: "retry",
              attempt: attempt + 1,
              maxAttempts,
              delayMs,
              reason: `HTTP ${response.status}`,
            });
            await this.sleepImpl(delayMs, outerSignal);
            continue;
          }
          throw err;
        }

        if (!parsed) {
          lease?.release(0);
          throw new Error("OpenAI-compat API returned non-JSON response envelope.");
        }

        lease?.release(parsed.usage?.total_tokens);
        if (lease && this.keyPool) {
          this.keyPool.reportSuccess(lease.keyIndex);
        }

        const choice = parsed.choices?.[0];
        if (choice?.finish_reason === "length") {
          throw new Error("OpenAI-compat API returned truncated response (finish_reason: length).");
        }
        const rawContent = choice?.message?.content;
        const text = typeof rawContent === "string" ? stripJsonCodeFence(rawContent) : "";
        if (text.length === 0) {
          throw new Error("OpenAI-compat API returned empty completion content.");
        }

        return {
          text,
          ...(typeof parsed.usage?.prompt_tokens === "number"
            ? { inputTokens: parsed.usage.prompt_tokens }
            : {}),
          ...(typeof parsed.usage?.total_tokens === "number"
            ? { totalTokens: parsed.usage.total_tokens }
            : {}),
        };
      } catch (err) {
        if (outerSignal?.aborted) {
          lease?.cancel();
          throw new Error("Audit aborted by caller.");
        }
        if (timeoutCtrl.signal.aborted && !outerSignal?.aborted) {
          lease?.cancel();
          const timeoutErr = new Error(`OpenAI-compat request timed out after ${this.timeoutMs}ms.`);
          if (attempt < maxAttempts) {
            lastError = timeoutErr;
            const expDelay = this.initialRetryDelayMs * 2 ** Math.min(attempt, 6);
            const jitter = this.useJitter ? Math.floor(Math.random() * 250) : 0;
            const delayMs = expDelay + jitter;
            this.onEvent?.({ type: "timeout", attempt: attempt + 1, timeoutMs: this.timeoutMs });
            this.onEvent?.({
              type: "retry",
              attempt: attempt + 1,
              maxAttempts,
              delayMs,
              reason: "timeout",
            });
            await this.sleepImpl(delayMs, outerSignal);
            continue;
          }
          throw timeoutErr;
        }
        lease?.release(0);
        const safeErr =
          err instanceof Error
            ? new Error(redactSecrets(err.message, secrets))
            : new Error(redactSecrets(String(err), secrets));

        if (
          safeErr.message.startsWith("OpenAI-compat HTTP ") ||
          safeErr.message.startsWith("All API keys in the pool") ||
          safeErr.message.startsWith("OpenAI-compat API returned truncated") ||
          safeErr.message.startsWith("OpenAI-compat API returned non-JSON")
        ) {
          throw safeErr;
        }
        if (attempt < maxAttempts) {
          lastError = safeErr;
          const expDelay = this.initialRetryDelayMs * 2 ** Math.min(attempt, 6);
          const jitter = this.useJitter ? Math.floor(Math.random() * 250) : 0;
          const delayMs = expDelay + jitter;
          this.onEvent?.({
            type: "retry",
            attempt: attempt + 1,
            maxAttempts,
            delayMs,
            reason: safeErr.message,
          });
          await this.sleepImpl(delayMs, outerSignal);
          continue;
        }
        throw safeErr;
      } finally {
        clearTimeout(timeoutId);
        outerSignal?.removeEventListener("abort", onOuterAbort);
      }
    }

    throw lastError ?? new Error("OpenAI-compat API request failed after retries.");
  }
}
