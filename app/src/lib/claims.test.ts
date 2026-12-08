import { describe, expect, it } from 'vitest';
import d1 from '@fixtures/scenarios/D1.json';
import { CLAIM_TAG, claimDiff, claimDigest, isPlaceholderModelId, PLACEHOLDER_CONFIG_HASH, PLACEHOLDER_MODEL_ID } from './claims';

describe('claim digest (SPEC § 2.5)', () => {
  it('matches a digest computed with cast for the D1 CLEAN request and the Anvil placeholders', () => {
    // Reference made on 2026-12-04 with Foundry's cast:
    //   cast keccak $(cast abi-encode "f(bytes32,bytes32,bytes32,bytes32,uint8)" \
    //     $(cast keccak sekisho.claim.v1) $(cast keccak sekisho.placeholder.model-id.anvil-only) \
    //     $(cast keccak sekisho.placeholder.config-hash.anvil-only) <D1 CLEAN request hash> 1)
    expect(CLAIM_TAG).toBe('0x30c77eb7131827b553c81f1c78bc9c4584e2e393d7ce32f226f69e138ae9acd7');
    expect(PLACEHOLDER_MODEL_ID).toBe('0x00a05c8eea9d81698f077491a6ca5f65f02103e25b57e93b37e9c31eb58305a7');
    expect(PLACEHOLDER_CONFIG_HASH).toBe('0xab9fa931dc7f9bab2142689f2d527a62ed3a985292f3491cfa44673794f37df0');
    const digest = claimDigest({
      modelId: PLACEHOLDER_MODEL_ID,
      configHash: PLACEHOLDER_CONFIG_HASH,
      requestHash: d1.withdrawals[0].request_hash.CLEAN as `0x${string}`,
      policy: 1,
    });
    expect(digest).toBe('0xa99cf4f6fca578a1cae8d70310e89b584190cb471bc3167722342a215d69d6a8');
  });

  it('changes with every field and names the fields that differ', () => {
    const base = {
      modelId: PLACEHOLDER_MODEL_ID,
      configHash: PLACEHOLDER_CONFIG_HASH,
      requestHash: d1.withdrawals[0].request_hash.CLEAN as `0x${string}`,
      policy: 1,
    };
    const variants = [
      { ...base, modelId: PLACEHOLDER_CONFIG_HASH },
      { ...base, configHash: PLACEHOLDER_MODEL_ID },
      { ...base, requestHash: d1.withdrawals[0].request_hash.SUSPICIOUS as `0x${string}` },
      { ...base, policy: 2 },
    ];
    const digests = new Set([base, ...variants].map(claimDigest));
    expect(digests.size).toBe(5);
    expect(variants.map((v) => claimDiff(v, base))).toEqual([['modelId'], ['configHash'], ['requestHash'], ['policy']]);
    expect(isPlaceholderModelId(PLACEHOLDER_MODEL_ID.toUpperCase().replace('0X', '0x') as `0x${string}`)).toBe(true);
  });
});
