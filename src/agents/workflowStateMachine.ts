import type { AgentModel } from '../../server/services/localModel';
import crypto from 'crypto';

import {
  AgentName,
  AgentStep,
  AnalysisResult,
  CandidatePatchRecord,
  DebuggingResult,
  FixResult,
  ReviewResult,
  TestEvidenceRecord,
  TestResult,
  VerificationStatus,
  WorkflowErrorEntry,
  WorkflowExecutionLogEntry,
  WorkflowStage,
  WorkflowState,
} from '../types';
import { deriveRootCauseFromAnalysis, runAnalyzerAgent } from './analyzerAgent';
import { runFixerAgent } from './fixerAgent';
import { runTesterAgent } from './testerAgent';
import { evaluateCandidateReview, runReviewerAgent } from './reviewerAgent';
import {
  enforceDebuggingResultVerification,
  evaluateVerificationDecision,
} from './verification/verificationPolicy';
import { StaticAnalyzerFallback } from '../../server/services/staticAnalyzer';
import { mcpClient } from '../services/mcpClient';
import { MCPActivityEvent } from '../../mcp-server/types';
import { db } from '../../server/database/db';

export interface WorkflowProgressEvent {
  step: AgentStep;
  timeline: AgentStep[];
  mcpActivity?: MCPActivityEvent[];
  workflowState?: WorkflowState;
}

export interface WorkflowSpecialists {
  analyze?: (
    state: Readonly<WorkflowState>,
    context: {
      ai: AgentModel | null;
      code: string;
      description?: string;
      toolsUsed: Set<string>;
      signal: AbortSignal;
    }
  ) => Promise<AnalysisResult>;
  fix?: (
    state: Readonly<WorkflowState>,
    context: {
      ai: AgentModel | null;
      originalCode: string;
      analysis: AnalysisResult;
      previousTest?: TestResult;
      previousReview?: ReviewResult;
      toolsUsed: Set<string>;
      signal: AbortSignal;
    }
  ) => Promise<FixResult>;
  test?: (
    state: Readonly<WorkflowState>,
    context: {
      candidateCode: string;
      attempt: number;
      toolsUsed: Set<string>;
      signal: AbortSignal;
    }
  ) => Promise<TestResult>;
  review?: (
    state: Readonly<WorkflowState>,
    context: {
      ai: AgentModel | null;
      originalCode: string;
      analysis: AnalysisResult;
      fix: FixResult;
      test: TestResult;
      signal: AbortSignal;
    }
  ) => Promise<ReviewResult>;
}

export interface RunWorkflowOptions {
  ai: AgentModel | null;
  language: string;
  code: string;
  description?: string;
  testExecution?: boolean;
  requestId?: string;
  userId?: string;
  repositoryId?: string;
  maxAttempts?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  throwOnAbort?: boolean;
  persistState?: boolean;
  onProgress?: (event: WorkflowProgressEvent) => void;
  onStateChange?: (state: WorkflowState) => void;
  specialists?: WorkflowSpecialists;
}

export interface WorkflowExecutionOutput {
  state: WorkflowState;
  result: DebuggingResult;
}

export function hashWorkflowSource(source: string): string {
  return crypto.createHash('sha256').update(source || '', 'utf8').digest('hex');
}

function nowTimeStr(): string {
  return new Date().toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

function createAbortError(message: string, state?: WorkflowState): Error {
  const err: any = new Error(message);
  err.name = 'AbortError';
  if (state) {
    err.workflowState = state;
  }
  return err;
}

export function createInitialWorkflowState(params: {
  requestId: string;
  userId?: string;
  repositoryId?: string;
  programmingLanguage: string;
  originalCode: string;
  maxAttempts?: number;
}): WorkflowState {
  const boundedMax = Math.min(3, Math.max(1, Math.floor(params.maxAttempts ?? 3)));
  const sourceHash = hashWorkflowSource(params.originalCode);
  const startedAt = new Date().toISOString();

  return {
    workflowId: `wf_${crypto.randomUUID()}`,
    requestId: params.requestId,
    ...(params.userId ? { userId: params.userId } : {}),
    ...(params.repositoryId ? { repositoryId: params.repositoryId } : {}),
    programmingLanguage: params.programmingLanguage,
    currentAgent: 'Manager',
    currentStage: 'init',
    originalSourceHash: sourceHash,
    candidateSourceHash: sourceHash,
    findings: null,
    rootCause: null,
    candidatePatches: [],
    testEvidence: [],
    reviewDecision: null,
    attemptCount: 0,
    maxAttempts: boundedMax,
    executionLogs: [
      {
        id: `log_${crypto.randomUUID().slice(0, 8)}`,
        timestamp: startedAt,
        agent: 'Manager',
        stage: 'init',
        event: 'workflow_initialized',
        message: `Initialized workflow state machine for ${params.programmingLanguage} (maxAttempts=${boundedMax}).`,
      },
    ],
    verificationStatus: 'unverified',
    errors: [],
    cancellationStatus: { cancelled: false },
    startedAt,
    completedAt: null,
  };
}

function appendLog(
  state: WorkflowState,
  agent: AgentName,
  stage: WorkflowStage,
  event: string,
  message: string,
  extras?: { attempt?: number; durationMs?: number; metadata?: Record<string, unknown> }
): WorkflowExecutionLogEntry {
  const entry: WorkflowExecutionLogEntry = {
    id: `log_${crypto.randomUUID().slice(0, 8)}`,
    timestamp: new Date().toISOString(),
    agent,
    stage,
    event,
    message,
    ...(extras?.attempt !== undefined ? { attempt: extras.attempt } : {}),
    ...(extras?.durationMs !== undefined ? { durationMs: extras.durationMs } : {}),
    ...(extras?.metadata ? { metadata: extras.metadata } : {}),
  };
  state.executionLogs.push(entry);
  return entry;
}

function appendError(
  state: WorkflowState,
  agent: AgentName,
  stage: WorkflowStage,
  code: string,
  message: string,
  recoverable: boolean
): WorkflowErrorEntry {
  const entry: WorkflowErrorEntry = {
    timestamp: new Date().toISOString(),
    agent,
    stage,
    code,
    message,
    recoverable,
  };
  state.errors.push(entry);
  return entry;
}

function toTestResultFromEvidence(ev: TestEvidenceRecord): TestResult {
  return {
    attempted: ev.attempted,
    success: ev.success,
    unavailable: ev.unavailable,
    status: ev.status,
    verificationKind: ev.verificationKind,
    stdout: ev.stdout,
    stderr: ev.stderr,
    exitCode: ev.exitCode,
    executionTime: ev.executionTime,
    timedOut: ev.timedOut,
    attempt: ev.attempt,
    attempts: ev.attempt,
    reason: ev.reason,
    ...(ev.workflowId ? { workflowId: ev.workflowId } : {}),
    ...(ev.originalSourceHash ? { originalSourceHash: ev.originalSourceHash } : {}),
    ...(ev.candidateSourceHash ? { candidateSourceHash: ev.candidateSourceHash } : {}),
    ...(ev.executionProvider !== undefined ? { executionProvider: ev.executionProvider } : {}),
    ...(ev.trustedExecutionProvider !== undefined
      ? { trustedExecutionProvider: ev.trustedExecutionProvider }
      : {}),
    ...(ev.baselineReproduced !== undefined ? { baselineReproduced: ev.baselineReproduced } : {}),
    ...(ev.behavioralTestsPassed !== undefined
      ? { behavioralTestsPassed: ev.behavioralTestsPassed }
      : {}),
    ...(ev.regressionTestsPassed !== undefined
      ? { regressionTestsPassed: ev.regressionTestsPassed }
      : {}),
    ...(ev.totalTests !== undefined ? { totalTests: ev.totalTests } : {}),
    ...(ev.passedTests !== undefined ? { passedTests: ev.passedTests } : {}),
    ...(ev.failedTests !== undefined ? { failedTests: ev.failedTests } : {}),
    ...(ev.skippedTests !== undefined ? { skippedTests: ev.skippedTests } : {}),
    ...(ev.baselineTestDefinitionHash !== undefined
      ? { baselineTestDefinitionHash: ev.baselineTestDefinitionHash }
      : {}),
    ...(ev.candidateTestDefinitionHash !== undefined
      ? { candidateTestDefinitionHash: ev.candidateTestDefinitionHash }
      : {}),
    ...(ev.testDefinitionsConsistent !== undefined
      ? { testDefinitionsConsistent: ev.testDefinitionsConsistent }
      : {}),
    ...(ev.untrustedSentinelForged !== undefined
      ? { untrustedSentinelForged: ev.untrustedSentinelForged }
      : {}),
    ...(ev.verificationReport
      ? {
          verificationReport: ev.verificationReport,
          staticValidation: ev.verificationReport.staticValidation,
          generatedTests: ev.verificationReport.generatedTests,
          discoveredTests: ev.verificationReport.testDiscovery,
        }
      : {}),
  };
}

/**
 * Deterministic Typed Multi-Agent State Machine:
 * Manager (init) -> Analyzer -> Fixer -> Tester -> Reviewer -> Manager (decide)
 * Conditional transitions:
 * - Failed relevant test -> back to Fixer (up to maxAttempts = 3)
 * - Reviewer change request -> back to Fixer (up to maxAttempts = 3)
 * - Duplicate candidate hash -> halt loop cleanly
 * - Execution unavailable / skipped -> stop immediately as 'unverified' (never retry)
 * - Cancellation or workflow timeout -> mark cancelled / failed cleanly
 */
export async function executeWorkflowStateMachine(
  options: RunWorkflowOptions
): Promise<WorkflowExecutionOutput> {
  const startTimeMs = Date.now();
  const requestId =
    options.requestId || `wf_req_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const language = options.language || 'Python';
  const testExecution = options.testExecution !== false;
  const maxAttempts = Math.min(3, Math.max(1, Math.floor(options.maxAttempts ?? 3)));
  const workflowTimeoutMs =
    typeof options.timeoutMs === 'number' && options.timeoutMs > 0 ? options.timeoutMs : undefined;

  const state = createInitialWorkflowState({
    requestId,
    userId: options.userId,
    repositoryId: options.repositoryId,
    programmingLanguage: language,
    originalCode: options.code,
    maxAttempts,
  });

  const toolsUsed = new Set<string>();
  const seenCandidateHashes = new Set<string>();
  const initialTs = nowTimeStr();

  const timeline: AgentStep[] = [
    { id: '1', agent: 'Manager', status: 'Working', timestamp: initialTs, summary: 'Orchestrating workflow' },
    { id: '2', agent: 'Analyzer', status: 'Waiting', timestamp: initialTs, summary: 'Awaiting dispatch' },
    { id: '3', agent: 'Fixer', status: 'Waiting', timestamp: initialTs, summary: 'Awaiting analysis' },
    { id: '4', agent: 'Tester', status: 'Waiting', timestamp: initialTs, summary: 'Awaiting fix' },
    { id: '5', agent: 'Reviewer', status: 'Waiting', timestamp: initialTs, summary: 'Awaiting test results' },
  ];

  // Combined internal AbortController for caller abort + workflow timeout
  const workflowAbort = new AbortController();
  let timedOutReason: string | undefined;
  let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
  let onExternalAbort: (() => void) | undefined;

  if (options.signal) {
    if (options.signal.aborted) {
      workflowAbort.abort();
    } else {
      onExternalAbort = () => workflowAbort.abort();
      options.signal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  if (workflowTimeoutMs) {
    timeoutTimer = setTimeout(() => {
      timedOutReason = `Workflow timed out after ${workflowTimeoutMs}ms.`;
      workflowAbort.abort();
    }, workflowTimeoutMs);
  }

  const snapshotState = (): WorkflowState => JSON.parse(JSON.stringify(state));

  const notifyState = () => {
    options.onStateChange?.(snapshotState());
  };

  const updateAgent = (
    agentName: AgentName,
    status: AgentStep['status'],
    summary?: string,
    details?: string,
    cycle?: number
  ) => {
    const item = timeline.find((t) => t.agent === agentName);
    if (item) {
      item.status = status;
      item.timestamp = nowTimeStr();
      if (summary) item.summary = summary;
      if (details) item.details = details;
      if (cycle !== undefined) item.cycle = cycle;
      options.onProgress?.({
        step: { ...item },
        timeline: timeline.map((t) => ({ ...t })),
        mcpActivity: mcpClient.getActivityLog({ requestId }),
        workflowState: snapshotState(),
      });
    }
  };

  const persistIfAuthenticated = () => {
    if (options.persistState !== false && state.userId) {
      try {
        db.saveWorkflowState(state);
      } catch {
        // Non-fatal persistence notice when running isolated unit tests without writable DB
      }
    }
  };

  const markCancelledAndMaybeThrow = (byAgent: AgentName, reason: string, isTimeout: boolean) => {
    const completedAt = new Date().toISOString();
    state.cancellationStatus = {
      cancelled: !isTimeout,
      reason,
      cancelledAt: completedAt,
      cancelledByAgent: byAgent,
    };
    state.currentAgent = byAgent;
    state.currentStage = isTimeout ? 'failed' : 'cancelled';
    state.verificationStatus = isTimeout ? 'failed' : 'cancelled';
    state.completedAt = completedAt;

    appendError(
      state,
      byAgent,
      state.currentStage,
      isTimeout ? 'WORKFLOW_TIMEOUT' : 'WORKFLOW_CANCELLED',
      reason,
      false
    );
    appendLog(
      state,
      byAgent,
      state.currentStage,
      isTimeout ? 'workflow_timed_out' : 'workflow_cancelled',
      reason,
      { attempt: state.attemptCount }
    );
    updateAgent(byAgent, 'Failed', reason, undefined, state.attemptCount || undefined);
    notifyState();
    persistIfAuthenticated();

    if (options.throwOnAbort !== false && !isTimeout) {
      throw createAbortError(reason, snapshotState());
    }
  };

  const checkSignalOrTimeout = (currentAgent: AgentName): boolean => {
    if (workflowAbort.signal.aborted || options.signal?.aborted) {
      const reason = timedOutReason || 'Debugging workflow cancelled by client.';
      markCancelledAndMaybeThrow(currentAgent, reason, Boolean(timedOutReason));
      return true;
    }
    return false;
  };

  let latestFix: FixResult = {
    correctedCode: options.code,
    changes: [],
    explanation: '',
  };
  let latestTest: TestResult = {
    attempted: false,
    success: false,
    status: 'skipped',
    verificationKind: 'none',
    stdout: '',
    stderr: '',
    attempt: 0,
  };
  let duplicateCandidateDetected = false;

  try {
    notifyState();

    // Main Finite State Machine Loop with hard infinite-loop guard
    const maxTransitions = maxAttempts * 6 + 6;
    let transitions = 0;

    while (
      state.currentStage !== 'completed' &&
      state.currentStage !== 'cancelled' &&
      state.currentStage !== 'failed'
    ) {
      if (++transitions > maxTransitions) {
        const msg = `Infinite loop guard triggered after ${transitions} workflow transitions.`;
        appendError(state, 'Manager', state.currentStage, 'LOOP_GUARD_EXCEEDED', msg, false);
        appendLog(state, 'Manager', 'failed', 'loop_guard_triggered', msg);
        state.currentAgent = 'Manager';
        state.currentStage = 'failed';
        state.verificationStatus = 'failed';
        state.completedAt = new Date().toISOString();
        break;
      }

      if (checkSignalOrTimeout(state.currentAgent)) {
        break;
      }

      switch (state.currentStage) {
        case 'init': {
          state.currentAgent = 'Manager';
          updateAgent('Manager', 'Working', 'Dispatched code to Analyzer Agent');
          appendLog(state, 'Manager', 'init', 'dispatch_analyzer', 'Manager transitioning workflow to Analyzer.');
          state.currentAgent = 'Analyzer';
          state.currentStage = 'analyze';
          notifyState();
          break;
        }

        case 'analyze': {
          const t0 = Date.now();
          updateAgent('Analyzer', 'Working', 'Analyzing syntax, types, logic, and edge cases');
          appendLog(state, 'Analyzer', 'analyze', 'analyzer_started', `Analyzing ${language} source code.`);

          let analysis: AnalysisResult;
          try {
            if (options.specialists?.analyze) {
              analysis = await options.specialists.analyze(snapshotState(), {
                ai: options.ai,
                code: options.code,
                description: options.description,
                toolsUsed,
                signal: workflowAbort.signal,
              });
            } else {
              analysis = await runAnalyzerAgent(
                options.ai,
                language,
                options.code,
                options.description,
                false,
                toolsUsed,
                { requestId, userId: options.userId, signal: workflowAbort.signal }
              );
            }
          } catch (err: any) {
            if (err?.name === 'AbortError' || workflowAbort.signal.aborted) {
              markCancelledAndMaybeThrow(
                'Analyzer',
                timedOutReason || err?.message || 'Analyzer aborted by caller.',
                Boolean(timedOutReason)
              );
              break;
            }
            appendError(state, 'Analyzer', 'analyze', 'ANALYZER_FALLBACK', err?.message || 'Analyzer error', true);
            const fallback = StaticAnalyzerFallback.analyze(language, options.code, options.description);
            analysis = fallback.analysis
              ? {
                  ...fallback.analysis,
                  uncertainty: fallback.analysis.uncertainty || 'Deterministic AST/static fallback analysis.',
                }
              : {
                  status: fallback.status,
                  summary: fallback.summary,
                  errorTypes: fallback.errorTypes,
                  problems: fallback.problems.map((p) => ({
                    title: p.title,
                    description: p.description,
                    severity: p.severity,
                    line: p.line ?? null,
                  })),
                  recommendations: [fallback.learningTip],
                  language,
                  analysisMode: fallback.analysisMode || 'static_heuristic',
                  structuredFindings: fallback.structuredFindings || [],
                  uncertainty: 'Deterministic AST/static fallback analysis.',
                };
          }

          if (checkSignalOrTimeout('Analyzer')) break;

          state.findings = analysis;
          state.rootCause = deriveRootCauseFromAnalysis(analysis);

          const problemCount = analysis.problems.length;
          updateAgent(
            'Analyzer',
            'Completed',
            `Identified ${problemCount} issue${problemCount === 1 ? '' : 's'} (${analysis.errorTypes.join(', ') || 'No known pattern'})`,
            analysis.summary
          );
          appendLog(state, 'Analyzer', 'analyze', 'analyzer_completed', analysis.summary, {
            durationMs: Date.now() - t0,
            metadata: { problemsCount: problemCount, status: analysis.status },
          });

          state.currentAgent = 'Fixer';
          state.currentStage = 'fix';
          notifyState();
          break;
        }

        case 'fix': {
          const nextAttempt = state.attemptCount + 1;
          if (nextAttempt > state.maxAttempts) {
            state.currentAgent = 'Manager';
            state.currentStage = 'manager_decide';
            break;
          }

          const t0 = Date.now();
          state.attemptCount = nextAttempt;
          updateAgent(
            'Fixer',
            'Working',
            nextAttempt === 1 ? 'Proposing minimal candidate fix' : `Refining candidate (Cycle ${nextAttempt})`,
            undefined,
            nextAttempt
          );
          appendLog(state, 'Fixer', 'fix', 'fixer_started', `Generating candidate patch attempt ${nextAttempt}.`, {
            attempt: nextAttempt,
          });

          const previousEvidence =
            state.testEvidence.length > 0 ? state.testEvidence[state.testEvidence.length - 1] : undefined;
          const previousTest = previousEvidence ? toTestResultFromEvidence(previousEvidence) : undefined;
          const previousReview = state.reviewDecision ?? undefined;
          const findings = state.findings!;

          let fixResult: FixResult;
          try {
            if (options.specialists?.fix) {
              fixResult = await options.specialists.fix(snapshotState(), {
                ai: options.ai,
                originalCode: options.code,
                analysis: findings,
                previousTest,
                previousReview,
                toolsUsed,
                signal: workflowAbort.signal,
              });
            } else {
              fixResult = await runFixerAgent(
                options.ai,
                language,
                options.code,
                findings,
                previousTest,
                previousReview,
                toolsUsed,
                {
                  requestId,
                  userId: options.userId,
                  workflowId: state.workflowId,
                  description: options.description,
                  signal: workflowAbort.signal,
                  attempt: nextAttempt,
                  maxAttempts: state.maxAttempts,
                  previousCandidateCode:
                    latestFix.correctedCode !== options.code ? latestFix.correctedCode : undefined,
                  previousCandidateHashes: Array.from(seenCandidateHashes),
                }
              );
            }
          } catch (err: any) {
            if (err?.name === 'AbortError' || workflowAbort.signal.aborted) {
              markCancelledAndMaybeThrow(
                'Fixer',
                timedOutReason || err?.message || 'Fixer aborted by caller.',
                Boolean(timedOutReason)
              );
              break;
            }
            appendError(state, 'Fixer', 'fix', 'FIXER_ERROR', err?.message || 'Fixer execution failed', true);
            fixResult = {
              correctedCode: options.code,
              changes: [],
              explanation: 'Fixer encountered an error and kept original code intact.',
            };
          }

          if (checkSignalOrTimeout('Fixer')) break;

          const candidateHash = hashWorkflowSource(fixResult.correctedCode);
          const isDuplicateCandidate = seenCandidateHashes.has(candidateHash);

          const patchRecord: CandidatePatchRecord = {
            attempt: nextAttempt,
            candidateSourceHash: candidateHash,
            correctedCode: fixResult.correctedCode,
            changes: [...fixResult.changes],
            explanation: fixResult.explanation,
            deduplicated: isDuplicateCandidate,
            createdAt: new Date().toISOString(),
            ...(fixResult.candidatePatch ? { candidatePatch: fixResult.candidatePatch } : {}),
          };
          state.candidatePatches.push(patchRecord);

          if (fixResult.candidatePatch?.validationStatus === 'rejected') {
            appendLog(
              state,
              'Fixer',
              'fix',
              'candidate_validation_rejected',
              `Candidate failed validation: ${fixResult.candidatePatch.validationReasons.join('; ')}`,
              { attempt: nextAttempt }
            );
          }

          if (isDuplicateCandidate) {
            duplicateCandidateDetected = true;
            const dupMsg = `Candidate produced on attempt ${nextAttempt} matches prior candidate hash (${candidateHash.slice(0, 12)}); halting duplicate retry loop.`;
            appendError(state, 'Fixer', 'fix', 'DUPLICATE_CANDIDATE', dupMsg, false);
            appendLog(state, 'Fixer', 'fix', 'candidate_deduplicated', dupMsg, {
              attempt: nextAttempt,
              durationMs: Date.now() - t0,
              metadata: { candidateSourceHash: candidateHash },
            });
            updateAgent('Fixer', 'Completed', 'Duplicate candidate prevented', dupMsg, nextAttempt);

            // Preserve prior failure reason on reviewDecision and stop retries via Manager
            if (state.reviewDecision) {
              state.reviewDecision = {
                ...state.reviewDecision,
                approved: false,
                changeRequested: false,
                remainingIssues: Array.from(
                  new Set([...state.reviewDecision.remainingIssues, dupMsg])
                ),
              };
            } else {
              state.reviewDecision = {
                approved: false,
                changeRequested: false,
                disposition: 'rejected',
                verificationStatus: 'no_candidate',
                summary: dupMsg,
                remainingIssues: [dupMsg],
                recommendations: ['Provide an explicit fix or inspect failing assertions manually.'],
              };
            }

            state.currentAgent = 'Manager';
            state.currentStage = 'manager_decide';
            notifyState();
            break;
          }

          seenCandidateHashes.add(candidateHash);
          state.candidateSourceHash = candidateHash;
          latestFix = fixResult;

          updateAgent(
            'Fixer',
            'Completed',
            fixResult.changes.length > 0
              ? `Proposed candidate (${fixResult.changes.length} change${fixResult.changes.length === 1 ? '' : 's'})`
              : 'Left source unchanged',
            fixResult.explanation,
            nextAttempt
          );
          appendLog(
            state,
            'Fixer',
            'fix',
            'fixer_completed',
            fixResult.explanation || 'Candidate patch recorded.',
            {
              attempt: nextAttempt,
              durationMs: Date.now() - t0,
              metadata: { candidateSourceHash: candidateHash, changesCount: fixResult.changes.length },
            }
          );

          state.currentAgent = 'Tester';
          state.currentStage = 'test';
          notifyState();
          break;
        }

        case 'test': {
          const attempt = state.attemptCount;
          const t0 = Date.now();
          const priorAttemptHashes = state.candidatePatches
            .slice(0, Math.max(0, state.candidatePatches.length - 1))
            .map((p) => p.candidateSourceHash);
          let testResult: TestResult;

          if (testExecution) {
            updateAgent('Tester', 'Working', `Running static & sandbox verification (Cycle ${attempt})`, undefined, attempt);
            appendLog(state, 'Tester', 'test', 'tester_started', `Executing candidate verification (attempt ${attempt}).`, {
              attempt,
            });
            try {
              if (options.specialists?.test) {
                testResult = await options.specialists.test(snapshotState(), {
                  candidateCode: latestFix.correctedCode,
                  attempt,
                  toolsUsed,
                  signal: workflowAbort.signal,
                });
              } else {
                testResult = await runTesterAgent(
                  latestFix.correctedCode,
                  language,
                  attempt,
                  toolsUsed,
                  { requestId, userId: options.userId, signal: workflowAbort.signal },
                  {
                    originalCode: options.code,
                    workflowId: state.workflowId,
                    analysis: state.findings || undefined,
                    fix: latestFix,
                    description: options.description,
                    testExecution: true,
                    priorAttemptHashes,
                  }
                );
              }
            } catch (err: any) {
              if (err?.name === 'AbortError' || workflowAbort.signal.aborted) {
                markCancelledAndMaybeThrow(
                  'Tester',
                  timedOutReason || err?.message || 'Tester aborted by caller.',
                  Boolean(timedOutReason)
                );
                break;
              }
              appendError(state, 'Tester', 'test', 'TESTER_ERROR', err?.message || 'Test execution error', true);
              testResult = {
                attempted: false,
                success: false,
                unavailable: true,
                status: 'unavailable',
                verificationKind: 'none',
                stdout: '',
                stderr: err?.message || String(err),
                attempt,
                attempts: attempt,
                reason: err?.message || 'Test execution error',
              };
            }

            if (checkSignalOrTimeout('Tester')) break;

            const staticFailNote =
              testResult.staticValidation && !testResult.staticValidation.passed
                ? ' (Static validation failed)'
                : '';
            const statusLabel = testResult.unavailable
              ? `Static checked • Execution unavailable${staticFailNote}`
              : !testResult.attempted
              ? `Skipped (${testResult.reason || 'Unsupported language'})${staticFailNote}`
              : testResult.success
              ? testResult.verificationKind === 'assertion'
                ? 'Behavioral & regression assertions executed'
                : 'Smoke execution passed (exit 0 • unverified without assertions)'
              : testResult.timedOut
              ? 'Verification timed out'
              : `Verification failed (exit ${testResult.exitCode ?? 1})`;

            updateAgent(
              'Tester',
              (testResult.attempted && !testResult.success) || (testResult.staticValidation?.passed === false && latestFix.correctedCode.trim() !== options.code.trim())
                ? 'Failed'
                : 'Completed',
              statusLabel,
              testResult.stdout || testResult.stderr || testResult.staticValidation?.summary || testResult.reason,
              attempt
            );
          } else {
            if (options.specialists?.test) {
              testResult = {
                attempted: false,
                success: false,
                unavailable: false,
                status: 'skipped',
                verificationKind: 'none',
                stdout: '',
                stderr: '',
                attempt,
                attempts: attempt,
                reason: 'Runtime execution skipped (static mode selected)',
              };
            } else {
              testResult = await runTesterAgent(
                latestFix.correctedCode,
                language,
                attempt,
                toolsUsed,
                { requestId, userId: options.userId, signal: workflowAbort.signal },
                {
                  originalCode: options.code,
                  workflowId: state.workflowId,
                  analysis: state.findings || undefined,
                  fix: latestFix,
                  description: options.description,
                  testExecution: false,
                  priorAttemptHashes,
                }
              );
            }
            const genCount = testResult.generatedTests
              ? testResult.generatedTests.regressionTests.length + testResult.generatedTests.edgeCaseTests.length
              : 0;
            updateAgent(
              'Tester',
              testResult.staticValidation?.passed === false && latestFix.correctedCode.trim() !== options.code.trim()
                ? 'Failed'
                : 'Completed',
              `Static validated • ${genCount} tests drafted (runtime skipped)`,
              testResult.staticValidation?.summary || testResult.reason,
              attempt
            );
          }

          latestTest = testResult;
          const generatedTestCount = testResult.generatedTests
            ? testResult.generatedTests.regressionTests.length + testResult.generatedTests.edgeCaseTests.length
            : 0;
          const discoveredTestCount = testResult.discoveredTests
            ? testResult.discoveredTests.discoveredFiles.length + testResult.discoveredTests.inlineAssertionCount
            : 0;
          const rt = testResult.verificationReport?.runtimeExecution;

          const evidenceRecord: TestEvidenceRecord = {
            attempt,
            workflowId:
              testResult.workflowId ??
              testResult.verificationReport?.workflowId ??
              state.workflowId,
            originalSourceHash:
              testResult.originalSourceHash ??
              testResult.verificationReport?.originalSourceHash ??
              state.originalSourceHash,
            candidateSourceHash:
              testResult.candidateSourceHash ??
              testResult.verificationReport?.candidateSourceHash ??
              state.candidateSourceHash,
            attempted: Boolean(testResult.attempted),
            success: Boolean(testResult.success),
            unavailable: Boolean(testResult.unavailable),
            status: testResult.status || (testResult.unavailable ? 'unavailable' : testResult.attempted ? (testResult.success ? 'passed' : 'failed') : 'skipped'),
            verificationKind: testResult.verificationKind || (testResult.attempted ? 'smoke' : 'none'),
            stdout: testResult.stdout || '',
            stderr: testResult.stderr || '',
            exitCode: testResult.exitCode,
            executionTime: testResult.executionTime,
            timedOut: Boolean(testResult.timedOut),
            reason: testResult.reason,
            timestamp: new Date().toISOString(),
            ...(testResult.staticValidation ? { staticValidationPassed: testResult.staticValidation.passed } : {}),
            generatedTestCount,
            discoveredTestCount,
            executionProvider: testResult.executionProvider ?? rt?.executionProvider,
            trustedExecutionProvider:
              testResult.trustedExecutionProvider ?? rt?.trustedExecutionProvider,
            baselineReproduced: testResult.baselineReproduced ?? rt?.baselineReproduced,
            behavioralTestsPassed: testResult.behavioralTestsPassed ?? rt?.assertionSuitePassed,
            regressionTestsPassed: testResult.regressionTestsPassed ?? rt?.regressionTestsPassed,
            totalTests: testResult.totalTests ?? rt?.totalTests ?? null,
            passedTests: testResult.passedTests ?? rt?.passedTests ?? null,
            failedTests: testResult.failedTests ?? rt?.failedTests ?? null,
            skippedTests: testResult.skippedTests ?? rt?.skippedTests ?? null,
            baselineTestDefinitionHash:
              testResult.baselineTestDefinitionHash ?? rt?.baselineTestDefinitionHash,
            candidateTestDefinitionHash:
              testResult.candidateTestDefinitionHash ?? rt?.candidateTestDefinitionHash,
            testDefinitionsConsistent:
              testResult.testDefinitionsConsistent ?? rt?.testDefinitionsConsistent,
            untrustedSentinelForged:
              testResult.untrustedSentinelForged ?? rt?.untrustedSentinelForged,
            ...(testResult.verificationReport ? { verificationReport: testResult.verificationReport } : {}),
          };
          state.testEvidence.push(evidenceRecord);

          appendLog(
            state,
            'Tester',
            'test',
            'tester_completed',
            `Test status=${evidenceRecord.status}, attempted=${evidenceRecord.attempted}, success=${evidenceRecord.success}, staticPassed=${testResult.staticValidation?.passed ?? 'n/a'}.`,
            {
              attempt,
              durationMs: Date.now() - t0,
              metadata: {
                attempted: evidenceRecord.attempted,
                success: evidenceRecord.success,
                unavailable: evidenceRecord.unavailable,
                exitCode: evidenceRecord.exitCode,
                staticValidationPassed: testResult.staticValidation?.passed,
                generatedTestCount,
              },
            }
          );

          state.currentAgent = 'Reviewer';
          state.currentStage = 'review';
          notifyState();
          break;
        }

        case 'review': {
          const attempt = state.attemptCount;
          const t0 = Date.now();
          updateAgent('Reviewer', 'Working', `Evaluating evidence & candidate (Cycle ${attempt})`, undefined, attempt);
          appendLog(state, 'Reviewer', 'review', 'reviewer_started', `Auditing attempt ${attempt} candidate.`, {
            attempt,
          });

          const findings = state.findings!;
          let reviewResult: ReviewResult;
          try {
            if (options.specialists?.review) {
              reviewResult = await options.specialists.review(snapshotState(), {
                ai: options.ai,
                originalCode: options.code,
                analysis: findings,
                fix: latestFix,
                test: latestTest,
                signal: workflowAbort.signal,
              });
            } else {
                reviewResult = await runReviewerAgent(
                  options.ai,
                  language,
                  options.code,
                  findings,
                  latestFix,
                  latestTest,
                  {
                    requestId,
                    userId: options.userId,
                    signal: workflowAbort.signal,
                    workflowId: state.workflowId,
                  }
                );
              }
            } catch (err: any) {
              if (err?.name === 'AbortError' || workflowAbort.signal.aborted) {
                markCancelledAndMaybeThrow(
                  'Reviewer',
                  timedOutReason || err?.message || 'Reviewer aborted by caller.',
                  Boolean(timedOutReason)
                );
                break;
              }
              appendError(state, 'Reviewer', 'review', 'REVIEWER_FALLBACK', err?.message || 'Reviewer error', true);
              reviewResult = evaluateCandidateReview(options.code, findings, latestFix, latestTest, language, {
                expectedWorkflowId: state.workflowId,
                expectedCandidateHash: state.candidateSourceHash,
              });
            }

            if (checkSignalOrTimeout('Reviewer')) break;

            // Ensure strict verification gate invariants are ALWAYS honored even with custom review specialist or AI review
            const policyGate = evaluateCandidateReview(
              options.code,
              findings,
              latestFix,
              latestTest,
              language,
              {
                expectedWorkflowId: state.workflowId,
                expectedCandidateHash: state.candidateSourceHash,
              }
            );
            const effectiveApproved = Boolean(reviewResult.approved && policyGate.approved);
            const reviewerExplicitReject =
              !effectiveApproved &&
              reviewResult.disposition === 'rejected' &&
              Boolean(reviewResult.changeRequested);

            const effectiveDisposition: ReviewResult['disposition'] = effectiveApproved
              ? 'approved'
              : reviewerExplicitReject
              ? 'rejected'
              : policyGate.disposition || 'unverified';
            const effectiveChangeRequested =
              !effectiveApproved &&
              effectiveDisposition === 'rejected' &&
              Boolean(reviewResult.changeRequested ?? policyGate.changeRequested);

            const normalizedReview: ReviewResult = {
              ...reviewResult,
              approved: effectiveApproved,
              changeRequested: effectiveChangeRequested,
              disposition: effectiveDisposition,
              verificationStatus: effectiveApproved
                ? 'verified'
                : policyGate.verificationStatus || reviewResult.verificationStatus || 'unverified',
              verificationClassification: policyGate.verificationClassification,
              failedVerificationRequirements: policyGate.failedVerificationRequirements,
              summary: effectiveApproved
                ? reviewResult.summary
                : reviewerExplicitReject
                ? reviewResult.summary
                : policyGate.summary,
              auditChecklist: reviewResult.auditChecklist || policyGate.auditChecklist,
              independentAssessment: reviewResult.independentAssessment || policyGate.independentAssessment,
              riskLevel: effectiveApproved ? (reviewResult.riskLevel || policyGate.riskLevel) : policyGate.riskLevel,
              diffSummary: reviewResult.diffSummary || policyGate.diffSummary,
            };

            state.reviewDecision = normalizedReview;

            const reviewerBadge = normalizedReview.approved
              ? 'Candidate APPROVED (Behavioral & Regression Verified)'
              : normalizedReview.disposition === 'insufficient_evidence'
              ? 'Insufficient Verification Evidence (UNVERIFIED)'
              : normalizedReview.disposition === 'unverified'
              ? 'Candidate UNVERIFIED'
              : `Candidate REJECTED (Cycle ${attempt})`;

            updateAgent(
              'Reviewer',
              normalizedReview.approved ||
                normalizedReview.disposition === 'unverified' ||
                normalizedReview.disposition === 'insufficient_evidence'
                ? 'Completed'
                : attempt < state.maxAttempts && !duplicateCandidateDetected
                ? 'Working'
                : 'Failed',
              reviewerBadge,
              normalizedReview.summary,
              attempt
            );
            appendLog(state, 'Reviewer', 'review', 'reviewer_completed', normalizedReview.summary, {
              attempt,
              durationMs: Date.now() - t0,
              metadata: {
                approved: normalizedReview.approved,
                disposition: normalizedReview.disposition,
                changeRequested: normalizedReview.changeRequested,
                verificationStatus: normalizedReview.verificationStatus,
                classification: normalizedReview.verificationClassification,
              },
            });

            state.currentAgent = 'Manager';
            state.currentStage = 'manager_decide';
            notifyState();
            break;
          }

        case 'manager_decide': {
          const decision = state.reviewDecision;
          const latestEvidence =
            state.testEvidence.length > 0 ? state.testEvidence[state.testEvidence.length - 1] : undefined;

          const latestRt = latestEvidence?.verificationReport?.runtimeExecution;
          const hasActionableDefect = Boolean(
            state.findings?.status === 'error_found' &&
              state.findings.problems.some((p) => p.severity === 'high' || p.severity === 'medium')
          );
          const candidateUnchanged =
            latestFix.correctedCode.trim() === options.code.trim();
          const noCandidate = Boolean(
            latestFix.correctedCode.trim().length === 0 ||
              (hasActionableDefect && candidateUnchanged) ||
              decision?.verificationStatus === 'no_candidate'
          );

          const centralDecision = evaluateVerificationDecision({
            noCandidate,
            hasValidNonEmptyCandidate:
              latestFix.correctedCode.trim().length > 0 &&
              (!hasActionableDefect || !candidateUnchanged) &&
              latestEvidence?.staticValidationPassed !== false,
            staticValidationPassed: latestEvidence?.staticValidationPassed ?? true,
            candidateModified: !candidateUnchanged,
            originalSourceHash: latestEvidence?.originalSourceHash ?? state.originalSourceHash,
            expectedOriginalSourceHash: state.originalSourceHash,
            candidateSourceHash: latestEvidence?.candidateSourceHash ?? state.candidateSourceHash,
            expectedCandidateSourceHash: state.candidateSourceHash,
            workflowId: latestEvidence?.workflowId,
            expectedWorkflowId: state.workflowId,
            executionAttempted: Boolean(latestEvidence?.attempted),
            executionUnavailable: Boolean(latestEvidence?.unavailable),
            executionProvider:
              latestEvidence?.executionProvider ?? latestRt?.executionProvider,
            trustedExecutionProvider:
              latestEvidence?.trustedExecutionProvider ?? latestRt?.trustedExecutionProvider,
            baselineReproduced: Boolean(
              latestEvidence?.baselineReproduced ?? latestRt?.baselineReproduced
            ),
            candidateRuntimeSuccess: Boolean(latestEvidence?.success),
            verificationKind: latestEvidence?.verificationKind ?? latestRt?.verificationKind ?? 'none',
            behavioralTestsPassed: Boolean(
              latestEvidence?.behavioralTestsPassed ?? latestRt?.assertionSuitePassed
            ),
            regressionTestsPassed: Boolean(
              latestEvidence?.regressionTestsPassed ?? latestRt?.regressionTestsPassed
            ),
            totalTests: latestEvidence?.totalTests ?? latestRt?.totalTests ?? null,
            passedTests: latestEvidence?.passedTests ?? latestRt?.passedTests ?? null,
            failedTests: latestEvidence?.failedTests ?? latestRt?.failedTests ?? null,
            skippedTests: latestEvidence?.skippedTests ?? latestRt?.skippedTests ?? null,
            regressionsDetected:
              latestEvidence?.failedTests ?? latestRt?.failedTests ?? 0,
            baselineTestDefinitionHash:
              latestEvidence?.baselineTestDefinitionHash ?? latestRt?.baselineTestDefinitionHash,
            candidateTestDefinitionHash:
              latestEvidence?.candidateTestDefinitionHash ?? latestRt?.candidateTestDefinitionHash,
            testDefinitionsConsistent:
              latestEvidence?.testDefinitionsConsistent ?? latestRt?.testDefinitionsConsistent,
            untrustedSentinelForged: Boolean(
              latestEvidence?.untrustedSentinelForged ?? latestRt?.untrustedSentinelForged
            ),
            requireReviewerApproval: true,
            reviewerApproved: Boolean(decision?.approved),
            reviewerRejected: decision?.disposition === 'rejected',
          });

          // 1. Strictly verified only when central policy approves all invariants
          if (centralDecision.eligibleForVerified && centralDecision.verificationStatus === 'verified') {
            state.verificationStatus = 'verified';
            state.currentStage = 'completed';
            state.completedAt = new Date().toISOString();
            appendLog(state, 'Manager', 'completed', 'workflow_verified', 'Manager confirmed strict verification and reviewer signoff.', {
              attempt: state.attemptCount,
            });
            break;
          }

          // 2. Execution unavailable or skipped -> return unverified immediately UNLESS static validation failed on a modified candidate
          const canRetryStaticFailure = Boolean(
            decision?.changeRequested &&
              decision?.disposition === 'rejected' &&
              latestEvidence?.staticValidationPassed === false &&
              !duplicateCandidateDetected &&
              state.attemptCount < state.maxAttempts
          );
          if ((!latestEvidence || latestEvidence.unavailable || !latestEvidence.attempted) && !canRetryStaticFailure) {
            state.verificationStatus = centralDecision.verificationStatus;
            state.currentStage = 'completed';
            state.completedAt = new Date().toISOString();
            appendLog(
              state,
              'Manager',
              'completed',
              'workflow_unverified',
              centralDecision.reason || 'Verification execution unavailable or skipped; returning unverified result.',
              { attempt: state.attemptCount }
            );
            break;
          }

          // 3. Duplicate candidate halted retries
          if (duplicateCandidateDetected) {
            state.verificationStatus =
              centralDecision.verificationStatus === 'failed' || (latestEvidence?.attempted && !latestEvidence?.success)
                ? 'failed'
                : noCandidate
                ? 'no_candidate'
                : centralDecision.verificationStatus;
            state.currentStage = 'completed';
            state.completedAt = new Date().toISOString();
            appendLog(
              state,
              'Manager',
              'completed',
              'workflow_halted_duplicate',
              'Workflow halted after duplicate candidate detection.',
              { attempt: state.attemptCount }
            );
            break;
          }

          // 4. Retry budget exhausted
          const testFailed = Boolean(
            latestEvidence?.attempted &&
              (!latestEvidence?.success ||
                (typeof latestEvidence?.failedTests === 'number' && latestEvidence.failedTests > 0))
          );
          const changeRequested = Boolean(decision?.changeRequested || decision?.disposition === 'rejected');

          if (state.attemptCount >= state.maxAttempts) {
            state.verificationStatus = testFailed || latestEvidence?.staticValidationPassed === false
              ? 'failed'
              : centralDecision.verificationStatus;
            state.currentStage = 'completed';
            state.completedAt = new Date().toISOString();
            appendLog(
              state,
              'Manager',
              'completed',
              'workflow_max_attempts_reached',
              `Stopped after reaching maxAttempts=${state.maxAttempts} (status=${state.verificationStatus}).`,
              { attempt: state.attemptCount }
            );
            break;
          }

          // 5. Failed relevant test or Reviewer rejection/change request -> return to Fixer with evidence
          if (testFailed || changeRequested) {
            const transitionReason = testFailed
              ? `Tests failed on attempt ${state.attemptCount}; returning evidence to Fixer for cycle ${state.attemptCount + 1}.`
              : `Reviewer requested changes on attempt ${state.attemptCount}; returning feedback to Fixer for cycle ${state.attemptCount + 1}.`;

            updateAgent('Manager', 'Working', transitionReason, undefined, state.attemptCount + 1);
            appendLog(state, 'Manager', 'manager_decide', 'transition_to_fixer', transitionReason, {
              attempt: state.attemptCount,
            });
            state.currentAgent = 'Fixer';
            state.currentStage = 'fix';
            notifyState();
            break;
          }

          // 6. Smoke execution or incomplete behavioral/hash/count/provider evidence without test failure -> unverified
          state.verificationStatus = centralDecision.verificationStatus;
          state.currentStage = 'completed';
          state.completedAt = new Date().toISOString();
          appendLog(
            state,
            'Manager',
            'completed',
            'workflow_unverified_insufficient_evidence',
            centralDecision.reason || 'Runtime execution lacked full behavioral/regression verification; marked unverified.',
            { attempt: state.attemptCount }
          );
          break;
        }
      }
    }

    if (!state.completedAt) {
      state.completedAt = new Date().toISOString();
    }

    if (!state.cancellationStatus.cancelled && state.currentStage !== 'failed') {
      updateAgent(
        'Manager',
        'Completed',
        `Workflow finished (${state.attemptCount} cycle${state.attemptCount === 1 ? '' : 's'})`,
        state.reviewDecision?.summary
      );
    }

    notifyState();
    persistIfAuthenticated();

    const analysis: AnalysisResult = state.findings || {
      status: 'warning',
      summary: 'Analysis did not complete.',
      errorTypes: [],
      problems: [],
      recommendations: [],
    };
    const review: ReviewResult = state.reviewDecision || {
      approved: false,
      changeRequested: false,
      disposition: state.verificationStatus === 'cancelled' ? 'rejected' : 'unverified',
      verificationStatus: state.verificationStatus,
      summary: state.cancellationStatus.reason || 'Workflow ended before reviewer decision.',
      remainingIssues: [],
      recommendations: [],
    };
    const learningTip =
      analysis.recommendations[0] ||
      review.recommendations[0] ||
      'Add targeted assertion tests covering normal and boundary inputs.';

    const finalStateSnapshot = snapshotState();

    const result: DebuggingResult = {
      language,
      status: (analysis.status as any) || 'error_found',
      verificationStatus: state.verificationStatus,
      summary: `${analysis.summary} ${review.summary}`.trim(),
      errorTypes: analysis.errorTypes,
      problems: analysis.problems,
      correctedCode: latestFix.correctedCode,
      changes: latestFix.changes,
      execution: {
        attempted: latestTest.attempted,
        success: latestTest.success,
        unavailable: latestTest.unavailable,
        status: latestTest.status,
        verificationKind: latestTest.verificationKind,
        stdout: latestTest.stdout,
        stderr: latestTest.stderr,
        exitCode: latestTest.exitCode,
        executionTime: latestTest.executionTime,
        attempts: state.attemptCount || 1,
        reason: latestTest.reason,
        history: state.candidatePatches.map((patch) => {
          const ev = state.testEvidence.find((t) => t.attempt === patch.attempt);
          return {
            attempt: patch.attempt,
            code: patch.correctedCode,
            stdout: ev?.stdout || '',
            stderr: ev?.stderr || '',
            exitCode: ev?.exitCode,
            success: Boolean(ev?.success),
            executionTime: ev?.executionTime,
          };
        }),
      },
      example: {
        input: `Original ${language} snippet`,
        expectedOutput:
          state.verificationStatus === 'verified' && latestTest.attempted && latestTest.success
            ? latestTest.stdout || 'Behavioral and regression assertions verified.'
            : latestTest.attempted && latestTest.success
            ? 'Smoke execution completed with exit code 0 (behavioral verification remains unverified).'
            : 'Execution did not pass or was not run; see verification status.',
      },
      learningTip,
      elapsedMs: Date.now() - startTimeMs,
      analysisMode: analysis.analysisMode || 'static_ast',
      structuredFindings: analysis.structuredFindings || [],
      candidatePatch: latestFix.candidatePatch,
      ...(latestTest.verificationReport ? { verificationReport: latestTest.verificationReport } : {}),
      analysis,
      fix: latestFix,
      test: latestTest,
      review,
      attempts: state.attemptCount || 1,
      agentTimeline: timeline,
      mcpActivity: mcpClient.getActivityLog({ requestId }),
      mcpToolsUsed: Array.from(toolsUsed),
      mcpStatus: 'Connected',
      workflowId: state.workflowId,
      workflowState: finalStateSnapshot,
    };

    const enforced = enforceDebuggingResultVerification(result);
    if (result.verificationStatus !== enforced.verificationStatus) {
      result.verificationStatus = enforced.verificationStatus;
      finalStateSnapshot.verificationStatus = enforced.verificationStatus;
      if (result.review && !enforced.decision.eligibleForVerified && result.review.approved) {
        result.review.approved = false;
        result.review.disposition = enforced.decision.reviewerDisposition;
        result.review.verificationStatus = enforced.verificationStatus;
        result.review.verificationClassification = enforced.decision.classification;
        result.review.failedVerificationRequirements = enforced.decision.failedRequirements;
      }
    }

    return {
      state: finalStateSnapshot,
      result,
    };
  } finally {
    if (timeoutTimer) clearTimeout(timeoutTimer);
    if (options.signal && onExternalAbort) {
      options.signal.removeEventListener('abort', onExternalAbort);
    }
  }
}
