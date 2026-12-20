import type { AgentModel } from '../../server/services/localModel';
import { Type } from '@google/genai';
import {
  AnalysisResult,
  FixResult,
  ReviewAuditCheck,
  ReviewResult,
  TestResult,
} from '../types';
import { callGeminiWithRetry } from '../services/geminiClient';
import { config } from '../../server/config/env';
import { computeUnifiedDiff } from './analysis/diffEngine';
import { validateCandidateStatically } from './verification/staticCandidateValidator';
import { computeSha256 } from './analysis/candidatePatchEngine';
import { evaluateVerificationDecision } from './verification/verificationPolicy';

export const REVIEWER_SYSTEM_INSTRUCTION = `You are the Independent Reviewer Agent in DevFix AI.

Audit independently:
- original source code & Analyzer findings
- unified diff scope and minimal-change discipline
- candidate corrected code & static candidate validation checks
- Tester results (static assessment, smoke execution, behavioral verification, regression verification, baseline reproduction, hash binding, execution provider trust)

Rules:
- Never approve when Tester execution failed.
- Never approve when only smoke execution (exit 0) passed without behavioral & regression assertions.
- Never approve when baseline failure reproduction, positive non-zero test counts, hash consistency, or trusted execution provenance is missing.
- Never approve when static candidate validation failed.
- Never approve when runtime execution was skipped or unavailable (mark unverified / insufficient_evidence).

Return structured JSON.`;

const REVIEW_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    approved: {
      type: Type.BOOLEAN,
      description: 'True only if static checks, baseline reproduction, behavioral assertions, regression tests, and trusted execution provenance all passed; false otherwise',
    },
    summary: {
      type: Type.STRING,
      description: 'Concise independent review evaluation summary',
    },
    remainingIssues: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      description: 'Any remaining bugs, edge cases, unverified paths, or missing verification evidence',
    },
    recommendations: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      description: 'Guidance if insufficient_evidence/rejected/unverified, or final verification notes',
    },
  },
  required: ['approved', 'summary', 'remainingIssues', 'recommendations'],
};

/**
 * Independent deterministic review audit & strict verification gate (Phase C3.1).
 * Distinguishes:
 * - Static assessment
 * - Smoke execution
 * - Behavioral verification
 * - Regression verification
 * - Insufficient evidence
 */
export function evaluateCandidateReview(
  originalCode: string,
  analysis: AnalysisResult,
  fix: FixResult,
  test: TestResult,
  language?: string,
  context?: { expectedWorkflowId?: string; expectedCandidateHash?: string }
): ReviewResult {
  const effectiveLang =
    language || analysis.language || test.verificationReport?.language || 'Python';

  const diff = computeUnifiedDiff(originalCode, fix.correctedCode, 'candidate');
  const addedLines = diff.changedLines.filter((c) => c.type === 'add').length;
  const removedLines = diff.changedLines.filter((c) => c.type === 'remove').length;
  const diffSummary = {
    addedLines,
    removedLines,
    changedEntries: diff.changedLines.length,
  };

  const staticValidation =
    test.staticValidation ||
    validateCandidateStatically({
      language: effectiveLang,
      originalCode,
      candidateCode: fix.correctedCode,
      analysis,
    });

  const hasBlockingDefect =
    analysis.status === 'error_found' &&
    analysis.problems.some((p) => p.severity === 'high' || p.severity === 'medium');
  const codeUnchanged = fix.correctedCode.trim() === originalCode.trim();
  const remainingDefectUnfixed = hasBlockingDefect && codeUnchanged;

  const originalHash =
    test.originalSourceHash ||
    test.verificationReport?.originalSourceHash ||
    computeSha256(originalCode || '');
  const actualCandidateHash = computeSha256(fix.correctedCode || '');
  const testCandidateHash =
    test.candidateSourceHash || test.verificationReport?.candidateSourceHash;

  const rt = test.verificationReport?.runtimeExecution;
  const baselineReproduced = Boolean(
    test.baselineReproduced ?? rt?.baselineReproduced
  );
  const behavioralTestsPassed = Boolean(
    test.behavioralTestsPassed ?? rt?.assertionSuitePassed
  );
  const regressionTestsPassed = Boolean(
    test.regressionTestsPassed ?? rt?.regressionTestsPassed
  );
  const totalTests = test.totalTests ?? rt?.totalTests ?? null;
  const passedTests = test.passedTests ?? rt?.passedTests ?? null;
  const failedTests = test.failedTests ?? rt?.failedTests ?? null;
  const skippedTests = test.skippedTests ?? rt?.skippedTests ?? null;
  const executionProvider = test.executionProvider ?? rt?.executionProvider;
  const trustedExecutionProvider =
    test.trustedExecutionProvider ?? rt?.trustedExecutionProvider;
  const baselineTestDefinitionHash =
    test.baselineTestDefinitionHash ?? rt?.baselineTestDefinitionHash;
  const candidateTestDefinitionHash =
    test.candidateTestDefinitionHash ?? rt?.candidateTestDefinitionHash;
  const testDefinitionsConsistent =
    test.testDefinitionsConsistent ?? rt?.testDefinitionsConsistent;
  const untrustedSentinelForged = Boolean(
    test.untrustedSentinelForged ?? rt?.untrustedSentinelForged
  );
  const reportWorkflowId =
    test.workflowId ?? test.verificationReport?.workflowId;

  const decision = evaluateVerificationDecision({
    noCandidate: remainingDefectUnfixed || fix.correctedCode.trim().length === 0,
    hasValidNonEmptyCandidate:
      fix.correctedCode.trim().length > 0 && !remainingDefectUnfixed && staticValidation.passed,
    staticValidationPassed: staticValidation.passed,
    candidateModified: !codeUnchanged,
    originalSourceHash: originalHash,
    expectedOriginalSourceHash: computeSha256(originalCode || ''),
    candidateSourceHash: testCandidateHash,
    expectedCandidateSourceHash: context?.expectedCandidateHash || actualCandidateHash,
    workflowId: reportWorkflowId,
    expectedWorkflowId: context?.expectedWorkflowId || reportWorkflowId,
    executionAttempted: Boolean(test.attempted),
    executionUnavailable: Boolean(test.unavailable),
    executionProvider,
    trustedExecutionProvider,
    baselineReproduced,
    candidateRuntimeSuccess: Boolean(test.success),
    verificationKind: test.verificationKind || rt?.verificationKind || 'none',
    behavioralTestsPassed,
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

  const auditChecklist: ReviewAuditCheck[] = [];

  auditChecklist.push({
    id: 'diff_scope',
    label: 'Minimal Diff & Hash Binding',
    status: codeUnchanged
      ? hasBlockingDefect
        ? 'warn'
        : 'pass'
      : testCandidateHash && testCandidateHash !== actualCandidateHash
      ? 'fail'
      : 'pass',
    details:
      testCandidateHash && testCandidateHash !== actualCandidateHash
        ? 'Evidence candidate hash does not match current candidate code.'
        : codeUnchanged
        ? hasBlockingDefect
          ? 'Zero diff lines changed despite diagnosed defect.'
          : 'Source cleanly preserved with 0 modifications.'
        : `Modified patch scope: +${addedLines} / -${removedLines} line changes.`,
  });

  const suppressCheck = staticValidation.checks.find((c) => c.id === 'no_silent_suppression');
  auditChecklist.push({
    id: 'static_validation',
    label: 'Static Assessment & Defect Resolution',
    status: staticValidation.passed ? 'pass' : 'fail',
    details: staticValidation.summary,
  });

  auditChecklist.push({
    id: 'error_suppression_guard',
    label: 'No Silent Error Suppression',
    status: suppressCheck?.passed !== false ? 'pass' : 'fail',
    details:
      suppressCheck?.details || 'No broad try/except or empty catch suppression wrappers added.',
  });

  auditChecklist.push({
    id: 'runtime_verification',
    label: 'Trusted Sandbox & Baseline Reproduction',
    status:
      test.unavailable || !test.attempted
        ? 'unverified'
        : !test.success
        ? 'fail'
        : baselineReproduced && trustedExecutionProvider
        ? 'pass'
        : 'warn',
    details: test.unavailable
      ? 'Host execution is disabled by default safety policy.'
      : !test.attempted
      ? test.reason || 'Runtime execution skipped.'
      : !test.success
      ? test.timedOut
        ? 'Runtime execution timed out.'
        : `Runtime execution failed (exit ${test.exitCode ?? 1}).`
      : !trustedExecutionProvider
      ? `Untrusted or unknown execution provider (${executionProvider || 'unknown'}).`
      : !baselineReproduced
      ? 'Baseline original failure was not reproduced prior to verification.'
      : `Executed cleanly by ${executionProvider} with baseline failure reproduced.`,
  });

  const generatedCount = test.generatedTests
    ? test.generatedTests.regressionTests.length + test.generatedTests.edgeCaseTests.length
    : 0;
  auditChecklist.push({
    id: 'test_coverage',
    label: 'Behavioral & Regression Assertion Proof',
    status:
      !test.attempted || test.unavailable
        ? 'unverified'
        : decision.eligibleForVerified
        ? 'pass'
        : test.verificationKind === 'assertion' && !test.success
        ? 'fail'
        : 'warn',
    details: decision.eligibleForVerified
      ? `Verified ${passedTests}/${totalTests} behavioral & regression assertions (0 skipped, hashes consistent).`
      : test.verificationKind === 'smoke' && test.success
      ? `Smoke execution passed (exit 0) without behavioral assertions (${generatedCount} test spec(s) drafted); status stays unverified.`
      : decision.reason,
  });

  // 1. Blocking defect left completely unfixed
  if (remainingDefectUnfixed) {
    const defectTitle = analysis.problems[0]?.title || 'Diagnosed defect';
    const awaitingClarification = Boolean(
      (fix.clarificationRequested && fix.clarificationRequested.length > 0) ||
        fix.noCandidateReason
    );
    const canRetryWithExecution = Boolean(
      !test.unavailable && test.attempted && !awaitingClarification
    );
    return {
      approved: false,
      changeRequested: canRetryWithExecution,
      disposition: 'rejected',
      verificationStatus: test.attempted && !test.success ? 'failed' : 'no_candidate',
      verificationClassification: 'no_candidate',
      failedVerificationRequirements: decision.failedRequirements,
      summary: awaitingClarification
        ? fix.explanation ||
          `No safe automatic patch produced for "${defectTitle}"; clarification or manual review required.`
        : `No candidate patch was produced for "${defectTitle}"; manual fix required.`,
      remainingIssues: [defectTitle],
      recommendations: [
        ...(fix.clarificationRequested ? [fix.clarificationRequested] : []),
        'Apply an explicit targeted fix for the reported defect and verify with behavioral assertions.',
      ],
      auditChecklist,
      riskLevel: 'high',
      independentAssessment: `Independent Reviewer Audit flagged unresolved defect "${defectTitle}" with zero code changes.`,
      diffSummary,
    };
  }

  // 2. Runtime execution failed (including assertion failure)
  if (test.attempted && !test.success) {
    return {
      approved: false,
      changeRequested: true,
      disposition: 'rejected',
      verificationStatus: 'failed',
      verificationClassification: 'failed_verification',
      failedVerificationRequirements: decision.failedRequirements,
      summary: test.timedOut
        ? 'Candidate rejected because runtime verification timed out.'
        : test.verificationKind === 'assertion'
        ? 'Candidate rejected because runtime behavioral/regression assertion tests failed.'
        : 'Candidate rejected because runtime smoke execution failed.',
      remainingIssues: [
        test.stderr?.trim() || test.reason || `Execution exited with code ${test.exitCode ?? 1}.`,
      ],
      recommendations: [
        'Inspect failing assertion/stderr output and revise the candidate fix before re-testing.',
      ],
      auditChecklist,
      riskLevel: 'high',
      independentAssessment: `Independent Reviewer Audit rejected attempt due to runtime ${
        test.timedOut ? 'timeout' : 'failure'
      } across ${diffSummary.changedEntries} diff line(s).`,
      diffSummary,
    };
  }

  // 3. Static candidate validation failed on a modified candidate
  if (!staticValidation.passed && !codeUnchanged) {
    const failedLabels = staticValidation.checks
      .filter((c) => !c.passed)
      .map((c) => `${c.label}: ${c.details}`);
    return {
      approved: false,
      changeRequested: true,
      disposition: 'rejected',
      verificationStatus: 'failed',
      verificationClassification: 'failed_verification',
      failedVerificationRequirements: decision.failedRequirements,
      summary: `Candidate rejected by independent static validation audit (${failedLabels[0] || staticValidation.summary}).`,
      remainingIssues: failedLabels,
      recommendations: [
        'Resolve all syntax/regression/unresolved AST validation checks before re-submitting.',
      ],
      auditChecklist,
      riskLevel: 'high',
      independentAssessment: `Independent Reviewer Audit rejected modified candidate (+${addedLines}/-${removedLines}) after failing static validation checks.`,
      diffSummary,
    };
  }

  // 4. Runtime execution unavailable or skipped -> unverified (static assessment only)
  if (!test.attempted || test.unavailable) {
    const diagLabel =
      analysis.status === 'no_error'
        ? 'No known defect patterns flagged by static analysis'
        : codeUnchanged
        ? 'Diagnosed issues could not be safely auto-rewritten'
        : 'Candidate fix passed static AST/structural validation';
    const execReason = test.unavailable
      ? 'host execution is disabled by server safety policy'
      : test.reason || 'runtime execution was skipped';

    return {
      approved: false,
      changeRequested: false,
      disposition: 'unverified',
      verificationStatus: codeUnchanged && analysis.status !== 'no_error' ? 'no_candidate' : 'unverified',
      verificationClassification: decision.classification,
      failedVerificationRequirements: decision.failedRequirements,
      summary: `${diagLabel}, but candidate verification could not be completed because ${execReason}.`,
      remainingIssues: [`Runtime verification unperformed (${execReason}).`],
      recommendations: [
        generatedCount > 0
          ? `Run the ${generatedCount} generated regression & edge-case tests locally before applying.`
          : 'Run your local behavioral & regression test suite against the candidate before applying.',
      ],
      auditChecklist,
      riskLevel: 'medium',
      independentAssessment: `Static assessment passed (+${addedLines}/-${removedLines}); final behavioral verification remains unverified due to unavailable/skipped runtime execution.`,
      diffSummary,
    };
  }

  // 5. Runtime execution succeeded, but strict behavioral / regression / hash / provenance evidence is incomplete (e.g. smoke-only exit 0!)
  if (!decision.eligibleForVerified) {
    const isSmokeOnly = decision.classification === 'smoke_execution';
    return {
      approved: false,
      changeRequested: false,
      disposition: 'insufficient_evidence',
      verificationStatus: 'unverified',
      verificationClassification: decision.classification,
      failedVerificationRequirements: decision.failedRequirements,
      summary: isSmokeOnly
        ? 'Smoke execution passed (exit 0), but behavioral and regression test evidence is insufficient — candidate remains UNVERIFIED.'
        : `Runtime execution completed without complete verification proof (${decision.reason}); candidate remains UNVERIFIED.`,
      remainingIssues: decision.failedRequirements,
      recommendations: [
        'Reproduce the baseline failure against the same test definitions and pass positive behavioral + regression assertions with 0 skipped tests.',
      ],
      auditChecklist,
      riskLevel: 'medium',
      independentAssessment: isSmokeOnly
        ? `Smoke execution passed (+${addedLines}/-${removedLines}), but exit code 0 alone does not prove logical correctness (insufficient_evidence).`
        : `Insufficient verification evidence: ${decision.reason}`,
      diffSummary,
    };
  }

  // 6. All strict invariants satisfied (baseline reproduced, behavioral + regression assertions passed, positive counts, 0 skipped, consistent hashes, trusted provider)
  return {
    approved: true,
    changeRequested: false,
    disposition: 'approved',
    verificationStatus: 'verified',
    verificationClassification: decision.classification,
    failedVerificationRequirements: [],
    summary: `Candidate verified: baseline failure reproduced, ${passedTests}/${totalTests} behavioral & regression assertions passed (0 skipped) under trusted execution.`,
    remainingIssues: [],
    recommendations: ['Archive generated regression cases into the repository test suite.'],
    auditChecklist,
    riskLevel: 'low',
    independentAssessment: `Approved (${decision.classification}): diff (+${addedLines}/-${removedLines}) passed static validation, baseline reproduction, behavioral assertions, and regression checks.`,
    diffSummary,
  };
}

export async function runReviewerAgent(
  ai: AgentModel | null,
  language: string,
  originalCode: string,
  analysis: AnalysisResult,
  fix: FixResult,
  test: TestResult,
  trace?: { requestId?: string; userId?: string; signal?: AbortSignal; workflowId?: string }
): Promise<ReviewResult> {
  if (trace?.signal?.aborted) {
    const err = new Error('Reviewer Agent aborted by caller.');
    err.name = 'AbortError';
    throw err;
  }

  const evidenceGate = evaluateCandidateReview(originalCode, analysis, fix, test, language, {
    expectedWorkflowId: trace?.workflowId,
  });

  if (!ai) {
    return evidenceGate;
  }

  const prompt = `
Programming Language: ${language}

Original Source Code:
\`\`\`${language.toLowerCase()}
${originalCode}
\`\`\`

Analyzer Agent Findings:
Status: ${analysis.status}
Summary: ${analysis.summary}
Problems: ${JSON.stringify(analysis.problems)}

Fixer Agent Candidate:
\`\`\`${language.toLowerCase()}
${fix.correctedCode}
\`\`\`
Changes Made: ${JSON.stringify(fix.changes)}
Explanation: ${fix.explanation}

Static Candidate Validation:
${test.staticValidation ? JSON.stringify(test.staticValidation) : 'Evaluated by deterministic gate'}

Tester Agent Results & Verification Classification:
Classification: ${evidenceGate.verificationClassification}
Status: ${test.status || (test.attempted ? (test.success ? 'passed' : 'failed') : 'skipped')}
Attempted Execution: ${test.attempted}
Unavailable: ${Boolean(test.unavailable)}
Verification Kind: ${test.verificationKind || 'none'}
Baseline Reproduced: ${Boolean(test.baselineReproduced)}
Test Counts: passed=${test.passedTests ?? 'unknown'}, total=${test.totalTests ?? 'unknown'}, skipped=${test.skippedTests ?? 'unknown'}
Trusted Execution Provider: ${Boolean(test.trustedExecutionProvider)} (${test.executionProvider || 'unknown'})
Exit Code: ${test.exitCode ?? 'N/A'}
Standard Output: ${test.stdout || '(None)'}
Standard Error: ${test.stderr || '(None)'}
Note/Reason: ${test.reason || 'None'}

Evaluate candidate disposition independently and return structured JSON.
`;

  try {
    const response = await callGeminiWithRetry(
      ai,
      {
        model: config.geminiModel,
        contents: prompt,
        config: {
          systemInstruction: REVIEWER_SYSTEM_INSTRUCTION,
          responseMimeType: 'application/json',
          responseSchema: REVIEW_SCHEMA,
        },
      },
      2,
      trace?.requestId || 'reviewer_run',
      'ReviewerAgent',
      undefined,
      trace?.signal
    );

    if (trace?.signal?.aborted) {
      const err = new Error('Reviewer Agent aborted by caller.');
      err.name = 'AbortError';
      throw err;
    }

    const text = response.text;
    if (!text) {
      throw new Error('Reviewer Agent returned an empty response.');
    }

    const parsed = JSON.parse(text);

    // Deterministic gate ALWAYS overrides optimistic LLM claims when behavioral/regression/hash/provider/baseline proof is missing
    const approved = evidenceGate.approved && Boolean(parsed.approved);
    const disposition: ReviewResult['disposition'] = approved
      ? 'approved'
      : evidenceGate.disposition === 'unverified' || evidenceGate.disposition === 'insufficient_evidence'
      ? evidenceGate.disposition
      : 'rejected';

    const changeRequested =
      !approved &&
      Boolean(
        evidenceGate.changeRequested ||
          (disposition === 'rejected' && test.attempted && !test.unavailable)
      );

    return {
      approved,
      changeRequested,
      disposition,
      verificationStatus: evidenceGate.verificationStatus,
      verificationClassification: evidenceGate.verificationClassification,
      failedVerificationRequirements: evidenceGate.failedVerificationRequirements,
      summary: approved
        ? String(parsed.summary || evidenceGate.summary)
        : evidenceGate.summary,
      remainingIssues: Array.from(
        new Set([
          ...evidenceGate.remainingIssues,
          ...(Array.isArray(parsed.remainingIssues) ? parsed.remainingIssues.map(String) : []),
        ])
      ),
      recommendations:
        Array.isArray(parsed.recommendations) && parsed.recommendations.length > 0
          ? parsed.recommendations.map(String)
          : evidenceGate.recommendations,
      auditChecklist: evidenceGate.auditChecklist,
      independentAssessment: evidenceGate.independentAssessment,
      riskLevel: evidenceGate.riskLevel,
      diffSummary: evidenceGate.diffSummary,
    };
  } catch (err: any) {
    if (err?.name === 'AbortError' || trace?.signal?.aborted) {
      throw err;
    }
    console.info('[Reviewer Agent Notice] Using deterministic evidence-based reviewer gate.');
    return evidenceGate;
  }
}
