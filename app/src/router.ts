// A small hash router: #/ (the page), #/pass/3 (one withdrawal's details), #/runs (the recorded runs).
// The addresses of the screens the page replaced still open something: #/bridge, #/monitor and #/council
// open the page, #/inspector/3 the details, #/scenarios the runs.
import { useEffect, useState } from 'react';

export type Route = { screen: 'home' } | { screen: 'pass'; id?: bigint } | { screen: 'runs' } | { screen: 'about' };

export function parseHash(hash: string): Route {
  const parts = hash.replace(/^#\/?/, '').split('/').filter(Boolean);
  switch (parts[0]) {
    case 'about':
      return { screen: 'about' };
    case 'runs':
    case 'scenarios':
      return { screen: 'runs' };
    case 'pass':
    case 'inspector':
      return { screen: 'pass', id: parts[1] && /^\d+$/.test(parts[1]) ? BigInt(parts[1]) : undefined };
    default:
      return { screen: 'home' };
  }
}

export function useRoute(): Route {
  const [route, setRoute] = useState(() => parseHash(window.location.hash));
  useEffect(() => {
    const on = () => setRoute(parseHash(window.location.hash));
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);
  return route;
}

/** The details of one withdrawal. */
export function inspectorHref(id: bigint): string {
  return `#/pass/${id.toString()}`;
}
