import { useApp, findByNormalizedKey } from '../store';
import { cwdKey, pathsEqual } from './path-key';
import type { RemoteStateSnapshot } from '../../shared/remote-types';

/**
 * Reconcile `snap.onlinePaths` from `/api/state/snapshot` into `useApp` (`procStateMap`, `ready`,
 * `ompExited`), clearing stale `'online'` entries that are no longer alive in the main process pool.
 */
export function applySnapshotOnlinePaths(
  snap: Pick<RemoteStateSnapshot, 'onlinePaths'>,
): { currentOnline: boolean } {
  const onlinePaths = Array.isArray(snap.onlinePaths) ? snap.onlinePaths.filter(Boolean) : [];
  const onlineNormalized = new Set(onlinePaths.map((p) => cwdKey(p)));
  const st = useApp.getState();

  for (const p of onlinePaths) {
    if (findByNormalizedKey(st.procStateMap, p)?.status !== 'online') {
      st.setProcState(p, { status: 'online' });
    }
  }

  for (const [existingPath, ps] of Object.entries(st.procStateMap)) {
    if (ps.status === 'online' && !onlineNormalized.has(cwdKey(existingPath))) {
      st.setProcState(existingPath, {
        status: 'offline',
        isStreaming: false,
        isAborting: false,
        stuckSince: undefined,
        reconFailCount: 0,
      });
      if (st.currentSessionPath && pathsEqual(existingPath, st.currentSessionPath)) {
        st.setState({ isStreaming: false, isAborting: false });
      }
    }
  }

  const latest = useApp.getState();
  const curPath = latest.currentSessionPath;
  const currentOnline = Boolean(curPath && onlineNormalized.has(cwdKey(curPath)));

  if (currentOnline && curPath && latest.procStateMap[curPath]?.status !== 'online') {
    latest.setProcState(curPath, { status: 'online' });
  }

  if (onlinePaths.length > 0) {
    latest.setReady(true);
    if (currentOnline) {
      latest.setOmpExited(null);
    }
  }

  return { currentOnline };
}
