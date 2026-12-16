import { GoogleGenAI, Type } from '@google/genai';
import { AnalysisResult, FixResult, ReviewResult, TestResult } from '../types';
import { callGeminiWithRetry } from '../services/geminiClient';
import { mcpClient } from '../services/mcpClient';
import { StaticAnalyzerFallback } from '../../server/services/staticAnalyzer';
import { config } from '../../server/config/env';

export const FIXER_SYSTEM_INSTRUCTION = `You are the Fixer Agent in DevFix AI.

You receive:
- original source code
- programming language
- Analyzer Agent findings
- (optional) MCP documentation search guidance
- (optional) Previous Test and Reviewer Agent feedback if this is a revision cycle

Generate the smallest useful correction that addresses the identified problems.
If no problem was found or no safe edit can be justified, keep originalCode unchanged.
Preserve intended behavior.
Do not claim that the correction has been tested.

Return structured JSON.`;

const FIX_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    correctedCode: {
      type: Type.STRING,
      description: 'The repaired, corrected source code (or original source if unchanged)',
    },
    changes: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      description: 'Specific list of changes made and why',
    },
    explanation: {
      type: Type.STRING,
      description: 'Concise explanation of the repair strategy',
    },
  },
  required: ['correctedCode', 'changes', 'explanation'],
};

export async function runFixerAgent(
  ai: GoogleGenAI,
  language: string,
  originalCode: string,
  analysis: AnalysisResult,
  previousTest?: TestResult,
  previousReview?: ReviewResult,
  toolsUsed?: Set<string>,
  trace?: { requestId?: string; userId?: string }
): Promise<FixResult> {
  let docContext = '';
  if (analysis.problems.length > 0 || analysis.errorTypes.length > 0) {
    try {
      const topIssue = analysis.problems[0]?.title || analysis.errorTypes[0] || language;
      const searchRes = await mcpClient.searchDocumentation(
        {
          query: `${language} ${topIssue}`,
          technology: language,
        },
        'Fixer',
        trace
      );
      toolsUsed?.add('search_documentation');
      if (searchRes.results.length > 0) {
        docContext = `
MCP Tool Context (search_documentation):
Reference: ${searchRes.results[0].title}
Official Guidance: ${searchRes.results[0].description}
${searchRes.results[0].snippet ? `Recommended Pattern:\n${searchRes.results[0].snippet}` : ''}
`;
      }
    } catch {
      // Continue without doc snippet
    }
  }

  let prompt = `
Programming Language: ${language}

Original Source Code:
\`\`\`${language.toLowerCase()}
${originalCode}
\`\`\`

Analyzer Agent Findings:
Status: ${analysis.status}
Summary: ${analysis.summary}
Identified Problems:
${JSON.stringify(analysis.problems, null, 2)}
Recommendations:
${JSON.stringify(analysis.recommendations, null, 2)}
${docContext}
`;

  if (previousTest || previousReview) {
    prompt += `
PREVIOUS ATTEMPT FEEDBACK (Please refine and improve):
${
  previousTest
    ? `Tester Result:
Status: ${previousTest.status || (previousTest.success ? 'passed' : 'failed')}
Exit Code: ${previousTest.exitCode ?? 'N/A'}
Standard Output: ${previousTest.stdout || '(None)'}
Standard Error: ${previousTest.stderr || '(None)'}`
    : ''
}

${
  previousReview
    ? `Reviewer Feedback:
Approved: ${previousReview.approved}
Summary: ${previousReview.summary}
Remaining Issues: ${JSON.stringify(previousReview.remainingIssues)}
Recommendations: ${JSON.stringify(previousReview.recommendations)}`
    : ''
}
`;
  }

  prompt += `
Generate the targeted minimal fix and return structured JSON.
`;

  try {
    const response = await callGeminiWithRetry(
      ai,
      {
        model: config.geminiModel,
        contents: prompt,
        config: {
          systemInstruction: FIXER_SYSTEM_INSTRUCTION,
          responseMimeType: 'application/json',
          responseSchema: FIX_SCHEMA,
        },
      },
      2,
      'fixer_run',
      'FixerAgent'
    );

    const text = response.text;
    if (!text) {
      throw new Error('Fixer Agent returned an empty response.');
    }

    const parsed = JSON.parse(text);
    const correctedCode =
      typeof parsed.correctedCode === 'string' && parsed.correctedCode.length > 0
        ? parsed.correctedCode
        : originalCode;

    return {
      correctedCode,
      changes: Array.isArray(parsed.changes) ? parsed.changes.map(String) : [],
      explanation: String(
        parsed.explanation ||
          (correctedCode === originalCode
            ? 'No code modification needed based on current findings.'
            : 'Proposed minimal targeted fix.')
      ),
    };
  } catch {
    console.info('[Fixer Agent Notice] Operating with heuristic fallback fixer.');
    const fallback = StaticAnalyzerFallback.analyze(language, originalCode);

    return {
      correctedCode: fallback.correctedCode ?? originalCode,
      changes: fallback.changes,
      explanation:
        fallback.correctedCode !== originalCode
          ? `${fallback.summary} (Heuristic candidate fix; requires verification.)`
          : fallback.summary,
    };
  }
}
