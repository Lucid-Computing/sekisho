import { describe, expect, it } from 'vitest';
import type { Address, Hex } from 'viem';
import type { WithdrawalRow } from '../lib/feed';
import { Status, Verdict } from '../lib/format';
import type { FlowIn } from '../lib/flow';
import { cellsOf, cellValue, sceneOf, type SceneIn } from './scene';

const E18 = 10n ** 18n;
const WETH = '0x1caE373541a1C4b99D14E6ecd40D6e400A5b6704' as Address;
const USDC = '0xe53bB7857Ac0EaFbdc009c7fda2Af860E59992C1' as Address;
const ME = '0xA11cE00000000000000000000000000000A11cE0' as Address;
const BAD = '0xbad0000000000000000000000000000000000005' as Address;
const DIGEST = `0x${'ab'.repeat(32)}` as Hex;
const TX = { hash: '0x01' as Hex, blockNumber: 1n };
const FEATURES = { tokenIndex: 0, amountBps: 15, outflow1hBps: 15, outflow24hBps: 15, count1h: 1, newRecipient: true };

function row(id: number, amount: bigint, over: Partial<WithdrawalRow> = {}): WithdrawalRow {
  return { id: BigInt(id), token: WETH, amount, recipient: ME, configEpoch: 0n, features: FEATURES, queued: TX, queuedAt: 1_000n, status: Status.Pending, ...over };
}
const flow = (over: Partial<FlowIn> = {}): FlowIn => ({ replay: {}, mode: 'record', graceOver: false, ...over });
function input(over: Partial<SceneIn> = {}): SceneIn {
  return { token: WETH, symbol: 'mWETH', decimals: 18, vaultBalance: 1000n * E18, totalDeposited: 1000n * E18, fastOutflow24h: 0n, capBps: 500, wallet: ME, walletBalance: 0n, rows: [], current: null, flow: flow(), ...over };
}
const verdict = (v: number, route = 'sp1-groth16') => ({ v, route, digest: DIGEST, tx: TX });

describe('cells', () => {
  it('spreads the deposits over 1,000 cells', () => {
    expect(cellValue(1000n * E18, 998n * E18)).toBe(E18);
    expect(cellValue(undefined, 2_500n * E18)).toBe(25n * 10n ** 17n);
    expect(cellValue(undefined, undefined)).toBe(1n);
  });
  it('lights at least one cell for any positive amount, and marks a part cell', () => {
    expect(cellsOf(15n * 10n ** 17n, E18)).toEqual({ n: 2, part: true });
    expect(cellsOf(150n * E18, E18)).toEqual({ n: 150, part: false });
    expect(cellsOf(1n, E18)).toEqual({ n: 1, part: true });
    expect(cellsOf(0n, E18)).toEqual({ n: 0, part: false });
    expect(cellsOf(5_000n * E18, E18)).toEqual({ n: 1000, part: false });
  });
  it('spreads them over fewer cells in a smaller box', () => {
    expect(cellValue(1000n * E18, 998n * E18, 500)).toBe(2n * E18);
    expect(cellValue(1000n * E18, 998n * E18, 100)).toBe(10n * E18);
    expect(cellsOf(150n * E18, 10n * E18, 100)).toEqual({ n: 15, part: false });
    expect(cellsOf(5_000n * E18, 10n * E18, 100)).toEqual({ n: 100, part: false });
    const s = sceneOf(input({ cells: 100, vaultBalance: 850n * E18 }));
    expect([s.vault.full, s.vault.empty]).toEqual([85, 15]);
  });
});

describe('sceneOf', () => {
  it('shows a full vault and an unconnected wallet before anything', () => {
    const s = sceneOf(input({ wallet: undefined, walletBalance: undefined }));
    expect(s.vault).toEqual({ full: 1000, part: false, reserved: 0, chosen: null, empty: 0, text: '1,000' });
    expect(s.wallet).toEqual({ connected: false, lit: { n: 0, part: false }, text: 'Not connected' });
    expect(s.packets).toEqual([]);
    expect(s.gate).toEqual({ bolt: false, seal: null });
    expect(s.ready).toBe(true);
    expect(sceneOf(input({ vaultBalance: undefined })).ready).toBe(false);
  });

  it('lights the typed amount in the vault, hot past the cap, only on the form of a connected wallet', () => {
    const s = sceneOf(input({ draft: 15n * 10n ** 17n }));
    expect(s.vault.chosen).toEqual({ n: 2, part: true, x: 0.03, over: false });
    expect(s.vault.full).toBe(998);
    const hot = sceneOf(input({ draft: 150n * E18 }));
    expect([hot.vault.chosen?.n, hot.vault.chosen?.over, hot.vault.chosen?.x]).toEqual([150, true, 3]);
    expect(sceneOf(input({ draft: 150n * E18, wallet: undefined })).vault.chosen).toBeNull();
    expect(sceneOf(input({ draft: 150n * E18, current: 1n, rows: [row(1, E18)] })).vault.chosen).toBeNull();
    // The fast path's outflow of the last 24 h counts toward the cap.
    expect(sceneOf(input({ draft: 20n * E18, fastOutflow24h: 40n * E18 })).vault.chosen?.over).toBe(true);
  });

  it('keeps a requested amount in the vault as reserved cells, and puts it on the line as a packet', () => {
    const s = sceneOf(input({ rows: [row(1, 15n * 10n ** 17n)], current: 1n }));
    expect(s.vault).toMatchObject({ full: 998, reserved: 2, empty: 0, text: '1,000' });
    expect(s.packets).toEqual([{ id: '1', no: 'No. 01', amount: '1.5 mWETH', dots: { n: 2, part: true }, x: 0.03, place: 'maverick', current: true, seal: 'none', digest: undefined }]);
  });

  it('moves the visitor\'s packet with the flow: Maverick, Proof with its seal, the gate while the verdict is sent', () => {
    const rows = [row(1, 15n * 10n ** 17n)];
    const at = (f: Partial<FlowIn>) => sceneOf(input({ rows, current: 1n, digest: DIGEST, flow: flow({ row: rows[0], ...f }) }));
    expect(at({ replay: { sent: true, word: Verdict.Clean } }).packets[0]).toMatchObject({ place: 'maverick', seal: 'none' });
    expect(at({ replay: { word: Verdict.Clean, proving: true } }).packets[0]).toMatchObject({ place: 'proof', seal: 'forming', digest: DIGEST });
    expect(at({ replay: { word: Verdict.Clean, proved: true } }).packets[0]).toMatchObject({ place: 'proof', seal: 'formed' });
    const sending = at({ replay: { word: Verdict.Clean, proved: true }, gate: 'sending' });
    expect(sending.packets[0]).toMatchObject({ place: 'gate', seal: 'formed' });
    expect(sending.gate.seal).toEqual({ id: '1', digest: DIGEST, state: 'checking' });
    // Refused: nothing moved, the packet is back at the Proof stop and the door carries no seal.
    const refused = at({ replay: { word: Verdict.Clean, proved: true }, gate: 'refused' });
    expect(refused.packets[0].place).toBe('proof');
    expect(refused.gate.seal).toBeNull();
  });

  it('never draws a seal on the mock route', () => {
    const rows = [row(1, E18)];
    const s = sceneOf(input({ rows, current: 1n, flow: flow({ row: rows[0], mode: 'mock', replay: { word: Verdict.Clean }, gate: 'sending' }) }));
    expect(s.packets[0]).toMatchObject({ place: 'gate', seal: 'none' });
    expect(s.gate.seal).toBeNull();
    expect(sceneOf(input({ mock: true })).stops).toEqual({ model: ['Stand-in', 'no model'], proof: ['Proof', 'none'] });
    expect(sceneOf(input()).stops.model).toEqual(['Maverick', 'AI model']);
    const held = [row(1, E18, { status: Status.Locked, verdict: verdict(Verdict.Suspicious, 'mock'), lock: { unlockAt: 9n, reason: 'suspicious', tx: TX } })];
    expect(sceneOf(input({ rows: held, current: 1n })).gate).toEqual({ bolt: true, seal: null });
  });

  it('queues the withdrawals that are not the visitor\'s: D2 starts with four waiting', () => {
    const rows = [1, 2, 3, 4].map((n) => row(n, 150n * E18, { recipient: BAD }));
    const s = sceneOf(input({ rows }));
    expect(s.packets.map((p) => [p.id, p.place, p.current, p.dots.n])).toEqual([['1', 'queue', false, 150], ['2', 'queue', false, 150], ['3', 'queue', false, 150], ['4', 'queue', false, 150]]);
    expect(s.vault).toMatchObject({ full: 400, reserved: 600, empty: 0 });
    expect(s.packets[0].x).toBe(3);
    const fifth = sceneOf(input({ rows: [...rows, row(5, 150n * E18, { recipient: BAD })], current: 5n }));
    expect(fifth.packets[4]).toMatchObject({ id: '5', place: 'maverick', current: true });
    expect(fifth.vault).toMatchObject({ full: 250, reserved: 750 });
  });

  it('holds a locked withdrawal at the gate; the door carries the seal only for a verdict verified by proof', () => {
    const lock = { unlockAt: 700_000n, reason: 'suspicious', tx: TX };
    const rows = [row(5, 150n * E18, { status: Status.Locked, verdict: verdict(Verdict.Suspicious), lock })];
    const s = sceneOf(input({ rows, current: 5n }));
    expect(s.packets[0]).toMatchObject({ place: 'held', current: true });
    expect(s.gate).toEqual({ bolt: true, seal: { id: '5', digest: DIGEST, state: 'verified' } });
    expect(s.vault).toMatchObject({ full: 850, reserved: 150 });
    // Escalated after the grace hour: held, no verdict, no seal.
    const timeout = [row(2, 3n * E18, { status: Status.Locked, lock: { ...lock, reason: 'timeout' } })];
    expect(sceneOf(input({ rows: timeout, current: 2n })).gate).toEqual({ bolt: true, seal: null });
    // Not the widget's withdrawal: a small mark at the gate, the bolt, no seal.
    expect(sceneOf(input({ rows })).gate).toEqual({ bolt: true, seal: null });
  });

  it('empties the cells on release and fills the wallet from its real balance', () => {
    const rows = [row(1, 15n * 10n ** 17n, { status: Status.Released, verdict: verdict(Verdict.Clean), release: { path: 'fast', tx: TX } })];
    const s = sceneOf(input({ rows, current: 1n, vaultBalance: 9985n * 10n ** 17n, walletBalance: 15n * 10n ** 17n, fastOutflow24h: 15n * 10n ** 17n }));
    expect(s.vault).toEqual({ full: 999, part: true, reserved: 0, chosen: null, empty: 1, text: '998.5' });
    expect(s.wallet).toEqual({ connected: true, lit: { n: 2, part: true }, text: '1.5' });
    expect(s.packets).toEqual([]);
    expect(s.ended['1']).toMatchObject({ outcome: 'released', toWallet: true, verified: true, digest: DIGEST, dots: { n: 2, part: true } });
  });

  it('says where the money went when the recipient is not the connected wallet, and that a council release is not verified', () => {
    const rows = [row(5, 150n * E18, { recipient: BAD, status: Status.Released, verdict: verdict(Verdict.Suspicious), lock: { unlockAt: 9n, reason: 'suspicious', tx: TX }, release: { path: 'council', tx: TX } })];
    const s = sceneOf(input({ rows, vaultBalance: 850n * E18 }));
    expect(s.ended['5']).toMatchObject({ outcome: 'released', toWallet: false, to: '0xBAd0…0005', verified: false });
    expect(s.wallet.lit.n).toBe(0);
    expect(s.vault).toMatchObject({ full: 850, empty: 150 });
  });

  it('refills the cells on cancel: the funds never left the bridge', () => {
    const rows = [row(5, 150n * E18, { status: Status.Cancelled, lock: { unlockAt: 9n, reason: 'suspicious', tx: TX }, cancel: { tx: TX } })];
    const s = sceneOf(input({ rows }));
    expect(s.vault).toMatchObject({ full: 1000, reserved: 0, empty: 0 });
    expect(s.ended['5']).toMatchObject({ outcome: 'cancelled', verified: false });
    expect(s.gate.bolt).toBe(false);
  });

  it('draws only the token of the stage', () => {
    const s = sceneOf(input({ rows: [row(1, 5_000_000n, { token: USDC })] }));
    expect(s.packets).toEqual([]);
    expect(s.vault.reserved).toBe(0);
  });
});
