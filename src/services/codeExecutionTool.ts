import { SecureSandbox } from '../../server/security/sandbox';

export interface RawExecutionResult {
  attempted: boolean;
  success: boolean;
  stdout: string;
  stderr: string;
  exitCode: number | null;
  executionTime: number;
  timedOut?: boolean;
  unsupported?: boolean;
  unavailable?: boolean;
  reason?: string;
  executionProvider?: string;
  trustedProvider?: boolean;
}

export const codeExecutionTool = {
  isLanguageSupported(language: string): boolean {
    const lang = (language || '').trim().toLowerCase();
    return ['python', 'javascript', 'typescript'].includes(lang);
  },

  async executeCode(code: string, language: string, signal?: AbortSignal): Promise<RawExecutionResult> {
    const lang = (language || '').trim().toLowerCase();

    if (!this.isLanguageSupported(lang)) {
      return {
        attempted: false,
        success: false,
        stdout: '',
        stderr: 'Static analysis only. Execution unavailable for this language/environment.',
        exitCode: null,
        executionTime: 0,
        unsupported: true,
        unavailable: true,
        reason: 'Execution unavailable for this language/environment.',
      };
    }

    const res = await SecureSandbox.execute(language, code, 'code_exec_tool', signal);
    return {
      attempted: res.attempted,
      success: res.success,
      stdout: res.stdout,
      stderr: res.stderr,
      exitCode: res.exitCode,
      executionTime: res.executionTime,
      timedOut: res.timedOut,
      unavailable: res.unavailable,
      reason: res.reason || res.error,
      executionProvider: res.executionProvider,
      trustedProvider: res.trustedProvider,
    };
  },
};
