import { Router, Request, Response } from 'express';
import { CicdService } from '../services/cicdService';
import { config } from '../config/env';
import { logger } from '../observability/logger';
import { rateLimiters } from '../middleware/rateLimiter';
import { requireAuth, requireAdmin } from '../middleware/auth';
import { asyncHandler } from '../middleware/asyncHandler';
import { ExecutionPolicy } from '../security/executionPolicy';
import { spawn } from 'child_process';

const router = Router();

// All CI/CD inspection & admin endpoints require authentication
router.use(requireAuth);

// 1. Get Live CI/CD Pipeline Status
router.get(
  '/status',
  rateLimiters.general,
  asyncHandler(async (_req: Request, res: Response) => {
    const status = await CicdService.getPipelineStatus();
    res.json({ success: true, data: status });
  })
);

// 1b. Get and Update Dynamic CI/CD Configuration (admin-only)
router.get('/config', requireAdmin, rateLimiters.general, (_req: Request, res: Response) => {
  res.json({ success: true, data: CicdService.getConfig() });
});

router.post(
  '/config',
  requireAdmin,
  rateLimiters.general,
  asyncHandler(async (req: Request, res: Response) => {
    if (!config.enableCicdRemoteConfig) {
      return res.status(403).json({
        success: false,
        unavailable: true,
        error:
          'Remote CI/CD configuration mutations are disabled by default. Set ENABLE_CICD_REMOTE_CONFIG=true to enable runtime updates.',
      });
    }

    const { githubRepository, githubToken, renderDeployHookUrl, renderHealthUrl } = req.body || {};
    try {
      CicdService.updateConfig({ githubRepository, githubToken, renderDeployHookUrl, renderHealthUrl });
    } catch (err: any) {
      return res.status(400).json({ success: false, error: err.message });
    }

    const status = await CicdService.getPipelineStatus();
    return res.json({ success: true, message: 'CI/CD configuration saved successfully', data: status });
  })
);

// 2. Active Health Check Probe (SSRF-guarded)
router.get(
  '/health-check',
  rateLimiters.general,
  asyncHandler(async (req: Request, res: Response) => {
    const targetUrl = (req.query.url as string) || undefined;
    const result = await CicdService.verifyHealthEndpoint(targetUrl);
    if (result.statusCode === 400 && result.error) {
      return res.status(400).json({ success: false, error: result.error, data: result });
    }
    return res.json({ success: true, data: result });
  })
);

// 3. Simulate Full Local CI Run (Admin-only + explicitly gated by ExecutionPolicy)
router.post(
  '/simulate-local-ci',
  requireAdmin,
  rateLimiters.execution,
  asyncHandler(async (_req: Request, res: Response) => {
    if (!ExecutionPolicy.isHostExecutionEnabled()) {
      return res.status(503).json({
        success: false,
        unavailable: true,
        error:
          'Host CI subprocess execution is disabled by default (set ALLOW_UNSAFE_HOST_EXECUTION=true in local dev to enable).',
      });
    }

    const steps: Array<{ name: string; command: string; args: string[] }> = [
      { name: 'Lint', command: 'npm', args: ['run', 'lint'] },
      { name: 'TypeScript Typecheck', command: 'npm', args: ['run', 'typecheck'] },
      { name: 'Unit Tests', command: 'npm', args: ['run', 'test:unit'] },
      { name: 'Integration Tests', command: 'npm', args: ['run', 'test:integration'] },
      { name: 'Frontend Build', command: 'npm', args: ['run', 'build:frontend'] },
      { name: 'Backend Build', command: 'npm', args: ['run', 'build:backend'] },
    ];

    const results: Array<{
      name: string;
      passed: boolean;
      durationMs: number;
      output?: string;
    }> = [];

    let allPassed = true;

    for (const step of steps) {
      const start = Date.now();
      try {
        const stepResult = await new Promise<{ passed: boolean; output: string }>((resolve) => {
          const proc = spawn(step.command, step.args, {
            shell: false,
            env: { ...process.env, CI: 'true' },
          });

          let out = '';
          proc.stdout?.on('data', (d) => {
            out += d.toString();
          });
          proc.stderr?.on('data', (d) => {
            out += d.toString();
          });

          proc.on('close', (code) => {
            resolve({ passed: code === 0, output: out.slice(-1500) });
          });

          proc.on('error', (err) => {
            resolve({ passed: false, output: err.message });
          });
        });

        const durationMs = Date.now() - start;
        results.push({
          name: step.name,
          passed: stepResult.passed,
          durationMs,
          output: stepResult.output,
        });

        if (!stepResult.passed) {
          allPassed = false;
          break;
        }
      } catch (err: any) {
        logger.warn('cicd_local_sim_step_error', 'cicd_sim', err?.message || 'Step failed');
        results.push({
          name: step.name,
          passed: false,
          durationMs: Date.now() - start,
          output: err.message,
        });
        allPassed = false;
        break;
      }
    }

    return res.json({
      success: true,
      data: {
        allPassed,
        totalDurationMs: results.reduce((acc, r) => acc + r.durationMs, 0),
        stepsCount: steps.length,
        executedSteps: results,
        timestamp: new Date().toISOString(),
      },
    });
  })
);

export default router;
