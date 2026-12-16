import { mcpClient } from '../services/mcpClient';
import { TestResult } from '../types';

export const TESTER_SYSTEM_INSTRUCTION = `You are the Tester Agent.

Your responsibility is verification.
Use the available MCP code execution tool (run_code) when supported and permitted by policy.

Inspect:
- stdout
- stderr
- exit code
- execution availability
- runtime behavior

Never fabricate test results.
Distinguish smoke execution from assertion-based verification.
Return structured JSON.`;

export async function runTesterAgent(
  code: string,
  language: string,
  attempt: number = 1,
  toolsUsed?: Set<string>,
  trace?: { requestId?: string; userId?: string; signal?: AbortSignal }
): Promise<TestResult> {
  const mcpResult = await mcpClient.runCode(
    {
      language,
      code,
    },
    'Tester',
    trace
  );
  toolsUsed?.add('run_code');

  const unavailable = Boolean(mcpResult.unavailable);
  const attempted = Boolean(mcpResult.attempted) && !unavailable;
  const success = attempted && Boolean(mcpResult.success);

  const status: TestResult['status'] = unavailable
    ? 'unavailable'
    : !attempted
    ? 'skipped'
    : success
    ? 'passed'
    : 'failed';

  const verificationKind: TestResult['verificationKind'] = attempted ? 'smoke' : 'none';

  return {
    attempted,
    success,
    unavailable,
    status,
    verificationKind,
    stdout: mcpResult.stdout || '',
    stderr: mcpResult.stderr || '',
    exitCode: mcpResult.exitCode ?? undefined,
    executionTime: mcpResult.executionTime,
    attempt,
    attempts: attempt,
    reason: mcpResult.reason,
  };
}
