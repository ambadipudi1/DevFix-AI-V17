import { GoogleGenAI } from '@google/genai';
import { FileDiff } from '../../../mcp-server/types';
import { TestVerificationResult } from './testEngineerAgent';
import { RegressionCheckResult } from './regressionCheckerAgent';
import { callGeminiWithRetry } from '../../../server/services/geminiCaller';
import { config } from '../../../server/config/env';

export interface CodeReviewResult {
  approved: boolean;
  verified: boolean;
  summary: string;
  riskLevel: 'low' | 'medium' | 'high';
  concerns: string[];
  recommendations: string[];
}

export const REVIEWER_INSTRUCTION = `You are the Code Reviewer Agent in DevFix AI.
Review the generated unified diff, reproduction verification output, and regression suite results.
Determine if the patch is safe based strictly on observed test evidence.
CRITICAL:
- Do NOT approve if tests were not executed or failed.
- Evaluate riskLevel as "low", "medium", or "high" backed strictly by evidence.
- Return JSON.`;

export async function runCodeReviewerAgent(
  ai: GoogleGenAI | null,
  diffs: FileDiff[],
  testResult: TestVerificationResult,
  regressionResult: RegressionCheckResult
): Promise<CodeReviewResult> {
  const combinedDiff = diffs.map((d) => d.unifiedDiff).join('\n\n').trim();
  const hasEffectiveDiff = diffs.length > 0 && combinedDiff.length > 0;
  const executionUnavailable = Boolean(testResult.unavailable || regressionResult.unavailable);
  const noSkippedTests =
    regressionResult.skippedTests !== null &&
    regressionResult.skippedTests !== undefined &&
    regressionResult.skippedTests === 0;
  const trustedProviderOk =
    testResult.trustedProvider === true &&
    regressionResult.trustedExecutionProvider === true;
  const genuineTestCountsAvailable =
    regressionResult.totalTests !== null &&
    regressionResult.totalTests > 0 &&
    regressionResult.passedTests !== null &&
    regressionResult.passedTests > 0 &&
    regressionResult.failedTests !== null &&
    regressionResult.failedTests === 0 &&
    noSkippedTests &&
    regressionResult.verificationStatus === 'verified';

  const allTestsPassed =
    hasEffectiveDiff &&
    !executionUnavailable &&
    testResult.attempted &&
    testResult.success &&
    regressionResult.attempted &&
    regressionResult.success &&
    regressionResult.regressionsDetected === 0 &&
    genuineTestCountsAvailable &&
    trustedProviderOk;

  if (!hasEffectiveDiff) {
    return {
      approved: false,
      verified: false,
      summary: 'No candidate file modifications or unified diff were generated.',
      riskLevel: 'high',
      concerns: ['No candidate diff exists for review.'],
      recommendations: [
        'Inspect root cause findings and author a targeted patch before running verification.',
      ],
    };
  }

  if (executionUnavailable) {
    return {
      approved: false,
      verified: false,
      summary:
        'Candidate diff prepared in read-only mode. Runtime reproduction and regression test execution were unavailable because host command execution is disabled; manual review is required before applying.',
      riskLevel: 'medium',
      concerns: [
        'Runtime verification was not executed on host (read-only mode).',
      ],
      recommendations: [
        'Inspect the unified diff and run your project test suite locally or in CI before applying.',
      ],
    };
  }

  if (testResult.success && (!genuineTestCountsAvailable || !trustedProviderOk || regressionResult.verificationStatus === 'unverified')) {
    const reason =
      !trustedProviderOk
        ? 'Execution evidence did not come from a trusted test provider.'
        : regressionResult.skippedTests !== null && regressionResult.skippedTests > 0
        ? `Regression runner skipped ${regressionResult.skippedTests} required test(s); all required tests must run.`
        : regressionResult.totalTests === 0 || regressionResult.passedTests === 0
        ? 'Regression runner collected 0 passing tests, which cannot verify candidate correctness.'
        : 'Regression runner exited without parseable positive test counts; verification status remains unverified.';
    return {
      approved: false,
      verified: false,
      summary: `Candidate patch remains UNVERIFIED: ${reason}`,
      riskLevel: 'medium',
      concerns: [reason],
      recommendations: [
        'Configure a trusted test runner reporting non-zero passing assertions with zero skipped tests.',
      ],
    };
  }

  if (ai && allTestsPassed) {
    try {
      const prompt = `Review this proposed repository patch:
Unified Diff:
${combinedDiff}

Reproduction Test Verification:
${testResult.output}

Regression Test Suite Result (${regressionResult.passedTests}/${regressionResult.totalTests} passed):
${regressionResult.stdout}

Return JSON:
{
  "approved": boolean,
  "summary": "Evidence-backed summary of the review",
  "riskLevel": "low" | "medium" | "high",
  "concerns": ["Any potential concern or empty array if none"],
  "recommendations": ["Best practices suggestion"]
}`;

      const res = await callGeminiWithRetry(ai, {
        model: config.geminiModel,
        contents: prompt,
        config: {
          systemInstruction: REVIEWER_INSTRUCTION,
          responseMimeType: 'application/json',
        },
      });

      if (res.text) {
        const parsed = JSON.parse(res.text);
        const approved = Boolean(parsed.approved) && allTestsPassed;
        return {
          approved,
          verified: allTestsPassed,
          summary: String(parsed.summary || 'Review completed.'),
          riskLevel: parsed.riskLevel === 'high' || parsed.riskLevel === 'medium' ? parsed.riskLevel : 'low',
          concerns: Array.isArray(parsed.concerns) ? parsed.concerns : [],
          recommendations: Array.isArray(parsed.recommendations) ? parsed.recommendations : [],
        };
      }
    } catch {
      // fall through to deterministic evidence-based review
    }
  }

  return {
    approved: allTestsPassed,
    verified: allTestsPassed,
    summary: allTestsPassed
      ? `Patch verified by reproduction and ${regressionResult.passedTests}/${regressionResult.totalTests} passing regression assertions with 0 detected regressions.`
      : 'Patch unapproved due to reproduction test failure or detected regressions.',
    riskLevel: allTestsPassed ? 'low' : 'high',
    concerns: allTestsPassed
      ? []
      : ['Reproduction verification or regression test suite reported failures.'],
    recommendations: [
      'Ensure input validation and regression tests cover boundary conditions.',
    ],
  };
}
