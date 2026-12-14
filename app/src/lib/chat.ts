// The prompt as a chat: the system prompt, the example exchanges, and the new message. The text is the
// template's own (fixtures/template/template.json), or the gate's request decoded back to text; nothing here
// is written by the app. Pure functions, unit-tested.
import { decodeTokens, TEMPLATE, TEXT_TEMPLATE, type Template } from './template';

export interface Turn {
  user: string;
  assistant: string;
}

export interface Chat {
  system: string;
  /** The example exchanges the template gives the model before the new message. */
  turns: Turn[];
  /** The last user message: the withdrawal to check. */
  message: string;
}

const HEADER = /<\|header_start\|>(system|user|assistant)<\|header_end\|>\n\n/;

/** Split a prompt in the template's chat format into its messages. */
export function parseChat(prompt: string): Chat {
  const parts = prompt.replace(/^<\|begin_of_text\|>/, '').split(HEADER);
  // parts: ['', role, text, role, text, ...]
  const messages: { role: string; text: string }[] = [];
  for (let i = 1; i + 1 < parts.length; i += 2) messages.push({ role: parts[i], text: parts[i + 1].replace(/<\|eot\|>$/, '') });
  const system = messages.find((m) => m.role === 'system')?.text ?? '';
  const turns: Turn[] = [];
  let message = '';
  const rest = messages.filter((m) => m.role !== 'system');
  for (let i = 0; i < rest.length; i++) {
    if (rest[i].role !== 'user') continue;
    const next = rest[i + 1];
    if (next && next.role === 'assistant' && next.text !== '') {
      turns.push({ user: rest[i].text, assistant: next.text });
      i++;
    } else {
      message = rest[i].text;
    }
  }
  return { system, turns, message };
}

/** The fixed part of every prompt: the system prompt and the example exchanges. */
export const TEMPLATE_CHAT: Chat = parseChat(TEXT_TEMPLATE);

/**
 * The message the model read for one withdrawal: the gate's request (requestOf), decoded back to text, cut
 * to its last user message. The reply at position P and what follows it are left out.
 */
export function messageOf(tokens: readonly number[], t: Template = TEMPLATE): string {
  return parseChat(decodeTokens(tokens.slice(0, t.P))).message;
}

/** The line of a message that carries a field, e.g. "outflow_1h_bps: 07500". */
export function fieldLine(message: string, key: string): string | undefined {
  return message.split('\n').find((l) => l.startsWith(`${key}:`));
}
