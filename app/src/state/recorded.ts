// The model runs on record: the verdicts the public gates accepted with a proof. Nobody runs the model or a
// prover from this app. The word and the proof bytes are read from the calldata of the recorded verdict
// transactions on the public chain, and the claim each proof was accepted for from their Verdict events
// (or, when the RPC no longer serves the receipt, from the gate's claimDigestOf: see acceptedDigest).
import { useEffect, useState } from 'react';
import { decodeFunctionData, parseEventLogs, type Address, type Hex, type PublicClient } from 'viem';
import type { RuntimeConfig } from '../config';
import { sekishoGateAbi } from '../generated/abis';
import { useApp } from './app';

export interface RecordedRun {
  /** The record it comes from, e.g. "sepolia-D1". */
  stack: string;
  gate: Address;
  id: bigint;
  v: number;
  proof: Hex;
  /** The claim digest the gate verified the proof against. */
  digest: Hex;
  /** The verdict transaction on the public chain. */
  tx: Hex;
  /** Whether it is a run of the gate the app shows. */
  own: boolean;
}

const STEP = /^verdict (\d+) (CLEAN|SUSPICIOUS)$/;
const CACHE = new Map<string, Promise<RecordedRun[]>>();

/**
 * Read again when a read fails. A public RPC behind a load balancer answers some reads from a node that no
 * longer has an old receipt (it returns null), and the next read from one that has.
 */
async function again<T>(read: () => Promise<T>, tries = 8): Promise<T> {
  let last: unknown;
  for (let i = 0; i < tries; i++) {
    try {
      return await read();
    } catch (err) {
      last = err;
      await new Promise((r) => setTimeout(r, 150 * (i + 1)));
    }
  }
  throw last;
}

/**
 * The claim digest a recorded verdict was accepted for: the digest of its Verdict event. Some nodes of a
 * public RPC no longer hold an old receipt; then the digest is read from the same gate's claimDigestOf for
 * that withdrawal and verdict, which is what the gate computed when it emitted the event, and the record's
 * own status is taken for the transaction having succeeded. Undefined when the receipt says it did not.
 * Either way the run is only an offer: the gate in the sandbox verifies the proof itself and refuses what it
 * does not bind.
 */
async function acceptedDigest(live: PublicClient, gate: Address, hash: Hex, id: bigint, v: number): Promise<Hex | undefined> {
  try {
    const receipt = await again(() => live.getTransactionReceipt({ hash }), 2);
    if (receipt.status !== 'success') return undefined;
    return parseEventLogs({ abi: sekishoGateAbi, logs: receipt.logs, eventName: 'Verdict' })[0]?.args.digest;
  } catch {
    return again(() => live.readContract({ address: gate, abi: sekishoGateAbi, functionName: 'claimDigestOf', args: [id, v] }));
  }
}

export async function loadRecordedRuns(cfg: Pick<RuntimeConfig, 'records' | 'deployment'>, live: PublicClient): Promise<RecordedRun[]> {
  const out: RecordedRun[] = [];
  for (const record of cfg.records) {
    for (const e of record.entries) {
      if (!STEP.test(e.step) || e.status === 'reverted') continue;
      const tx = await again(() => live.getTransaction({ hash: e.tx }));
      if (!tx.to) continue;
      const call = decodeFunctionData({ abi: sekishoGateAbi, data: tx.input });
      if (call.functionName !== 'submitVerdict') continue;
      const [id, v, proof] = call.args as [bigint, number, Hex];
      const digest = await acceptedDigest(live, tx.to, e.tx, id, Number(v));
      if (!digest) continue;
      out.push({ stack: record.name, gate: tx.to, id, v: Number(v), proof, digest, tx: e.tx, own: tx.to.toLowerCase() === cfg.deployment.gate.toLowerCase() });
    }
  }
  return out;
}

export interface RecordedRuns {
  /** Every run on record for this chain; undefined while they load, and when the read failed. */
  runs?: RecordedRun[];
  /** The public chain could not be read. This is not "no run on record": nothing is known. */
  failed: boolean;
  /** Read again after a failure. */
  reload(): void;
}

export function useRecordedRuns(): RecordedRuns {
  const { cfg, live } = useApp();
  const key = `${cfg.deployment.chainId}:${cfg.deployment.gate}`;
  const [state, setState] = useState<{ key: string; runs?: RecordedRun[]; failed?: boolean }>();
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let stop = false;
    let p = CACHE.get(key);
    if (!p) {
      p = loadRecordedRuns(cfg, live);
      CACHE.set(key, p);
      p.catch(() => CACHE.delete(key));
    }
    p.then((runs) => !stop && setState({ key, runs })).catch(() => !stop && setState({ key, failed: true }));
    return () => {
      stop = true;
    };
  }, [cfg, live, key, attempt]);
  const mine = state?.key === key ? state : undefined;
  return {
    runs: mine?.runs,
    failed: mine?.failed === true,
    reload: () => {
      setState(undefined);
      setAttempt((n) => n + 1);
    },
  };
}

const DIGESTS = new Map<string, Hex>();

/**
 * The run on record for withdrawal `id` of the gate the app shows, if the gate asks for the very claim that run
 * proved. `match` is undefined while the gate's claim is read. `loading` stays true when the runs could not
 * be read (`failed`): then nothing is known, and nothing may be said about a run on record.
 */
export function useRunFor(id: bigint | undefined): { run?: RecordedRun; match?: boolean; others: RecordedRun[]; loading: boolean; failed: boolean; reload(): void } {
  const { cfg, pub } = useApp();
  const { runs, failed, reload } = useRecordedRuns();
  const run = id === undefined ? undefined : runs?.find((r) => r.own && r.id === id);
  const key = run ? `${cfg.net}:${run.gate}:${run.id}:${run.v}` : '';
  const [digest, setDigest] = useState<{ key: string; value: Hex }>();
  useEffect(() => {
    if (!run || DIGESTS.has(key)) return;
    let stop = false;
    pub
      .readContract({ address: cfg.deployment.gate, abi: sekishoGateAbi, functionName: 'claimDigestOf', args: [run.id, run.v] })
      .then((value) => {
        DIGESTS.set(key, value);
        if (!stop) setDigest({ key, value });
      })
      .catch(() => undefined);
    return () => {
      stop = true;
    };
  }, [pub, cfg.deployment.gate, run, key]);
  const mine = DIGESTS.get(key) ?? (digest?.key === key ? digest.value : undefined);
  return {
    run,
    match: run ? (mine === undefined ? undefined : mine.toLowerCase() === run.digest.toLowerCase()) : false,
    others: (runs ?? []).filter((r) => r !== run),
    loading: runs === undefined,
    failed,
    reload,
  };
}
