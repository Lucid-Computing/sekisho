// Test-only request encoder, used to build vectors for the decoder tests. The app itself never encodes a
// request: it renders the tokens the gate returns (requestOf). Checked against fixtures/scenarios request hashes.
import { TEMPLATE, type FieldName, type Template } from '../template';
import type { Features } from '../feed';

function putDigits(tokens: number[], t: Template, field: FieldName, value: bigint): void {
  const { position, width } = t.fields[field];
  const s = value.toString().padStart(width, '0');
  if (s.length !== width) throw new RangeError(`${field} too wide`);
  for (let i = 0; i < width; i++) tokens[position + i] = t.digitIds[Number(s[i])];
}

export function encodeRequest(
  chainId: bigint,
  gate: string,
  withdrawalId: bigint,
  f: Features,
  verdict: 'Clean' | 'Suspicious',
  t: Template = TEMPLATE,
): number[] {
  const tokens = new Array<number>(t.T).fill(t.fillerId);
  t.promptIds.forEach((id, i) => (tokens[i] = id));
  const name = t.tokenNames.find((n) => n.index === f.tokenIndex);
  if (!name) throw new RangeError('unknown token index');
  name.ids.forEach((id, i) => (tokens[t.fields.tokenName.position + i] = id));
  putDigits(tokens, t, 'tokenIndex', BigInt(f.tokenIndex));
  putDigits(tokens, t, 'amountBps', BigInt(f.amountBps));
  putDigits(tokens, t, 'outflow1hBps', BigInt(f.outflow1hBps));
  putDigits(tokens, t, 'outflow24hBps', BigInt(f.outflow24hBps));
  putDigits(tokens, t, 'count1h', BigInt(f.count1h));
  putDigits(tokens, t, 'newRecipient', f.newRecipient ? 1n : 0n);
  tokens[t.P] = verdict === 'Clean' ? t.verdictIds.CLEAN : t.verdictIds.SUSPICIOUS;
  tokens[t.P + 1] = t.endId;
  putDigits(tokens, t, 'chainId', chainId);
  const hex = gate.toLowerCase().replace(/^0x/, '');
  for (let i = 0; i < 40; i++) tokens[t.fields.gate.position + i] = t.hexIds[parseInt(hex[i], 16)];
  putDigits(tokens, t, 'withdrawalId', withdrawalId);
  return tokens;
}
