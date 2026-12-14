// The writes the app can make: on the Anvil devnet with Anvil's dev accounts, or on the sandbox chain in the
// tab (src/sandbox), where a sender is named and nothing is signed. Never on a public chain.
// Every write is simulated first, so a refusal shows the contract's own error, then sent and awaited.
import {
  BaseError,
  ContractFunctionRevertedError,
  createPublicClient,
  createTestClient,
  createWalletClient,
  decodeErrorResult,
  http,
  parseEventLogs,
  type Address,
  type Chain,
  type Hex,
  type PublicClient,
  type Account,
  type TransactionReceipt,
  type Transport,
  type WalletClient,
} from 'viem';
import type { PrivateKeyAccount } from 'viem/accounts';
import {
  mockRollupBridgeAbi,
  mockVerifierAbi,
  inferenceVerifierAbi,
  sekishoConfigAbi,
  sekishoGateAbi,
} from '../generated/abis';
import type { RuntimeConfig } from '../config';
import { ANVIL_CHAIN_ID, devAccount, type DevRole } from './accounts';
import { bytes32ToLabel } from '../lib/format';

export interface TxResult {
  hash: Hex;
  gasUsed: bigint;
  status: 'success' | 'reverted';
  blockNumber: bigint;
  receipt: TransactionReceipt;
}

export interface RevertInfo {
  name: string;
  args: readonly unknown[];
  message: string;
}

/** The contract error behind a failed call or simulation, if viem could decode one. */
export function revertInfo(err: unknown): RevertInfo {
  if (err instanceof BaseError) {
    const reverted = err.walk((e) => e instanceof ContractFunctionRevertedError);
    if (reverted instanceof ContractFunctionRevertedError) {
      return {
        name: reverted.data?.errorName ?? reverted.reason ?? 'revert',
        args: reverted.data?.args ?? [],
        message: reverted.shortMessage,
      };
    }
    return { name: 'error', args: [], message: err.shortMessage };
  }
  return { name: 'error', args: [], message: err instanceof Error ? err.message : String(err) };
}

export class DevnetError extends Error {
  readonly info: RevertInfo;
  constructor(what: string, info: RevertInfo) {
    super(`${what}: ${info.name}${info.args.length ? `(${info.args.map(String).join(', ')})` : ''}`);
    this.info = info;
  }
}

export function makeChain(cfg: RuntimeConfig): Chain {
  const id = cfg.deployment.chainId;
  return {
    id,
    name: id === ANVIL_CHAIN_ID ? 'Anvil' : `Chain ${id}`,
    nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
    rpcUrls: { default: { http: [cfg.rpcUrl] } },
  };
}

type Wallet = WalletClient<Transport, Chain, Account>;

/** Who sends for each role, and how. Without one, the Anvil dev accounts over the RPC URL. */
export interface Signer {
  transport: Transport;
  /** The sender for a role: a key, or on the sandbox chain just an address. */
  account(role: DevRole): PrivateKeyAccount | Address;
  /** Move the chain's clock forward. */
  advance(seconds: bigint): Promise<void>;
  /** What a reverted transaction returned, when the chain keeps it. */
  revertOf?(hash: Hex): Promise<Hex | undefined>;
}

export class Devnet {
  readonly cfg: RuntimeConfig;
  readonly chain: Chain;
  readonly pub: PublicClient;
  private readonly wallets = new Map<DevRole, Wallet>();
  private readonly signer?: Signer;

  constructor(cfg: RuntimeConfig, pub?: PublicClient, signer?: Signer) {
    if (!signer && cfg.deployment.chainId !== ANVIL_CHAIN_ID) {
      throw new Error(`devnet actions run on Anvil (31337) only, not chain ${cfg.deployment.chainId}`);
    }
    if (signer && cfg.net !== 'sandbox') throw new Error('a signer without keys is for the sandbox chain only');
    this.signer = signer;
    this.cfg = cfg;
    this.chain = makeChain(cfg);
    this.pub = pub ?? (createPublicClient({ chain: this.chain, transport: http(cfg.rpcUrl) }) as PublicClient);
  }

  get d() {
    return this.cfg.deployment;
  }

  account(role: DevRole): PrivateKeyAccount | Address {
    return this.signer ? this.signer.account(role) : devAccount(role, this.chain.id);
  }

  /** The address that sends for a role. */
  address(role: DevRole): Address {
    const a = this.account(role);
    return typeof a === 'string' ? a : a.address;
  }

  private wallet(role: DevRole): Wallet {
    let w = this.wallets.get(role);
    if (!w) {
      w = createWalletClient({ account: this.account(role), chain: this.chain, transport: this.signer?.transport ?? http(this.cfg.rpcUrl) }) as Wallet;
      this.wallets.set(role, w);
    }
    return w;
  }

  private async finish(hash: Hex): Promise<TxResult> {
    const receipt = await this.pub.waitForTransactionReceipt({ hash, pollingInterval: 100 });
    return { hash, gasUsed: receipt.gasUsed, status: receipt.status, blockNumber: receipt.blockNumber, receipt };
  }

  /** Simulate, send and await one call. Throws DevnetError with the contract's error on refusal. */
  private async call(
    role: DevRole,
    what: string,
    req: { address: Address; abi: readonly unknown[]; functionName: string; args: readonly unknown[] },
  ): Promise<TxResult> {
    const account = this.account(role);
    let request: unknown;
    try {
      ({ request } = await this.pub.simulateContract({ ...req, account } as never));
    } catch (err) {
      throw new DevnetError(what, revertInfo(err));
    }
    const hash = await this.wallet(role).writeContract(request as never);
    const res = await this.finish(hash);
    if (res.status !== 'success') throw new DevnetError(what, { name: 'reverted', args: [], message: hash });
    return res;
  }

  // ------------------------------------------------------------------ bridge

  /** As the operator, post a finalised withdrawal; the bridge queues it in the gate. Returns the gate's id. */
  async requestWithdrawal(token: Address, amount: bigint, recipient: Address, l2TxHash: Hex): Promise<{ id: bigint; tx: TxResult }> {
    const tx = await this.call('operator', 'finaliseWithdrawal', {
      address: this.d.bridge,
      abi: mockRollupBridgeAbi,
      functionName: 'finaliseWithdrawal',
      args: [token, amount, recipient, l2TxHash],
    });
    const queued = parseEventLogs({ abi: sekishoGateAbi, logs: tx.receipt.logs, eventName: 'Queued' });
    if (queued.length !== 1) throw new Error('finaliseWithdrawal: no Queued event in the receipt');
    return { id: queued[0].args.id, tx };
  }

  // ------------------------------------------------------------------ verdicts

  /** The verifier of the epoch withdrawal `id` was queued under, and its route label. */
  async verifierOf(id: bigint): Promise<{ verifier: Address; route: string; epoch: bigint }> {
    const w = await this.pub.readContract({ address: this.d.gate, abi: sekishoGateAbi, functionName: 'getWithdrawal', args: [id] });
    const e = await this.pub.readContract({
      address: this.d.config,
      abi: sekishoConfigAbi,
      functionName: 'epoch',
      args: [w.configEpoch],
    });
    const route = await this.pub.readContract({ address: e.verifier, abi: inferenceVerifierAbi, functionName: 'route' });
    return { verifier: e.verifier, route: bytes32ToLabel(route), epoch: w.configEpoch };
  }

  async claimDigestOf(id: bigint, v: number): Promise<Hex> {
    return this.pub.readContract({ address: this.d.gate, abi: sekishoGateAbi, functionName: 'claimDigestOf', args: [id, v] });
  }

  /** Make the epoch's MockVerifier accept exactly `digest` (the mock's stand-in for "a valid proof of this claim"). */
  async mockAccept(id: bigint, digest: Hex): Promise<TxResult> {
    const { verifier, route } = await this.verifierOf(id);
    if (route !== 'mock') throw new Error(`withdrawal ${id} uses route "${route}"; the mock stand-in needs MockVerifier`);
    return this.call('deployer', 'MockVerifier.setExpected', {
      address: verifier,
      abi: mockVerifierAbi,
      functionName: 'setExpected',
      args: [digest],
    });
  }

  /** Make the epoch's MockVerifier refuse everything (the mock's stand-in for a tampered proof). */
  async mockRejectAll(id: bigint): Promise<TxResult> {
    const { verifier, route } = await this.verifierOf(id);
    if (route !== 'mock') throw new Error(`withdrawal ${id} uses route "${route}"; the mock stand-in needs MockVerifier`);
    return this.call('deployer', 'MockVerifier.setMode', { address: verifier, abi: mockVerifierAbi, functionName: 'setMode', args: [0] });
  }

  /** Mock stand-in for the prover: accept the gate's own claim digest for (id, v), then submit. */
  async mockVerdict(id: bigint, v: number): Promise<{ digest: Hex; setup: TxResult; submit: TxResult }> {
    const digest = await this.claimDigestOf(id, v);
    const setup = await this.mockAccept(id, digest);
    const submit = await this.submitVerdict(id, v);
    return { digest, setup, submit };
  }

  async submitVerdict(id: bigint, v: number, proof: Hex = '0x'): Promise<TxResult> {
    return this.call('deployer', 'submitVerdict', {
      address: this.d.gate,
      abi: sekishoGateAbi,
      functionName: 'submitVerdict',
      args: [id, v, proof],
    });
  }

  /**
   * Send submitVerdict without simulating, so a refused proof is mined as a reverted transaction, then read
   * the gate's error by simulating the same call. Used by D3.
   */
  async attemptVerdict(id: bigint, v: number, proof: Hex = '0x'): Promise<{ tx: TxResult; error?: RevertInfo }> {
    const hash = await this.wallet('deployer').writeContract({
      address: this.d.gate,
      abi: sekishoGateAbi,
      functionName: 'submitVerdict',
      args: [id, v, proof],
      gas: 1_000_000n,
    });
    const tx = await this.finish(hash);
    if (tx.status === 'success') return { tx };
    if (this.signer?.revertOf) {
      // The sandbox chain keeps what the reverted transaction returned: no second call, no race with later state.
      const data = await this.signer.revertOf(hash);
      try {
        const e = decodeErrorResult({ abi: sekishoGateAbi, data: data ?? '0x' });
        return { tx, error: { name: e.errorName, args: e.args ?? [], message: e.errorName } };
      } catch {
        return { tx, error: { name: 'reverted', args: [], message: data ?? hash } };
      }
    }
    try {
      await this.pub.simulateContract({
        account: this.account('deployer'),
        address: this.d.gate,
        abi: sekishoGateAbi,
        functionName: 'submitVerdict',
        args: [id, v, proof],
      });
      return { tx, error: { name: 'reverted', args: [], message: 'the call succeeds when simulated now' } };
    } catch (err) {
      return { tx, error: revertInfo(err) };
    }
  }

  // ------------------------------------------------------------------ slow path and council

  async escalate(id: bigint): Promise<TxResult> {
    return this.call('deployer', 'escalate', { address: this.d.gate, abi: sekishoGateAbi, functionName: 'escalate', args: [id] });
  }

  async finalize(id: bigint): Promise<TxResult> {
    return this.call('deployer', 'finalize', { address: this.d.gate, abi: sekishoGateAbi, functionName: 'finalize', args: [id] });
  }

  async cancel(id: bigint): Promise<TxResult> {
    return this.call('council', 'cancel', { address: this.d.gate, abi: sekishoGateAbi, functionName: 'cancel', args: [id] });
  }

  async releaseEarly(id: bigint): Promise<TxResult> {
    return this.call('council', 'releaseEarly', { address: this.d.gate, abi: sekishoGateAbi, functionName: 'releaseEarly', args: [id] });
  }

  // ------------------------------------------------------------------ time

  /** Latest block timestamp. */
  async chainTime(): Promise<bigint> {
    return (await this.pub.getBlock({ blockTag: 'latest' })).timestamp;
  }

  /** Move the chain's clock forward by `seconds` (on Anvil: evm_increaseTime and one mined block). Returns the new chain time. */
  async advanceTime(seconds: bigint): Promise<bigint> {
    if (this.signer) {
      await this.signer.advance(seconds);
      return this.chainTime();
    }
    const test = createTestClient({ mode: 'anvil', chain: this.chain, transport: http(this.cfg.rpcUrl) });
    await test.increaseTime({ seconds: Number(seconds) });
    await test.mine({ blocks: 1 });
    return this.chainTime();
  }

  /** Move the chain's clock to at least `timestamp`. */
  async advanceTo(timestamp: bigint): Promise<bigint> {
    const now = await this.chainTime();
    // The sandbox stamps blocks by 12-second slot: one slot more, so the next block is not before `timestamp`.
    const slack = this.signer ? 12n : 0n;
    return this.advanceTime(timestamp > now ? timestamp - now + slack : 1n);
  }
}
