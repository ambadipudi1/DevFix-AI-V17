import { mcpClient } from '../../services/mcpClient';
import {
  AnalysisResult,
  DeterministicVerificationReport,
  FixResult,
  TestResult,
  VerificationStatus,
} from '../../types';
import { discoverTestsForTarget } from './testDiscovery';
import { generateRegressionAndEdgeTests } from './testGenerator';
import { validateCandidateStatically } from './staticCandidateValidator';

export type CodeRunnerFn = (params: {
  language: string;
  code: string;
}) => Promise<{
  attempted: boolean;
  success: boolean;
  unavailable?: boolean;
  stdout?: string;
  stderr?: string;
  exitCode?: number | null;
  executionTime?: number;
  timedOut?: boolean;
  reason?: string;
}>;

export interface VerificationEngineOptions {
  candidateCode: string;
  originalCode?: string;
  language: string;
  attempt?: number;
  analysis?: AnalysisResult;
  fix?: FixResult;
  description?: string;
  workspacePath?: string;
  testExecution?: boolean;
  priorAttemptHashes?: string[];
  toolsUsed?: Set<string>;
  trace?: { requestId?: string; userId?: string; signal?: AbortSignal };
  executeCodeFn?: CodeRunnerFn;
}

function throwIfAborted(signal?: AbortSignal) {
  if (signal?.aborted) {
    const err = new Error('Verification engine aborted by caller.');
    err.name = 'AbortError';
    throw err;
  }
}

export async function runDeterministicVerificationEngine(
  options: VerificationEngineOptions
): Promise<TestResult> {
  const {
    candidateCode,
    originalCode = options.candidateCode,
    language,
    attempt = 1,
    analysis,
    description,
    workspacePath,
    testExecution = true,
    priorAttemptHashes = [],
    toolsUsed,
    trace,
    executeCodeFn,
  } = options;

  throwIfAborted(trace?.signal);

  // 1. Static candidate validation (syntax, defect resolution, zero regressions, no suppression, signature preservation)
  const staticValidation = validateCandidateStatically({
    language,
    originalCode,
    candidateCode,
    analysis,
    priorAttemptHashes,
  });

  // 2. Automatic test discovery (repository test files or snippet inline assertions)
  const discoveredTests = discoverTestsForTarget({
    workspacePath,
    code: candidateCode,
    language,
  });

  // 3. Automated regression & edge-case test generation
  const generatedTests = generateRegressionAndEdgeTests({
    language,
    originalCode,
    candidateCode,
    analysis,
    description,
  });

  throwIfAborted(trace?.signal);

  const invokeRunner: CodeRunnerFn = executeCodeFn
    ? executeCodeFn
    : async ({ language: lang, code }) => {
        const res = await mcpClient.runCode({ language: lang, code }, 'Tester', trace);
        toolsUsed?.add('run_code');
        return res;
      };

  let attempted = false;
  let unavailable = false;
  let success = false;
  let timedOut = false;
  let stdout = '';
  let stderr = '';
  let exitCode: number | undefined;
  let executionTime: number | undefined;
  let reason: string | undefined;
  let verificationKind: TestResult['verificationKind'] = 'none';
  let assertionSuiteExecuted = false;
  let assertionSuitePassed = false;

  if (!testExecution) {
    reason = 'Runtime execution skipped (static verification mode selected)';
  } else {
    const smokeRes = await invokeRunner({ language, code: candidateCode });
    throwIfAborted(trace?.signal);

    unavailable = Boolean(smokeRes.unavailable);
    attempted = Boolean(smokeRes.attempted) && !unavailable;
    timedOut = Boolean(smokeRes.timedOut);
    stdout = smokeRes.stdout || '';
    stderr = smokeRes.stderr || '';
    exitCode = smokeRes.exitCode ?? undefined;
    executionTime = smokeRes.executionTime;
    reason = smokeRes.reason;

    const smokePassed = attempted && Boolean(smokeRes.success) && !timedOut;
    if (attempted) {
      verificationKind = 'smoke';
      success = smokePassed;
    }

    // If smoke passed and we have an executable generated assertion script for Python/JS, execute the assertion suite
    const langLower = (language || '').toLowerCase().trim();
    if (
      smokePassed &&
      generatedTests.runnableScript.trim().length > 0 &&
      (langLower === 'python' || langLower === 'javascript')
    ) {
      const assertRes = await invokeRunner({
        language,
        code: generatedTests.runnableScript,
      });
      throwIfAborted(trace?.signal);

      if (assertRes.attempted && !assertRes.unavailable) {
        assertionSuiteExecuted = true;
        const assertPassed = Boolean(assertRes.success) && !assertRes.timedOut;
        assertionSuitePassed = assertPassed;
        verificationKind = 'assertion';

        if (typeof assertRes.executionTime === 'number') {
          executionTime = (executionTime || 0) + assertRes.executionTime;
        }
        if (!assertPassed) {
          success = false;
          timedOut = timedOut || Boolean(assertRes.timedOut);
          exitCode = assertRes.exitCode ?? 1;
          stderr =
            [stderr, assertRes.stderr, assertRes.reason]
              .filter(Boolean)
              .join('\n') || 'Generated regression/edge-case assertion check failed.';
        } else if (assertRes.stdout) {
          stdout = [stdout, assertRes.stdout].filter(Boolean).join('\n').trim();
        }
      }
    }
  }

  const status: TestResult['status'] = unavailable
    ? 'unavailable'
    : !attempted
    ? 'skipped'
    : success
    ? 'passed'
    : 'failed';

  let overallVerdict: VerificationStatus;
  if (unavailable || !attempted) {
    if (!staticValidation.passed && candidateCode.trim() !== originalCode.trim()) {
      overallVerdict = 'failed';
    } else if (
      candidateCode.trim() === originalCode.trim() &&
      analysis?.status === 'error_found' &&
      !staticValidation.passed
    ) {
      overallVerdict = 'no_candidate';
    } else {
      overallVerdict = 'unverified';
    }
  } else if (!success || !staticValidation.passed) {
    overallVerdict = 'failed';
  } else {
    overallVerdict = 'verified';
  }

  const verificationReport: DeterministicVerificationReport = {
    workflowAttempt: attempt,
    language,
    overallVerdict,
    staticValidation,
    testDiscovery: discoveredTests,
    generatedTests,
    runtimeExecution: {
      attempted,
      passed: success,
      unavailable,
      verificationKind,
      exitCode,
      stdout,
      stderr,
      executionTimeMs: executionTime,
      reason,
      assertionSuiteExecuted,
      assertionSuitePassed,
    },
    generatedAt: new Date().toISOString(),
  };

  return {
    attempted,
    success,
    unavailable,
    status,
    verificationKind,
    stdout,
    stderr,
    exitCode,
    executionTime,
    timedOut,
    attempt,
    attempts: attempt,
    reason,
    staticValidation,
    generatedTests,
    discoveredTests,
    verificationReport,
  };
}
