import assert from 'assert';
import http from 'http';
import crypto from 'crypto';
import { AddressInfo } from 'net';
import { app, resolveDistDir } from '../../server';
import { db } from '../../server/database/db';
import { generateToken } from '../../server/middleware/auth';
import { ExecutionPolicy } from '../../server/security/executionPolicy';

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
  } finally {
    ExecutionPolicy.resetTestOverrides();
    if (createdRepoId) {
      db.deleteRepository(createdRepoId);
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  console.log('  ✔ Security, Auth, Ownership & API Regression Integration Tests passed.');
}
