// The numbers the page shows about the token it draws (mock WETH): what the bridge holds and has taken in,
// what left by the fast path in the last 24 clock hours, and what an address holds. Read from the chain at
// the feed's block, and read again at every new block.
import { useEffect } from 'react';
import { useQuery } from '@tanstack/react-query';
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
  /** The balance of `holder`. */
  held?: bigint;
}

export function useNumbers(holder: Address | undefined): Numbers {
  const { cfg, pub } = useApp();
  const feed = useFeed();
  const d = cfg.deployment;
  const token = feed.tokens.find((t) => t.address.toLowerCase() === d.weth.toLowerCase());
  const { data } = useReadContracts({
    contracts: [
      { address: d.weth, abi: mockTokenAbi, functionName: 'balanceOf', args: [d.bridge] },
      { address: d.bridge, abi: mockRollupBridgeAbi, functionName: 'totalDeposited', args: [d.weth] },
      { address: d.gate, abi: sekishoGateAbi, functionName: 'fastOutflow24h', args: [d.weth] },
    ],
    blockNumber: feed.blockNumber,
    query: { enabled: feed.blockNumber !== undefined, placeholderData: (prev) => prev },
  });
  // Keyed by the holder, so one account's balance is never shown for another.
  const held = useQuery({
    queryKey: ['sekisho-held', cfg.net, d.chainId, d.weth, holder ?? ''],
    queryFn: () => pub.readContract({ address: d.weth, abi: mockTokenAbi, functionName: 'balanceOf', args: [holder!] }),
    enabled: holder !== undefined,
  });
  const { refetch } = held;
  useEffect(() => {
    if (holder !== undefined && feed.blockNumber !== undefined) void refetch();
  }, [refetch, holder, feed.blockNumber]);
  const at = (i: number) => data?.[i]?.result as bigint | undefined;
  return { token, vault: at(0), deposited: at(1), fastOutflow24h: at(2), held: holder ? held.data : undefined };
}
