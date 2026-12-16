import crypto from 'crypto';
import dotenv from 'dotenv';
dotenv.config();

export interface AppConfig {
  nodeEnv: 'development' | 'production' | 'test';
  port: number;
  appUrl: string;
  corsOrigin: string;
  geminiApiKey: string;
  hasGeminiKey: boolean;
  geminiModel: string;
  geminiFallbackModel: string;
  jwtSecret: string;
  jwtExpiresIn: string;
  allowUnsafeHostExecution: boolean;
  enableSourceMutation: boolean;
  enableCicdRemoteConfig: boolean;
  seedDemoUser: boolean;
  seedDemoTelemetry: boolean;
  rateLimits: {
    general: number;
    auth: number;
    ai: number;
    execution: number;
  };
  executionLimits: {
    maxCodeSizeBytes: number;
    executionTimeoutMs: number;
    maxOutputLengthChars: number;
  };
  maxRepoImportBytes: number;
  mcpServerUrl: string;
  transformerServiceUrl: string;
  databasePath: string;
  workspaceRetentionHours: number;
}

const KNOWN_INSECURE_JWT_SECRETS = new Set([
  'devfix_fallback_jwt_secret_dev_only_32_chars',
  'devfix_production_jwt_secret_change_in_production_minimum_32_chars',
  'devfix_production_secret_must_change_in_real_env',
  'changeme',
  'secret',
  'jwt_secret',
]);

function parseBoundedNumber(
  val: string | undefined,
  defaultVal: number,
  minVal: number,
  maxVal: number,
  name: string
): number {
  if (val === undefined || val.trim() === '') return defaultVal;
  const parsed = Number(val);
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed)) {
    throw new Error(`[CONFIG ERROR]: ${name} must be a valid integer (received "${val}").`);
  }
  if (parsed < minVal || parsed > maxVal) {
    throw new Error(`[CONFIG ERROR]: ${name} (${parsed}) must be between ${minVal} and ${maxVal}.`);
  }
  return parsed;
}

export function resolveJwtSecret(
  envValue: string | undefined,
  envMode: 'development' | 'production' | 'test'
): string {
  const trimmed = (envValue || '').trim();
  const isKnownInsecure = !trimmed || KNOWN_INSECURE_JWT_SECRETS.has(trimmed);

  if (envMode === 'production') {
    if (isKnownInsecure || trimmed.length < 32) {
      throw new Error(
        '[CONFIG ERROR]: JWT_SECRET must be explicitly set to a strong non-default secret of at least 32 characters in production.'
      );
    }
    return trimmed;
  }

  if (isKnownInsecure || trimmed.length < 32) {
    return crypto.randomBytes(32).toString('hex');
  }
  return trimmed;
}

const rawNodeEnv = (process.env.NODE_ENV || 'development').trim();
const nodeEnv: AppConfig['nodeEnv'] =
  rawNodeEnv === 'production' || rawNodeEnv === 'test' ? rawNodeEnv : 'development';

const geminiApiKey = (process.env.GEMINI_API_KEY || '').trim();
const hasGeminiKey = Boolean(geminiApiKey && geminiApiKey !== 'MY_GEMINI_API_KEY');
const geminiModel = (process.env.GEMINI_MODEL || 'gemini-2.5-flash').trim();
const geminiFallbackModel = (process.env.GEMINI_FALLBACK_MODEL || '').trim();

const jwtSecret = resolveJwtSecret(process.env.JWT_SECRET, nodeEnv);

if (!hasGeminiKey) {
  if (nodeEnv === 'production' && process.env.REQUIRE_GEMINI === 'true') {
    throw new Error('[CONFIG ERROR]: GEMINI_API_KEY is missing in production environment.');
  } else {
    console.info(
      '[Config Notice]: GEMINI_API_KEY not configured. Multi-agent system will use static analysis fallback.'
    );
  }
}

function resolveDatabasePath(): string {
  const envPath = (process.env.DATABASE_PATH || '').trim();
  if (
    !envPath ||
    envPath.includes('://') ||
    envPath.startsWith('postgresql:') ||
    envPath.startsWith('postgres:')
  ) {
    return './data/devfix.json';
  }
  return envPath;
}

export const config: AppConfig = {
  nodeEnv,
  port: parseBoundedNumber(process.env.PORT, 3000, 1, 65535, 'PORT'),
  appUrl: (process.env.APP_URL || 'http://localhost:3000').trim(),
  corsOrigin: (process.env.CORS_ORIGIN || '').trim(),
  geminiApiKey,
  hasGeminiKey,
  geminiModel,
  geminiFallbackModel,
  jwtSecret,
  jwtExpiresIn: (process.env.JWT_EXPIRES_IN || '7d').trim(),
  allowUnsafeHostExecution: process.env.ALLOW_UNSAFE_HOST_EXECUTION === 'true',
  enableSourceMutation: process.env.ENABLE_SOURCE_MUTATION === 'true',
  enableCicdRemoteConfig: process.env.ENABLE_CICD_REMOTE_CONFIG === 'true',
  seedDemoUser: process.env.SEED_DEMO_USER === 'true',
  seedDemoTelemetry: process.env.SEED_DEMO_TELEMETRY === 'true',
  rateLimits: {
    general: parseBoundedNumber(process.env.RATE_LIMIT_GENERAL, 120, 1, 10000, 'RATE_LIMIT_GENERAL'),
    auth: parseBoundedNumber(process.env.RATE_LIMIT_AUTH, 15, 1, 1000, 'RATE_LIMIT_AUTH'),
    ai: parseBoundedNumber(process.env.RATE_LIMIT_AI, 20, 1, 1000, 'RATE_LIMIT_AI'),
    execution: parseBoundedNumber(process.env.RATE_LIMIT_EXECUTION, 30, 1, 1000, 'RATE_LIMIT_EXECUTION'),
  },
  executionLimits: {
    maxCodeSizeBytes: parseBoundedNumber(
      process.env.MAX_CODE_SIZE_BYTES,
      65536,
      256,
      1048576,
      'MAX_CODE_SIZE_BYTES'
    ),
    executionTimeoutMs: parseBoundedNumber(
      process.env.EXECUTION_TIMEOUT_MS,
      6000,
      500,
      30000,
      'EXECUTION_TIMEOUT_MS'
    ),
    maxOutputLengthChars: parseBoundedNumber(
      process.env.MAX_OUTPUT_LENGTH_CHARS,
      10000,
      500,
      200000,
      'MAX_OUTPUT_LENGTH_CHARS'
    ),
  },
  maxRepoImportBytes: parseBoundedNumber(
    process.env.MAX_REPO_IMPORT_BYTES,
    15 * 1024 * 1024,
    1024 * 1024,
    50 * 1024 * 1024,
    'MAX_REPO_IMPORT_BYTES'
  ),
  mcpServerUrl: (process.env.MCP_SERVER_URL || 'http://localhost:3000/api/mcp').trim(),
  transformerServiceUrl: (process.env.TRANSFORMER_SERVICE_URL || 'http://localhost:3000/api/transformer').trim(),
  databasePath: resolveDatabasePath(),
  workspaceRetentionHours: parseBoundedNumber(
    process.env.WORKSPACE_RETENTION_HOURS,
    24,
    1,
    720,
    'WORKSPACE_RETENTION_HOURS'
  ),
};

// Safe config summary for logs/telemetry (never prints secrets!)
export function getSafeConfigSummary() {
  return {
    nodeEnv: config.nodeEnv,
    port: config.port,
    hasGeminiKey: config.hasGeminiKey,
    geminiModel: config.geminiModel,
    hasJwtSecret: Boolean(config.jwtSecret),
    allowUnsafeHostExecution: config.allowUnsafeHostExecution,
    enableSourceMutation: config.enableSourceMutation,
    rateLimits: config.rateLimits,
    executionLimits: config.executionLimits,
  };
}
