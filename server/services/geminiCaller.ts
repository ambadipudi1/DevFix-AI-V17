import { GoogleGenAI } from '@google/genai';
import { config } from '../config/env';
import { logger } from '../observability/logger';

export type GeminiFailureKind =
  | 'MISSING_KEY'
  | 'AUTH_FAILED'
  | 'QUOTA_EXHAUSTED'
  | 'MODEL_UNAVAILABLE'
  | 'PROVIDER_OUTAGE'
  | 'TIMEOUT'
  | 'INVALID_RESPONSE'
  | 'UNKNOWN';

export interface GeminiCallOptions {
  model?: string;
  contents: any;
  config?: any;
  maxRetries?: number;
  timeoutMs?: number;
  requestId?: string;
  agentName?: string;
}

export interface GeminiCallResult {
  text?: string;
  modelUsed: string;
  attempts: number;
  failoverUsed: boolean;
}

const DEFAULT_TIMEOUT_MS = 15000;
const MAX_RESPONSE_CHARS = 100000;
const MAX_RETRIES_CAP = 3;

// In-memory runtime circuit breaker for models whose quota was observed exhausted in this process
const quotaExhaustedModels = new Map<string, number>();

export function isModelQuotaExhausted(model: string): boolean {
  const expiry = quotaExhaustedModels.get(model);
  if (!expiry) return false;
  if (Date.now() > expiry) {
    quotaExhaustedModels.delete(model);
    return false;
  }
  return true;
}

export function markModelQuotaExhausted(model: string, cooldownMs = 60 * 60 * 1000): void {
  quotaExhaustedModels.set(model, Date.now() + cooldownMs);
}

export function resetQuotaCircuitBreaker(): void {
  quotaExhaustedModels.clear();
}

export function getActivePrimaryModel(): string {
  const primary = config.geminiModel;
  if (isModelQuotaExhausted(primary) && config.geminiFallbackModel) {
    if (!isModelQuotaExhausted(config.geminiFallbackModel)) {
      return config.geminiFallbackModel;
    }
  }
  return primary;
}

export function classifyGeminiError(err: any): {
  kind: GeminiFailureKind;
  transient: boolean;
  safeMessage: string;
} {
  const raw = String(err?.message || err || '');
  const lower = raw.toLowerCase();

  if (lower.includes('api_key') && lower.includes('not configured')) {
    return {
      kind: 'MISSING_KEY',
      transient: false,
      safeMessage: 'Gemini API key is not configured on the server.',
    };
  }
  if (
    lower.includes('api key not valid') ||
    lower.includes('invalid api key') ||
    lower.includes('permission_denied') ||
    lower.includes('unauthenticated') ||
    lower.includes('401') ||
    lower.includes('403')
  ) {
    return {
      kind: 'AUTH_FAILED',
      transient: false,
      safeMessage: 'Gemini authentication failed or credentials lack permission.',
    };
  }
  if (
    raw.includes('GenerateRequestsPerDay') ||
    raw.includes('generate_content_free_tier_requests') ||
    lower.includes('requests per day') ||
    lower.includes('quota') ||
    lower.includes('resource_exhausted') ||
    lower.includes('429')
  ) {
    return {
      kind: 'QUOTA_EXHAUSTED',
      transient: lower.includes('429') && !lower.includes('per day'),
      safeMessage: 'Gemini API quota or rate limit was exceeded.',
    };
  }
  if (
    lower.includes('not found') ||
    lower.includes('is not supported') ||
    lower.includes('unknown model') ||
    lower.includes('404')
  ) {
    return {
      kind: 'MODEL_UNAVAILABLE',
      transient: false,
      safeMessage: 'Configured Gemini model is unavailable for generateContent.',
    };
  }
  if (lower.includes('timeout') || lower.includes('timed out') || lower.includes('aborted')) {
    return {
      kind: 'TIMEOUT',
      transient: true,
      safeMessage: 'Gemini API request timed out.',
    };
  }
  if (
    lower.includes('503') ||
    lower.includes('502') ||
    lower.includes('500') ||
    lower.includes('unavailable') ||
    lower.includes('overloaded') ||
    lower.includes('high demand') ||
    lower.includes('econnreset') ||
    lower.includes('etimedout') ||
    lower.includes('fetch failed')
  ) {
    return {
      kind: 'PROVIDER_OUTAGE',
      transient: true,
      safeMessage: 'Gemini provider temporarily unavailable.',
    };
  }
  if (lower.includes('empty response') || lower.includes('exceeded max size') || lower.includes('json')) {
    return {
      kind: 'INVALID_RESPONSE',
      transient: false,
      safeMessage: 'Gemini returned an empty, oversized, or invalid structured response.',
    };
  }
  return {
    kind: 'UNKNOWN',
    transient: false,
    safeMessage: 'Gemini request failed.',
  };
}

function createAbortError(message = 'Gemini request cancelled by caller.'): Error {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, signal?: AbortSignal): Promise<T> {
  if (signal?.aborted) {
    throw createAbortError();
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`Gemini request timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        if (signal) {
          onAbort = () => reject(createAbortError());
          signal.addEventListener('abort', onAbort, { once: true });
        }
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    if (signal && onAbort) {
      signal.removeEventListener('abort', onAbort);
    }
  }
}

/**
 * Unified server-side Gemini caller policy:
 * - Single configured primary model (GEMINI_MODEL) + optional fallback (GEMINI_FALLBACK_MODEL)
 * - Bounded timeouts, retries (transient errors only), and response sizes
 * - Sanitized logging without leaking secrets or private payloads
 */
export async function callGeminiWithRetry(
  ai: GoogleGenAI,
  params: any,
  maxRetries = 2,
  requestId = 'gemini_call',
  agentName = 'GeminiCaller',
  timeoutMs = DEFAULT_TIMEOUT_MS,
  signal?: AbortSignal
): Promise<any> {
  if (signal?.aborted) {
    throw createAbortError();
  }
  const allowMockInTest =
    config.nodeEnv !== 'production' && Boolean((ai as any)?.__allowMockInTest);

  if (!config.hasGeminiKey && !allowMockInTest) {
    const missingErr: any = new Error('GEMINI_API_KEY is not configured.');
    missingErr.failureKind = 'MISSING_KEY';
    missingErr.isTransient = false;
    throw missingErr;
  }

  const boundedRetries = Math.min(Math.max(0, Math.floor(maxRetries)), MAX_RETRIES_CAP);
  const boundedTimeout = Math.min(Math.max(1000, timeoutMs), 30000);
  const requestedModel = (params?.model && String(params.model).trim()) || config.geminiModel;
  let currentModel = requestedModel;
  let failoverUsed = false;

  if (isModelQuotaExhausted(requestedModel) && config.geminiFallbackModel && !isModelQuotaExhausted(config.geminiFallbackModel)) {
    currentModel = config.geminiFallbackModel;
    failoverUsed = true;
    logger.info('gemini_model_preflight_substitution', requestId, {
      agent: agentName,
      requestedModel,
      substitutedModel: currentModel,
      reason: 'Primary model quota cooldown active; using configured fallback model.',
    });
  }

  let lastErr: any;

  for (let attempt = 0; attempt <= boundedRetries; attempt++) {
    if (signal?.aborted) {
      throw createAbortError();
    }
    try {
      logger.info('gemini_request_start', requestId, {
        agent: agentName,
        model: currentModel,
        attempt: attempt + 1,
        failoverUsed,
      });

      const callParams = { ...params, model: currentModel };
      const response = await withTimeout(ai.models.generateContent(callParams), boundedTimeout, signal);
      const responseText = typeof response?.text === 'string' ? response.text : '';

      if (!responseText.trim()) {
        throw new Error('Gemini returned an empty response.');
      }
      if (responseText.length > MAX_RESPONSE_CHARS) {
        throw new Error(`Gemini response exceeded max size (${MAX_RESPONSE_CHARS} chars).`);
      }

      logger.success('gemini_request_success', requestId, undefined, {
        agent: agentName,
        model: currentModel,
        attempts: attempt + 1,
        failoverUsed,
      });

      return response;
    } catch (err: any) {
      if (err?.name === 'AbortError' || signal?.aborted) {
        throw createAbortError();
      }
      const classification = classifyGeminiError(err);
      lastErr = err;
      err.failureKind = classification.kind;
      err.isTransient = classification.transient;
      err.modelUsed = currentModel;
      err.safeMessage = classification.safeMessage;

      if (classification.kind === 'QUOTA_EXHAUSTED' || classification.kind === 'MODEL_UNAVAILABLE') {
        markModelQuotaExhausted(currentModel, 15 * 60 * 1000);

        if (
          config.geminiFallbackModel &&
          config.geminiFallbackModel !== currentModel &&
          !failoverUsed &&
          !isModelQuotaExhausted(config.geminiFallbackModel)
        ) {
          logger.info('gemini_model_failover', requestId, {
            agent: agentName,
            previousModel: currentModel,
            fallbackModel: config.geminiFallbackModel,
            failureKind: classification.kind,
          });
          currentModel = config.geminiFallbackModel;
          failoverUsed = true;
          continue;
        }

        if (classification.kind === 'QUOTA_EXHAUSTED') {
          err.isQuotaExhausted = true;
        }
        throw err;
      }

      if (classification.transient && attempt < boundedRetries) {
        logger.info('gemini_request_retry', requestId, {
          agent: agentName,
          attempt: attempt + 1,
          maxRetries: boundedRetries + 1,
          model: currentModel,
          failureKind: classification.kind,
        });
        const baseDelay = 500 * Math.pow(2, attempt);
        const jitter = Math.floor(Math.random() * 200);
        await new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            cleanup();
            resolve(undefined);
          }, baseDelay + jitter);
          const onAbort = () => {
            clearTimeout(timer);
            cleanup();
            reject(createAbortError());
          };
          const cleanup = () => {
            if (signal) signal.removeEventListener('abort', onAbort);
          };
          if (signal) {
            if (signal.aborted) {
              clearTimeout(timer);
              reject(createAbortError());
              return;
            }
            signal.addEventListener('abort', onAbort, { once: true });
          }
        });
        continue;
      }

      throw err;
    }
  }

  throw lastErr;
}
