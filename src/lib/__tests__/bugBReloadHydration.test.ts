import { describe, expect, it, vi } from 'vitest';
import {
  createListPersistCoordinator,
  filterItemsForUi,
} from '../driveSafetyGuards';
import { DEMO_FILE_IDS, DEMO_FOLDER_IDS, INITIAL_DEMO_FILES, INITIAL_FOLDERS } from '../demoData';

interface TestFile {
  id: string;
  name: string;
  parents?: string[];
  isGoogleDriveItem?: boolean;
  isOffline?: boolean;
}

interface TestFolder {
  id: string;
  name: string;
  isGoogleDriveFolder?: boolean;
}

class FakeConflictError extends Error {
  constructor(msg = 'conflict') {
    super(msg);
    this.name = 'FakeConflictError';
  }
}

describe('Bug B reload hydration — signed-out Drive metadata visibility & coordinator baseline', () => {
  it('filters real Drive files while keeping local and Demo files on signed-out hydration', () => {
    const raw: TestFile[] = [
      { id: 'local-1', name: 'Local.txt', parents: [] },
      { id: 'demo-1', name: INITIAL_DEMO_FILES[0].name, isGoogleDriveItem: true },
      { id: 'drive-1', name: 'Private.pdf', isGoogleDriveItem: true, parents: ['root'] },
    ];

    const visible = filterItemsForUi(raw, {
      isGoogleSessionActive: false,
      hideDemoItems: false,
      demoIds: DEMO_FILE_IDS,
      isDriveItem: f => Boolean(f.isGoogleDriveItem),
    });

    expect(visible.map(f => f.id)).toEqual(['local-1', 'demo-1']);
  });

  it('hides both real Drive and Demo items when hideDemoItems is true after explicit sign-out', () => {
    const raw: TestFile[] = [
      { id: 'local-1', name: 'Local.txt', parents: [] },
      { id: 'demo-1', name: INITIAL_DEMO_FILES[0].name, isGoogleDriveItem: true },
      { id: 'drive-1', name: 'Private.pdf', isGoogleDriveItem: true },
    ];

    const visible = filterItemsForUi(raw, {
      isGoogleSessionActive: false,
      hideDemoItems: true,
      demoIds: DEMO_FILE_IDS,
      isDriveItem: f => Boolean(f.isGoogleDriveItem),
    });

    expect(visible.map(f => f.id)).toEqual(['local-1']);
  });

  it('filters real Drive folders while keeping local and Demo folders on signed-out hydration (folders parity)', () => {
    const raw: TestFolder[] = [
      { id: 'local-fold', name: 'Local Archive', isGoogleDriveFolder: false },
      { id: INITIAL_FOLDERS[0].id, name: INITIAL_FOLDERS[0].name, isGoogleDriveFolder: true },
      { id: 'drive-fold-1', name: 'Secret Work', isGoogleDriveFolder: true },
    ];

    const visible = filterItemsForUi(raw, {
      isGoogleSessionActive: false,
      hideDemoItems: false,
      demoIds: DEMO_FOLDER_IDS,
      isDriveItem: f => Boolean(f.isGoogleDriveFolder),
    });

    expect(visible.map(f => f.id)).toEqual(['local-fold', INITIAL_FOLDERS[0].id]);
  });

  it('preserves all Drive files and folders and returns exact reference when authenticated', () => {
    const rawFiles: TestFile[] = [
      { id: 'local-1', name: 'Local.txt' },
      { id: 'drive-1', name: 'Private.pdf', isGoogleDriveItem: true },
    ];
    const visibleFiles = filterItemsForUi(rawFiles, {
      isGoogleSessionActive: true,
      hideDemoItems: false,
      demoIds: DEMO_FILE_IDS,
      isDriveItem: f => Boolean(f.isGoogleDriveItem),
    });
    expect(visibleFiles).toBe(rawFiles);

    const rawFolders: TestFolder[] = [
      { id: 'local-fold', name: 'Local' },
      { id: 'drive-fold', name: 'Work', isGoogleDriveFolder: true },
    ];
    const visibleFolders = filterItemsForUi(rawFolders, {
      isGoogleSessionActive: true,
      hideDemoItems: false,
      demoIds: DEMO_FOLDER_IDS,
      isDriveItem: f => Boolean(f.isGoogleDriveFolder),
    });
    expect(visibleFolders).toBe(rawFolders);
  });

  it('does not write back or loop when hydrating a filtered signed-out baseline after late T1 commit', async () => {
    const rawDbFiles: TestFile[] = [
      { id: 'local-1', name: 'Local.txt', parents: [] },
      { id: 'drive-1', name: 'LateCommit.pdf', parents: ['folder-old'], isGoogleDriveItem: true },
    ];
    let idbValue = rawDbFiles;
    let idbRev = 2;
    const saveIfRevision = vi.fn(async (value: TestFile[], expectedRev: number) => {
      if (expectedRev !== idbRev) throw new FakeConflictError();
      idbRev += 1;
      idbValue = value;
      return idbRev;
    });
    const coordinator = createListPersistCoordinator<TestFile>({
      filterForUi: items =>
        filterItemsForUi(items, {
          isGoogleSessionActive: false,
          hideDemoItems: false,
          demoIds: DEMO_FILE_IDS,
          isDriveItem: f => Boolean(f.isGoogleDriveItem),
        }),
      saveIfRevision,
      loadWithRevision: async () => ({ value: idbValue, revision: idbRev }),
      isConflictError: err => err instanceof FakeConflictError,
      applyReconciledState: vi.fn(),
      onMergedCleanly: vi.fn(),
      onConflict: vi.fn(),
      onExhaustedConflicts: vi.fn(),
      onError: vi.fn(),
    });

    const visibleHydrated = filterItemsForUi(rawDbFiles, {
      isGoogleSessionActive: false,
      hideDemoItems: false,
      demoIds: DEMO_FILE_IDS,
      isDriveItem: f => Boolean(f.isGoogleDriveItem),
    });

    coordinator.setBaseline(rawDbFiles, 2, visibleHydrated);

    // Hydration effect enqueues visibleHydrated immediately upon dbHydrated=true
    await coordinator.enqueue(visibleHydrated);
    await coordinator.enqueue(visibleHydrated);

    expect(saveIfRevision).not.toHaveBeenCalled();
    expect(idbRev).toBe(2);
    expect(idbValue).toBe(rawDbFiles);
  });

  it('preserves hidden remote Drive record during rapid local edits after signed-out reload', async () => {
    const rawDbFiles: TestFile[] = [
      { id: 'local-1', name: 'Local.txt', parents: [] },
      { id: 'local-2', name: 'Notes.txt', parents: [] },
      { id: 'drive-1', name: 'LateCommit.pdf', parents: ['folder-old'], isGoogleDriveItem: true },
    ];
    let idbValue = rawDbFiles;
    let idbRev = 2;
    let uiState: TestFile[];

    const coordinator = createListPersistCoordinator<TestFile>({
      filterForUi: items =>
        filterItemsForUi(items, {
          isGoogleSessionActive: false,
          hideDemoItems: false,
          demoIds: DEMO_FILE_IDS,
          isDriveItem: f => Boolean(f.isGoogleDriveItem),
        }),
      saveIfRevision: async (value, expectedRev) => {
        if (expectedRev !== idbRev) throw new FakeConflictError();
        idbRev += 1;
        idbValue = value;
        return idbRev;
      },
      loadWithRevision: async () => ({ value: idbValue, revision: idbRev }),
      isConflictError: err => err instanceof FakeConflictError,
      applyReconciledState: (from, merged, pending, rebased) => {
        uiState =
          uiState === from
            ? merged
            : pending !== null && rebased !== null && uiState === pending
              ? rebased
              : merged;
      },
      onMergedCleanly: vi.fn(),
      onConflict: vi.fn(),
      onExhaustedConflicts: vi.fn(),
      onError: vi.fn(),
    });

    const visibleHydrated = filterItemsForUi(rawDbFiles, {
      isGoogleSessionActive: false,
      hideDemoItems: false,
      demoIds: DEMO_FILE_IDS,
      isDriveItem: f => Boolean(f.isGoogleDriveItem),
    });
    uiState = visibleHydrated;
    coordinator.setBaseline(rawDbFiles, 2, visibleHydrated);

    const edit1: TestFile[] = [
      { id: 'local-1', name: 'LocalEdited.txt', parents: [] },
      { id: 'local-2', name: 'Notes.txt', parents: [] },
    ];
    const edit2: TestFile[] = [
      { id: 'local-1', name: 'LocalEdited.txt', parents: [] },
      { id: 'local-2', name: 'NotesEdited.txt', parents: ['archive'] },
    ];
    uiState = edit1;
    const p1 = coordinator.enqueue(edit1);
    uiState = edit2;
    void coordinator.enqueue(edit2);
    await p1;

    expect(uiState).toEqual(edit2);
    expect(idbValue).toEqual([
      { id: 'local-1', name: 'LocalEdited.txt', parents: [] },
      { id: 'local-2', name: 'NotesEdited.txt', parents: ['archive'] },
      { id: 'drive-1', name: 'LateCommit.pdf', parents: ['folder-old'], isGoogleDriveItem: true },
    ]);
  });

  it('handles cross-tab CAS conflict after signed-out reload without resurrecting Drive metadata or suppressing local conflict', async () => {
    const rawDbFiles: TestFile[] = [
      { id: 'local-1', name: 'Local.txt', parents: ['root'] },
      { id: 'drive-1', name: 'ActiveTabDoc.pdf', parents: ['root'], isGoogleDriveItem: true },
    ];
    let idbValue = rawDbFiles;
    let idbRev = 2;
    let uiState: TestFile[];
    const onConflict = vi.fn();

    const coordinator = createListPersistCoordinator<TestFile>({
      filterForUi: items =>
        filterItemsForUi(items, {
          isGoogleSessionActive: false,
          hideDemoItems: false,
          demoIds: DEMO_FILE_IDS,
          isDriveItem: f => Boolean(f.isGoogleDriveItem),
        }),
      saveIfRevision: async (value, expectedRev) => {
        if (expectedRev !== idbRev) throw new FakeConflictError();
        idbRev += 1;
        idbValue = value;
        return idbRev;
      },
      loadWithRevision: async () => ({ value: idbValue, revision: idbRev }),
      isConflictError: err => err instanceof FakeConflictError,
      applyReconciledState: (_from, merged) => {
        uiState = merged;
      },
      onMergedCleanly: vi.fn(),
      onConflict,
      onExhaustedConflicts: vi.fn(),
      onError: vi.fn(),
    });

    const visibleHydrated = filterItemsForUi(rawDbFiles, {
      isGoogleSessionActive: false,
      hideDemoItems: false,
      demoIds: DEMO_FILE_IDS,
      isDriveItem: f => Boolean(f.isGoogleDriveItem),
    });
    uiState = visibleHydrated;
    coordinator.setBaseline(rawDbFiles, 2, visibleHydrated);

    // Another active tab modifies BOTH local-1 and drive-1
    idbValue = [
      { id: 'local-1', name: 'Local.txt', parents: ['remote-tab'] },
      { id: 'drive-1', name: 'ActiveTabDoc.pdf', parents: ['remote-drive'], isGoogleDriveItem: true },
    ];
    idbRev = 3;

    // Signed-out tab modifies local-1 -> hits CAS conflict
    uiState = [{ id: 'local-1', name: 'Local.txt', parents: ['local-tab'] }];
    await coordinator.enqueue(uiState);

    expect(uiState).toEqual([{ id: 'local-1', name: 'Local.txt', parents: ['remote-tab'] }]);
    expect(idbValue).toEqual([
      { id: 'local-1', name: 'Local.txt', parents: ['remote-tab'] },
      { id: 'drive-1', name: 'ActiveTabDoc.pdf', parents: ['remote-drive'], isGoogleDriveItem: true },
    ]);
    expect(onConflict).toHaveBeenCalledWith(['local-1'], false);
  });

  it('respects auth transition occurring during hydration before setting visibility baseline', () => {
    const rawDbFiles: TestFile[] = [
      { id: 'local-1', name: 'Local.txt' },
      { id: 'drive-1', name: 'Restored.pdf', isGoogleDriveItem: true },
    ];

    // If auth became active before hydration committed its UI snapshot, all Drive files remain visible.
    const visibleAfterSignIn = filterItemsForUi(rawDbFiles, {
      isGoogleSessionActive: true,
      hideDemoItems: false,
      demoIds: DEMO_FILE_IDS,
      isDriveItem: f => Boolean(f.isGoogleDriveItem),
    });
    expect(visibleAfterSignIn).toBe(rawDbFiles);

    // If auth signed out before hydration committed its UI snapshot, Drive files are hidden immediately.
    const visibleAfterSignOut = filterItemsForUi(rawDbFiles, {
      isGoogleSessionActive: false,
      hideDemoItems: true,
      demoIds: DEMO_FILE_IDS,
      isDriveItem: f => Boolean(f.isGoogleDriveItem),
    });
    expect(visibleAfterSignOut.map(f => f.id)).toEqual(['local-1']);
  });

  it('keeps offline-pinned Drive files visible while hiding unpinned Drive files on reload without explicit sign-out', () => {
    const raw: TestFile[] = [
      { id: 'local-1', name: 'Local.txt', isOffline: false },
      { id: 'drive-pinned', name: 'PinnedReal.txt', isGoogleDriveItem: true, isOffline: true },
      { id: 'drive-unpinned', name: 'Private.pdf', isGoogleDriveItem: true, isOffline: false },
    ];

    const visibleWithoutSignOut = filterItemsForUi(raw, {
      isGoogleSessionActive: false,
      hideDemoItems: false,
      allowOfflineDriveItems: true,
      isOfflinePinned: f => f.isOffline === true,
      demoIds: DEMO_FILE_IDS,
      isDriveItem: f => Boolean(f.isGoogleDriveItem),
    });
    expect(visibleWithoutSignOut.map(f => f.id)).toEqual(['local-1', 'drive-pinned']);

    const visibleAfterExplicitSignOut = filterItemsForUi(raw, {
      isGoogleSessionActive: false,
      hideDemoItems: true,
      allowOfflineDriveItems: false,
      isOfflinePinned: f => f.isOffline === true,
      demoIds: DEMO_FILE_IDS,
      isDriveItem: f => Boolean(f.isGoogleDriveItem),
    });
    expect(visibleAfterExplicitSignOut.map(f => f.id)).toEqual(['local-1']);
  });

  it('does not delete a Drive file record from IndexedDB when validateOfflineFlags drops its missing-blob offline flag on signed-out reload', async () => {
    const rawDbFiles: TestFile[] = [
      { id: 'local-1', name: 'LocalMissing.txt', isGoogleDriveItem: false, isOffline: true },
      { id: 'real-missing', name: 'DriveMissing.txt', isGoogleDriveItem: true, isOffline: true },
      { id: 'real-pinned', name: 'PinnedReal.txt', isGoogleDriveItem: true, isOffline: true },
    ];
    // Simulated validateOfflineFlags result: local-1 & real-missing lost their blobs, real-pinned kept it.
    const verifiedFiles: TestFile[] = [
      { ...rawDbFiles[0], isOffline: false },
      { ...rawDbFiles[1], isOffline: false },
      rawDbFiles[2],
    ];

    let idbValue = rawDbFiles;
    let idbRev = 4;
    const filter = (items: TestFile[]) =>
      filterItemsForUi(items, {
        isGoogleSessionActive: false,
        hideDemoItems: false,
        allowOfflineDriveItems: true,
        isOfflinePinned: f => f.isOffline === true,
        demoIds: DEMO_FILE_IDS,
        isDriveItem: f => Boolean(f.isGoogleDriveItem),
      });

    const coordinator = createListPersistCoordinator<TestFile>({
      filterForUi: filter,
      saveIfRevision: async (value, expectedRev) => {
        if (expectedRev !== idbRev) throw new FakeConflictError();
        idbRev += 1;
        idbValue = value;
        return idbRev;
      },
      loadWithRevision: async () => ({ value: idbValue, revision: idbRev }),
      isConflictError: err => err instanceof FakeConflictError,
      applyReconciledState: vi.fn(),
      onMergedCleanly: vi.fn(),
      onConflict: vi.fn(),
      onExhaustedConflicts: vi.fn(),
      onError: vi.fn(),
    });

    const visibleHydratedFiles = filter(rawDbFiles);
    const visibleVerifiedFiles = filter(verifiedFiles);
    const visibleVerifiedIds = new Set(visibleVerifiedFiles.map(f => f.id));
    const visibleBaseline = visibleHydratedFiles.filter(f => visibleVerifiedIds.has(f.id));
    const visibleOfflineChanged =
      visibleVerifiedFiles.length !== visibleBaseline.length ||
      visibleVerifiedFiles.some((f, idx) => f !== visibleBaseline[idx]);

    coordinator.setBaseline(
      rawDbFiles,
      idbRev,
      visibleOfflineChanged ? visibleBaseline : visibleVerifiedFiles
    );

    await coordinator.enqueue(visibleVerifiedFiles);

    expect(visibleVerifiedFiles.map(f => f.id)).toEqual(['local-1', 'real-pinned']);
    // local-1's offline flag flipped to false, real-missing was PRESERVED (never deleted), real-pinned stayed true.
    expect(idbValue).toEqual([
      { id: 'local-1', name: 'LocalMissing.txt', isGoogleDriveItem: false, isOffline: false },
      { id: 'real-missing', name: 'DriveMissing.txt', isGoogleDriveItem: true, isOffline: true },
      { id: 'real-pinned', name: 'PinnedReal.txt', isGoogleDriveItem: true, isOffline: true },
    ]);
  });

  it('preserves hidden Drive metadata in IndexedDB when invalidate() runs between setBaseline and enqueue (initAuth onAuthFailure race)', async () => {
    const rawDbFiles: TestFile[] = [
      { id: 'real-1', name: 'PinnedReal.txt', isGoogleDriveItem: true, isOffline: true },
    ];
    let idbValue = rawDbFiles;
    let idbRev = 2;
    const saveIfRevision = vi.fn(async (value: TestFile[], expectedRev: number) => {
      if (expectedRev !== idbRev) throw new FakeConflictError();
      idbRev += 1;
      idbValue = value;
      return idbRev;
    });

    const coordinator = createListPersistCoordinator<TestFile>({
      filterForUi: items =>
        filterItemsForUi(items, {
          isGoogleSessionActive: false,
          hideDemoItems: true,
          allowOfflineDriveItems: false,
          isOfflinePinned: f => f.isOffline === true,
          demoIds: DEMO_FILE_IDS,
          isDriveItem: f => Boolean(f.isGoogleDriveItem),
        }),
      saveIfRevision,
      loadWithRevision: async () => ({ value: idbValue, revision: idbRev }),
      isConflictError: err => err instanceof FakeConflictError,
      applyReconciledState: vi.fn(),
      onMergedCleanly: vi.fn(),
      onConflict: vi.fn(),
      onExhaustedConflicts: vi.fn(),
      onError: vi.fn(),
    });

    const visibleHydrated: TestFile[] = [];
    // Hydration sets raw DB snapshot + filtered signed-out UI projection
    coordinator.setBaseline(rawDbFiles, 2, visibleHydrated);
    // Async Firebase onAuthStateChanged fires onAuthFailure() -> abortAllOfflinePins() -> invalidate()
    coordinator.invalidate();
    // React persistence useEffect runs right after
    await coordinator.enqueue(visibleHydrated);

    expect(saveIfRevision).not.toHaveBeenCalled();
    expect(idbRev).toBe(2);
    expect(idbValue).toEqual(rawDbFiles);

    // Subsequent local file edit while signed out MUST still preserve hidden real-1 in IndexedDB
    const localEdit: TestFile[] = [{ id: 'local-1', name: 'NewLocal.txt', isGoogleDriveItem: false }];
    await coordinator.enqueue(localEdit);
    expect(idbRev).toBe(3);
    expect(idbValue).toEqual([
      { id: 'real-1', name: 'PinnedReal.txt', isGoogleDriveItem: true, isOffline: true },
      { id: 'local-1', name: 'NewLocal.txt', isGoogleDriveItem: false },
    ]);
  });
});
