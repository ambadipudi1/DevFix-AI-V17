import {
  AnalysisResult,
  FixResult,
  TestResult,
} from '../types';
import {
  CodeRunnerFn,
  runDeterministicVerificationEngine,
} from './verification/verificationEngine';

export const TESTER_SYSTEM_INSTRUCTION = `You are the Tester Agent.

Your responsibility is genuine multi-layered verification:
1. Run static candidate validation (AST syntax, defect resolution, zero new regressions, API preservation).
2. Perform automatic test discovery (repository suites or snippet inline assertions).
3. Generate targeted regression and edge-case tests.
4. Execute the candidate and generated assertion suite via MCP run_code when permitted by execution policy.

Never fabricate test results.
Distinguish static readiness, smoke execution, and assertion-based verification clearly.
Return structured JSON.`;

export interface TesterContext {
  originalCode?: string;
  workflowId?: string;
  analysis?: AnalysisResult;
  fix?: FixResult;
  description?: string;
  workspacePath?: string;
  testExecution?: boolean;
  priorAttemptHashes?: string[];
  executeCodeFn?: CodeRunnerFn;
}

export async function runTesterAgent(
  code: string,
  language: string,
  attempt: number = 1,
  toolsUsed?: Set<string>,
  trace?: { requestId?: string; userId?: string; signal?: AbortSignal },
  context?: TesterContext
): Promise<TestResult> {
  return runDeterministicVerificationEngine({
    candidateCode: code,
    originalCode: context?.originalCode ?? code,
    language,
    attempt,
    workflowId: context?.workflowId,
    analysis: context?.analysis,
    fix: context?.fix,
    description: context?.description,
    workspacePath: context?.workspacePath,
    testExecution: context?.testExecution ?? true,
    priorAttemptHashes: context?.priorAttemptHashes,
    toolsUsed,
    trace,
    executeCodeFn: context?.executeCodeFn,
  });
}
