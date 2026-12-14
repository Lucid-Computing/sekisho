// The stage band: an element for the canvas engine (stage/engine.ts), fed the geometry and the scene.
import { useEffect, useEffectEvent, useRef } from 'react';
import { StageEngine } from '../stage/engine';
import type { Geo } from '../stage/layout';
import type { Scene } from '../stage/scene';
import { reducedMotion } from './model';

export function Stage({ geo, scene, onEvent }: { geo: Geo; scene: Scene; onEvent: (kind: 'check' | 'settled', id: string) => void }) {
  const root = useRef<HTMLDivElement>(null);
  const engine = useRef<StageEngine | null>(null);
  const tell = useEffectEvent(onEvent);
  useEffect(() => {
    const e = new StageEngine(root.current!, reducedMotion());
    e.onEvent = (kind, id) => tell(kind, id);
    engine.current = e;
    // For the checks played in a browser.
    (window as unknown as { __stage?: () => unknown }).__stage = () => e.debug();
    return () => {
      e.destroy();
      engine.current = null;
    };
  }, []);
  useEffect(() => engine.current?.resize(geo), [geo]);
  useEffect(() => engine.current?.update(scene), [scene]);
  return <div className="sk stage" ref={root} aria-hidden="true" data-testid="stage" />;
}
