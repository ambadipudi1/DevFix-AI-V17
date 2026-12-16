import { execFile, spawn, ChildProcess } from 'child_process';
import path from 'path';
import fs from 'fs';

const LAB_DIR = path.resolve(process.cwd(), 'transformer-lab');
const BRIDGE_SCRIPT = path.join(LAB_DIR, 'api_bridge.py');

export const ALLOWED_D_MODELS = new Set([32, 64, 128, 256]);
export const ALLOWED_HEADS = new Set([1, 2, 4, 8]);
export const ALLOWED_LAYERS = new Set([1, 2, 3, 4]);

let activeTrainingProcess: ChildProcess | null = null;
let trainingInProgress = false;

export function isTransformerTrainingActive(): boolean {
  return trainingInProgress;
}

export function validateAndClampTrainParams(raw: {
  epochs?: unknown;
  lr?: unknown;
  d_model?: unknown;
  heads?: unknown;
  layers?: unknown;
}): { epochs: number; lr: number; d_model: number; heads: number; layers: number } {
  const rawEpochs = Number(raw.epochs ?? 15);
  const epochs = Number.isFinite(rawEpochs)
    ? Math.min(50, Math.max(1, Math.round(rawEpochs)))
    : 15;

  const rawLr = Number(raw.lr ?? 0.001);
  const lr = Number.isFinite(rawLr)
    ? Math.min(0.1, Math.max(1e-5, rawLr))
    : 0.001;

  const rawDModel = Number(raw.d_model ?? 128);
  const d_model = ALLOWED_D_MODELS.has(rawDModel) ? rawDModel : 128;

  const rawHeads = Number(raw.heads ?? 4);
  let heads = ALLOWED_HEADS.has(rawHeads) ? rawHeads : 4;
  if (d_model % heads !== 0) {
    heads = 4;
  }

  const rawLayers = Number(raw.layers ?? 2);
  const layers = ALLOWED_LAYERS.has(rawLayers) ? rawLayers : 2;

  return { epochs, lr, d_model, heads, layers };
}

function getPythonExecutable(): string {
  if (fs.existsSync('/opt/venv/bin/python3')) {
    return '/opt/venv/bin/python3';
  }
  return 'python3';
}

export interface TransformerStatus {
  status: string;
  mode: 'pytorch' | 'simulation' | 'unavailable';
  pytorch_version: string;
  device: string;
  cuda_available: boolean;
  checkpoint_exists: boolean;
  vocab_exists: boolean;
  vocab_size: number;
  history?: any;
  warning?: string;
  default_config: {
    d_model: number;
    num_heads: number;
    num_layers: number;
    d_ff: number;
    max_seq_len: number;
  };
}

export function runTransformerBridgeCommand(args: string[]): Promise<any> {
  const pythonBin = getPythonExecutable();
  return new Promise((resolve, reject) => {
    execFile(
      pythonBin,
      [BRIDGE_SCRIPT, ...args],
      { cwd: LAB_DIR, maxBuffer: 10 * 1024 * 1024, timeout: 30000 },
      (error, stdout, stderr) => {
        if (error) {
          console.warn('[Transformer Bridge Notice]:', stderr || error.message);
          if (args[0] === 'status') {
            return resolve({
              status: 'fallback_active',
              mode: 'simulation',
              pytorch_version: 'Not Installed (Algorithmic Simulation)',
              device: 'CPU (Simulation)',
              cuda_available: false,
              checkpoint_exists: false,
              vocab_exists: true,
              vocab_size: 286,
              history: null,
              warning:
                'PyTorch is not installed in the local environment. Transformer Lab is operating in algorithmic simulation mode (educational toy model only).',
              default_config: {
                d_model: 128,
                num_heads: 4,
                num_layers: 2,
                d_ff: 512,
                max_seq_len: 64,
              },
            });
          }
          return reject(new Error(stderr || error.message));
        }

        try {
          const parsed = JSON.parse(stdout.trim());
          if (parsed.error && parsed.success === false) {
            return reject(new Error(parsed.error));
          }
          if (args[0] === 'status' && !parsed.mode) {
            parsed.mode =
              parsed.status === 'ready' ||
              (typeof parsed.pytorch_version === 'string' && !parsed.pytorch_version.includes('Not Installed'))
                ? 'pytorch'
                : 'simulation';
          }
          resolve(parsed);
        } catch {
          reject(new Error(`Failed to parse bridge JSON: ${stdout.slice(0, 200)}`));
        }
      }
    );
  });
}

export function streamTransformerTraining(
  params: { epochs: number; lr: number; d_model: number; heads: number; layers: number },
  onProgress: (data: any) => void,
  signal?: AbortSignal
): Promise<any> {
  if (trainingInProgress) {
    const conflictErr: any = new Error(
      'A Transformer training job is already running. Wait for completion or cancel the active job.'
    );
    conflictErr.code = 'CONFLICT';
    conflictErr.statusCode = 409;
    return Promise.reject(conflictErr);
  }

  const clamped = validateAndClampTrainParams(params);
  const pythonBin = getPythonExecutable();
  trainingInProgress = true;

  return new Promise((resolve, reject) => {
    const child = spawn(
      pythonBin,
      [
        BRIDGE_SCRIPT,
        'train',
        '--epochs',
        String(clamped.epochs),
        '--lr',
        String(clamped.lr),
        '--d-model',
        String(clamped.d_model),
        '--heads',
        String(clamped.heads),
        '--layers',
        String(clamped.layers),
      ],
      { cwd: LAB_DIR }
    );
    activeTrainingProcess = child;

    let stdoutData = '';
    let stderrData = '';
    let settled = false;

    const cleanup = () => {
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
      if (activeTrainingProcess === child) {
        activeTrainingProcess = null;
      }
      trainingInProgress = false;
    };

    const onAbort = () => {
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
      if (!settled) {
        settled = true;
        cleanup();
        reject(new Error('Transformer training cancelled by client disconnect.'));
      }
    };

    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    child.stdout.on('data', (chunk) => {
      stdoutData += chunk.toString();
    });

    child.stderr.on('data', (chunk) => {
      const text = chunk.toString();
      stderrData += text;

      const lines = text.split('\n');
      for (const line of lines) {
        if (line.startsWith('PROGRESS:')) {
          try {
            const info = JSON.parse(line.replace('PROGRESS:', ''));
            onProgress(info);
          } catch {
            // ignore
          }
        }
      }
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      cleanup();

      if (code !== 0) {
        return reject(new Error(stderrData || `Training process exited with code ${code}`));
      }

      try {
        const parsed = JSON.parse(stdoutData.trim());
        resolve(parsed);
      } catch {
        resolve({ success: true, message: 'Training completed' });
      }
    });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    });
  });
}
