// Who sends on the sandbox chain. Nothing is signed there, so these are plain addresses: the demo wallet,
// and the stack's own operator and council as the public deployment names them.
import { custom, getAddress, type Address } from 'viem';
import type { Deployment } from '../config';
import type { Signer } from '../devnet/devnet';
import type { SandboxChain } from './chain';

/** The demo wallet: the recipient of the recorded ordinary withdrawal (fixtures/scenarios/sepolia/D1.json). No key exists for it. */
export const DEMO_WALLET: Address = getAddress('0xa11ce00000000000000000000000000000a11ce0');

export function sandboxSigner(chain: SandboxChain, d: Deployment, user: Address = DEMO_WALLET): Signer {
  const userAddr = getAddress(user);
  return {
    transport: custom(chain),
    account: (role) => (role === 'council' ? d.council : role === 'operator' ? d.operator : userAddr),
    advance: async (seconds) => chain.skip(seconds),
    revertOf: async (hash) => chain.transactions().find((t) => t.hash === hash)?.revert,
  };
}
