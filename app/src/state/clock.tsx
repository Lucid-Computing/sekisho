// The chain's clock, in two readings.
//   useChainNow   second by second, for what is shown: the sandbox chain's own clock; on a devnet or a public
//                 chain the latest block's timestamp plus the seconds since the app read it (an estimate).
//   useBlockTime  the latest block's timestamp: what the gate sees when a call is simulated now. Whether a
//                 grace period or a lock is over is decided on this one, so a button is never offered a few
//                 seconds before the gate would take it. In the sandbox it moves in 12 second slots.
import { createContext, useContext, useEffect, useMemo, useSyncExternalStore, type ReactNode } from 'react';
import { useApp } from './app';
import { useFeed } from './feed';

class ChainClock {
  private base?: bigint;
  private at = 0;
  private readonly listeners = new Set<() => void>();
  private timer?: number;
  private readonly own?: () => bigint;
  private readonly ownBlock?: () => bigint;

  constructor(own?: () => bigint, ownBlock?: () => bigint) {
    this.own = own;
    this.ownBlock = ownBlock;
  }

  /** The latest block's timestamp, as the feed just read it. */
  sync(chainTime: bigint | undefined) {
    this.base = chainTime;
    this.at = Date.now();
    this.emit();
  }

  private emit() {
    for (const fn of this.listeners) fn();
  }

  readonly now = (): bigint | undefined => {
    if (this.own) return this.own();
    if (this.base === undefined) return undefined;
    return this.base + BigInt(Math.max(0, Math.floor((Date.now() - this.at) / 1000)));
  };

  readonly block = (): bigint | undefined => (this.ownBlock ? this.ownBlock() : this.base);

  readonly subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    if (this.timer === undefined) this.timer = window.setInterval(() => this.emit(), 500);
    return () => {
      this.listeners.delete(fn);
      if (this.listeners.size === 0 && this.timer !== undefined) {
        window.clearInterval(this.timer);
        this.timer = undefined;
      }
    };
  };
}

const Ctx = createContext<ChainClock | null>(null);

export function ClockProvider({ children }: { children: ReactNode }) {
  const { sandbox } = useApp();
  const feed = useFeed();
  const clock = useMemo(
    () =>
      sandbox
        ? new ChainClock(
            () => sandbox.chain.now(),
            () => sandbox.chain.timeOf(sandbox.chain.head()),
          )
        : new ChainClock(),
    [sandbox],
  );
  useEffect(() => clock.sync(feed.chainTime), [clock, feed.chainTime]);
  return <Ctx.Provider value={clock}>{children}</Ctx.Provider>;
}

/** The chain's time now, in seconds; undefined until the first block has been read. */
export function useChainNow(): bigint | undefined {
  const clock = useContext(Ctx);
  if (!clock) throw new Error('ClockProvider missing');
  return useSyncExternalStore(clock.subscribe, clock.now);
}

/** The latest block's timestamp: the time a call simulated now would see. */
export function useBlockTime(): bigint | undefined {
  const clock = useContext(Ctx);
  if (!clock) throw new Error('ClockProvider missing');
  return useSyncExternalStore(clock.subscribe, clock.block);
}
