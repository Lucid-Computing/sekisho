// A small hash router: #/monitor, #/inspector/3, ...
import { useEffect, useState } from 'react';

export type Route =
  | { screen: 'bridge' }
  | { screen: 'monitor' }
  | { screen: 'council' }
  | { screen: 'inspector'; id?: bigint }
  | { screen: 'scenarios' };

export function parseHash(hash: string): Route {
  const parts = hash.replace(/^#\/?/, '').split('/').filter(Boolean);
  switch (parts[0]) {
    case 'bridge':
    case 'council':
    case 'scenarios':
    case 'monitor':
      return { screen: parts[0] };
    case 'inspector':
      return { screen: 'inspector', id: parts[1] && /^\d+$/.test(parts[1]) ? BigInt(parts[1]) : undefined };
    default:
      return { screen: 'monitor' };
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

export function inspectorHref(id: bigint): string {
  return `#/inspector/${id}`;
}
