import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import path from 'node:path';
import { expect, it } from 'vitest';
import { ACTOR_HEADER } from '../../services/contracts/src/index.ts';
import { signActor } from '../../services/utils/src/index.ts';

const root = path.resolve(import.meta.dirname, '../..');

// The two settings are separate boots (CONTRACT__ACTOR_SECRET wins over AUTH__SECRET).
// The integration project admits one case per worker; file workers provide the parallelism.
it.concurrent.each(['AUTH__SECRET', 'CONTRACT__ACTOR_SECRET'])('app-only startup accepts proxy identity signed with %s', async (setting) => {
  const secret = 'app-only-test-transport-secret';
  // The OS's free port is free only until the probe closes: anything on the runner may take it before this boot binds
  // (one did, "[boot] Port … is already in use"). Such a boot exits at once, so it is retried on another port.
  const boot = async () => {
    const socket = createServer();
    await new Promise(resolve => socket.listen(0, '127.0.0.1', resolve));
    const port = socket.address().port;
    await new Promise(resolve => socket.close(resolve));
    const child = spawn(process.execPath, ['--import', 'tsx', path.join(root, 'server.ts'), '--app-only'], {
      cwd: path.join(root, 'services/app'),
      env: {
        ...process.env,
        NODE_ENV: 'production', DATABASE_URL: 'pglite://memory',
        APP__PORT: String(port), APP__PUBLIC_BASE_URL: `http://127.0.0.1:${port}`,
        AUTH__SECRET: setting === 'AUTH__SECRET' ? secret : 'different-login-secret',
        CONTRACT__ACTOR_SECRET: setting === 'CONTRACT__ACTOR_SECRET' ? secret : '',
        SQL__SERVICE_URL: '', BROWSER__SERVICE_URL: '', EVENTS__SERVICE_URL: '',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let logs = '';
    child.stderr.on('data', chunk => { logs += chunk; });
    const booted = await new Promise((resolve, reject) => {
      // A boot is ~10s alone on a CI runner and has taken 25s beside other process-spawning files: wait well past both.
      const timer = setTimeout(() => reject(new Error(`Boot timed out: ${logs}`)), 60000);
      child.once('exit', code => {
        clearTimeout(timer);
        if (logs.includes(`[boot] Port ${port} is already in use.`)) resolve(false);
        else reject(new Error(`Boot exited ${code}: ${logs}`));
      });
      child.stdout.on('data', chunk => {
        logs += chunk;
        if (logs.includes('[boot] app-only on')) { clearTimeout(timer); resolve(true); }
      });
    }).catch(error => { child.kill('SIGKILL'); throw error; });
    return { child, port, booted };
  };
  let started;
  for (let attempt = 0; attempt < 3 && !started?.booted; attempt += 1) started = await boot();
  if (!started.booted) throw new Error('Boot found no free port in 3 attempts');
  const { child, port } = started;
  try {
    const actor = { credential: 'session', userId: 'app-only-test-user', email: 'app-only-test@example.com' };
    const session = async key => {
      const response = await fetch(`http://127.0.0.1:${port}/api/page/session`, {
        headers: { [ACTOR_HEADER]: signActor(actor, key) },
      });
      expect(response.status).toBe(200);
      return response.json();
    };
    expect(await session(secret)).toMatchObject({ kind: 'account', user: { id: actor.userId } });
    expect(await session('wrong-secret')).toMatchObject({ user: null });
    // A fresh database: boot created the auth tables the one-statement bearer read joins, so an unknown
    // token is nobody (the app's answer), never the 503 a missing table would be.
    const bearer = await fetch(`http://127.0.0.1:${port}/api/page/session`, { headers: { authorization: `Bearer mx_${'u'.repeat(40)}` } });
    expect(bearer.status).toBe(200);
    expect(await bearer.json()).toMatchObject({ user: null });
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise(resolve => child.once('exit', resolve));
      child.kill('SIGKILL');
      await exited;
    }
  }
}, 75000);
