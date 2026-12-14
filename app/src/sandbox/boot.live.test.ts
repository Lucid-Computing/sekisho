// The sandbox against the real thing. It needs the public chain, so it runs only when asked:
//   SEKISHO_LIVE_RPC=<a Sepolia RPC URL> pnpm exec vitest run src/sandbox/boot.live.test.ts
// It replays both Sepolia stacks from their recorded transactions (D2 with its first four withdrawals), then
// sends the recorded withdrawals and the recorded proofs (read from the calldata of the Sepolia verdict
// transactions) to the gate in the sandbox.
import { describe, expect, it } from 'vitest';
import { createPublicClient, custom, decodeFunctionData, http, type Hex, type PublicClient } from 'viem';
import d1 from '@fixtures/scenarios/sepolia/D1.json';
import d2 from '@fixtures/scenarios/sepolia/D2.json';
import dep1 from '../../../deployments/sepolia-D1.json';
import txs1 from '../../../deployments/sepolia-D1.txs.json';
import dep2 from '../../../deployments/sepolia-D2.json';
import txs2 from '../../../deployments/sepolia-D2.txs.json';
import txs34 from '../../../deployments/sepolia-D3D4.txs.json';
import { parseDeployment, parseRecords, type RuntimeConfig } from '../config';
import { Devnet } from '../devnet/devnet';
import { mockTokenAbi, sekishoGateAbi } from '../generated/abis';
import { Status, Verdict } from '../lib/format';
import { bootSandbox, type Store } from './boot';
import { sandboxSigner } from './signer';

const RPC = (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env.SEKISHO_LIVE_RPC;
const DEPLOYMENTS: Record<string, unknown> = { 'sepolia-D1': dep1, 'sepolia-D2': dep2 };
const records = parseRecords([
  { name: 'sepolia-D1', entries: txs1 },
  { name: 'sepolia-D2', entries: txs2 },
  { name: 'sepolia-D3D4', entries: txs34 },
]);

function cfgOf(stack: string): RuntimeConfig {
  return { rpcUrl: RPC!, stack, stacks: [stack], deployment: parseDeployment(DEPLOYMENTS[stack]), deploymentSource: '', startBlock: 0n, records, net: 'sandbox' };
}

function memory(): Store & { size(): number } {
  const m = new Map<string, string>();
  return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => void m.set(k, v), removeItem: (k) => void m.delete(k), size: () => m.size };
}

async function start(stack: string, store: Store, live: PublicClient) {
  const cfg = cfgOf(stack);
  const sandbox = await bootSandbox(cfg, live, store);
  const pub = createPublicClient({ transport: custom(sandbox.chain) }) as PublicClient;
  return { cfg, sandbox, pub, devnet: new Devnet(cfg, pub, sandboxSigner(sandbox.chain, cfg.deployment)) };
}

async function recordedProof(live: PublicClient, step: string): Promise<Hex> {
  const entry = records.flatMap((r) => r.entries).find((e) => e.step === step)!;
  const tx = await live.getTransaction({ hash: entry.tx });
  return decodeFunctionData({ abi: sekishoGateAbi, data: tx.input }).args![2] as Hex;
}

const flip = (proof: Hex): Hex => `${proof.slice(0, 100)}${proof[100] === '0' ? '1' : '0'}${proof.slice(101)}` as Hex;

describe.skipIf(!RPC)('the sandbox, with the recorded Sepolia transactions and proofs', () => {
  // The body runs even when the suite is skipped: no client without a URL.
  const live = (RPC ? createPublicClient({ transport: http(RPC) }) : undefined) as PublicClient;

  it('D1: the recorded proof releases the recorded withdrawal, and nothing else', { timeout: 120_000 }, async () => {
    const store = memory();
    const { cfg, sandbox, pub, devnet } = await start('sepolia-D1', store, live);
    const d = cfg.deployment;
    const gate = { address: d.gate, abi: sekishoGateAbi } as const;
    const w = d1.withdrawals[0];
    const proof = await recordedProof(live, 'verdict 1 CLEAN');
    const d2Proof = await recordedProof(live, 'verdict 5 SUSPICIOUS');

    const { id } = await devnet.requestWithdrawal(d.weth, BigInt(w.amount), w.recipient as Hex, w.l2_tx_hash as Hex);
    expect(id).toBe(1n);
    // The gate in the sandbox asks a proof of the same claim as the gate on Sepolia.
    expect(await devnet.claimDigestOf(1n, Verdict.Clean)).toBe(await live.readContract({ ...gate, functionName: 'claimDigestOf', args: [1n, Verdict.Clean] }));

    for (const [v, p] of [[Verdict.Suspicious, proof], [Verdict.Clean, flip(proof)], [Verdict.Clean, d2Proof]] as const) {
      const bad = await devnet.attemptVerdict(1n, v, p);
      expect([bad.tx.status, bad.error?.name]).toEqual(['reverted', 'ProofRejected']);
    }
    expect((await pub.readContract({ ...gate, functionName: 'getWithdrawal', args: [1n] })).status).toBe(Status.Pending);

    const before = await pub.readContract({ address: d.weth, abi: mockTokenAbi, functionName: 'balanceOf', args: [d.bridge] });
    const ok = await devnet.submitVerdict(1n, Verdict.Clean, proof);
    expect(ok.status).toBe('success');
    expect((await pub.readContract({ ...gate, functionName: 'getWithdrawal', args: [1n] })).status).toBe(Status.Released);
    expect(before - (await pub.readContract({ address: d.weth, abi: mockTokenAbi, functionName: 'balanceOf', args: [d.bridge] }))).toBe(BigInt(w.amount));

    // A second withdrawal has no recorded run: the same proof is refused for it.
    const second = await devnet.requestWithdrawal(d.weth, BigInt(w.amount), w.recipient as Hex, w.l2_tx_hash as Hex);
    expect((await devnet.attemptVerdict(second.id, Verdict.Clean, proof)).error?.name).toBe('ProofRejected');

    // What was done is replayed from storage on the next visit.
    const hashes = sandbox.chain.transactions().map((t) => t.hash);
    const again = await start('sepolia-D1', store, live);
    expect(again.sandbox.chain.transactions().map((t) => t.hash)).toEqual(hashes);
    expect((await again.pub.readContract({ ...gate, functionName: 'getWithdrawal', args: [1n] })).status).toBe(Status.Released);
  });

  it('D2: the recorded proof locks the fifth withdrawal; the others wait, escalate, and the council cancels', { timeout: 120_000 }, async () => {
    const { cfg, pub, devnet } = await start('sepolia-D2', memory(), live);
    const d = cfg.deployment;
    const gate = { address: d.gate, abi: sekishoGateAbi } as const;
    const proof = await recordedProof(live, 'verdict 5 SUSPICIOUS');
    // The sandbox starts where the record's story is: the four withdrawals queued before the recorded one
    // are already waiting, each as the record posted it, and nothing has left the bridge.
    expect(await pub.readContract({ ...gate, functionName: 'withdrawalCount' })).toBe(4n);
    for (const w of d2.withdrawals.slice(0, 4)) {
      const got = await pub.readContract({ ...gate, functionName: 'getWithdrawal', args: [BigInt(w.id)] });
      expect([got.status, got.amount, got.recipient.toLowerCase()]).toEqual([Status.Pending, BigInt(w.amount), w.recipient]);
      expect(got.features.outflow1hBps).toBe(w.expected_features.outflow1hBps);
    }
    expect(await pub.readContract({ address: d.weth, abi: mockTokenAbi, functionName: 'balanceOf', args: [d.bridge] })).toBe(BigInt(d2.deposits[0].amount));
    // The next request is the fifth, the one on record.
    const w5 = d2.withdrawals[4];
    const fifth = await devnet.requestWithdrawal(d.weth, BigInt(w5.amount), w5.recipient as Hex, w5.l2_tx_hash as Hex);
    expect(fifth.id).toBe(5n);
    expect(await devnet.claimDigestOf(5n, Verdict.Suspicious)).toBe(await live.readContract({ ...gate, functionName: 'claimDigestOf', args: [5n, Verdict.Suspicious] }));
    expect((await devnet.attemptVerdict(4n, Verdict.Suspicious, proof)).error?.name).toBe('ProofRejected');
    await devnet.submitVerdict(5n, Verdict.Suspicious, proof);
    expect((await pub.readContract({ ...gate, functionName: 'getWithdrawal', args: [5n] })).status).toBe(Status.Locked);

    await expect(devnet.escalate(1n)).rejects.toThrow(/GraceNotExpired/);
    const queuedAt = (await pub.readContract({ ...gate, functionName: 'getWithdrawal', args: [1n] })).queuedAt;
    await devnet.advanceTo(BigInt(queuedAt) + 3_600n + 1n);
    await devnet.escalate(1n);
    expect((await pub.readContract({ ...gate, functionName: 'getWithdrawal', args: [1n] })).status).toBe(Status.Locked);
    await devnet.cancel(5n);
    expect((await pub.readContract({ ...gate, functionName: 'getWithdrawal', args: [5n] })).status).toBe(Status.Cancelled);
  });
});
