// Which recorded transactions build a stack. Kept apart from boot.ts so the app can ask whether a stack can
// run as a sandbox without loading the EVM.
import type { RuntimeConfig, TxRecordEntry } from '../config';

const SETUP = /^(deploy|mint|approve|deposit)\b/;
const FACTORY = 'deploy create3-factory';
const QUEUE = /^queue (\d+)$/;
const VERDICT = /^verdict (\d+) (CLEAN|SUSPICIOUS)$/;

/**
 * The withdrawals the record queued before its run on record, oldest first: the `queue N` entries that come
 * before the first `verdict <id> <WORD>` entry and have N below that id. D1's run is for No. 01, so none.
 * D2's run is for No. 05: queue 1 to 4. With them replayed, the next request is the one on record.
 */
export function queuedBeforeRun(entries: readonly TxRecordEntry[]): TxRecordEntry[] {
  const at = entries.findIndex((e) => VERDICT.test(e.step) && e.status !== 'reverted');
  if (at < 0) return [];
  const id = Number(VERDICT.exec(entries[at].step)![1]);
  return entries.slice(0, at).filter((e) => {
    const m = QUEUE.exec(e.step);
    return m !== null && Number(m[1]) < id && e.status !== 'reverted';
  });
}

/**
 * The transactions that build this stack, oldest first: its deployment and its deposits, up to the first
 * withdrawal, then the withdrawals queued before the run on record (see queuedBeforeRun). Null when the
 * stack has no such record (it cannot be replayed).
 */
export function setupOf(cfg: Pick<RuntimeConfig, 'stack' | 'records'>): TxRecordEntry[] | null {
  const own = cfg.records.find((r) => r.name === cfg.stack);
  if (!own) return null;
  const cut = own.entries.findIndex((e) => !SETUP.test(e.step));
  const setup = [...own.entries.slice(0, cut < 0 ? undefined : cut), ...queuedBeforeRun(own.entries)];
  if (!setup.some((e) => e.step === 'deploy gate')) return null;
  if (setup.some((e) => e.step === FACTORY)) return setup;
  const factory = cfg.records.flatMap((r) => r.entries).find((e) => e.step === FACTORY);
  return factory ? [factory, ...setup] : null;
}
