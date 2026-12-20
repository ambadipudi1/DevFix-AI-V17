import { LocalModel } from './localModel';
import { GoogleGenAI } from '@google/genai';
import { config } from '../config/env';
import { logger } from '../observability/logger';
import { ModelRouter } from './modelRouter';
import { ManagerProgressEvent, runManagerAgent } from '../../src/agents/managerAgent';
import { enforceDebuggingResultVerification } from '../../src/agents/verification/verificationPolicy';
import type { DebuggingResult } from '../../src/types';

export interface DebugPipelineInput {
  code: string;
  language: string;
  description?: string;
  testExecution?: boolean;
  preferredModel?: string;
  externalAiConsent?: boolean;
  requestId?: string;
  userId?: string;
  repositoryId?: string;
  maxAttempts?: number;
  timeoutMs?: number;
  onProgress?: (event: ManagerProgressEvent) => void;
  signal?: AbortSignal;
}

function throwIfAborted(signal?: AbortSignal) {
  if (signal?.aborted) {
    const err = new Error('Debugging request cancelled by client.');
    err.name = 'AbortError';
    throw err;
  }
}

function getGeminiClient(): GoogleGenAI {
  if (!config.hasGeminiKey) {
    throw new Error('GEMINI_API_KEY is not configured.');
  }
  return new GoogleGenAI({
    apiKey: config.geminiApiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'devfix-ai-production',
      },
    },
  });
}

/**
 * Unified typed snippet debugging pipeline called by both
 * POST /api/devfix/debug-stream (SSE) and POST /api/devfix/debug (JSON).
 * Both Gemini-backed and deterministic static analysis execute through the
 * Manager Agent shared WorkflowState state machine.
 */
export async function runDebugPipeline(input: DebugPipelineInput): Promise<DebuggingResult> {
  throwIfAborted(input.signal);
  const startTime = Date.now();
  const requestId = input.requestId || `debug_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const language = input.language || 'Python';
  const testExecution = input.testExecution !== false;

  const route = ModelRouter.selectModel(
    input.code,
    language,
    input.preferredModel,
    requestId,
    input.externalAiConsent,
  );
  let executedTarget: 'gemini' | 'local' | 'staticAnalysis' = route.target;
  let engineUsed = route.engineModel;
  let routingReason = route.reason;
  let result: DebuggingResult | null = null;

  const workflowOptions = {
    repositoryId: input.repositoryId,
    maxAttempts: input.maxAttempts,
    timeoutMs: input.timeoutMs ?? 75000,
  };

  if (route.target === 'gemini') {
    try {
      const ai = getGeminiClient();
      result = await runManagerAgent(
        ai,
        language,
        input.code,
        input.description,
        testExecution,
        input.onProgress,
        requestId,
        input.userId,
        input.signal,
        workflowOptions,
      );
    } catch (err: any) {
      if (err?.name === 'AbortError' || input.signal?.aborted) {
        throw err;
      }
      logger.warn(
        'debug_pipeline_gemini_fallback',
        requestId,
        `Gemini pipeline unavailable (${err?.safeMessage || err?.message || 'provider error'}); falling back to deterministic multi-agent static workflow.`,
      );
      executedTarget = 'staticAnalysis';
      engineUsed = 'static-analyzer-v1';
      routingReason = `Gemini failed (${err?.failureKind || 'PROVIDER_ERROR'}); fell back to deterministic Static Analyzer.`;
      result = null;
    }
  }

  const local =
    process.env.AI_PROVIDER === 'local' &&
    input.preferredModel !== 'staticAnalysis' &&
    route.target === 'staticAnalysis'
      ? new LocalModel()
      : null;
  if (!result) {
    result = await runManagerAgent(
      local,
      language,
      input.code,
      input.description,
      testExecution,
      input.onProgress,
      requestId,
      input.userId,
      input.signal,
      workflowOptions,
    );
  }

  if (local) {
    if (local.responses > 0 && ['ai_assisted', 'hybrid'].includes(result.analysis?.analysisMode || '')) {
      executedTarget = 'local';
      engineUsed = 'local + AST';
      routingReason = 'Local model on loopback. Valid JSON responses: ' + local.responses;
    } else {
      engineUsed = 'static-analyzer-v1';
      routingReason = 'Local inference unavailable or invalid. Static analysis used.';
    }
  } else if (executedTarget === 'gemini' && result.analysis?.analysisMode?.startsWith('static_')) {
    executedTarget = 'staticAnalysis';
    engineUsed = 'static-analyzer-v1';
    routingReason = 'Static fallback used.';
  }
  const enforced = enforceDebuggingResultVerification(result);
  const normalizedResult: DebuggingResult = {
    ...result,
    verificationStatus: enforced.verificationStatus,
    ...(result.workflowState
      ? {
          workflowState: {
            ...result.workflowState,
            verificationStatus: enforced.verificationStatus,
          },
        }
      : {}),
    ...(result.review && !enforced.decision.eligibleForVerified && result.review.approved
      ? {
          review: {
            ...result.review,
            approved: false,
            disposition: enforced.decision.reviewerDisposition,
            verificationStatus: enforced.verificationStatus,
            verificationClassification: enforced.decision.classification,
            failedVerificationRequirements: enforced.decision.failedRequirements,
          },
        }
      : {}),
  };

  const elapsedMs = Date.now() - startTime;

  return {
    ...normalizedResult,
    modelTarget: executedTarget,
    engineUsed,
    routingReason,
    ...(route.unsupportedPreference ? { unsupportedPreference: route.unsupportedPreference } : {}),
    elapsedMs,
  };
}
