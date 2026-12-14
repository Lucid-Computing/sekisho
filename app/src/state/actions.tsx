// The writes of the page: one at a time, each followed by a rescan of the gate's events. A refusal is kept
// under the key of the thing it was about (a withdrawal's number, the form, the clock), so it is shown there.
import { createContext, useCallback, useContext, useMemo, useRef, useState, type ReactNode } from 'react';
import { DevnetError } from '../devnet/devnet';
import { useFeed } from './feed';

interface Actions {
  /** The key of the write in flight, e.g. "verdict:5", or null. */
  busy: string | null;
  /** The last refusal, by key. */
  errors: Readonly<Record<string, string>>;
  /** Run one write. Resolves to true when it was mined, false when it was refused. */
  run(key: string, fn: () => Promise<unknown>): Promise<boolean>;
  clear(key: string): void;
}

const Ctx = createContext<Actions | null>(null);

/** A refusal in plain words: the contract's own error when there is one. */
export function refusalText(err: unknown): string {
  if (err instanceof DevnetError) return `Refused: ${err.info.name}. Nothing moved.`;
  const text = err instanceof Error ? err.message : String(err);
  return `Failed: ${text.split('\n')[0].slice(0, 160)}`;
}

export function ActionsProvider({ children }: { children: ReactNode }) {
  const { refresh } = useFeed();
  const [busy, setBusy] = useState<string | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const lock = useRef(false);

  const run = useCallback(
    async (key: string, fn: () => Promise<unknown>) => {
      if (lock.current) return false;
      lock.current = true;
      setBusy(key);
      setErrors((e) => {
        if (!(key in e)) return e;
        const next = { ...e };
        delete next[key];
        return next;
      });
      let ok = true;
      try {
        await fn();
      } catch (err) {
        ok = false;
        setErrors((e) => ({ ...e, [key]: refusalText(err) }));
      }
      try {
        await refresh();
      } finally {
        lock.current = false;
        setBusy(null);
      }
      return ok;
    },
    [refresh],
  );
  const clear = useCallback((key: string) => {
    setErrors((e) => {
      if (!(key in e)) return e;
      const next = { ...e };
      delete next[key];
      return next;
    });
  }, []);

  const value = useMemo(() => ({ busy, errors, run, clear }), [busy, errors, run, clear]);
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useActions(): Actions {
  const a = useContext(Ctx);
  if (!a) throw new Error('ActionsProvider missing');
  return a;
}
