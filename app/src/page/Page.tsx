// The page: the widget, floating above the stage. The stage is dropped on a narrow or a low window.
import { useEffect, useMemo } from 'react';
import { sceneOf } from '../stage/scene';
import { useApp } from '../state/app';
import { useFeed } from '../state/feed';
import { PageModelProvider, usePage } from './model';
import { Stage } from './Stage';
import { Widget } from './Widget';

function Inner() {
  const { cfg } = useApp();
  const feed = useFeed();
  const m = usePage();
  const { geo } = m;

  useEffect(() => {
    const root = document.documentElement;
    root.classList.toggle('staged', geo.stage);
    root.style.setProperty('--wtop', `${geo.widgetTop}px`);
    root.style.setProperty('--wmax', `${geo.widgetMax}px`);
    return () => root.classList.remove('staged');
  }, [geo]);

  const { numbers, row, replay, mode, gate, form } = m;
  const draft = m.step === 1 && m.connected ? form.amount : undefined;
  const scene = useMemo(
    () =>
      sceneOf({
        token: cfg.deployment.weth,
        symbol: m.symbol,
        decimals: m.decimals,
        vaultBalance: numbers.vault,
        totalDeposited: numbers.deposited,
        fastOutflow24h: numbers.fastOutflow24h,
        capBps: feed.params?.fastCapBps,
        wallet: m.userWallet,
        walletBalance: numbers.userHeld,
        rows: feed.rows,
        current: row ? row.id : null,
        // The scene does not depend on the grace period: the widget's foot does.
        flow: { row, replay, mode, gate, graceOver: false },
        digest: m.run?.digest,
        draft,
        mock: m.mock,
        cells: geo.cells,
      }),
    [geo.cells, cfg.deployment.weth, m.symbol, m.decimals, numbers.vault, numbers.deposited, numbers.fastOutflow24h, numbers.userHeld, feed.params?.fastCapBps, m.userWallet, feed.rows, row, replay, mode, gate, m.run?.digest, draft, m.mock],
  );

  return (
    <main id="main">
      <Widget />
      {/* A new box size is a new drawing: the stage starts over, settled, in the new size. */}
      {geo.stage && <Stage key={geo.size} geo={geo} scene={scene} onEvent={m.stageEvent} />}
    </main>
  );
}

export function Page() {
  return (
    <PageModelProvider>
      <Inner />
    </PageModelProvider>
  );
}
