// What happens off chain between a withdrawal and its verdict: the model answers, then a prover makes a proof.
// The app does neither: it replays a run on record, one step per click. This keeps where each withdrawal stands,
// for this visit.
import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from 'react';
import { useApp } from './app';

export interface ProverState {
  /** The message was sent to the model (the chat's send arrow). */
  sent?: boolean;
  /** The model's word (a Verdict value), once the run has been replayed. On the mock route: the stand-in's word. */
  word?: number;
  /** The proof is being brought out (the proof step plays). */
  proving?: boolean;
  /** Whether the proof has been brought out. */
  proved?: boolean;
}

interface Prover {
  of(id: bigint): ProverState;
  set(id: bigint, next: ProverState): void;
  clear(): void;
}

const Ctx = createContext<Prover | null>(null);

export function proverKey(net: string, gate: string): string {
  return `sekisho-prover:${net}:${gate}`;
}

function load(key: string): Record<string, ProverState> {
  try {
    return JSON.parse(window.sessionStorage.getItem(key) ?? '{}') as Record<string, ProverState>;
  } catch {
    return {};
  }
}

export function ProverProvider({ children }: { children: ReactNode }) {
  const { cfg } = useApp();
  const key = proverKey(cfg.net, cfg.deployment.gate);
  const [all, setAll] = useState<Record<string, ProverState>>(() => load(key));
  const save = useCallback(
    (next: Record<string, ProverState>) => {
      try {
        window.sessionStorage.setItem(key, JSON.stringify(next));
      } catch {
        // Kept in memory only.
      }
    },
    [key],
  );
  const value = useMemo<Prover>(
    () => ({
      of: (id) => all[id.toString()] ?? {},
      set: (id, next) =>
        setAll((was) => {
          const now = { ...was, [id.toString()]: next };
          save(now);
          return now;
        }),
      clear: () => {
        setAll({});
        save({});
      },
    }),
    [all, save],
  );
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useProver(): Prover {
  const p = useContext(Ctx);
  if (!p) throw new Error('ProverProvider missing');
  return p;
}
