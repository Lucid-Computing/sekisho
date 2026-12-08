// Starts a fresh devnet (scripts/devnet.sh, detached, on a free port, under its own DEVNET_NAME) and the built
// app (vite preview, on a free port), and returns the teardown that stops both and removes the deployment file.
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const appDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const repoDir = resolve(appDir, '..');

function freePort(): Promise<number> {
  return new Promise((ok, fail) => {
    const srv = createServer();
    srv.once('error', fail);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => ok(port));
    });
  });
}

function run(cmd: string, args: string[], env: NodeJS.ProcessEnv): Promise<string> {
  return new Promise((ok, fail) => {
    const p = spawn(cmd, args, { cwd: repoDir, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    p.stdout.on('data', (b) => (out += b));
    p.stderr.on('data', (b) => (out += b));
    p.on('error', fail);
    p.on('exit', (code) => (code === 0 ? ok(out) : fail(new Error(`${cmd} exited ${code}:\n${out}`))));
  });
}

async function waitFor(url: string, ms: number): Promise<void> {
  const until = Date.now() + ms;
  for (;;) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      // not up yet
    }
    if (Date.now() > until) throw new Error(`timed out waiting for ${url}`);
    await new Promise((r) => setTimeout(r, 200));
  }
}

function kill(pid: number | undefined): void {
  if (!pid) return;
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    // already gone
  }
}

export default async function globalSetup(): Promise<() => Promise<void>> {
  const anvilPort = await freePort();
  const appPort = await freePort();
  const name = `app-e2e-${anvilPort}`;
  const deployment = join(repoDir, 'deployments', `${name}.json`);
  const rpcUrl = `http://127.0.0.1:${anvilPort}`;
  const env = { ...process.env, ANVIL_PORT: String(anvilPort), DEVNET_DETACH: '1', DEVNET_NAME: name };

  let anvilPid: number | undefined;
  let preview: ChildProcess | undefined;
  const teardown = async () => {
    preview?.kill('SIGTERM');
    kill(anvilPid);
    if (existsSync(deployment)) rmSync(deployment);
  };

  try {
    const out = await run(join(repoDir, 'scripts', 'devnet.sh'), [], env);
    const m = out.match(/anvil left running, pid (\d+)/);
    if (!m) throw new Error(`devnet.sh did not report the anvil pid:\n${out}`);
    anvilPid = Number(m[1]);
    if (!out.includes('route "mock"')) throw new Error('expected the devnet to use MockVerifier');

    preview = spawn(join(appDir, 'node_modules', '.bin', 'vite'), ['preview', '--host', '127.0.0.1', '--port', String(appPort), '--strictPort'], {
      cwd: appDir,
      env: { ...process.env, SEKISHO_DEPLOYMENT: deployment, SEKISHO_RPC_URL: rpcUrl },
      stdio: 'ignore',
    });
    const appUrl = `http://127.0.0.1:${appPort}/`;
    await waitFor(`${appUrl}sekisho-config.json`, 30_000);
    process.env.APP_URL = appUrl;
    process.env.RPC_URL = rpcUrl;
    console.log(`e2e: devnet ${rpcUrl} (deployments/${name}.json, anvil pid ${anvilPid}), app ${appUrl}`);
  } catch (err) {
    await teardown();
    throw err;
  }
  return teardown;
}
