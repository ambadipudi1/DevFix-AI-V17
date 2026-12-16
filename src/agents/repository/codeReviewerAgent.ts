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
  const combinedDiff = diffs.map((d) => d.unifiedDiff).join('\n\n');
  const executionUnavailable = Boolean(testResult.unavailable || regressionResult.unavailable);
  const allTestsPassed = !executionUnavailable && testResult.success && regressionResult.success;

  if (executionUnavailable) {
    return {
      approved: false,
      verified: false,
      summary:
        'Candidate diff prepared in read-only mode. Runtime reproduction and regression test execution were unavailable because host command execution is disabled; manual review is required before applying.',
      riskLevel: 'medium',
      concerns: [
        'Runtime verification was not executed on host (read-only mode).',
        ...(combinedDiff ? [] : ['No file diff was produced for the candidate patch.']),
      ],
      recommendations: [
        'Inspect the unified diff and run your project test suite locally or in CI before applying.',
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

Regression Test Suite Result:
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
        return {
          approved: Boolean(parsed.approved) && allTestsPassed,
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
      ? 'Patch verified by reproduction and regression test execution with 0 detected regressions.'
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
