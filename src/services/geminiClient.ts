import { GoogleGenAI } from '@google/genai';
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
  ai: GoogleGenAI,
  params: any,
  maxRetries = 2,
  requestId = 'agent_call',
  agentName = 'Agent',
  timeoutMs?: number,
  signal?: AbortSignal
): Promise<any> {
  return serverCallGemini(ai, params, maxRetries, requestId, agentName, timeoutMs, signal);
}
