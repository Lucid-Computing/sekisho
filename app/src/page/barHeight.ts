// The top bar's height, as the browser lays it out: one row on a wide window, two under 900 px. The page's
// geometry (stage/layout.ts) and the Activity panel stand under it.
import { useSyncExternalStore } from 'react';
import { TOP } from '../stage/layout';

const SELECTOR = 'header.sk.top';

function subscribe(fn: () => void) {
  const e = document.querySelector(SELECTOR);
  const ro = e ? new ResizeObserver(fn) : null;
  if (e) ro!.observe(e);
  window.addEventListener('resize', fn);
  return () => {
    ro?.disconnect();
    window.removeEventListener('resize', fn);
  };
}

const height = () => {
  const e = document.querySelector(SELECTOR);
  return e ? Math.round(e.getBoundingClientRect().height) : TOP;
};

export const useTopBarHeight = () => useSyncExternalStore(subscribe, height);
