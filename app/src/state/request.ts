// One withdrawal's request, read from the gate: the T token ids for a verdict, their hash, the claim digest,
// and the epoch the withdrawal was queued under. The details page reads it whole; the chat reads the tokens alone.
import { useEffect, useState } from 'react';
import type { Address, Hex } from 'viem';
import { inferenceVerifierAbi, sekishoConfigAbi, sekishoGateAbi } from '../generated/abis';
import { bytes32ToLabel } from '../lib/format';
import type { Features } from '../lib/feed';
import { useApp } from './app';

export interface EpochView {
  modelId: Hex;
  configHash: Hex;
  policy: number;
  codec: Address;
  templateHash: Hex;
  verifier: Address;
}

export interface LoadedRequest {
  id: bigint;
  v: number;
  tokens: number[];
  requestHash: Hex;
  claimDigest: Hex;
  epoch: EpochView;
  epochRoute: string;
  features: Features;
}

/** `key` changes when the withdrawal's state does, so the request is read again. */
export function useRequest(id: bigint | undefined, v: number, key: string): { data?: LoadedRequest; error?: string } {
  const { cfg, pub } = useApp();
  const d = cfg.deployment;
  const [data, setData] = useState<LoadedRequest>();
  const [error, setError] = useState<string>();
  useEffect(() => {
    if (id === undefined) return;
    let stop = false;
    (async () => {
      const gate = { address: d.gate, abi: sekishoGateAbi } as const;
      const w = await pub.readContract({ ...gate, functionName: 'getWithdrawal', args: [id] });
      const [tokens, requestHash, digest, epoch] = await Promise.all([
        pub.readContract({ ...gate, functionName: 'requestOf', args: [id, v] }),
        pub.readContract({ ...gate, functionName: 'requestHashOf', args: [id, v] }),
        pub.readContract({ ...gate, functionName: 'claimDigestOf', args: [id, v] }),
        pub.readContract({ address: d.config, abi: sekishoConfigAbi, functionName: 'epoch', args: [w.configEpoch] }),
      ]);
      const route = await pub.readContract({ address: epoch.verifier, abi: inferenceVerifierAbi, functionName: 'route' });
      if (stop) return;
      setData({
        id,
        v,
        tokens: tokens.map(Number),
        requestHash,
        claimDigest: digest,
        epoch: epoch as EpochView,
        epochRoute: bytes32ToLabel(route),
        features: {
          tokenIndex: Number(w.features.tokenIndex),
          amountBps: Number(w.features.amountBps),
          outflow1hBps: Number(w.features.outflow1hBps),
          outflow24hBps: Number(w.features.outflow24hBps),
          count1h: Number(w.features.count1h),
          newRecipient: w.features.newRecipient,
        },
      });
      setError(undefined);
    })().catch((err) => !stop && setError(err instanceof Error ? err.message : String(err)));
    return () => {
      stop = true;
    };
  }, [id, v, key, pub, d.gate, d.config]);
  return { data: data && data.id === id && data.v === v ? data : undefined, error };
}

const TOKENS = new Map<string, number[]>();

/** The T token ids of one withdrawal's request for a verdict. They never change, so they are read once. */
export function useRequestTokens(id: bigint | undefined, v: number): number[] | undefined {
  const { cfg, pub } = useApp();
  const gate = cfg.deployment.gate;
  const key = `${cfg.deployment.chainId}:${gate}:${id}:${v}`;
  const [, setLoaded] = useState(0);
  useEffect(() => {
    if (id === undefined || TOKENS.has(key)) return;
    let stop = false;
    pub
      .readContract({ address: gate, abi: sekishoGateAbi, functionName: 'requestOf', args: [id, v] })
      .then((tokens) => {
        TOKENS.set(key, tokens.map(Number));
        if (!stop) setLoaded((n) => n + 1);
      })
      .catch(() => undefined);
    return () => {
      stop = true;
    };
  }, [key, pub, gate, id, v]);
  return id === undefined ? undefined : TOKENS.get(key);
}
