import { defineConfig } from 'vitest/config';
import type { Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { IncomingMessage, ServerResponse } from 'node:http';

const appDir = dirname(fileURLToPath(import.meta.url));
const repoDir = resolve(appDir, '..');

/**
 * Runtime config, served at /sekisho-config.json by `vite` and `vite preview`.
 * Read on every request, so a restarted devnet needs no rebuild.
 *   SEKISHO_DEPLOYMENT  one or more stacks, comma separated: a name under deployments/ (default "anvil") or a
 *                       path to a deployment JSON. The app shows one stack at a time (?stack=<name>).
 *   SEKISHO_RPC_URL     JSON-RPC URL (default http://127.0.0.1:8545)
 * Each stack carries:
 *   startBlock  the first block of its transaction log (<name>.txs.json, written by scripts/testnet.sh), or 0.
 *               The app scans the gate's events from there, so a public chain is not scanned from genesis.
 *   records     the transaction logs beside it: <name>.txs.json and, for a name like "sepolia-D1", every
 *               "sepolia-*.txs.json" in the same folder (the runs on the same chain).
 */
interface TxEntry {
  step?: unknown;
  tx?: unknown;
  block?: unknown;
  gasUsed?: unknown;
  status?: unknown;
}

function deploymentPath(value: string): string {
  if (value.endsWith('.json')) return isAbsolute(value) ? value : resolve(process.cwd(), value);
  return join(repoDir, 'deployments', `${value}.json`);
}

function readTxs(file: string): TxEntry[] {
  const raw = JSON.parse(readFileSync(file, 'utf8')) as unknown;
  return Array.isArray(raw) ? (raw as TxEntry[]) : [];
}

function startBlockOf(deploymentFile: string): number {
  const txsFile = deploymentFile.replace(/\.json$/, '.txs.json');
  if (!existsSync(txsFile)) return 0;
  const blocks = readTxs(txsFile)
    .map((t) => Number(t.block))
    .filter((b) => Number.isSafeInteger(b) && b >= 0);
  return blocks.length > 0 ? Math.min(...blocks) : 0;
}

function recordsOf(deploymentFile: string): { name: string; entries: TxEntry[] }[] {
  const dir = dirname(deploymentFile);
  const name = basename(deploymentFile, '.json');
  const dash = name.lastIndexOf('-');
  const prefix = dash > 0 ? name.slice(0, dash + 1) : null;
  const files = readdirSync(dir)
    .filter((f) => f.endsWith('.txs.json'))
    .filter((f) => f === `${name}.txs.json` || (prefix !== null && f.startsWith(prefix)))
    .sort();
  return files.map((f) => ({ name: f.replace(/\.txs\.json$/, ''), entries: readTxs(join(dir, f)) }));
}

function serveRuntimeConfig(_req: IncomingMessage, res: ServerResponse): void {
  const rpcUrl = process.env.SEKISHO_RPC_URL ?? 'http://127.0.0.1:8545';
  const values = (process.env.SEKISHO_DEPLOYMENT ?? 'anvil')
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean);
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Cache-Control', 'no-store');
  const stacks = [];
  for (const value of values) {
    const path = deploymentPath(value);
    if (!existsSync(path)) {
      res.statusCode = 404;
      res.end(JSON.stringify({ error: `no deployment file at ${path}; run make devnet` }));
      return;
    }
    stacks.push({
      name: basename(path, '.json'),
      deployment: JSON.parse(readFileSync(path, 'utf8')) as unknown,
      deploymentSource: path,
      startBlock: startBlockOf(path),
      records: recordsOf(path),
    });
  }
  res.end(JSON.stringify({ rpcUrl, stacks }));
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
