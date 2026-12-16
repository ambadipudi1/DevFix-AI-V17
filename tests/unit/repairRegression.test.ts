import assert from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import AdmZip from 'adm-zip';
import { resolveJwtSecret } from '../../server/config/env';
import { CURRENT_DB_VERSION, Database, validateDatabaseSchema } from '../../server/database/db';
import { RepositoryImporter } from '../../server/repository/repositoryImporter';
import { runDebugPipeline } from '../../server/services/debugPipeline';
import { StaticAnalyzerFallback } from '../../server/services/staticAnalyzer';
import {
  callGeminiWithRetry,
  classifyGeminiError,
  isModelQuotaExhausted,
  resetQuotaCircuitBreaker,
} from '../../server/services/geminiCaller';
import { evaluateCandidateReview, runReviewerAgent } from '../../src/agents/reviewerAgent';
import { geminiService } from '../../src/services/geminiService';
import { runTransformerBridgeCommand, validateAndClampTrainParams } from '../../src/services/transformerBridge';
import { ContinuousQualityService } from '../../src/services/qualityService';
import { ExecutionPolicy } from '../../server/security/executionPolicy';

export async function runRepairRegressionUnitTests(): Promise<void> {
  console.log('  ▶ Running Repair Regression Unit Tests (AUTH, DB, REPO, DBG, AI, SSE, LAB)...');
  ExecutionPolicy.resetTestOverrides();
  resetQuotaCircuitBreaker();

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'devfix_repair_unit_'));

  try {
    // 1. AUTH-01: resolveJwtSecret rejects weak/default secrets in production and accepts strong >=32 char secrets
    assert.throws(
      () => resolveJwtSecret(undefined, 'production'),
      /JWT_SECRET/,
      'Missing JWT_SECRET in production must throw'
    );
    assert.throws(
      () => resolveJwtSecret('short_secret', 'production'),
      /JWT_SECRET/,
      'Short JWT_SECRET in production must throw'
    );
    assert.throws(
      () => resolveJwtSecret('devfix_production_jwt_secret_change_in_production_minimum_32_chars', 'production'),
      /JWT_SECRET/,
      'Known default JWT_SECRET in production must throw'
    );
    const strongSecret = 'x'.repeat(40);
    assert.strictEqual(resolveJwtSecret(strongSecret, 'production'), strongSecret);

    // 2. DB-01 & DATA-01: Schema validation, corrupted backup preservation, persistence failure handling, orphaned session exclusion, and telemetry provenance
    assert.throws(
      () => validateDatabaseSchema({ version: 999, sessions: [] }),
      /Unsupported database schema version/,
      'Invalid DB version must fail schema validation'
    );
    assert.throws(
      () => validateDatabaseSchema({ version: CURRENT_DB_VERSION, sessions: 'not-an-array' }),
      /expected an array/,
      'Non-array DB field must fail schema validation'
    );

    const corruptDbPath = path.join(tempDir, 'corrupt.json');
    const corruptPayload = '{"version": 4, "sessions": BROKEN_JSON';
    fs.writeFileSync(corruptDbPath, corruptPayload, 'utf8');

    const isolatedDb = new Database(corruptDbPath);
    const health = isolatedDb.checkHealth();
    assert.strictEqual(health.status, 'degraded', 'Corrupted DB must report degraded health');
    assert.strictEqual(health.isLoaded, false, 'Corrupted DB must not report loaded');
    assert.ok(health.corruptedBackupPath && fs.existsSync(health.corruptedBackupPath), 'Corrupted backup must be created');
    assert.strictEqual(
      fs.readFileSync(corruptDbPath, 'utf8'),
      corruptPayload,
      'Original corrupted file must remain intact without silent overwrite'
    );

    // Persistence failure path: parent path is an existing regular file -> ENOTDIR
    const regularFileParent = path.join(tempDir, 'not_a_directory');
    fs.writeFileSync(regularFileParent, 'blocker', 'utf8');
    const unwritableDb = new Database(path.join(regularFileParent, 'devfix.json'));
    const unwritableHealth = unwritableDb.checkHealth();
    assert.strictEqual(unwritableHealth.status, 'degraded');
    assert.strictEqual(unwritableHealth.writable, false);
    assert.throws(
      () => unwritableDb.createUser('fail@test.local', 'Pass1234!', 'Fail User', 'developer'),
      /Persistence failure/
    );

    // Orphaned legacy sessions (userId undefined) must not leak to authenticated user queries
    const legacyDbPath = path.join(tempDir, 'legacy.json');
    fs.writeFileSync(
      legacyDbPath,
      JSON.stringify({
        version: CURRENT_DB_VERSION,
        sessions: [
          {
            id: 'sess_orphan_1',
            language: 'Python',
            originalCode: 'secret_legacy = 1',
            problemSummary: 'legacy orphan',
            finalFixedCode: 'secret_legacy = 1',
            status: 'clean',
            modelUsed: 'staticAnalysis',
            attempts: 1,
            durationMs: 10,
            verificationPassed: false,
            mcpToolsUsed: [],
            createdAt: new Date().toISOString(),
          },
        ],
      }),
      'utf8'
    );
    const legacyDb = new Database(legacyDbPath);
    assert.strictEqual(legacyDb.getSessions('usr_any').length, 0, 'Orphaned legacy session must not appear in user reads');
    assert.strictEqual(legacyDb.clearSessions('usr_any'), 0, 'Orphaned legacy session must not be deleted by other users');

    const unseeded = ContinuousQualityService.getQualityMetrics('repo_clean_none');
    assert.strictEqual(unseeded.provenance, 'none');

    // 3. REPO-01: Archive zip-slip, symlink rejection, and cleanup on failed import
    const zipSlip = new AdmZip();
    zipSlip.addFile('escape.txt', Buffer.from('bad'));
    zipSlip.getEntries()[0].entryName = '../escape.txt';
    let zipSlipErr = '';
    try {
      const unexpected = await RepositoryImporter.importFromZip(zipSlip.toBuffer(), 'bad-zip', 'usr_test');
      isolatedDb.close();
      if (unexpected?.id) {
        const { db: globalDb } = await import('../../server/database/db');
        globalDb.deleteRepository(unexpected.id);
      }
    } catch (err: any) {
      zipSlipErr = err.message;
    }
    assert.ok(zipSlipErr.includes('Security Violation') || zipSlipErr.includes('Invalid'), 'Zip-slip must fail import');

    const symlinkZip = new AdmZip();
    symlinkZip.addFile('link.txt', Buffer.from('/etc/passwd'));
    const entry = symlinkZip.getEntries()[0];
    // POSIX S_IFLNK (0o120000) << 16 as unsigned 32-bit integer in header.attr
    entry.header.attr = (0o120777 << 16) >>> 0;
    let symlinkErr = '';
    try {
      const unexpected = await RepositoryImporter.importFromZip(symlinkZip.toBuffer(), 'symlink-zip', 'usr_test');
      if (unexpected?.id) {
        const { db: globalDb } = await import('../../server/database/db');
        globalDb.deleteRepository(unexpected.id);
      }
    } catch (err: any) {
      symlinkErr = err.message;
    }
    assert.ok(symlinkErr.includes('Symbolic link'), 'POSIX symlink zip entries must be rejected');

    // 4. DBG-01..03: Unified pipeline & deterministic Reviewer/StaticAnalyzer behavior
    const cleanPython = 'def greet(name):\n    return f"Hello {name}"\n';
    const cleanScan = StaticAnalyzerFallback.analyze('Python', cleanPython);
    assert.strictEqual(cleanScan.status, 'no_error');
    assert.strictEqual(cleanScan.correctedCode, cleanPython, 'Clean input must remain untouched');
    assert.strictEqual(cleanScan.changes.length, 0);

    const divZeroPython = 'x = 10\ny = x / 0\n';
    const divScan = StaticAnalyzerFallback.analyze('Python', divZeroPython);
    assert.strictEqual(divScan.status, 'error_found');
    assert.strictEqual(divScan.problems[0]?.line, 2, 'Diagnostic line must point to actual 1-based match line');
    assert.strictEqual(divScan.correctedCode, divZeroPython, 'Literal division by 0 must not be rewritten arbitrarily');

    const unfixedReview = evaluateCandidateReview(
      divZeroPython,
      {
        status: 'error_found',
        summary: 'Division by zero detected',
        errorTypes: ['ZeroDivisionError'],
        problems: divScan.problems,
        recommendations: [],
      },
      { correctedCode: divZeroPython, changes: [], explanation: 'Left unrewritten' },
      { attempted: true, success: true, status: 'passed', verificationKind: 'smoke', stdout: '', stderr: '', exitCode: 0, attempt: 1 }
    );
    assert.strictEqual(unfixedReview.approved, false, 'Unfixed high-severity defect must never be approved');
    assert.strictEqual(unfixedReview.disposition, 'rejected');

    const failedRunReview = evaluateCandidateReview(
      'a = 1',
      { status: 'error_found', summary: 'err', errorTypes: ['Err'], problems: [{ title: 'Err', severity: 'high', description: 'd', line: 1 }], recommendations: [] },
      { correctedCode: 'a = 2', changes: ['changed'], explanation: 'fixed' },
      { attempted: true, success: false, status: 'failed', verificationKind: 'smoke', stdout: '', stderr: 'Traceback', exitCode: 1, attempt: 1 }
    );
    assert.strictEqual(failedRunReview.approved, false);
    assert.strictEqual(failedRunReview.disposition, 'rejected');

    const unifiedRes = await runDebugPipeline({
      code: 'for i in range(len(items) + 1):\n    print(items[i])',
      language: 'Python',
      preferredModel: 'localTransformer',
      testExecution: false,
    });
    assert.strictEqual(unifiedRes.modelTarget, 'staticAnalysis');
    assert.strictEqual(unifiedRes.engineUsed, 'static-analyzer-v1');
    assert.strictEqual(unifiedRes.unsupportedPreference, 'localTransformer');
    assert.strictEqual(typeof unifiedRes.elapsedMs, 'number');
    assert.strictEqual(unifiedRes.execution?.attempted, false);
    assert.strictEqual(unifiedRes.review?.approved, false);
    assert.strictEqual(unifiedRes.review?.disposition, 'unverified');

    // 5. AI-01 / AI-02: Provider error classification & mock retry / validation / reviewer gate checks
    assert.strictEqual(classifyGeminiError(new Error('401 API key not valid')).kind, 'AUTH_FAILED');
    assert.strictEqual(classifyGeminiError(new Error('429 RESOURCE_EXHAUSTED quota')).kind, 'QUOTA_EXHAUSTED');
    assert.strictEqual(classifyGeminiError(new Error('404 model not found')).kind, 'MODEL_UNAVAILABLE');
    assert.strictEqual(classifyGeminiError(new Error('Request timed out')).kind, 'TIMEOUT');
    assert.strictEqual(classifyGeminiError(new Error('503 Service Unavailable')).kind, 'PROVIDER_OUTAGE');

    // 5a: Transient 503 retry succeeds on second attempt
    let transientAttempts = 0;
    const retryMockAi: any = {
      __allowMockInTest: true,
      models: {
        generateContent: async () => {
          transientAttempts++;
          if (transientAttempts === 1) {
            throw new Error('503 Service Unavailable');
          }
          return { text: '{"ok":true}' };
        },
      },
    };
    const retryOk = await callGeminiWithRetry(retryMockAi, { contents: 'ping' }, 1, 'req_retry', 'MockAgent');
    assert.strictEqual(transientAttempts, 2);
    assert.strictEqual(retryOk.text, '{"ok":true}');

    // 5b: Empty & oversized responses fail deterministically as INVALID_RESPONSE without retry
    const emptyMockAi: any = {
      __allowMockInTest: true,
      models: { generateContent: async () => ({ text: '   ' }) },
    };
    await assert.rejects(
      () => callGeminiWithRetry(emptyMockAi, { contents: 'ping' }, 1, 'req_empty', 'MockAgent'),
      (err: any) => err?.failureKind === 'INVALID_RESPONSE'
    );

    const oversizedMockAi: any = {
      __allowMockInTest: true,
      models: { generateContent: async () => ({ text: 'x'.repeat(100050) }) },
    };
    await assert.rejects(
      () => callGeminiWithRetry(oversizedMockAi, { contents: 'ping' }, 0, 'req_big', 'MockAgent'),
      (err: any) => err?.failureKind === 'INVALID_RESPONSE'
    );

    // 5c: Quota exhaustion marks circuit breaker
    const quotaMockAi: any = {
      __allowMockInTest: true,
      models: {
        generateContent: async () => {
          throw new Error('429 RESOURCE_EXHAUSTED quota exceeded');
        },
      },
    };
    await assert.rejects(
      () => callGeminiWithRetry(quotaMockAi, { model: 'gemini-test-quota', contents: 'ping' }, 0, 'req_quota', 'MockAgent'),
      (err: any) => err?.failureKind === 'QUOTA_EXHAUSTED' && err?.isQuotaExhausted === true
    );
    assert.strictEqual(isModelQuotaExhausted('gemini-test-quota'), true);
    resetQuotaCircuitBreaker();

    // 5d: runReviewerAgent rejects optimistic LLM approved:true when execution was skipped or failed
    const optimisticReviewerMockAi: any = {
      __allowMockInTest: true,
      models: {
        generateContent: async () => ({
          text: JSON.stringify({
            approved: true,
            summary: 'Optimistic LLM approval',
            remainingIssues: [],
            recommendations: ['Ship it'],
          }),
        }),
      },
    };
    const skippedExecReview = await runReviewerAgent(
      optimisticReviewerMockAi,
      'Python',
      'x = 1',
      { status: 'no_error', summary: 'ok', errorTypes: [], problems: [], recommendations: [] },
      { correctedCode: 'x = 1', changes: [], explanation: 'unchanged' },
      { attempted: false, success: false, status: 'skipped', verificationKind: 'none', stdout: '', stderr: '', attempt: 1, reason: 'Execution skipped' }
    );
    assert.strictEqual(skippedExecReview.approved, false, 'Reviewer must override optimistic LLM approval when execution skipped');
    assert.strictEqual(skippedExecReview.disposition, 'unverified');

    const failedExecReview = await runReviewerAgent(
      optimisticReviewerMockAi,
      'Python',
      'x = 1',
      { status: 'error_found', summary: 'err', errorTypes: ['Err'], problems: [{ title: 'Err', severity: 'high', description: 'd', line: 1 }], recommendations: [] },
      { correctedCode: 'x = 2', changes: ['fix'], explanation: 'changed' },
      { attempted: true, success: false, status: 'failed', verificationKind: 'smoke', stdout: '', stderr: 'Error', exitCode: 1, attempt: 1 }
    );
    assert.strictEqual(failedExecReview.approved, false, 'Reviewer must override optimistic LLM approval when execution failed');
    assert.strictEqual(failedExecReview.disposition, 'rejected');

    // 6. DBG-04: SSE client parser handles split UTF-8/frame chunks, missing terminal result without double-call, and AbortController abort
    const originalFetch = globalThis.fetch;
    try {
      const encoder = new TextEncoder();
      const splitResult = {
        language: 'Python',
        status: 'no_error',
        summary: 'Clean — check utf8 ✓',
        errorTypes: [],
        problems: [],
        correctedCode: 'print("✓")',
        changes: [],
        execution: { attempted: false, success: false, status: 'skipped', stdout: '', stderr: '' },
        example: '',
        learningTip: '',
        modelTarget: 'staticAnalysis',
      };
      const sseBytes = encoder.encode(
        `data: ${JSON.stringify({ type: 'timeline', timeline: [{ id: '1', agent: 'Manager', status: 'Working', timestamp: '00:00', summary: 'Start ✓' }], step: { agent: 'Manager', summary: 'Start ✓' } })}\n\n` +
          `data: ${JSON.stringify({ type: 'result', data: splitResult })}\n\n`
      );
      let fetchCalls = 0;
      globalThis.fetch = (async () => {
        fetchCalls++;
        const stream = new ReadableStream({
          start(controller) {
            // Split right inside multi-byte UTF-8 and SSE event delimiters
            controller.enqueue(sseBytes.slice(0, 27));
            controller.enqueue(sseBytes.slice(27, 91));
            controller.enqueue(sseBytes.slice(91));
            controller.close();
          },
        });
        return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      }) as any;

      const timelines: any[] = [];
      const parsedStreamResult = await geminiService.debugCode(
        { language: 'Python', code: 'print("✓")', testExecution: false },
        (tl) => timelines.push(tl)
      );
      assert.strictEqual(fetchCalls, 1);
      assert.strictEqual(timelines.length, 1);
      assert.strictEqual(parsedStreamResult.summary, 'Clean — check utf8 ✓');

      // Missing terminal result event must throw cleanly and NOT call /api/devfix/debug fallback
      let missingTerminalCalls = 0;
      globalThis.fetch = (async () => {
        missingTerminalCalls++;
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(encoder.encode('data: {"type":"timeline","timeline":[]}\n\n'));
            controller.close();
          },
        });
        return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      }) as any;

      await assert.rejects(
        () => geminiService.debugCode({ language: 'Python', code: 'x = 1', testExecution: false }),
        /without returning a final result/
      );
      assert.strictEqual(missingTerminalCalls, 1, 'Missing SSE terminal event must not trigger duplicate /api/devfix/debug request');

      // AbortController abort rejects with AbortError
      const abortCtrl = new AbortController();
      globalThis.fetch = ((_url: any, init: any) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            const err = new Error('The operation was aborted');
            err.name = 'AbortError';
            reject(err);
          });
        })) as any;
      const pendingAbort = geminiService.debugCode(
        { language: 'Python', code: 'x = 1', testExecution: false },
        undefined,
        undefined,
        undefined,
        abortCtrl.signal
      );
      abortCtrl.abort();
      await assert.rejects(() => pendingAbort, (err: any) => err?.name === 'AbortError');
    } finally {
      globalThis.fetch = originalFetch;
    }

    // 7. LAB-01: Parameter clamping and transformer status mode reporting
    const clamped = validateAndClampTrainParams({ epochs: 5000, lr: 99, d_model: 999, heads: 7, layers: 99 });
    assert.strictEqual(clamped.epochs, 50);
    assert.strictEqual(clamped.lr, 0.1);
    assert.strictEqual(clamped.d_model, 128);
    assert.strictEqual(clamped.heads, 4);
    assert.strictEqual(clamped.layers, 2);
    assert.strictEqual(validateAndClampTrainParams({ layers: 4 }).layers, 4);

    const labStatus = await runTransformerBridgeCommand(['status']);
    assert.ok(['pytorch', 'simulation', 'unavailable'].includes(labStatus.mode), 'Transformer status must report honest mode');
  } finally {
    ExecutionPolicy.resetTestOverrides();
    resetQuotaCircuitBreaker();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }

  console.log('  ✔ Repair Regression Unit Tests passed.');
}
