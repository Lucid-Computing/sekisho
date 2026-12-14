// This visit: which withdrawal the widget works on. It is a pointer, kept for the tab's session so a reload
// lands on the same withdrawal; the withdrawal's own state is always read from the chain (the feed) and from
// the replay (state/prover.tsx). `null` is the form of a new withdrawal.
import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from 'react';
import { useApp } from './app';

interface Session {
  /** The withdrawal the widget shows, or null for a fresh form. */
  current: bigint | null;
  setCurrent(id: bigint | null): void;
}

const Ctx = createContext<Session | null>(null);

export function sessionKey(net: string, gate: string): string {
  return `sekisho-visit:${net}:${gate}`;
}

function load(key: string): bigint | null {
  try {
    const v = window.sessionStorage.getItem(key);
    return v !== null && /^\d+$/.test(v) ? BigInt(v) : null;
  } catch {
    return null;
  }
}

export function SessionProvider({ children }: { children: ReactNode }) {
  const { cfg } = useApp();
  const key = sessionKey(cfg.net, cfg.deployment.gate);
  const [current, set] = useState<bigint | null>(() => load(key));
  const setCurrent = useCallback(
    (id: bigint | null) => {
      set(id);
      try {
        if (id === null) window.sessionStorage.removeItem(key);
        else window.sessionStorage.setItem(key, id.toString());
      } catch {
        // Kept in memory only.
      }
    },
    [key],
  );
  const value = useMemo(() => ({ current, setCurrent }), [current, setCurrent]);
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useSession(): Session {
  const s = useContext(Ctx);
  if (!s) throw new Error('SessionProvider missing');
  return s;
}
