import { spawn } from 'child_process';
import path from 'path';
import fs from 'fs';
import { MCPToolDefinition, RunTestsArgs, RunTestsResult } from '../types';
import { ExecutionPolicy } from '../../server/security/executionPolicy';

export const runTestsDefinition: MCPToolDefinition = {
  name: 'run_tests',
  description:
    'Executes allowlisted workspace tests when host test execution is enabled or mocked; reports unavailable by default.',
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
  context?: { signal?: AbortSignal }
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
  if (!fs.existsSync(resolvedDir) || fs.lstatSync(resolvedDir).isSymbolicLink() || !fs.statSync(resolvedDir).isDirectory()) {
    throw new Error(`Workspace path does not exist or is invalid: ${workspacePath}`);
  }

  const normalizedCmd = (testCommand || '').trim();
  if (SHELL_META_CHARS.test(normalizedCmd)) {
    throw new Error('Execution Denied: Shell metacharacters are not permitted in test commands.');
  }

  const isAllowed = ALLOWED_TEST_PREFIXES.some(
    (prefix) => normalizedCmd === prefix || normalizedCmd.startsWith(prefix + ' ') || normalizedCmd.startsWith('node tests/') || normalizedCmd.startsWith('python3 tests/')
  );

  if (!isAllowed) {
    throw new Error(
      `Execution Denied: Command '${testCommand}' is not in the allowlisted test runners: ${ALLOWED_TEST_PREFIXES.join(', ')}`
    );
  }

  // Test mock adapter check
  const mockRunner = ExecutionPolicy.getMockTestRunnerAdapter();
  if (mockRunner) {
    return mockRunner(resolvedDir, normalizedCmd, timeoutMs, signal);
  }

  // Gate host test execution unless explicitly opted in
  if (!ExecutionPolicy.isHostExecutionEnabled()) {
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
      reason: 'Host test execution disabled by default (ALLOW_UNSAFE_HOST_EXECUTION=false).',
    };
  }

  const parts = normalizedCmd.split(/\s+/);
  const cmd = parts[0];
  const cmdArgs = parts.slice(1);
  const boundedTimeout = Math.min(Math.max(Number(timeoutMs) || 8000, 500), 30000);
  const startTime = Date.now();

  return new Promise<RunTestsResult>((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    let killed = false;
    let aborted = false;

    const sanitizedEnv: NodeJS.ProcessEnv = {
      PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
      NODE_ENV: 'test',
      TMPDIR: resolvedDir,
      HOME: resolvedDir,
    };

    const child = spawn(cmd, cmdArgs, {
      cwd: resolvedDir,
      env: sanitizedEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    child.stdin?.end();

    const onAbort = () => {
      aborted = true;
      clearTimeout(timer);
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
      const abortErr = new Error('Test execution cancelled by client disconnect.');
      abortErr.name = 'AbortError';
      reject(abortErr);
    };

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const timer = setTimeout(() => {
      killed = true;
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
    }, boundedTimeout);

    child.stdout?.on('data', (chunk) => {
      if (stdout.length < 8000) stdout += chunk.toString();
    });

    child.stderr?.on('data', (chunk) => {
      if (stderr.length < 8000) stderr += chunk.toString();
    });

    child.on('close', (exitCode) => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      if (aborted) return;

      const duration = Date.now() - startTime;

      if (killed) {
        return resolve({
          attempted: true,
          success: false,
          command: normalizedCmd,
          stdout: stdout.trim(),
          stderr: (stderr + '\n[Test execution timed out and was killed]').trim(),
          exitCode: -1,
          executionTimeMs: duration,
          timedOut: true,
        });
      }

      resolve({
        attempted: true,
        success: exitCode === 0,
        command: normalizedCmd,
        stdout: stdout.trim(),
        stderr: stderr.trim(),
        exitCode: exitCode ?? 1,
        executionTimeMs: duration,
        timedOut: false,
      });
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      if (aborted) return;

      const duration = Date.now() - startTime;
      resolve({
        attempted: true,
        success: false,
        command: normalizedCmd,
        stdout: '',
        stderr: `Failed to spawn test runner '${cmd}': ${err.message}`,
        exitCode: 1,
        executionTimeMs: duration,
        timedOut: false,
      });
    });
  });
}
