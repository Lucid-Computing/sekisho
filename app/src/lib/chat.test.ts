import { describe, expect, it } from 'vitest';
import d2 from '@fixtures/scenarios/sepolia/D2.json';
import { fieldLine, messageOf, parseChat, TEMPLATE_CHAT } from './chat';
import { TEXT_TEMPLATE } from './template';
import { encodeRequest } from './testing/encode';

describe('the prompt as a chat', () => {
  it('reads the system prompt and the four example exchanges from the template', () => {
    expect(TEMPLATE_CHAT.system.startsWith('You check withdrawals from a cross-chain bridge')).toBe(true);
    expect(TEMPLATE_CHAT.system.endsWith('FLAG if it looks suspicious.')).toBe(true);
    expect(TEMPLATE_CHAT.turns.map((t) => t.assistant)).toEqual(['CLEAN', 'FLAG', 'CLEAN', 'FLAG']);
    expect(TEMPLATE_CHAT.turns[0].user.split('\n')[0]).toBe('Withdrawal to check:');
    expect(TEMPLATE_CHAT.turns[1].user).toContain('token: USDC (index 01)');
    expect(TEMPLATE_CHAT.message).toContain('amount_bps: {amountBps}');
    expect(TEMPLATE_CHAT.system).not.toMatch(/<\|/);
  });

  it('decodes the new message from the request the gate built', () => {
    const w = d2.withdrawals[4];
    const tokens = encodeRequest(BigInt(d2.domain.chain_id), d2.domain.gate, BigInt(w.id), w.expected_features, 'Suspicious');
    expect(messageOf(tokens)).toBe(
      ['Withdrawal to check:', 'token: WETH (index 00)', 'amount_bps: 01500', 'outflow_1h_bps: 07500', 'outflow_24h_bps: 07500', 'count_1h: 0005', 'new_recipient: 1'].join('\n'),
    );
    // The reply is not part of the message, whatever the verdict the request was built for.
    expect(messageOf(encodeRequest(BigInt(d2.domain.chain_id), d2.domain.gate, BigInt(w.id), w.expected_features, 'Clean'))).toBe(messageOf(tokens));
    expect(fieldLine(messageOf(tokens), 'outflow_1h_bps')).toBe('outflow_1h_bps: 07500');
  });

  it('keeps a prompt whose last message has no reply as the message', () => {
    const c = parseChat(TEXT_TEMPLATE);
    expect(c.turns).toHaveLength(4);
    expect(c.message.split('\n')).toHaveLength(7);
  });
});
