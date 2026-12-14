// Live withdrawal feed from the gate's events alone. Rescans new blocks as wagmi reports them.
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useBlockNumber } from 'wagmi';
import type { Address, Hex } from 'viem';
import { inferenceVerifierAbi, mockRollupBridgeAbi, mockTokenAbi, sekishoConfigAbi, sekishoGateAbi } from '../generated/abis';
import { applyGateLogs, txHashesOf, type GateLog, type WithdrawalRow } from '../lib/feed';
import { bytes32ToLabel } from '../lib/format';
import { useApp } from './app';
import { ANVIL_CHAIN_ID } from '../devnet/accounts';

/** Blocks the feed stays behind the RPC's head on a public chain (see scanOnce). */
const SCAN_LAG = 2n;

export interface TokenInfo {
  index: number;
  address: Address;
  symbol: string;
  decimals: number;
}

export interface GateParams {
  grace: bigint;
  lock: bigint;
  fastCapBps: number;
  council: Address;
  currentEpoch: bigint;
  /** Route label of the current epoch's verifier. */
  currentRoute: string;
}

export interface Feed {
  rows: WithdrawalRow[];
  byId: ReadonlyMap<bigint, WithdrawalRow>;
  gas: ReadonlyMap<Hex, bigint>;
  blockNumber?: bigint;
  chainTime?: bigint;
  params?: GateParams;
  tokens: TokenInfo[];
  token(address: Address): TokenInfo | undefined;
  error?: string;
  /** Rescan now (after a write). */
  refresh(): Promise<void>;
}

const FeedContext = createContext<Feed | null>(null);

export function useFeed(): Feed {
  const f = useContext(FeedContext);
  if (!f) throw new Error('FeedContext missing');
  return f;
}

interface ScanState {
  last: bigint; // last scanned block, -1n before the first scan
  rows: Map<bigint, WithdrawalRow>;
  gas: Map<Hex, bigint>;
  blockTime: Map<bigint, bigint>;
}

export function FeedProvider({ children }: { children: ReactNode }) {
  const { cfg, pub } = useApp();
  const d = cfg.deployment;
  const { data: watchedBlock } = useBlockNumber({ watch: true });
  const scanRef = useRef<ScanState>({ last: cfg.startBlock - 1n, rows: new Map(), gas: new Map(), blockTime: new Map() });
  const running = useRef<Promise<void> | null>(null);
  const again = useRef(false);
  const [snapshot, setSnapshot] = useState<{ rows: Map<bigint, WithdrawalRow>; gas: Map<Hex, bigint>; blockNumber?: bigint; chainTime?: bigint }>({
    rows: new Map(),
    gas: new Map(),
  });
  const [params, setParams] = useState<GateParams>();
  const [tokens, setTokens] = useState<TokenInfo[]>([]);
  const [error, setError] = useState<string>();
  // Bumped when the chain restarts under the app (a new devnet on the same RPC URL).
  const [generation, setGeneration] = useState(0);

  const scanOnce = useCallback(async () => {
    let s = scanRef.current;
    const head = await pub.getBlockNumber({ cacheTime: 0 });
    // A public RPC behind a load balancer can report a head that another of its nodes has not reached yet,
    // and then refuses eth_getLogs up to it. Off Anvil, read SCAN_LAG blocks behind the head.
    const lag = d.chainId === ANVIL_CHAIN_ID || cfg.net === 'sandbox' ? 0n : SCAN_LAG;
    const latest = head > lag ? head - lag : 0n;
    if (latest < s.last) {
      // The chain restarted (a new devnet on the same RPC): start over.
      s = { last: cfg.startBlock - 1n, rows: new Map(), gas: new Map(), blockTime: new Map() };
      scanRef.current = s;
      setGeneration((g) => g + 1);
    }
    let rows = s.rows;
    if (latest > s.last) {
      const logs = await pub.getContractEvents({ address: d.gate, abi: sekishoGateAbi, fromBlock: s.last + 1n, toBlock: latest });
      rows = applyGateLogs(s.rows, logs as unknown as GateLog[]);
    }
    const blocks = new Set<bigint>([latest]);
    for (const r of rows.values()) for (const tx of [r.queued, r.verdict?.tx, r.lock?.tx, r.release?.tx, r.cancel?.tx]) if (tx) blocks.add(tx.blockNumber);
    await Promise.all(
      [...blocks]
        .filter((b) => b === latest || !s.blockTime.has(b))
        .map(async (b) => s.blockTime.set(b, (await pub.getBlock({ blockNumber: b })).timestamp)),
    );
    for (const [id, r] of rows) {
      if (r.queuedAt === undefined) rows.set(id, { ...r, queuedAt: s.blockTime.get(r.queued.blockNumber) });
    }
    const missing = [...rows.values()].flatMap(txHashesOf).filter((h) => !s.gas.has(h));
    await Promise.all(
      [...new Set(missing)].map(async (h) => {
        try {
          s.gas.set(h, (await pub.getTransactionReceipt({ hash: h })).gasUsed);
        } catch {
          // Some nodes of a public RPC no longer hold an old receipt. The gas is a detail: the feed goes on
          // without it and asks again at the next scan.
        }
      }),
    );
    s.rows = rows;
    s.last = latest;
    setSnapshot({ rows: new Map(rows), gas: new Map(s.gas), blockNumber: latest, chainTime: s.blockTime.get(latest) });
    setError(undefined);
  }, [pub, d.gate, d.chainId, cfg.startBlock, cfg.net]);

  const refresh = useCallback(async () => {
    if (running.current) {
      again.current = true;
      return running.current;
    }
    const run = (async () => {
      do {
        again.current = false;
        try {
          await scanOnce();
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err));
        }
      } while (again.current);
    })();
    running.current = run;
    try {
      await run;
    } finally {
      running.current = null;
    }
  }, [scanOnce]);

  useEffect(() => {
    void refresh();
  }, [watchedBlock, refresh]);

  // Static reads: gate parameters, the current epoch's route, the bridge's tokens. Reread after a chain restart.
  useEffect(() => {
    let stop = false;
    (async () => {
      const gate = { address: d.gate, abi: sekishoGateAbi } as const;
      const [grace, lock, fastCapBps, council, currentEpoch] = await Promise.all([
        pub.readContract({ ...gate, functionName: 'GRACE' }),
        pub.readContract({ ...gate, functionName: 'LOCK' }),
        pub.readContract({ ...gate, functionName: 'FAST_CAP_BPS' }),
        pub.readContract({ ...gate, functionName: 'council' }),
        pub.readContract({ address: d.config, abi: sekishoConfigAbi, functionName: 'currentEpoch' }),
      ]);
      const epoch = await pub.readContract({ address: d.config, abi: sekishoConfigAbi, functionName: 'epoch', args: [currentEpoch] });
      const route = await pub.readContract({ address: epoch.verifier, abi: inferenceVerifierAbi, functionName: 'route' });
      const count = await pub.readContract({ address: d.bridge, abi: mockRollupBridgeAbi, functionName: 'tokenCount' });
      const list: TokenInfo[] = [];
      for (let i = 0n; i < count; i++) {
        const address = await pub.readContract({ address: d.bridge, abi: mockRollupBridgeAbi, functionName: 'tokenAt', args: [i] });
        const [symbol, decimals] = await Promise.all([
          pub.readContract({ address, abi: mockTokenAbi, functionName: 'symbol' }),
          pub.readContract({ address, abi: mockTokenAbi, functionName: 'decimals' }),
        ]);
        list.push({ index: Number(i), address, symbol, decimals });
      }
      if (stop) return;
      setParams({ grace, lock, fastCapBps: Number(fastCapBps), council, currentEpoch, currentRoute: bytes32ToLabel(route) });
      setTokens(list);
    })().catch((err) => !stop && setError(err instanceof Error ? err.message : String(err)));
    return () => {
      stop = true;
    };
  }, [pub, d.gate, d.config, d.bridge, generation]);

  const value = useMemo<Feed>(() => {
    const rows = [...snapshot.rows.values()].sort((a, b) => (a.id < b.id ? 1 : -1));
    const byAddr = new Map(tokens.map((t) => [t.address.toLowerCase(), t]));
    return {
      rows,
      byId: snapshot.rows,
      gas: snapshot.gas,
      blockNumber: snapshot.blockNumber,
      chainTime: snapshot.chainTime,
      params,
      tokens,
      token: (a: Address) => byAddr.get(a.toLowerCase()),
      error,
      refresh,
    };
  }, [snapshot, params, tokens, error, refresh]);

  return <FeedContext.Provider value={value}>{children}</FeedContext.Provider>;
}
