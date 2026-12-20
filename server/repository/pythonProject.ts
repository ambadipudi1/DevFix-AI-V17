import { projectTests } from '../security/projectTests';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import AdmZip from 'adm-zip';
import type { RepositoryRecord } from '../database/db';
import { runDebugPipeline } from '../services/debugPipeline';
import { analyzePythonWithAst } from '../../src/agents/analysis/pythonAstAnalyzer';
import { computeUnifiedDiff } from '../../src/agents/analysis/diffEngine';
import { draft } from './githubProject';
import type { Request, Response } from 'express';

function snapshot(root: string) {
  const files = new Map<string, Buffer>();
  const digest = createHash('sha256');
  let total = 0;
  function walk(dir: string) {
    for (const entry of fs
      .readdirSync(dir, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name))) {
      const abs = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) throw Error('Unexpected symbolic link.');
      if (entry.isDirectory()) {
        walk(abs);
        continue;
      }
      if (!entry.isFile()) throw Error('Invalid workspace entry.');
      const rel = path.relative(root, abs).split(path.sep).join('/');
      if ((total += fs.statSync(abs).size) > 52428800 || files.size >= 1500)
        throw Error('Project too large.');
      const bytes = fs.readFileSync(abs);
      digest.update(JSON.stringify([rel, bytes.length])).update(bytes);
      files.set(rel, bytes);
    }
  }
  walk(root);
  return { files, hash: digest.digest('hex') };
}

type Change = {
  path: string;
  code: string;
  original: string;
  diff: string;
  status: string;
  summary: string;
  tests: number | null;
  review: string;
};
type Candidate = {
  id: string;
  user: string;
  repo: string;
  hash: string;
  expires: number;
  changes: Change[];
  eligible: boolean;
  publishing?: boolean;
};
const cache = new Map<string, Candidate>();
function purge() {
  for (const [id, c] of cache) if (Date.now() >= c.expires && !c.publishing) cache.delete(id);
}
const isTest = (s: string) =>
  /(^|\/)(tests?\/|test_[^/]*\.py$)|_test\.py$|\.(test|spec)\.[jt]sx?$/i.test(s);
const words = (s: string) => s.toLowerCase().match(/[a-z_]\w{2,}/g) || [];

// A test contributes a contract only for an explicitly imported, unique
// pure two-argument function. Never evaluate user expressions.
export function inferArithmetic(module: string, names: string[], tests: string[]) {
  if (names.length !== 1 || !/^\w+$/.test(module)) return '';
  const ops = ['sum', 'difference', 'product'];
  let matches = 0;
  let possible = ops;
  for (const test of tests) {
    if (!test.split('\n').some((line) => line.trim() === 'from ' + module + ' import ' + names[0]))
      continue;
    for (const match of test.matchAll(
      /^\s*assert\s+(\w+)\(\s*(-?\d{1,6})\s*,\s*(-?\d{1,6})\s*\)\s*==\s*(-?\d{1,12})\s*$/gm,
    )) {
      if (match[1] !== names[0]) continue;
      matches++;
      const [a, b, c] = match.slice(2).map(Number);
      possible = possible.filter((op) => [a + b, a - b, a * b][ops.indexOf(op)] === c);
    }
  }
  return matches && possible.length === 1
    ? 'Related test suggests the ' + possible[0] + ' of both operands.'
    : '';
}

export async function analyzeProject(
  repo: RepositoryRecord,
  description: string,
  signal: AbortSignal,
  emit: (message: string) => void,
  consent = false,
) {
  const { files, hash } = snapshot(repo.originalPath);
  const paths = [...files.keys()];
  const tests = paths.filter(isTest);
  const manifests = paths.filter((p) =>
    /(^|\/)(requirements[^/]*\.txt|pyproject\.toml|Pipfile|setup\.cfg|package\.json|pom\.xml|go\.mod)$/.test(
      p,
    ),
  );
  const tokens = new Set(words(description));
  const modules = [],
    changes: Change[] = [],
    notes: string[] = [];
  let budget = 450000;
  const started = Date.now();
  for (const file of paths.filter((f) => f.endsWith('.py') && !isTest(f))) {
    signal.throwIfAborted();
    const buf = files.get(file)!;
    if (
      buf.length > 48000 ||
      budget < buf.length ||
      modules.length >= 80 ||
      Date.now() - started > 7000
    ) {
      notes.push('Skipped by analysis limits: ' + file);
      continue;
    }
    budget -= buf.length;
    const code = buf.toString();
    if (!Buffer.from(code).equals(buf) || code.includes('\0')) {
      notes.push('Unsupported encoding: ' + file);
      continue;
    }
    const module = path.basename(file, '.py');
    const related = tests.filter(
      (t) =>
        path.basename(t).includes(module) ||
        files.get(t)!.subarray(0, 32000).toString().split(/\s+/).includes(module),
    );
    const ast = analyzePythonWithAst(code, { filePath: file, deadlineMs: 350 });
    if (ast.timedOut || ast.truncated) {
      notes.push('Incomplete analysis: ' + file);
      continue;
    }
    const symbols = [...ast.functions, ...ast.classes];
    const match = [module, ...symbols].some((w) => tokens.has(w.toLowerCase()));
    const score =
      (description.includes(file) ? 100 : 0) +
      (match ? 25 : 0) +
      (related.length ? 4 : 0) +
      Math.min(ast.findings.length, 3);
    modules.push({
      file,
      symbols: symbols.slice(0, 80),
      imports: ast.imports.slice(0, 80),
      related,
      score,
      findings: ast.findings
        .slice(0, 12)
        .map((f) => ({ line: f.startLine, type: f.errorType, detail: f.description })),
    });
    await new Promise((r) => setImmediate(r));
  }
  modules.sort((a, b) => b.score - a.score);
  const target = modules
    .filter((m) => m.score >= 25 || m.findings.length || modules.length === 1 || m.related.length)
    .slice(0, 5);
  if (!target.length && modules.length) target.push(modules[0]);
  for (const m of target) {
    signal.throwIfAborted();
    const original = files.get(m.file)!.toString();
    if (!original.trim()) continue;
    const relevant = m.score >= 25 || modules.length === 1;
    const hint = inferArithmetic(
      path.basename(m.file, '.py'),
      m.symbols,
      m.related.slice(0, 8).map((t) => files.get(t)!.subarray(0, 32000).toString()),
    );
    const issue = relevant && description.trim() ? description : hint;
    if (issue && issue === hint) notes.push(m.file + ' — ' + hint + ' Confirm intent before use.');
    const result = await runDebugPipeline({
      code: original,
      language: 'Python',
      description: issue,
      userId: repo.userId,
      repositoryId: repo.id,
      requestId: randomUUID(),
      externalAiConsent: consent && relevant,
      testExecution: true,
      maxAttempts: 3,
      signal,
      onProgress: (e) => emit(m.file + ' · ' + e.step.agent + ' · ' + e.step.status),
    });
    const code = result.correctedCode;
    if (
      !code?.trim() ||
      code.trim() === original.trim() ||
      result.verificationStatus === 'no_candidate'
    ) {
      notes.push(m.file + ' — ' + result.summary);
      continue;
    }
    if (
      result.test?.staticValidation?.passed !== true ||
      result.verificationStatus === 'failed' ||
      result.verificationStatus === 'cancelled'
    ) {
      notes.push(m.file + ' — rejected by validation');
      continue;
    }
    let diff = computeUnifiedDiff(
      original.replace(/\n$/, ''),
      code.replace(/\n$/, ''),
      m.file,
    ).unifiedDiff;
    if (!diff) continue;
    // Retain missing-final-newline markers for git apply.
    if (!original.endsWith('\n') || !code.endsWith('\n')) {
      const old = original.replace(/\n$/, '').split('\n');
      const next = code.replace(/\n$/, '').split('\n');
      const side = (lines: string[], prefix: string, newline: boolean) =>
        lines.map((line) => prefix + line).join('\n') +
        (newline ? '' : '\n\\ No newline at end of file');
      diff = [
        '--- a/' + m.file,
        '+++ b/' + m.file,
        '@@ -1,' + old.length + ' +1,' + next.length + ' @@',
        side(old, '-', original.endsWith('\n')),
        side(next, '+', code.endsWith('\n')),
      ].join('\n');
    }
    changes.push({
      path: m.file,
      code,
      original,
      diff,
      status: result.verificationStatus || 'unverified',
      summary: result.summary,
      tests: result.test?.totalTests ?? null,
      review: result.review?.summary || 'Insufficient evidence',
    });
  }
  signal.throwIfAborted();
  const id = randomUUID();
  // Function-level evidence alone cannot attest to a project with unexecuted suites.
  const eligible = Boolean(
    repo.origin &&
    paths.every(
      (f) => f.endsWith('.py') || /\.(md|txt|rst)$/i.test(f) || path.basename(f) === 'LICENSE',
    ) &&
    modules.length === 1 &&
    !tests.length &&
    !notes.length &&
    changes.length === 1 &&
    changes[0].status === 'verified' &&
    changes[0].path.split('/').length === 2 &&
    /^[\w.-]+\/[\w-]+\.py$/.test(changes[0].path) &&
    !manifests.length,
  );
  const candidate = {
    id,
    user: repo.userId!,
    repo: repo.id,
    hash,
    changes,
    eligible,
    expires: Date.now() + 900000,
  };
  if (changes.length) {
    purge();
    if (cache.size >= 20) cache.delete(cache.keys().next().value!);
    cache.set(id, candidate);
  }
  if (tests.length && changes.length) emit('Checking isolated project test availability');
  const suite = tests.length && changes.length ? await projectTests(files, changes, signal) : undefined;
  if (tests.length)
    notes.push(
      suite
        ? 'Test output is diagnostic only. Review the full project before applying this patch.'
        : 'Project tests were discovered but not executed.',
    );
  if (!modules.length) notes.push('No supported Python source files were indexed.');
  return {
    id,
    modules,
    suite,
    tests,
    manifests,
    notes,
    changes,
    origin: repo.origin,
    canPublish: canPublish(candidate, repo),
    status: !changes.length ? 'no_candidate' : eligible ? 'verified' : 'unverified',
  };
}
function canPublish(c: Candidate, repo: RepositoryRecord) {
  return !!(
    c.eligible &&
    repo.origin &&
    process.env.DEVFIX_PR_TOKEN &&
    process.env.DEVFIX_PR_OWNER_ID === c.user &&
    process.env.DEVFIX_PR_REPOSITORY === repo.origin.slug
  );
}
export async function candidateAction(req: Request, res: Response, repo: RepositoryRecord) {
  purge();
  const c = cache.get(req.params.candidate);
  if (!c || c.user !== req.userId || repo.id !== c.repo || repo.userId !== req.userId)
    return res.status(404).json({ error: 'Candidate expired or unavailable. Analyze again.' });
  const { hash, files } = snapshot(repo.originalPath);
  if (hash !== c.hash) return res.status(409).json({ error: 'Source changed. Analyze again.' });
  if (req.params.action === 'zip') {
    const zip = new AdmZip();
    for (const change of c.changes) files.set(change.path, Buffer.from(change.code));
    for (const [file, buf] of files) zip.addFile(file, buf);
    return res
      .type('application/zip')
      .attachment('devfix-' + (c.eligible ? 'verified' : 'unverified') + '.zip')
      .send(zip.toBuffer());
  }
  if (
    req.params.action !== 'draft' ||
    !repo.origin ||
    !canPublish(c, repo) ||
    c.publishing ||
    req.body?.approval !== repo.origin.slug + '@' + repo.origin.sha
  )
    return res
      .status(403)
      .json({ error: 'Draft PR unavailable or approval does not match the reviewed revision.' });
  c.publishing = true;
  try {
    const result = await draft(
      repo.origin,
      c.id,
      c.changes.map((x) => ({ path: x.path.split('/').slice(1).join('/'), code: x.code })),
      process.env.DEVFIX_PR_TOKEN!,
    );
    return res.json(result);
  } finally {
    cache.delete(c.id);
  }
}
