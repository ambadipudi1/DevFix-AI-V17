import { codeExecutionTool } from '../../src/services/codeExecutionTool';
import { MCPToolDefinition, RunCodeArgs, RunCodeResult } from '../types';

export const runCodeDefinition: MCPToolDefinition = {
  name: 'run_code',
  description:
    'Safely verify supported source code (Python, JavaScript, TypeScript) when host execution is enabled; otherwise reports execution unavailable cleanly.',
  inputSchema: {
    type: 'object',
    properties: {
      language: {
        type: 'string',
        description: 'The programming language of the code snippet (e.g. Python, JavaScript, TypeScript)',
      },
      code: {
        type: 'string',
        description: 'The complete source code to test in the execution environment',
      },
    },
    required: ['language', 'code'],
  },
};

export async function executeRunCode(
  args: RunCodeArgs,
  context?: { signal?: AbortSignal }
): Promise<RunCodeResult> {
  const { language, code } = args;

  if (!language || typeof language !== 'string') {
    throw new Error('Invalid arguments: "language" string is required.');
  }

  if (!code || typeof code !== 'string') {
    throw new Error('Invalid arguments: "code" string is required.');
  }

  if (Buffer.byteLength(code, 'utf8') > 64 * 1024) {
    throw new Error('Code payload exceeds maximum permitted size of 64KB.');
  }

  const isSupported = codeExecutionTool.isLanguageSupported(language);
  if (!isSupported) {
    return {
      attempted: false,
      success: false,
      unavailable: true,
      stdout: '',
      stderr: '',
      exitCode: null,
      executionTime: 0,
      reason: `Static analysis only. Execution unavailable for language: "${language}".`,
    };
  }

  const raw = await codeExecutionTool.executeCode(code, language, context?.signal);

  return {
    attempted: Boolean(raw.attempted),
    success: raw.success,
    stdout: raw.stdout,
    stderr: raw.stderr,
    exitCode: raw.exitCode,
    executionTime: raw.executionTime,
    timedOut: raw.timedOut,
    unavailable: Boolean(raw.unavailable),
    reason: raw.reason,
  };
}
