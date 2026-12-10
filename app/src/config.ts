// Runtime config: the RPC URL and the deployment JSON written by scripts/devnet.sh (deployments/<name>.json).
// The Vite dev and preview servers serve it at /sekisho-config.json (vite.config.ts), so a restarted devnet
// needs no rebuild.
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

export interface RuntimeConfig {
  rpcUrl: string;
  deployment: Deployment;
  deploymentSource: string;
  /** First block the event feed scans; the gate's deployment block on a public chain. */
  fromBlock: bigint;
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

export async function loadRuntimeConfig(): Promise<RuntimeConfig> {
  const res = await fetch('/sekisho-config.json', { cache: 'no-store' });
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) throw new ConfigError(String(body.error ?? `config request failed: HTTP ${res.status}`));
  if (typeof body.rpcUrl !== 'string') throw new ConfigError('config has no rpcUrl');
  const fromBlock = body.fromBlock ?? 0;
  if (!Number.isSafeInteger(fromBlock) || (fromBlock as number) < 0) throw new ConfigError('config fromBlock is not a block number');
  return {
    rpcUrl: body.rpcUrl,
    deployment: parseDeployment(body.deployment),
    deploymentSource: String(body.deploymentSource ?? ''),
    fromBlock: BigInt(fromBlock as number),
  };
}
