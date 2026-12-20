import { spawn } from 'node:child_process';
import { createHash, randomInt } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

type Case = { args: (number | number[])[]; expected: number | number[] };
type Run = { ok: boolean; unavailable: boolean; timedOut: boolean; error: string };
let active = 0;

// Each call gets its own network, user, IPC, PID and mount namespaces.
// Only the interpreter's read-only system tree is mounted. No app secrets,
// working copy, /proc, inherited environment, socket or writable disk.
function check(code: string, name: string, example: Case, signal?: AbortSignal): Promise<Run> {
  signal?.throwIfAborted();
  return new Promise((resolve) => {
    const child = spawn(
      '/usr/bin/unshare',
      [
        '-Urn',
        '/usr/bin/bwrap',
        '--unshare-user',
        '--unshare-pid',
        '--unshare-ipc',
        '--unshare-uts',
        '--die-with-parent',
        '--new-session',
        '--cap-drop',
        'ALL',
        '--clearenv',
        '--ro-bind',
        '/usr',
        '/usr',
        '--symlink',
        'usr/bin',
        '/bin',
        '--symlink',
        'usr/lib',
        '/lib',
        '--symlink',
        'usr/lib64',
        '/lib64',
        '--remount-ro',
        '/',
        '/usr/bin/prlimit',
        '--as=134217728',
        '--cpu=2',
        '--nproc=1',
        '--fsize=0',
        '--core=0',
        '--nofile=24',
        '--',
        '/usr/bin/python3',
        '-I',
        '-S',
        '-B',
        '-',
      ],
      { cwd: '/', env: {}, stdio: 'pipe' },
    );
    let stdout = '',
      stderr = '',
      timedOut = false,
      overflow = false;
    const stop = () => {
      child.kill('SIGKILL');
    };
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, 3000);
    signal?.addEventListener('abort', stop, { once: true });
    child.stdin.on('error', () => {});
    child.on('error', () => {
      stderr = 'unshare: unavailable';
    });
    child.stdout.on('data', (buf) => {
      if ((stdout += buf).length > 8192) {
        overflow = true;
        stop();
      }
    });
    child.stderr.on('data', (buf) => {
      if ((stderr += buf).length > 8192) {
        overflow = true;
        stop();
      }
    });
    child.once('close', (status) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
      const unavailable =
        overflow ||
        timedOut ||
        status === null ||
        status < 0 ||
        /^(unshare|bwrap|prlimit):|ModuleNotFoundError|ImportError|MemoryError/m.test(stderr);
      if (unavailable)
        return resolve({
          ok: false,
          unavailable,
          timedOut,
          error: 'Isolation, dependency or resource limit prevented verification.',
        });
      if (status !== 0) {
        const target = /^(IndexError|NameError|ZeroDivisionError|TypeError|KeyError):/m.exec(stderr);
        return resolve({
          ok: false,
          unavailable: !target,
          timedOut,
          error: target?.[1] || 'Unexpected interpreter error',
        });
      }
      try {
        const ok = isDeepStrictEqual(JSON.parse(stdout), example.expected);
        resolve({ ok, unavailable: false, timedOut, error: ok ? '' : 'Unexpected return value' });
      } catch {
        resolve({ ok: false, unavailable: true, timedOut, error: 'No unique JSON return value' });
      }
    });
    // The expected value and comparison logic never enter the child.
    child.stdin.end(
      'import json as _df_json\n' +
        code +
        '\nprint(_df_json.dumps(' +
        name +
        '(*' +
        JSON.stringify(example.args) +
        ')))\n',
    );
  });
}

export async function pythonChecks(
  original: string,
  candidate: string,
  description: string,
  signal?: AbortSignal,
) {
  if (active >= 2 || original.length > 48000 || candidate.length > 48000) return;
  const defs = [...original.matchAll(/^def ([a-zA-Z_]\w*)\(([^()]*)\)/gm)];
  if (defs.length !== 1 || !candidate.includes('def ' + defs[0][1] + '(')) return;
  const [, name, params] = defs[0],
    arity = params.split(',').length;
  let cases: Case[];
  const n = randomInt(5, 200);
  if (
    arity === 2 &&
    /\b(sum|addition|add two)\b/i.test(description) &&
    !/\b(no|not|subtract|difference|absolute|modulo)\b/i.test(description)
  ) {
    cases = [
      [2, 3],
      [-1, n],
      [0, 0],
      [n, -n],
    ].map(([a, b]) => ({ args: [a, b], expected: a + b }));
  } else if (
    arity === 1 &&
    /\bsort\w*\b/i.test(description) &&
    /\b(ascending|non-decreasing)\b/i.test(description) &&
    !/\b(not|descending|unique)\b/i.test(description)
  ) {
    cases = [[2, 1], [], [1], [n, 1, n, -3], [1, 2, 3]].map((a) => ({
      args: [a],
      expected: [...a].sort((a, b) => a - b),
    }));
  } else return;
  active++;
  try {
    const hash = createHash('sha256').update(JSON.stringify({ name, cases })).digest('hex');
    const start = Date.now();
    const run = async (source: string) => {
      const results: Run[] = [];
      for (const example of cases) {
        signal?.throwIfAborted();
        const r = await check(source, name, example, signal);
        signal?.throwIfAborted();
        if (r.unavailable || Date.now() - start > 12000) return;
        results.push(r);
      }
      return results;
    };
    const before = await run(original);
    if (!before) return;
    const after = await run(candidate);
    if (!after) return;
    const passed = after.filter((x) => x.ok).length;
    return {
      hash,
      baseline: before.some((x) => !x.ok),
      passed,
      total: cases.length,
      elapsed: Date.now() - start,
      error: after.find((x) => !x.ok)?.error,
      cases: cases.map((entry, i) => ({
        ...entry,
        baselinePassed: before[i].ok,
        candidatePassed: after[i].ok,
      })),
    };
  } finally {
    active--;
  }
}
