import { describe, expect, it } from 'vitest';
import { allowedOf, chatOf, currentOf, footOf, outcomeOf, stepOf, verifiedByProof, type FlowIn, type FootIn, type Row } from './flow';
import { Status, Verdict } from './format';

const TX = { hash: '0x01' as const, blockNumber: 1n };
const pending: Row = { status: Status.Pending };
const released: Row = { status: Status.Released, verdict: { v: Verdict.Clean, route: 'sp1-groth16', digest: '0x02', tx: TX }, release: { path: 'fast', tx: TX } };
const held: Row = { status: Status.Locked, verdict: { v: Verdict.Suspicious, route: 'sp1-groth16', digest: '0x02', tx: TX }, lock: { unlockAt: 700_000n, reason: 'suspicious', tx: TX } };
const timedOut: Row = { status: Status.Locked, lock: { unlockAt: 700_000n, reason: 'timeout', tx: TX } };
const cancelled: Row = { status: Status.Cancelled, lock: held.lock, cancel: { tx: TX } };

const flow = (over: Partial<FlowIn> = {}): FlowIn => ({ row: pending, replay: {}, mode: 'record', graceOver: false, ...over });
const foot = (over: Partial<FootIn> = {}): FootIn => ({ ...flow(), canSend: true, canSandbox: true, connected: true, formOk: true, busy: false, graceLeft: 3_000, ...over });

describe('stepOf', () => {
  it('is the form when the widget has no withdrawal', () => {
    expect(stepOf(flow({ row: undefined }))).toBe(1);
  });
  it('follows the replay of a run on record: chat, then proof', () => {
    expect(stepOf(flow())).toBe(2);
    expect(stepOf(flow({ replay: { sent: true } }))).toBe(2);
    expect(stepOf(flow({ replay: { sent: true, word: Verdict.Clean } }))).toBe(2);
    expect(stepOf(flow({ replay: { sent: true, word: Verdict.Clean, proving: true } }))).toBe(3);
    expect(stepOf(flow({ replay: { word: Verdict.Suspicious, proved: true } }))).toBe(3);
  });
  it('stays at the chat when no reply is on record, whatever an old replay holds', () => {
    expect(stepOf(flow({ mode: 'none', replay: { sent: true } }))).toBe(2);
    expect(stepOf(flow({ mode: 'none', replay: { sent: true, word: Verdict.Clean, proved: true } }))).toBe(2);
    expect(stepOf(flow({ mode: 'loading', replay: { word: Verdict.Clean, proved: true } }))).toBe(2);
  });
  it('goes to the proof step on the mock route as soon as the stand-in has a word', () => {
    expect(stepOf(flow({ mode: 'mock' }))).toBe(2);
    expect(stepOf(flow({ mode: 'mock', replay: { word: Verdict.Suspicious } }))).toBe(3);
  });
  it('is the gate while the verdict is sent, after a refusal, and for every state the chain has settled', () => {
    expect(stepOf(flow({ replay: { word: Verdict.Clean, proved: true }, gate: 'sending' }))).toBe(4);
    expect(stepOf(flow({ replay: { word: Verdict.Clean, proved: true }, gate: 'refused' }))).toBe(4);
    for (const row of [released, held, timedOut, cancelled]) expect(stepOf(flow({ row, replay: {} }))).toBe(4);
  });
  it('lands on the same step after a reload: the chain and the replay are all it reads', () => {
    // After a reload the transaction in flight is gone; the settled row alone says step 4.
    expect(stepOf(flow({ row: held, replay: { sent: true, word: Verdict.Suspicious, proved: true } }))).toBe(4);
    expect(stepOf(flow({ row: pending, replay: { sent: true, word: Verdict.Suspicious, proved: true } }))).toBe(3);
  });
});

describe('chatOf', () => {
  it('names what the chat shows', () => {
    expect(chatOf({ mode: 'record', replay: {} })).toBe('compose');
    expect(chatOf({ mode: 'record', replay: { sent: true } })).toBe('thinking');
    expect(chatOf({ mode: 'record', replay: { sent: true, word: Verdict.Clean } })).toBe('answered');
    // A word replayed from the details page counts as sent.
    expect(chatOf({ mode: 'record', replay: { word: Verdict.Clean } })).toBe('answered');
    expect(chatOf({ mode: 'none', replay: {} })).toBe('compose');
    expect(chatOf({ mode: 'none', replay: { sent: true } })).toBe('silent');
    expect(chatOf({ mode: 'none', replay: { sent: true, word: Verdict.Clean } })).toBe('silent');
    expect(chatOf({ mode: 'loading', replay: { sent: true } })).toBe('loading');
    expect(chatOf({ mode: 'mock', replay: {} })).toBe('standin');
  });
});

describe('footOf', () => {
  it('asks for a wallet, then for the request', () => {
    expect(footOf(foot({ row: undefined, connected: false }))).toEqual({ label: 'Connect wallet', action: 'connect', disabled: false });
    expect(footOf(foot({ row: undefined }))).toEqual({ label: 'Request withdrawal', action: 'request', disabled: false });
    expect(footOf(foot({ row: undefined, formOk: false }))?.disabled).toBe(true);
    expect(footOf(foot({ row: undefined, busy: true }))?.disabled).toBe(true);
  });
  it('offers the sandbox on a public chain, and sends nothing', () => {
    expect(footOf(foot({ row: undefined, canSend: false, connected: false }))).toEqual({ label: 'Open the sandbox', action: 'sandbox', disabled: false });
    expect(footOf(foot({ row: undefined, canSend: false, canSandbox: false, connected: false }))).toEqual({ label: 'Read only', action: 'sandbox', disabled: true });
  });
  it('leaves the chat to its send arrow, then proves the reply', () => {
    expect(footOf(foot())).toBeNull();
    expect(footOf(foot({ replay: { sent: true } }))).toEqual({ label: 'Prove this reply', action: 'prove', disabled: true });
    expect(footOf(foot({ replay: { sent: true, word: Verdict.Clean } }))).toEqual({ label: 'Prove this reply', action: 'prove', disabled: false });
  });
  it('holds Escalate with its countdown when no reply is on record', () => {
    expect(footOf(foot({ mode: 'none' }))).toBeNull();
    expect(footOf(foot({ mode: 'none', replay: { sent: true } }))).toEqual({ label: 'Escalate', action: 'escalate', disabled: true, wait: 3_000 });
    expect(footOf(foot({ mode: 'none', replay: { sent: true }, graceOver: true, graceLeft: 0 }))).toEqual({ label: 'Escalate', action: 'escalate', disabled: false });
  });
  it('names the verdict transaction after the word', () => {
    expect(footOf(foot({ replay: { word: Verdict.Clean, proving: true } }))).toEqual({ label: 'Withdraw', action: 'submit', disabled: true });
    expect(footOf(foot({ replay: { word: Verdict.Clean, proved: true } }))).toEqual({ label: 'Withdraw', action: 'submit', disabled: false });
    expect(footOf(foot({ replay: { word: Verdict.Suspicious, proved: true } }))).toEqual({ label: 'Submit to gate', action: 'submit', disabled: false });
    expect(footOf(foot({ mode: 'mock', replay: { word: Verdict.Suspicious } }))).toEqual({ label: 'Submit to gate', action: 'submit', disabled: false });
    expect(footOf(foot({ mode: 'mock' }))).toBeNull();
  });
  it('turns to Escalate once the grace period is over, whatever was replayed', () => {
    for (const replay of [{}, { sent: true }, { sent: true, word: Verdict.Clean }, { word: Verdict.Clean, proved: true }]) {
      expect(footOf(foot({ replay, graceOver: true }))).toEqual({ label: 'Escalate', action: 'escalate', disabled: false });
    }
    expect(footOf(foot({ mode: 'mock', graceOver: true }))?.action).toBe('escalate');
  });
  it('waits at the gate, then starts a new withdrawal', () => {
    expect(footOf(foot({ replay: { word: Verdict.Clean, proved: true }, gate: 'sending', busy: true }))).toEqual({ label: 'New withdrawal', action: 'new', disabled: true });
    for (const row of [released, held, timedOut, cancelled]) expect(footOf(foot({ row }))).toEqual({ label: 'New withdrawal', action: 'new', disabled: false });
  });
  it('goes back to the proof after a refusal, or escalates if the grace period ran out', () => {
    expect(footOf(foot({ replay: { word: Verdict.Clean, proved: true }, gate: 'refused' }))).toEqual({ label: 'Back to the proof', action: 'retry', disabled: false });
    expect(footOf(foot({ replay: { word: Verdict.Clean, proved: true }, gate: 'refused', graceOver: true }))?.action).toBe('escalate');
  });
});

describe('outcomeOf, verifiedByProof, currentOf, allowedOf', () => {
  it('reads the outcome from the gate', () => {
    expect(outcomeOf(pending)).toEqual({ kind: 'pending' });
    expect(outcomeOf(released)).toEqual({ kind: 'released', path: 'fast' });
    expect(outcomeOf(held)).toEqual({ kind: 'held', reason: 'suspicious', unlockAt: 700_000n });
    expect(outcomeOf(timedOut)).toEqual({ kind: 'held', reason: 'timeout', unlockAt: 700_000n });
    expect(outcomeOf(cancelled)).toEqual({ kind: 'cancelled', wasHeld: true });
    expect(outcomeOf({ status: Status.Cancelled })).toEqual({ kind: 'cancelled', wasHeld: false });
  });
  it('calls only a verdict accepted on the proof route verified', () => {
    expect(verifiedByProof(released)).toBe(true);
    expect(verifiedByProof({ verdict: { ...released.verdict!, route: 'mock' } })).toBe(false);
    expect(verifiedByProof(timedOut)).toBe(false);
  });
  it('finds the widget\'s withdrawal by the visit\'s pointer', () => {
    const byId = new Map([[5n, 'five']]);
    expect(currentOf(5n, byId)).toBe('five');
    expect(currentOf(6n, byId)).toBeUndefined();
    expect(currentOf(null, byId)).toBeUndefined();
  });
  it('allows what the gate allows', () => {
    const q = { ...pending, queuedAt: 1_000n };
    expect(allowedOf(q, 1_500n, 3_600n)).toEqual({ cancel: true, releaseEarly: false, escalate: false, finalize: false });
    expect(allowedOf(q, 4_600n, 3_600n).escalate).toBe(false);
    expect(allowedOf(q, 4_601n, 3_600n).escalate).toBe(true);
    const l = { ...held, queuedAt: 1_000n };
    expect(allowedOf(l, 699_999n, 3_600n)).toEqual({ cancel: true, releaseEarly: true, escalate: false, finalize: false });
    expect(allowedOf(l, 700_000n, 3_600n).finalize).toBe(true);
    expect(allowedOf({ ...released, queuedAt: 1_000n }, 9n ** 9n, 3_600n)).toEqual({ cancel: false, releaseEarly: false, escalate: false, finalize: false });
  });
});
