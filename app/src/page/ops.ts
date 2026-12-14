// What anyone, and the council, may do to a withdrawal at the gate. The council's two actions are sent as
// the council (in the sandbox: its address, nothing is signed; on Anvil: its dev key) whoever is connected:
// the page shows them in the council's own frame.
import { useMemo } from 'react';
import { useActions } from '../state/actions';
import { useApp } from '../state/app';

export function useRowOps() {
  const { devnet } = useApp();
  const { run } = useActions();
  return useMemo(() => {
    const op = (id: bigint, fn: (id: bigint) => Promise<unknown>) => run(`row:${id.toString()}`, () => fn(id));
    return {
      available: devnet !== null,
      cancel: (id: bigint) => op(id, (i) => devnet!.cancel(i)),
      release: (id: bigint) => op(id, (i) => devnet!.releaseEarly(i)),
      escalate: (id: bigint) => op(id, (i) => devnet!.escalate(i)),
      finalize: (id: bigint) => op(id, (i) => devnet!.finalize(i)),
    };
  }, [devnet, run]);
}
