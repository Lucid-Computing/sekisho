// The numbers the page shows about the token it draws (mock WETH): what the bridge holds and has taken in,
// what left by the fast path in the last 24 clock hours, and what the active / user wallet holds.
// Read together at the feed's block so the stage animation never sees a stale balance.
import { useReadContracts } from 'wagmi';
import type { Address } from 'viem';
import { mockRollupBridgeAbi, mockTokenAbi, sekishoGateAbi } from '../generated/abis';
import { useApp } from './app';
import { useFeed, type TokenInfo } from './feed';

export interface Numbers {
  /** The token of the stage: mock WETH. */
  token?: TokenInfo;
  vault?: bigint;
  deposited?: bigint;
  fastOutflow24h?: bigint;
  /** Balance of the active wallet account. */
  held?: bigint;
  /** Balance of the user/withdrawer wallet drawn on the stage. */
  userHeld?: bigint;
}

export function useNumbers(holder: Address | undefined, userHolder?: Address | undefined): Numbers {
  const { cfg } = useApp();
  const feed = useFeed();
  const d = cfg.deployment;
  const token = feed.tokens.find((t) => t.address.toLowerCase() === d.weth.toLowerCase());
  const same = holder !== undefined && userHolder !== undefined && holder.toLowerCase() === userHolder.toLowerCase();
  const contracts = [
    { address: d.weth, abi: mockTokenAbi, functionName: 'balanceOf', args: [d.bridge] } as const,
    { address: d.bridge, abi: mockRollupBridgeAbi, functionName: 'totalDeposited', args: [d.weth] } as const,
    { address: d.gate, abi: sekishoGateAbi, functionName: 'fastOutflow24h', args: [d.weth] } as const,
    ...(holder ? [{ address: d.weth, abi: mockTokenAbi, functionName: 'balanceOf', args: [holder] } as const] : []),
    ...(userHolder && !same ? [{ address: d.weth, abi: mockTokenAbi, functionName: 'balanceOf', args: [userHolder] } as const] : []),
  ];
  const { data } = useReadContracts({
    contracts,
    blockNumber: feed.blockNumber,
    query: { enabled: feed.blockNumber !== undefined, placeholderData: (prev) => prev },
  });
  const at = (i: number) => data?.[i]?.result as bigint | undefined;
  const held = holder ? at(3) : undefined;
  const userHeld = !userHolder ? undefined : same ? held : at(holder ? 4 : 3);
  return { token, vault: at(0), deposited: at(1), fastOutflow24h: at(2), held, userHeld };
}
