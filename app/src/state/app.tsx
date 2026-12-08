import { createContext, useContext } from 'react';
import type { PublicClient } from 'viem';
import type { RuntimeConfig } from '../config';
import type { Devnet } from '../devnet/devnet';

export interface AppCtx {
  cfg: RuntimeConfig;
  pub: PublicClient;
  /** Devnet actions with Anvil dev accounts; null on any chain but Anvil. */
  devnet: Devnet | null;
}

export const AppContext = createContext<AppCtx | null>(null);

export function useApp(): AppCtx {
  const ctx = useContext(AppContext);
  if (!ctx) throw new Error('AppContext missing');
  return ctx;
}
