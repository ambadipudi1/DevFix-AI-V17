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
  executionProvider?: string;
  trustedProvider?: boolean;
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
   * Legacy MCP code tool remains unavailable outside controlled tests.
   * By default, host execution is disabled (read-only / static verification mode).
   */
  public static async execute(
    language: string,
    code: string,
    requestId: string = 'sandbox_req',
    signal?: AbortSignal,
  ): Promise<SandboxExecutionResult> {
    if (signal?.aborted) {
      const abortErr = new Error('Sandbox execution cancelled.');
      abortErr.name = 'AbortError';
      throw abortErr;
    }

    signal?.throwIfAborted();
    const langKey = (language || '').toLowerCase().trim();

    // 1. Language Allowlist Check
    const langConfig = SUPPORTED_LANGUAGES[langKey];
    if (!langConfig) {
      const err = `Execution not supported for language: '${language}'. Supported: ${Object.keys(
        SUPPORTED_LANGUAGES,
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
      return {
        ...mocked,
        executionProvider: mocked.executionProvider ?? 'test_mock_adapter',
        trustedProvider: mocked.trustedProvider ?? true,
      };
    }

    // 4. Execution Policy Gate (disabled by default; never treat subprocess timeouts as a security sandbox)
    {
      const reason = 'Host code execution is disabled by default (read-only/static verification mode).';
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
        executionProvider: 'unavailable',
        trustedProvider: false,
      };
    }
  }
}
