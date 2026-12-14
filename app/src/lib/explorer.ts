// Block explorer links and chain names, for the chains the demo runs on. Anvil has no explorer.
const EXPLORERS: Record<number, string> = {
  1: 'https://etherscan.io',
  11155111: 'https://sepolia.etherscan.io',
};

const NAMES: Record<number, string> = {
  1: 'Mainnet',
  31337: 'Anvil devnet',
  11155111: 'Sepolia',
};

export function chainName(chainId: number): string {
  return NAMES[chainId] ?? `Chain ${chainId}`;
}

/** The explorer page of a transaction, an address or a block; undefined on a chain without a known explorer. */
export function explorerUrl(chainId: number, kind: 'tx' | 'address' | 'block', value: string): string | undefined {
  const base = EXPLORERS[chainId];
  return base ? `${base}/${kind}/${value}` : undefined;
}

/** The host of an RPC URL, without its path or query: a key in the URL never reaches the screen. */
export function rpcHost(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return 'the configured RPC';
  }
}
