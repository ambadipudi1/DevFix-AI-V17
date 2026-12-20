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
import { transformerClient } from '../../src/services/transformerClient';
import { storageService } from '../../src/services/storage';
import { runTransformerBridgeCommand, validateAndClampTrainParams } from '../../src/services/transformerBridge';
import { ContinuousQualityService } from '../../src/services/qualityService';
import { ExecutionPolicy } from '../../server/security/executionPolicy';
import { WorkspaceManager } from '../../server/workspace/workspaceManager';
import { mcpServer } from '../../mcp-server/server';
import {
  parseGenuineTestCounts,
  runRegressionCheckerAgent,
} from '../../src/agents/repository/regressionCheckerAgent';
import { getAllowedViteHosts } from '../../server/config/allowedHosts';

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

    // Duplicate ZIP entry rejection (case/path-normalized AND exact binary duplicate)
    const dupCaseZip = new AdmZip();
    dupCaseZip.addFile('dup.txt', Buffer.from('first'));
    dupCaseZip.addFile('DUP.txt', Buffer.from('second'));
    let dupCaseErr = '';
    try {
      const unexpected = await RepositoryImporter.importFromZip(dupCaseZip.toBuffer(), 'dup-case-zip', 'usr_test');
      if (unexpected?.id) {
        const { db: globalDb } = await import('../../server/database/db');
        globalDb.deleteRepository(unexpected.id);
      }
    } catch (err: any) {
      dupCaseErr = err.message;
    }
    assert.ok(dupCaseErr.includes('Duplicate ZIP entry'), 'Case-duplicate ZIP entries must be rejected');

    const rawDupZip = new AdmZip();
    rawDupZip.addFile('dup_1.txt', Buffer.from('first'));
    rawDupZip.addFile('dup_2.txt', Buffer.from('second'));
    const rawDupBuf = rawDupZip.toBuffer();
    while (true) {
      const idx = rawDupBuf.indexOf('dup_2.txt');
      if (idx === -1) break;
      Buffer.from('dup_1.txt').copy(rawDupBuf, idx);
    }
    let rawDupErr = '';
    try {
      const unexpected = await RepositoryImporter.importFromZip(rawDupBuf, 'raw-dup-zip', 'usr_test');
      if (unexpected?.id) {
        const { db: globalDb } = await import('../../server/database/db');
        globalDb.deleteRepository(unexpected.id);
      }
    } catch (err: any) {
      rawDupErr = err.message;
    }
    assert.ok(/duplicate entry|duplicate zip/i.test(rawDupErr), 'Exact binary duplicate ZIP entries must be rejected');

    // Explicit allowedHosts helper never emits wildcard '*' or boolean true
    const allowedHosts = getAllowedViteHosts();
    assert.ok(allowedHosts.includes('localhost') && allowedHosts.includes('127.0.0.1'));
    assert.strictEqual(allowedHosts.some((h) => h === '*' || h === 'true'), false);

    // Regression test count parser never fabricates counts for unknown or zero-test outputs
    const unknownParsed = parseGenuineTestCounts('All tests finished cleanly.');
    assert.strictEqual(unknownParsed.totalTests, null);
    assert.strictEqual(unknownParsed.passedTests, null);
    assert.strictEqual(unknownParsed.failedTests, null);
    assert.strictEqual(unknownParsed.skippedTests, null);

    const zeroParsed = parseGenuineTestCounts('# tests 0\n# pass 0\n# fail 0');
    assert.strictEqual(zeroParsed.totalTests, 0);
    assert.strictEqual(zeroParsed.passedTests, 0);
    assert.strictEqual(zeroParsed.failedTests, 0);

    const tapParsed = parseGenuineTestCounts('TAP version 13\n# tests 4\n# pass 3\n# fail 1\n# skipped 0');
    assert.strictEqual(tapParsed.totalTests, 4);
    assert.strictEqual(tapParsed.passedTests, 3);
    assert.strictEqual(tapParsed.failedTests, 1);
    assert.strictEqual(tapParsed.skippedTests, 0);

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

    // 8. TRAN-SSE: Interrupted & errored transformer training SSE streams throw explicit errors
    const origFetch2 = globalThis.fetch;
    try {
      const encoder = new TextEncoder();
      globalThis.fetch = (async () => {
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(encoder.encode('data: {"type":"progress","progress":{"epoch":1,"total_epochs":2,"train_loss":1.2,"val_loss":1.3}}\n\n'));
            controller.close();
          },
        });
        return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      }) as any;

      await assert.rejects(
        () => transformerClient.streamTraining({ epochs: 2, lr: 0.001, d_model: 128, heads: 4, layers: 2 }, () => {}),
        /interrupted before receiving completion summary/
      );

      globalThis.fetch = (async () => {
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(encoder.encode('data: {"type":"error","error":"Training worker exited"}\n\n'));
            controller.close();
          },
        });
        return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      }) as any;

      await assert.rejects(
        () => transformerClient.streamTraining({ epochs: 2, lr: 0.001, d_model: 128, heads: 4, layers: 2 }, () => {}),
        /Training worker exited/
      );
    } finally {
      globalThis.fetch = origFetch2;
    }

    // 9. MCP-ISO: Cross-user & request-scoped MCP activity log isolation
    await mcpServer.executeTool({
      tool: 'search_documentation',
      arguments: { query: 'async', technology: 'Python' },
      requesterAgent: 'TestAgentA',
      userId: 'usr_iso_a',
      requestId: 'req_iso_a',
    });
    await mcpServer.executeTool({
      tool: 'search_documentation',
      arguments: { query: 'promises', technology: 'JavaScript' },
      requesterAgent: 'TestAgentB',
      userId: 'usr_iso_b',
      requestId: 'req_iso_b',
    });
    assert.strictEqual(mcpServer.getActivityLog().length, 0, 'Unfiltered getActivityLog() must return empty array');
    const userALogs = mcpServer.getActivityLog({ userId: 'usr_iso_a' });
    assert.ok(userALogs.length >= 2);
    assert.ok(userALogs.every((e) => e.requesterAgent === 'TestAgentA'), 'User A logs must exclude User B activity');
    const reqBLogs = mcpServer.getActivityLog({ requestId: 'req_iso_b' });
    assert.ok(reqBLogs.length >= 2);
    assert.ok(reqBLogs.every((e) => e.requesterAgent === 'TestAgentB'), 'Request B logs must exclude Request A activity');

    // 10. STORAGE-ISO: Browser localStorage session scoping separates users & guests
    const origLocalStorage = (globalThis as any).localStorage;
    try {
      const store = new Map<string, string>();
      (globalThis as any).localStorage = {
        getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
        setItem: (k: string, v: string) => store.set(k, v),
        removeItem: (k: string) => store.delete(k),
      };
      storageService.saveSession(
        {
          id: 'sess_u1',
          timestamp: new Date().toISOString(),
          language: 'Python',
          code: 'print(1)',
          description: 'User 1 session',
          debuggingResult: {
            language: 'Python',
            status: 'no_error',
            summary: 'ok',
            errorTypes: [],
            problems: [],
            correctedCode: 'print(1)',
            changes: [],
            example: { input: '', expectedOutput: '' },
            learningTip: '',
          },
        },
        'usr_1'
      );
      assert.strictEqual(storageService.getSessions('usr_1').length, 1);
      assert.strictEqual(storageService.getSessions('usr_2').length, 0, 'User 2 must not read User 1 local sessions');
      assert.strictEqual(storageService.getSessions(null).length, 0, 'Guest must not read User 1 local sessions');
    } finally {
      (globalThis as any).localStorage = origLocalStorage;
    }

    // 11. PATCH-GATE: Verify WorkspaceManager.applyApprovedPatchToSource rejects empty, unverified, failed-test, review-rejected, missing-evidence, and stale-hash patches
    const { db: globalDb } = await import('../../server/database/db');
    const srcRoot = path.join(tempDir, 'src_repo');
    const wsRoot = path.join(tempDir, 'ws_repo');
    fs.mkdirSync(path.join(srcRoot, 'src'), { recursive: true });
    fs.mkdirSync(path.join(wsRoot, 'src'), { recursive: true });
    fs.writeFileSync(path.join(srcRoot, 'src', 'app.js'), 'module.exports = () => 1;\n', 'utf8');
    fs.writeFileSync(path.join(wsRoot, 'src', 'app.js'), 'module.exports = () => 2;\n', 'utf8');

    const testRepo = globalDb.createRepository({
      userId: 'usr_patch_gate',
      name: 'patch-gate-test',
      originalPath: srcRoot,
      workspacePath: wsRoot,
      languages: ['JavaScript'],
      frameworks: [],
      entryPoints: ['src/app.js'],
      filesCount: 1,
      status: 'ready',
    });

    try {
      const sourceHash = WorkspaceManager.computeSnapshotHash(srcRoot, ['src/app.js']);
      const candidateHash = WorkspaceManager.computeSnapshotHash(wsRoot, ['src/app.js']);
      const issue = globalDb.createIssue({
        repositoryId: testRepo.id,
        userId: 'usr_patch_gate',
        title: 'Gate verification test',
        description: 'Gate check',
        status: 'reproduced',
      });

      const baseVerification = {
        baselineReproduced: true,
        reproductionPassed: true,
        existingTestsPassed: true,
        reproductionAttempted: true,
        regressionAttempted: true,
        unavailable: false,
        regressionsDetected: 0,
        totalTests: 3,
        passedTests: 3,
        failedTests: 0,
        skippedTests: 0,
        verificationStatus: 'verified' as const,
        executionProvider: 'test_mock_adapter',
        trustedExecutionProvider: true,
        baselineTestDefinitionHash: 'a'.repeat(64),
        candidateTestDefinitionHash: 'a'.repeat(64),
        testDefinitionsConsistent: true,
        details: 'Verified cleanly',
      };

      const emptyPatch = globalDb.createPatch({
        issueId: issue.id,
        repositoryId: testRepo.id,
        sourceSnapshotHash: sourceHash,
        candidateSnapshotHash: candidateHash,
        plan: { targetFiles: [], summary: 'empty', operations: [] },
        diff: '',
        changedFiles: [],
        status: 'approved',
        approvalStatus: 'approved',
        verification: baseVerification,
        review: { approved: true, summary: 'ok', riskLevel: 'low', concerns: [] },
        attempts: 1,
      });

      const unavailablePatch = globalDb.createPatch({
        issueId: issue.id,
        repositoryId: testRepo.id,
        sourceSnapshotHash: sourceHash,
        candidateSnapshotHash: candidateHash,
        plan: { targetFiles: ['src/app.js'], summary: 'unavail', operations: [] },
        diff: '+fixed',
        changedFiles: ['src/app.js'],
        status: 'approved',
        approvalStatus: 'approved',
        verification: { ...baseVerification, unavailable: true },
        review: { approved: true, summary: 'ok', riskLevel: 'low', concerns: [] },
        attempts: 1,
      });

      const missingEvidencePatch = globalDb.createPatch({
        issueId: issue.id,
        repositoryId: testRepo.id,
        sourceSnapshotHash: sourceHash,
        candidateSnapshotHash: candidateHash,
        plan: { targetFiles: ['src/app.js'], summary: 'no-evidence', operations: [] },
        diff: '+fixed',
        changedFiles: ['src/app.js'],
        status: 'approved',
        approvalStatus: 'approved',
        verification: { ...baseVerification, reproductionAttempted: false },
        review: { approved: true, summary: 'ok', riskLevel: 'low', concerns: [] },
        attempts: 1,
      });

      const unknownCountPatch = globalDb.createPatch({
        issueId: issue.id,
        repositoryId: testRepo.id,
        sourceSnapshotHash: sourceHash,
        candidateSnapshotHash: candidateHash,
        plan: { targetFiles: ['src/app.js'], summary: 'unknown-counts', operations: [] },
        diff: '+fixed',
        changedFiles: ['src/app.js'],
        status: 'approved',
        approvalStatus: 'approved',
        verification: { ...baseVerification, totalTests: null, passedTests: null, failedTests: null, verificationStatus: 'unverified' },
        review: { approved: true, summary: 'ok', riskLevel: 'low', concerns: [] },
        attempts: 1,
      });

      const zeroCountPatch = globalDb.createPatch({
        issueId: issue.id,
        repositoryId: testRepo.id,
        sourceSnapshotHash: sourceHash,
        candidateSnapshotHash: candidateHash,
        plan: { targetFiles: ['src/app.js'], summary: 'zero-counts', operations: [] },
        diff: '+fixed',
        changedFiles: ['src/app.js'],
        status: 'approved',
        approvalStatus: 'approved',
        verification: { ...baseVerification, totalTests: 0, passedTests: 0, failedTests: 0, verificationStatus: 'unverified' },
        review: { approved: true, summary: 'ok', riskLevel: 'low', concerns: [] },
        attempts: 1,
      });

      const noBaselinePatch = globalDb.createPatch({
        issueId: issue.id,
        repositoryId: testRepo.id,
        sourceSnapshotHash: sourceHash,
        candidateSnapshotHash: candidateHash,
        plan: { targetFiles: ['src/app.js'], summary: 'no-baseline', operations: [] },
        diff: '+fixed',
        changedFiles: ['src/app.js'],
        status: 'approved',
        approvalStatus: 'approved',
        verification: { ...baseVerification, baselineReproduced: false },
        review: { approved: true, summary: 'ok', riskLevel: 'low', concerns: [] },
        attempts: 1,
      });

      const failedTestsPatch = globalDb.createPatch({
        issueId: issue.id,
        repositoryId: testRepo.id,
        sourceSnapshotHash: sourceHash,
        candidateSnapshotHash: candidateHash,
        plan: { targetFiles: ['src/app.js'], summary: 'failed-tests', operations: [] },
        diff: '+fixed',
        changedFiles: ['src/app.js'],
        status: 'approved',
        approvalStatus: 'approved',
        verification: { ...baseVerification, existingTestsPassed: false, regressionsDetected: 1, failedTests: 1 },
        review: { approved: true, summary: 'ok', riskLevel: 'low', concerns: [] },
        attempts: 1,
      });

      const rejectedReviewPatch = globalDb.createPatch({
        issueId: issue.id,
        repositoryId: testRepo.id,
        sourceSnapshotHash: sourceHash,
        candidateSnapshotHash: candidateHash,
        plan: { targetFiles: ['src/app.js'], summary: 'rejected-review', operations: [] },
        diff: '+fixed',
        changedFiles: ['src/app.js'],
        status: 'approved',
        approvalStatus: 'approved',
        verification: baseVerification,
        review: { approved: false, summary: 'Unsafe edit', riskLevel: 'high', concerns: ['Unsafe'] },
        attempts: 1,
      });

      const validPatch = globalDb.createPatch({
        issueId: issue.id,
        repositoryId: testRepo.id,
        sourceSnapshotHash: sourceHash,
        candidateSnapshotHash: candidateHash,
        plan: { targetFiles: ['src/app.js'], summary: 'valid fix', operations: [] },
        diff: '-1\n+2',
        changedFiles: ['src/app.js'],
        status: 'approved',
        approvalStatus: 'approved',
        verification: baseVerification,
        review: { approved: true, summary: 'Looks good', riskLevel: 'low', concerns: [] },
        attempts: 1,
      });

      // Default policy blocks mutation
      assert.throws(() => WorkspaceManager.applyApprovedPatchToSource(testRepo.id, validPatch.id), (e: any) => e.code === 'SOURCE_MUTATION_DISABLED');

      ExecutionPolicy.setSourceMutationEnabledOverride(true);
      assert.throws(
        () => WorkspaceManager.applyApprovedPatchToSource(testRepo.id, validPatch.id, { requesterUserId: 'usr_wrong' }),
        (e: any) => e.code === 'FORBIDDEN_REPOSITORY'
      );
      assert.throws(() => WorkspaceManager.applyApprovedPatchToSource(testRepo.id, emptyPatch.id), (e: any) => e.code === 'EMPTY_PATCH');
      assert.throws(() => WorkspaceManager.applyApprovedPatchToSource(testRepo.id, unavailablePatch.id), (e: any) => e.code === 'MISSING_EXECUTION_EVIDENCE');
      assert.throws(() => WorkspaceManager.applyApprovedPatchToSource(testRepo.id, missingEvidencePatch.id), (e: any) => e.code === 'MISSING_EXECUTION_EVIDENCE');
      assert.throws(() => WorkspaceManager.applyApprovedPatchToSource(testRepo.id, unknownCountPatch.id), (e: any) => e.code === 'MISSING_EXECUTION_EVIDENCE');
      assert.throws(() => WorkspaceManager.applyApprovedPatchToSource(testRepo.id, zeroCountPatch.id), (e: any) => e.code === 'MISSING_EXECUTION_EVIDENCE');
      assert.throws(() => WorkspaceManager.applyApprovedPatchToSource(testRepo.id, noBaselinePatch.id), (e: any) => e.code === 'BASELINE_NOT_REPRODUCED');
      assert.throws(() => WorkspaceManager.applyApprovedPatchToSource(testRepo.id, failedTestsPatch.id), (e: any) => e.code === 'FAILED_TESTS');
      const skippedTestsPatch = globalDb.createPatch({
        issueId: issue.id,
        repositoryId: testRepo.id,
        sourceSnapshotHash: sourceHash,
        candidateSnapshotHash: candidateHash,
        plan: { targetFiles: ['src/app.js'], summary: 'skipped-tests', operations: [] },
        diff: '+fixed',
        changedFiles: ['src/app.js'],
        status: 'approved',
        approvalStatus: 'approved',
        verification: { ...baseVerification, totalTests: 3, passedTests: 1, skippedTests: 2, verificationStatus: 'unverified' },
        review: { approved: true, summary: 'ok', riskLevel: 'low', concerns: [] },
        attempts: 1,
      });

      const untrustedProviderPatch = globalDb.createPatch({
        issueId: issue.id,
        repositoryId: testRepo.id,
        sourceSnapshotHash: sourceHash,
        candidateSnapshotHash: candidateHash,
        plan: { targetFiles: ['src/app.js'], summary: 'untrusted-provider', operations: [] },
        diff: '+fixed',
        changedFiles: ['src/app.js'],
        status: 'approved',
        approvalStatus: 'approved',
        verification: { ...baseVerification, executionProvider: 'untrusted', trustedExecutionProvider: false },
        review: { approved: true, summary: 'ok', riskLevel: 'low', concerns: [] },
        attempts: 1,
      });

      assert.throws(() => WorkspaceManager.applyApprovedPatchToSource(testRepo.id, skippedTestsPatch.id), (e: any) => e.code === 'MISSING_EXECUTION_EVIDENCE');
      assert.throws(() => WorkspaceManager.applyApprovedPatchToSource(testRepo.id, untrustedProviderPatch.id), (e: any) => e.code === 'MISSING_EXECUTION_EVIDENCE');
      assert.throws(() => WorkspaceManager.applyApprovedPatchToSource(testRepo.id, rejectedReviewPatch.id), (e: any) => e.code === 'REVIEW_REJECTED');

      // Also verify runRegressionCheckerAgent sets unverified & null/0 for non-countable or zero-test outputs
      ExecutionPolicy.setMockTestRunnerAdapter(async () => ({
        attempted: true,
        success: true,
        command: 'npm test',
        stdout: 'Tests finished without numeric counts.',
        stderr: '',
        exitCode: 0,
        executionTimeMs: 5,
      }));
      const unknownRegRes = await runRegressionCheckerAgent(testRepo, 'npm test', 'req_unknown');
      assert.strictEqual(unknownRegRes.totalTests, null);
      assert.strictEqual(unknownRegRes.verificationStatus, 'unverified');
      assert.strictEqual(unknownRegRes.success, false);

      ExecutionPolicy.setMockTestRunnerAdapter(async () => ({
        attempted: true,
        success: true,
        command: 'npm test',
        stdout: '# tests 0\n# pass 0\n# fail 0',
        stderr: '',
        exitCode: 0,
        executionTimeMs: 5,
      }));
      const zeroRegRes = await runRegressionCheckerAgent(testRepo, 'npm test', 'req_zero');
      assert.strictEqual(zeroRegRes.totalTests, 0);
      assert.strictEqual(zeroRegRes.verificationStatus, 'unverified');
      assert.strictEqual(zeroRegRes.success, false);
      ExecutionPolicy.setMockTestRunnerAdapter(null);

      // Mutate candidate workspace -> stale candidate hash rejection
      fs.writeFileSync(path.join(wsRoot, 'src', 'app.js'), 'module.exports = () => 999;\n', 'utf8');
      assert.throws(() => WorkspaceManager.applyApprovedPatchToSource(testRepo.id, validPatch.id), (e: any) => e.code === 'SNAPSHOT_CONFLICT');
      // Restore candidate file, mutate source file -> stale source hash rejection
      fs.writeFileSync(path.join(wsRoot, 'src', 'app.js'), 'module.exports = () => 2;\n', 'utf8');
      fs.writeFileSync(path.join(srcRoot, 'src', 'app.js'), 'module.exports = () => 42;\n', 'utf8');
      assert.throws(() => WorkspaceManager.applyApprovedPatchToSource(testRepo.id, validPatch.id), (e: any) => e.code === 'SNAPSHOT_CONFLICT');

      // Restore matching source file -> apply succeeds cleanly
      fs.writeFileSync(path.join(srcRoot, 'src', 'app.js'), 'module.exports = () => 1;\n', 'utf8');
      const applied = WorkspaceManager.applyApprovedPatchToSource(testRepo.id, validPatch.id);
      assert.strictEqual(applied.success, true);
      assert.deepStrictEqual(applied.changedFiles, ['src/app.js']);
      assert.strictEqual(fs.readFileSync(path.join(srcRoot, 'src', 'app.js'), 'utf8'), 'module.exports = () => 2;\n');

      // 12. ATOMIC-ROLLBACK: Partial multi-file patch failure must roll back ALL source edits cleanly
      fs.writeFileSync(path.join(srcRoot, 'src', 'a.js'), 'origA = 1;\n', 'utf8');
      fs.writeFileSync(path.join(srcRoot, 'src', 'b.js'), 'origB = 1;\n', 'utf8');
      fs.writeFileSync(path.join(wsRoot, 'src', 'a.js'), 'patchedA = 2;\n', 'utf8');
      fs.writeFileSync(path.join(wsRoot, 'src', 'b.js'), 'patchedB = 2;\n', 'utf8');
      const multiSrcHash = WorkspaceManager.computeSnapshotHash(srcRoot, ['src/a.js', 'src/b.js']);
      const multiCandHash = WorkspaceManager.computeSnapshotHash(wsRoot, ['src/a.js', 'src/b.js']);
      const atomicPatch = globalDb.createPatch({
        issueId: issue.id,
        repositoryId: testRepo.id,
        sourceSnapshotHash: multiSrcHash,
        candidateSnapshotHash: multiCandHash,
        plan: { targetFiles: ['src/a.js', 'src/b.js'], summary: 'multi-file atomic', operations: [] },
        diff: '-origA\n+patchedA\n-origB\n+patchedB',
        changedFiles: ['src/a.js', 'src/b.js'],
        status: 'approved',
        approvalStatus: 'approved',
        verification: baseVerification,
        review: { approved: true, summary: 'Looks good', riskLevel: 'low', concerns: [] },
        attempts: 1,
      });

      assert.throws(
        () =>
          WorkspaceManager.applyApprovedPatchToSource(testRepo.id, atomicPatch.id, {
            requesterUserId: 'usr_patch_gate',
            __beforeRenameHook: (relFile) => {
              if (relFile === 'src/b.js') {
                throw new Error('Simulated disk write failure mid-patch');
              }
            },
          }),
        /Simulated disk write failure mid-patch/
      );
      assert.strictEqual(fs.readFileSync(path.join(srcRoot, 'src', 'a.js'), 'utf8'), 'origA = 1;\n', 'First file must be rolled back completely on mid-patch failure');
      assert.strictEqual(fs.readFileSync(path.join(srcRoot, 'src', 'b.js'), 'utf8'), 'origB = 1;\n', 'Second file must remain unchanged on failure');
      const leftoverTemps = fs.readdirSync(path.join(srcRoot, 'src')).filter((f) => f.includes('.devfix_tmp_'));
      assert.strictEqual(leftoverTemps.length, 0, 'No orphaned temp files may remain after rollback');
    } finally {
      ExecutionPolicy.resetTestOverrides();
      globalDb.deleteRepository(testRepo.id);
    }
  } finally {
    ExecutionPolicy.resetTestOverrides();
    resetQuotaCircuitBreaker();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }

  console.log('  ✔ Repair Regression Unit Tests passed.');
}
