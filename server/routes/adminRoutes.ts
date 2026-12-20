import { Router, Request, Response } from 'express';
import { metrics } from '../observability/metrics';
import { logger } from '../observability/logger';
import { tracer } from '../observability/tracer';
import { db, VerificationStatus } from '../database/db';
import { ModelRouter } from '../services/modelRouter';
import { StaticAnalyzerFallback } from '../services/staticAnalyzer';
import { mcpServer } from '../../mcp-server/server';
import { requireAuth, requireAdmin } from '../middleware/auth';
import { asyncHandler } from '../middleware/asyncHandler';
import { evaluateVerificationDecision } from '../../src/agents/verification/verificationPolicy';
import { computeSha256 } from '../../src/agents/analysis/candidatePatchEngine';

const router = Router();

// All operational & administrative endpoints require authenticated administrator role
router.use(requireAuth, requireAdmin);

router.get('/metrics', (_req: Request, res: Response) => {
  res.json({
    success: true,
    data: metrics.getSnapshot(),
  });
});

router.get('/logs', (req: Request, res: Response) => {
  const limit = Math.min(200, Math.max(1, parseInt(req.query.limit as string, 10) || 50));
  const component = req.query.component as string | undefined;
  res.json({
    success: true,
    data: logger.getRecentLogs(limit, component),
  });
});

router.get('/traces', (req: Request, res: Response) => {
  const limit = Math.min(100, Math.max(1, parseInt(req.query.limit as string, 10) || 20));
  res.json({
    success: true,
    data: tracer.getRecentTraces(limit),
  });
});

router.get('/export', (_req: Request, res: Response) => {
  res.json({
    success: true,
    data: db.exportData(),
  });
});

router.post('/reset-metrics', (_req: Request, res: Response) => {
  metrics.reset();
  logger.clearLogs();
  res.json({ success: true, message: 'Metrics and logs have been reset.' });
});

/**
 * Canonical End-to-End Demo Runner (honest execution reporting)
 */
router.post(
  '/run-e2e-demo',
  asyncHandler(async (req: Request, res: Response) => {
    const requestId = req.id || `demo_${Date.now()}`;
    const startTime = Date.now();

    const code = `numbers = [10, 20, 30]\n\nfor i in range(len(numbers) + 1):\n    print(numbers[i])`;
    const language = 'Python';

    tracer.startTrace(requestId, 'end_to_end_demo', req.userId);

    tracer.stepStart(requestId, 'Model Router', 'ROUTER', 'Selecting execution model engine');
    const route = ModelRouter.selectModel(code, language, undefined, requestId);
    tracer.stepEnd(requestId, 'Model Router', 'success', `Target: ${route.target} (${route.reason})`);

    tracer.stepStart(requestId, 'Analyzer Agent', 'Analyzer Agent', 'Detecting off-by-one boundary bug');
    const analysis = StaticAnalyzerFallback.analyze(language, code);
    tracer.stepEnd(requestId, 'Analyzer Agent', 'success', analysis.summary, { errorTypes: analysis.errorTypes });

    tracer.stepStart(requestId, 'Fixer Agent', 'Fixer Agent', 'Refactoring range boundary to range(len(numbers))');
    const correctedCode = analysis.correctedCode;
    tracer.stepEnd(requestId, 'Fixer Agent', 'success', 'Corrected loop boundary code produced', { correctedCode });

    tracer.stepStart(requestId, 'Tester Agent', 'Tester Agent', 'Evaluating corrected code via MCP run_code');
    const mcpResult = await mcpServer.executeTool({
      tool: 'run_code',
      arguments: {
        language: 'Python',
        code: correctedCode,
      },
      requesterAgent: 'Tester Agent (Admin E2E Demo)',
      userId: req.userId,
      requestId,
    });

    const unavailable = Boolean(mcpResult.data?.unavailable);
    const executionSucceeded = Boolean(mcpResult.success && mcpResult.data?.success && !unavailable);
    tracer.stepEnd(
      requestId,
      'Tester Agent',
      unavailable ? 'skipped' : executionSucceeded ? 'success' : 'failed',
      unavailable ? 'Sandbox execution unavailable (disabled by default)' : executionSucceeded ? 'Execution passed with exit code 0' : 'Execution failed',
      {
        toolName: 'run_code',
        stdout: mcpResult.data?.stdout || '',
        unavailable,
      }
    );

    tracer.stepStart(requestId, 'Reviewer Agent', 'Reviewer Agent', 'Reviewing verification evidence');
    const hasCandidate = correctedCode.trim() !== code.trim();
    const centralDecision = evaluateVerificationDecision({
      noCandidate: !hasCandidate,
      hasValidNonEmptyCandidate: hasCandidate,
      staticValidationPassed: true,
      candidateModified: hasCandidate,
      originalSourceHash: computeSha256(code),
      candidateSourceHash: computeSha256(correctedCode),
      workflowId: requestId,
      expectedWorkflowId: requestId,
      executionAttempted: !unavailable && Boolean(mcpResult.data?.attempted),
      executionUnavailable: unavailable,
      executionProvider: mcpResult.data?.executionProvider,
      trustedExecutionProvider: mcpResult.data?.trustedProvider,
      baselineReproduced: false,
      candidateRuntimeSuccess: executionSucceeded,
      verificationKind: !unavailable && mcpResult.data?.attempted ? 'smoke' : 'none',
      behavioralTestsPassed: false,
      regressionTestsPassed: false,
      totalTests: null,
      passedTests: null,
      failedTests: null,
      skippedTests: null,
    });
    const reviewApproved = centralDecision.eligibleForVerified;
    const verificationStatus: VerificationStatus = centralDecision.verificationStatus;
    const reviewSummary = !hasCandidate
      ? 'No candidate patch diff was generated (no_candidate).'
      : unavailable
      ? 'Static analysis proposed a boundary fix, but host code execution is disabled by default so runtime verification is unavailable.'
      : centralDecision.classification === 'smoke_execution'
      ? 'Smoke execution passed (exit 0), but behavioral and regression assertions were not run; verification remains unverified.'
      : executionSucceeded
      ? centralDecision.reason
      : 'Verification execution failed; review required.';
    tracer.stepEnd(requestId, 'Reviewer Agent', reviewApproved ? 'success' : 'skipped', reviewSummary, {
      approved: reviewApproved,
      verificationStatus,
      classification: centralDecision.classification,
    });

    const totalDuration = Date.now() - startTime;
    tracer.finishTrace(requestId, reviewApproved ? 'success' : 'error', route.target);

    if (req.userId) {
      db.saveSession({
        userId: req.userId,
        language,
        originalCode: code,
        problemSummary: analysis.summary,
        finalFixedCode: correctedCode,
        status: verificationStatus,
        verificationStatus,
        modelUsed: route.target,
        attempts: 1,
        durationMs: totalDuration,
        verificationPassed: reviewApproved,
        mcpToolsUsed: ['run_code'],
      });
    }

    return res.json({
      success: true,
      requestId,
      durationMs: totalDuration,
      modelTarget: route.target,
      verificationStatus,
      analysis,
      fixedCode: correctedCode,
      execution: {
        attempted: !unavailable && Boolean(mcpResult.data?.attempted ?? true),
        unavailable,
        stdout: mcpResult.data?.stdout || '',
        stderr: mcpResult.data?.stderr || (typeof mcpResult.error === 'string' ? mcpResult.error : ''),
        success: executionSucceeded,
      },
      review: {
        approved: reviewApproved,
        verificationStatus,
        summary: reviewSummary,
      },
    });
  })
);

export default router;
