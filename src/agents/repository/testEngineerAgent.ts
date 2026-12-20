import { mcpServer } from '../../../mcp-server/server';
import { RepositoryRecord } from '../../../server/database/db';
import { computeSha256 } from '../analysis/candidatePatchEngine';

export interface TestVerificationResult {
  attempted: boolean;
  unavailable?: boolean;
  success: boolean;
  command: string;
  output: string;
  exitCode: number;
  summary: string;
  executionProvider?: string;
  trustedProvider?: boolean;
  testDefinitionHash?: string;
}

export async function runTestEngineerAgent(
  repo: RepositoryRecord,
  reproductionCommand: string,
  requestId?: string,
  signal?: AbortSignal
): Promise<TestVerificationResult> {
  if (signal?.aborted) {
    const err = new Error('Verification cancelled.');
    err.name = 'AbortError';
    throw err;
  }

  const testDefinitionHash = computeSha256(JSON.stringify({ command: reproductionCommand }));

  const mcpRes = await mcpServer.executeTool({
    tool: 'run_tests',
    arguments: {
      workspacePath: repo.workspacePath,
      testCommand: reproductionCommand,
      timeoutMs: 8000,
    },
    requesterAgent: 'Test Engineer Agent',
    userId: repo.userId,
    requestId,
    signal,
  });

  const data = mcpRes.data;
  if (data?.unavailable) {
    return {
      attempted: false,
      unavailable: true,
      success: false,
      command: reproductionCommand,
      output: data.stderr || data.reason || 'Host execution disabled in read-only mode.',
      exitCode: -1,
      summary: `Runtime verification of '${reproductionCommand}' skipped: host test execution is disabled by default.`,
      executionProvider: data?.executionProvider || 'unavailable',
      trustedProvider: false,
      testDefinitionHash,
    };
  }

  const attempted = Boolean(data?.attempted ?? true);
  const success = Boolean(attempted && mcpRes.success && data?.success && data?.exitCode === 0);
  const output = (data?.stdout || '') + '\n' + (data?.stderr || mcpRes.error || '');

  return {
    attempted,
    success,
    command: reproductionCommand,
    output: output.trim(),
    exitCode: data?.exitCode ?? (success ? 0 : 1),
    summary: success
      ? `Reproduction script '${reproductionCommand}' now passes successfully with exit code 0.`
      : `Reproduction script still returned non-zero exit code: ${output.slice(0, 150)}`,
    executionProvider: data?.executionProvider,
    trustedProvider: Boolean(data?.trustedProvider === true),
    testDefinitionHash,
  };
}
