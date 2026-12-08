import './index.css';
import { render } from 'preact';
import { CuaViewer, type PolyUiApi } from './CuaViewer';

export type { CuaControlAction, CuaFrame, CuaPermissions, CuaStatus, PolyUiApi } from './CuaViewer';
export { CuaViewer } from './CuaViewer';

/**
 * Mounts the Live CUA Viewer into a Poly tab container.
 * Returns a disposer that unmounts Preact cleanly and releases all listeners/timers.
 */
export function mountCuaViewer(container: HTMLElement, api: PolyUiApi): () => void {
  render(<CuaViewer api={api} host={container} />, container);
  return () => {
    render(null, container);
  };
}
