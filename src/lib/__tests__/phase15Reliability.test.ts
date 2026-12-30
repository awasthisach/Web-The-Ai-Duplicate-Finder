import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as appDb from '../appDb';
import {
  downloadDriveFileBytes,
  fetchGoogleDriveData,
  getDriveFileMetadata,
  listSharedDrives,
  moveDriveFilesWithLog,
  moveDriveFileWithLog,
  runWithUndoLock,
  undoLastMove,
} from '../googleDriveService';
import type { DriveFile, VaultFile } from '../../types';

async function clearMoveLog() {
  const rows = await appDb.getMoveLogEntries();
  const ids = rows.map(r => r.id).filter((id): id is number => typeof id === 'number');
  if (ids.length > 0) await appDb.removeMoveLogEntries(ids);
}

async function putRawLegacyState(key: string, value: unknown, deleteRevKey = true) {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open('DriveSemanticAppDB', 2);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains('appState')) {
        req.result.createObjectStore('appState');
      }
      if (!req.result.objectStoreNames.contains('moveLog')) {
        const logStore = req.result.createObjectStore('moveLog', {
          keyPath: 'id',
          autoIncrement: true,
        });
        logStore.createIndex('batchId', 'batchId', { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction('appState', 'readwrite');
    const store = tx.objectStore('appState');
    store.put(value, key);
    if (deleteRevKey) store.delete(`${key}__rev`);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
  db.close();
}

function makeDriveFile(id: string, name: string): DriveFile {
  return {
    id,
    name,
    mimeType: 'application/pdf',
    size: 1024,
    modifiedTime: '2026-12-01T00:00:00Z',
    createdTime: '2026-11-01T00:00:00Z',
    category: 'pdf',
    isOffline: false,
    isEncrypted: false,
    contentHash: '',
    tags: [],
    semanticSummary: '',
    starred: false,
    isGoogleDriveItem: true,
    parents: ['p1'],
  };
}

describe('Phase 1.5 — Cross-tab appState atomic revision guard', () => {
  it('rejects stale files write without overwriting newer tab state (DB version remains 2)', async () => {
    const initial = [makeDriveFile('f0', 'Initial.pdf')];
    await appDb.saveAppState('files', initial);

    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open('DriveSemanticAppDB');
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    try {
      expect(db.version).toBe(2);
    } finally {
      db.close();
    }

    const tabA = await appDb.loadAppStateWithRevision<DriveFile[]>('files');
    const tabB = await appDb.loadAppStateWithRevision<DriveFile[]>('files');
    expect(tabA.revision).toBe(tabB.revision);

    const bFiles = [...(tabB.value || []), makeDriveFile('fB', 'TabB.pdf')];
    const nextRev = await appDb.saveAppStateIfRevision('files', bFiles, tabB.revision);
    expect(nextRev).toBe(tabB.revision + 1);

    const aFiles = [...(tabA.value || []), makeDriveFile('fA', 'TabA-stale.pdf')];
    await expect(
      appDb.saveAppStateIfRevision('files', aFiles, tabA.revision)
    ).rejects.toBeInstanceOf(appDb.AppStateConflictError);

    const after = await appDb.loadAppStateWithRevision<DriveFile[]>('files');
    expect(after.revision).toBe(nextRev);
    expect(after.value?.map(f => f.id)).toEqual(['f0', 'fB']);
  });

  it('rejects stale Vault write and keeps Vault v1/v2 records opaque and intact', async () => {
    const v1: VaultFile = {
      id: 'v1',
      name: 'LegacyNote',
      encryptedData: 'opaque-v1-cipher',
      iv: 'iv1',
      salt: 'salt1',
      size: 10,
      createdTime: '2026-10-01T00:00:00Z',
      category: 'document',
      tags: ['legacy'],
    };
    const v2: VaultFile = {
      id: 'v2',
      formatVersion: 2,
      name: 'Encrypted note',
      encryptedData: 'opaque-v2-cipher',
      iv: 'iv2',
      salt: 'salt2',
      size: 20,
      createdTime: '2026-12-01T00:00:00Z',
      category: 'document',
      tags: [],
    };
    await appDb.saveAppState('vault', [v1]);

    const tabA = await appDb.loadAppStateWithRevision<VaultFile[]>('vault');
    const tabB = await appDb.loadAppStateWithRevision<VaultFile[]>('vault');
    await appDb.saveAppStateIfRevision('vault', [v1, v2], tabB.revision);

    await expect(
      appDb.saveAppStateIfRevision('vault', [], tabA.revision)
    ).rejects.toBeInstanceOf(appDb.AppStateConflictError);

    const persisted = await appDb.loadAppState<VaultFile[]>('vault');
    expect(persisted).toEqual([v1, v2]);
  });

  it('reads legacy appState records without revision metadata as revision 0 and upgrades atomically', async () => {
    const legacyFiles = [makeDriveFile('legacy-1', 'OldRecord.pdf')];
    await putRawLegacyState('files', legacyFiles, true);

    const loaded = await appDb.loadAppStateWithRevision<DriveFile[]>('files');
    expect(loaded.revision).toBe(0);
    expect(loaded.value).toEqual(legacyFiles);

    const updated = [...legacyFiles, makeDriveFile('legacy-2', 'New.pdf')];
    const nextRev = await appDb.saveAppStateIfRevision('files', updated, loaded.revision);
    expect(nextRev).toBe(1);

    // Blind saveAppState must also advance the revision so stale CAS writes fail
    await appDb.saveAppState('files', [makeDriveFile('blind-1', 'Blind.pdf')]);
    await expect(
      appDb.saveAppStateIfRevision('files', legacyFiles, nextRev)
    ).rejects.toBeInstanceOf(appDb.AppStateConflictError);
  });
});

describe('Phase 1.5 — Move / Undo shared serialization lock & TOCTOU guards', () => {
  beforeEach(clearMoveLog);

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('serializes moveDriveFileWithLog and undoLastMove on the exact same lock identity', async () => {
    const lockNames: string[] = [];
    const mockLocks = {
      request: vi.fn((name: string, _opts: unknown, cb: (lock: null) => unknown) => {
        lockNames.push(name);
        return cb(null);
      }),
    };
    vi.stubGlobal('navigator', { locks: mockLocks });
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      moveDriveFileWithLog('tok', {
        batchId: 'b1',
        fileId: 'f1',
        fileName: 'A.pdf',
        newParentId: 'dest',
        oldParents: ['src'],
      })
    ).rejects.toMatchObject({ busy: true });

    const batchRes = await moveDriveFilesWithLog('tok', [
      {
        batchId: 'b2',
        fileId: 'f1',
        fileName: 'A.pdf',
        newParentId: 'dest',
        oldParents: ['src'],
      },
    ]);
    expect(batchRes.busy).toBe(true);

    const undoRes = await undoLastMove('tok');
    expect(undoRes.busy).toBe(true);

    expect(lockNames).toHaveLength(3);
    expect(new Set(lockNames).size).toBe(1);
    expect(lockNames[0]).toBe('drive-semantic-undo-move');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('prevents concurrent Move vs Move and Move vs Undo in-process', async () => {
    let releaseGet!: () => void;
    const getGate = new Promise<void>(resolve => {
      releaseGet = resolve;
    });

    const fetchMock = vi.fn().mockImplementation(async (_url: RequestInfo | URL, init?: RequestInit) => {
      if ((init?.method || 'GET').toUpperCase() === 'GET') {
        await getGate;
        return new Response(
          JSON.stringify({ id: 'f1', parents: ['src-1'], modifiedTime: '2026-12-01T00:00:00Z' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify({ id: 'f1', parents: ['dest-1'] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const firstMove = moveDriveFileWithLog('tok', {
      batchId: 'b-conc',
      fileId: 'f1',
      fileName: 'First.pdf',
      newParentId: 'dest-1',
      oldParents: ['src-1'],
    });

    // While firstMove is in flight, both a second Move and an Undo must fail fast as busy.
    await expect(
      moveDriveFileWithLog('tok', {
        batchId: 'b-conc-2',
        fileId: 'f2',
        fileName: 'Second.pdf',
        newParentId: 'dest-1',
        oldParents: ['src-1'],
      })
    ).rejects.toMatchObject({ busy: true });

    const concurrentUndo = await undoLastMove('tok');
    expect(concurrentUndo.busy).toBe(true);

    releaseGet();
    const res = await firstMove;
    expect(res.parents).toEqual(['dest-1']);

    // Lock is released once the first Move completes.
    const lockAvailable = await runWithUndoLock(async () => true, () => false);
    expect(lockAvailable).toBe(true);
  });

  it('blocks Move without WAL write or PATCH when live parents or modifiedTime drifted (TOCTOU)', async () => {
    const fetchMock = vi.fn().mockImplementation(async (_url: RequestInfo | URL, init?: RequestInit) => {
      if ((init?.method || 'GET').toUpperCase() === 'PATCH') {
        throw new Error('PATCH must NOT run on stale snapshot');
      }
      return new Response(
        JSON.stringify({
          id: 'f-drift',
          parents: ['external-folder'],
          modifiedTime: '2026-12-02T00:00:00Z',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      moveDriveFileWithLog('tok', {
        batchId: 'b-drift',
        fileId: 'f-drift',
        fileName: 'Drifted.pdf',
        newParentId: 'dest-1',
        oldParents: ['old-folder'],
      })
    ).rejects.toMatchObject({ conflict: true });

    await expect(
      moveDriveFileWithLog('tok', {
        batchId: 'b-rev',
        fileId: 'f-drift',
        fileName: 'Drifted.pdf',
        newParentId: 'dest-1',
        oldParents: ['external-folder'],
        expectedModifiedTime: '2026-12-01T00:00:00Z',
      })
    ).rejects.toMatchObject({ conflict: true });

    expect(await appDb.getMoveLogEntries()).toHaveLength(0);
    expect(fetchMock.mock.calls.every(([, init]) => (init?.method || 'GET').toUpperCase() === 'GET')).toBe(true);
  });

  it('fails closed when pre-move live metadata GET returns 404 or 401', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: { message: 'File not found' } }), { status: 404 })
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: { message: 'Custom auth error' } }), { status: 401 })
      );
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      moveDriveFileWithLog('tok', {
        batchId: 'b-404',
        fileId: 'missing',
        fileName: 'Gone.pdf',
        newParentId: 'dest-1',
        oldParents: ['src-1'],
      })
    ).rejects.toMatchObject({ status: 404 });

    const batch401 = await moveDriveFilesWithLog('tok', [
      {
        batchId: 'b-401',
        fileId: 'f1',
        fileName: 'One.pdf',
        newParentId: 'dest-1',
        oldParents: ['src-1'],
      },
      {
        batchId: 'b-401',
        fileId: 'f2',
        fileName: 'Two.pdf',
        newParentId: 'dest-1',
        oldParents: ['src-1'],
      },
    ]);
    expect(batch401.authExpiredError?.status).toBe(401);
    expect(batch401.failed).toHaveLength(1);
    expect(await appDb.getMoveLogEntries()).toHaveLength(0);
  });
});

describe('Phase 1.5 — AbortSignal & HTTP status propagation', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('attaches HTTP status to fetchGoogleDriveData, getDriveFileMetadata, and downloadDriveFileBytes errors', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: { message: 'Token rejected' } }), { status: 401 })
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: { message: 'Forbidden' } }), { status: 403 })
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: { message: 'Not found' } }), { status: 404 })
      );
    vi.stubGlobal('fetch', fetchMock);

    await expect(fetchGoogleDriveData('tok')).rejects.toMatchObject({ status: 401 });
    await expect(getDriveFileMetadata('tok', 'f1')).rejects.toMatchObject({ status: 403 });
    await expect(downloadDriveFileBytes('tok', 'f1', 'application/pdf')).rejects.toMatchObject({ status: 404 });
  });

  it('propagates AbortSignal and rethrows AbortError in listSharedDrives', async () => {
    const controller = new AbortController();
    controller.abort();
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    await expect(listSharedDrives('tok', controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    await expect(fetchGoogleDriveData('tok', { signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' });
    await expect(downloadDriveFileBytes('tok', 'f1', 'application/pdf', controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
