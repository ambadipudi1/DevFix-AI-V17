import { config } from '../config/env';

export interface MockCodeExecutionResult {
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

export interface MockTestRunResult {
  attempted: boolean;
  success: boolean;
  command: string;
  stdout: string;
  stderr: string;
  exitCode: number | null;
  executionTimeMs: number;
  timedOut?: boolean;
  unavailable?: boolean;
  reason?: string;
  executionProvider?: string;
  trustedProvider?: boolean;
}

export type MockCodeExecutionAdapter = (
  language: string,
  code: string,
  requestId?: string
) => Promise<MockCodeExecutionResult>;

export type MockTestRunnerAdapter = (
  workspacePath: string,
  testCommand: string,
  timeoutMs?: number,
  signal?: AbortSignal
) => Promise<MockTestRunResult>;

class ExecutionPolicyManager {
  private mockCodeExecutionAdapter: MockCodeExecutionAdapter | null = null;
  private mockTestRunnerAdapter: MockTestRunnerAdapter | null = null;
  private hostExecutionOverride: boolean | null = null;
  private sourceMutationOverride: boolean | null = null;

  public isHostExecutionEnabled(): boolean {
    if (this.hostExecutionOverride !== null) {
      return this.hostExecutionOverride;
    }
    return false; // No submitted program may run directly on the host.
  }

  public isSourceMutationEnabled(): boolean {
    if (this.sourceMutationOverride !== null) {
      return this.sourceMutationOverride;
    }
    return config.enableSourceMutation;
  }

  public setHostExecutionEnabledOverride(enabled: boolean | null): void {
    this.hostExecutionOverride = enabled;
  }

  public setSourceMutationEnabledOverride(enabled: boolean | null): void {
    this.sourceMutationOverride = enabled;
  }

  public setMockCodeExecutionAdapter(adapter: MockCodeExecutionAdapter | null): void {
    this.mockCodeExecutionAdapter = adapter;
  }

  public getMockCodeExecutionAdapter(): MockCodeExecutionAdapter | null {
    return process.env.NODE_ENV==='test'?this.mockCodeExecutionAdapter:null;
  }

  public setMockTestRunnerAdapter(adapter: MockTestRunnerAdapter | null): void {
    this.mockTestRunnerAdapter = adapter;
  }

  public getMockTestRunnerAdapter(): MockTestRunnerAdapter | null {
    return process.env.NODE_ENV==='test'?this.mockTestRunnerAdapter:null;
  }

  public resetTestOverrides(): void {
    this.mockCodeExecutionAdapter = null;
    this.mockTestRunnerAdapter = null;
    this.hostExecutionOverride = null;
    this.sourceMutationOverride = null;
  }
}

export const ExecutionPolicy = new ExecutionPolicyManager();
