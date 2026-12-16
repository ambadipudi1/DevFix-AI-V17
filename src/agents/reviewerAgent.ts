import { GoogleGenAI, Type } from '@google/genai';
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

export const REVIEWER_SYSTEM_INSTRUCTION = `You are the Independent Reviewer Agent in DevFix AI.

Audit independently:
- original source code & Analyzer findings
- unified diff scope and minimal-change discipline
- candidate corrected code & static candidate validation checks
- Tester results (smoke run, assertion checks, execution availability)

Rules:
- Never approve when Tester execution failed.
- Never approve when static candidate validation failed (syntax regression, unresolved repairable defect, silent suppression, missing API function).
- Never approve when runtime execution was skipped or unavailable (mark candidate unverified instead).
- Never approve when a high/medium diagnosed defect remains unchanged in candidate code.

Return structured JSON.`;

const REVIEW_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    approved: {
      type: Type.BOOLEAN,
      description: 'True only if the solution solves the problem, passes static validation, and runtime verification succeeded; false otherwise',
    },
    summary: {
      type: Type.STRING,
      description: 'Concise independent review evaluation summary',
    },
    remainingIssues: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      description: 'Any remaining bugs, edge cases, unverified paths, or regressions',
    },
    recommendations: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      description: 'Guidance if rejected/unverified, or final verification notes',
    },
  },
  required: ['approved', 'summary', 'remainingIssues', 'recommendations'],
};

/**
 * Independent deterministic review audit & evidence gate shared by Gemini post-validation
 * and offline fallback. Audits diff scope, static validation, and runtime verification proof.
 */
export function evaluateCandidateReview(
  originalCode: string,
  analysis: AnalysisResult,
  fix: FixResult,
  test: TestResult,
  language?: string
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

  const auditChecklist: ReviewAuditCheck[] = [];

  auditChecklist.push({
    id: 'diff_scope',
    label: 'Minimal Diff Audit',
    status: codeUnchanged
      ? hasBlockingDefect
        ? 'warn'
        : 'pass'
      : 'pass',
    details: codeUnchanged
      ? hasBlockingDefect
        ? 'Zero diff lines changed despite diagnosed defect.'
        : 'Source cleanly preserved with 0 modifications.'
      : `Modified patch scope: +${addedLines} / -${removedLines} line changes.`,
  });

  const suppressCheck = staticValidation.checks.find((c) => c.id === 'no_silent_suppression');
  auditChecklist.push({
    id: 'static_validation',
    label: 'Static Syntax & Defect Resolution',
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
    label: 'Runtime Sandbox Execution',
    status: test.unavailable || !test.attempted
      ? 'unverified'
      : test.success
      ? 'pass'
      : 'fail',
    details: test.unavailable
      ? 'Host execution is disabled by default safety policy.'
      : !test.attempted
      ? test.reason || 'Runtime execution skipped.'
      : test.success
      ? `Runtime execution passed (exit ${test.exitCode ?? 0}, ${test.verificationKind || 'smoke'}).`
      : test.timedOut
      ? 'Runtime execution timed out.'
      : `Runtime execution failed (exit ${test.exitCode ?? 1}).`,
  });

  const generatedCount = test.generatedTests
    ? test.generatedTests.regressionTests.length + test.generatedTests.edgeCaseTests.length
    : 0;
  auditChecklist.push({
    id: 'test_coverage',
    label: 'Regression & Edge-Case Assertion Strength',
    status: !test.attempted || test.unavailable
      ? 'unverified'
      : test.verificationKind === 'assertion'
      ? test.success
        ? 'pass'
        : 'fail'
      : 'warn',
    details:
      test.verificationKind === 'assertion'
        ? test.success
          ? `Executed generated assertion checks (${generatedCount} regression/edge cases planned).`
          : 'Generated regression/edge-case assertion checks failed.'
        : test.attempted
        ? `Passed smoke execution only (${generatedCount} regression/edge-case spec(s) drafted).`
        : `Static checks only; ${generatedCount} regression/edge-case spec(s) drafted for local test verification.`,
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
      summary: awaitingClarification
        ? fix.explanation ||
          `No safe automatic patch produced for "${defectTitle}"; clarification or manual review required.`
        : `No candidate patch was produced for "${defectTitle}"; manual fix required.`,
      remainingIssues: [defectTitle],
      recommendations: [
        ...(fix.clarificationRequested ? [fix.clarificationRequested] : []),
        'Apply an explicit targeted fix for the reported defect and verify with unit tests.',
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
      summary: test.timedOut
        ? 'Candidate rejected because runtime verification timed out.'
        : test.verificationKind === 'assertion'
        ? 'Candidate rejected because runtime assertion tests failed.'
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

  // 3. Static candidate validation failed on a modified candidate (syntax regression / unresolved repairable AST defect / silent suppression / signature removal)
  if (!staticValidation.passed && !codeUnchanged) {
    const failedLabels = staticValidation.checks
      .filter((c) => !c.passed)
      .map((c) => `${c.label}: ${c.details}`);
    return {
      approved: false,
      changeRequested: true,
      disposition: 'rejected',
      verificationStatus: 'failed',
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

  // 4. Runtime execution unavailable or skipped -> must stay unverified (never approve)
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
      summary: `${diagLabel}, but candidate verification could not be completed because ${execReason}.`,
      remainingIssues: [`Runtime verification unperformed (${execReason}).`],
      recommendations: [
        generatedCount > 0
          ? `Run the ${generatedCount} generated regression & edge-case tests locally before applying.`
          : 'Run your local unit/integration test suite against the candidate before applying.',
      ],
      auditChecklist,
      riskLevel: 'medium',
      independentAssessment: `Static checks passed (+${addedLines}/-${removedLines}); final behavioral verification remains unverified due to unavailable/skipped runtime execution.`,
      diffSummary,
    };
  }

  // 5. Runtime execution attempted & succeeded + static validation passed
  const isAssertionVerified = test.verificationKind === 'assertion';
  return {
    approved: true,
    changeRequested: false,
    disposition: 'approved',
    verificationStatus: 'verified',
    summary: isAssertionVerified
      ? 'Candidate passed static validation and automated regression/edge-case assertion verification.'
      : 'Candidate passed runtime smoke execution (exit 0) with static checks clean. Add full project tests for deeper coverage.',
    remainingIssues: [],
    recommendations: isAssertionVerified
      ? ['Archive generated regression cases into the repository test suite.']
      : ['Confirm edge-case behavior with assertion-based unit tests.'],
    auditChecklist,
    riskLevel: isAssertionVerified ? 'low' : 'medium',
    independentAssessment: isAssertionVerified
      ? `Approved: diff (+${addedLines}/-${removedLines}) passed static validation and generated regression/edge-case assertions.`
      : `Approved (smoke): diff (+${addedLines}/-${removedLines}) passed static checks and smoke run.`,
    diffSummary,
  };
}

export async function runReviewerAgent(
  ai: GoogleGenAI | null,
  language: string,
  originalCode: string,
  analysis: AnalysisResult,
  fix: FixResult,
  test: TestResult,
  trace?: { requestId?: string; userId?: string; signal?: AbortSignal }
): Promise<ReviewResult> {
  if (trace?.signal?.aborted) {
    const err = new Error('Reviewer Agent aborted by caller.');
    err.name = 'AbortError';
    throw err;
  }

  const evidenceGate = evaluateCandidateReview(originalCode, analysis, fix, test, language);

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

Tester Agent Results:
Status: ${test.status || (test.attempted ? (test.success ? 'passed' : 'failed') : 'skipped')}
Attempted Execution: ${test.attempted}
Unavailable: ${Boolean(test.unavailable)}
Verification Kind: ${test.verificationKind || 'none'}
Exit Code: ${test.exitCode ?? 'N/A'}
Timed Out: ${Boolean(test.timedOut)}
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

    // Deterministic gate overrides LLM optimism whenever execution failed, static validation failed, was skipped/unavailable, or defect wasn't fixed
    const approved = evidenceGate.approved && Boolean(parsed.approved);
    const disposition: ReviewResult['disposition'] = approved
      ? 'approved'
      : evidenceGate.disposition === 'rejected' || !Boolean(parsed.approved)
      ? evidenceGate.disposition === 'unverified'
        ? 'unverified'
        : 'rejected'
      : 'unverified';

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
