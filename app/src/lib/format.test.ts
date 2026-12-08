import { describe, expect, it } from 'vitest';
import { stringToHex } from 'viem';
import {
  bytes32ToLabel,
  formatAmount,
  formatBps,
  formatDuration,
  formatGas,
  formatTimestamp,
  promptWord,
  proofStatus,
  routeInfo,
  shortHex,
  Status,
  statusName,
  timerOf,
  timerText,
  verdictName,
  verdictSourceText,
  verdictWordText,
} from './format';

describe('labels', () => {
  it('reads bytes32 labels from the gate events', () => {
    expect(bytes32ToLabel(stringToHex('mock', { size: 32 }))).toBe('mock');
    expect(bytes32ToLabel(stringToHex('suspicious', { size: 32 }))).toBe('suspicious');
    expect(bytes32ToLabel('0x6d6f636b00000000000000000000000000000000000000000000000000000000')).toBe('mock');
    expect(bytes32ToLabel(`0x${'00'.repeat(32)}`)).toBe('');
  });

  it('names statuses and verdicts, with FLAG as the prompt word for Suspicious', () => {
    expect(statusName(Status.Locked)).toBe('Locked');
    expect(statusName(9)).toBe('unknown(9)');
    expect(verdictName(2)).toBe('Suspicious');
    expect(promptWord(1)).toBe('CLEAN');
    expect(promptWord(2)).toBe('FLAG');
    expect(promptWord(0)).toBe('');
  });

  it('never calls a mock verdict verified by proof', () => {
    expect(routeInfo('mock').proofChecked).toBe(false);
    expect(verdictSourceText('mock')).not.toMatch(/verified by proof/);
    expect(routeInfo('').proofChecked).toBe(false);
    expect(routeInfo('something-else').proofChecked).toBe(false);
    expect(routeInfo('sp1-groth16').proofChecked).toBe(true);
    expect(verdictSourceText('sp1-groth16')).toMatch(/verified by proof/);
  });

  it('calls nothing verified before a verdict exists, even on a proof-checking epoch', () => {
    expect(proofStatus(undefined)).toBe('no-verdict');
    expect(proofStatus('mock')).toBe('not-checked');
    expect(proofStatus('')).toBe('not-checked');
    expect(proofStatus('sp1-groth16')).toBe('verified');
  });

  it('credits the model with a verdict word only where a proof was checked', () => {
    expect(verdictWordText(1, 'sp1-groth16')).toBe("the model's word: CLEAN");
    expect(verdictWordText(1, 'mock')).not.toMatch(/model's word/);
    expect(verdictWordText(1, 'mock')).toMatch(/prompt word: CLEAN; chosen by the mock stand-in, no model ran/);
    expect(verdictWordText(2, 'mock')).toMatch(/prompt word: FLAG/);
    expect(verdictWordText(2, 'other')).not.toMatch(/model's word/);
  });
});

describe('numbers', () => {
  it('formats basis points, with the clamp', () => {
    expect(formatBps(15)).toBe('0.15%');
    expect(formatBps(1500)).toBe('15.00%');
    expect(formatBps(0)).toBe('0.00%');
    expect(formatBps(99_999)).toBe('999.99% (clamped)');
  });

  it('formats token amounts with decimals and thousands separators', () => {
    expect(formatAmount(1_500_000_000_000_000_000n, 18)).toBe('1.5');
    expect(formatAmount(2_500_000_000_000n, 6)).toBe('2,500,000');
    expect(formatAmount(1n, 18)).toBe('0');
    expect(formatAmount(1n, 18, 18)).toBe('0.000000000000000001');
    expect(formatGas(123456n)).toBe('123,456');
    expect(formatGas(undefined)).toBe('');
  });

  it('formats durations and times', () => {
    expect(formatDuration(0)).toBe('0s');
    expect(formatDuration(59)).toBe('59s');
    expect(formatDuration(3_599)).toBe('59m 59s');
    expect(formatDuration(3_600n)).toBe('1h 0m 0s');
    expect(formatDuration(7 * 86_400 - 60)).toBe('6d 23h 59m');
    expect(formatDuration(-5)).toBe('0s');
    expect(formatTimestamp(1796126400)).toBe('2026-12-01 12:00:00 UTC');
  });

  it('shortens hashes', () => {
    expect(shortHex('0x0165878A594ca255338adfa4d48449f69242Eb8F', 4)).toBe('0x0165...Eb8F');
    expect(shortHex('0x1234')).toBe('0x1234');
  });
});

describe('timers (SPEC § 2.2)', () => {
  const grace = 3_600n;
  it('counts down GRACE for a pending withdrawal; escalate only after it', () => {
    expect(timerOf(Status.Pending, 1_000n, undefined, grace, 1_000n)).toMatchObject({ kind: 'grace', left: 3_600, passed: false });
    // A verdict is still accepted at exactly queuedAt + GRACE.
    expect(timerOf(Status.Pending, 1_000n, undefined, grace, 4_600n).passed).toBe(false);
    const after = timerOf(Status.Pending, 1_000n, undefined, grace, 4_601n);
    expect(after.passed).toBe(true);
    expect(timerText(after)).toBe('grace over: escalate');
  });

  it('counts down to unlockAt for a locked withdrawal; finalize at unlockAt', () => {
    const t = timerOf(Status.Locked, 1_000n, 10_000n, grace, 9_000n);
    expect(timerText(t)).toBe('unlock in 16m 40s');
    expect(timerOf(Status.Locked, 1_000n, 10_000n, grace, 10_000n).passed).toBe(true);
  });

  it('shows no timer for released or cancelled withdrawals', () => {
    expect(timerOf(Status.Released, 1n, undefined, grace, 5n).kind).toBe('none');
    expect(timerText(timerOf(Status.Cancelled, 1n, 2n, grace, 5n))).toBe('');
  });
});
