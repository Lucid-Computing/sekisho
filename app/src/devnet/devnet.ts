// Devnet actions the app performs from the browser with Anvil's dev accounts (Anvil only).
// Every write is simulated first, so a refusal shows the contract's own error, then sent and awaited.
import {
  BaseError,
  ContractFunctionRevertedError,
  createPublicClient,
  createTestClient,
  createWalletClient,
  http,
  parseEventLogs,
  type Address,
  type Chain,
  type Hex,
  type PublicClient,
  type TransactionReceipt,
  type WalletClient,
} from 'viem';
import type { PrivateKeyAccount } from 'viem/accounts';
import {
  mockRollupBridgeAbi,
  mockTokenAbi,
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

type Wallet = WalletClient<ReturnType<typeof http>, Chain, PrivateKeyAccount>;

export class Devnet {
  readonly cfg: RuntimeConfig;
  readonly chain: Chain;
  readonly pub: PublicClient;
  private readonly wallets = new Map<DevRole, Wallet>();

  constructor(cfg: RuntimeConfig, pub?: PublicClient) {
    if (cfg.deployment.chainId !== ANVIL_CHAIN_ID) {
      throw new Error(`devnet actions run on Anvil (31337) only, not chain ${cfg.deployment.chainId}`);
    }
    this.cfg = cfg;
    this.chain = makeChain(cfg);
    this.pub = pub ?? (createPublicClient({ chain: this.chain, transport: http(cfg.rpcUrl) }) as PublicClient);
  }

  get d() {
    return this.cfg.deployment;
  }

  account(role: DevRole): PrivateKeyAccount {
    return devAccount(role, this.chain.id);
  }

  private wallet(role: DevRole): Wallet {
    let w = this.wallets.get(role);
    if (!w) {
      w = createWalletClient({ account: this.account(role), chain: this.chain, transport: http(this.cfg.rpcUrl) });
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

  /** Mint `amount` of a mock token to the depositor, approve the bridge, deposit. */
  async deposit(token: Address, amount: bigint): Promise<TxResult[]> {
    const who = this.account('depositor').address;
    const mint = await this.call('depositor', 'mint', { address: token, abi: mockTokenAbi, functionName: 'mint', args: [who, amount] });
    const approve = await this.call('depositor', 'approve', {
      address: token,
      abi: mockTokenAbi,
      functionName: 'approve',
      args: [this.d.bridge, amount],
    });
    const dep = await this.call('depositor', 'deposit', {
      address: this.d.bridge,
      abi: mockRollupBridgeAbi,
      functionName: 'deposit',
      args: [token, amount, who],
    });
    return [mint, approve, dep];
  }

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

  /** Move Anvil's clock forward by `seconds` (evm_increaseTime) and mine one block. Returns the new chain time. */
  async advanceTime(seconds: bigint): Promise<bigint> {
    const test = createTestClient({ mode: 'anvil', chain: this.chain, transport: http(this.cfg.rpcUrl) });
    await test.increaseTime({ seconds: Number(seconds) });
    await test.mine({ blocks: 1 });
    return this.chainTime();
  }

  /** Move Anvil's clock to at least `timestamp` and mine one block. */
  async advanceTo(timestamp: bigint): Promise<bigint> {
    const now = await this.chainTime();
    return this.advanceTime(timestamp > now ? timestamp - now : 1n);
  }
}
