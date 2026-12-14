// Writes dist/sekisho-config.json for the public site (sekisho.xyz), in the shape the dev server serves
// (vite.config.ts): the Sepolia stacks D1 and D2, each with its deployment, its first block and the
// transaction logs of the runs on that chain. The app opens them as a sandbox, a copy in the tab: it reads
// Sepolia only for the recorded transactions, by hash, and sends nothing.
//   SEKISHO_DEPLOYMENT  stacks, comma separated (default "sepolia-D1,sepolia-D2")
//   SEKISHO_RPC_URL     a Sepolia RPC that serves those transactions (default the public Tenderly gateway)
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';

const deployments = new URL('../../deployments/', import.meta.url);
const read = (f) => JSON.parse(readFileSync(new URL(f, deployments), 'utf8'));
const names = (process.env.SEKISHO_DEPLOYMENT ?? 'sepolia-D1,sepolia-D2')
  .split(',')
  .map((v) => v.trim())
  .filter(Boolean);
const rpcUrl = process.env.SEKISHO_RPC_URL ?? 'https://sepolia.gateway.tenderly.co';
const files = readdirSync(deployments).filter((f) => f.endsWith('.txs.json'));

const stacks = names.map((name) => {
  const own = `${name}.txs.json`;
  const blocks = existsSync(new URL(own, deployments)) ? read(own).map((t) => Number(t.block)).filter((b) => Number.isSafeInteger(b) && b >= 0) : [];
  // The runs on the same chain: this stack's log and every log that shares its prefix ("sepolia-").
  const dash = name.lastIndexOf('-');
  const prefix = dash > 0 ? name.slice(0, dash + 1) : null;
  const records = files
    .filter((f) => f === own || (prefix !== null && f.startsWith(prefix)))
    .sort()
    .map((f) => ({ name: f.replace(/\.txs\.json$/, ''), entries: read(f) }));
  return { name, deployment: read(`${name}.json`), deploymentSource: `deployments/${name}.json`, startBlock: blocks.length > 0 ? Math.min(...blocks) : 0, records };
});

writeFileSync(new URL('../dist/sekisho-config.json', import.meta.url), JSON.stringify({ rpcUrl, stacks }, null, 2) + '\n');
console.log(`dist/sekisho-config.json: ${names.join(', ')}, through ${new URL(rpcUrl).host}`);
