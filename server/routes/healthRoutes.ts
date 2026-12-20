import { Router, Request, Response } from 'express';
import fs from 'fs';
import { config } from '../config/env';
import { mcpServer } from '../../mcp-server/server';
import { db } from '../database/db';
import { ExecutionPolicy } from '../security/executionPolicy';

const router = Router();
const startTime = Date.now();

const handleHealth = (req: Request, res: Response) => {
  const dbHealth = db.checkHealth();
  const uptime = Math.floor((Date.now() - startTime) / 1000);
  const isHealthy = dbHealth.status === 'healthy';
  const statusCode = isHealthy ? 200 : 503;

  const isReady = isHealthy && mcpServer && mcpServer.listTools().length > 0;

  res.status(statusCode).json({
    status: isHealthy ? 'healthy' : 'degraded',
    ready: isReady,
    application: {
      name: 'DevFix AI Platform',
      status: isHealthy ? 'healthy' : 'degraded',
      version: '7.0.0-prod',
      uptimeSeconds: uptime,
      environment: config.nodeEnv,
      nodeVersion: process.version,
    },
    api: {
      status: 'operational',
      port: config.port,
      rateLimitsConfigured: true,
      hostExecutionEnabled: ExecutionPolicy.isHostExecutionEnabled(),
      sourceMutationEnabled: ExecutionPolicy.isSourceMutationEnabled(),
      routesMounted: [
        '/api/auth',
        '/api/admin',
        '/api/repositories',
        '/api/predictions',
        '/api/quality',
        '/api/cicd',
        '/api/health',
        '/api/ready',
      ],
    },
    database: {
      status: dbHealth.status,
      isLoaded: dbHealth.isLoaded,
      writable: dbHealth.writable,
      recordsCount: dbHealth.recordsCount,
      ...(dbHealth.error ? { error: dbHealth.error } : {}),
    },
    timestamp: new Date().toISOString(),
  });
};

const handleReadiness = (_req: Request, res: Response) => {
  const dbHealth = db.checkHealth();
  const mcpCount = mcpServer ? mcpServer.listTools().length : 0;
  const assetsReady =
    config.nodeEnv !== 'production' ||
    fs.existsSync('dist/client/index.html');

  const ready = dbHealth.status === 'healthy' && dbHealth.writable && mcpCount > 0 && assetsReady;

  res.status(ready ? 200 : 503).json({
    status: ready ? 'ready' : 'not_ready',
    ready,
    checks: {
      database: dbHealth.status === 'healthy' && dbHealth.writable,
      mcpToolsLoaded: mcpCount > 0,
      frontendAssets: assetsReady,
    },
    timestamp: new Date().toISOString(),
  });
};

const handleHealthDeps = async (_req: Request, res: Response) => {
  const dbHealth = db.checkHealth();
  const dbStatus = dbHealth.status;
  const geminiStatus = config.hasGeminiKey ? 'available' : 'unconfigured_fallback_ready';

  let transformerStatus = 'available';
  try {
    const checkpointExists = fs.existsSync('./transformer-lab/checkpoints/tiny_transformer.pt');
    transformerStatus = checkpointExists ? 'available' : 'simulation_ready';
  } catch {
    transformerStatus = 'unavailable';
  }

  const mcpStatus = mcpServer && mcpServer.listTools().length > 0 ? 'healthy' : 'unavailable';
  const allOk = dbStatus === 'healthy' && mcpStatus === 'healthy';

  res.status(allOk ? 200 : 503).json({
    status: allOk ? 'ok' : 'degraded',
    timestamp: new Date().toISOString(),
    uptimeSeconds: Math.floor((Date.now() - startTime) / 1000),
    dependencies: {
      database: dbStatus,
      gemini: geminiStatus,
      transformer: transformerStatus,
      mcp: mcpStatus,
    },
    toolsCount: mcpServer ? mcpServer.listTools().length : 0,
    capabilities: {
      localModel: process.env.AI_PROVIDER==='local',
      isolatedPythonConfigured: process.env.DEVFIX_PYTHON_RUNNER==='bubblewrap',
      hostExecutionEnabled: ExecutionPolicy.isHostExecutionEnabled(),
      sourceMutationEnabled: ExecutionPolicy.isSourceMutationEnabled(),
      geminiConfigured: config.hasGeminiKey,
    },
    modelRouter: {
      primary: config.hasGeminiKey ? config.geminiModel : 'staticAnalysis',
      geminiConfigured: config.hasGeminiKey,
      fallbackAvailable: true,
    },
  });
};

router.get('/health', handleHealth);
router.get('/api/health', handleHealth);

router.get('/ready', handleReadiness);
router.get('/api/ready', handleReadiness);

router.get('/health/dependencies', handleHealthDeps);
router.get('/api/health/dependencies', handleHealthDeps);

export default router;
