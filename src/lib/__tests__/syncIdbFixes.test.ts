import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AppStateConflictError,
  loadAppStateWithRevision,
  saveAppState,
  saveAppStateIfRevision,
} from '../appDb';
import { DEMO_FILE_IDS, DEMO_FOLDER_IDS, INITIAL_DEMO_FILES, INITIAL_FOLDERS } from '../demoData';
import { filterNonDemoItems, mergeDriveFolders } from '../driveSync';
import { createRevisionedStatePersister } from '../idbRevisionCoordinator';
import { DriveFile, FolderItem } from '../../types';

function makeFile(id: string, overrides: Partial<DriveFile> = {}): DriveFile {
  return {
    id,
    name: `${id}.txt`,
    mimeType: 'text/plain',
    size: 128,
    modifiedTime: '2026-01-01T00:00:00Z',
    createdTime: '2026-01-01T00:00:00Z',
    category: 'document',
    isOffline: false,
    isEncrypted: false,
    contentHash: `hash-${id}`,
    tags: [],
    semanticSummary: '',
    starred: false,
    ...overrides,
  };
}

function makeFolder(id: string, overrides: Partial<FolderItem> = {}): FolderItem {
  return {
    id,
    name: `Folder ${id}`,
    isGoogleDriveFolder: false,
    ...overrides,
  };
}

async function openRawAppStore(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('DriveSemanticAppDB', 2);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('appState')) {
        db.createObjectStore('appState');
      }
      if (!db.objectStoreNames.contains('moveLog')) {
        const logStore = db.createObjectStore('moveLog', { keyPath: 'id', autoIncrement: true });
        logStore.createIndex('batchId', 'batchId', { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function putRawAppState(key: string, value: unknown): Promise<void> {
  const db = await openRawAppStore();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction('appState', 'readwrite');
    tx.objectStore('appState').put(value, key);
    tx.oncomplete = () => {
      db.close();
      resolve();
    };
    tx.onerror = () => {
      db.close();
      reject(tx.error);
    };
  });
}

async function clearAppStateKeys(): Promise<void> {
  const db = await openRawAppStore();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction('appState', 'readwrite');
    tx.objectStore('appState').clear();
    tx.oncomplete = () => {
      db.close();
      resolve();
    };
    tx.onerror = () => {
      db.close();
      reject(tx.error);
    };
  });
}

describe('Sync, revision, folder merge, and demo persistence fixes', () => {
  beforeEach(async () => {
    await clearAppStateKeys();
  });

  it('skips writing when hydrated files match the baseline (even with a new array reference)', async () => {
    const initial = [makeFile('f1'), makeFile('f2')];
    const saveSpy = vi.fn((val: DriveFile[], rev: number) =>
      saveAppStateIfRevision('files', val, rev)
    );
    const onConflict = vi.fn();
    const onError = vi.fn();

    const persister = createRevisionedStatePersister<DriveFile>({
      saveIfRevision: saveSpy,
      loadWithRevision: () => loadAppStateWithRevision<DriveFile[]>('files'),
      isConflictError: err => err instanceof AppStateConflictError,
      onConflict,
      onError,
    });

    persister.setBaseline(initial, 1);
    // Cloned array and objects with identical content simulate post-hydration render.
    await persister.persist(initial.map(file => ({ ...file })));

    expect(saveSpy).not.toHaveBeenCalled();
    expect(persister.getRevision()).toBe(1);
    expect(onConflict).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });

  it('handles two-tab conflict on files: refreshes revision and preserves both tabs edits', async () => {
    const baseFiles = [makeFile('f1', { name: 'orig-1.txt' }), makeFile('f2', { name: 'orig-2.txt' })];
    const rev1 = await saveAppStateIfRevision('files', baseFiles, 0);
    expect(rev1).toBe(1);

    const onConflict = vi.fn();
    const onError = vi.fn();
    const tabA = createRevisionedStatePersister<DriveFile>({
      saveIfRevision: (val, rev) => saveAppStateIfRevision('files', val, rev),
      loadWithRevision: () => loadAppStateWithRevision<DriveFile[]>('files'),
      isConflictError: err => err instanceof AppStateConflictError,
      onConflict,
      onError,
    });
    tabA.setBaseline(baseFiles, rev1);

    // Tab B updates f2 and advances revision to 2.
    const tabBFiles = [makeFile('f1', { name: 'orig-1.txt' }), makeFile('f2', { name: 'tabB-2.txt' })];
    const rev2 = await saveAppStateIfRevision('files', tabBFiles, rev1);
    expect(rev2).toBe(2);

    // Tab A edits f1 based on stale rev 1.
    const tabAEdit = [makeFile('f1', { name: 'tabA-1.txt' }), makeFile('f2', { name: 'orig-2.txt' })];
    await tabA.persist(tabAEdit);

    expect(onError).not.toHaveBeenCalled();
    expect(onConflict).toHaveBeenCalledTimes(1);
    expect(onConflict.mock.calls[0][0]).toMatchObject({
      latestRevision: 3,
      savedUserChanges: true,
      isLatest: true,
    });
    expect(tabA.getRevision()).toBe(3);

    const afterConflict = await loadAppStateWithRevision<DriveFile[]>('files');
    expect(afterConflict.revision).toBe(3);
    expect(afterConflict.value?.find(f => f.id === 'f1')?.name).toBe('tabA-1.txt');
    expect(afterConflict.value?.find(f => f.id === 'f2')?.name).toBe('tabB-2.txt');

    // Subsequent save from Tab A succeeds immediately using the refreshed revision (3 -> 4).
    const nextEdit = [makeFile('f1', { name: 'tabA-1-v2.txt' }), makeFile('f2', { name: 'tabB-2.txt' })];
    await tabA.persist(nextEdit);
    const finalState = await loadAppStateWithRevision<DriveFile[]>('files');
    expect(finalState.revision).toBe(4);
    expect(finalState.value?.find(f => f.id === 'f1')?.name).toBe('tabA-1-v2.txt');
    expect(finalState.value?.find(f => f.id === 'f2')?.name).toBe('tabB-2.txt');
  });

  it('refreshes revision and reports savedUserChanges=false when retry also conflicts on files', async () => {
    const baseFiles = [makeFile('f1', { name: 'base.txt' })];
    const onConflict = vi.fn();
    let attempts = 0;
    const persister = createRevisionedStatePersister<DriveFile>({
      saveIfRevision: async (_val, expectedRev) => {
        attempts += 1;
        throw new AppStateConflictError('files', expectedRev, expectedRev + 1);
      },
      loadWithRevision: async () => ({
        value: [makeFile('f1', { name: `remote-${attempts}.txt` })],
        revision: attempts + 5,
      }),
      isConflictError: err => err instanceof AppStateConflictError,
      onConflict,
      onError: vi.fn(),
    });
    persister.setBaseline(baseFiles, 1);

    await persister.persist([makeFile('f1', { name: 'local-unsaved.txt' })]);

    expect(attempts).toBe(2);
    expect(persister.getRevision()).toBe(7);
    expect(onConflict).toHaveBeenCalledTimes(1);
    expect(onConflict.mock.calls[0][0]).toMatchObject({
      latestRevision: 7,
      savedUserChanges: false,
      isLatest: true,
    });
    expect(onConflict.mock.calls[0][0].latestValue?.[0].name).toBe('remote-2.txt');
  });

  it('handles two-tab conflict on folders with the same revision-checked semantics as files', async () => {
    const baseFolders = [
      makeFolder('d1', { name: 'Drive 1', isGoogleDriveFolder: true }),
      makeFolder('l1', { name: 'Local 1', isGoogleDriveFolder: false }),
    ];
    const rev1 = await saveAppStateIfRevision('folders', baseFolders, 0);
    expect(rev1).toBe(1);

    const onConflict = vi.fn();
    const tabA = createRevisionedStatePersister<FolderItem>({
      saveIfRevision: (val, rev) => saveAppStateIfRevision('folders', val, rev),
      loadWithRevision: () => loadAppStateWithRevision<FolderItem[]>('folders'),
      isConflictError: err => err instanceof AppStateConflictError,
      onConflict,
      onError: vi.fn(),
    });
    tabA.setBaseline(baseFolders, rev1);

    // Tab B adds a new folder and advances revision to 2.
    const tabBFolders = [
      ...baseFolders,
      makeFolder('d2', { name: 'Drive 2', isGoogleDriveFolder: true }),
    ];
    const rev2 = await saveAppStateIfRevision('folders', tabBFolders, rev1);
    expect(rev2).toBe(2);

    // Tab A renames local folder l1 from stale revision 1.
    const tabAEdit = [
      makeFolder('d1', { name: 'Drive 1', isGoogleDriveFolder: true }),
      makeFolder('l1', { name: 'Local 1 Renamed', isGoogleDriveFolder: false }),
    ];
    await tabA.persist(tabAEdit);

    expect(onConflict).toHaveBeenCalledTimes(1);
    expect(onConflict.mock.calls[0][0]).toMatchObject({
      latestRevision: 3,
      savedUserChanges: true,
      isLatest: true,
    });
    expect(tabA.getRevision()).toBe(3);

    const persisted = await loadAppStateWithRevision<FolderItem[]>('folders');
    expect(persisted.revision).toBe(3);
    expect(persisted.value?.find(f => f.id === 'l1')?.name).toBe('Local 1 Renamed');
    expect(persisted.value?.find(f => f.id === 'd2')?.name).toBe('Drive 2');
  });

  it('rejects non-integer revision 1.5 and normalizes stored 1.5 to 0', async () => {
    await putRawAppState('files', [makeFile('f1')]);
    await putRawAppState('files__rev', 1.5);

    const loaded = await loadAppStateWithRevision<DriveFile[]>('files');
    expect(loaded.revision).toBe(0);

    // Passing non-integer expectedRevision must be rejected atomically with AppStateConflictError.
    await expect(
      saveAppStateIfRevision('files', [makeFile('f-bad')], 1.5)
    ).rejects.toMatchObject({
      name: 'AppStateConflictError',
      key: 'files',
      expectedRevision: 1.5,
      actualRevision: 0,
    });

    // Using normalized integer revision 0 succeeds and advances revision to 1.
    const nextRev = await saveAppStateIfRevision('files', [makeFile('f-good')], 0);
    expect(nextRev).toBe(1);

    // Also verify saveAppState treats non-integer stored revision 1.5 as 0 -> 1.
    await putRawAppState('folders__rev', 1.5);
    await saveAppState('folders', [makeFolder('f1')]);
    const loadedFolders = await loadAppStateWithRevision<FolderItem[]>('folders');
    expect(loadedFolders.revision).toBe(1);
  });

  it('mergeDriveFolders keeps local-only and file-referenced folders and removes deleted unreferenced Drive folders', () => {
    const previous: FolderItem[] = [
      makeFolder('local-only', { isGoogleDriveFolder: false }),
      makeFolder('drive-kept', { name: 'Old Name', isGoogleDriveFolder: true }),
      makeFolder('drive-deleted-unused', { isGoogleDriveFolder: true }),
      makeFolder('drive-deleted-referenced', { isGoogleDriveFolder: true }),
    ];
    const fetched: FolderItem[] = [
      makeFolder('drive-kept', { name: 'Fresh Name', isGoogleDriveFolder: true }),
      makeFolder('drive-new', { name: 'New Drive Folder', isGoogleDriveFolder: true }),
    ];
    const currentFiles = [
      { parents: ['drive-deleted-referenced'] },
      { parents: ['drive-kept'] },
    ];

    const merged = mergeDriveFolders(previous, fetched, currentFiles);
    const byId = new Map(merged.map(f => [f.id, f]));

    expect(byId.get('drive-kept')?.name).toBe('Fresh Name');
    expect(byId.has('drive-new')).toBe(true);
    expect(byId.has('local-only')).toBe(true);
    expect(byId.has('drive-deleted-referenced')).toBe(true);
    expect(byId.has('drive-deleted-unused')).toBe(false);
  });

  it('never writes demo files or demo folders to IndexedDB on first boot, while still persisting real local items', async () => {
    const filesSaveSpy = vi.fn((val: DriveFile[], rev: number) =>
      saveAppStateIfRevision('files', val, rev)
    );
    const foldersSaveSpy = vi.fn((val: FolderItem[], rev: number) =>
      saveAppStateIfRevision('folders', val, rev)
    );

    const filesPersister = createRevisionedStatePersister<DriveFile>({
      saveIfRevision: filesSaveSpy,
      loadWithRevision: () => loadAppStateWithRevision<DriveFile[]>('files'),
      isConflictError: err => err instanceof AppStateConflictError,
      onConflict: vi.fn(),
      onError: vi.fn(),
    });
    const foldersPersister = createRevisionedStatePersister<FolderItem>({
      saveIfRevision: foldersSaveSpy,
      loadWithRevision: () => loadAppStateWithRevision<FolderItem[]>('folders'),
      isConflictError: err => err instanceof AppStateConflictError,
      onConflict: vi.fn(),
      onError: vi.fn(),
    });

    // Simulate empty IndexedDB first boot with demo data held only in memory.
    filesPersister.setBaseline([], 0);
    foldersPersister.setBaseline([], 0);
    await filesPersister.persist(filterNonDemoItems(INITIAL_DEMO_FILES, DEMO_FILE_IDS));
    await foldersPersister.persist(filterNonDemoItems(INITIAL_FOLDERS, DEMO_FOLDER_IDS));

    expect(filesSaveSpy).not.toHaveBeenCalled();
    expect(foldersSaveSpy).not.toHaveBeenCalled();
    expect((await loadAppStateWithRevision<DriveFile[]>('files')).value).toBeNull();
    expect((await loadAppStateWithRevision<FolderItem[]>('folders')).value).toBeNull();

    // Adding a real user file persists only that real file (no demo IDs).
    const realFile = makeFile('real-local-1', { isGoogleDriveItem: false });
    await filesPersister.persist(
      filterNonDemoItems([...INITIAL_DEMO_FILES, realFile], DEMO_FILE_IDS)
    );
    expect(filesSaveSpy).toHaveBeenCalledTimes(1);
    const storedFiles = (await loadAppStateWithRevision<DriveFile[]>('files')).value;
    expect(storedFiles?.map(f => f.id)).toEqual(['real-local-1']);
  });

  it('keeps remotely deleted previously-synced items deleted on merge while preserving new local-only items (D1)', async () => {
    const initial = [
      makeFile('synced-deleted', { name: 'will-be-deleted.txt' }),
      makeFile('kept', { name: 'kept.txt' }),
    ];
    const rev1 = await saveAppStateIfRevision('files', initial, 0);

    const onConflict = vi.fn();
    const tabA = createRevisionedStatePersister<DriveFile>({
      saveIfRevision: (val, rev) => saveAppStateIfRevision('files', val, rev),
      loadWithRevision: () => loadAppStateWithRevision<DriveFile[]>('files'),
      isConflictError: err => err instanceof AppStateConflictError,
      onConflict,
      onError: vi.fn(),
    });
    tabA.setBaseline(initial, rev1);

    // Tab B deletes 'synced-deleted' and advances revision to 2.
    await saveAppStateIfRevision('files', [makeFile('kept', { name: 'kept.txt' })], rev1);

    // Tab A still has 'synced-deleted' (even edited locally) and adds a brand-new local-only item 'new-local'.
    await tabA.persist([
      makeFile('synced-deleted', { name: 'stale-local-edit.txt' }),
      makeFile('kept', { name: 'kept.txt' }),
      makeFile('new-local', { name: 'new-local.txt' }),
    ]);

    expect(onConflict).toHaveBeenCalledTimes(1);
    expect(onConflict.mock.calls[0][0].savedUserChanges).toBe(true);
    const merged = await loadAppStateWithRevision<DriveFile[]>('files');
    expect(merged.value?.map(f => f.id)).toEqual(['kept', 'new-local']);
  });
});
