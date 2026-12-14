// Start the sandbox: replay a stack's own deployment on a chain in the tab. The transactions are read from
// the public chain by hash (deployments/<name>.txs.json lists them) and run again from the same sender with
// the same nonce, so every contract lands at the address it has there, with the same code. A stack whose run
// on record is not for withdrawal No. 01 also gets the recorded withdrawals queued before it (D2: queue 1 to
// 4), so the visitor arrives where the record's story is. What the visitor then does is kept for the tab
// (`state`, the tab's session storage in the app) and replayed on a reload. A new visit starts again from the
// deployment: the sandbox's clock follows the wall clock, so a saved withdrawal would be past its grace hour.
// What was read from the public chain never changes and is kept across visits (`cache`).
import type { Address, Hex, PublicClient } from 'viem';
import type { RuntimeConfig } from '../config';
import { SandboxChain, type SandTx } from './chain';
import { setupOf } from './setup';

/** The deterministic deployment proxy the CREATE3 factory was created through. It holds no state. */
const PROXY: Address = '0x4e59b44847b379578588920cA78FbF26c0B4956C';
// 2: the setup also replays the withdrawals queued before the run on record (setup.ts).
const VERSION = 2;

interface Recorded {
  from: Address;
  to: Address | null;
  input: Hex;
  value: string;
  nonce: number;
}

interface Saved {
  genesisTime: string;
  origin: number;
  skipped: string;
  txs: { from: Address; to: Address | null; input: Hex; value: string; gas: string; block: string }[];
}

export interface Sandbox {
  chain: SandboxChain;
  /** How many transactions of the public chain were replayed to build it. */
  setup: number;
  /** The first block after the replayed deployment. */
  firstBlock: bigint;
  /** Forget what was done here and start again from the deployment. */
  reset(): void;
  /** Built from the deployment alone: nothing done here was kept from before. */
  fresh: boolean;
}

export type Store = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

function read<T>(store: Store, key: string): T | undefined {
  try {
    const raw = store.getItem(key);
    return raw ? (JSON.parse(raw) as T) : undefined;
  } catch {
    return undefined;
  }
}

function write(store: Store, key: string, value: unknown) {
  try {
    store.setItem(key, JSON.stringify(value));
  } catch {
    // Storage full or refused: the sandbox still runs, it only forgets on reload.
  }
}

/** Read again when a read fails: a load-balanced public RPC sometimes answers from a node that lacks an old transaction. */
async function again<T>(fn: () => Promise<T>, tries = 5): Promise<T> {
  let last: unknown;
  for (let i = 0; i < tries; i++) {
    try {
      return await fn();
    } catch (err) {
      last = err;
      await new Promise((r) => setTimeout(r, 200 * (i + 1)));
    }
  }
  throw last;
}

async function recordedTx(live: PublicClient, store: Store, hash: Hex): Promise<Recorded> {
  const key = `sekisho-tx:${hash}`;
  const hit = read<Recorded>(store, key);
  if (hit) return hit;
  const t = await again(() => live.getTransaction({ hash }));
  const out: Recorded = { from: t.from, to: t.to, input: t.input, value: t.value.toString(), nonce: t.nonce };
  write(store, key, out);
  return out;
}

async function proxyCode(live: PublicClient, store: Store): Promise<Hex> {
  const key = `sekisho-code:${PROXY}`;
  const hit = read<Hex>(store, key);
  if (hit) return hit;
  const code = await again(() => live.getCode({ address: PROXY }));
  if (!code || code === '0x') throw new Error(`no code at the deployment proxy ${PROXY} on the public chain`);
  write(store, key, code);
  return code;
}

const savedTx = (t: SandTx): Saved['txs'][number] => ({ from: t.from, to: t.to, input: t.input, value: t.value.toString(), gas: t.gas.toString(), block: t.block.toString() });

export async function bootSandbox(cfg: RuntimeConfig, live: PublicClient, cache: Store, state: Store = cache, clock: () => number = () => Date.now() / 1000): Promise<Sandbox> {
  const entries = setupOf(cfg);
  if (!entries) throw new Error(`stack ${cfg.stack} has no recorded deployment to replay`);
  const d = cfg.deployment;
  const key = `sekisho-sandbox:${VERSION}:${d.chainId}:${d.gate}`;
  // Earlier versions of the app kept the sandbox across visits, in the cache: forget it.
  if (state !== cache) cache.removeItem(key);
  const [txs, proxy] = await Promise.all([Promise.all(entries.map((e) => recordedTx(live, cache, e.tx))), proxyCode(live, cache)]);

  const build = async (saved: Saved | undefined) => {
    const wall = clock();
    // A fresh sandbox starts at the top of the hour: the gate's features count by clock hour.
    const chain = await SandboxChain.create({
      chainId: d.chainId,
      genesisTime: saved ? BigInt(saved.genesisTime) : BigInt(Math.floor(wall / 3600) * 3600),
      clock,
      origin: saved?.origin ?? wall,
      skipped: saved ? BigInt(saved.skipped) : 0n,
    });
    await chain.setCode(PROXY, proxy);
    for (const [i, t] of txs.entries()) {
      const res = await chain.send({ from: t.from, to: t.to, input: t.input, value: BigInt(t.value), nonce: t.nonce, block: BigInt(i + 1) });
      if (res.status !== 'success') throw new Error(`replaying "${entries[i].step}" reverted in the sandbox`);
    }
    for (const k of ['weth', 'usdc', 'bridge', 'config', 'gate', 'codec', 'verifier'] as const) {
      const code = (await chain.request({ method: 'eth_getCode', params: [d[k]] })) as Hex;
      if (code === '0x') throw new Error(`the replay left no code at ${k} ${d[k]}`);
    }
    for (const t of saved?.txs ?? []) await chain.send({ from: t.from, to: t.to, input: t.input, value: BigInt(t.value), gas: BigInt(t.gas), block: BigInt(t.block) });
    return chain;
  };

  const saved = read<Saved>(state, key);
  let chain: SandboxChain;
  let fresh = !saved;
  try {
    chain = await build(saved);
  } catch (err) {
    if (!saved) throw err;
    fresh = true;
    // What was saved no longer replays (another version of the app wrote it): start from the deployment.
    state.removeItem(key);
    chain = await build(undefined);
  }
  const setup = txs.length;
  const save = () =>
    write(state, key, {
      genesisTime: chain.genesisTime.toString(),
      origin: chain.origin,
      skipped: chain.skipped.toString(),
      txs: chain.transactions().slice(setup).map(savedTx),
    } satisfies Saved);
  save();
  const off = chain.subscribe(save);
  const reset = () => {
    // This copy is dropped: it saves nothing more.
    off();
    state.removeItem(key);
  };
  return { chain, setup, firstBlock: BigInt(setup + 1), reset, fresh };
}
