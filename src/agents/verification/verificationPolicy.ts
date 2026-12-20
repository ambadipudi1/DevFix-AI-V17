import {
  DebuggingResult,
  DeterministicVerificationReport,
  TestResult,
  VerificationClassification,
  VerificationDecisionResult,
  VerificationEvidenceInput,
  VerificationStatus,
} from '../../types';

export const TRUSTED_EXECUTION_PROVIDERS = new Set<string>([
  'linux_bubblewrap',
  ...(typeof process !== 'undefined' && process.env.NODE_ENV === 'test'
    ? ['mcp_sandbox_host', 'mcp_test_runner', 'test_mock_adapter', 'injected_verifier']
    : []),
]);

export function isValidHashString(val?: string | null): val is string {
  if (typeof val !== 'string') return false;
  const trimmed = val.trim();
  // Accept SHA-256 hex (64 chars) or canonical workspace snapshot hex (>= 16 chars, no whitespace)
  return /^[a-f0-9]{16,128}$/i.test(trimmed);
}

export function isTrustedProvider(trustedFlag?: boolean, provider?: string | null): boolean {
  if (trustedFlag === false) return false;
  if (!provider || typeof provider !== 'string') return false;
  const norm = provider.trim().toLowerCase();
  if (
    norm === 'untrusted' ||
    norm === 'unknown' ||
    norm === 'client' ||
    norm === 'client_claim' ||
    norm === 'ai_claim' ||
    norm === 'unavailable'
  ) {
    return false;
  }
  return trustedFlag === true && TRUSTED_EXECUTION_PROVIDERS.has(norm);
}

/**
 * Single centralized deterministic verification decision function (Phase C3.1).
 *
 * Guarantees:
 * - Smoke execution (exit 0 without behavioral assertions) ALWAYS resolves to 'unverified'.
 * - Static validation alone ALWAYS resolves to 'unverified'.
 * - Missing baseline reproduction, missing regression verification, unknown/zero test counts,
 *   skipped required tests, inconsistent test definitions, hash/workflow mismatches,
 *   untrusted execution providers, or forged stdout sentinels ALWAYS prevent 'verified'.
 */
export function evaluateVerificationDecision(
  input: VerificationEvidenceInput,
): VerificationDecisionResult {
  // 1. Preserve explicit cancellation
  if (input.cancelled) {
    return {
      verificationStatus: 'cancelled',
      classification: 'cancelled',
      eligibleForVerified: false,
      reviewerDisposition: 'rejected',
      reviewerApproved: false,
      failedRequirements: ['Workflow was cancelled before verification finished.'],
      satisfiedRequirements: [],
      reason: 'Verification cancelled by client or timeout.',
    };
  }

  // 2. Preserve genuine execution/static failures before missing-evidence checks
  const hasGenuineRuntimeFailure = Boolean(
    input.executionAttempted &&
    !input.executionUnavailable &&
    (!input.candidateRuntimeSuccess ||
      (typeof input.failedTests === 'number' && input.failedTests > 0) ||
      (typeof input.regressionsDetected === 'number' && input.regressionsDetected > 0)),
  );
  const hasStaticRegressionFailure = Boolean(
    input.staticValidationPassed === false && input.candidateModified !== false,
  );

  if (hasGenuineRuntimeFailure || hasStaticRegressionFailure) {
    const reasons: string[] = [];
    if (hasStaticRegressionFailure) {
      reasons.push('Candidate failed static AST/structural validation checks.');
    }
    if (typeof input.failedTests === 'number' && input.failedTests > 0) {
      reasons.push(`${input.failedTests} behavioral or regression test(s) failed.`);
    } else if (typeof input.regressionsDetected === 'number' && input.regressionsDetected > 0) {
      reasons.push(`${input.regressionsDetected} regression(s) detected.`);
    } else if (hasGenuineRuntimeFailure) {
      reasons.push('Candidate execution failed behavioral, assertion, or runtime checks.');
    }

    return {
      verificationStatus: 'failed',
      classification: 'failed_verification',
      eligibleForVerified: false,
      reviewerDisposition: 'rejected',
      reviewerApproved: false,
      failedRequirements: reasons,
      satisfiedRequirements: [],
      reason: reasons[0] || 'Verification failed.',
    };
  }

  // 3. Preserve explicit no_candidate (when no modified candidate exists or no valid candidate)
  if (input.noCandidate) {
    return {
      verificationStatus: 'no_candidate',
      classification: 'no_candidate',
      eligibleForVerified: false,
      reviewerDisposition: 'rejected',
      reviewerApproved: false,
      failedRequirements: ['No valid non-empty candidate patch was produced.'],
      satisfiedRequirements: [],
      reason: 'No valid candidate patch diff was generated (no_candidate).',
    };
  }

  // 4. Audit ALL strict verification invariants
  const failedRequirements: string[] = [];
  const satisfiedRequirements: string[] = [];

  const check = (cond: boolean, passLabel: string, failMsg: string) => {
    if (cond) {
      satisfiedRequirements.push(passLabel);
    } else {
      failedRequirements.push(failMsg);
    }
  };

  // (a) Valid non-empty candidate & static validation
  check(
    Boolean(
      input.hasValidNonEmptyCandidate &&
      input.candidateModified !== false &&
      input.staticValidationPassed !== false,
    ),
    'valid_non_empty_candidate',
    'Valid non-empty candidate patch passing static checks is missing.',
  );

  // (b) Original & candidate source hashes validated and matched
  const origHashOk =
    isValidHashString(input.originalSourceHash) &&
    (!input.expectedOriginalSourceHash || input.originalSourceHash === input.expectedOriginalSourceHash);
  const candHashOk =
    isValidHashString(input.candidateSourceHash) &&
    (!input.expectedCandidateSourceHash ||
      input.candidateSourceHash === input.expectedCandidateSourceHash);
  check(origHashOk, 'original_source_hash_valid', 'Original source hash is missing or mismatched.');
  check(
    candHashOk,
    'candidate_source_hash_valid',
    'Candidate source hash is missing or mismatched (stale or unbound evidence).',
  );

  // (c) Workflow ownership/identity binding (when workflowId is supplied on either side)
  const workflowBindingOk =
    input.executionProvider === 'linux_bubblewrap'
      ? Boolean(
          input.expectedWorkflowId &&
          input.workflowId === input.expectedWorkflowId &&
          input.originalSourceHash !== input.candidateSourceHash &&
          input.staticValidationPassed === true,
        )
      : !input.expectedWorkflowId ||
        (Boolean(input.workflowId) && input.workflowId === input.expectedWorkflowId);
  check(
    workflowBindingOk,
    'workflow_binding_valid',
    'Verification evidence workflowId is missing or belongs to a different workflow.',
  );

  // (d) Execution attempted & available
  const execAvailableOk = Boolean(input.executionAttempted && !input.executionUnavailable);
  check(
    execAvailableOk,
    'execution_attempted',
    input.executionUnavailable
      ? 'Execution environment is unavailable (host execution disabled or blocked).'
      : 'Runtime test execution was skipped or not attempted.',
  );

  // (e) Trusted execution provider provenance
  const providerOk = isTrustedProvider(input.trustedExecutionProvider, input.executionProvider);
  check(
    providerOk,
    'trusted_execution_provider',
    `Execution evidence does not originate from a trusted execution provider (${input.executionProvider || 'unknown'}).`,
  );

  // (f) Untrusted stdout sentinel forgery check
  check(
    !input.untrustedSentinelForged,
    'no_forged_sentinel',
    'Untrusted code or output attempted to forge verification sentinel tokens.',
  );

  // (g) Baseline failure genuinely reproduced
  check(
    Boolean(input.baselineReproduced),
    'baseline_reproduced',
    'Relevant original baseline failure was not genuinely reproduced before candidate verification.',
  );

  // (h) Behavioral tests passed (smoke-only CANNOT satisfy this)
  const isBehavioralAssertion =
    input.verificationKind === 'assertion' && input.behavioralTestsPassed === true;
  check(
    isBehavioralAssertion,
    'behavioral_assertions_passed',
    input.verificationKind === 'smoke'
      ? 'Smoke execution passed (exit 0) without behavioral assertions; candidate remains unverified.'
      : 'Corresponding candidate behavioral assertion tests did not execute and pass.',
  );

  // (i) Required regression tests passed
  check(
    Boolean(input.regressionTestsPassed && (input.regressionsDetected ?? 0) === 0),
    'regression_tests_passed',
    'Required regression test suite verification evidence is missing or did not pass.',
  );

  // (j) Genuine positive executed test counts (known & > 0)
  const total = input.totalTests;
  const passed = input.passedTests;
  const failed = input.failedTests;
  const countsKnown =
    typeof total === 'number' && typeof passed === 'number' && typeof failed === 'number';
  const positiveCountsOk =
    countsKnown && Number.isSafeInteger(total) && total > 0 && passed === total && failed === 0;
  check(
    positiveCountsOk,
    'positive_test_counts',
    !countsKnown
      ? 'Genuine executed test counts are unknown.'
      : total <= 0
        ? 'Test execution collected 0 tests; zero tests cannot verify correctness.'
        : passed <= 0
          ? 'Zero passing behavioral tests were recorded.'
          : 'Test failure count is non-zero.',
  );

  // (k) No required tests skipped
  const skipped = input.skippedTests;
  const skippedKnown = typeof skipped === 'number';
  const noSkippedOk = skippedKnown ? skipped === 0 : false;
  check(
    noSkippedOk,
    'no_required_tests_skipped',
    !skippedKnown
      ? 'Skipped test count was not reported.'
      : `${skipped} required test(s) were skipped; verification requires all required tests to run.`,
  );

  // (l) Consistent test definitions across baseline and candidate
  const defConsistentOk = Boolean(
    isValidHashString(input.baselineTestDefinitionHash) &&
    isValidHashString(input.candidateTestDefinitionHash) &&
    input.baselineTestDefinitionHash === input.candidateTestDefinitionHash &&
    input.testDefinitionsConsistent !== false,
  );
  check(
    defConsistentOk,
    'test_definitions_consistent',
    'Test definition hashes are missing or differ between baseline reproduction and candidate verification.',
  );

  // (m) Reviewer gate when required
  const reviewerRejected = Boolean(input.reviewerRejected);
  const reviewerGateOk = input.requireReviewerApproval
    ? Boolean(input.reviewerApproved && !reviewerRejected)
    : !reviewerRejected;
  if (input.requireReviewerApproval) {
    check(
      reviewerGateOk,
      'reviewer_approved',
      'Independent reviewer has not approved the verified evidence.',
    );
  }

  // Classify verification stage honestly
  let classification: VerificationClassification;
  if (failedRequirements.length === 0) {
    classification = input.regressionTestsPassed ? 'regression_verification' : 'behavioral_verification';
  } else if (!execAvailableOk) {
    classification = input.staticValidationPassed ? 'static_assessment' : 'insufficient_evidence';
  } else if (input.verificationKind === 'smoke' && input.candidateRuntimeSuccess) {
    classification = 'smoke_execution';
  } else {
    classification = 'insufficient_evidence';
  }

  const allMet = failedRequirements.length === 0;
  const verificationStatus: VerificationStatus = allMet
    ? 'verified'
    : reviewerRejected &&
        input.executionAttempted &&
        !input.executionUnavailable &&
        input.verificationKind === 'assertion'
      ? 'failed'
      : 'unverified';

  return {
    verificationStatus,
    classification,
    eligibleForVerified: allMet,
    reviewerDisposition: allMet ? 'approved' : !execAvailableOk ? 'unverified' : 'insufficient_evidence',
    reviewerApproved: allMet,
    failedRequirements,
    satisfiedRequirements,
    reason: allMet
      ? 'All strict verification, hash-binding, baseline reproduction, behavioral assertion, regression, and provenance invariants satisfied.'
      : failedRequirements[0] || 'Insufficient verification evidence.',
  };
}

/**
 * Re-validates a complete DebuggingResult downstream (debugPipeline, UI badges, storage)
 * so no downstream component can ever display 'verified' on smoke-only or incomplete evidence.
 */
export function enforceDebuggingResultVerification(result: DebuggingResult): {
  verificationStatus: VerificationStatus;
  decision: VerificationDecisionResult;
} {
  const status = result.verificationStatus || result.review?.verificationStatus;
  if (status === 'cancelled' || result.workflowState?.cancellationStatus?.cancelled) {
    return {
      verificationStatus: 'cancelled',
      decision: evaluateVerificationDecision({
        cancelled: true,
        hasValidNonEmptyCandidate: false,
        executionAttempted: false,
        baselineReproduced: false,
        candidateRuntimeSuccess: false,
        behavioralTestsPassed: false,
        regressionTestsPassed: false,
        totalTests: null,
        passedTests: null,
        failedTests: null,
        skippedTests: null,
      }),
    };
  }

  const report: DeterministicVerificationReport | undefined =
    result.verificationReport || result.test?.verificationReport;
  const test: TestResult | undefined = result.test;
  const exec = result.execution || test;
  const rev = result.review;
  const wf = result.workflowState;
  const latestEvidence =
    wf?.testEvidence && wf.testEvidence.length > 0
      ? wf.testEvidence[wf.testEvidence.length - 1]
      : undefined;

  const originalCode =
    result.candidatePatch?.originalCode ?? result.fix?.candidatePatch?.originalCode ?? '';
  const codeUnchanged = originalCode.length > 0 && result.correctedCode.trim() === originalCode.trim();
  const hasProblems =
    result.status === 'error_found' &&
    (result.problems?.some((p) => p.severity === 'high' || p.severity === 'medium') ?? false);
  const noCandidate = status === 'no_candidate' || (hasProblems && codeUnchanged);

  const decision = evaluateVerificationDecision({
    noCandidate,
    hasValidNonEmptyCandidate: Boolean(
      result.correctedCode && result.correctedCode.trim().length > 0 && !noCandidate,
    ),
    staticValidationPassed: report?.staticValidation?.passed ?? test?.staticValidation?.passed ?? true,
    candidateModified: !codeUnchanged,
    originalSourceHash:
      report?.originalSourceHash ??
      test?.originalSourceHash ??
      wf?.originalSourceHash ??
      result.candidatePatch?.originalSourceHash,
    expectedOriginalSourceHash: wf?.originalSourceHash,
    candidateSourceHash:
      report?.candidateSourceHash ??
      test?.candidateSourceHash ??
      latestEvidence?.candidateSourceHash ??
      wf?.candidateSourceHash ??
      result.candidatePatch?.candidateSourceHash,
    expectedCandidateSourceHash: wf?.candidateSourceHash,
    workflowId:
      report?.workflowId ??
      test?.workflowId ??
      latestEvidence?.workflowId ??
      result.workflowId ??
      wf?.workflowId,
    expectedWorkflowId: wf?.workflowId ?? result.workflowId,
    executionAttempted: Boolean(exec?.attempted),
    executionUnavailable: Boolean(exec?.unavailable),
    executionProvider:
      report?.runtimeExecution?.executionProvider ??
      test?.executionProvider ??
      latestEvidence?.executionProvider,
    trustedExecutionProvider:
      report?.runtimeExecution?.trustedExecutionProvider ??
      test?.trustedExecutionProvider ??
      latestEvidence?.trustedExecutionProvider,
    baselineReproduced: Boolean(
      report?.runtimeExecution?.baselineReproduced ??
      test?.baselineReproduced ??
      latestEvidence?.baselineReproduced,
    ),
    candidateRuntimeSuccess: Boolean(exec?.success),
    verificationKind:
      report?.runtimeExecution?.verificationKind ??
      test?.verificationKind ??
      exec?.verificationKind ??
      'none',
    behavioralTestsPassed: Boolean(
      report?.runtimeExecution?.assertionSuitePassed ??
      test?.behavioralTestsPassed ??
      latestEvidence?.behavioralTestsPassed,
    ),
    regressionTestsPassed: Boolean(
      report?.runtimeExecution?.regressionTestsPassed ??
      test?.regressionTestsPassed ??
      latestEvidence?.regressionTestsPassed,
    ),
    totalTests:
      report?.runtimeExecution?.totalTests ?? test?.totalTests ?? latestEvidence?.totalTests ?? null,
    passedTests:
      report?.runtimeExecution?.passedTests ?? test?.passedTests ?? latestEvidence?.passedTests ?? null,
    failedTests:
      report?.runtimeExecution?.failedTests ?? test?.failedTests ?? latestEvidence?.failedTests ?? null,
    skippedTests:
      report?.runtimeExecution?.skippedTests ??
      test?.skippedTests ??
      latestEvidence?.skippedTests ??
      null,
    baselineTestDefinitionHash:
      report?.runtimeExecution?.baselineTestDefinitionHash ??
      test?.baselineTestDefinitionHash ??
      latestEvidence?.baselineTestDefinitionHash,
    candidateTestDefinitionHash:
      report?.runtimeExecution?.candidateTestDefinitionHash ??
      test?.candidateTestDefinitionHash ??
      latestEvidence?.candidateTestDefinitionHash,
    testDefinitionsConsistent:
      report?.runtimeExecution?.testDefinitionsConsistent ??
      test?.testDefinitionsConsistent ??
      latestEvidence?.testDefinitionsConsistent,
    untrustedSentinelForged: Boolean(
      report?.runtimeExecution?.untrustedSentinelForged ?? test?.untrustedSentinelForged,
    ),
    requireReviewerApproval: true,
    reviewerApproved: Boolean(rev?.approved),
    reviewerRejected: rev?.disposition === 'rejected',
  });

  return {
    verificationStatus: status === 'failed' ? 'failed' : decision.verificationStatus,
    decision,
  };
}
