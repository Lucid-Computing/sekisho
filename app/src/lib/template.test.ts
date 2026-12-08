import { describe, expect, it } from 'vitest';
import d1 from '@fixtures/scenarios/D1.json';
import d2 from '@fixtures/scenarios/D2.json';
import templateJson from '@fixtures/template/template.json';
import { decodeRequest, decodeToken, decodeTokens, diffRegions, isDraft, segmentRequest, TEMPLATE, unknownIds, VOCAB_TEMPLATE_HASH } from './template';
import { requestFileBytes, requestHashOfTokens } from './requestFile';
import { encodeRequest } from './testing/encode';

const GATE = d1.domain.gate;

function d1Tokens(v: 'Clean' | 'Suspicious' = 'Clean', id = 1n) {
  return encodeRequest(31337n, GATE, id, d1.withdrawals[0].expected_features, v);
}

describe('template and vocab', () => {
  it('vocab_subset.json belongs to the template the app renders', () => {
    expect(VOCAB_TEMPLATE_HASH).toBe(TEMPLATE.templateHash);
    expect(TEMPLATE.T).toBe(1024);
    expect(TEMPLATE.P).toBe(679);
    expect([TEMPLATE.r, TEMPLATE.e]).toEqual([678, 680]);
  });

  it('decodes the verdict words and special tokens', () => {
    expect(decodeToken(TEMPLATE.verdictIds.CLEAN)).toBe('CLEAN');
    expect(decodeToken(TEMPLATE.verdictIds.SUSPICIOUS)).toBe('FLAG');
    expect(decodeToken(TEMPLATE.endId)).toBe('<|eot|>');
    expect(decodeToken(999_999)).toBe('<id:999999>');
  });

  it('reports the template as frozen', () => {
    expect(TEMPLATE.status.startsWith('FROZEN')).toBe(true);
    expect(isDraft()).toBe(false);
    expect(isDraft({ ...TEMPLATE, status: 'DRAFT: not frozen' })).toBe(true);
  });
});

describe('request decoding', () => {
  it('the test encoder reproduces the fixture request hashes, so the vectors below are real', () => {
    for (const f of [d1, d2]) {
      for (const w of f.withdrawals) {
        for (const v of ['Clean', 'Suspicious'] as const) {
          const tokens = encodeRequest(BigInt(f.domain.chain_id), f.domain.gate, BigInt(w.id), w.expected_features, v);
          expect(requestHashOfTokens(tokens)).toBe(w.request_hash[v === 'Clean' ? 'CLEAN' : 'SUSPICIOUS']);
        }
      }
    }
  });

  it('request file is 4 * (T + 2) bytes, little-endian, ending in r and e', () => {
    const bytes = requestFileBytes(d1Tokens());
    expect(bytes.length).toBe(4 * (1024 + 2));
    const view = new DataView(bytes.buffer);
    expect(view.getUint32(0, true)).toBe(TEMPLATE.promptIds[0]);
    expect(view.getUint32(4 * 1024, true)).toBe(678);
    expect(view.getUint32(4 * 1025, true)).toBe(680);
    expect(() => requestFileBytes([-1])).toThrow(RangeError);
  });

  it('reads the D1 features, verdict and domain separator back out of the tokens', () => {
    const dec = decodeRequest(d1Tokens());
    const f = d1.withdrawals[0].expected_features;
    expect(dec).toMatchObject({
      tokenName: 'WETH',
      tokenIndex: f.tokenIndex,
      amountBps: f.amountBps,
      outflow1hBps: f.outflow1hBps,
      outflow24hBps: f.outflow24hBps,
      count1h: f.count1h,
      newRecipient: f.newRecipient,
      verdict: 'Clean',
      endOk: true,
      chainId: 31337n,
      gate: GATE,
      withdrawalId: 1n,
      fillerMismatches: 0,
      templateMismatches: [],
    });
    expect(decodeRequest(d1Tokens('Suspicious')).verdict).toBe('Suspicious');
  });

  it('decoded text equals the template text with the fields filled', () => {
    const f = d1.withdrawals[0].expected_features;
    const pad = (n: number, w: number) => String(n).padStart(w, '0');
    const expected = templateJson.text_template
      .replace(' {tokenName}', ' WETH') // the name token ' W' carries the space
      .replace('{tokenIndex}', pad(f.tokenIndex, 2))
      .replace('{amountBps}', pad(f.amountBps, 5))
      .replace('{outflow1hBps}', pad(f.outflow1hBps, 5))
      .replace('{outflow24hBps}', pad(f.outflow24hBps, 5))
      .replace('{count1h}', pad(f.count1h, 4))
      .replace('{newRecipient}', f.newRecipient ? '1' : '0');
    const tokens = d1Tokens();
    expect(decodeTokens(tokens.slice(0, TEMPLATE.P))).toBe(expected);
    expect(unknownIds(tokens)).toEqual([]);
  });

  it('segments cover every position once, in order, with the right kinds', () => {
    const segs = segmentRequest(d1Tokens());
    let pos = 0;
    for (const s of segs) {
      expect(s.start).toBe(pos);
      expect(s.end).toBeGreaterThan(s.start);
      pos = s.end;
    }
    expect(pos).toBe(1024);
    expect(segs.find((s) => s.kind === 'verdict')).toMatchObject({ start: 679, text: 'CLEAN' });
    expect(segs.find((s) => s.field === 'amountBps')?.text).toBe('00015');
    expect(segs.find((s) => s.field === 'gate')?.text).toBe(GATE.slice(2));
    expect(segs.filter((s) => s.kind === 'filler').map((s) => s.end - s.start)).toEqual([263]);
  });

  it('counts template and filler changes, and refuses malformed fields', () => {
    const tokens = d1Tokens();
    tokens[5] = tokens[5] + 1;
    tokens[900] = 28;
    const dec = decodeRequest(tokens);
    expect(dec.templateMismatches).toEqual([5]);
    expect(dec.fillerMismatches).toBe(1);
    const bad = d1Tokens();
    bad[TEMPLATE.fields.amountBps.position] = 200008;
    expect(() => decodeRequest(bad)).toThrow(/not a digit/);
    expect(() => decodeRequest(bad.slice(1))).toThrow(/expected 1024 tokens/);
  });

  it('names the regions where two requests differ', () => {
    expect(diffRegions(d1Tokens('Clean', 1n), d1Tokens('Clean', 2n))).toEqual(['withdrawalId']);
    expect(diffRegions(d1Tokens('Clean'), d1Tokens('Suspicious'))).toEqual(['verdict']);
    const other = encodeRequest(31337n, GATE, 1n, { ...d1.withdrawals[0].expected_features, count1h: 2 }, 'Clean');
    expect(diffRegions(d1Tokens(), other)).toEqual(['count1h']);
  });
});
