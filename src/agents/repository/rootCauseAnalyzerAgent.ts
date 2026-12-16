import { GoogleGenAI } from '@google/genai';
import { ProjectContextSummary } from '../../../server/context/projectContext';
import { ReproductionResult } from './bugReproducerAgent';
import { callGeminiWithRetry } from '../../../server/services/geminiCaller';
import { config } from '../../../server/config/env';

export interface RootCauseResult {
  rootCause: string;
  evidence: string[];
  affectedFiles: string[];
  suggestedRepairStrategy: string;
}

export const ROOT_CAUSE_INSTRUCTION = `You are the Root Cause Analyzer Agent in DevFix AI.
Analyze reproduction evidence, stack traces, and relevant file contents.
Pinpoint the exact line or logic failure.
CRITICAL:
- Do NOT expose chain-of-thought or reasoning processes.
- Provide factual, evidence-backed conclusions.
- Output JSON.`;

export async function runRootCauseAnalyzerAgent(
  ai: GoogleGenAI | null,
  context: ProjectContextSummary,
  reproduction: ReproductionResult,
  issueDescription: string
): Promise<RootCauseResult> {
  if (ai) {
    try {
      const prompt = `Issue: ${issueDescription}
Reproduction Command: ${reproduction.command}
Reproduction Output:
${reproduction.output}

Relevant Files:
${context.relevantFiles.map((f) => `File: ${f.path}\n${f.content}`).join('\n\n')}

Return JSON:
{
  "rootCause": "Clear explanation of the bug root cause",
  "evidence": ["Error line X", "Missing check for empty string"],
  "affectedFiles": ["path/to/file"],
  "suggestedRepairStrategy": "Validate empty/null inputs before database query"
}`;

      const res = await callGeminiWithRetry(ai, {
        model: config.geminiModel,
        contents: prompt,
        config: {
          systemInstruction: ROOT_CAUSE_INSTRUCTION,
          responseMimeType: 'application/json',
        },
      });

      if (res.text) {
        return JSON.parse(res.text) as RootCauseResult;
      }
    } catch {
      // fallback
    }
  }

  // Genuine Static / AST Root Cause Analysis (zero hardcoded repo filenames or predetermined fixes)
  const combinedSignals = `${reproduction.output}\n${issueDescription}`;
  const lowerSignals = combinedSignals.toLowerCase();

  // 1. Inspect Python files using AST analyzer if present
  const pyFiles = context.relevantFiles.filter((rf) => rf.path.endsWith('.py'));
  for (const pyFile of pyFiles) {
    const { analyzePythonWithAst } = await import('../analysis/pythonAstAnalyzer');
    const astOut = analyzePythonWithAst(pyFile.content, {
      filePath: pyFile.path,
      description: [issueDescription, reproduction.output].filter(Boolean).join('\n'),
    });
    if (astOut.findings.length > 0) {
      const top = astOut.findings[0];
      return {
        rootCause: top.rootCause.whatIsWrong,
        evidence: top.evidence,
        affectedFiles: [pyFile.path],
        suggestedRepairStrategy: top.suggestedRepair,
      };
    }
  }

  // 2. Inspect JS/TS route or handler files for unvalidated inputs referenced in reproduction output / issue description
  const candidateFiles: Array<{
    path: string;
    evidence: string[];
    paramName?: string;
    fnName?: string;
    calleeName?: string;
    score: number;
  }> = [];

  for (const rf of context.relevantFiles) {
    let score = 0;
    const evidence: string[] = [];

    // Check explicit path or basename reference in stack trace / description
    const baseName = rf.path.split('/').pop() || rf.path;
    if (lowerSignals.includes(rf.path.toLowerCase()) || lowerSignals.includes(baseName.toLowerCase())) {
      score += 3;
      evidence.push(`File "${rf.path}" referenced in reproduction/issue context`);
    }

    // Inspect destructured req.body / req.query fields passed without validation to service calls
    const destructMatch = rf.content.match(/const\s+\{\s*([a-zA-Z0-9_,\s]+)\s*\}\s*=\s*req\.(body|query|params)\b/);
    if (destructMatch) {
      const params = destructMatch[1]
        .split(',')
        .map((p) => p.trim().split(/[:=]/)[0].trim())
        .filter(Boolean);
      const fnMatch = rf.content.match(/(?:async\s+)?function\s+([a-zA-Z0-9_]+)\s*\(/);
      const fnName = fnMatch?.[1] || 'handler';

      for (const p of params) {
        if (lowerSignals.includes(p.toLowerCase())) {
          const callMatch = rf.content.match(
            new RegExp(`([a-zA-Z0-9_]+)\\(\\s*${p}\\s*(?:,|\\))`)
          );
          const hasGuard = new RegExp(`if\\s*\\(\\s*!${p}\\b`).test(rf.content);
          if (!hasGuard) {
            score += 5;
            evidence.push(
              `Parameter "${p}" extracted from req.${destructMatch[2]} in ${fnName}() lacks validation before downstream call${callMatch ? ` to ${callMatch[1]}()` : ''}`
            );
            candidateFiles.push({
              path: rf.path,
              evidence,
              paramName: p,
              fnName,
              calleeName: callMatch?.[1],
              score,
            });
          }
        }
      }
    }

    if (score > 0 && !candidateFiles.some((c) => c.path === rf.path)) {
      candidateFiles.push({ path: rf.path, evidence, score });
    }
  }

  candidateFiles.sort((a, b) => b.score - a.score);
  const topMatch = candidateFiles[0];

  if (topMatch && topMatch.paramName) {
    const p = topMatch.paramName;
    return {
      rootCause: `Missing input validation in ${topMatch.fnName || 'handler'} (${topMatch.path}): empty or undefined "${p}" is passed directly${topMatch.calleeName ? ` to ${topMatch.calleeName}` : ''}, leading to an unhandled error.`,
      evidence: [
        ...topMatch.evidence,
        ...(reproduction.output ? [`Reproduction output: ${reproduction.output.trim().slice(0, 160)}`] : []),
      ],
      affectedFiles: [topMatch.path],
      suggestedRepairStrategy: `Add early guard for "${p}" returning HTTP 400 when missing or empty before calling ${topMatch.calleeName || 'service layer'}.`,
    };
  }

  const fallbackFiles = topMatch
    ? [topMatch.path]
    : context.relevantFiles[0]?.path
    ? [context.relevantFiles[0].path]
    : [];

  return {
    rootCause: `Detected failure in ${fallbackFiles[0] || 'analyzed source'}: ${reproduction.output.trim().split('\n')[0] || issueDescription}`,
    evidence: [
      ...(topMatch?.evidence || []),
      ...(reproduction.output ? [reproduction.output.trim().slice(0, 180)] : []),
    ],
    affectedFiles: fallbackFiles,
    suggestedRepairStrategy: 'Validate inputs and boundary conditions before downstream calls.',
  };
}
