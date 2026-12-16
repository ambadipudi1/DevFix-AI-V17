import { GoogleGenAI } from '@google/genai';
import { config } from '../config/env';
import { logger } from '../observability/logger';
import { ModelRouter } from './modelRouter';
import { StaticAnalyzerFallback } from './staticAnalyzer';
import { ManagerProgressEvent, runManagerAgent } from '../../src/agents/managerAgent';
import { runTesterAgent } from '../../src/agents/testerAgent';
import { evaluateCandidateReview } from '../../src/agents/reviewerAgent';
import { mcpClient } from '../../src/services/mcpClient';
import type {
  AgentStep,
  AnalysisResult,
  DebuggingResult,
  FixResult,
  TestResult,
} from '../../src/types';

export interface DebugPipelineInput {
  code: string;
  language: string;
  description?: string;
  testExecution?: boolean;
  preferredModel?: string;
  requestId?: string;
  userId?: string;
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

async function runDeterministicPipeline(
  language: string,
  code: string,
  description: string | undefined,
  testExecution: boolean,
  requestId: string,
  userId?: string,
  onProgress?: (event: ManagerProgressEvent) => void,
  signal?: AbortSignal
): Promise<Omit<DebuggingResult, 'modelTarget' | 'engineUsed' | 'routingReason' | 'unsupportedPreference' | 'elapsedMs'>> {
  throwIfAborted(signal);
  const ts = () =>
    new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const toolsUsed = new Set<string>();
  const trace = { requestId, userId, signal };

  const timeline: AgentStep[] = [
    { id: '1', agent: 'Manager', status: 'Working', timestamp: ts(), summary: 'Orchestrating static pipeline' },
    { id: '2', agent: 'Analyzer', status: 'Waiting', timestamp: ts(), summary: 'Awaiting dispatch' },
    { id: '3', agent: 'Fixer', status: 'Waiting', timestamp: ts(), summary: 'Awaiting analysis' },
    { id: '4', agent: 'Tester', status: 'Waiting', timestamp: ts(), summary: 'Awaiting candidate' },
    { id: '5', agent: 'Reviewer', status: 'Waiting', timestamp: ts(), summary: 'Awaiting verification' },
  ];

  const emit = (
    agent: AgentStep['agent'],
    status: AgentStep['status'],
    summary: string,
    details?: string,
    cycle: number = 1
  ) => {
    const step = timeline.find((s) => s.agent === agent);
    if (step) {
      step.status = status;
      step.timestamp = ts();
      step.summary = summary;
      step.details = details;
      step.cycle = cycle;
      onProgress?.({
        step: { ...step },
        timeline: [...timeline],
        mcpActivity: mcpClient.getActivityLog({ requestId }),
      });
    }
  };

  // Stage 1: Analyzer
  throwIfAborted(signal);
  emit('Analyzer', 'Working', `Running limited heuristic static scan for ${language}`);
  const staticOut = StaticAnalyzerFallback.analyze(language, code, description);

  const analysis: AnalysisResult = {
    status: staticOut.status,
    summary: staticOut.summary,
    errorTypes: staticOut.errorTypes,
    problems: staticOut.problems,
    recommendations: [staticOut.learningTip],
    uncertainty:
      staticOut.problems.length === 0
        ? 'Limited heuristic scan found no known pattern; runtime behavior cannot be proven statically.'
        : 'Static pattern match only; confirm fix behavior via execution or tests.',
  };

  emit(
    'Analyzer',
    'Completed',
    staticOut.problems.length > 0
      ? `Flagged ${staticOut.problems.length} issue(s)`
      : 'No known defect pattern matched',
    analysis.summary
  );

  // Stage 2: Fixer
  throwIfAborted(signal);
  emit('Fixer', 'Working', 'Evaluating minimal deterministic edits');
  const changed = staticOut.correctedCode !== code;
  const fix: FixResult = {
    correctedCode: staticOut.correctedCode,
    changes: staticOut.changes,
    explanation: changed
      ? `Proposed ${staticOut.changes.length} targeted edit(s) from static rules.`
      : staticOut.problems.length > 0
      ? 'Left source unchanged because automated rewrite safety could not be guaranteed.'
      : 'Source left untouched (no known defect matched).',
  };
  emit(
    'Fixer',
    'Completed',
    changed ? `Proposed ${fix.changes.length} deterministic edit(s)` : 'Left source unchanged',
    fix.explanation
  );

  // Stage 3: Tester
  let test: TestResult;
  if (testExecution) {
    throwIfAborted(signal);
    emit('Tester', 'Working', 'Checking candidate via MCP execution policy');
    test = await runTesterAgent(fix.correctedCode, language, 1, toolsUsed, trace);
    throwIfAborted(signal);
    const testerLabel = test.unavailable
      ? 'Unavailable (Host execution disabled)'
      : !test.attempted
      ? `Skipped (${test.reason || 'Unsupported runtime'})`
      : test.success
      ? 'Smoke execution passed (exit 0)'
      : `Smoke execution failed (exit ${test.exitCode ?? 1})`;
    emit(
      'Tester',
      test.attempted && !test.success ? 'Failed' : 'Completed',
      testerLabel,
      test.stdout || test.stderr || test.reason
    );
  } else {
    test = {
      attempted: false,
      success: false,
      status: 'skipped',
      verificationKind: 'none',
      stdout: '',
      stderr: '',
      attempt: 1,
      reason: 'Static analysis mode selected (execution skipped).',
    };
    emit('Tester', 'Completed', 'Skipped (static analysis mode)', test.reason);
  }

  // Stage 4: Reviewer
  throwIfAborted(signal);
  emit('Reviewer', 'Working', 'Evaluating evidence and candidate disposition');
  const review = evaluateCandidateReview(code, analysis, fix, test);
  const reviewLabel = review.approved
    ? 'Candidate APPROVED (Smoke Verified)'
    : review.verificationStatus === 'no_candidate'
    ? 'NO CANDIDATE PATCH'
    : review.disposition === 'unverified'
    ? 'Candidate UNVERIFIED'
    : 'Candidate REJECTED';
  emit(
    'Reviewer',
    review.disposition === 'rejected' ? 'Failed' : 'Completed',
    reviewLabel,
    review.summary
  );

  emit('Manager', 'Completed', 'Deterministic static pipeline complete', review.summary);

  return {
    language,
    status: staticOut.status,
    verificationStatus: review.verificationStatus || 'unverified',
    summary: `${analysis.summary} ${review.summary}`.trim(),
    errorTypes: analysis.errorTypes,
    problems: analysis.problems,
    correctedCode: fix.correctedCode,
    changes: fix.changes,
    execution: {
      attempted: test.attempted,
      success: test.success,
      unavailable: test.unavailable,
      status: test.status,
      verificationKind: test.verificationKind,
      stdout: test.stdout,
      stderr: test.stderr,
      exitCode: test.exitCode,
      executionTime: test.executionTime,
      attempts: 1,
      reason: test.reason,
    },
    example: staticOut.example,
    learningTip: staticOut.learningTip,
    analysis,
    fix,
    test,
    review,
    attempts: 1,
    agentTimeline: timeline,
    mcpActivity: mcpClient.getActivityLog({ requestId }),
    mcpToolsUsed: Array.from(toolsUsed),
    mcpStatus: 'Connected',
  };
}

/**
 * Unified typed snippet debugging pipeline called by both
 * POST /api/devfix/debug-stream (SSE) and POST /api/devfix/debug (JSON).
 */
export async function runDebugPipeline(input: DebugPipelineInput): Promise<DebuggingResult> {
  throwIfAborted(input.signal);
  const startTime = Date.now();
  const requestId = input.requestId || `debug_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const language = input.language || 'Python';
  const testExecution = input.testExecution !== false;

  const route = ModelRouter.selectModel(input.code, language, input.preferredModel, requestId);
  let executedTarget: 'gemini' | 'staticAnalysis' = route.target;
  let engineUsed = route.engineModel;
  let routingReason = route.reason;
  let result: DebuggingResult | null = null;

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
        input.signal
      );
    } catch (err: any) {
      if (err?.name === 'AbortError' || input.signal?.aborted) {
        throw err;
      }
      logger.warn(
        'debug_pipeline_gemini_fallback',
        requestId,
        `Gemini pipeline unavailable (${err?.safeMessage || err?.message || 'provider error'}); falling back to static analysis.`
      );
      executedTarget = 'staticAnalysis';
      engineUsed = 'static-analyzer-v1';
      routingReason = `Gemini failed (${err?.failureKind || 'PROVIDER_ERROR'}); fell back to deterministic Static Analyzer.`;
      result = null;
    }
  }

  if (!result) {
    result = await runDeterministicPipeline(
      language,
      input.code,
      input.description,
      testExecution,
      requestId,
      input.userId,
      input.onProgress,
      input.signal
    );
  }

  const elapsedMs = Date.now() - startTime;

  return {
    ...result,
    modelTarget: executedTarget,
    engineUsed,
    routingReason,
    ...(route.unsupportedPreference ? { unsupportedPreference: route.unsupportedPreference } : {}),
    elapsedMs,
  };
}
