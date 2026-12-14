import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadRuntimeConfigs, parseDeployment, parseRecords, parseStartBlock, pickStack, ConfigError } from './config';

const good = {
  bridge: '0x5FC8d32690cc91D4c39d9d3abcBD16989F875707',
  chainId: 31337,
  codec: '0x9fE46736679d2D9a65F0992F2272dE9f3c7fa6e0',
  config: '0xDc64a140Aa3E981100a9becA4E685f962f0cF6C9',
  council: '0x70997970C51812dc3A010C7d01b50e0d17dc79C8',
  gate: '0x0165878a594ca255338adfa4d48449f69242eb8f',
  operator: '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC',
  templateHash: '0xd258a22fcba381d0d0f1df11368739e0e31e73447e95e5232f9839d236464d99',
  usdc: '0xe7f1725E7734CE288F8367e1Bb143E90bb3F0512',
  verifier: '0xCf7Ed3AccA5a467e9e704C703E8D87F634fB0Fc9',
  verifierRoute: '0x6d6f636b00000000000000000000000000000000000000000000000000000000',
  weth: '0x5FbDB2315678afecb367f032d93F642f64180aa3',
};

describe('parseDeployment (deployments/<name>.json from scripts/devnet.sh)', () => {
  it('reads a devnet deployment and checksums addresses', () => {
    const d = parseDeployment(good);
    expect(d.chainId).toBe(31337);
    expect(d.gate).toBe('0x0165878A594ca255338adfa4d48449f69242Eb8F');
  });

  it('names the first bad key', () => {
    expect(() => parseDeployment({ ...good, gate: '0x12' })).toThrow(/deployment.gate/);
    expect(() => parseDeployment({ ...good, chainId: 'x' })).toThrow(ConfigError);
    expect(() => parseDeployment({ ...good, verifierRoute: '0x6d6f636b' })).toThrow(/verifierRoute/);
    expect(() => parseDeployment(null)).toThrow(ConfigError);
  });
});

describe('parseStartBlock (first block the feed scans)', () => {
  it('defaults to 0 and reads a block number', () => {
    expect(parseStartBlock(undefined)).toBe(0n);
    expect(parseStartBlock(12298588)).toBe(12298588n);
  });

  it('refuses anything else', () => {
    expect(() => parseStartBlock(-1)).toThrow(ConfigError);
    expect(() => parseStartBlock('x')).toThrow(ConfigError);
    expect(() => parseStartBlock(1.5)).toThrow(ConfigError);
  });
});

describe('pickStack (which deployment the app shows)', () => {
  it('takes the asked stack when the server offers it, else the first', () => {
    expect(pickStack(['sepolia-D1', 'sepolia-D2'], 'sepolia-D2')).toBe('sepolia-D2');
    expect(pickStack(['sepolia-D1', 'sepolia-D2'], 'other')).toBe('sepolia-D1');
    expect(pickStack(['anvil'], null)).toBe('anvil');
    expect(() => pickStack([], null)).toThrow(ConfigError);
  });
});

describe('parseRecords (deployments/<name>.txs.json)', () => {
  const tx = `0x${'ab'.repeat(32)}`;
  it('keeps mined transactions and their status', () => {
    const r = parseRecords([{ name: 'sepolia-D3D4', entries: [{ step: 'queue 2', tx, block: 7, gasUsed: 21000, status: 'reverted' }, { step: 'no tx' }] }]);
    expect(r).toEqual([{ name: 'sepolia-D3D4', entries: [{ step: 'queue 2', tx, block: 7, gasUsed: 21000, status: 'reverted' }] }]);
  });
  it('reads nothing from a missing or malformed value', () => {
    expect(parseRecords(undefined)).toEqual([]);
    expect(parseRecords([{ name: 1 }])).toEqual([]);
  });
});

// The shape the dev server and scripts/site-config.mjs both write: every stack, each with its first block.
describe('loadRuntimeConfigs (/sekisho-config.json)', () => {
  afterEach(() => vi.unstubAllGlobals());
  const serve = (body: object) => vi.stubGlobal('fetch', async () => new Response(JSON.stringify(body)));
  const stack = (name: string, startBlock?: unknown) => ({ name, deployment: good, deploymentSource: `deployments/${name}.json`, startBlock, records: [] });

  it('reads every stack and picks the one the address asks for', async () => {
    serve({ rpcUrl: 'http://x', stacks: [stack('sepolia-D1', 12298588), stack('sepolia-D2')] });
    const { all, picked } = await loadRuntimeConfigs('?stack=sepolia-D2');
    expect(all.map((c) => [c.stack, c.startBlock])).toEqual([['sepolia-D1', 12298588n], ['sepolia-D2', 0n]]);
    expect(picked.stack).toBe('sepolia-D2');
    expect(picked.stacks).toEqual(['sepolia-D1', 'sepolia-D2']);
  });
  it('refuses a config without stacks, or with a bad start block', async () => {
    serve({ rpcUrl: 'http://x', deployment: good });
    await expect(loadRuntimeConfigs('')).rejects.toThrow(/no stacks/);
    serve({ rpcUrl: 'http://x', stacks: [stack('sepolia-D1', -1)] });
    await expect(loadRuntimeConfigs('')).rejects.toThrow(ConfigError);
  });
});
