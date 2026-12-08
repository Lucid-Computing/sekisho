import { defineConfig } from 'vitest/config';
import type { Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { IncomingMessage, ServerResponse } from 'node:http';

const appDir = dirname(fileURLToPath(import.meta.url));
const repoDir = resolve(appDir, '..');

/**
 * Runtime config, served at /sekisho-config.json by `vite` and `vite preview`.
 * Read on every request, so a restarted devnet needs no rebuild.
 *   SEKISHO_DEPLOYMENT  name under deployments/ (default "anvil") or a path to a deployment JSON
 *   SEKISHO_RPC_URL     JSON-RPC URL (default http://127.0.0.1:8545)
 */
function deploymentPath(): string {
  const value = process.env.SEKISHO_DEPLOYMENT ?? 'anvil';
  if (value.endsWith('.json')) return isAbsolute(value) ? value : resolve(process.cwd(), value);
  return join(repoDir, 'deployments', `${value}.json`);
}

function serveRuntimeConfig(_req: IncomingMessage, res: ServerResponse): void {
  const path = deploymentPath();
  const rpcUrl = process.env.SEKISHO_RPC_URL ?? 'http://127.0.0.1:8545';
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Cache-Control', 'no-store');
  if (!existsSync(path)) {
    res.statusCode = 404;
    res.end(JSON.stringify({ error: `no deployment file at ${path}; run make devnet` }));
    return;
  }
  const deployment = JSON.parse(readFileSync(path, 'utf8')) as unknown;
  res.end(JSON.stringify({ rpcUrl, deployment, deploymentSource: path }));
}

function runtimeConfig(): Plugin {
  return {
    name: 'sekisho-runtime-config',
    configureServer(server) {
      server.middlewares.use('/sekisho-config.json', serveRuntimeConfig);
    },
    configurePreviewServer(server) {
      server.middlewares.use('/sekisho-config.json', serveRuntimeConfig);
    },
  };
}

export default defineConfig({
  plugins: [react(), runtimeConfig()],
  resolve: {
    alias: { '@fixtures': join(repoDir, 'fixtures') },
  },
  server: {
    fs: { allow: [repoDir] },
  },
  // viem and wagmi make one ~700 kB chunk; this is a local demo, not a page to optimise.
  build: { chunkSizeWarningLimit: 1000 },
  test: {
    include: ['src/**/*.test.ts'],
    environment: 'node',
  },
});
