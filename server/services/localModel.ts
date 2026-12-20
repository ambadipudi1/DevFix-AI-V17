import type { GoogleGenAI } from '@google/genai';
export type AgentModel = GoogleGenAI | LocalModel;

// The endpoint is operator configuration, never user input. No credential,
// proxy redirect or cloud fallback is permitted on this path.
export class LocalModel {
  responses = 0;
  failures = 0;
  async generate(
    params: { contents: string; config?: { systemInstruction?: string; responseSchema?: unknown } },
    signal?: AbortSignal,
  ) {
    try {
      const port = Number(process.env.LOCAL_MODEL_PORT || 8080);
      if (!Number.isInteger(port) || port < 1024 || port > 65535) throw Error('Invalid local port');
      const messages = [
        {
          role: 'system',
          content:
            (params.config?.systemInstruction || '') +
            '\nReturn only JSON according to ' +
            JSON.stringify(params.config?.responseSchema),
        },
        { role: 'user', content: params.contents },
      ];
      const body = JSON.stringify({
        model: process.env.LOCAL_MODEL_NAME || 'local',
        messages,
        temperature: 0,
        response_format: { type: 'json_object' },
        max_tokens: 2048,
      });
      if (Buffer.byteLength(body) > 90000) throw Error('Context too large');
      const timeout = AbortSignal.timeout(20000);
      const res = await fetch('http://127.0.0.1:' + port + '/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
        redirect: 'error',
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      if (!res.ok || !res.body) throw Error('Local inference unavailable');
      const reader = res.body.getReader();
      let size = 0;
      const parts = [];
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if ((size += value.length) > 150000) {
          await reader.cancel();
          throw Error('Response too large');
        }
        parts.push(value);
      }
      const text = JSON.parse(Buffer.concat(parts).toString()).choices?.[0]?.message?.content;
      if (typeof text !== 'string' || !text.trim().startsWith('{')) throw Error('Expected JSON object');
      JSON.parse(text);
      this.responses++;
      return { text };
    } catch (err) {
      this.failures++;
      signal?.throwIfAborted();
      throw Error('Local model failed. Falling back to static analysis.');
    }
  }
}
