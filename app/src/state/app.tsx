import { createContext, useContext } from 'react';
import type { PublicClient } from 'viem';
import type { RuntimeConfig } from '../config';
import type { Devnet } from '../devnet/devnet';
import type { Story } from '../lib/story';
import type { Sandbox } from '../sandbox/boot';

export interface AppCtx {
  cfg: RuntimeConfig;
  /** The chain the app shows: the stack's public chain, or the sandbox chain in the tab (cfg.net). */
  pub: PublicClient;
  /** The stack's public chain, whatever the app shows: the recorded runs and their proofs are read there. */
  live: PublicClient;
  /** The writes the app can make: on the Anvil devnet or on the sandbox chain; null on a public chain. */
  devnet: Devnet | null;
  /** The sandbox chain, when the app shows it. */
  sandbox: Sandbox | null;
  /** Whether this stack can run as a sandbox (it has a recorded deployment to replay). */
  canSandbox: boolean;
  /** The story of every stack with a run on record, in the server's order: the widget's choice. */
  stories: Story[];
  /** Show another stack, on the same page: its chain is started in the background (main.tsx). */
  switchStack(stack: string): void;
  /** Start a stack's sandbox again from its deployment, on the same page: its story can be played again. */
  restartStack(stack: string): void;
  /** The stack being started, while it is. */
  switching: string | null;
  /** Why the last switch failed. */
  switchError: string | null;
}

export const AppContext = createContext<AppCtx | null>(null);

export function useApp(): AppCtx {
  const ctx = useContext(AppContext);
  if (!ctx) throw new Error('AppContext missing');
  return ctx;
}
