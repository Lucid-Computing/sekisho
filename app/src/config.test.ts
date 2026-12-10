import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseDeployment, loadRuntimeConfig, ConfigError } from './config';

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

describe('loadRuntimeConfig fromBlock', () => {
  afterEach(() => vi.unstubAllGlobals());
  const serve = (extra: object) =>
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ rpcUrl: 'http://x', deployment: good, ...extra })));

  it('defaults to block 0 and reads a start block', async () => {
    serve({});
    expect((await loadRuntimeConfig()).fromBlock).toBe(0n);
    serve({ fromBlock: 12298588 });
    expect((await loadRuntimeConfig()).fromBlock).toBe(12298588n);
  });

  it('refuses a bad start block', async () => {
    serve({ fromBlock: -1 });
    await expect(loadRuntimeConfig()).rejects.toThrow(/fromBlock/);
    serve({ fromBlock: '12' });
    await expect(loadRuntimeConfig()).rejects.toThrow(/fromBlock/);
  });
});
