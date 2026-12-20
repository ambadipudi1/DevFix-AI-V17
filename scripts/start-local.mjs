import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';

const port = 3000;
const url = 'http://127.0.0.1:' + port;
const probe = createServer().listen(port, '127.0.0.1');
await once(probe, 'listening');
await new Promise((resolve) => probe.close(resolve));
const child = spawn(process.execPath, ['dist/server.js'], {
  stdio: 'inherit',
  env: {
    ...process.env,
    NODE_ENV: 'production',
    DEVFIX_PR_TOKEN: '',
    JWT_SECRET: randomBytes(40).toString('hex'),
    DEVFIX_LOCAL_ONLY: 'true',
    PORT: String(port),
    ENABLE_SOURCE_MUTATION: 'false',
    ENABLE_CICD_REMOTE_CONFIG: 'false',
    SEED_DEMO_USER: 'false',
    ALLOW_UNSAFE_HOST_EXECUTION: 'false',
  },
});
child.once('exit', (code) => process.exit(code ?? 1));
process.on('SIGTERM', () => child.kill());
process.on('SIGINT', () => child.kill());
for (let i = 0; i < 40; i++) {
  await delay(300);
  try {
    const r = await fetch(url + '/api/ready', { signal: AbortSignal.timeout(1000) });
    if (!r.ok) continue;
    console.log('Open ' + url + ' in your browser.');
    if (process.platform === 'win32')
      spawn('explorer.exe', [url], { stdio: 'ignore' }).on('error', () => {});
    break;
  } catch {}
}
