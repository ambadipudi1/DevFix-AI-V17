import { GoogleGenAI, Type } from '@google/genai';
import { AnalysisResult, FixResult, ReviewResult, TestResult } from '../types';
import { callGeminiWithRetry } from '../services/geminiClient';
import { config } from '../../server/config/env';

export const REVIEWER_SYSTEM_INSTRUCTION = `You are the Reviewer Agent in DevFix AI.

Review:
- original code
- Analyzer findings
- candidate corrected code
- Tester results (produced via MCP run_code tool)

Determine whether the candidate resolves the identified problem.

Rules:
- Never approve when Tester execution failed.
- Never approve when runtime execution was skipped or unavailable (mark candidate unverified instead).
- Never approve when a high/medium diagnosed defect remains completely unchanged in the candidate code.

Return structured JSON.`;

const REVIEW_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    approved: {
      type: Type.BOOLEAN,
      description: 'True only if the solution solves the problem and runtime verification succeeded; false otherwise',
    },
    summary: {
      type: Type.STRING,
      description: 'Concise review evaluation summary',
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
 * Single deterministic review policy shared by Gemini post-validation and offline fallback.
 * Guarantees approval, disposition, summary, and verification flags derive from the same evidence.
 */
export function evaluateCandidateReview(
  originalCode: string,
  analysis: AnalysisResult,
  fix: FixResult,
  test: TestResult
): ReviewResult {
  const hasBlockingDefect =
    analysis.status === 'error_found' &&
    analysis.problems.some((p) => p.severity === 'high' || p.severity === 'medium');
  const codeUnchanged = fix.correctedCode.trim() === originalCode.trim();
  const remainingDefectUnfixed = hasBlockingDefect && codeUnchanged;

  if (remainingDefectUnfixed) {
    const defectTitle = analysis.problems[0]?.title || 'Diagnosed defect';
    return {
      approved: false,
      disposition: 'rejected',
      verificationStatus: test.attempted && !test.success ? 'failed' : 'no_candidate',
      summary: `No candidate patch was produced for "${defectTitle}"; manual fix required.`,
      remainingIssues: [defectTitle],
      recommendations: [
        'Apply an explicit targeted fix for the reported defect and verify with unit tests.',
      ],
    };
  }

  if (test.attempted && !test.success) {
    return {
      approved: false,
      disposition: 'rejected',
      verificationStatus: 'failed',
      summary: 'Candidate rejected because runtime smoke execution failed.',
      remainingIssues: [
        test.stderr?.trim() || test.reason || `Execution exited with code ${test.exitCode ?? 1}.`,
      ],
      recommendations: [
        'Inspect the runtime error output and revise the candidate fix before re-testing.',
      ],
    };
  }

  if (!test.attempted || test.unavailable) {
    const diagLabel =
      analysis.status === 'no_error'
        ? 'No known defect patterns flagged by static analysis'
        : codeUnchanged
        ? 'Diagnosed issues could not be safely auto-rewritten'
        : 'Candidate fix prepared by analysis';
    const execReason = test.unavailable
      ? 'host execution is disabled by server safety policy'
      : test.reason || 'runtime execution was skipped';

    return {
      approved: false,
      disposition: 'unverified',
      verificationStatus: codeUnchanged && analysis.status !== 'no_error' ? 'no_candidate' : 'unverified',
      summary: `${diagLabel}, but candidate verification could not be completed because ${execReason}.`,
      remainingIssues: [`Runtime verification unperformed (${execReason}).`],
      recommendations: [
        'Run your local unit/integration test suite against the candidate before applying.',
      ],
    };
  }

  // test.attempted && test.success && !remainingDefectUnfixed
  return {
    approved: true,
    disposition: 'approved',
    verificationStatus: 'verified',
    summary:
      'Candidate passed runtime smoke execution (exit 0) with no blocking defects remaining. Add assertion-based tests for full coverage.',
    remainingIssues: [],
    recommendations: [
      'Confirm edge-case behavior with assertion-based unit tests.',
    ],
  };
}

export async function runReviewerAgent(
  ai: GoogleGenAI,
  language: string,
  originalCode: string,
  analysis: AnalysisResult,
  fix: FixResult,
  test: TestResult
): Promise<ReviewResult> {
  const evidenceGate = evaluateCandidateReview(originalCode, analysis, fix, test);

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

Tester Agent Results:
Status: ${test.status || (test.attempted ? (test.success ? 'passed' : 'failed') : 'skipped')}
Attempted Execution: ${test.attempted}
Unavailable: ${Boolean(test.unavailable)}
Verification Kind: ${test.verificationKind || 'none'}
Exit Code: ${test.exitCode ?? 'N/A'}
Standard Output: ${test.stdout || '(None)'}
Standard Error: ${test.stderr || '(None)'}
Note/Reason: ${test.reason || 'None'}

Evaluate candidate disposition and return structured JSON.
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
      'reviewer_run',
      'ReviewerAgent'
    );

    const text = response.text;
    if (!text) {
      throw new Error('Reviewer Agent returned an empty response.');
    }

    const parsed = JSON.parse(text);

    // Deterministic gate overrides LLM optimism whenever execution failed, was skipped/unavailable, or defect wasn't fixed
    const approved = evidenceGate.approved && Boolean(parsed.approved);
    const disposition: ReviewResult['disposition'] = approved
      ? 'approved'
      : evidenceGate.disposition === 'rejected' || !Boolean(parsed.approved)
      ? evidenceGate.disposition === 'unverified'
        ? 'unverified'
        : 'rejected'
      : 'unverified';

    return {
      approved,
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
    };
  } catch {
    console.info('[Reviewer Agent Notice] Using deterministic evidence-based reviewer gate.');
    return evidenceGate;
  }
}
