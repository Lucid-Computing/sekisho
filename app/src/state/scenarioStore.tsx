// Keeps scenario runs (steps and results) while the user moves between screens.
import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from 'react';
import type { ScenarioId, ScenarioResult, Step } from '../scenarios/scenarios';

export interface ScenarioRun {
  state: 'idle' | 'running' | 'passed' | 'failed';
  steps: Step[];
  result?: ScenarioResult;
  error?: string;
}

interface Store {
  runs: Partial<Record<ScenarioId, ScenarioRun>>;
  update(id: ScenarioId, f: (r: ScenarioRun) => ScenarioRun): void;
}

const Ctx = createContext<Store | null>(null);

export function ScenarioStoreProvider({ children }: { children: ReactNode }) {
  const [runs, setRuns] = useState<Partial<Record<ScenarioId, ScenarioRun>>>({});
  const update = useCallback((id: ScenarioId, f: (r: ScenarioRun) => ScenarioRun) => {
    setRuns((prev) => ({ ...prev, [id]: f(prev[id] ?? { state: 'idle', steps: [] }) }));
  }, []);
  const value = useMemo(() => ({ runs, update }), [runs, update]);
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useScenarioStore(): Store {
  const s = useContext(Ctx);
  if (!s) throw new Error('ScenarioStore missing');
  return s;
}
