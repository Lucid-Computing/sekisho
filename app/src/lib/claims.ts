// The claim a proof must bind. SPEC § 2.5.
import { encodeAbiParameters, keccak256, toBytes, type Hex } from 'viem';

export const CLAIM_TAG: Hex = keccak256(toBytes('sekisho.claim.v1'));

/** Deploy.s.sol's labelled placeholders, used on Anvil until the real commitment exists. */
export const PLACEHOLDER_MODEL_ID: Hex = keccak256(toBytes('sekisho.placeholder.model-id.anvil-only'));
export const PLACEHOLDER_CONFIG_HASH: Hex = keccak256(toBytes('sekisho.placeholder.config-hash.anvil-only'));

export interface Claim {
  modelId: Hex;
  configHash: Hex;
  requestHash: Hex;
  policy: number;
}

/** keccak256(abi.encode(keccak256("sekisho.claim.v1"), modelId, configHash, requestHash, policy)). */
export function claimDigest(c: Claim): Hex {
  return keccak256(
    encodeAbiParameters(
      [{ type: 'bytes32' }, { type: 'bytes32' }, { type: 'bytes32' }, { type: 'bytes32' }, { type: 'uint8' }],
      [CLAIM_TAG, c.modelId, c.configHash, c.requestHash, c.policy],
    ),
  );
}

export function isPlaceholderModelId(id: Hex): boolean {
  return id.toLowerCase() === PLACEHOLDER_MODEL_ID;
}

export function isPlaceholderConfigHash(h: Hex): boolean {
  return h.toLowerCase() === PLACEHOLDER_CONFIG_HASH;
}

export const CLAIM_FIELDS: readonly (keyof Claim)[] = ['modelId', 'configHash', 'requestHash', 'policy'];

/** Claim fields that differ between two claims. */
export function claimDiff(a: Claim, b: Claim): (keyof Claim)[] {
  return CLAIM_FIELDS.filter((k) => String(a[k]).toLowerCase() !== String(b[k]).toLowerCase());
}
