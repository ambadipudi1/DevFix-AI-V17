import { mcpServer } from '../../../mcp-server/server';
import { RepositoryRecord } from '../../../server/database/db';
import { discoverRepositoryTests } from '../verification/testDiscovery';
import { computeSha256 } from '../analysis/candidatePatchEngine';

export interface RegressionCheckResult {
  attempted: boolean;
  success: boolean;
  totalTests: number | null;
  passedTests: number | null;
  failedTests: number | null;
  skippedTests: number | null;
  executionTime: number;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  verificationStatus: 'verified' | 'failed' | 'unverified';
  unavailable?: boolean;
  suiteExecuted: string;
  regressionsDetected: number;
  verdict: string;
  testDefinitionHash?: string;
  executionProvider?: string;
  trustedExecutionProvider?: boolean;
}

export function parseGenuineTestCounts(
  rawStdout: string,
  rawStderr: string = ''
): {
  totalTests: number | null;
  passedTests: number | null;
  failedTests: number | null;
  skippedTests: number | null;
} {
  const combined = `${rawStdout || ''}\n${rawStderr || ''}`;

  // 1. Zero tests explicitly collected (pytest / Jest / Vitest / TAP / custom)
  if (
    /collected\s+0\s+items/i.test(combined) ||
    /no\s+tests\s+(?:ran|found|collected)/i.test(combined) ||
    /\bTests:\s*0\s+total/i.test(combined) ||
    /^#\s+tests\s+0\b/im.test(combined) ||
    /\b0\s+tests?\s+collected/i.test(combined)
  ) {
    return {
      totalTests: 0,
      passedTests: 0,
      failedTests: 0,
      skippedTests: 0,
    };
  }

  // 2. Node.js native test runner TAP summary (# tests X, # pass Y, # fail Z, # skipped W)
  const tapTotal = combined.match(/^#\s+tests\s+(\d+)\b/im);
  const tapPass = combined.match(/^#\s+pass\s+(\d+)\b/im);
  const tapFail = combined.match(/^#\s+fail\s+(\d+)\b/im);
  const tapSkip = combined.match(/^#\s+skipped\s+(\d+)\b/im);
  if (tapTotal || tapPass || tapFail) {
    const passed = tapPass ? parseInt(tapPass[1], 10) : 0;
    const failed = tapFail ? parseInt(tapFail[1], 10) : 0;
    const skipped = tapSkip ? parseInt(tapSkip[1], 10) : 0;
    const total = tapTotal ? parseInt(tapTotal[1], 10) : passed + failed + skipped;
    return {
      totalTests: total,
      passedTests: passed,
      failedTests: failed,
      skippedTests: skipped,
    };
  }

  // 3. Explicit numeric counts ("3 passed, 0 failed", Jest/Vitest, pytest)
  const matchPassed = combined.match(/\b(\d+)\s+passed\b/i);
  const matchFailed = combined.match(/\b(\d+)\s+failed\b/i);
  const matchSkipped = combined.match(/\b(\d+)\s+(?:skipped|pending|xfailed)\b/i);
  const matchTotal = combined.match(/\b(\d+)\s+total\b/i);

  if (!matchPassed && !matchFailed && !matchTotal && !matchSkipped) {
    return {
      totalTests: null,
      passedTests: null,
      failedTests: null,
      skippedTests: null,
    };
  }

  const failedTests = matchFailed ? parseInt(matchFailed[1], 10) : 0;
  const skippedTests = matchSkipped ? parseInt(matchSkipped[1], 10) : 0;
  const totalExplicit = matchTotal ? parseInt(matchTotal[1], 10) : null;
  const passedTests = matchPassed
    ? parseInt(matchPassed[1], 10)
    : totalExplicit !== null
    ? Math.max(0, totalExplicit - failedTests - skippedTests)
    : 0;
  const totalTests =
    totalExplicit !== null ? totalExplicit : passedTests + failedTests + skippedTests;

  return {
    totalTests,
    passedTests,
    failedTests,
    skippedTests,
  };
}

export async function runRegressionCheckerAgent(
  repo: RepositoryRecord,
  suiteCommand?: string,
  requestId?: string,
  signal?: AbortSignal
): Promise<RegressionCheckResult> {
  if (signal?.aborted) {
    const err = new Error('Regression check cancelled.');
    err.name = 'AbortError';
    throw err;
  }

  const workspaceDir = repo.workspacePath;

  const discovery = discoverRepositoryTests(workspaceDir, suiteCommand);
  const cmd = discovery.recommendedCommand || suiteCommand || 'npm test';
  const testDefinitionHash = computeSha256(
    JSON.stringify({
      command: cmd,
      files: discovery.discoveredFiles.map((f) => ({
        filePath: f.filePath,
        framework: f.framework,
      })),
    })
  );

  const mcpRes = await mcpServer.executeTool({
    tool: 'run_tests',
    arguments: {
      workspacePath: workspaceDir,
      testCommand: cmd,
      timeoutMs: 8000,
    },
    requesterAgent: 'Regression Checker Agent',
    userId: repo.userId,
    requestId,
    signal,
  });

  const data = mcpRes.data;
  if (data?.unavailable) {
    const stderrText = String(data.stderr || data.reason || 'Host execution disabled in read-only mode.');
    return {
      attempted: false,
      unavailable: true,
      suiteExecuted: cmd,
      totalTests: null,
      passedTests: null,
      failedTests: null,
      skippedTests: null,
      executionTime: 0,
      exitCode: null,
      stdout: '',
      stderr: stderrText,
      timedOut: false,
      verificationStatus: 'unverified',
      regressionsDetected: 0,
      success: false,
      verdict: `Regression suite '${cmd}' skipped because host test execution is disabled in default read-only mode.`,
      testDefinitionHash,
      executionProvider: data?.executionProvider || 'unavailable',
      trustedExecutionProvider: false,
    };
  }

  const attempted = Boolean(data?.attempted ?? false);
  const rawStdout = String(data?.stdout || '');
  const rawStderr = String(data?.stderr || mcpRes.error || '');
  const exitCode: number | null =
    typeof data?.exitCode === 'number' ? data.exitCode : null;
  const timedOut = Boolean(data?.timedOut);
  const executionTime =
    typeof data?.executionTimeMs === 'number' ? data.executionTimeMs : 0;
  const executionProvider: string | undefined = data?.executionProvider;
  const trustedExecutionProvider = Boolean(data?.trustedProvider === true);

  const counts = parseGenuineTestCounts(rawStdout, rawStderr);
  const rawExecPassed = Boolean(
    attempted && !timedOut && mcpRes.success && data?.success && exitCode === 0
  );

  const regressionsDetected =
    counts.failedTests !== null
      ? counts.failedTests
      : rawExecPassed
      ? 0
      : 1;

  let verificationStatus: RegressionCheckResult['verificationStatus'];
  let success = false;
  let verdict = '';

  if (!attempted || timedOut || !rawExecPassed || (counts.failedTests !== null && counts.failedTests > 0)) {
    verificationStatus = 'failed';
    success = false;
    verdict = timedOut
      ? `Regression suite '${cmd}' timed out before completing.`
      : `Regression Alert: ${counts.failedTests ?? 1} test(s) failed in suite '${cmd}' (exit code ${exitCode ?? 'unknown'}).`;
  } else if (counts.totalTests === null || counts.passedTests === null) {
    verificationStatus = 'unverified';
    success = false;
    verdict = `Test runner '${cmd}' exited 0, but actual test counts could not be determined from output — verification remains unverified.`;
  } else if (counts.totalTests === 0 || counts.passedTests <= 0) {
    verificationStatus = 'unverified';
    success = false;
    verdict =
      counts.skippedTests !== null && counts.skippedTests > 0
        ? `Test runner '${cmd}' skipped ${counts.skippedTests} test(s) with ${counts.passedTests} passing — verification remains unverified.`
        : `Test runner '${cmd}' collected ${counts.totalTests} test(s) — zero passing tests cannot verify the candidate patch.`;
  } else if (counts.skippedTests !== null && counts.skippedTests > 0) {
    verificationStatus = 'unverified';
    success = false;
    verdict = `Test runner '${cmd}' skipped ${counts.skippedTests} required test(s) — verification remains unverified until all required tests run.`;
  } else if (!trustedExecutionProvider) {
    verificationStatus = 'unverified';
    success = false;
    verdict = `Regression output did not come from a trusted execution provider (${executionProvider || 'unknown'}) — verification remains unverified.`;
  } else {
    verificationStatus = 'verified';
    success = true;
    verdict = `0 regressions detected across ${counts.passedTests}/${counts.totalTests} verified tests (0 skipped).`;
  }

  return {
    attempted,
    success,
    totalTests: counts.totalTests,
    passedTests: counts.passedTests,
    failedTests: counts.failedTests,
    skippedTests: counts.skippedTests,
    executionTime,
    exitCode,
    stdout: rawStdout.trim(),
    stderr: rawStderr.trim(),
    timedOut,
    verificationStatus,
    suiteExecuted: cmd,
    regressionsDetected,
    verdict,
    testDefinitionHash,
    executionProvider,
    trustedExecutionProvider,
  };
}
