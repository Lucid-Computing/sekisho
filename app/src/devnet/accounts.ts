// Anvil's well-known default accounts, as in scripts/devnet.sh. These keys are public test keys printed by
// every Anvil; they hold value only on a local devnet. The app uses them only when the chain id is 31337.
// Account 0 is the connected wallet; it also relays verdicts and calls escalate and finalize. Account 1 is the
// council, account 2 the bridge's operator. (Account 3, the depositor, is used by scripts/devnet.sh only.)
import { privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts';

export const ANVIL_CHAIN_ID = 31337;

export type DevRole = 'deployer' | 'council' | 'operator';

const KEYS: Record<DevRole, `0x${string}`> = {
  deployer: '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80', // account 0
  council: '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d', // account 1
  operator: '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a', // account 2
};

export function devAccount(role: DevRole, chainId: number): PrivateKeyAccount {
  if (chainId !== ANVIL_CHAIN_ID) throw new Error(`dev accounts are for Anvil (31337) only, not chain ${chainId}`);
  return privateKeyToAccount(KEYS[role]);
}
