import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

// Test processes can print arbitrary messages. These diagnostic results never
// authorize publication or supply trusted function-level verification.
let running = false;
export async function projectTests(
  files: Map<string, Buffer>,
  edits: { path: string; code: string }[],
  signal: AbortSignal,
) {
  if (process.env.DEVFIX_PYTHON_RUNNER !== 'bubblewrap' || running) return;
  const names = [...files.keys()];
  const paths = names.filter((p) => /(^|\/)(test_[^/]+|[^/]+_test)\.py$/.test(p));
  if (!paths.length) return;
  const top = names[0].split('/')[0];
  const wrapper = top !== 'tests' && names.every((p) => p.startsWith(top + '/')) ? top + '/' : '';
  const pytest = paths.some((p) => !files.get(p)!.toString().includes('unittest'));
  const command = pytest
    ? "import pytest,sys;sys.path.insert(0,'.');sys.exit(pytest.main(['-p','no:cacheprovider','-q','--disable-warnings']))"
    : "import unittest,sys,os;sys.path.insert(0,'.');s=unittest.TestLoader().discover('tests' if os.path.isdir('tests') else '.');r=unittest.TextTestRunner().run(s);sys.exit(0 if r.wasSuccessful() and r.testsRun else 1)";
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'devfix-suite-'));
  running = true;
  async function run() {
    signal.throwIfAborted();
    const child = spawn(
      '/usr/bin/unshare',
      [
        '-Urn',
        '/usr/bin/bwrap',
        '--unshare-user',
        '--unshare-pid',
        '--unshare-ipc',
        '--unshare-uts',
        '--new-session',
        '--die-with-parent',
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
        '--ro-bind',
        root,
        '/project',
        '--chdir',
        '/project',
        '--setenv',
        'PYTEST_DISABLE_PLUGIN_AUTOLOAD',
        '1',
        '--remount-ro',
        '/',
        '/usr/bin/prlimit',
        '--as=268435456',
        '--cpu=5',
        '--nproc=1',
        '--fsize=0',
        '--core=0',
        '--nofile=64',
        '--',
        '/usr/bin/python3',
        '-I',
        '-B',
        '-c',
        command,
      ],
      { cwd: '/', env: {}, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let output = '',
      blocked = false;
    const kill = () => {
      blocked = true;
      child.kill('SIGKILL');
    };
    const timer = setTimeout(kill, 7000);
    signal.addEventListener('abort', kill, { once: true });
    for (const stream of [child.stdout, child.stderr])
      stream.on('data', (b) => {
        if (!blocked && (output += b).length > 32000) kill();
      });
    child.on('error', () => {
      blocked = true;
    });
    const status = await new Promise<number | null>((resolve) => child.once('close', resolve));
    clearTimeout(timer);
    signal.removeEventListener('abort', kill);
    signal.throwIfAborted();
    const n = Number(/Ran (\d+) tests? in/.exec(output)?.[1] || 0);
    const count = pytest
      ? [...output.matchAll(/(\d+) (passed|failed|skipped|errors?)\b/g)].reduce(
          (n, m) => n + Number(m[1]),
          0,
        )
      : n;
    const incomplete =
      blocked ||
      !count ||
      status === null ||
      /ImportError|ModuleNotFoundError|unshare:|bwrap:|skipped/i.test(output);
    return {
      status: incomplete ? 'unverified' : status === 0 ? 'passed' : 'failed',
      count: count || null,
      exitCode: status,
    };
  }
  try {
    const write = async (file: string, bytes: Buffer | string) => {
      const destination = path.resolve(root, file.slice(wrapper.length));
      if (!destination.startsWith(root + path.sep)) throw Error('Invalid file');
      await fs.mkdir(path.dirname(destination), { recursive: true });
      await fs.writeFile(destination, bytes);
    };
    for (const [file, bytes] of files) {
      signal.throwIfAborted();
      await write(file, bytes);
    }
    const baseline = await run();
    for (const change of edits) await write(change.path, change.code);
    const candidate = await run();
    return { framework: pytest ? 'pytest' : 'unittest', baseline, candidate };
  } finally {
    running = false;
    await fs.rm(root, { recursive: true, force: true });
  }
}
