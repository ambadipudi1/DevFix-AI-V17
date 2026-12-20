import fs from 'fs';
import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import { GoogleGenAI } from '@google/genai';
import { createServer as createViteServer } from 'vite';

// Server Configuration & Middlewares
import { config, getSafeConfigSummary } from './server/config/env';
import { getAllowedViteHosts } from './server/config/allowedHosts';
import { requestIdMiddleware } from './server/observability/requestId';
import { securityHeadersMiddleware } from './server/middleware/securityHeaders';
import { rateLimiters } from './server/middleware/rateLimiter';
import { validateDebugRequest, validateMcpCall } from './server/middleware/validator';
import { optionalAuth, requireAuth, requireAdmin } from './server/middleware/auth';
import { errorHandler } from './server/middleware/errorHandler';
import { asyncHandler } from './server/middleware/asyncHandler';

// Observability & Database
import { logger } from './server/observability/logger';
import { metrics } from './server/observability/metrics';
import { tracer } from './server/observability/tracer';
import { db, VerificationStatus } from './server/database/db';
import { callGeminiWithRetry } from './server/services/geminiCaller';
import { runDebugPipeline } from './server/services/debugPipeline';

// Modular Routes
import authRoutes from './server/routes/authRoutes';
import healthRoutes from './server/routes/healthRoutes';
import adminRoutes from './server/routes/adminRoutes';
import repositoryRoutes from './server/routes/repositoryRoutes';
import predictionRoutes from './server/routes/predictionRoutes';
import qualityRoutes from './server/routes/qualityRoutes';
import cicdRoutes from './server/routes/cicdRoutes';
import { DemoRepositorySeed } from './server/data/demoRepository';

// Agents & MCP & Transformer Bridge
import { MANAGER_SYSTEM_INSTRUCTION } from './src/agents/managerAgent';
import { runCompletePipelineAudit } from './src/agents/debugging/debuggingAgents';
import { mcpServer } from './mcp-server/server';
import { mcpClient } from './src/services/mcpClient';
import {
  isTransformerTrainingActive,
  runTransformerBridgeCommand,
  streamTransformerTraining,
  validateAndClampTrainParams,
} from './src/services/transformerBridge';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const app = express();
const PORT = config.port;

// Bind server-side MCP Server instance to the mcpClient for zero-overhead local dispatch
mcpClient.setServerProvider(mcpServer);

// Demo repository seeding is opt-in only outside production
if (config.seedDemoUser && config.nodeEnv !== 'production') {
  DemoRepositorySeed.ensureDemoRepository(false, 'user_demo_01').catch((err) => {
    console.warn('[Demo Repository Seed Notice]:', err.message);
  });
}

// 1. Security Headers & Request ID Tracing
app.use(securityHeadersMiddleware);
app.use(requestIdMiddleware);
app.use(express.json({ limit: '25mb' }));

// 2. Global Rate Limiter
app.use(rateLimiters.general);

// 3. Mount Health & Status Routes First
app.use('/', healthRoutes);

// 4. Mount Modular API Routes
app.use('/api/auth', authRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api/repositories', repositoryRoutes);
app.use('/api', predictionRoutes);
app.use('/api', qualityRoutes);
app.use('/api/cicd', cicdRoutes);

function getGeminiClient(): GoogleGenAI {
  if (!config.hasGeminiKey) {
    throw new Error('GEMINI_API_KEY environment variable is not configured.');
  }
  return new GoogleGenAI({
    apiKey: config.geminiApiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'devfix-ai-production',
      },
    },
  });
}

export { callGeminiWithRetry };

// ==========================================
// MCP Server Endpoints
// ==========================================
app.get('/api/mcp/tools', (_req, res) => {
  res.json({
    status: 'connected',
    serverVersion: '1.0.0-mcp',
    tools: mcpServer.listTools(),
  });
});

function isPathInsideOrEqual(targetPath: string, rootPath: string): boolean {
  try {
    const resolvedTarget = fs.existsSync(targetPath) ? fs.realpathSync(targetPath) : path.resolve(targetPath);
    const resolvedRoot = fs.existsSync(rootPath) ? fs.realpathSync(rootPath) : path.resolve(rootPath);
    return resolvedTarget === resolvedRoot || resolvedTarget.startsWith(resolvedRoot + path.sep);
  } catch {
    return false;
  }
}

app.post(
  '/api/mcp/call',
  rateLimiters.execution,
  requireAuth,
  validateMcpCall,
  asyncHandler(async (req, res) => {
    const startTime = Date.now();
    const requestId = req.id || 'mcp_call';
    const tool = req.body.tool as string;
    const toolArgs = (req.body.arguments || {}) as Record<string, any>;
    const isAdmin = req.userRole === 'admin';
    const ownedRepos = db.getRepositories(req.userId, isAdmin);

    const workspaceBoundTools = new Set([
      'apply_patch',
      'generate_diff',
      'run_tests',
      'git_status',
      'git_diff',
      'search_project',
    ]);

    if (workspaceBoundTools.has(tool) || typeof toolArgs.workspacePath === 'string' || typeof toolArgs.originalPath === 'string') {
      const wsPath = toolArgs.workspacePath;
      const origPath = toolArgs.originalPath;

      if (typeof wsPath !== 'string' || !wsPath.trim()) {
        return res.status(403).json({
          success: false,
          error: { code: 'FORBIDDEN', message: 'Authorized repository workspacePath is required for this MCP tool.' },
        });
      }

      const matchingRepo = ownedRepos.find((r) => isPathInsideOrEqual(wsPath, r.workspacePath));
      if (!matchingRepo) {
        return res.status(403).json({
          success: false,
          error: { code: 'FORBIDDEN', message: 'Forbidden: workspacePath does not belong to an owned repository.' },
        });
      }

      if (typeof origPath === 'string' && !isPathInsideOrEqual(origPath, matchingRepo.originalPath)) {
        return res.status(403).json({
          success: false,
          error: { code: 'FORBIDDEN', message: 'Forbidden: originalPath does not belong to the authorized repository.' },
        });
      }
    }

    const telemetryTools = new Set([
      'get_repository_history',
      'get_test_history',
      'get_build_history',
      'get_security_history',
      'get_dependency_history',
      'get_performance_history',
      'get_change_hotspots',
      'get_maintenance_history',
    ]);
    if (telemetryTools.has(tool)) {
      const repoId = typeof toolArgs.repositoryId === 'string' && toolArgs.repositoryId.trim()
        ? toolArgs.repositoryId.trim()
        : 'repo_demo_01';
      if (repoId !== 'repo_demo_01' && !isAdmin) {
        const repo = db.getRepositoryById(repoId);
        if (!repo || repo.userId !== req.userId) {
          return res.status(403).json({
            success: false,
            error: { code: 'FORBIDDEN', message: 'Forbidden: you do not own this repository telemetry.' },
          });
        }
      }
    }

    try {
      const response = await mcpServer.executeTool({
        ...req.body,
        userId: req.userId,
        requestId,
      });
      const duration = Date.now() - startTime;
      metrics.recordMcpCall(tool, duration, Boolean(response.success));
      return res.json(response);
    } catch (err: any) {
      const duration = Date.now() - startTime;
      metrics.recordMcpCall(tool || 'unknown', duration, false);
      metrics.recordError(requestId, 'MCP_ERROR', 'MCP_SERVER', err?.message || 'MCP execution failed');
      return res.status(500).json({
        success: false,
        error: {
          code: 'MCP_ERROR',
          message: err?.message || 'MCP execution failed',
        },
      });
    }
  })
);

app.get('/api/mcp/activity', requireAuth, requireAdmin, (_req, res) => {
  res.json({
    status: 'ok',
    activity: mcpServer.getActivityLog({ isAdmin: true }),
  });
});

// ==========================================
// Multi-Agent Debugging Endpoints (Unified Pipeline)
// ==========================================

function resolveSessionVerificationStatus(originalCode: string, result: any): {
  status: VerificationStatus;
  verificationPassed: boolean;
} {
  const verificationPassed = Boolean(
    result?.verificationStatus === 'verified' && result?.review?.approved && result?.execution?.attempted && result?.execution?.success
  );
  const corrected = typeof result?.correctedCode === 'string' ? result.correctedCode : originalCode;
  const hasCandidate = corrected.trim() !== originalCode.trim();

  if (verificationPassed) {
    return { status: 'verified', verificationPassed: true };
  }
  if (result?.verificationStatus === 'cancelled') {
    return { status: 'cancelled', verificationPassed: false };
  }
  if (result?.execution?.attempted && !result?.execution?.success) {
    return { status: 'failed', verificationPassed: false };
  }
  if (!hasCandidate && result?.status !== 'no_error') {
    return { status: 'no_candidate', verificationPassed: false };
  }
  return {
    status: result?.verificationStatus === 'verified' ? 'unverified' : (result?.verificationStatus as VerificationStatus) || 'unverified',
    verificationPassed: false,
  };
}

app.post(
  '/api/devfix/debug-stream',
  optionalAuth,
  rateLimiters.ai,
  validateDebugRequest,
  asyncHandler(async (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');

    const requestId = req.id || `stream_${Date.now()}`;
    const startTime = Date.now();
    let streamClosed = false;
    const abortController = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) {
        streamClosed = true;
        abortController.abort();
      }
    });

    tracer.startTrace(requestId, 'debug_stream', req.userId);

    const sendEvent = (data: any) => {
      if (!streamClosed && !abortController.signal.aborted && !res.writableEnded) {
        res.write(`data: ${JSON.stringify(data)}\n\n`);
      }
    };

    try {
      const { language, code, description, testExecution = true, preferredModel, externalAiConsent } = req.body;

      const finalResult = await runDebugPipeline({
        code,
        language: language || 'Python',
        description,
        testExecution,
        preferredModel,
        externalAiConsent,
        requestId,
        userId: req.userId,
        signal: abortController.signal,
        onProgress: (event) => {
          sendEvent({
            type: 'timeline',
            timeline: event.timeline,
            step: event.step,
            mcpActivity: event.mcpActivity,
          });
        },
      });

      const duration = Date.now() - startTime;
      metrics.recordApiRequest(duration, true);
      tracer.finishTrace(requestId, 'success', finalResult.modelTarget);

      // Persist server-side only for authenticated users (anonymous sessions stay in browser localStorage)
      if (req.userId) {
        const resolved = resolveSessionVerificationStatus(code, finalResult);
        const saved = db.saveSession({
          userId: req.userId,
          language: language || 'Python',
          originalCode: code,
          problemSummary: finalResult.summary || 'Code analysis',
          finalFixedCode: finalResult.correctedCode || code,
          status: resolved.status,
          verificationStatus: resolved.status,
          modelUsed: finalResult.engineUsed || finalResult.modelTarget || 'staticAnalysis',
          attempts: finalResult.attempts || 1,
          durationMs: duration,
          verificationPassed: resolved.verificationPassed,
          mcpToolsUsed: finalResult.mcpToolsUsed || [],
          workflowId: finalResult.workflowId,
        });
        (finalResult as any).sessionId = saved.id;
      }

      sendEvent({ type: 'result', data: finalResult });
      if (!res.writableEnded) res.end();
    } catch (error: any) {
      if (error?.name === 'AbortError' || abortController.signal.aborted) {
        logger.info('debug_stream_cancelled', requestId, { userId: req.userId });
        tracer.finishTrace(requestId, 'error', undefined, 'Cancelled by client');
        if (!res.writableEnded) res.end();
        return;
      }
      logger.error('debug_stream_error', requestId, 'PIPELINE_ERROR', error?.message || 'Pipeline error', 'ORCHESTRATOR');
      tracer.finishTrace(requestId, 'error', undefined, error?.message);
      sendEvent({
        type: 'error',
        error: error?.message || 'An unexpected error occurred in the debugging pipeline.',
      });
      if (!res.writableEnded) res.end();
    }
  })
);

app.post(
  '/api/devfix/debug',
  optionalAuth,
  rateLimiters.ai,
  validateDebugRequest,
  asyncHandler(async (req, res) => {
    const requestId = req.id || `debug_${Date.now()}`;
    const startTime = Date.now();
    const { language, code, description, testExecution = true, preferredModel, externalAiConsent } = req.body;

    const result = await runDebugPipeline({
      code,
      language: language || 'Python',
      description,
      testExecution,
      preferredModel,
      externalAiConsent,
      requestId,
      userId: req.userId,
    });

    const duration = Date.now() - startTime;
    metrics.recordApiRequest(duration, true);

    if (req.userId) {
      const resolved = resolveSessionVerificationStatus(code, result);
      const saved = db.saveSession({
        userId: req.userId,
        language: language || 'Python',
        originalCode: code,
        problemSummary: result.summary,
        finalFixedCode: result.correctedCode,
        status: resolved.status,
        verificationStatus: resolved.status,
        modelUsed: result.engineUsed || result.modelTarget || 'staticAnalysis',
        attempts: result.attempts || 1,
        durationMs: duration,
        verificationPassed: resolved.verificationPassed,
        mcpToolsUsed: result.mcpToolsUsed || [],
        workflowId: result.workflowId,
      });
      (result as any).sessionId = saved.id;
    }

    return res.json(result);
  })
);

app.get(
  '/api/devfix/pipeline-audit',
  requireAuth,
  requireAdmin,
  asyncHandler(async (req, res) => {
    const auditSummary = await runCompletePipelineAudit(req.id || `audit_${Date.now()}`);
    res.json(auditSummary);
  })
);

app.post(
  '/api/devfix/followup',
  optionalAuth,
  rateLimiters.ai,
  asyncHandler(async (req, res) => {
    const { language, originalCode, debuggingResult, question } = req.body || {};
    if (!question || typeof question !== 'string' || !question.trim()) {
      return res.status(400).json({ error: 'Question cannot be empty.' });
    }
    if (question.length > 2000) {
      return res.status(400).json({ error: 'Question exceeds maximum length of 2000 characters.' });
    }

    const buildOfflineExplanation = () => {
      const langLabel = language || debuggingResult?.language || 'submitted';
      const probList = Array.isArray(debuggingResult?.problems) ? debuggingResult.problems : [];
      const changesList = Array.isArray(debuggingResult?.changes) ? debuggingResult.changes : [];
      const execStatus = debuggingResult?.execution?.unavailable
        ? 'Host execution was disabled by server safety policy, so runtime verification did not run.'
        : debuggingResult?.execution?.attempted
        ? debuggingResult.execution.success
          ? 'Smoke execution exited cleanly (exit 0).'
          : 'Smoke execution failed and needs revision.'
        : 'Runtime execution was skipped.';
      const issueLine =
        probList.length > 0
          ? `Identified ${probList.length} ${langLabel} issue(s): ${probList.map((p: any) => p.title).join('; ')}.`
          : `No specific heuristic defect pattern matched in the ${langLabel} snippet.`;
      const changeLine =
        changesList.length > 0
          ? `Proposed edit(s): ${changesList.join('; ')}.`
          : 'The source snippet was left unchanged.';
      return `Offline static explanation for "${question.trim().slice(0, 120)}": ${issueLine} ${changeLine} ${execStatus}`;
    };

    if (!config.hasGeminiKey || req.body.externalAiConsent !== true) {
      return res.json({ reply: buildOfflineExplanation() });
    }

    try {
      const ai = getGeminiClient();
      const prompt = `User question: ${question}\nLanguage: ${language || 'Unknown'}\nCode:\n${String(originalCode || '').slice(0, 8000)}\nAnalysis Summary: ${debuggingResult?.summary || ''}`;
      const response = await callGeminiWithRetry(ai, {
        model: config.geminiModel,
        contents: prompt,
        config: { systemInstruction: MANAGER_SYSTEM_INSTRUCTION },
      });
      return res.json({ reply: response.text || buildOfflineExplanation() });
    } catch {
      return res.json({ reply: buildOfflineExplanation() });
    }
  })
);

// ==========================================
// History Endpoints (Authenticated Owner Scope)
// ==========================================
app.get('/api/history', requireAuth, (req, res) => {
  const sessions = db.getSessions(req.userId);
  res.json({ success: true, sessions });
});

app.delete('/api/history/:id', requireAuth, (req, res) => {
  const success = db.deleteSession(req.params.id, req.userId);
  if (!success) {
    return res.status(404).json({
      success: false,
      error: { code: 'NOT_FOUND', message: 'History session not found or not owned by current user.' },
    });
  }
  res.json({ success: true });
});

app.delete('/api/history', requireAuth, (req, res) => {
  const cleared = db.clearSessions(req.userId);
  res.json({ success: true, count: cleared });
});

// ==========================================
// Stage 5: DevFix Transformer Lab Endpoints
// ==========================================
app.get(
  '/api/transformer/status',
  asyncHandler(async (_req, res) => {
    try {
      const status = await runTransformerBridgeCommand(['status']);
      res.json(status);
    } catch {
      res.json({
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
          'PyTorch is not installed in the local environment. Transformer Lab is operating in algorithmic simulation mode.',
        default_config: {
          d_model: 128,
          num_heads: 4,
          num_layers: 2,
          d_ff: 512,
          max_seq_len: 64,
        },
      });
    }
  })
);

app.post(
  '/api/transformer/tokenize',
  asyncHandler(async (req, res) => {
    const text = typeof req.body?.text === 'string' ? req.body.text.slice(0, 2000) : '';
    const result = await runTransformerBridgeCommand(['tokenize', '--text', text]);
    res.json(result);
  })
);

app.get(
  '/api/transformer/positional',
  asyncHandler(async (req, res) => {
    const rawSeq = Number(req.query.seq_len ?? 16);
    const seqLen = Number.isFinite(rawSeq) ? Math.min(128, Math.max(1, Math.round(rawSeq))) : 16;
    const rawD = Number(req.query.d_model ?? 64);
    const dModel = [32, 64, 128, 256].includes(rawD) ? rawD : 64;
    const result = await runTransformerBridgeCommand([
      'positional',
      '--seq-len',
      String(seqLen),
      '--d-model',
      String(dModel),
    ]);
    res.json(result);
  })
);

app.post(
  '/api/transformer/attention',
  asyncHandler(async (req, res) => {
    const text =
      typeof req.body?.text === 'string' && req.body.text.trim()
        ? req.body.text.slice(0, 1000)
        : 'The programmer fixed the error';
    const result = await runTransformerBridgeCommand(['attention', '--text', text]);
    res.json(result);
  })
);

app.post(
  '/api/transformer/generate',
  asyncHandler(async (req, res) => {
    const prompt =
      typeof req.body?.prompt === 'string' && req.body.prompt.trim()
        ? req.body.prompt.slice(0, 1000)
        : 'The code has';
    const rawTokens = Number(req.body?.maxTokens ?? 12);
    const maxTokens = Number.isFinite(rawTokens) ? Math.min(64, Math.max(1, Math.round(rawTokens))) : 12;
    const rawTemp = Number(req.body?.temperature ?? 0.7);
    const temperature = Number.isFinite(rawTemp) ? Math.min(2.0, Math.max(0.1, rawTemp)) : 0.7;

    const result = await runTransformerBridgeCommand([
      'generate',
      '--prompt',
      prompt,
      '--max-tokens',
      String(maxTokens),
      '--temperature',
      String(temperature),
    ]);
    res.json(result);
  })
);

app.post(
  '/api/transformer/train-stream',
  requireAuth,
  requireAdmin,
  asyncHandler(async (req, res) => {
    if (isTransformerTrainingActive()) {
      return res.status(409).json({
        success: false,
        error: {
          code: 'CONFLICT',
          message: 'A Transformer Lab training job is already in progress.',
        },
      });
    }

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');

    const abortController = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) {
        abortController.abort();
      }
    });

    const sendEvent = (data: any) => {
      if (!abortController.signal.aborted && !res.writableEnded) {
        res.write(`data: ${JSON.stringify(data)}\n\n`);
      }
    };

    try {
      const clamped = validateAndClampTrainParams(req.body || {});
      sendEvent({
        type: 'start',
        message: `Starting bounded Transformer training (epochs=${clamped.epochs}, d_model=${clamped.d_model})...`,
      });

      const finalResult = await streamTransformerTraining(
        clamped,
        (progress) => {
          sendEvent({ type: 'progress', progress });
        },
        abortController.signal
      );

      sendEvent({ type: 'completed', result: finalResult });
      if (!res.writableEnded) res.end();
    } catch (err: any) {
      sendEvent({ type: 'error', error: err?.message || 'Training failed' });
      if (!res.writableEnded) res.end();
    }
  })
);

// Explicit JSON 404 for unknown /api/* routes BEFORE Vite/SPA fallback
app.use('/api', (req, res) => {
  return res.status(404).json({
    success: false,
    error: {
      code: 'NOT_FOUND',
      message: `API endpoint not found: ${req.method} ${req.originalUrl}`,
    },
  });
});

// Central Error Handler Middleware (JSON responses for Express errors)
app.use(errorHandler);

export function resolveDistDir(): string | null {
  // Strictly resolve isolated client build directory (`dist/client`) so `dist/server.js` is never in static root
  const candidates = [
    path.resolve(__dirname, 'client'),
    path.resolve(__dirname, 'dist', 'client'),
    path.resolve(process.cwd(), 'dist', 'client'),
  ];

  for (const candidate of candidates) {
    if (fs.existsSync(path.join(candidate, 'index.html'))) {
      return candidate;
    }
  }
  return null;
}

// Setup Vite middleware or static serving
let serverInstance: any;

export async function startServer() {
  const isProd = config.nodeEnv === 'production';

  if (!isProd) {
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        port: PORT,
        host: '0.0.0.0',
        allowedHosts: getAllowedViteHosts(),
        hmr: process.env.DISABLE_HMR !== 'true',
        watch: process.env.DISABLE_HMR === 'true' ? null : {},
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = resolveDistDir();
    if (!distPath) {
      logger.error(
        'missing_built_assets',
        'sys_init',
        'ASSET_ERROR',
        'Production frontend bundle (dist/client/index.html) not found. Run "npm run build" before starting in production mode.',
        'STATIC_SERVER'
      );
      app.get('*', (_req, res) => {
        res.status(503).json({
          success: false,
          error: {
            code: 'ASSETS_UNAVAILABLE',
            message: 'Frontend assets are not built. Run "npm run build" before starting production server.',
          },
        });
      });
    } else {
      app.use((req, res, next) => {
        if (req.path === '/server.js' || req.path.startsWith('/dist/') || req.path.endsWith('.map')) {
          return res.status(404).json({
            success: false,
            error: { code: 'NOT_FOUND', message: 'Resource not found.' },
          });
        }
        return next();
      });
      app.use(express.static(distPath));
      app.get('*', (_req, res) => {
        res.sendFile(path.join(distPath, 'index.html'));
      });
    }
  }

  const bindHost = process.env.DEVFIX_LOCAL_ONLY === 'true' ? '127.0.0.1' : '0.0.0.0';
  serverInstance = app.listen(PORT, bindHost, () => {
    logger.info('server_started', 'sys_init', {
      port: PORT,
      mode: config.nodeEnv,
      safeConfig: getSafeConfigSummary(),
    });
    console.log(`[DevFix AI Server] Running on http://${bindHost}:${PORT} (${config.nodeEnv})`);
  });
}

function handleGracefulShutdown(signal: string) {
  console.log(`\n[Shutdown] Received ${signal}. Starting graceful shutdown...`);
  logger.info('graceful_shutdown_start', 'sys_shutdown', { signal });

  if (serverInstance) {
    serverInstance.close(() => {
      try {
        db.close();
      } catch {
        // ignore
      }
      logger.info('graceful_shutdown_complete', 'sys_shutdown');
      process.exit(0);
    });

    setTimeout(() => {
      console.warn('[Shutdown] Force terminating after timeout.');
      process.exit(1);
    }, 5000);
  } else {
    process.exit(0);
  }
}

process.on('SIGTERM', () => handleGracefulShutdown('SIGTERM'));
process.on('SIGINT', () => handleGracefulShutdown('SIGINT'));

// Only start server when executed directly as main process (not when imported in tests)
if (
  process.env.NODE_ENV !== 'test' &&
  !process.argv[1]?.includes('runTests') &&
  !process.argv[1]?.includes('runUnitTests') &&
  !process.argv[1]?.includes('runIntegrationTests')
) {
  startServer().catch((err) => {
    console.error('Failed to start DevFix server:', err);
    process.exit(1);
  });
}
