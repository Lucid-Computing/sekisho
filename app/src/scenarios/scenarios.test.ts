import { describe, expect, it } from 'vitest';
import { Status } from '../lib/format';
import { otherRelayerCheck } from './scenarios';

describe('scenarios assume they are the only relayer', () => {
  it('passes a withdrawal still in the expected state', () => {
    expect(otherRelayerCheck(1n, Status.Pending)).toBeUndefined();
    expect(otherRelayerCheck(9n, Status.Locked, Status.Locked)).toBeUndefined();
  });

  it('names the pipeline when another relayer moved the withdrawal', () => {
    const why = otherRelayerCheck(4n, Status.Released);
    expect(why).toMatch(/withdrawal 4 is Released, not Pending/);
    expect(why).toMatch(/another relayer .*DEVNET_PIPELINE/);
    expect(why).toMatch(/DEVNET_PIPELINE unset/);
    expect(otherRelayerCheck(9n, Status.Released, Status.Locked)).toMatch(/not Locked/);
  });
});
