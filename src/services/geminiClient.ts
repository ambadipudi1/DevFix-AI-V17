import { type AgentModel, LocalModel } from '../../server/services/localModel';
import {
  callGeminiWithRetry as serverCallGemini,
  classifyGeminiError,
  GeminiFailureKind,
} from '../../server/services/geminiCaller';

export { classifyGeminiError };
export type { GeminiFailureKind };

/**
 * Client-facing adapter delegating to the unified server-side Gemini Caller policy.
 */
export async function callGeminiWithRetry(
  ai: AgentModel,
  params: any,
  maxRetries = 2,
  requestId = 'agent_call',
  agentName = 'Agent',
  timeoutMs?: number,
  signal?: AbortSignal
): Promise<any> {
  if(ai instanceof LocalModel)return ai.generate(params,signal);
  return serverCallGemini(ai, params, maxRetries, requestId, agentName, timeoutMs, signal);
}
