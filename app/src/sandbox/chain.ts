// A chain that lives in the tab: an EVM (@ethereumjs/vm) behind the JSON-RPC methods the app uses, so viem
// reads it as it reads Sepolia. It runs the same contract code and checks the same proofs, but it is not
// Sepolia: nothing here is ever sent to a network, and a sender is named, not signed for.
//
// Time is slotted like Ethereum's: block n is stamped genesis + 12 n. An empty block is never stored; its
// number and time follow from the clock. A transaction takes the block after the latest one, and the clock
// moves with it: a block, once it has been the latest, never changes.
import { createBlock } from '@ethereumjs/block';
import { createCustomCommon, Hardfork, Mainnet, type Common } from '@ethereumjs/common';
import { createFeeMarket1559Tx } from '@ethereumjs/tx';
import { Account, createAddressFromString, type Address as EthAddress } from '@ethereumjs/util';
import { createVM, runTx, type VM } from '@ethereumjs/vm';
import { bytesToHex, concat, getAddress, hexToBytes, keccak256, numberToHex, pad, toHex, type Address, type Hex } from 'viem';

export const SLOT = 12n;
const GAS_LIMIT = 60_000_000n;
const BASE_FEE = 7n;
const ZERO32: Hex = `0x${'0'.repeat(64)}`;
const BLOOM: Hex = `0x${'0'.repeat(512)}`;

export interface SandLog {
  address: Address;
  topics: Hex[];
  data: Hex;
}

export interface SandTx {
  hash: Hex;
  from: Address;
  to: Address | null;
  input: Hex;
  value: bigint;
  nonce: number;
  gas: bigint;
  block: bigint;
  status: 'success' | 'reverted';
  gasUsed: bigint;
  logs: SandLog[];
  created: Address | null;
  /** The contract's return data when it reverted. */
  revert: Hex;
}

export interface SendArgs {
  from: Address;
  to: Address | null;
  input: Hex;
  value?: bigint;
  gas?: bigint;
  /** Force the sender's nonce (a replayed transaction keeps the nonce it had). */
  nonce?: number;
  /** Force the block (a replayed transaction keeps its block). */
  block?: bigint;
}

export interface ChainOptions {
  chainId: number;
  /** Timestamp of block 0, in seconds. */
  genesisTime: bigint;
  /** Wall clock in seconds. */
  clock?: () => number;
  /** The wall-clock second at which the chain's time was genesisTime. Default: now. */
  origin?: number;
  /** Seconds skipped so far. */
  skipped?: bigint;
}

class RpcError extends Error {
  readonly code: number;
  readonly data?: Hex;
  constructor(code: number, message: string, data?: Hex) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

function blockHash(n: bigint): Hex {
  return keccak256(concat([toHex('sekisho sandbox block'), pad(numberToHex(n), { size: 32 })]));
}

const q = (n: bigint | number): Hex => numberToHex(n);

export class SandboxChain {
  readonly chainId: number;
  readonly genesisTime: bigint;
  readonly origin: number;
  private readonly clock: () => number;
  private readonly common: Common;
  private vm!: VM;
  private skippedSeconds: bigint;
  private readonly txs: SandTx[] = [];
  private readonly byHash = new Map<Hex, SandTx>();
  private readonly byBlock = new Map<bigint, SandTx>();
  private lastBlock = 0n;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly listeners = new Set<() => void>();

  private constructor(o: ChainOptions) {
    this.chainId = o.chainId;
    this.genesisTime = o.genesisTime;
    this.clock = o.clock ?? (() => Date.now() / 1000);
    this.origin = o.origin ?? this.clock();
    this.skippedSeconds = o.skipped ?? 0n;
    this.common = createCustomCommon({ chainId: o.chainId }, Mainnet, { hardfork: Hardfork.Prague });
  }

  static async create(o: ChainOptions): Promise<SandboxChain> {
    const c = new SandboxChain(o);
    c.vm = await createVM({ common: c.common });
    return c;
  }

  // ------------------------------------------------------------------ time

  /** The chain's clock, in seconds. */
  now(): bigint {
    return this.genesisTime + BigInt(Math.max(0, Math.floor(this.clock() - this.origin))) + this.skippedSeconds;
  }

  get skipped(): bigint {
    return this.skippedSeconds;
  }

  /** The latest block: the clock's, or the last transaction's if that is ahead. */
  head(): bigint {
    const slot = (this.now() - this.genesisTime) / SLOT;
    return slot > this.lastBlock ? slot : this.lastBlock;
  }

  timeOf(block: bigint): bigint {
    return this.genesisTime + block * SLOT;
  }

  /** Move the clock forward. No transaction is needed: the next block is simply later. */
  skip(seconds: bigint): void {
    if (seconds <= 0n) return;
    this.skippedSeconds += seconds;
    this.emit();
  }

  // ------------------------------------------------------------------ state

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit() {
    for (const fn of this.listeners) fn();
  }

  /** Every transaction mined here, oldest first. */
  transactions(): readonly SandTx[] {
    return this.txs;
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => undefined);
    return run;
  }

  private header(number: bigint) {
    return createBlock({ header: { number, timestamp: this.timeOf(number), gasLimit: GAS_LIMIT, baseFeePerGas: BASE_FEE } }, { common: this.common });
  }

  async setCode(address: Address, code: Hex): Promise<void> {
    await this.serial(() => this.vm.stateManager.putCode(createAddressFromString(address), hexToBytes(code)));
  }

  private async account(a: EthAddress): Promise<Account> {
    return (await this.vm.stateManager.getAccount(a)) ?? new Account();
  }

  /**
   * Mine one transaction from `from`, in its own block. No signature is asked: the sender is taken at its
   * word, as anvil_impersonateAccount does. A call that reverts is mined as a reverted transaction.
   */
  send(a: SendArgs): Promise<SandTx> {
    return this.serial(async () => {
      const from = createAddressFromString(a.from);
      const acc = await this.account(from);
      if (a.nonce !== undefined && acc.nonce !== BigInt(a.nonce)) {
        acc.nonce = BigInt(a.nonce);
        await this.vm.stateManager.putAccount(from, acc);
      }
      const nonce = acc.nonce;
      const gas = a.gas ?? 30_000_000n;
      // The head block has been seen, empty or not: a new transaction goes in the block after it.
      const number = a.block ?? this.head() + 1n;
      if (number <= this.lastBlock && this.txs.length > 0) throw new RpcError(-32000, `block ${number} is not after block ${this.lastBlock}`);
      // A block ahead of the clock moves the clock: each transaction takes a slot, and time never runs backwards.
      const ahead = this.timeOf(number) - this.now();
      if (ahead > 0n) this.skippedSeconds += ahead;
      const tx = createFeeMarket1559Tx(
        { nonce, to: a.to ?? undefined, data: hexToBytes(a.input), value: a.value ?? 0n, gasLimit: gas, maxFeePerGas: BASE_FEE, maxPriorityFeePerGas: 0n },
        { common: this.common, freeze: false },
      );
      tx.getSenderAddress = () => from;
      tx.isSigned = () => true;
      tx.verifySignature = () => true;
      const res = await runTx(this.vm, { tx, block: this.header(number), skipBalance: true, skipHardForkValidation: true, skipBlockGasLimitValidation: true });
      const failed = res.execResult.exceptionError !== undefined;
      const hash = keccak256(concat([a.from, pad(q(nonce), { size: 32 }), a.to ?? '0x', a.input, pad(q(a.value ?? 0n), { size: 32 }), pad(q(number), { size: 32 })]));
      const out: SandTx = {
        hash,
        from: getAddress(a.from),
        to: a.to ? getAddress(a.to) : null,
        input: a.input,
        value: a.value ?? 0n,
        nonce: Number(nonce),
        gas,
        block: number,
        status: failed ? 'reverted' : 'success',
        gasUsed: res.totalGasSpent,
        logs: failed ? [] : (res.execResult.logs ?? []).map(([address, topics, data]) => ({ address: getAddress(bytesToHex(address)), topics: topics.map((t) => bytesToHex(t)), data: bytesToHex(data) })),
        created: res.createdAddress ? getAddress(res.createdAddress.toString()) : null,
        revert: failed ? bytesToHex(res.execResult.returnValue) : '0x',
      };
      this.txs.push(out);
      this.byHash.set(hash, out);
      this.byBlock.set(number, out);
      this.lastBlock = number;
      this.emit();
      return out;
    });
  }

  /** Run a call against the latest state and change nothing. */
  private call(p: { from?: Address; to?: Address | null; data?: Hex; input?: Hex; value?: Hex; gas?: Hex }): Promise<{ data: Hex; gasUsed: bigint }> {
    return this.serial(async () => {
      const evm = this.vm.evm;
      await evm.journal.checkpoint();
      try {
        const res = await evm.runCall({
          caller: createAddressFromString(p.from ?? '0x0000000000000000000000000000000000000000'),
          to: p.to ? createAddressFromString(p.to) : undefined,
          data: hexToBytes(p.input ?? p.data ?? '0x'),
          value: p.value ? BigInt(p.value) : 0n,
          gasLimit: p.gas ? BigInt(p.gas) : 30_000_000n,
          block: this.header(this.head()),
          skipBalance: true,
        });
        const data = bytesToHex(res.execResult.returnValue);
        if (res.execResult.exceptionError) throw new RpcError(3, 'execution reverted', data);
        return { data, gasUsed: res.execResult.executionGasUsed };
      } finally {
        await evm.journal.revert();
        await evm.journal.cleanup();
        (evm as { transientStorage?: { clear(): void } }).transientStorage?.clear();
      }
    });
  }

  // ------------------------------------------------------------------ JSON-RPC

  private blockOf(tag: unknown): bigint {
    if (tag === undefined || tag === null || tag === 'latest' || tag === 'pending' || tag === 'safe' || tag === 'finalized') return this.head();
    if (tag === 'earliest') return 0n;
    return BigInt(tag as string);
  }

  private rpcTx(t: SandTx) {
    return {
      hash: t.hash,
      nonce: q(t.nonce),
      blockHash: blockHash(t.block),
      blockNumber: q(t.block),
      transactionIndex: '0x0',
      from: t.from,
      to: t.to,
      value: q(t.value),
      gas: q(t.gas),
      gasPrice: q(BASE_FEE),
      maxFeePerGas: q(BASE_FEE),
      maxPriorityFeePerGas: '0x0',
      input: t.input,
      type: '0x2',
      chainId: q(this.chainId),
      accessList: [],
      v: '0x0',
      r: ZERO32,
      s: ZERO32,
      yParity: '0x0',
    };
  }

  private rpcLogs(t: SandTx) {
    return t.logs.map((l, i) => ({
      address: l.address,
      topics: l.topics,
      data: l.data,
      blockNumber: q(t.block),
      blockHash: blockHash(t.block),
      transactionHash: t.hash,
      transactionIndex: '0x0',
      logIndex: q(i),
      removed: false,
    }));
  }

  private rpcBlock(n: bigint, full: boolean) {
    if (n > this.head()) return null;
    const t = this.byBlock.get(n);
    return {
      number: q(n),
      hash: blockHash(n),
      parentHash: n > 0n ? blockHash(n - 1n) : ZERO32,
      timestamp: q(this.timeOf(n)),
      gasLimit: q(GAS_LIMIT),
      gasUsed: q(t?.gasUsed ?? 0n),
      baseFeePerGas: q(BASE_FEE),
      miner: '0x0000000000000000000000000000000000000000',
      nonce: '0x0000000000000000',
      sha3Uncles: ZERO32,
      logsBloom: BLOOM,
      transactionsRoot: ZERO32,
      stateRoot: ZERO32,
      receiptsRoot: ZERO32,
      mixHash: ZERO32,
      difficulty: '0x0',
      totalDifficulty: '0x0',
      extraData: '0x',
      size: '0x0',
      uncles: [],
      transactions: t ? [full ? this.rpcTx(t) : t.hash] : [],
    };
  }

  /** The JSON-RPC methods viem calls for the app's reads and writes. Anything else is refused. */
  async request({ method, params }: { method: string; params?: unknown }): Promise<unknown> {
    const p = (Array.isArray(params) ? params : []) as unknown[];
    switch (method) {
      case 'eth_chainId':
        return q(this.chainId);
      case 'net_version':
        return String(this.chainId);
      case 'eth_blockNumber':
        return q(this.head());
      case 'eth_accounts':
        return [];
      case 'eth_gasPrice':
        return q(BASE_FEE);
      case 'eth_maxPriorityFeePerGas':
        return '0x0';
      case 'eth_getBlockByNumber':
        return this.rpcBlock(this.blockOf(p[0]), p[1] === true);
      case 'eth_getBlockByHash': {
        for (let n = this.head(); n >= 0n && n > this.head() - 4096n; n--) if (blockHash(n) === p[0]) return this.rpcBlock(n, p[1] === true);
        return null;
      }
      case 'eth_call':
        return (await this.call(p[0] as never)).data;
      case 'eth_estimateGas':
        return q(((await this.call(p[0] as never)).gasUsed * 3n) / 2n + 60_000n);
      case 'eth_getBalance':
        return this.serial(async () => q((await this.account(createAddressFromString(p[0] as string))).balance));
      case 'eth_getTransactionCount':
        return this.serial(async () => q((await this.account(createAddressFromString(p[0] as string))).nonce));
      case 'eth_getCode':
        return this.serial(async () => bytesToHex(await this.vm.stateManager.getCode(createAddressFromString(p[0] as string))));
      case 'eth_getStorageAt':
        return this.serial(async () => {
          const v = await this.vm.stateManager.getStorage(createAddressFromString(p[0] as string), hexToBytes(pad(p[1] as Hex, { size: 32 })));
          return pad(bytesToHex(v), { size: 32 });
        });
      case 'eth_getTransactionByHash': {
        const t = this.byHash.get(p[0] as Hex);
        return t ? this.rpcTx(t) : null;
      }
      case 'eth_getTransactionReceipt': {
        const t = this.byHash.get(p[0] as Hex);
        if (!t) return null;
        return {
          transactionHash: t.hash,
          transactionIndex: '0x0',
          blockHash: blockHash(t.block),
          blockNumber: q(t.block),
          from: t.from,
          to: t.to,
          cumulativeGasUsed: q(t.gasUsed),
          gasUsed: q(t.gasUsed),
          effectiveGasPrice: q(BASE_FEE),
          contractAddress: t.created,
          logs: this.rpcLogs(t),
          logsBloom: BLOOM,
          status: t.status === 'success' ? '0x1' : '0x0',
          type: '0x2',
        };
      }
      case 'eth_getLogs': {
        const f = (p[0] ?? {}) as { address?: Address | Address[]; topics?: (Hex | Hex[] | null)[]; fromBlock?: string; toBlock?: string };
        const from = this.blockOf(f.fromBlock ?? 'earliest');
        const to = this.blockOf(f.toBlock);
        const addrs = f.address === undefined ? null : (Array.isArray(f.address) ? f.address : [f.address]).map((a) => a.toLowerCase());
        const out: unknown[] = [];
        for (const t of this.txs) {
          if (t.block < from || t.block > to) continue;
          for (const l of this.rpcLogs(t)) {
            if (addrs && !addrs.includes(l.address.toLowerCase())) continue;
            const ok = (f.topics ?? []).every((want, i) => want === null || (Array.isArray(want) ? want : [want]).some((w) => w.toLowerCase() === l.topics[i]?.toLowerCase()));
            if (ok) out.push(l);
          }
        }
        return out;
      }
      case 'eth_sendTransaction': {
        const t = p[0] as { from: Address; to?: Address | null; data?: Hex; input?: Hex; value?: Hex; gas?: Hex };
        return (await this.send({ from: t.from, to: t.to ?? null, input: t.input ?? t.data ?? '0x', value: t.value ? BigInt(t.value) : 0n, gas: t.gas ? BigInt(t.gas) : undefined })).hash;
      }
      case 'sandbox_revertOf': {
        // Not an Ethereum method: what a reverted transaction returned, as it was mined.
        return this.byHash.get(p[0] as Hex)?.revert ?? null;
      }
      case 'sandbox_transactionsTo': {
        // Not an Ethereum method: the hashes of the transactions sent to an address, reverted ones included.
        const to = (p[0] as string).toLowerCase();
        return this.txs.filter((t) => t.to?.toLowerCase() === to).map((t) => t.hash);
      }
      default:
        throw new RpcError(-32601, `the sandbox chain does not answer ${method}`);
    }
  }
}
