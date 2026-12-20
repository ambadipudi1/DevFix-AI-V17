import path from 'path';
import fs from 'fs';
import { MCPToolDefinition, RunTestsArgs, RunTestsResult } from '../types';
import { ExecutionPolicy } from '../../server/security/executionPolicy';

export const runTestsDefinition: MCPToolDefinition = {
  name: 'run_tests',
  description: 'Legacy test tool. Unavailable outside controlled tests.',
  inputSchema: {
    type: 'object',
    properties: {
      workspacePath: {
        type: 'string',
        description: 'The root directory of the workspace where tests should execute.',
      },
      testCommand: {
        type: 'string',
        description: 'Allowlisted test command (e.g., "npm test", "pytest", "node tests/auth.test.js").',
      },
      timeoutMs: {
        type: 'number',
        description: 'Maximum allowable test execution duration in milliseconds.',
      },
    },
    required: ['workspacePath'],
  },
};

const ALLOWED_TEST_PREFIXES = [
  'npm test',
  'npm run test',
  'npx vitest',
  'npx jest',
  'pytest',
  'python3 -m unittest',
  'python3 tests/',
  'node tests/',
  'node --test',
  'cargo test',
  'go test',
];

const SHELL_META_CHARS = /[;&|`$><\n\r\\]/;

export async function executeRunTests(
  args: RunTestsArgs,
  context?: { signal?: AbortSignal },
): Promise<RunTestsResult> {
  const { workspacePath, testCommand = 'npm test', timeoutMs = 8000 } = args;
  const signal = context?.signal;

  if (signal?.aborted) {
    const abortErr = new Error('Test execution cancelled.');
    abortErr.name = 'AbortError';
    throw abortErr;
  }

  if (!workspacePath || typeof workspacePath !== 'string') {
    throw new Error('workspacePath is required.');
  }

  const resolvedDir = path.resolve(workspacePath);
  if (
    !fs.existsSync(resolvedDir) ||
    fs.lstatSync(resolvedDir).isSymbolicLink() ||
    !fs.statSync(resolvedDir).isDirectory()
  ) {
    throw new Error(`Workspace path does not exist or is invalid: ${workspacePath}`);
  }

  const normalizedCmd = (testCommand || '').trim();
  if (SHELL_META_CHARS.test(normalizedCmd)) {
    throw new Error('Execution Denied: Shell metacharacters are not permitted in test commands.');
  }

  const isAllowed = ALLOWED_TEST_PREFIXES.some(
    (prefix) =>
      normalizedCmd === prefix ||
      normalizedCmd.startsWith(prefix + ' ') ||
      normalizedCmd.startsWith('node tests/') ||
      normalizedCmd.startsWith('python3 tests/'),
  );

  if (!isAllowed) {
    throw new Error(
      `Execution Denied: Command '${testCommand}' is not in the allowlisted test runners: ${ALLOWED_TEST_PREFIXES.join(', ')}`,
    );
  }

  // Test mock adapter check
  const mockRunner = ExecutionPolicy.getMockTestRunnerAdapter();
  if (mockRunner) {
    const mocked = await mockRunner(resolvedDir, normalizedCmd, timeoutMs, signal);
    return {
      ...mocked,
      executionProvider: mocked.executionProvider ?? 'test_mock_adapter',
      trustedProvider: mocked.trustedProvider ?? true,
    };
  }

  // Never spawn a shell or test process from an MCP request
  {
    return {
      attempted: false,
      unavailable: true,
      success: false,
      command: normalizedCmd,
      stdout: '',
      stderr: 'Host test execution is disabled by default (read-only diagnosis mode).',
      exitCode: -1,
      executionTimeMs: 0,
      timedOut: false,
      reason: 'Host test execution disabled. Use isolated Python checks.',
      executionProvider: 'unavailable',
      trustedProvider: false,
    };
  }
}
