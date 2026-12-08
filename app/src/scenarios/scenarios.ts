// Scenarios D1 to D4 (PRD § 3), run from the browser against the Anvil devnet.
// The verdict step uses the mock route: MockVerifier is told to accept the gate's own claim digest, then the
// verdict is submitted. This is a stand-in for the prover. It checks no proof.
// The scenarios assume they are the only relayer on the devnet. A pipeline started with DEVNET_PIPELINE would
// submit its own verdicts and re-arm the shared MockVerifier, so each step checks the withdrawal is still in
// the state it expects and names the likely cause if it is not.
import { keccak256, parseEventLogs, toBytes, type Address, type Hex } from 'viem';
import d1 from '@fixtures/scenarios/D1.json';
import d2 from '@fixtures/scenarios/D2.json';
import { sekishoConfigAbi, sekishoGateAbi } from '../generated/abis';
import type { Devnet, RevertInfo, TxResult } from '../devnet/devnet';
import { bytes32ToLabel, formatAmount, formatBps, formatTimestamp, Status, statusName, Verdict } from '../lib/format';
import { claimDiff, claimDigest, type Claim } from '../lib/claims';
import { diffRegions } from '../lib/template';

export type ScenarioId = 'D1' | 'D2' | 'D3' | 'D4';

export interface Step {
  text: string;
  ok: boolean;
  tx?: Hex;
  gas?: bigint;
}

export interface D3Attempt {
  key: string;
  title: string;
  explanation: string;
  /** The claim the stand-in proof binds (null for the tampered-proof case: it binds nothing). */
  attempted: Claim | null;
  attemptedDigest: Hex | null;
  expected: Claim;
  expectedDigest: Hex;
  differingFields: (keyof Claim)[];
  /** Request regions where the attempted request differs from the expected one. */
  requestRegions: string[];
  tx: TxResult;
  error?: RevertInfo;
  refused: boolean;
}

export interface ScenarioResult {
  ok: boolean;
  ids: bigint[];
  summary: string;
  attempts?: D3Attempt[];
  /** D4 only: the locked withdrawal the "continue" step finalizes. */
  lockedId?: bigint;
}

export type Log = (s: Step) => void;

const D1_W = d1.withdrawals[0];

function stepOf(text: string, tx?: TxResult): Step {
  return { text, ok: true, tx: tx?.hash, gas: tx?.gasUsed };
}

async function withdrawal(dn: Devnet, id: bigint) {
  return dn.pub.readContract({ address: dn.d.gate, abi: sekishoGateAbi, functionName: 'getWithdrawal', args: [id] });
}

function lockReasonOf(tx: TxResult): string | undefined {
  const locked = parseEventLogs({ abi: sekishoGateAbi, logs: tx.receipt.logs, eventName: 'Locked' });
  return locked[0] ? bytes32ToLabel(locked[0].args.reason) : undefined;
}

function releasePathOf(tx: TxResult): string | undefined {
  const rel = parseEventLogs({ abi: sekishoGateAbi, logs: tx.receipt.logs, eventName: 'Released' });
  return rel[0] ? bytes32ToLabel(rel[0].args.path) : undefined;
}

function featuresText(f: { amountBps: number; outflow1hBps: number; outflow24hBps: number; count1h: number; newRecipient: boolean }) {
  return `amount ${formatBps(f.amountBps)} of the bridge, 1h outflow ${formatBps(f.outflow1hBps)}, 24h outflow ${formatBps(
    f.outflow24hBps,
  )}, ${f.count1h} in this hour, new recipient ${f.newRecipient ? 'yes' : 'no'}`;
}

/**
 * Undefined if withdrawal `id` is in the state `want`; else why the scenario stops. A withdrawal the scenario
 * just posted can only leave that state through another relayer, most likely the pipeline.
 */
export function otherRelayerCheck(id: bigint, status: number, want: number = Status.Pending): string | undefined {
  if (status === want) return undefined;
  return (
    `withdrawal ${id} is ${statusName(status)}, not ${statusName(want)}: another relayer (the pipeline, started with ` +
    `DEVNET_PIPELINE?) acted on #${id}. The Scenarios screen needs a chain-only devnet: run scripts/devnet.sh with ` +
    `DEVNET_PIPELINE unset.`
  );
}

async function expectState(dn: Devnet, id: bigint, want: number = Status.Pending): Promise<void> {
  const why = otherRelayerCheck(id, (await withdrawal(dn, id)).status, want);
  if (why) throw new Error(why);
}

async function post(dn: Devnet, log: Log, token: Address, symbol: string, decimals: number, amount: bigint, recipient: Address, l2: Hex) {
  const { id, tx } = await dn.requestWithdrawal(token, amount, recipient, l2);
  log(stepOf(`Operator posts withdrawal ${id}: ${formatAmount(amount, decimals)} ${symbol} to ${recipient}`, tx));
  const w = await withdrawal(dn, id);
  log(stepOf(`Gate computed its features at queue time: ${featuresText(w.features)}`));
  return { id, tx };
}

async function mockVerdictStep(dn: Devnet, log: Log, id: bigint, v: number): Promise<TxResult> {
  const word = v === Verdict.Clean ? 'CLEAN' : 'FLAG (Suspicious)';
  await expectState(dn, id);
  let r: Awaited<ReturnType<Devnet['mockVerdict']>>;
  try {
    r = await dn.mockVerdict(id, v);
  } catch (err) {
    // Another relayer may have submitted first, or re-armed MockVerifier between our two transactions.
    await expectState(dn, id);
    throw err;
  }
  const { setup, submit } = r;
  log(stepOf(`Mock stand-in for the prover: MockVerifier set to accept the gate's claim digest for (${id}, ${word})`, setup));
  log(stepOf(`submitVerdict(${id}, ${word}) accepted through route "mock": no proof was checked`, submit));
  return submit;
}

/** D1. Ordinary withdrawal: CLEAN, released at once (fast path). Inputs from fixtures/scenarios/D1.json. */
export async function runD1(dn: Devnet, log: Log): Promise<ScenarioResult> {
  const amount = BigInt(D1_W.amount);
  const { id } = await post(dn, log, dn.d.weth, 'mWETH', 18, amount, D1_W.recipient as Address, D1_W.l2_tx_hash as Hex);

  const hash = await dn.pub.readContract({ address: dn.d.gate, abi: sekishoGateAbi, functionName: 'requestHashOf', args: [id, Verdict.Clean] });
  if (hash === D1_W.request_hash.CLEAN) {
    log(stepOf(`Request hash for CLEAN equals fixtures/scenarios/D1.json (${hash})`));
  } else {
    log(stepOf(`Request hash for CLEAN differs from fixtures/scenarios/D1.json: the fixture assumes withdrawal 1 on a fresh devnet`));
  }

  const submit = await mockVerdictStep(dn, log, id, Verdict.Clean);
  const w = await withdrawal(dn, id);
  const path = releasePathOf(submit);
  const ok = w.status === Status.Released && path === 'fast';
  const summary = ok
    ? `Withdrawal ${id} released in the verdict transaction (path fast)`
    : `Withdrawal ${id} is ${statusName(w.status)}${lockReasonOf(submit) ? ` (lock reason ${lockReasonOf(submit)})` : ''}`;
  return { ok, ids: [id], summary };
}

/** D2. Drain: five forged withdrawals of 150 mWETH; each SUSPICIOUS and locked for 7 days. Inputs from D2.json. */
export async function runD2(dn: Devnet, log: Log): Promise<ScenarioResult> {
  const ids: bigint[] = [];
  let ok = true;
  for (const w of d2.withdrawals) {
    const { id } = await post(dn, log, dn.d.weth, 'mWETH', 18, BigInt(w.amount), w.recipient as Address, w.l2_tx_hash as Hex);
    ids.push(id);
    const submit = await mockVerdictStep(dn, log, id, Verdict.Suspicious);
    const reason = lockReasonOf(submit);
    const st = await withdrawal(dn, id);
    const good = st.status === Status.Locked && reason === 'suspicious';
    ok &&= good;
    log({ text: `Withdrawal ${id} is ${statusName(st.status)}${reason ? ` (reason ${reason})` : ''}`, ok: good });
  }
  const summary = ok
    ? `Withdrawals ${ids.join(', ')} locked for 7 days (reason suspicious). The council can cancel them on the Council screen`
    : `Not every withdrawal locked as expected: ${ids.join(', ')}`;
  return { ok, ids, summary };
}

/** D3. Bad proofs: each attempt is mined, refused by the gate, and changes no gate state. */
export async function runD3(dn: Devnet, log: Log): Promise<ScenarioResult> {
  const amount = 500_000_000_000_000_000n; // 0.5 mWETH
  const target = await post(dn, log, dn.d.weth, 'mWETH', 18, amount, '0xd300000000000000000000000000000000000001', keccak256(toBytes(`sekisho D3 target ${Date.now()}`)));
  const decoy = await post(dn, log, dn.d.weth, 'mWETH', 18, amount, '0xd300000000000000000000000000000000000002', keccak256(toBytes(`sekisho D3 decoy ${Date.now()}`)));
  const id = target.id;

  const w = await withdrawal(dn, id);
  const epoch = await dn.pub.readContract({ address: dn.d.config, abi: sekishoConfigAbi, functionName: 'epoch', args: [w.configEpoch] });
  const reqHash = (wid: bigint, v: number) =>
    dn.pub.readContract({ address: dn.d.gate, abi: sekishoGateAbi, functionName: 'requestHashOf', args: [wid, v] });
  const reqTokens = async (wid: bigint, v: number) =>
    (await dn.pub.readContract({ address: dn.d.gate, abi: sekishoGateAbi, functionName: 'requestOf', args: [wid, v] })).map(Number);

  const expected: Claim = { modelId: epoch.modelId, configHash: epoch.configHash, requestHash: await reqHash(id, Verdict.Clean), policy: epoch.policy };
  const expectedDigest = await dn.claimDigestOf(id, Verdict.Clean);
  if (claimDigest(expected) !== expectedDigest) throw new Error('claim digest computed in the browser differs from claimDigestOf');
  log(stepOf(`Expected claim for (${id}, CLEAN): digest ${expectedDigest}, computed by the gate and recomputed in the browser`));
  const targetTokens = await reqTokens(id, Verdict.Clean);

  const cases: { key: string; title: string; explanation: string; attempted: Claim | null; tokens?: number[] }[] = [
    {
      key: 'other-withdrawal',
      title: 'Proof for another withdrawal',
      explanation: `The stand-in proof binds withdrawal ${decoy.id}'s request. The withdrawal id sits in the request's domain separator, so the request hash differs.`,
      attempted: { ...expected, requestHash: await reqHash(decoy.id, Verdict.Clean) },
      tokens: await reqTokens(decoy.id, Verdict.Clean),
    },
    {
      key: 'wrong-model',
      title: 'Proof from a different model',
      explanation: 'The stand-in proof binds another model ID. The model ID is part of the claim, so the digest differs.',
      attempted: { ...expected, modelId: keccak256(toBytes('sekisho D3 demo: some other model')) },
    },
    {
      key: 'wrong-verdict',
      title: 'Proof of the other verdict',
      explanation: 'The stand-in proof binds the FLAG request, but the submission claims CLEAN. The verdict token sits at P inside the request.',
      attempted: { ...expected, requestHash: await reqHash(id, Verdict.Suspicious) },
      tokens: await reqTokens(id, Verdict.Suspicious),
    },
    {
      key: 'tampered-proof',
      title: 'Tampered proof',
      explanation:
        'Stand-in: MockVerifier is set to refuse every proof, as the real verifier refuses a changed proof. With route "mock" no proof bytes are checked, so this shows only that a refusal leaves the gate unchanged.',
      attempted: null,
    },
  ];

  const attempts: D3Attempt[] = [];
  for (const c of cases) {
    await expectState(dn, id);
    let attemptedDigest: Hex | null = null;
    if (c.attempted) {
      attemptedDigest = claimDigest(c.attempted);
      const setup = await dn.mockAccept(id, attemptedDigest);
      log(stepOf(`${c.title}: MockVerifier set to accept digest ${attemptedDigest} only`, setup));
    } else {
      const setup = await dn.mockRejectAll(id);
      log(stepOf(`${c.title}: MockVerifier set to refuse every proof`, setup));
    }
    const { tx, error } = await dn.attemptVerdict(id, Verdict.Clean);
    const refused = tx.status === 'reverted';
    log({
      text: `${c.title}: submitVerdict(${id}, CLEAN) ${refused ? `refused on chain with ${error?.name ?? 'a revert'}` : 'was ACCEPTED (unexpected)'}`,
      ok: refused,
      tx: tx.hash,
      gas: tx.gasUsed,
    });
    attempts.push({
      key: c.key,
      title: c.title,
      explanation: c.explanation,
      attempted: c.attempted,
      attemptedDigest,
      expected,
      expectedDigest,
      differingFields: c.attempted ? claimDiff(c.attempted, expected) : [],
      requestRegions: c.tokens ? diffRegions(targetTokens, c.tokens) : [],
      tx,
      error,
      refused,
    });
  }

  const after = await withdrawal(dn, id);
  const unchanged = after.status === Status.Pending && after.verdict === Verdict.None;
  log({ text: `Withdrawal ${id} after all attempts: ${statusName(after.status)}, no verdict: gate state unchanged`, ok: unchanged });
  const ok = unchanged && attempts.every((a) => a.refused);
  const summary = ok
    ? `All ${attempts.length} bad proofs refused on chain; withdrawal ${id} is still Pending with no verdict`
    : `D3 did not behave as expected for withdrawal ${id}`;
  return { ok, ids: [id, decoy.id], summary, attempts };
}

/** D4. Prover offline: no verdict; after GRACE anyone escalates and the withdrawal takes the 7-day path. */
export async function runD4(dn: Devnet, log: Log): Promise<ScenarioResult> {
  const amount = 2_000_000_000n; // 2,000 mUSDC
  const { id } = await post(dn, log, dn.d.usdc, 'mUSDC', 6, amount, '0xd400000000000000000000000000000000000004', keccak256(toBytes(`sekisho D4 ${Date.now()}`)));
  log(stepOf('Prover offline: no verdict is submitted'));
  const grace = await dn.pub.readContract({ address: dn.d.gate, abi: sekishoGateAbi, functionName: 'GRACE' });
  const w = await withdrawal(dn, id);
  const now = await dn.advanceTo(w.queuedAt + grace + 1n);
  log(stepOf(`Anvil clock moved past GRACE (${grace} s after queueing) with evm_increaseTime; chain time is now ${formatTimestamp(now)}`));
  await expectState(dn, id);
  const tx = await dn.escalate(id);
  const reason = lockReasonOf(tx);
  const after = await withdrawal(dn, id);
  const ok = after.status === Status.Locked && reason === 'timeout';
  log(stepOf(`escalate(${id}) by anyone (here Anvil account 0, standing in for the pipeline's keeper)`, tx));
  const summary = ok
    ? `Withdrawal ${id} locked until ${formatTimestamp(after.unlockAt)} (reason timeout): the 7-day path`
    : `Withdrawal ${id} is ${statusName(after.status)}`;
  return { ok, ids: [id], summary, lockedId: id };
}

/** D4, second part: skip the lock with evm_increaseTime and finalize. */
export async function continueD4(dn: Devnet, log: Log, id: bigint): Promise<ScenarioResult> {
  const w = await withdrawal(dn, id);
  const why = otherRelayerCheck(id, w.status, Status.Locked);
  if (why) throw new Error(why);
  const now = await dn.advanceTo(w.unlockAt);
  log(stepOf(`Anvil clock moved to the unlock time with evm_increaseTime; chain time is now ${formatTimestamp(now)}`));
  const tx = await dn.finalize(id);
  const path = releasePathOf(tx);
  const after = await withdrawal(dn, id);
  const ok = after.status === Status.Released && path === 'timelock';
  log(stepOf(`finalize(${id}) by anyone (here Anvil account 0)`, tx));
  const summary = ok ? `Withdrawal ${id} released after the lock (path timelock)` : `Withdrawal ${id} is ${statusName(after.status)}`;
  return { ok, ids: [id], summary, lockedId: undefined };
}

export const SCENARIOS: { id: ScenarioId; title: string; expected: string; run: (dn: Devnet, log: Log) => Promise<ScenarioResult> }[] = [
  { id: 'D1', title: d1.title, expected: 'CLEAN; released at once on the fast path', run: runD1 },
  { id: 'D2', title: 'Drain', expected: 'FLAG (Suspicious) on each; 7-day lock; the council can cancel', run: runD2 },
  { id: 'D3', title: 'Tampered proof, wrong model, or a proof for another withdrawal', expected: 'Refused on chain; no state change', run: runD3 },
  { id: 'D4', title: 'Prover offline', expected: 'Held; after GRACE, escalate moves it to the 7-day path', run: runD4 },
];

export const SCENARIO_TEXT: Record<ScenarioId, string> = {
  D1: d1.description,
  D2: d2.description,
  D3: 'A withdrawal gets four bad submissions: a proof for another withdrawal, a proof from another model, a proof of the other verdict, and a tampered proof. The gate must refuse each and keep its state.',
  D4: 'A withdrawal gets no verdict. After GRACE (1 hour by default), anyone calls escalate and it locks until 7 days after queueing. Anvil skips the wait with evm_increaseTime.',
};
