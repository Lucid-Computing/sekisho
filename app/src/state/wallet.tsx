// The wallet. On the sandbox chain it is a demo wallet: two addresses and no key, since nothing is signed
// there. On the Anvil devnet it is Anvil's dev accounts. On a public chain there is none: the app only reads.
import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from 'react';
import type { Address } from 'viem';
import { useApp } from './app';

export type WalletAccount = 'user' | 'council';

export interface Wallet {
  /** False on a public chain: nothing can be sent from here. */
  available: boolean;
  connected: boolean;
  account: WalletAccount;
  /** The connected account's address. */
  address?: Address;
  addresses?: Record<WalletAccount, Address>;
  connect(account?: WalletAccount): void;
  disconnect(): void;
  /** The connect dialog. */
  asking: boolean;
  ask(open: boolean): void;
}

const KEY = 'sekisho-wallet';
const Ctx = createContext<Wallet | null>(null);

function stored(): WalletAccount | 'none' | null {
  try {
    const v = window.localStorage.getItem(KEY);
    return v === 'user' || v === 'council' || v === 'none' ? v : null;
  } catch {
    return null;
  }
}

export function WalletProvider({ children }: { children: ReactNode }) {
  const { cfg, devnet } = useApp();
  const sandbox = cfg.net === 'sandbox';
  const [account, setAccount] = useState<WalletAccount | null>(() => {
    if (!devnet) return null;
    const s = stored();
    if (s === 'none') return null;
    if (s) return s;
    return sandbox ? 'user' : null;
  });
  // Coming from the read-only view with "Connect wallet": open the dialog once here.
  const [asking, ask] = useState(() => {
    try {
      const wanted = devnet !== null && window.sessionStorage.getItem('sekisho-ask') === '1';
      window.sessionStorage.removeItem('sekisho-ask');
      const s = stored();
      return wanted && (s === null || s === 'none') && !sandbox;
    } catch {
      return false;
    }
  });

  const connect = useCallback((a: WalletAccount = 'user') => {
    setAccount(a);
    ask(false);
    try {
      window.localStorage.setItem(KEY, a);
    } catch {
      // The choice lasts for this visit only.
    }
  }, []);
  const disconnect = useCallback(() => {
    setAccount(null);
    try {
      window.localStorage.setItem(KEY, 'none');
    } catch {
      // Nothing was stored.
    }
  }, []);

  const value = useMemo<Wallet>(() => {
    const addresses = devnet ? { user: devnet.address('deployer'), council: devnet.address('council') } : undefined;
    return {
      available: devnet !== null,
      connected: account !== null && addresses !== undefined,
      account: account ?? 'user',
      address: account && addresses ? addresses[account] : undefined,
      addresses,
      connect,
      disconnect,
      asking,
      ask,
    };
  }, [devnet, account, asking, connect, disconnect]);

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useWallet(): Wallet {
  const w = useContext(Ctx);
  if (!w) throw new Error('WalletProvider missing');
  return w;
}
