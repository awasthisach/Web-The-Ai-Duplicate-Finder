import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AppStateConflictError,
  loadAppStateWithRevision,
  saveAppStateIfRevision,
} from '../appDb';
import {
  getDriveFileMetadata,
  moveDriveFileWithLog,
  downloadDriveFileBytes,
  runWithUndoLock,
} from '../googleDriveService';
import * as appDb from '../appDb';

describe('Phase 15 reliability guards', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('uses an atomic per-key revision to reject stale cross-tab writes', async () => {
    const first = await loadAppStateWithRevision<{ value: string }>('files');
    expect(first.revision).toBe(0);

    const nextRevision = await saveAppStateIfRevision('files', { value: 'tab-a' }, first.revision);
    expect(nextRevision).toBe(1);

    await expect(
      saveAppStateIfRevision('files', { value: 'stale-tab-b' }, first.revision)
    ).rejects.toMatchObject({
      name: 'AppStateConflictError',
      key: 'files',
      expectedRevision: 0,
      actualRevision: 1,
    });

    try {
      await saveAppStateIfRevision('files', { value: 'stale-tab-b' }, first.revision);
    } catch (err) {
      expect(err).toBeInstanceOf(AppStateConflictError);
    }

    const current = await loadAppStateWithRevision<{ value: string }>('files');
    expect(current).toEqual({ value: { value: 'tab-a' }, revision: 1 });
  });

  it('returns Drive HTTP status from authoritative metadata failures', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ error: { message: 'Unauthorized' } }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' },
      })
    ));

    await expect(getDriveFileMetadata('token', 'file-1')).rejects.toMatchObject({ status: 401 });
  });

  it('fails a Move closed when authoritative parents differ from the UI snapshot', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ id: 'file-1', parents: ['remote-parent'], modifiedTime: '2' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    );
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(appDb, 'addMoveLogEntries');

    await expect(moveDriveFileWithLog('token', {
      batchId: 'b1',
      fileId: 'file-1',
      fileName: 'File.txt',
      newParentId: 'dest',
      oldParents: ['stale-parent'],
      expectedModifiedTime: '2',
    })).rejects.toMatchObject({ conflict: true });

    expect(appDb.addMoveLogEntries).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('retains a pending WAL when a remote Move has an ambiguous failure', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({
        id: 'file-2', parents: ['source'], modifiedTime: '1',
      }), { status: 200, headers: { 'Content-Type': 'application/json' } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        error: { message: 'gateway timeout' },
      }), { status: 504, headers: { 'Content-Type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(moveDriveFileWithLog('token', {
      batchId: 'b2',
      fileId: 'file-2',
      fileName: 'File.txt',
      newParentId: 'dest',
      oldParents: ['source'],
      expectedModifiedTime: '1',
    })).rejects.toMatchObject({ pendingRetained: true });

    const entries = await appDb.getMoveLogEntries();
    expect(entries).toHaveLength(1);
    expect(entries[0].status).toBe('pending');
  });

  it('fails closed in a browser when Web Locks are unavailable', async () => {
    vi.stubGlobal('window', {});
    vi.stubGlobal('navigator', {});
    await expect(
      runWithUndoLock(
        async () => 'unsafe',
        () => {
          const err = new Error('Web Locks unavailable; operation blocked.') as Error & { busy?: boolean };
          err.busy = true;
          throw err;
        }
      )
    ).rejects.toMatchObject({ busy: true });
  });

  it('omits undocumented If-Match header on Drive v3 PATCH even when response includes ETag', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ id: 'file-etag', parents: ['source'], modifiedTime: '1' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json', ETag: '"etag-1"' },
        })
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ id: 'file-etag', parents: ['dest'] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      );
    vi.stubGlobal('fetch', fetchMock);

    await moveDriveFileWithLog('token', {
      batchId: 'etag-batch',
      fileId: 'file-etag',
      fileName: 'ETag.txt',
      newParentId: 'dest',
      oldParents: ['source'],
      expectedModifiedTime: '1',
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect((fetchMock.mock.calls[0][1] as RequestInit).method).toBe('GET');
    const patchInit = fetchMock.mock.calls[1][1] as RequestInit;
    expect(patchInit.method).toBe('PATCH');
    expect((patchInit.headers as Record<string, string>)['If-Match']).toBeUndefined();
  });

  it('passes AbortSignal into Drive byte downloads', async () => {
    const controller = new AbortController();
    const fetchMock = vi.fn()
      .mockImplementation(() =>
        Promise.resolve(
          new Response(new Uint8Array([1, 2, 3]), {
            status: 200,
            headers: { 'Content-Type': 'application/octet-stream' },
          })
        )
      );
    vi.stubGlobal('fetch', fetchMock);

    await downloadDriveFileBytes('token', 'file-3', 'application/octet-stream', controller.signal, 4);
    expect(fetchMock.mock.calls[0][1]?.signal).toBe(controller.signal);
    await expect(
      downloadDriveFileBytes('token', 'file-3', 'application/octet-stream', undefined, 2)
    ).rejects.toThrow('offline cache limit');
  });
});
