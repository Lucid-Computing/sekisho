// Runtime config: the RPC URL and one or more stacks. A stack is a deployment JSON written by scripts/devnet.sh or
// scripts/testnet.sh (deployments/<name>.json), with the first block to scan and the transaction records beside it.
// The Vite dev and preview servers serve it at /sekisho-config.json (vite.config.ts), so a restarted devnet
// needs no rebuild. The app shows one stack at a time: ?stack=<name>, else the first.
import { getAddress, isAddress, isHex, type Address, type Hex } from 'viem';

export interface Deployment {
  chainId: number;
  weth: Address;
  usdc: Address;
  bridge: Address;
  config: Address;
  gate: Address;
  codec: Address;
  verifier: Address;
  /** bytes32 route label of the epoch-0 verifier, e.g. "mock". */
  verifierRoute: Hex;
  council: Address;
  operator: Address;
  templateHash: Hex;
}

/** One transaction of a recorded run (deployments/<name>.txs.json). */
export interface TxRecordEntry {
  step: string;
  tx: Hex;
  block: number;
  gasUsed: number;
  /** "ok" or "reverted" when the script recorded it. */
  status?: string;
}

export interface TxRecord {
  name: string;
  entries: TxRecordEntry[];
}

export interface RuntimeConfig {
  rpcUrl: string;
  /** The stack shown, and every stack the server offers. */
  stack: string;
  stacks: string[];
  deployment: Deployment;
  deploymentSource: string;
  /** First block to scan for the gate's events: the deployment's first transaction, or 0. */
  startBlock: bigint;
  /** Recorded runs on this stack's chain: the Runs page lists them, and the sandbox and the runs on record are read from them. */
  records: TxRecord[];
  /**
   * Which chain the app reads and writes: the stack's own chain over RPC ("live"), or a copy of the stack that
   * runs in the tab ("sandbox", src/sandbox). Sandbox transactions exist nowhere else.
   */
  net: 'live' | 'sandbox';
}

export class ConfigError extends Error {}

const ADDRESS_KEYS = ['weth', 'usdc', 'bridge', 'config', 'gate', 'codec', 'verifier', 'council', 'operator'] as const;

/** Check and normalise a deployment JSON. Throws ConfigError naming the first bad key. */
export function parseDeployment(raw: unknown): Deployment {
  if (typeof raw !== 'object' || raw === null) throw new ConfigError('deployment is not an object');
  const o = raw as Record<string, unknown>;
  const chainId = Number(o.chainId);
  if (!Number.isSafeInteger(chainId) || chainId <= 0) throw new ConfigError('deployment.chainId is not a chain id');
  const out: Partial<Deployment> = { chainId };
  for (const k of ADDRESS_KEYS) {
    const v = o[k];
    if (typeof v !== 'string' || !isAddress(v, { strict: false })) throw new ConfigError(`deployment.${k} is not an address`);
    out[k] = getAddress(v);
  }
  for (const k of ['verifierRoute', 'templateHash'] as const) {
    const v = o[k];
    if (typeof v !== 'string' || !isHex(v) || v.length !== 66) throw new ConfigError(`deployment.${k} is not a bytes32`);
    out[k] = v as Hex;
  }
  return out as Deployment;
}

/** The runtime config's startBlock: a non-negative integer, 0 when absent. */
export function parseStartBlock(raw: unknown): bigint {
  if (raw === undefined || raw === null) return 0n;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 0) throw new ConfigError('config.startBlock is not a block number');
  return BigInt(n);
}

/** Recorded runs. Entries without a transaction hash are dropped: a record lists what was mined. */
export function parseRecords(raw: unknown): TxRecord[] {
  if (!Array.isArray(raw)) return [];
  const out: TxRecord[] = [];
  for (const r of raw as { name?: unknown; entries?: unknown }[]) {
    if (typeof r?.name !== 'string' || !Array.isArray(r.entries)) continue;
    const entries: TxRecordEntry[] = [];
    for (const e of r.entries as Record<string, unknown>[]) {
      if (typeof e?.tx !== 'string' || !isHex(e.tx) || e.tx.length !== 66) continue;
      entries.push({
        step: String(e.step ?? ''),
        tx: e.tx,
        block: Number(e.block ?? 0),
        gasUsed: Number(e.gasUsed ?? 0),
        status: typeof e.status === 'string' ? e.status : undefined,
      });
    }
    out.push({ name: r.name, entries });
  }
  return out;
}

/** The stack to show: the one the address asks for if the server offers it, else the first. */
export function pickStack(names: readonly string[], wanted: string | null): string {
  if (names.length === 0) throw new ConfigError('config has no stack');
  return wanted !== null && names.includes(wanted) ? wanted : names[0];
}

/** Every stack the server offers, each as a runtime config, and the one the address asks for. */
export async function loadRuntimeConfigs(search: string = window.location.search): Promise<{ all: RuntimeConfig[]; picked: RuntimeConfig }> {
  const res = await fetch('/sekisho-config.json', { cache: 'no-store' });
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) throw new ConfigError(String(body.error ?? `config request failed: HTTP ${res.status}`));
  if (typeof body.rpcUrl !== 'string') throw new ConfigError('config has no rpcUrl');
  if (!Array.isArray(body.stacks)) throw new ConfigError('config has no stacks');
  const rpcUrl = body.rpcUrl;
  const stacks = body.stacks as Record<string, unknown>[];
  const names = stacks.map((s) => String(s.name ?? ''));
  const stack = pickStack(names, new URLSearchParams(search).get('stack'));
  const all = stacks.map(
    (chosen, i): RuntimeConfig => ({
      rpcUrl,
      stack: names[i],
      stacks: names,
      deployment: parseDeployment(chosen.deployment),
      deploymentSource: String(chosen.deploymentSource ?? ''),
      startBlock: parseStartBlock(chosen.startBlock),
      records: parseRecords(chosen.records),
      net: 'live',
    }),
  );
  return { all, picked: all[names.indexOf(stack)] };
}

export async function loadRuntimeConfig(search: string = window.location.search): Promise<RuntimeConfig> {
  return (await loadRuntimeConfigs(search)).picked;
}
