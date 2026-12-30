import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AppStateConflictError,
  loadAppStateWithRevision,
  saveAppStateIfRevision,
} from '../appDb';
import {
  DEFAULT_MAX_DOWNLOAD_BYTES,
  getDriveFileMetadata,
  moveDriveFilesWithLog,
  moveDriveFileWithLog,
  downloadDriveFileBytes,
  runWithUndoLock,
  undoLastMove,
} from '../googleDriveService';
import * as appDb from '../appDb';

async function clearMoveLog() {
  const rows = await appDb.getMoveLogEntries();
  const ids = rows.map(r => r.id).filter((id): id is number => typeof id === 'number');
  if (ids.length > 0) await appDb.removeMoveLogEntries(ids);
}

describe('Phase 15 main guards (adapted to Phase 1.5 API)', () => {
  beforeEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    await clearMoveLog();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('uses an atomic per-key revision to reject stale cross-tab writes', async () => {
    const first = await loadAppStateWithRevision<{ value: string }>('files');
    const nextRevision = await saveAppStateIfRevision('files', { value: 'tab-a' }, first.revision);
    expect(nextRevision).toBe(first.revision + 1);

    await expect(
      saveAppStateIfRevision('files', { value: 'stale-tab-b' }, first.revision)
    ).rejects.toMatchObject({
      name: 'AppStateConflictError',
      key: 'files',
      expectedRevision: first.revision,
      currentRevision: nextRevision,
    });

    try {
      await saveAppStateIfRevision('files', { value: 'stale-tab-b' }, first.revision);
    } catch (err) {
      expect(err).toBeInstanceOf(AppStateConflictError);
    }

    const current = await loadAppStateWithRevision<{ value: string }>('files');
    expect(current).toEqual({ value: { value: 'tab-a' }, revision: nextRevision });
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

  it('fails closed in a browser when Web Locks are unavailable and reports a clear reason', async () => {
    vi.stubGlobal('window', {});
    vi.stubGlobal('navigator', {});
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      runWithUndoLock(
        async () => 'unsafe',
        reason => {
          const err = new Error(
            reason === 'locks_unavailable'
              ? 'Web Locks unavailable; operation blocked.'
              : 'Operation busy.'
          ) as Error & { busy?: boolean; locksUnavailable?: boolean };
          err.busy = true;
          err.locksUnavailable = reason === 'locks_unavailable';
          throw err;
        }
      )
    ).rejects.toMatchObject({ busy: true, locksUnavailable: true });

    await expect(
      moveDriveFileWithLog('token', {
        batchId: 'b-nolock',
        fileId: 'file-1',
        fileName: 'File.txt',
        newParentId: 'dest',
        oldParents: ['source'],
      })
    ).rejects.toMatchObject({
      busy: true,
      locksUnavailable: true,
      message: expect.stringMatching(/Web Locks/i),
    });

    const batchRes = await moveDriveFilesWithLog('token', [
      {
        batchId: 'b-nolock-batch',
        fileId: 'file-1',
        fileName: 'File.txt',
        newParentId: 'dest',
        oldParents: ['source'],
      },
    ]);
    expect(batchRes.busy).toBe(true);
    expect(batchRes.locksUnavailable).toBe(true);

    const undoRes = await undoLastMove('token');
    expect(undoRes.busy).toBe(true);
    expect(undoRes.locksUnavailable).toBe(true);

    expect(fetchMock).not.toHaveBeenCalled();
  });

  // Intentionally dropped from main PR #14:
  // "uses the Drive ETag as an If-Match guard when the API provides one"
  // Official Google Drive API v3 docs do NOT document an `etag` field on the File resource
  // (https://developers.google.com/workspace/drive/api/reference/rest/v3/files) or an
  // `If-Match` precondition on `files.update`
  // (https://developers.google.com/workspace/drive/api/reference/rest/v3/files/update).

  it('enforces the 100 MiB streaming limit while preserving AbortSignal and HTTP status', async () => {
    expect(DEFAULT_MAX_DOWNLOAD_BYTES).toBe(100 * 1024 * 1024);

    const controller = new AbortController();
    const cancelSpy = vi.fn().mockResolvedValue(undefined);
    const fetchMock = vi.fn()
      // 1. Small download passes AbortSignal cleanly
      .mockResolvedValueOnce(
        new Response(new Uint8Array([1, 2, 3]), {
          status: 200,
          headers: { 'Content-Type': 'application/octet-stream' },
        })
      )
      // 2. Content-Length over limit fails before reading body
      .mockResolvedValueOnce(
        new Response(new Uint8Array([1, 2, 3]), {
          status: 200,
          headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': '10' },
        })
      )
      // 3. Streamed chunks over limit without Content-Length cancel reader immediately
      .mockResolvedValueOnce(
        new Response(
          new ReadableStream<Uint8Array>({
            pull(streamController) {
              streamController.enqueue(new Uint8Array([1, 2, 3]));
            },
            cancel: cancelSpy,
          }),
          {
            status: 200,
            headers: { 'Content-Type': 'application/octet-stream' },
          }
        )
      )
      // 4. Non-OK response preserves error.status
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: { message: 'Missing file' } }), {
          status: 404,
          headers: { 'Content-Type': 'application/json' },
        })
      );
    vi.stubGlobal('fetch', fetchMock);

    const okRes = await downloadDriveFileBytes(
      'token',
      'file-3',
      'application/octet-stream',
      controller.signal,
      4
    );
    expect(new Uint8Array(okRes.bytes)).toEqual(new Uint8Array([1, 2, 3]));
    expect(fetchMock.mock.calls[0][1]?.signal).toBe(controller.signal);

    await expect(
      downloadDriveFileBytes('token', 'file-3', 'application/octet-stream', undefined, 4)
    ).rejects.toThrow(/offline cache limit/i);

    await expect(
      downloadDriveFileBytes('token', 'file-3', 'application/octet-stream', undefined, 4)
    ).rejects.toThrow(/offline cache limit/i);
    expect(cancelSpy).toHaveBeenCalledTimes(1);

    await expect(
      downloadDriveFileBytes('token', 'file-3', 'application/octet-stream')
    ).rejects.toMatchObject({ status: 404 });
  });
});
