import { authFetch } from './authClient';

export interface TransformerStatusResponse {
  status: string;
  mode?: 'pytorch' | 'simulation' | 'unavailable';
  pytorch_version: string;
  device: string;
  cuda_available: boolean;
  checkpoint_exists: boolean;
  vocab_exists: boolean;
  vocab_size: number;
  warning?: string;
  history?: {
    history: {
      epochs: number[];
      train_loss: number[];
      val_loss: number[];
      learning_rates: number[];
    };
    elapsed_seconds: number;
    model_config: {
      d_model: number;
      num_heads: number;
      num_layers: number;
      d_ff: number;
      max_seq_len: number;
      total_parameters: number;
    };
    best_val_loss: number;
    device: string;
  };
  default_config: {
    d_model: number;
    num_heads: number;
    num_layers: number;
    d_ff: number;
    max_seq_len: number;
  };
}

export interface TokenizeResult {
  text: string;
  mode?: string;
  raw_tokens: string[];
  token_ids: number[];
  token_ids_with_special: number[];
  token_breakdown: Array<{
    token: string;
    id: number;
    is_special: boolean;
  }>;
  decoded_text: string;
  vocab_size: number;
  special_tokens: Record<string, number>;
}

export interface AttentionHeadData {
  head_index: number;
  matrix: number[][];
}

export interface AttentionLayerData {
  layer_index: number;
  heads: AttentionHeadData[];
}

export interface AttentionResult {
  text: string;
  mode?: string;
  tokens: string[];
  token_ids: number[];
  seq_len: number;
  num_layers: number;
  num_heads: number;
  layers: AttentionLayerData[];
}

export interface GenerationCandidate {
  token: string;
  id: number;
  probability: number;
}

export interface GenerationStep {
  step: number;
  chosen_token: string;
  chosen_id: number;
  top_candidates: GenerationCandidate[];
}

export interface GenerationResult {
  prompt: string;
  mode?: string;
  generated_text: string;
  total_new_tokens: number;
  steps: GenerationStep[];
  temperature: number;
}

const FALLBACK_STATUS: TransformerStatusResponse = {
  status: 'fallback_active',
  mode: 'simulation',
  pytorch_version: 'Not Installed (Algorithmic Simulation)',
  device: 'CPU (Simulation)',
  cuda_available: false,
  checkpoint_exists: false,
  vocab_exists: true,
  vocab_size: 286,
  warning: 'PyTorch is not installed; operating in educational algorithmic simulation mode.',
  default_config: {
    d_model: 128,
    num_heads: 4,
    num_layers: 2,
    d_ff: 512,
    max_seq_len: 64,
  },
};

export const transformerClient = {
  async getStatus(): Promise<TransformerStatusResponse> {
    try {
      const res = await fetch('/api/transformer/status');
      if (!res.ok) return FALLBACK_STATUS;
      return await res.json();
    } catch {
      return FALLBACK_STATUS;
    }
  },

  async tokenize(text: string): Promise<TokenizeResult> {
    const res = await fetch('/api/transformer/tokenize', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: text.slice(0, 2000) }),
    });
    if (!res.ok) throw new Error('Tokenization failed');
    return await res.json();
  },

  async getPositionalMatrix(
    seqLen: number = 16,
    dModel: number = 64
  ): Promise<{ seq_len: number; d_model: number; matrix: number[][] }> {
    const clampedSeq = Math.min(128, Math.max(1, Math.round(seqLen)));
    const clampedD = [32, 64, 128, 256].includes(dModel) ? dModel : 64;
    const res = await fetch(`/api/transformer/positional?seq_len=${clampedSeq}&d_model=${clampedD}`);
    if (!res.ok) throw new Error('Failed to fetch positional encoding matrix');
    return await res.json();
  },

  async getAttentionMaps(text: string): Promise<AttentionResult> {
    const res = await fetch('/api/transformer/attention', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: text.slice(0, 1000) }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error || 'Failed to compute attention maps');
    }
    return await res.json();
  },

  async generate(
    prompt: string,
    maxTokens: number = 12,
    temperature: number = 0.7
  ): Promise<GenerationResult> {
    const clampedTokens = Math.min(64, Math.max(1, Math.round(maxTokens)));
    const clampedTemp = Math.min(2.0, Math.max(0.1, temperature));
    const res = await fetch('/api/transformer/generate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        prompt: prompt.slice(0, 1000),
        maxTokens: clampedTokens,
        temperature: clampedTemp,
      }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error || 'Text generation failed');
    }
    return await res.json();
  },

  async streamTraining(
    params: { epochs: number; lr: number; d_model: number; heads: number; layers: number },
    onProgress: (progress: {
      epoch: number;
      total_epochs: number;
      train_loss: number;
      val_loss: number;
    }) => void,
    signal?: AbortSignal
  ): Promise<any> {
    const response = await authFetch('/api/transformer/train-stream', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(params),
      signal,
    });

    if (!response.ok) {
      const err = await response.json().catch(() => ({}));
      const msg =
        err?.error?.message ||
        (typeof err?.error === 'string' ? err.error : '') ||
        (response.status === 401
          ? 'Sign in as an administrator to start Transformer training.'
          : response.status === 403
          ? 'Administrator privileges are required to run training.'
          : response.status === 409
          ? 'A training job is already in progress.'
          : 'Failed to initiate training stream.');
      throw new Error(msg);
    }

    if (!response.body) {
      throw new Error('No training stream available from server.');
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let finalResult: any = null;
    let streamError: string | null = null;

    const processChunk = (chunkText: string) => {
      const lines = chunkText.split('\n\n');
      for (const line of lines) {
        for (const raw of line.split('\n')) {
          const trimmed = raw.trim();
          if (trimmed.startsWith('data: ')) {
            try {
              const data = JSON.parse(trimmed.slice(6));
              if (data.type === 'progress' && data.progress) {
                onProgress(data.progress);
              } else if (data.type === 'completed') {
                finalResult = data.result;
              } else if (data.type === 'error') {
                streamError = data.error || 'Training stream failed.';
              }
            } catch {
              // ignore incomplete SSE JSON fragments
            }
          }
        }
      }
    };

    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        buffer += decoder.decode();
        if (buffer.trim()) processChunk(buffer);
        break;
      }
      buffer += decoder.decode(value, { stream: true });
      const parts = buffer.split('\n\n');
      buffer = parts.pop() || '';
      for (const part of parts) {
        processChunk(part);
      }
    }

    if (streamError) {
      throw new Error(streamError);
    }

    if (!finalResult) {
      throw new Error('Training stream interrupted before receiving completion summary.');
    }

    return finalResult;
  },
};
