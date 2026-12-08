// Anvil's well-known default accounts, as in scripts/devnet.sh. These keys are public test keys printed by
// every Anvil; they hold value only on a local devnet. The app uses them only when the chain id is 31337.
import { privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts';

export const ANVIL_CHAIN_ID = 31337;

export type DevRole = 'deployer' | 'council' | 'operator' | 'depositor';

const KEYS: Record<DevRole, `0x${string}`> = {
  deployer: '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80', // account 0
  council: '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d', // account 1
  operator: '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a', // account 2
  depositor: '0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6', // account 3
};

export const ROLE_LABELS: Record<DevRole, string> = {
  deployer: 'Anvil account 0 (deployer; relays verdicts and calls escalate and finalize)',
  council: 'Anvil account 1 (council)',
  operator: 'Anvil account 2 (bridge operator)',
  depositor: 'Anvil account 3 (depositor)',
};

export function devAccount(role: DevRole, chainId: number): PrivateKeyAccount {
  if (chainId !== ANVIL_CHAIN_ID) throw new Error(`dev accounts are for Anvil (31337) only, not chain ${chainId}`);
  return privateKeyToAccount(KEYS[role]);
}
