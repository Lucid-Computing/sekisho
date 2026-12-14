// What anyone, and the council, may do to a withdrawal at the gate. Council actions require the council account.
import { useMemo } from 'react';
import { useActions } from '../state/actions';
import { useApp } from '../state/app';
import { useWallet } from '../state/wallet';

export function useRowOps() {
  const { devnet } = useApp();
  const { run } = useActions();
  const wallet = useWallet();
  const isCouncil = wallet.connected && wallet.account === 'council';
  return useMemo(() => {
    const op = (id: bigint, fn: (id: bigint) => Promise<unknown>) => run(`row:${id.toString()}`, () => fn(id));
    return {
      available: devnet !== null,
      cancel: (id: bigint) => (isCouncil ? op(id, (i) => devnet!.cancel(i)) : Promise.resolve(false)),
      release: (id: bigint) => (isCouncil ? op(id, (i) => devnet!.releaseEarly(i)) : Promise.resolve(false)),
      escalate: (id: bigint) => op(id, (i) => devnet!.escalate(i)),
      finalize: (id: bigint) => op(id, (i) => devnet!.finalize(i)),
    };
  }, [devnet, run, isCouncil]);
}
