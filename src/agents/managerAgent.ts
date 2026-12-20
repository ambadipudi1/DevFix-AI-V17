import type { AgentModel } from '../../server/services/localModel';

import {
  AgentStep,
  DebuggingResult,
  WorkflowState,
} from '../types';
import { MCPActivityEvent } from '../../mcp-server/types';
import {
  executeWorkflowStateMachine,
  WorkflowExecutionOutput,
  WorkflowSpecialists,
} from './workflowStateMachine';

export interface ManagerProgressEvent {
  step: AgentStep;
  timeline: AgentStep[];
  mcpActivity?: MCPActivityEvent[];
  workflowState?: WorkflowState;
}

export interface ManagerWorkflowOptions {
  repositoryId?: string;
  maxAttempts?: number;
  timeoutMs?: number;
  throwOnAbort?: boolean;
  persistState?: boolean;
  onStateChange?: (state: WorkflowState) => void;
  specialists?: WorkflowSpecialists;
}

export const MANAGER_SYSTEM_INSTRUCTION = `You are the Manager Agent.

You coordinate specialized software debugging agents using a shared WorkflowState:
Manager -> Analyzer -> Fixer -> Tester -> Reviewer -> Manager final decision.

Your conditional orchestration rules are:
1. Initialize shared WorkflowState and dispatch to Analyzer Agent.
2. Receive Analyzer findings and root cause, then dispatch to Fixer Agent.
3. Deduplicate candidate patches so identical repeated fixes never loop.
4. Dispatch candidate fix to Tester Agent via safe MCP policy.
5. Dispatch test evidence to Reviewer Agent.
6. If relevant tests failed or Reviewer requests changes and attempts < maxAttempts (3), transition back to Fixer Agent with accumulated evidence.
7. If runtime execution is unavailable or skipped, return verificationStatus='unverified' immediately without retrying.
8. Stop cleanly on approval, maxAttempts (3), cancellation, or timeout and return final structured result.`;

export async function runWorkflowOrchestrator(
  params: {
    ai: AgentModel | null;
    language: string;
    code: string;
    description?: string;
    testExecution?: boolean;
    onProgress?: (event: ManagerProgressEvent) => void;
    requestId?: string;
    userId?: string;
    signal?: AbortSignal;
    options?: ManagerWorkflowOptions;
  } & ManagerWorkflowOptions
): Promise<WorkflowExecutionOutput> {
  return executeWorkflowStateMachine({
    ai: params.ai,
    language: params.language,
    code: params.code,
    description: params.description,
    testExecution: params.testExecution,
    requestId: params.requestId,
    userId: params.userId,
    repositoryId: params.repositoryId ?? params.options?.repositoryId,
    maxAttempts: params.maxAttempts ?? params.options?.maxAttempts,
    timeoutMs: params.timeoutMs ?? params.options?.timeoutMs,
    signal: params.signal,
    throwOnAbort: params.throwOnAbort ?? params.options?.throwOnAbort,
    persistState: params.persistState ?? params.options?.persistState,
    onProgress: params.onProgress,
    onStateChange: params.onStateChange ?? params.options?.onStateChange,
    specialists: params.specialists ?? params.options?.specialists,
  });
}

export async function runManagerAgent(
  ai: AgentModel | null,
  language: string,
  code: string,
  description: string | undefined,
  testExecution: boolean = true,
  onProgress?: (event: ManagerProgressEvent) => void,
  requestId: string = `mgr_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
  userId?: string,
  signal?: AbortSignal,
  options?: ManagerWorkflowOptions
): Promise<DebuggingResult> {
  const { result } = await runWorkflowOrchestrator({
    ai,
    language,
    code,
    description,
    testExecution,
    onProgress,
    requestId,
    userId,
    signal,
    options,
  });
  return result;
}
