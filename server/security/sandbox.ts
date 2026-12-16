import fs from 'fs';
import path from 'path';
import os from 'os';
import crypto from 'crypto';
import { spawn } from 'child_process';
import { config } from '../config/env';
import { logger } from '../observability/logger';
import { metrics } from '../observability/metrics';
import { ExecutionPolicy } from './executionPolicy';

export interface SandboxExecutionResult {
  attempted: boolean;
  success: boolean;
  stdout: string;
  stderr: string;
  exitCode: number | null;
  executionTime: number;
  timedOut?: boolean;
  unavailable?: boolean;
  error?: string;
  reason?: string;
}

const SUPPORTED_LANGUAGES: Record<
  string,
  { cmd: string; ext: string; getArgs: (filePath: string) => string[] }
> = {
  python: {
    cmd: 'python3',
    ext: '.py',
    getArgs: (fp) => ['-u', fp],
  },
  javascript: {
    cmd: 'node',
    ext: '.js',
    getArgs: (fp) => [fp],
  },
  typescript: {
    cmd: 'tsx',
    ext: '.ts',
    getArgs: (fp) => [fp],
  },
};

export class SecureSandbox {
  /**
   * Executes code ONLY if a test mock adapter is installed or host execution is explicitly opted in.
   * By default, host execution is disabled (read-only / static verification mode).
   */
  public static async execute(
    language: string,
    code: string,
    requestId: string = 'sandbox_req',
    signal?: AbortSignal
  ): Promise<SandboxExecutionResult> {
    if (signal?.aborted) {
      const abortErr = new Error('Sandbox execution cancelled.');
      abortErr.name = 'AbortError';
      throw abortErr;
    }

    const startTime = Date.now();
    const langKey = (language || '').toLowerCase().trim();

    // 1. Language Allowlist Check
    const langConfig = SUPPORTED_LANGUAGES[langKey];
    if (!langConfig) {
      const err = `Execution not supported for language: '${language}'. Supported: ${Object.keys(
        SUPPORTED_LANGUAGES
      ).join(', ')}`;
      logger.warn('sandbox_rejected_language', requestId, err);
      return {
        attempted: false,
        success: false,
        unavailable: true,
        stdout: '',
        stderr: err,
        exitCode: 1,
        executionTime: 0,
        error: err,
        reason: err,
      };
    }

    // 2. Maximum Code Size Validation
    const codeBytes = Buffer.byteLength(code, 'utf8');
    if (codeBytes > config.executionLimits.maxCodeSizeBytes) {
      const err = `Code size (${codeBytes} bytes) exceeds safety limit of ${config.executionLimits.maxCodeSizeBytes} bytes.`;
      logger.warn('sandbox_code_size_exceeded', requestId, err);
      return {
        attempted: false,
        success: false,
        unavailable: true,
        stdout: '',
        stderr: err,
        exitCode: 1,
        executionTime: 0,
        error: err,
        reason: err,
      };
    }

    // 3. Mock adapter check (offline test harness)
    const mockAdapter = ExecutionPolicy.getMockCodeExecutionAdapter();
    if (mockAdapter) {
      const mocked = await mockAdapter(language, code, requestId);
      metrics.recordMcpCall('run_code', mocked.executionTime || 0, mocked.success);
      return mocked;
    }

    // 4. Execution Policy Gate (disabled by default; never treat subprocess timeouts as a security sandbox)
    if (!ExecutionPolicy.isHostExecutionEnabled()) {
      const reason =
        'Host code execution is disabled by default (read-only/static verification mode).';
      logger.info('sandbox_execution_disabled', requestId, { language: langKey });
      return {
        attempted: false,
        success: false,
        unavailable: true,
        stdout: '',
        stderr: '',
        exitCode: null,
        executionTime: 0,
        error: 'EXECUTION_UNAVAILABLE',
        reason,
      };
    }

    // 5. Explicitly opted-in host execution inside isolated temporary directory
    const sandboxId = crypto.randomUUID();
    const sandboxDir = path.join(os.tmpdir(), `devfix_sandbox_${sandboxId}`);
    const scriptPath = path.join(sandboxDir, `main${langConfig.ext}`);

    try {
      await fs.promises.mkdir(sandboxDir, { recursive: true, mode: 0o700 });
      await fs.promises.writeFile(scriptPath, code, { encoding: 'utf8', mode: 0o600 });

      const sanitizedEnv: NodeJS.ProcessEnv = {
        PATH: process.env.PATH || '/opt/venv/bin:/usr/local/bin:/usr/bin:/bin',
        NODE_ENV: 'sandbox',
        TMPDIR: sandboxDir,
        HOME: sandboxDir,
        PYTHONUNBUFFERED: '1',
      };

      const timeoutMs = config.executionLimits.executionTimeoutMs;

      return await new Promise<SandboxExecutionResult>((resolve, reject) => {
        let stdout = '';
        let stderr = '';
        let killed = false;
        let aborted = false;

        const child = spawn(langConfig.cmd, langConfig.getArgs(scriptPath), {
          cwd: sandboxDir,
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
          const abortErr = new Error('Sandbox execution cancelled by client disconnect.');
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
        }, timeoutMs);

        child.stdout.on('data', (chunk) => {
          if (stdout.length < config.executionLimits.maxOutputLengthChars) {
            stdout += chunk.toString();
          } else if (!stdout.endsWith('\n[Output truncated at safety limit]')) {
            stdout += '\n[Output truncated at safety limit]';
          }
        });

        child.stderr.on('data', (chunk) => {
          if (stderr.length < config.executionLimits.maxOutputLengthChars) {
            stderr += chunk.toString();
          } else if (!stderr.endsWith('\n[Stderr truncated at safety limit]')) {
            stderr += '\n[Stderr truncated at safety limit]';
          }
        });

        child.on('close', (code) => {
          clearTimeout(timer);
          if (signal) signal.removeEventListener('abort', onAbort);
          if (aborted) return;

          const duration = Date.now() - startTime;
          metrics.recordMcpCall('run_code', duration, !killed && code === 0);

          if (killed) {
            const timeoutMsg = `Execution timed out after ${timeoutMs}ms limit. Process terminated.`;
            metrics.recordError(requestId, 'EXECUTION_TIMEOUT', 'SANDBOX', timeoutMsg);
            logger.warn('sandbox_timeout', requestId, timeoutMsg, { durationMs: duration });
            return resolve({
              attempted: true,
              success: false,
              stdout,
              stderr: `${stderr}\n${timeoutMsg}`.trim(),
              exitCode: -1,
              executionTime: duration,
              timedOut: true,
              error: 'EXECUTION_TIMEOUT',
            });
          }

          const success = code === 0;
          resolve({
            attempted: true,
            success,
            stdout: stdout.trim(),
            stderr: stderr.trim(),
            exitCode: code,
            executionTime: duration,
          });
        });

        child.on('error', (err) => {
          clearTimeout(timer);
          if (signal) signal.removeEventListener('abort', onAbort);
          if (aborted) return;

          const duration = Date.now() - startTime;
          const msg = `Failed to spawn process for ${language}: ${err.message}`;
          metrics.recordError(requestId, 'EXECUTION_ERROR', 'SANDBOX', msg);
          logger.error('sandbox_spawn_error', requestId, 'EXECUTION_ERROR', msg, 'SANDBOX', duration);
          resolve({
            attempted: true,
            success: false,
            stdout,
            stderr: msg,
            exitCode: 1,
            executionTime: duration,
            error: err.message,
          });
        });
      });
    } catch (err: any) {
      const duration = Date.now() - startTime;
      logger.error('sandbox_fs_error', requestId, 'EXECUTION_ERROR', err.message, 'SANDBOX', duration);
      return {
        attempted: false,
        success: false,
        unavailable: true,
        stdout: '',
        stderr: `Sandbox initialization error: ${err.message}`,
        exitCode: 1,
        executionTime: duration,
        error: err.message,
      };
    } finally {
      fs.rm(sandboxDir, { recursive: true, force: true }, () => {});
    }
  }
}
