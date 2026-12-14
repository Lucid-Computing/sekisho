// The wallet and the place, as a dapp shows them in its top bar: a connect button and its dialog, the
// connected account with its balances, and a menu to change place (the sandbox or the public chain read
// only, and the stack). The wallet here is a demo wallet (src/state/wallet.tsx).
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useReadContracts } from 'wagmi';
import { getAddress, isAddress } from 'viem';
import { mockTokenAbi } from '../generated/abis';
import { chainName, rpcHost } from '../lib/explorer';
import { formatAmount } from '../lib/format';
import { useApp, type AppCtx } from '../state/app';
import { useFeed } from '../state/feed';
import { proverKey } from '../state/prover';
import { sessionKey } from '../state/session';
import { useWallet, type WalletAccount } from '../state/wallet';

/** An address as the page shows it, checksummed and cut: 0xA11cE0…A11cE0. */
export function shortAddr(address: string, head = 4, tail = 4): string {
  const a = isAddress(address, { strict: false }) ? getAddress(address) : address;
  return a.length <= 2 + head + tail + 1 ? a : `${a.slice(0, 2 + head)}…${a.slice(-tail)}`;
}

/** A button that opens a small list under it. Closes on a choice, on Escape and on a click elsewhere. */
function Menu({ label, children, testId, className, end, title }: { label: ReactNode; children: ReactNode; testId?: string; className?: string; end?: boolean; title?: string }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const away = (e: PointerEvent) => !ref.current?.contains(e.target as Node) && setOpen(false);
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    document.addEventListener('pointerdown', away);
    document.addEventListener('keydown', esc);
    return () => {
      document.removeEventListener('pointerdown', away);
      document.removeEventListener('keydown', esc);
    };
  }, [open]);
  return (
    <div className={`menu${end ? ' end' : ''}`} ref={ref}>
      <button type="button" className={`tbtn ${className ?? ''}`} aria-haspopup="true" aria-expanded={open} onClick={() => setOpen((o) => !o)} data-testid={testId} title={title}>
        {label}
        <span className="caret" aria-hidden="true" />
      </button>
      {open && (
        <div className="mlist" onClick={() => setOpen(false)}>
          {children}
        </div>
      )}
    </div>
  );
}


/** The page of a stack, in the sandbox. */
export function netUrl(stack: string): string {
  return `${window.location.pathname}?${new URLSearchParams({ stack }).toString()}#/`;
}

/** Forget what was done in the sandbox, and what was replayed in this visit, then start again from the deployment. */
export function resetSandbox({ cfg, sandbox }: Pick<AppCtx, 'cfg' | 'sandbox'>) {
  if (!sandbox) return;
  sandbox.reset();
  try {
    window.sessionStorage.removeItem(proverKey(cfg.net, cfg.deployment.gate));
    window.sessionStorage.removeItem(sessionKey(cfg.net, cfg.deployment.gate));
  } catch {
    // Nothing was kept.
  }
  window.location.assign(netUrl(cfg.stack));
  window.location.reload();
}

/**
 * Where the app runs: the sandbox, a copy of the stack in the tab, for a stack with a recorded deployment;
 * else the chain itself (the Anvil devnet). A label, not a menu: the sandbox is the only mode offered.
 */
export function NetMenu() {
  const { cfg, sandbox } = useApp();
  const chain = chainName(cfg.deployment.chainId);
  return (
    <span
      className="net cap"
      data-testid="net"
      title={sandbox ? `The ${chain} contracts and the proofs on record, run in this tab: ${sandbox.setup} ${chain} transactions replayed, read from ${rpcHost(cfg.rpcUrl)}. Nothing is sent to ${chain}.` : undefined}
    >
      <span className="box" />
      {sandbox ? 'Sandbox' : chain}
    </span>
  );
}

const ACCOUNT_NAME: Record<WalletAccount, string> = { user: 'Demo wallet', council: 'Council' };

function Balances({ address }: { address: `0x${string}` }) {
  const feed = useFeed();
  const contracts = feed.tokens.map((t) => ({ address: t.address, abi: mockTokenAbi, functionName: 'balanceOf', args: [address] }) as const);
  const { data } = useReadContracts({ contracts, blockNumber: feed.blockNumber, query: { enabled: feed.blockNumber !== undefined } });
  return (
    <dl className="mbal" data-testid="wallet-balances">
      {feed.tokens.map((t, i) => {
        const bal = data?.[i]?.result as bigint | undefined;
        return (
          <div key={t.address}>
            <dt>{t.symbol}</dt>
            <dd data-testid={`wallet-balance-${t.symbol}`}>{bal === undefined ? '...' : formatAmount(bal, t.decimals)}</dd>
          </div>
        );
      })}
    </dl>
  );
}

/** The wallet in the bar: a connect button, or the connected account and its menu. */
export function WalletButton() {
  const { cfg } = useApp();
  const w = useWallet();
  if (!w.available) return null;
  if (!w.connected || !w.address || !w.addresses) {
    return (
      <button type="button" className="tbtn connect" onClick={() => w.ask(true)} data-testid="connect">
        Connect wallet
      </button>
    );
  }
  return (
    <Menu
      testId="wallet"
      className="acct"
      end
      label={
        <>
          <span className="box f" />
          {w.account === 'council' ? 'Council ' : ''}
          {shortAddr(w.address, 6, 6)}
        </>
      }
    >
      <p>{cfg.net === 'sandbox' ? 'Demo wallet, no key' : 'Anvil dev accounts'}</p>
      {(['user', 'council'] as const).map((a) => (
        <button key={a} type="button" role="menuitemradio" aria-checked={w.account === a} onClick={() => w.connect(a)} data-testid={`account-${a}`}>
          <b>{ACCOUNT_NAME[a]}</b>
          <span>{shortAddr(w.addresses![a])}</span>
        </button>
      ))}
      <Balances address={w.address} />
      <button type="button" onClick={w.disconnect} data-testid="disconnect">
        <b>Disconnect</b>
      </button>
    </Menu>
  );
}

/** The connect dialog: one wallet to choose, the demo wallet. */
export function ConnectDialog() {
  const { cfg } = useApp();
  const w = useWallet();
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (w.asking && !d.open) d.showModal();
    if (!w.asking && d.open) d.close();
  }, [w.asking]);
  if (!w.addresses) return null;
  const sandbox = cfg.net === 'sandbox';
  return (
    <dialog ref={ref} className="sk dlg" onClose={() => w.ask(false)} onClick={(e) => e.target === ref.current && w.ask(false)} aria-labelledby="connect-title" data-testid="connect-dialog">
      <div className="in">
        <header>
          <h2 id="connect-title">Connect a wallet</h2>
          <button type="button" className="x" onClick={() => w.ask(false)} aria-label="Close">
            Close
          </button>
        </header>
        <button type="button" className="pick" onClick={() => w.connect('user')} data-testid="wallet-demo" autoFocus>
          <span className="box f" aria-hidden="true" />
          <span>
            <b>{sandbox ? 'Demo wallet' : 'Anvil account 0'}</b>
            <span className="hash">{shortAddr(w.addresses.user, 6, 6)}</span>
          </span>
          <span className="lbl">{sandbox ? 'Sandbox' : 'Devnet'}</span>
        </button>
        <p className="note">{sandbox ? 'It holds no key. The sandbox chain runs in this tab and signs nothing.' : "One of Anvil's public test keys. It works on the local devnet only."}</p>
      </div>
    </dialog>
  );
}
