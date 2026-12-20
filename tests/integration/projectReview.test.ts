import { inferArithmetic } from '../../server/repository/pythonProject';
import { LocalModel } from '../../server/services/localModel';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import AdmZip from 'adm-zip';
import { app } from '../../server';
import { db } from '../../server/database/db';
import { githubSlug, downloadProject, draft } from '../../server/repository/githubProject';
import { ModelRouter } from '../../server/services/modelRouter';
import { evaluateVerificationDecision } from '../../src/agents/verification/verificationPolicy';
import { computeSha256 as hash } from '../../src/agents/analysis/candidatePatchEngine';

export async function projectReviewTests() {
  assert.equal(ModelRouter.selectModel('x', 'Python', 'gemini').target, 'staticAnalysis');
  const h = hash('one'),
    k = hash('two');
  const gate = {
    hasValidNonEmptyCandidate: true,
    staticValidationPassed: true,
    originalSourceHash: h,
    candidateSourceHash: k,
    workflowId: 'one',
    expectedWorkflowId: 'one',
    executionAttempted: true,
    executionProvider: 'linux_bubblewrap',
    trustedExecutionProvider: true,
    baselineReproduced: true,
    candidateRuntimeSuccess: true,
    verificationKind: 'assertion' as const,
    behavioralTestsPassed: true,
    regressionTestsPassed: true,
    totalTests: 2,
    passedTests: 2,
    failedTests: 0,
    skippedTests: 0,
    baselineTestDefinitionHash: h,
    candidateTestDefinitionHash: h,
    requireReviewerApproval: true,
    reviewerApproved: true,
  };
  assert.equal(evaluateVerificationDecision(gate).verificationStatus, 'verified');
  for (const passedTests of [1, 3, 1.5, NaN])
    assert.equal(evaluateVerificationDecision({ ...gate, passedTests }).eligibleForVerified, false);
  for (const url of [
    'http://github.com/me/a',
    'https://github.com/me/a/tree/main',
    'https://github.com@localhost/me/a',
  ])
    assert.throws(() => githubSlug(url));
  const zip = new AdmZip();
  const original = 'def add(a, b):\n    return a - b\n';
  zip.addFile('math-main/calc.py', Buffer.from(original));
  zip.addFile(
    'math-main/tests/test_calc.py',
    Buffer.from('from calc import add\ndef test_sum():\n    assert add(2,3)==5\n'),
  );
  zip.addFile('math-main/README.md', Buffer.from('unchanged\n'));
  zip.addFile('math-main/.ENV', Buffer.from('fixture only'));
  const bytes = zip.toBuffer();
  assert.match(inferArithmetic('calc', ['add'], ['from calc import add\nassert add(2,3)==5']), /sum/);
  assert.equal(inferArithmetic('calc', ['add'], ['from calc import add\nassert add(2,2)==4']), '');
  const live = globalThis.fetch;
  const writes: string[] = [];
  try {
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      if (init?.method === 'POST') {
        writes.push(u.split('/').pop()!);
        if (u.endsWith('/refs')) assert.match(String(init.body), /refs\/heads\/devfix\//);
        return Response.json({ sha: h.slice(0, 40), number: 12 });
      }
      if (u.startsWith('https://codeload.github.com/')) return new Response(new Uint8Array(bytes));
      if (u.includes('/commits/'))
        return Response.json({ sha: h.slice(0, 40), commit: { tree: { sha: k.slice(0, 40) } } });
      return Response.json({ default_branch: 'trunk', private: false });
    };
    const transport = globalThis.fetch;
    const model = new LocalModel();
    globalThis.fetch = async (url) => {
      assert.ok(String(url).startsWith('http://127.0.0.1:'));
      return Response.json({ choices: [{ message: { content: '{"answer":1}' } }] });
    };
    assert.equal((await model.generate({ contents: 'fixture' })).text, '{"answer":1}');
    globalThis.fetch = async () => Response.json({ choices: [{ message: { content: 'bad JSON' } }] });
    await assert.rejects(() => model.generate({ contents: 'fixture' }));
    globalThis.fetch = transport;
    const remote = await downloadProject('https://github.com/owner/math', AbortSignal.timeout(3000));
    assert.equal(remote.origin.branch, 'trunk');
    assert.deepEqual(remote.bytes, bytes);
    await draft(remote.origin, randomUUID(), [{ path: 'calc.py', code: original }], 'fixture');
    assert.deepEqual(writes, ['trees', 'commits', 'refs', 'pulls']);
  } finally {
    globalThis.fetch = live;
  }
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/api/';
  const request = (url: string, token: string, body: object = {}) =>
    fetch(base + url, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  const signup = async () =>
    (
      await (
        await request('auth/register', '', {
          email: randomUUID() + '@example.test',
          password: randomUUID(),
        })
      ).json()
    ).token;
  let repo = '';
  try {
    const owner = await signup(),
      stranger = await signup();
    const imported = await (
      await request('repositories/import-zip', owner, { zipBase64: bytes.toString('base64') })
    ).json();
    assert.ok(imported.data?.id, JSON.stringify(imported));
    repo = imported.data.id;
    assert.ok(!imported.data.originalPath);
    const prefix = 'repositories/' + repo + '/';
    const stream = await request(prefix + 'python', owner, {
      description: 'The add function must return the sum of two numbers.',
    });
    const rows = (await stream.text())
      .trim()
      .split('\n')
      .map((s) => JSON.parse(s));
    const result = rows.at(-1).data;
    assert.ok(result, JSON.stringify(rows));
    assert.equal(result.status, 'unverified', JSON.stringify(result).slice(0, 900));
    assert.equal(result.changes.length, 1);
    assert.match(result.changes[0].code, /return a \+ b/);
    assert.equal(result.modules[0].related.length, 1);
    assert.equal(result.canPublish, false);
    const route = prefix + 'candidates/' + result.id + '/';
    assert.equal((await request(route + 'zip', stranger)).status, 403);
    assert.equal((await request(route + 'draft', owner)).status, 403);
    const out = new AdmZip(Buffer.from(await (await request(route + 'zip', owner)).arrayBuffer()));
    assert.equal(out.readAsText('math-main/README.md'), 'unchanged\n');
    assert.equal(out.readAsText('math-main/calc.py'), result.changes[0].code);
    assert.equal(out.getEntry('math-main/.ENV'), null);
    const res = await fetch(base + prefix + 'file?path=math-main%2Fcalc.py', {
      headers: { Authorization: 'Bearer ' + owner },
    });
    assert.match(await res.text(), /return a - b/);
  } finally {
    if (repo) db.deleteRepository(repo);
    server.closeAllConnections();
    server.close();
  }
}
