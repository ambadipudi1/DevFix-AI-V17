import fs from 'fs';
import path from 'path';
import { GoogleGenAI } from '@google/genai';
import { PatchPlan } from './patchPlannerAgent';
import { ProjectContextSummary } from '../../../server/context/projectContext';
import { callGeminiWithRetry } from '../../../server/services/geminiCaller';
import { config } from '../../../server/config/env';

export interface GeneratedPatchFile {
  file: string;
  operation: 'modify' | 'create' | 'delete';
  newContent: string;
  explanation: string;
}

export const PATCH_GENERATOR_INSTRUCTION = `You are the Patch Generator Agent in DevFix AI.
Generate minimal, surgical, clean, and robust code modifications strictly for the approved plan.
RULES:
- Do NOT rewrite entire unrelated modules.
- Preserve existing coding conventions and style.
- Add precise input validation.
- Output JSON.`;

export async function runPatchGeneratorAgent(
  ai: GoogleGenAI | null,
  context: ProjectContextSummary,
  plan: PatchPlan,
  workspaceDir: string
): Promise<GeneratedPatchFile[]> {
  const results: GeneratedPatchFile[] = [];

  for (const op of plan.operations) {
    const fullPath = path.join(workspaceDir, op.file);
    const existingContent = fs.existsSync(fullPath) ? fs.readFileSync(fullPath, 'utf8') : '';

    if (ai) {
      try {
        const prompt = `Plan: ${op.description}
File: ${op.file}
Current Content:
${existingContent}

Provide the complete updated file content that resolves the bug with minimal changes.
Return JSON:
{
  "file": "${op.file}",
  "operation": "modify",
  "newContent": "updated file content",
  "explanation": "Added input validation for empty email"
}`;

        const res = await callGeminiWithRetry(ai, {
          model: config.geminiModel,
          contents: prompt,
          config: {
            systemInstruction: PATCH_GENERATOR_INSTRUCTION,
            responseMimeType: 'application/json',
          },
        });

        if (res.text) {
          const parsed = JSON.parse(res.text) as GeneratedPatchFile;
          results.push(parsed);
          continue;
        }
      } catch {
        // fallback
      }
    }

    // Generic deterministic targeted patching (Python AST engine + minimal JS/TS guard insertion)
    if (op.file.endsWith('.py') && existingContent) {
      const { StaticAnalyzerFallback } = await import('../../../server/services/staticAnalyzer');
      const staticRes = StaticAnalyzerFallback.analyze('Python', existingContent, op.description);
      results.push({
        file: op.file,
        operation: 'modify',
        newContent: staticRes.correctedCode || existingContent,
        explanation: staticRes.changes.join('; ') || 'Python AST inspection completed.',
      });
      continue;
    }

    // Generic minimal guard insertion when plan identifies a missing early guard on a req.body/query param
    const paramMatch = op.description.match(/early guard for "([a-zA-Z0-9_]+)"/i);
    if (paramMatch && existingContent) {
      const param = paramMatch[1];
      const capParam = param.charAt(0).toUpperCase() + param.slice(1);
      const destructLineRe = new RegExp(
        `^([ \\t]*)(const\\s+\\{[^}]*\\b${param}\\b[^}]*\\}\\s*=\\s*req\\.(?:body|query|params)[^;]*;?)`,
        'm'
      );
      const m = existingContent.match(destructLineRe);
      if (m && !new RegExp(`if\\s*\\(\\s*!${param}\\b`).test(existingContent)) {
        const indent = m[1] || '';
        const guard =
          `\n\n${indent}if (!${param} || typeof ${param} !== 'string' || !${param}.trim()) {\n` +
          `${indent}  return res.status(400).json({ success: false, error: '${capParam} is required and cannot be empty.' });\n` +
          `${indent}}`;
        const updated = existingContent.replace(destructLineRe, `${m[1]}${m[2]}${guard}`);
        results.push({
          file: op.file,
          operation: 'modify',
          newContent: updated,
          explanation: `Inserted surgical input validation guard for "${param}" returning HTTP 400 when missing or empty.`,
        });
        continue;
      }
    }

    results.push({
      file: op.file,
      operation: 'modify',
      newContent: existingContent,
      explanation: 'No safe deterministic automated rewrite available for this file; preserved original source.',
    });
  }

  return results;
}
