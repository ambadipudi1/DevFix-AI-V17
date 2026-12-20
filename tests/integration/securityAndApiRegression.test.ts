import assert from 'assert';
import http from 'http';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import AdmZip from 'adm-zip';
import { AddressInfo } from 'net';
import { app, resolveDistDir } from '../../server';
import { db } from '../../server/database/db';
import { generateToken } from '../../server/middleware/auth';
import { ExecutionPolicy } from '../../server/security/executionPolicy';
import { WorkspaceManager } from '../../server/workspace/workspaceManager';

async function httpJson(
  baseUrl: string,
  method: string,
  route: string,
  body?: any,
  token?: string
): Promise<{ status: number; headers: Headers; json: any; rawText: string }> {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (token) headers['Authorization'] = `Bearer ${token}`;

  const res = await fetch(`${baseUrl}${route}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });

  const rawText = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(rawText);
  } catch {
    json = null;
  }
  return { status: res.status, headers: res.headers, json, rawText };
}

export async function runSecurityAndApiRegressionTests(): Promise<void> {
  console.log('  ▶ Running Security, Auth, Ownership & API Regression Integration Tests...');
  ExecutionPolicy.resetTestOverrides();

  const server: http.Server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });

  const port = (server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  const suffix = crypto.randomUUID().slice(0, 8);
  const adminEmail = `admin_${suffix}@test.local`;
  const adminUser = db.createUser(adminEmail, 'AdminPass123!', 'Test Admin', 'admin');
  const adminToken = generateToken(adminUser);

  let devTokenA = '';
  let devUserIdA = '';
  let devTokenB = '';
  let createdRepoId = '';

  try {
    // 1. API-01 / BUILD-02: Health JSON & Unknown /api/* JSON 404 (never HTML)
    const healthRes = await httpJson(baseUrl, 'GET', '/api/health');
    assert.strictEqual(healthRes.status, 200);
    assert.strictEqual(healthRes.json?.status, 'healthy');
    const serverReqId = healthRes.headers.get('x-request-id') || '';
    assert.ok(serverReqId.startsWith('req_'), 'Server must issue authoritative internal request ID');

    // Spoofed external X-Request-Id header must never override authoritative server request ID
    const spoofedRes = await fetch(`${baseUrl}/api/health`, {
      headers: { 'X-Request-Id': 'spoofed-evil-req-id-9999' },
    });
    const issuedReqId = spoofedRes.headers.get('x-request-id') || '';
    assert.ok(issuedReqId.startsWith('req_') && !issuedReqId.includes('spoofed'), 'Server must ignore spoofed X-Request-Id for internal req.id');

    const depsRes = await httpJson(baseUrl, 'GET', '/api/health/dependencies');
    assert.strictEqual(depsRes.status, 200);
    assert.strictEqual(depsRes.json?.status, 'ok');

    const unknownApi = await httpJson(baseUrl, 'GET', '/api/definitely-nonexistent-endpoint');
    assert.strictEqual(unknownApi.status, 404);
    assert.strictEqual(unknownApi.json?.success, false);
    assert.strictEqual(unknownApi.json?.error?.code, 'NOT_FOUND');
    assert.strictEqual(unknownApi.rawText.trim().startsWith('<'), false, 'Unknown API path must never return HTML');

    const distPath = resolveDistDir();
    assert.ok(distPath === null || typeof distPath === 'string');

    // 2. AUTH-01: Register enforces 'developer' role even when 'admin' is requested
    const regA = await httpJson(baseUrl, 'POST', '/api/auth/register', {
      email: `deva_${suffix}@test.local`,
      password: 'Password123!',
      name: 'Dev A',
      role: 'admin',
    });
    assert.strictEqual(regA.status, 201);
    assert.strictEqual(regA.json?.user?.role, 'developer', 'Self-registration must never grant admin role');
    devTokenA = regA.json.token;
    devUserIdA = regA.json.user.id;

    const regB = await httpJson(baseUrl, 'POST', '/api/auth/register', {
      email: `devb_${suffix}@test.local`,
      password: 'Password123!',
      name: 'Dev B',
    });
    assert.strictEqual(regB.status, 201);
    devTokenB = regB.json.token;

    // 3. AUTH-03: Default-deny auth & role boundaries on operational/sensitive endpoints
    const protectedEndpoints: Array<[string, string, any?]> = [
      ['GET', '/api/admin/metrics'],
      ['GET', '/api/admin/export'],
      ['GET', '/api/cicd/status'],
      ['GET', '/api/repositories'],
      ['GET', '/api/predictions'],
      ['GET', '/api/quality/status'],
      ['GET', '/api/quality/alerts'],
      ['GET', '/api/mcp/activity'],
      ['POST', '/api/mcp/call', { tool: 'search_documentation', arguments: { query: 'test', technology: 'Python' } }],
      ['POST', '/api/transformer/train-stream', { epochs: 1 }],
      ['GET', '/api/history'],
    ];

    for (const [method, endpoint, body] of protectedEndpoints) {
      const unauth = await httpJson(baseUrl, method, endpoint, body);
      assert.strictEqual(unauth.status, 401, `${method} ${endpoint} must deny unauthenticated access with 401`);
    }

    // Non-admin developer denied from admin endpoints
    for (const [method, endpoint] of [
      ['GET', '/api/admin/metrics'],
      ['GET', '/api/admin/export'],
      ['GET', '/api/mcp/activity'],
      ['POST', '/api/cicd/simulate-local-ci'],
    ]) {
      const devDenied = await httpJson(baseUrl, method, endpoint, undefined, devTokenA);
      assert.strictEqual(devDenied.status, 403, `${method} ${endpoint} must return 403 for developer role`);
    }

    // Admin allowed on admin metrics & redacted export
    const adminMetrics = await httpJson(baseUrl, 'GET', '/api/admin/metrics', undefined, adminToken);
    assert.strictEqual(adminMetrics.status, 200);
    assert.strictEqual(adminMetrics.json?.success, true);

    // 4. EXEC-01: Default disabled execution states
    if (!ExecutionPolicy.isHostExecutionEnabled()) {
      const mcpRun = await httpJson(
        baseUrl,
        'POST',
        '/api/mcp/call',
        { tool: 'run_code', arguments: { language: 'Python', code: 'print(1)' } },
        devTokenA
      );
      assert.strictEqual(mcpRun.status, 200);
      assert.strictEqual(mcpRun.json?.data?.attempted, false);
      assert.strictEqual(mcpRun.json?.data?.success, false);
      assert.strictEqual(mcpRun.json?.data?.unavailable, true);

      const simCi = await httpJson(baseUrl, 'POST', '/api/cicd/simulate-local-ci', {}, adminToken);
      assert.strictEqual(simCi.status, 503);
      assert.strictEqual(simCi.json?.unavailable, true);
    }

    // 5. AUTH-02 & DBG-01: Malformed debug input -> 400 JSON; Anonymous debug does not persist to DB; authenticated debug saves 1 record under owner
    const malformedJson = await httpJson(baseUrl, 'POST', '/api/devfix/debug', {
      language: 'Python',
      code: '   ',
    });
    assert.strictEqual(malformedJson.status, 400, 'Empty code must return 400 JSON');
    assert.strictEqual(malformedJson.json?.success, false);

    const malformedStream = await httpJson(baseUrl, 'POST', '/api/devfix/debug-stream', {
      language: 'NotALanguage',
      code: 'print(1)',
    });
    assert.strictEqual(malformedStream.status, 400, 'Unsupported language on debug-stream must return 400 JSON');
    assert.strictEqual(malformedStream.json?.success, false);

    const preAnonCount = db.getSessions(devUserIdA).length;
    const anonDebug = await httpJson(baseUrl, 'POST', '/api/devfix/debug', {
      language: 'Python',
      code: 'for i in range(len(arr) + 1):\n    print(arr[i])',
      testExecution: false,
    });
    assert.strictEqual(anonDebug.status, 200);
    assert.strictEqual(anonDebug.json?.modelTarget, 'staticAnalysis');
    assert.strictEqual(anonDebug.json?.engineUsed, 'static-analyzer-v1');
    assert.strictEqual(typeof anonDebug.json?.routingReason, 'string');
    assert.strictEqual(typeof anonDebug.json?.elapsedMs, 'number');
    assert.strictEqual(anonDebug.json?.review?.approved, false);

    // SSE endpoint parity check
    const sseRawRes = await fetch(`${baseUrl}/api/devfix/debug-stream`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${devTokenA}`,
      },
      body: JSON.stringify({
        language: 'Python',
        code: 'for i in range(len(arr) + 1):\n    print(arr[i])',
        testExecution: false,
      }),
    });
    assert.strictEqual(sseRawRes.status, 200);
    const sseText = await sseRawRes.text();
    const resultLine = sseText
      .split('\n')
      .find((l) => l.includes('"type":"result"'));
    assert.ok(resultLine, 'SSE stream must emit final result payload');
    const ssePayload = JSON.parse(resultLine.replace(/^data:\s*/, ''));
    assert.strictEqual(ssePayload.data?.modelTarget, anonDebug.json?.modelTarget);
    assert.strictEqual(ssePayload.data?.engineUsed, anonDebug.json?.engineUsed);

    // Dev A now has exactly 1 persisted session; Dev B has 0 and cannot read/delete Dev A's session
    const histA = await httpJson(baseUrl, 'GET', '/api/history', undefined, devTokenA);
    assert.strictEqual(histA.status, 200);
    assert.strictEqual(histA.json?.sessions?.length, preAnonCount + 1);
    assert.strictEqual(db.getSessions(devUserIdA).length, preAnonCount + 1);
    const sessionAId = histA.json.sessions[0].id;

    const histB = await httpJson(baseUrl, 'GET', '/api/history', undefined, devTokenB);
    assert.strictEqual(histB.status, 200);
    assert.strictEqual(histB.json?.sessions?.length, 0, 'User B must not see User A sessions');

    const crossDelete = await httpJson(baseUrl, 'DELETE', `/api/history/${sessionAId}`, undefined, devTokenB);
    assert.strictEqual(crossDelete.status, 404, 'User B must not be able to delete User A session');

    const clearA = await httpJson(baseUrl, 'DELETE', '/api/history', undefined, devTokenA);
    assert.strictEqual(clearA.status, 200);
    assert.strictEqual(clearA.json?.success, true);
    assert.strictEqual(clearA.json?.count, 1, 'Clear history must return exact deletion count');

    // 6. REPO-02: Ownership check, mutation-disabled 403, and repeated reject 409
    const seedRes = await httpJson(baseUrl, 'POST', '/api/repositories/seed-demo', {}, devTokenA);
    assert.strictEqual(seedRes.status, 200);
    createdRepoId = seedRes.json.data.id;

    const forbiddenRepo = await httpJson(baseUrl, 'GET', `/api/repositories/${createdRepoId}`, undefined, devTokenB);
    assert.strictEqual(forbiddenRepo.status, 403, 'User B must be forbidden from accessing User A repository');

    const diagRes = await fetch(`${baseUrl}/api/repositories/${createdRepoId}/diagnose-stream`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${devTokenA}`,
      },
      body: JSON.stringify({
        issueDescription: 'Login API returns HTTP 500 when email is empty instead of 400.',
        errorLogs: 'Error: empty email',
      }),
    });
    assert.strictEqual(diagRes.status, 200);
    const diagText = await diagRes.text();
    const diagLine = diagText.split('\n').find((l) => l.includes('"type":"result"'));
    assert.ok(diagLine, 'Repository diagnose stream must yield result');
    const diagPayload = JSON.parse(diagLine.replace(/^data:\s*/, ''));
    const issueId = diagPayload.data.issueId;

    if (!ExecutionPolicy.isSourceMutationEnabled()) {
      const approveDisabled = await httpJson(
        baseUrl,
        'POST',
        `/api/repositories/issues/${issueId}/approve`,
        {},
        devTokenA
      );
      assert.strictEqual(approveDisabled.status, 403);
      assert.strictEqual(approveDisabled.json?.code, 'SOURCE_MUTATION_DISABLED');
    }

    const reject1 = await httpJson(
      baseUrl,
      'POST',
      `/api/repositories/issues/${issueId}/reject`,
      { reason: 'Testing rejection flow' },
      devTokenA
    );
    assert.strictEqual(reject1.status, 200);

    const reject2 = await httpJson(
      baseUrl,
      'POST',
      `/api/repositories/issues/${issueId}/reject`,
      { reason: 'Duplicate rejection' },
      devTokenA
    );
    assert.strictEqual(reject2.status, 409, 'Repeated rejection must return 409 conflict');

    // 7. READY & STARTUP: Readiness probes & truthful capabilities metadata
    const readyRes = await httpJson(baseUrl, 'GET', '/api/ready');
    assert.strictEqual(readyRes.status, 200);
    assert.strictEqual(readyRes.json?.status, 'ready');
    assert.strictEqual(healthRes.json?.ready, true);
    assert.strictEqual(typeof depsRes.json?.capabilities?.hostExecutionEnabled, 'boolean');
    assert.strictEqual(typeof depsRes.json?.capabilities?.sourceMutationEnabled, 'boolean');
    assert.strictEqual(typeof depsRes.json?.modelRouter?.geminiConfigured, 'boolean');

    // 8. AUTH FAILURES: Wrong password, bad register inputs, forged JWT, valid login + /me
    const wrongPass = await httpJson(baseUrl, 'POST', '/api/auth/login', {
      email: `deva_${suffix}@test.local`,
      password: 'WrongPassword123!',
    });
    assert.strictEqual(wrongPass.status, 401);

    const badReg = await httpJson(baseUrl, 'POST', '/api/auth/register', {
      email: 'not-an-email',
      password: '123',
    });
    assert.strictEqual(badReg.status, 400);

    const forgedJwt = await httpJson(baseUrl, 'GET', '/api/auth/me', undefined, 'forged.jwt.token');
    assert.strictEqual(forgedJwt.status, 401);

    const goodLogin = await httpJson(baseUrl, 'POST', '/api/auth/login', {
      email: `deva_${suffix}@test.local`,
      password: 'Password123!',
    });
    assert.strictEqual(goodLogin.status, 200);
    assert.ok(goodLogin.json?.token);

    const meRes = await httpJson(baseUrl, 'GET', '/api/auth/me', undefined, devTokenA);
    assert.strictEqual(meRes.status, 200);
    assert.strictEqual(meRes.json?.user?.role, 'developer');

    // 9. INVALID ZIP UPLOADS & INVALID API REQUESTS
    const missingZip = await httpJson(baseUrl, 'POST', '/api/repositories/import-zip', { name: 'x' }, devTokenA);
    assert.strictEqual(missingZip.status, 400);

    const invalidB64 = await httpJson(
      baseUrl,
      'POST',
      '/api/repositories/import-zip',
      { name: 'x', zipBase64: 'not_valid_base64!@#!' },
      devTokenA
    );
    assert.strictEqual(invalidB64.status, 400);

    const nonZipSig = await httpJson(
      baseUrl,
      'POST',
      '/api/repositories/import-zip',
      { name: 'x', zipBase64: Buffer.from('plain text file').toString('base64') },
      devTokenA
    );
    assert.strictEqual(nonZipSig.status, 400);

    const emptyZip = new AdmZip();
    const emptyZipRes = await httpJson(
      baseUrl,
      'POST',
      '/api/repositories/import-zip',
      { name: 'empty-zip', zipBase64: emptyZip.toBuffer().toString('base64') },
      devTokenA
    );
    assert.strictEqual(emptyZipRes.status, 400);

    const zipSlip = new AdmZip();
    zipSlip.addFile('x.txt', Buffer.from('bad'));
    zipSlip.getEntries()[0].entryName = '../../evil.txt';
    const zipSlipRes = await httpJson(
      baseUrl,
      'POST',
      '/api/repositories/import-zip',
      { name: 'zip-slip', zipBase64: zipSlip.toBuffer().toString('base64') },
      devTokenA
    );
    assert.strictEqual(zipSlipRes.status, 400);

    const dupZip = new AdmZip();
    dupZip.addFile('same.js', Buffer.from('a = 1;'));
    dupZip.addFile('SAME.js', Buffer.from('b = 2;'));
    const dupZipRes = await httpJson(
      baseUrl,
      'POST',
      '/api/repositories/import-zip',
      { name: 'dup-zip', zipBase64: dupZip.toBuffer().toString('base64') },
      devTokenA
    );
    assert.strictEqual(dupZipRes.status, 400, 'Case-duplicate ZIP entry must be rejected with HTTP 400');

    const rawDupZip = new AdmZip();
    rawDupZip.addFile('same_1.js', Buffer.from('a = 1;'));
    rawDupZip.addFile('same_2.js', Buffer.from('b = 2;'));
    const rawDupBuf = rawDupZip.toBuffer();
    while (true) {
      const idx = rawDupBuf.indexOf('same_2.js');
      if (idx === -1) break;
      Buffer.from('same_1.js').copy(rawDupBuf, idx);
    }
    const rawDupZipRes = await httpJson(
      baseUrl,
      'POST',
      '/api/repositories/import-zip',
      { name: 'raw-dup-zip', zipBase64: rawDupBuf.toString('base64') },
      devTokenA
    );
    assert.strictEqual(rawDupZipRes.status, 400, 'Exact duplicate ZIP entry must be rejected with HTTP 400');

    // Invalid MCP & Repository API inputs
    const unknownMcp = await httpJson(
      baseUrl,
      'POST',
      '/api/mcp/call',
      { tool: 'non_existent_tool', arguments: {} },
      devTokenA
    );
    assert.strictEqual(unknownMcp.status, 400);

    const badMcpArgs = await httpJson(
      baseUrl,
      'POST',
      '/api/mcp/call',
      { tool: 'search_documentation', arguments: 'not-an-object' },
      devTokenA
    );
    assert.strictEqual(badMcpArgs.status, 400);

    const badDiagDesc = await httpJson(
      baseUrl,
      'POST',
      `/api/repositories/${createdRepoId}/diagnose-stream`,
      { issueDescription: '   ' },
      devTokenA
    );
    assert.strictEqual(badDiagDesc.status, 400);

    // 10. UNAUTHORIZED REPO & MCP WORKSPACE/TELEMETRY ACCESS BY USER B
    const repoA = db.getRepositoryById(createdRepoId)!;
    for (const [method, endpoint, body] of [
      ['GET', `/api/repositories/${createdRepoId}/files`],
      ['GET', `/api/repositories/${createdRepoId}/file?path=package.json`],
      ['POST', `/api/repositories/${createdRepoId}/diagnose-stream`, { issueDescription: 'Test unauthorized' }],
      ['POST', `/api/repositories/issues/${issueId}/approve`, {}],
      ['POST', `/api/repositories/issues/${issueId}/reject`, {}],
      ['POST', `/api/repositories/issues/${issueId}/rollback`, {}],
      ['DELETE', `/api/repositories/${createdRepoId}`],
    ] as Array<[string, string, any?]>) {
      const res = await httpJson(baseUrl, method, endpoint, body, devTokenB);
      assert.strictEqual(res.status, 403, `User B must receive 403 on ${method} ${endpoint}`);
    }

    const unauthMcpWs = await httpJson(
      baseUrl,
      'POST',
      '/api/mcp/call',
      {
        tool: 'read_project_file',
        arguments: { workspacePath: repoA.workspacePath, path: 'package.json' },
      },
      devTokenB
    );
    assert.strictEqual(unauthMcpWs.status, 403, 'User B must be denied MCP workspace tool access to User A workspace');

    const traversalMcp = await httpJson(
      baseUrl,
      'POST',
      '/api/mcp/call',
      {
        tool: 'read_project_file',
        arguments: { workspacePath: repoA.workspacePath, path: '../../etc/passwd' },
      },
      devTokenA
    );
    assert.strictEqual(traversalMcp.status, 403, 'Path traversal in MCP read_project_file must return 403');

    const unauthMcpTelemetry = await httpJson(
      baseUrl,
      'POST',
      '/api/mcp/call',
      {
        tool: 'get_repository_history',
        arguments: { repositoryId: createdRepoId, days: 30 },
      },
      devTokenB
    );
    assert.strictEqual(unauthMcpTelemetry.status, 403, 'User B must be denied MCP telemetry tool access to User A repository');

    // 11. FRONTEND-BACKEND ROUND TRIP (Files, File Read, Quality, Predictions, MCP Tools)
    const filesRes = await httpJson(baseUrl, 'GET', `/api/repositories/${createdRepoId}/files`, undefined, devTokenA);
    assert.strictEqual(filesRes.status, 200);
    assert.ok(Array.isArray(filesRes.json?.data?.files) && filesRes.json.data.files.length > 0);

    const fileReadRes = await httpJson(
      baseUrl,
      'GET',
      `/api/repositories/${createdRepoId}/file?path=${encodeURIComponent('package.json')}`,
      undefined,
      devTokenA
    );
    assert.strictEqual(fileReadRes.status, 200);
    assert.ok(typeof fileReadRes.json?.data?.content === 'string');

    const qualityScanRes = await httpJson(
      baseUrl,
      'POST',
      '/api/quality/scan',
      { repositoryId: createdRepoId },
      devTokenA
    );
    assert.strictEqual(qualityScanRes.status, 200);
    assert.ok(qualityScanRes.json?.result?.scanId?.startsWith('qscan_'));

    const predListRes = await httpJson(baseUrl, 'GET', '/api/predictions', undefined, devTokenA);
    assert.strictEqual(predListRes.status, 200);
    assert.strictEqual(predListRes.json?.success, true);

    const mcpToolsRes = await httpJson(baseUrl, 'GET', '/api/mcp/tools');
    assert.strictEqual(mcpToolsRes.status, 200);
    assert.strictEqual(mcpToolsRes.json?.tools?.length, 18);

    // 12. HTTP PATCH APPROVAL GATE ENFORCEMENT (Empty, Unverified, Failed Tests, Reviewer Rejected, Stale Hash, Valid Apply)
    const gateTempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'devfix_http_gate_'));
    const gateSrc = path.join(gateTempDir, 'src');
    const gateWs = path.join(gateTempDir, 'ws');
    fs.mkdirSync(gateSrc, { recursive: true });
    fs.mkdirSync(gateWs, { recursive: true });
    fs.writeFileSync(path.join(gateSrc, 'index.js'), 'exports.val = 1;\n', 'utf8');
    fs.writeFileSync(path.join(gateWs, 'index.js'), 'exports.val = 2;\n', 'utf8');

    const gateRepo = db.createRepository({
      userId: devUserIdA,
      name: 'http-gate-repo',
      originalPath: gateSrc,
      workspacePath: gateWs,
      languages: ['JavaScript'],
      frameworks: [],
      entryPoints: ['index.js'],
      filesCount: 1,
      status: 'ready',
    });

    try {
      ExecutionPolicy.setSourceMutationEnabledOverride(true);
      const srcHash = WorkspaceManager.computeSnapshotHash(gateSrc, ['index.js']);
      const candHash = WorkspaceManager.computeSnapshotHash(gateWs, ['index.js']);

      const makeGateCase = (
        title: string,
        patchOverrides: Record<string, any>
      ) => {
        const gIssue = db.createIssue({
          repositoryId: gateRepo.id,
          userId: devUserIdA,
          title,
          description: title,
          status: 'reproduced',
        });
        db.createPatch({
          issueId: gIssue.id,
          repositoryId: gateRepo.id,
          sourceSnapshotHash: srcHash,
          candidateSnapshotHash: candHash,
          plan: { targetFiles: ['index.js'], summary: title, operations: [] },
          diff: '-exports.val = 1;\n+exports.val = 2;',
          changedFiles: ['index.js'],
          status: 'verified',
          verificationStatus: 'verified',
          approvalStatus: 'pending',
          verification: {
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
            verificationStatus: 'verified',
            executionProvider: 'test_mock_adapter',
            trustedExecutionProvider: true,
            baselineTestDefinitionHash: 'b'.repeat(64),
            candidateTestDefinitionHash: 'b'.repeat(64),
            testDefinitionsConsistent: true,
            details: 'Passed',
          },
          review: { approved: true, summary: 'Approved', riskLevel: 'low', concerns: [] },
          attempts: 1,
          ...patchOverrides,
        });
        return gIssue.id;
      };

      const emptyIssueId = makeGateCase('empty', { diff: '  ', changedFiles: [], verificationStatus: 'no_candidate' });
      const emptyApprove = await httpJson(baseUrl, 'POST', `/api/repositories/issues/${emptyIssueId}/approve`, {}, devTokenA);
      assert.strictEqual(emptyApprove.status, 422);
      assert.strictEqual(emptyApprove.json?.code, 'EMPTY_PATCH');

      const unverifiedIssueId = makeGateCase('unverified', {
        verificationStatus: 'unverified',
        verification: {
          baselineReproduced: true,
          reproductionPassed: false,
          existingTestsPassed: false,
          reproductionAttempted: false,
          regressionAttempted: false,
          unavailable: true,
          regressionsDetected: 0,
          totalTests: null,
          passedTests: null,
          failedTests: null,
          details: 'Unavailable',
        },
      });
      const unverifiedApprove = await httpJson(baseUrl, 'POST', `/api/repositories/issues/${unverifiedIssueId}/approve`, {}, devTokenA);
      assert.strictEqual(unverifiedApprove.status, 422);
      assert.strictEqual(unverifiedApprove.json?.code, 'MISSING_EXECUTION_EVIDENCE');

      const zeroCountIssueId = makeGateCase('zero-tests', {
        verificationStatus: 'unverified',
        verification: {
          baselineReproduced: true,
          reproductionPassed: true,
          existingTestsPassed: true,
          reproductionAttempted: true,
          regressionAttempted: true,
          unavailable: false,
          regressionsDetected: 0,
          totalTests: 0,
          passedTests: 0,
          failedTests: 0,
          details: 'Collected 0 tests',
        },
      });
      const zeroCountApprove = await httpJson(baseUrl, 'POST', `/api/repositories/issues/${zeroCountIssueId}/approve`, {}, devTokenA);
      assert.strictEqual(zeroCountApprove.status, 422);
      assert.strictEqual(zeroCountApprove.json?.code, 'MISSING_EXECUTION_EVIDENCE');

      const failedTestsIssueId = makeGateCase('failed-tests', {
        verificationStatus: 'failed',
        verification: {
          baselineReproduced: true,
          reproductionPassed: true,
          existingTestsPassed: false,
          reproductionAttempted: true,
          regressionAttempted: true,
          unavailable: false,
          regressionsDetected: 1,
          totalTests: 3,
          passedTests: 2,
          failedTests: 1,
          details: 'Regression failed',
        },
      });
      const failedApprove = await httpJson(baseUrl, 'POST', `/api/repositories/issues/${failedTestsIssueId}/approve`, {}, devTokenA);
      assert.strictEqual(failedApprove.status, 422);
      assert.strictEqual(failedApprove.json?.code, 'FAILED_TESTS');

      const rejectedReviewIssueId = makeGateCase('review-rejected', {
        verificationStatus: 'failed',
        review: { approved: false, summary: 'Rejected', riskLevel: 'high', concerns: ['Risky'] },
      });
      const reviewApprove = await httpJson(baseUrl, 'POST', `/api/repositories/issues/${rejectedReviewIssueId}/approve`, {}, devTokenA);
      assert.strictEqual(reviewApprove.status, 422);
      assert.strictEqual(reviewApprove.json?.code, 'REVIEW_REJECTED');

      const staleIssueId = makeGateCase('stale-hash', {});
      // Mutate candidate snapshot -> 409 SNAPSHOT_CONFLICT
      fs.writeFileSync(path.join(gateWs, 'index.js'), 'exports.val = 777;\n', 'utf8');
      const staleCandApprove = await httpJson(baseUrl, 'POST', `/api/repositories/issues/${staleIssueId}/approve`, {}, devTokenA);
      assert.strictEqual(staleCandApprove.status, 409);
      assert.strictEqual(staleCandApprove.json?.code, 'SNAPSHOT_CONFLICT');
      fs.writeFileSync(path.join(gateWs, 'index.js'), 'exports.val = 2;\n', 'utf8');

      // Mutate source snapshot -> 409 SNAPSHOT_CONFLICT
      fs.writeFileSync(path.join(gateSrc, 'index.js'), 'exports.val = 99;\n', 'utf8');
      const staleApprove = await httpJson(baseUrl, 'POST', `/api/repositories/issues/${staleIssueId}/approve`, {}, devTokenA);
      assert.strictEqual(staleApprove.status, 409);
      assert.strictEqual(staleApprove.json?.code, 'SNAPSHOT_CONFLICT');

      // Restore source file and verify valid approval succeeds
      fs.writeFileSync(path.join(gateSrc, 'index.js'), 'exports.val = 1;\n', 'utf8');
      const validApprove = await httpJson(baseUrl, 'POST', `/api/repositories/issues/${staleIssueId}/approve`, {}, devTokenA);
      assert.strictEqual(validApprove.status, 200);
      assert.strictEqual(validApprove.json?.success, true);
      assert.strictEqual(validApprove.json?.data?.approvalStatus, 'applied');
      assert.strictEqual(fs.readFileSync(path.join(gateSrc, 'index.js'), 'utf8'), 'exports.val = 2;\n');

      // 13. SSE STREAM INTERRUPT & BACKEND CANCELLATION PROPAGATION
      let backendAdapterAborted = false;
      let adapterStartedResolve: (() => void) | null = null;
      const adapterStartedPromise = new Promise<void>((resolve) => {
        adapterStartedResolve = resolve;
      });
      ExecutionPolicy.setMockTestRunnerAdapter(async (_ws, cmd, _timeoutMs, signal) => {
        if (adapterStartedResolve) {
          adapterStartedResolve();
          adapterStartedResolve = null;
        }
        return await new Promise((_resolve, reject) => {
          if (signal?.aborted) {
            backendAdapterAborted = true;
            const err = new Error('Aborted');
            err.name = 'AbortError';
            return reject(err);
          }
          signal?.addEventListener('abort', () => {
            backendAdapterAborted = true;
            const err = new Error('Aborted by SSE disconnect');
            err.name = 'AbortError';
            reject(err);
          });
          setTimeout(() => {
            _resolve({
              attempted: true,
              success: false,
              command: cmd,
              stdout: '',
              stderr: 'timed out fallback',
              exitCode: 1,
              executionTimeMs: 5000,
            });
          }, 5000);
        });
      });

      const sseAbortCtrl = new AbortController();
      const pendingStream = fetch(`${baseUrl}/api/repositories/${createdRepoId}/diagnose-stream`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${devTokenA}`,
        },
        body: JSON.stringify({
          issueDescription: 'Abort propagation check',
          errorLogs: 'Error: abort check',
        }),
        signal: sseAbortCtrl.signal,
      });

      // Trigger client disconnect once backend reaches subprocess runner (or after short timeout)
      await Promise.race([
        adapterStartedPromise,
        new Promise((r) => setTimeout(r, 800)),
      ]);
      sseAbortCtrl.abort();
      await assert.rejects(() => pendingStream, (err: any) => err?.name === 'AbortError');
      await new Promise((r) => setTimeout(r, 150));
      assert.strictEqual(backendAdapterAborted, true, 'Interrupted SSE stream must propagate AbortSignal to backend execution');
      const repoIssuesAfterAbort = db.getIssuesByRepo(createdRepoId);
      assert.ok(repoIssuesAfterAbort.some((i) => i.status === 'cancelled'), 'Aborted diagnosis must mark issue cancelled');
    } finally {
      ExecutionPolicy.resetTestOverrides();
      db.deleteRepository(gateRepo.id);
      fs.rmSync(gateTempDir, { recursive: true, force: true });
    }
  } finally {
    ExecutionPolicy.resetTestOverrides();
    if (createdRepoId) {
      db.deleteRepository(createdRepoId);
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  console.log('  ✔ Security, Auth, Ownership & API Regression Integration Tests passed.');
}
