import { describe, expect, it } from 'vitest';
import { createPublicClient, custom, pad, type Address, type Hex } from 'viem';
import { SandboxChain, SLOT } from './chain';

// A 43-byte contract, written by hand. No calldata: return block.timestamp. First byte 0xff: revert with
// 0xdeadbeef. Otherwise: store the first word in slot 0 and emit it as the topic of a LOG1.
const RUNTIME = '36600b57425f5260205ff35b5f35805f1a60ff14601e57805f555f5fa1005b63deadbeef5f526004601cfd';
const INIT: Hex = `0x602b8060095f395ff3${RUNTIME}`;
const A: Address = '0xA11cE00000000000000000000000000000A11cE0';
const B: Address = '0xBAd0000000000000000000000000000000000001';
const word = (n: number): Hex => pad(`0x${n.toString(16)}`, { size: 32 });
const GENESIS = 1_800_000_000n;

async function fresh() {
  let wall = 1_000;
  const chain = await SandboxChain.create({ chainId: 11155111, genesisTime: GENESIS, clock: () => wall });
  const created = await chain.send({ from: A, to: null, input: INIT });
  return { chain, contract: created.created!, tick: (s: number) => (wall += s) };
}

describe('SandboxChain', () => {
  it('creates a contract and reads it back', async () => {
    const { chain, contract } = await fresh();
    expect(await chain.request({ method: 'eth_getCode', params: [contract] })).toBe(`0x${RUNTIME}`);
    expect(chain.transactions()[0]).toMatchObject({ status: 'success', block: 1n, nonce: 0 });
    expect(BigInt((await chain.request({ method: 'eth_call', params: [{ to: contract }] })) as Hex)).toBe(GENESIS + SLOT);
  });

  it('mines a call, with its log and its storage', async () => {
    const { chain, contract } = await fresh();
    const tx = await chain.send({ from: B, to: contract, input: word(42) });
    expect(tx).toMatchObject({ status: 'success', block: 2n });
    expect(tx.logs).toEqual([{ address: contract, topics: [word(42)], data: '0x' }]);
    expect(await chain.request({ method: 'eth_getStorageAt', params: [contract, '0x0'] })).toBe(word(42));
    const hit = (await chain.request({ method: 'eth_getLogs', params: [{ address: contract, topics: [word(42)], fromBlock: '0x0' }] })) as unknown[];
    const miss = (await chain.request({ method: 'eth_getLogs', params: [{ address: contract, topics: [word(7)] }] })) as unknown[];
    expect([hit.length, miss.length]).toEqual([1, 0]);
  });

  it('mines a refused call as a reverted transaction and changes nothing else', async () => {
    const { chain, contract } = await fresh();
    await chain.send({ from: B, to: contract, input: word(42) });
    const bad = await chain.send({ from: B, to: contract, input: pad('0xff', { dir: 'right', size: 32 }) });
    expect(bad).toMatchObject({ status: 'reverted', revert: '0xdeadbeef', logs: [], nonce: 1 });
    expect(await chain.request({ method: 'eth_getStorageAt', params: [contract, '0x0'] })).toBe(word(42));
    expect(await chain.request({ method: 'eth_getTransactionCount', params: [B] })).toBe('0x2');
    await expect(chain.request({ method: 'eth_call', params: [{ to: contract, data: '0xff' }] })).rejects.toMatchObject({ code: 3, data: '0xdeadbeef' });
  });

  it('never lets a read change the state', async () => {
    const { chain, contract } = await fresh();
    await chain.request({ method: 'eth_call', params: [{ from: B, to: contract, data: word(7) }] });
    expect(await chain.request({ method: 'eth_getStorageAt', params: [contract, '0x0'] })).toBe(word(0));
    expect(chain.transactions()).toHaveLength(1);
  });

  it('keeps time in slots, and skips', async () => {
    const { chain, contract, tick } = await fresh();
    expect(chain.head()).toBe(1n);
    tick(120);
    expect(chain.head()).toBe(11n);
    chain.skip(3_600n);
    expect(chain.head()).toBe(311n);
    expect(chain.now()).toBe(GENESIS + 3_732n);
    const tx = await chain.send({ from: B, to: contract, input: word(1) });
    // The transaction takes the block after the latest one, which was already there to be read.
    expect(tx.block).toBe(312n);
    expect(BigInt((await chain.request({ method: 'eth_call', params: [{ to: contract }] })) as Hex)).toBe(GENESIS + 312n * SLOT);
  });

  it('moves the clock with a transaction that runs ahead of it', async () => {
    const { chain, contract } = await fresh();
    for (let i = 0; i < 5; i++) await chain.send({ from: B, to: contract, input: word(i) });
    expect(chain.head()).toBe(6n);
    expect(chain.now()).toBe(GENESIS + 6n * SLOT);
  });

  it('gives the same hashes when the same transactions are replayed in the same blocks', async () => {
    const run = async () => {
      const chain = await SandboxChain.create({ chainId: 11155111, genesisTime: GENESIS, clock: () => 0 });
      const c = await chain.send({ from: A, to: null, input: INIT, block: 1n });
      await chain.send({ from: B, to: c.created, input: word(9), block: 40n });
      return chain.transactions().map((t) => t.hash);
    };
    expect(await run()).toEqual(await run());
  });

  it('answers viem as a chain does', async () => {
    const { chain, contract } = await fresh();
    const tx = await chain.send({ from: B, to: contract, input: word(42) });
    const pub = createPublicClient({ transport: custom(chain) });
    expect(await pub.getChainId()).toBe(11155111);
    expect(await pub.getBlockNumber({ cacheTime: 0 })).toBe(2n);
    const receipt = await pub.getTransactionReceipt({ hash: tx.hash });
    expect([receipt.status, receipt.blockNumber, receipt.logs.length, receipt.gasUsed > 21_000n]).toEqual(['success', 2n, 1, true]);
    expect((await pub.getBlock({ blockNumber: 2n })).timestamp).toBe(GENESIS + 2n * SLOT);
    expect((await pub.getTransaction({ hash: tx.hash })).input).toBe(word(42));
    await expect(pub.call({ to: contract, data: '0xff' })).rejects.toThrow(/reverted/);
  });
});
