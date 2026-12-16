import { GoogleGenAI } from '@google/genai';
import {
  AgentStep,
  AnalysisResult,
  DebuggingResult,
  FixResult,
  ReviewResult,
  TestResult,
} from '../types';
import { runAnalyzerAgent } from './analyzerAgent';
import { runFixerAgent } from './fixerAgent';
import { runTesterAgent } from './testerAgent';
import { evaluateCandidateReview, runReviewerAgent } from './reviewerAgent';
import { mcpClient } from '../services/mcpClient';
import { MCPActivityEvent } from '../../mcp-server/types';
import { StaticAnalyzerFallback } from '../../server/services/staticAnalyzer';

export interface ManagerProgressEvent {
  step: AgentStep;
  timeline: AgentStep[];
  mcpActivity?: MCPActivityEvent[];
}

export const MANAGER_SYSTEM_INSTRUCTION = `You are the Manager Agent.

You coordinate specialized software debugging agents.

Your workflow is:
1. Receive the user's debugging request.
2. Send the code to the Analyzer Agent.
3. Send the analysis to the Fixer Agent.
4. Send the candidate code to the Tester Agent.
5. Send the test result to the Reviewer Agent.
6. Inspect the review.
7. If the solution is rejected and execution is available, coordinate another fix-test-review cycle.
8. Stop after a maximum of 3 cycles.
9. Return the final structured result.

Do not perform every specialized task yourself.
Delegate work to the appropriate specialist.`;

function throwIfAborted(signal?: AbortSignal) {
  if (signal?.aborted) {
    const err = new Error('Debugging workflow cancelled by client.');
    err.name = 'AbortError';
    throw err;
  }
}

export async function runManagerAgent(
  ai: GoogleGenAI,
  language: string,
  code: string,
  description: string | undefined,
  testExecution: boolean = true,
  onProgress?: (event: ManagerProgressEvent) => void,
  requestId: string = `mgr_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
  userId?: string,
  signal?: AbortSignal
): Promise<DebuggingResult> {
  throwIfAborted(signal);
  const startTime = Date.now();
  const initialTimestamp = new Date().toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
  const toolsUsed = new Set<string>();
  const trace = { requestId, userId, signal };

  const timeline: AgentStep[] = [
    { id: '1', agent: 'Manager', status: 'Working', timestamp: initialTimestamp, summary: 'Orchestrating workflow' },
    { id: '2', agent: 'Analyzer', status: 'Waiting', timestamp: initialTimestamp, summary: 'Awaiting dispatch' },
    { id: '3', agent: 'Fixer', status: 'Waiting', timestamp: initialTimestamp, summary: 'Awaiting analysis' },
    { id: '4', agent: 'Tester', status: 'Waiting', timestamp: initialTimestamp, summary: 'Awaiting fix' },
    { id: '5', agent: 'Reviewer', status: 'Waiting', timestamp: initialTimestamp, summary: 'Awaiting test results' },
  ];

  const updateAgent = (
    agentName: 'Manager' | 'Analyzer' | 'Fixer' | 'Tester' | 'Reviewer',
    status: 'Waiting' | 'Working' | 'Completed' | 'Failed',
    summary?: string,
    details?: string,
    cycle?: number
  ) => {
    const item = timeline.find((t) => t.agent === agentName);
    if (item) {
      item.status = status;
      item.timestamp = new Date().toLocaleTimeString([], {
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
      });
      if (summary) item.summary = summary;
      if (details) item.details = details;
      if (cycle) item.cycle = cycle;
      onProgress?.({
        step: { ...item },
        timeline: [...timeline],
        mcpActivity: mcpClient.getActivityLog({ requestId }),
      });
    }
  };

  // Step 1: Analyzer
  throwIfAborted(signal);
  updateAgent('Manager', 'Working', 'Dispatched code to Analyzer Agent');
  updateAgent('Analyzer', 'Working', 'Analyzing syntax, types, logic, and edge cases');

  let analysis: AnalysisResult;
  try {
    analysis = await runAnalyzerAgent(ai, language, code, description, false, toolsUsed, trace);
    throwIfAborted(signal);
    const problemCount = analysis.problems.length;
    updateAgent(
      'Analyzer',
      'Completed',
      `Identified ${problemCount} issue${problemCount === 1 ? '' : 's'} (${analysis.errorTypes.join(', ') || 'No known pattern'})`,
      analysis.summary
    );
  } catch (err: any) {
    if (err?.name === 'AbortError' || signal?.aborted) {
      throw err;
    }
    const fallback = StaticAnalyzerFallback.analyze(language, code, description);
    analysis = {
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
      uncertainty: 'Limited heuristic fallback analysis.',
    };
    updateAgent(
      'Analyzer',
      'Completed',
      `Identified ${analysis.problems.length} issue(s) (Heuristic fallback)`,
      analysis.summary
    );
  }

  // Bounded iterative cycle: Fixer -> Tester -> Reviewer (max 3 cycles)
  const maxCycles = 3;
  let cycle = 1;
  let fix: FixResult = { correctedCode: code, changes: [], explanation: '' };
  let test: TestResult = {
    attempted: false,
    success: false,
    status: 'skipped',
    verificationKind: 'none',
    stdout: '',
    stderr: '',
    attempt: 1,
  };
  let review: ReviewResult = {
    approved: false,
    disposition: 'unverified',
    verificationStatus: 'unverified',
    summary: '',
    remainingIssues: [],
    recommendations: [],
  };

  while (cycle <= maxCycles) {
    throwIfAborted(signal);
    // Step 2: Fixer
    updateAgent(
      'Fixer',
      'Working',
      cycle === 1 ? 'Proposing minimal candidate fix' : `Refining candidate (Cycle ${cycle})`,
      undefined,
      cycle
    );

    fix = await runFixerAgent(
      ai,
      language,
      code,
      analysis,
      cycle > 1 ? test : undefined,
      cycle > 1 ? review : undefined,
      toolsUsed,
      trace
    );
    throwIfAborted(signal);

    updateAgent(
      'Fixer',
      'Completed',
      fix.changes.length > 0
        ? `Proposed candidate (${fix.changes.length} change${fix.changes.length === 1 ? '' : 's'})`
        : 'Left source unchanged',
      fix.explanation,
      cycle
    );

    // Step 3: Tester
    if (testExecution) {
      throwIfAborted(signal);
      updateAgent('Tester', 'Working', `Running smoke verification (Cycle ${cycle})`, undefined, cycle);
      try {
        test = await runTesterAgent(fix.correctedCode, language, cycle, toolsUsed, trace);
        const statusLabel = test.unavailable
          ? 'Unavailable (Host execution disabled)'
          : !test.attempted
          ? `Skipped (${test.reason || 'Unsupported language'})`
          : test.success
          ? 'Smoke execution passed (exit 0)'
          : `Smoke execution failed (exit ${test.exitCode ?? 1})`;

        updateAgent(
          'Tester',
          test.attempted && !test.success ? 'Failed' : 'Completed',
          statusLabel,
          test.stdout || test.stderr || test.reason,
          cycle
        );
      } catch (err: any) {
        if (err?.name === 'AbortError' || signal?.aborted) {
          throw err;
        }
        test = {
          attempted: false,
          success: false,
          unavailable: true,
          status: 'unavailable',
          verificationKind: 'none',
          stdout: '',
          stderr: err?.message || String(err),
          attempt: cycle,
          reason: err?.message || 'Test execution error',
        };
        updateAgent('Tester', 'Failed', 'Verification unavailable', test.stderr, cycle);
      }
    } else {
      test = {
        attempted: false,
        success: false,
        status: 'skipped',
        verificationKind: 'none',
        stdout: '',
        stderr: '',
        attempt: cycle,
        reason: 'Runtime execution skipped (static mode selected)',
      };
      updateAgent('Tester', 'Completed', 'Skipped (static analysis mode)', test.reason, cycle);
    }

    // Step 4: Reviewer
    throwIfAborted(signal);
    updateAgent('Reviewer', 'Working', `Evaluating evidence & candidate (Cycle ${cycle})`, undefined, cycle);
    try {
      review = await runReviewerAgent(ai, language, code, analysis, fix, test);
    } catch (err: any) {
      if (err?.name === 'AbortError' || signal?.aborted) {
        throw err;
      }
      review = evaluateCandidateReview(code, analysis, fix, test);
    }

    const reviewerBadge =
      review.approved
        ? 'Candidate APPROVED (Smoke Verified)'
        : review.disposition === 'unverified'
        ? 'Candidate UNVERIFIED'
        : `Candidate REJECTED (Cycle ${cycle})`;

    updateAgent(
      'Reviewer',
      review.approved ? 'Completed' : review.disposition === 'unverified' ? 'Completed' : cycle < maxCycles ? 'Working' : 'Failed',
      reviewerBadge,
      review.summary,
      cycle
    );

    // Stop immediately if approved, execution cannot run, or max cycles reached
    if (review.approved || !test.attempted || test.unavailable || cycle >= maxCycles) {
      break;
    }

    updateAgent('Manager', 'Working', `Reviewer requested revision; starting cycle ${cycle + 1}...`);
    cycle++;
  }

  updateAgent(
    'Manager',
    'Completed',
    `Workflow finished (${cycle} cycle${cycle === 1 ? '' : 's'})`,
    review.summary
  );

  const learningTip =
    analysis.recommendations[0] ||
    review.recommendations[0] ||
    'Add targeted assertion tests covering normal and boundary inputs.';

  return {
    language,
    status: (analysis.status as any) || 'error_found',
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
      attempts: cycle,
      reason: test.reason,
    },
    example: {
      input: `Original ${language} snippet`,
      expectedOutput:
        test.attempted && test.success
          ? test.stdout || 'Smoke execution completed with exit code 0.'
          : 'Execution did not pass or was not run; see verification status.',
    },
    learningTip,
    elapsedMs: Date.now() - startTime,
    analysis,
    fix,
    test,
    review,
    attempts: cycle,
    agentTimeline: timeline,
    mcpActivity: mcpClient.getActivityLog({ requestId }),
    mcpToolsUsed: Array.from(toolsUsed),
    mcpStatus: 'Connected',
  };
}
