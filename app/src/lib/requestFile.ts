// FlashProve's request file: the T token ids, then r, then e, each a 32-bit little-endian word.
// requestHash = keccak256(requestFile). SPEC § 2.3.
import { keccak256, type Hex } from 'viem';
import { TEMPLATE } from './template';

export function requestFileBytes(tokens: readonly number[], r: number = TEMPLATE.r, e: number = TEMPLATE.e): Uint8Array {
  const words = [...tokens, r, e];
  const out = new Uint8Array(words.length * 4);
  const view = new DataView(out.buffer);
  words.forEach((w, i) => {
    if (!Number.isInteger(w) || w < 0 || w > 0xffffffff) throw new RangeError(`word ${i} is not a uint32: ${w}`);
    view.setUint32(i * 4, w, true);
  });
  return out;
}

/** keccak256 of the request file, as the gate's requestHashOf returns it. */
export function requestHashOfTokens(tokens: readonly number[], r: number = TEMPLATE.r, e: number = TEMPLATE.e): Hex {
  return keccak256(requestFileBytes(tokens, r, e));
}
