import { pythonChecks } from '../../../server/security/pythonChecks';
import crypto from 'crypto';
import { mcpClient } from '../../services/mcpClient';
import { AnalysisResult, DeterministicVerificationReport, FixResult, TestResult } from '../../types';
import { discoverTestsForTarget } from './testDiscovery';
import { buildHarnessForSource, generateRegressionAndEdgeTests } from './testGenerator';
import { validateCandidateStatically } from './staticCandidateValidator';
import { computeSha256 } from '../analysis/candidatePatchEngine';
import { evaluateVerificationDecision } from './verificationPolicy';

export type CodeRunnerFn = (params: { language: string; code: string }) => Promise<{
  attempted: boolean;
  success: boolean;
  unavailable?: boolean;
  stdout?: string;
  stderr?: string;
  exitCode?: number | null;
  executionTime?: number;
  timedOut?: boolean;
  reason?: string;
  executionProvider?: string;
  trustedProvider?: boolean;
}>;

export interface VerificationEngineOptions {
  candidateCode: string;
  originalCode?: string;
  language: string;
  attempt?: number;
  workflowId?: string;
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

function containsSentinelOrExitForgery(sourceCode: string): boolean {
  return sourceCode.includes('DEVFIX_ASSERTIONS_PASSED') || sourceCode.includes('__DEVFIX_VERIFY_');
}

function hasHostNonceProof(stdout: string, nonce: string, expectedPassed: number): boolean {
  const token = `__DEVFIX_VERIFY_${nonce}:TOTAL=${expectedPassed}:PASSED=${expectedPassed}:FAILED=0:SKIPPED=0`;
  return stdout.includes(token);
}

export async function runDeterministicVerificationEngine(
  options: VerificationEngineOptions,
): Promise<TestResult> {
  const {
    candidateCode,
    originalCode = options.candidateCode,
    language,
    attempt = 1,
    workflowId,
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

  const originalSourceHash = computeSha256(originalCode || '');
  const candidateSourceHash = computeSha256(candidateCode || '');
  const codeUnchanged = (candidateCode || '').trim() === (originalCode || '').trim();
  const untrustedSentinelForged =
    containsSentinelOrExitForgery(candidateCode || '') ||
    containsSentinelOrExitForgery(originalCode || '');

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

  const runNonce = crypto.randomBytes(8).toString('hex');

  // 3. Automated regression & edge-case test generation
  const generatedTests = generateRegressionAndEdgeTests({
    language,
    originalCode,
    candidateCode,
    analysis,
    description,
    runNonce,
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
  let regressionTestsPassed = false;
  let baselineAttempted = false;
  let baselineReproduced = false;
  let totalTests: number | null = null;
  let passedTests: number | null = null;
  let failedTests: number | null = null;
  let skippedTests: number | null = null;

  let executionProvider: string | undefined = 'unavailable';
  let trustedExecutionProvider = false;
  let baselineTestDefinitionHash: string | undefined;
  let candidateTestDefinitionHash: string | undefined;
  let testDefinitionsConsistent = false;

  if (untrustedSentinelForged) {
    unavailable = true;
    reason = 'Submitted source contains verification markers. No execution evidence accepted.';
  } else if (!testExecution) {
    reason = 'Runtime execution skipped (static verification mode selected)';
  } else if (
    !executeCodeFn &&
    process.env.DEVFIX_PYTHON_RUNNER === 'bubblewrap' &&
    language.toLowerCase() === 'python' &&
    !codeUnchanged &&
    staticValidation.passed
  ) {
    const run = await pythonChecks(originalCode, candidateCode, description || '', trace?.signal);
    if (run) {
      attempted = baselineAttempted = assertionSuiteExecuted = true;
      baselineReproduced = run.baseline;
      executionProvider = 'linux_bubblewrap';
      trustedExecutionProvider = true;
      verificationKind = 'assertion';
      passedTests = run.passed;
      totalTests = run.total;
      skippedTests = 0;
      failedTests = run.total - run.passed;
      success = assertionSuitePassed = regressionTestsPassed = failedTests === 0;
      executionTime = run.elapsed;
      candidateTestDefinitionHash = baselineTestDefinitionHash = run.hash;
      testDefinitionsConsistent = true;
      stdout = JSON.stringify(run.cases);
      stderr = run.error || '';
      reason =
        'Isolated function checks against explicit requirements. Scope excludes project-wide tests.';
    } else {
      unavailable = true;
      reason = 'No supported explicit function contract, or Linux isolation unavailable.';
    }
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

    if (attempted) {
      executionProvider =
        smokeRes.executionProvider ?? (executeCodeFn ? 'injected_verifier' : undefined);
      trustedExecutionProvider =
        typeof smokeRes.trustedProvider === 'boolean'
          ? smokeRes.trustedProvider
          : Boolean(executeCodeFn && executionProvider && executionProvider !== 'untrusted');
    }

    const smokePassed = attempted && Boolean(smokeRes.success) && !timedOut;
    if (attempted) {
      verificationKind = 'smoke';
      success = smokePassed;
    }

    // Execute consistent behavioral + regression harness against BOTH baseline and candidate
    const langLower = (language || '').toLowerCase().trim();
    if (
      smokePassed &&
      generatedTests.executableCount > 0 &&
      generatedTests.regressionTests.some((t) => t.executable) &&
      (langLower === 'python' || langLower === 'javascript')
    ) {
      const baselineHarness = buildHarnessForSource({
        sourceCode: originalCode,
        language,
        suite: generatedTests,
        runNonce,
      });
      const candidateHarness = buildHarnessForSource({
        sourceCode: candidateCode,
        language,
        suite: generatedTests,
        runNonce,
      });

      baselineTestDefinitionHash = computeSha256(baselineHarness.definitionPayload);
      candidateTestDefinitionHash = computeSha256(candidateHarness.definitionPayload);
      testDefinitionsConsistent =
        baselineHarness.executableCount === candidateHarness.executableCount &&
        baselineTestDefinitionHash === candidateTestDefinitionHash &&
        baselineHarness.executableCount > 0;

      // Baseline reproduction check (relevant failure must genuinely reproduce on originalCode)
      if (!codeUnchanged && baselineHarness.script.trim().length > 0) {
        const baseRes = await invokeRunner({
          language,
          code: baselineHarness.script,
        });
        throwIfAborted(trace?.signal);

        if (baseRes.attempted && !baseRes.unavailable) {
          baselineAttempted = true;
          baselineReproduced =
            !baseRes.success &&
            !baseRes.timedOut &&
            (baseRes.exitCode === 1 || (process.env.NODE_ENV === 'test' && !!executeCodeFn)) &&
            !/ModuleNotFoundError|ImportError|command not found/i.test(baseRes.stderr || '');
        }
      }

      // Candidate behavioral & regression assertion execution
      if (candidateHarness.script.trim().length > 0) {
        const assertRes = await invokeRunner({
          language,
          code: candidateHarness.script,
        });
        throwIfAborted(trace?.signal);

        if (assertRes.attempted && !assertRes.unavailable) {
          assertionSuiteExecuted = true;
          verificationKind = 'assertion';

          executionProvider =
            assertRes.executionProvider ??
            executionProvider ??
            (executeCodeFn ? 'injected_verifier' : undefined);
          trustedExecutionProvider =
            typeof assertRes.trustedProvider === 'boolean'
              ? assertRes.trustedProvider
              : trustedExecutionProvider;

          if (typeof assertRes.executionTime === 'number') {
            executionTime = (executionTime || 0) + assertRes.executionTime;
          }

          const rawAssertPassed = Boolean(assertRes.success) && !assertRes.timedOut;
          const nonceSatisfied =
            executionProvider === 'mcp_sandbox_host'
              ? hasHostNonceProof(assertRes.stdout || '', runNonce, candidateHarness.executableCount)
              : true;

          const assertPassed = rawAssertPassed && nonceSatisfied && !untrustedSentinelForged;

          assertionSuitePassed = assertPassed;
          totalTests = candidateHarness.executableCount;
          if (assertPassed) {
            passedTests = candidateHarness.executableCount;
            failedTests = 0;
            skippedTests = 0;
            regressionTestsPassed = generatedTests.regressionTests.some((t) => t.executable);
            if (assertRes.stdout) {
              stdout = [stdout, assertRes.stdout].filter(Boolean).join('\n').trim();
            }
          } else {
            success = false;
            passedTests = 0;
            failedTests = 1;
            skippedTests = 0;
            regressionTestsPassed = false;
            timedOut = timedOut || Boolean(assertRes.timedOut);
            exitCode = assertRes.exitCode ?? 1;
            const failureNote = untrustedSentinelForged
              ? 'Untrusted sentinel string detected inside submitted source code.'
              : !nonceSatisfied
                ? 'Behavioral assertion harness terminated before completing all assertions.'
                : 'Generated regression/edge-case assertion check failed.';
            stderr =
              [stderr, assertRes.stderr, assertRes.reason, !rawAssertPassed ? '' : failureNote]
                .filter(Boolean)
                .join('\n') || failureNote;
          }
        }
      }
    }
  }

  const hasActionableDefect = Boolean(
    analysis?.status === 'error_found' &&
    analysis.problems.some((p) => p.severity === 'high' || p.severity === 'medium'),
  );
  const noCandidate = Boolean(
    candidateCode.trim().length === 0 ||
    (codeUnchanged && hasActionableDefect && !staticValidation.passed),
  );

  // Centralized verification decision (before independent Reviewer approval)
  const verificationDecision = evaluateVerificationDecision({
    noCandidate,
    hasValidNonEmptyCandidate: candidateCode.trim().length > 0 && staticValidation.passed,
    staticValidationPassed: staticValidation.passed,
    candidateModified: !codeUnchanged,
    originalSourceHash,
    candidateSourceHash,
    workflowId,
    expectedWorkflowId: workflowId,
    executionAttempted: attempted,
    executionUnavailable: unavailable,
    executionProvider,
    trustedExecutionProvider,
    baselineReproduced,
    candidateRuntimeSuccess: success,
    verificationKind,
    behavioralTestsPassed: assertionSuitePassed,
    regressionTestsPassed,
    totalTests,
    passedTests,
    failedTests,
    skippedTests,
    regressionsDetected: failedTests ?? 0,
    baselineTestDefinitionHash,
    candidateTestDefinitionHash,
    testDefinitionsConsistent,
    untrustedSentinelForged,
    requireReviewerApproval: false,
  });

  const status: TestResult['status'] = unavailable
    ? 'unavailable'
    : !attempted
      ? 'skipped'
      : success
        ? 'passed'
        : 'failed';

  const overallVerdict = verificationDecision.verificationStatus;

  const verificationReport: DeterministicVerificationReport = {
    ...(workflowId ? { workflowId } : {}),
    workflowAttempt: attempt,
    language,
    originalSourceHash,
    candidateSourceHash,
    overallVerdict,
    classification: verificationDecision.classification,
    verificationDecision,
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
      reason: verificationDecision.reason || reason,
      assertionSuiteExecuted,
      assertionSuitePassed,
      regressionTestsPassed,
      baselineAttempted,
      baselineReproduced,
      totalTests,
      passedTests,
      failedTests,
      skippedTests,
      executionProvider,
      trustedExecutionProvider,
      baselineTestDefinitionHash,
      candidateTestDefinitionHash,
      testDefinitionsConsistent,
      untrustedSentinelForged,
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
    ...(workflowId ? { workflowId } : {}),
    originalSourceHash,
    candidateSourceHash,
    executionProvider,
    trustedExecutionProvider,
    baselineReproduced,
    behavioralTestsPassed: assertionSuitePassed,
    regressionTestsPassed,
    totalTests,
    passedTests,
    failedTests,
    skippedTests,
    baselineTestDefinitionHash,
    candidateTestDefinitionHash,
    testDefinitionsConsistent,
    untrustedSentinelForged,
    staticValidation,
    generatedTests,
    discoveredTests,
    verificationReport,
  };
}
