import { describe, it, expect, beforeEach } from 'vitest';
import { useApp } from '../store';
import { applySnapshotOnlinePaths } from './remote-snapshot';

beforeEach(() => {
  useApp.setState({
    ready: false,
    ompExited: false,
    currentSessionPath: undefined,
    procStateMap: {},
    isStreaming: false,
    isAborting: false,
  });
});

describe('applySnapshotOnlinePaths', () => {
  it('sets ready=true and marks onlinePaths sessions as online', () => {
    const res = applySnapshotOnlinePaths({ onlinePaths: ['/path/to/session'] });

    const st = useApp.getState();
    expect(res.currentOnline).toBe(false);
    expect(st.ready).toBe(true);
    expect(st.procStateMap['/path/to/session']?.status).toBe('online');
  });

  it('matches currentSessionPath case-insensitively on Windows paths and clears ompExited', () => {
    useApp.setState({
      currentSessionPath: 'D:\\proj\\s1.jsonl',
      ompExited: 1,
    });

    const res = applySnapshotOnlinePaths({ onlinePaths: ['d:/proj/s1.jsonl'] });

    const st = useApp.getState();
    expect(res.currentOnline).toBe(true);
    expect(st.ready).toBe(true);
    expect(st.ompExited).toBeNull();
    expect(st.procStateMap['D:\\proj\\s1.jsonl']?.status).toBe('online');
  });

  it('resets stale online and streaming sessions absent from onlinePaths to offline', () => {
    useApp.setState({
      ready: true,
      currentSessionPath: '/path/to/stale',
      isStreaming: true,
      isAborting: true,
      procStateMap: {
        '/path/to/stale': {
          status: 'online',
          isStreaming: true,
          isAborting: true,
          stuckSince: 123,
          reconFailCount: 2,
        },
        '/path/to/alive': {
          status: 'online',
          isStreaming: false,
          isAborting: false,
        },
      },
    });

    const res = applySnapshotOnlinePaths({ onlinePaths: ['/path/to/alive'] });

    const st = useApp.getState();
    expect(res.currentOnline).toBe(false);
    expect(st.procStateMap['/path/to/stale']).toMatchObject({
      status: 'offline',
      isStreaming: false,
      isAborting: false,
      stuckSince: undefined,
      reconFailCount: 0,
    });
    expect(st.isStreaming).toBe(false);
    expect(st.isAborting).toBe(false);
    expect(st.procStateMap['/path/to/alive']?.status).toBe('online');
  });

  it('keeps ready=false on empty onlinePaths while clearing stale online entries', () => {
    useApp.setState({
      ready: false,
      procStateMap: {
        '/path/to/old': { status: 'online', isStreaming: true, isAborting: false },
      },
    });

    const res = applySnapshotOnlinePaths({ onlinePaths: [] });

    const st = useApp.getState();
    expect(res.currentOnline).toBe(false);
    expect(st.ready).toBe(false);
    expect(st.procStateMap['/path/to/old']).toMatchObject({
      status: 'offline',
      isStreaming: false,
      isAborting: false,
    });
  });
});
