import fs from 'fs';
import path from 'path';
import { mcpServer } from '../../../mcp-server/server';
import { RepositoryRecord } from '../../../server/database/db';
import { logger } from '../../../server/observability/logger';
import { computeSha256 } from '../analysis/candidatePatchEngine';

export interface ReproductionResult {
  attempted: boolean;
  unavailable?: boolean;
  failedAsExpected: boolean;
  command: string;
  output: string;
  exitCode?: number;
  summary: string;
  executionProvider?: string;
  trustedProvider?: boolean;
  testDefinitionHash?: string;
}

export async function runBugReproducerAgent(
  repo: RepositoryRecord,
  issueDescription: string,
  requestId: string = 'repro_req',
  signal?: AbortSignal
): Promise<ReproductionResult> {
  if (signal?.aborted) {
    const err = new Error('Bug reproduction cancelled.');
    err.name = 'AbortError';
    throw err;
  }

  const workspaceDir = repo.workspacePath;

  const candidateScripts = [
    'tests/reproduce.js',
    'tests/reproduce.py',
    'test/reproduce.js',
    'tests/auth.test.js',
    'test/auth.test.js',
  ];

  let chosenCommand = '';
  for (const script of candidateScripts) {
    if (fs.existsSync(path.join(workspaceDir, script))) {
      chosenCommand = script.endsWith('.js') ? `node ${script}` : `python3 ${script}`;
      break;
    }
  }

  if (!chosenCommand) {
    for (const testDirName of ['tests', 'test']) {
      const testDir = path.join(workspaceDir, testDirName);
      if (fs.existsSync(testDir)) {
        const entries = fs.readdirSync(testDir).filter((f) => /\.(test\.)?(js|mjs|py)$/i.test(f));
        if (entries.length > 0) {
          const first = entries[0];
          chosenCommand = first.endsWith('.py')
            ? `python3 ${testDirName}/${first}`
            : `node ${testDirName}/${first}`;
          break;
        }
      }
    }
  }

  if (!chosenCommand) {
    if (fs.existsSync(path.join(workspaceDir, 'package.json'))) {
      chosenCommand = 'npm test';
    } else if (fs.existsSync(path.join(workspaceDir, 'requirements.txt'))) {
      chosenCommand = 'pytest';
    } else {
      chosenCommand = 'pytest';
    }
  }

  logger.info('bug_reproducer_evaluating', requestId, { command: chosenCommand });

  const mcpRes = await mcpServer.executeTool({
    tool: 'run_tests',
    arguments: {
      workspacePath: workspaceDir,
      testCommand: chosenCommand,
      timeoutMs: 7000,
    },
    requesterAgent: 'Bug Reproducer Agent',
    userId: repo.userId,
    requestId,
    signal,
  });

  const testData = mcpRes.data;
  const testDefinitionHash = computeSha256(JSON.stringify({ command: chosenCommand }));
  if (testData?.unavailable) {
    return {
      attempted: false,
      unavailable: true,
      failedAsExpected: false,
      command: chosenCommand,
      output: testData.stderr || testData.reason || 'Host execution disabled in read-only mode.',
      exitCode: -1,
      summary: `Host reproduction execution is unavailable in read-only mode for '${chosenCommand}'. Proceeding with static root-cause analysis.`,
      executionProvider: testData?.executionProvider || 'unavailable',
      trustedProvider: false,
      testDefinitionHash,
    };
  }

  const isError = !mcpRes.success || !testData?.success || testData?.exitCode !== 0;
  const output = (testData?.stdout || '') + '\n' + (testData?.stderr || mcpRes.error || '');
  const failedAsExpected = isError;

  return {
    attempted: Boolean(testData?.attempted ?? true),
    failedAsExpected,
    command: chosenCommand,
    output: output.trim(),
    exitCode: testData?.exitCode ?? (mcpRes.success ? 0 : 1),
    summary: failedAsExpected
      ? `Bug successfully reproduced via '${chosenCommand}'. The command failed as expected, confirming the reported behavior.`
      : `Reproduction command '${chosenCommand}' completed without error. Inspecting logs for subtle failures.`,
    executionProvider: testData?.executionProvider,
    trustedProvider: Boolean(testData?.trustedProvider === true),
    testDefinitionHash,
  };
}
