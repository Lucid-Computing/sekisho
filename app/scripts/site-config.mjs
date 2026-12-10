// Writes dist/sekisho-config.json for the public site (sekisho.xyz): the live Sepolia D1 stack, read-only,
// through a public RPC. The feed starts at the stack's first deployment block (public RPCs cap log ranges).
import { readFileSync, writeFileSync } from 'node:fs';

const name = process.env.SEKISHO_DEPLOYMENT ?? 'sepolia-D1';
const rpcUrl = process.env.SEKISHO_RPC_URL ?? 'https://sepolia.gateway.tenderly.co';
const read = (f) => JSON.parse(readFileSync(new URL(`../../deployments/${f}`, import.meta.url), 'utf8'));
const deployment = read(`${name}.json`);
const fromBlock = Math.min(...read(`${name}.txs.json`).map((t) => t.block));
const out = { rpcUrl, deployment, deploymentSource: `deployments/${name}.json`, fromBlock };
writeFileSync(new URL('../dist/sekisho-config.json', import.meta.url), JSON.stringify(out, null, 2) + '\n');
console.log(`dist/sekisho-config.json: ${name}, from block ${fromBlock}, ${rpcUrl}`);
