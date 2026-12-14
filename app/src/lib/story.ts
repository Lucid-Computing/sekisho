// The story each stack tells with its run on record: which withdrawal, how much, and the word Maverick gave.
// The widget offers these as the choice of step 1 (page/StepRequest.tsx): D1 a clean withdrawal, D2 a try to
// drain the bridge. Pure, unit-tested.
import type { RuntimeConfig } from '../config';
import { presetFor } from './form';

const VERDICT = /^verdict (\d+) (CLEAN|SUSPICIOUS)$/;

export interface Story {
  stack: string;
  /** The withdrawal the run on record is for. */
  id: bigint;
  amount: bigint;
  word: 'CLEAN' | 'FLAG';
  title: string;
}

/** The stack's run on record as a story: its first verdict that was not refused. Null without one. */
export function storyOf(cfg: Pick<RuntimeConfig, 'stack' | 'records' | 'deployment'>): Story | null {
  const own = cfg.records.find((r) => r.name === cfg.stack);
  const e = own?.entries.find((x) => VERDICT.test(x.step) && x.status !== 'reverted');
  if (!e) return null;
  const [, id, word] = VERDICT.exec(e.step)!;
  const p = presetFor(cfg.deployment.gate, BigInt(id));
  if (!p) return null;
  const clean = word === 'CLEAN';
  return { stack: cfg.stack, id: BigInt(id), amount: p.amount, word: clean ? 'CLEAN' : 'FLAG', title: clean ? 'Normal withdrawal' : 'Drain attack' };
}
