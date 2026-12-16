import { RootCauseResult } from './rootCauseAnalyzerAgent';
import { ProjectContextSummary } from '../../../server/context/projectContext';

export interface PatchOperationPlan {
  file: string;
  operation: 'modify' | 'create' | 'delete';
  description: string;
}

export interface PatchPlan {
  targetFiles: string[];
  summary: string;
  operations: PatchOperationPlan[];
  verificationCriteria: string[];
}

export function runPatchPlannerAgent(
  context: ProjectContextSummary,
  rootCause: RootCauseResult
): PatchPlan {
  const targetFiles = rootCause.affectedFiles.length > 0
    ? rootCause.affectedFiles
    : context.relevantFiles[0]?.path
    ? [context.relevantFiles[0].path]
    : [];

  const strategy = rootCause.suggestedRepairStrategy || 'Apply targeted minimal repair based on root cause.';

  const operations: PatchOperationPlan[] = targetFiles.map((file) => ({
    file,
    operation: 'modify',
    description: `${strategy} Target: ${file}`,
  }));

  return {
    targetFiles,
    summary:
      targetFiles.length > 0
        ? `Plan to modify ${targetFiles.join(', ')}: ${strategy}`
        : `No target files identified in workspace context (${strategy}).`,
    operations,
    verificationCriteria: [
      'Reproduction check exits cleanly (exit code 0) after targeted repair',
      'Existing suite passes without regressions',
      'Minimal surgical diff confined to affected files',
    ],
  };
}
