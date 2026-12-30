import { describe, expect, it, vi } from 'vitest';
import {
  createListPersistCoordinator,
  mergeStateListsById,
} from '../driveSafetyGuards';

interface TestItem {
  id: string;
  name: string;
  parents?: string[];
  isGoogleDriveItem?: boolean;
}

class FakeConflictError extends Error {
  constructor(msg = 'conflict') {
    super(msg);
    this.name = 'FakeConflictError';
  }
}

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('Bug B hardening — auth/sign-out race, retry exhaustion, and unmount', () => {
  it('1. prevents sign-out during an in-flight files conflict merge from resurrecting Drive metadata or saving stale state', async () => {
    const base: TestItem[] = [
      { id: 'local-1', name: 'Local.txt', parents: [] },
      { id: 'drive-1', name: 'DriveDoc.pdf', parents: ['root'], isGoogleDriveItem: true },
    ];
    let sessionGen = 1;
    let uiState: TestItem[] = base;
    let remoteValue: TestItem[] = [
      { id: 'local-1', name: 'Local.txt', parents: [] },
      { id: 'drive-1', name: 'DriveDoc.pdf', parents: ['folder-B'], isGoogleDriveItem: true },
    ];
    let remoteRev = 2;
    const loadGate = createDeferred<void>();
    const saveCalls: Array<{ value: TestItem[]; expectedRev: number }> = [];
    const applyReconciledState = vi.fn((_from: TestItem[], merged: TestItem[]) => {
      uiState = merged;
    });
    const onConflict = vi.fn();
    const onMergedCleanly = vi.fn();
    const onExhaustedConflicts = vi.fn();
    const onError = vi.fn();

    const coordinator = createListPersistCoordinator<TestItem>({
      getSessionGeneration: () => sessionGen,
      saveIfRevision: async (value, expectedRev) => {
        saveCalls.push({ value, expectedRev });
        if (expectedRev !== remoteRev) throw new FakeConflictError();
        remoteRev += 1;
        remoteValue = value;
        return remoteRev;
      },
      loadWithRevision: async () => {
        await loadGate.promise;
        return { value: remoteValue, revision: remoteRev };
      },
      isConflictError: err => err instanceof FakeConflictError,
      applyReconciledState,
      onMergedCleanly,
      onConflict,
      onExhaustedConflicts,
      onError,
    });
    coordinator.setBaseline(base, 1);

    // Tab A edits drive-1 while signed in -> conflicts -> waits in loadWithRevision
    const editWhileSignedIn: TestItem[] = [
      { id: 'local-1', name: 'Local.txt', parents: [] },
      { id: 'drive-1', name: 'DriveDoc.pdf', parents: ['folder-A'], isGoogleDriveItem: true },
    ];
    uiState = editWhileSignedIn;
    const inFlight = coordinator.enqueue(editWhileSignedIn);

    // User signs out while merge load is still in flight
    sessionGen += 1;
    coordinator.invalidate();
    uiState = [{ id: 'local-1', name: 'Local.txt', parents: [] }];

    // In-flight load now completes with Tab B's modified Drive item
    loadGate.resolve();
    await inFlight;

    // Must NOT resurrect drive-1 in UI, must NOT write to IDB, must NOT fire callbacks
    expect(uiState).toEqual([{ id: 'local-1', name: 'Local.txt', parents: [] }]);
    expect(applyReconciledState).not.toHaveBeenCalled();
    expect(saveCalls).toHaveLength(1); // Only the initial pre-sign-out CAS attempt
    expect(onConflict).not.toHaveBeenCalled();
    expect(onMergedCleanly).not.toHaveBeenCalled();
    expect(onExhaustedConflicts).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
    // Tab B's legitimate remote edit must NOT be deleted
    expect(remoteValue.find(f => f.id === 'drive-1')?.parents).toEqual(['folder-B']);
  });

  it('2. prevents sign-out during an in-flight folders conflict merge from resurrecting Drive folders', async () => {
    const base = [
      { id: 'local-fold', name: 'Local' },
      { id: 'drive-fold', name: 'Work', isGoogleDriveFolder: true },
    ];
    let sessionGen = 1;
    let uiFolders = base;
    let remoteFolders = [
      { id: 'local-fold', name: 'Local' },
      { id: 'drive-fold', name: 'Work 2026', isGoogleDriveFolder: true },
    ];
    let remoteRev = 2;
    const loadGate = createDeferred<void>();
    const saveCalls: number[] = [];
    const applyReconciledState = vi.fn((_from, merged) => {
      uiFolders = merged;
    });
    const onConflict = vi.fn();

    const coordinator = createListPersistCoordinator({
      getSessionGeneration: () => sessionGen,
      saveIfRevision: async (value, expectedRev) => {
        saveCalls.push(expectedRev);
        if (expectedRev !== remoteRev) throw new FakeConflictError();
        remoteRev += 1;
        remoteFolders = value;
        return remoteRev;
      },
      loadWithRevision: async () => {
        await loadGate.promise;
        return { value: remoteFolders, revision: remoteRev };
      },
      isConflictError: err => err instanceof FakeConflictError,
      applyReconciledState,
      onMergedCleanly: vi.fn(),
      onConflict,
      onExhaustedConflicts: vi.fn(),
      onError: vi.fn(),
    });
    coordinator.setBaseline(base, 1);

    const inFlight = coordinator.enqueue([
      { id: 'local-fold', name: 'Local' },
      { id: 'drive-fold', name: 'Work Renamed', isGoogleDriveFolder: true },
    ]);

    sessionGen += 1;
    coordinator.invalidate();
    uiFolders = [{ id: 'local-fold', name: 'Local' }];

    loadGate.resolve();
    await inFlight;

    expect(uiFolders).toEqual([{ id: 'local-fold', name: 'Local' }]);
    expect(applyReconciledState).not.toHaveBeenCalled();
    expect(saveCalls).toHaveLength(1);
    expect(onConflict).not.toHaveBeenCalled();
    expect(remoteFolders.find(f => f.id === 'drive-fold')?.name).toBe('Work 2026');
  });

  it('3. invalidates session 1 work on auth session replacement without blocking session 2 saves', async () => {
    const base: TestItem[] = [{ id: 'f1', name: 'One.pdf', parents: ['root'] }];
    let sessionGen = 1;
    let remoteValue: TestItem[] = [{ id: 'f1', name: 'One.pdf', parents: ['remote-1'] }];
    let remoteRev = 2;
    const oldSessionGate = createDeferred<void>();
    let blockFirstLoad = true;
    const applyReconciledState = vi.fn();

    const coordinator = createListPersistCoordinator<TestItem>({
      getSessionGeneration: () => sessionGen,
      saveIfRevision: async (value, expectedRev) => {
        if (expectedRev !== remoteRev) throw new FakeConflictError();
        remoteRev += 1;
        remoteValue = value;
        return remoteRev;
      },
      loadWithRevision: async () => {
        if (blockFirstLoad) {
          blockFirstLoad = false;
          await oldSessionGate.promise;
        }
        return { value: remoteValue, revision: remoteRev };
      },
      isConflictError: err => err instanceof FakeConflictError,
      applyReconciledState,
      onMergedCleanly: vi.fn(),
      onConflict: vi.fn(),
      onExhaustedConflicts: vi.fn(),
      onError: vi.fn(),
    });
    coordinator.setBaseline(base, 1);

    // Session 1 starts a merge and hangs in loadWithRevision
    const s1Promise = coordinator.enqueue([{ id: 'f1', name: 'One.pdf', parents: ['s1'] }]);

    // Auth switches to Session 2 BEFORE Session 1 resolves
    sessionGen = 2;
    coordinator.invalidate();
    const s2Base: TestItem[] = [{ id: 'u2-1', name: 'User2.pdf', parents: ['root'] }];
    coordinator.setBaseline(s2Base, 2);
    remoteValue = s2Base;

    // Session 2 saves immediately and MUST NOT be blocked by hung Session 1
    const s2Edit: TestItem[] = [{ id: 'u2-1', name: 'User2.pdf', parents: ['folder-u2'] }];
    await coordinator.enqueue(s2Edit);
    expect(remoteValue).toEqual(s2Edit);
    expect(remoteRev).toBe(3);

    // Now Session 1 finally resolves — must NOT overwrite Session 2 baseline/state!
    oldSessionGate.resolve();
    await s1Promise;
    expect(applyReconciledState).not.toHaveBeenCalled();
    expect(coordinator.getLastPersisted()).toEqual(s2Edit);
    expect(coordinator.getRevision()).toBe(3);
  });

  it('4. notifies user of unsaved non-conflicting local edits on retry exhaustion for files', async () => {
    const base: TestItem[] = [
      { id: 'f1', name: 'One.pdf', parents: ['root'] },
      { id: 'f2', name: 'Two.pdf', parents: ['root'] },
    ];
    let remoteRev = 1;
    let uiState = base;
    let saveCalls = 0;
    const onConflict = vi.fn();
    const onExhaustedConflicts = vi.fn();

    const coordinator = createListPersistCoordinator<TestItem>({
      maxAttempts: 3,
      saveIfRevision: async () => {
        saveCalls += 1;
        throw new FakeConflictError();
      },
      loadWithRevision: async () => {
        remoteRev += 1;
        return {
          value: [
            { id: 'f1', name: 'One.pdf', parents: [`remote-${remoteRev}`] },
            { id: 'f2', name: 'Two.pdf', parents: ['root'] },
          ],
          revision: remoteRev,
        };
      },
      isConflictError: err => err instanceof FakeConflictError,
      applyReconciledState: (_from, merged) => {
        uiState = merged;
      },
      onMergedCleanly: vi.fn(),
      onConflict,
      onExhaustedConflicts,
      onError: vi.fn(),
    });
    coordinator.setBaseline(base, 1);

    uiState = [
      { id: 'f1', name: 'One.pdf', parents: ['local-conflict'] },
      { id: 'f2', name: 'Two.pdf', parents: ['local-unsaved'] },
    ];
    await coordinator.enqueue(uiState);

    expect(saveCalls).toBe(3);
    // Remote wins on f1, local f2 stays visible in UI
    expect(uiState).toEqual([
      { id: 'f1', name: 'One.pdf', parents: ['remote-4'] },
      { id: 'f2', name: 'Two.pdf', parents: ['local-unsaved'] },
    ]);
    // MUST explicitly invoke onExhaustedConflicts with hasUnsavedChanges=true and conflictedIds=['f1']
    expect(onExhaustedConflicts).toHaveBeenCalledTimes(1);
    expect(onExhaustedConflicts).toHaveBeenCalledWith(true, ['f1']);
    // Must NOT mask retry exhaustion behind a generic conflict toast
    expect(onConflict).not.toHaveBeenCalled();

    // Re-enqueuing the same reconciled snapshot must NOT trigger an infinite retry loop
    await coordinator.enqueue(uiState);
    expect(saveCalls).toBe(3);
  });

  it('5. notifies user of unsaved non-conflicting local edits on retry exhaustion for folders', async () => {
    const baseFolders = [
      { id: 'fold-1', name: 'Finance' },
      { id: 'fold-2', name: 'Research' },
    ];
    let remoteRev = 1;
    let uiFolders = baseFolders;
    let saveCalls = 0;
    const onConflict = vi.fn();
    const onExhaustedConflicts = vi.fn();

    const coordinator = createListPersistCoordinator({
      maxAttempts: 3,
      saveIfRevision: async () => {
        saveCalls += 1;
        throw new FakeConflictError();
      },
      loadWithRevision: async () => {
        remoteRev += 1;
        return {
          value: [
            { id: 'fold-1', name: `Finance-${remoteRev}` },
            { id: 'fold-2', name: 'Research' },
          ],
          revision: remoteRev,
        };
      },
      isConflictError: err => err instanceof FakeConflictError,
      applyReconciledState: (_from, merged) => {
        uiFolders = merged;
      },
      onMergedCleanly: vi.fn(),
      onConflict,
      onExhaustedConflicts,
      onError: vi.fn(),
    });
    coordinator.setBaseline(baseFolders, 1);

    uiFolders = [
      { id: 'fold-1', name: 'Finance Local' },
      { id: 'fold-2', name: 'Research Renamed' },
    ];
    await coordinator.enqueue(uiFolders);

    expect(saveCalls).toBe(3);
    expect(uiFolders).toEqual([
      { id: 'fold-1', name: 'Finance-4' },
      { id: 'fold-2', name: 'Research Renamed' },
    ]);
    expect(onExhaustedConflicts).toHaveBeenCalledTimes(1);
    expect(onExhaustedConflicts).toHaveBeenCalledWith(true, ['fold-1']);
    expect(onConflict).not.toHaveBeenCalled();

    await coordinator.enqueue(uiFolders);
    expect(saveCalls).toBe(3);
  });

  it('6. stops asynchronous merge continuation and avoids state mutations after unmount', async () => {
    const base: TestItem[] = [{ id: 'f1', name: 'One.pdf', parents: ['root'] }];
    let mounted = true;
    const loadGate = createDeferred<void>();
    const saveCalls: number[] = [];
    const applyReconciledState = vi.fn();
    const onConflict = vi.fn();
    const onMergedCleanly = vi.fn();

    const coordinator = createListPersistCoordinator<TestItem>({
      isMounted: () => mounted,
      saveIfRevision: async (_val, expectedRev) => {
        saveCalls.push(expectedRev);
        throw new FakeConflictError();
      },
      loadWithRevision: async () => {
        await loadGate.promise;
        return { value: [{ id: 'f1', name: 'One.pdf', parents: ['remote'] }], revision: 2 };
      },
      isConflictError: err => err instanceof FakeConflictError,
      applyReconciledState,
      onMergedCleanly,
      onConflict,
      onExhaustedConflicts: vi.fn(),
      onError: vi.fn(),
    });
    coordinator.setBaseline(base, 1);

    const p = coordinator.enqueue([{ id: 'f1', name: 'One.pdf', parents: ['local'] }]);

    // Component unmounts while loadWithRevision is awaiting
    mounted = false;
    coordinator.invalidate();

    loadGate.resolve();
    await p;

    expect(applyReconciledState).not.toHaveBeenCalled();
    expect(onConflict).not.toHaveBeenCalled();
    expect(onMergedCleanly).not.toHaveBeenCalled();
    expect(saveCalls).toHaveLength(1);

    // Post-unmount enqueue must NOT start any persistence work
    await coordinator.enqueue([{ id: 'f1', name: 'One.pdf', parents: ['after-unmount'] }]);
    expect(saveCalls).toHaveLength(1);
  });

  it('7. preserves rapid queued edits arriving right after a conflict merge reconciles', async () => {
    const base: TestItem[] = [
      { id: 'f1', name: 'One.pdf', parents: ['root'] },
      { id: 'f2', name: 'Two.pdf', parents: ['root'] },
      { id: 'f3', name: 'Three.pdf', parents: ['root'] },
    ];
    let remoteValue: TestItem[] = [
      { id: 'f1', name: 'One.pdf', parents: ['folder-remote'] },
      { id: 'f2', name: 'Two.pdf', parents: ['root'] },
      { id: 'f3', name: 'Three.pdf', parents: ['root'] },
    ];
    let remoteRev = 2;
    let uiState = base;
    const loadGate = createDeferred<void>();
    let blockLoad = true;
    const saveGate = createDeferred<void>();
    let blockSaveRev2 = true;

    const coordinator = createListPersistCoordinator<TestItem>({
      saveIfRevision: async (value, expectedRev) => {
        if (expectedRev !== remoteRev) throw new FakeConflictError();
        if (expectedRev === 2 && blockSaveRev2) {
          blockSaveRev2 = false;
          await saveGate.promise;
        }
        remoteRev += 1;
        remoteValue = value;
        return remoteRev;
      },
      loadWithRevision: async () => {
        if (blockLoad) {
          blockLoad = false;
          await loadGate.promise;
        }
        return { value: remoteValue, revision: remoteRev };
      },
      isConflictError: err => err instanceof FakeConflictError,
      applyReconciledState: (from, merged, pending, rebased) => {
        uiState =
          uiState === from
            ? merged
            : pending !== null && rebased !== null && uiState === pending
              ? rebased
              : mergeStateListsById(from, uiState, merged).merged;
      },
      onMergedCleanly: vi.fn(),
      onConflict: vi.fn(),
      onExhaustedConflicts: vi.fn(),
      onError: vi.fn(),
    });
    coordinator.setBaseline(base, 1);

    // edit1 conflicts on f1
    const edit1: TestItem[] = [
      { id: 'f1', name: 'One.pdf', parents: ['folder-local'] },
      { id: 'f2', name: 'Two.pdf', parents: ['root'] },
      { id: 'f3', name: 'Three.pdf', parents: ['root'] },
    ];
    uiState = edit1;
    const p1 = coordinator.enqueue(edit1);

    // edit2 arrives during conflict load
    const edit2: TestItem[] = [
      { id: 'f1', name: 'One.pdf', parents: ['folder-local'] },
      { id: 'f2', name: 'Two.pdf', parents: ['folder-2'] },
      { id: 'f3', name: 'Three.pdf', parents: ['root'] },
    ];
    uiState = edit2;
    void coordinator.enqueue(edit2);

    loadGate.resolve();
    // Wait a tick for edit2 rebase to start saving rev 2
    await Promise.resolve();
    await Promise.resolve();

    // edit3 arrives while rebased edit2 is awaiting saveIfRevision
    const edit3: TestItem[] = uiState.map(f =>
      f.id === 'f3' ? { ...f, parents: ['folder-3'] } : f
    );
    uiState = edit3;
    void coordinator.enqueue(edit3);

    saveGate.resolve();
    await p1;

    const expected: TestItem[] = [
      { id: 'f1', name: 'One.pdf', parents: ['folder-remote'] },
      { id: 'f2', name: 'Two.pdf', parents: ['folder-2'] },
      { id: 'f3', name: 'Three.pdf', parents: ['folder-3'] },
    ];
    expect(uiState).toEqual(expected);
    expect(remoteValue).toEqual(expected);
  });

  it('8. ignores late completion of an already-started IDB write and prevents S2 UI resurrection on subsequent CAS conflict (files)', async () => {
    const base: TestItem[] = [
      { id: 'local-1', name: 'Local.txt', parents: [] },
      { id: 'd1', name: 'OldUser.pdf', parents: ['root'], isGoogleDriveItem: true },
    ];
    let sessionGen = 1;
    let isSignedIn = true;
    let idbValue: TestItem[] = base;
    let idbRev = 1;
    let uiState: TestItem[] = base;
    const txCommitGate = createDeferred<void>();
    let blockFirstSave = true;
    const applyReconciledState = vi.fn((_from: TestItem[], merged: TestItem[]) => {
      uiState = merged;
    });
    const onMergedCleanly = vi.fn();
    const onConflict = vi.fn();

    const coordinator = createListPersistCoordinator<TestItem>({
      getSessionGeneration: () => sessionGen,
      filterForUi: items =>
        isSignedIn ? items : items.filter(f => !f.isGoogleDriveItem),
      saveIfRevision: async (value, expectedRev) => {
        if (blockFirstSave) {
          blockFirstSave = false;
          await txCommitGate.promise;
          // Simulates an already-started IDB transaction committing after sign-out!
          if (expectedRev !== idbRev) throw new FakeConflictError();
          idbRev += 1;
          idbValue = value;
          return idbRev;
        }
        if (expectedRev !== idbRev) throw new FakeConflictError();
        idbRev += 1;
        idbValue = value;
        return idbRev;
      },
      loadWithRevision: async () => ({ value: idbValue, revision: idbRev }),
      isConflictError: err => err instanceof FakeConflictError,
      applyReconciledState,
      onMergedCleanly,
      onConflict,
      onExhaustedConflicts: vi.fn(),
      onError: vi.fn(),
    });
    coordinator.setBaseline(base, 1);

    // Steps 1-3: Session S1 dispatches saveIfRevision (IDB readwrite tx T1 already started)
    const s1Edit: TestItem[] = [
      { id: 'local-1', name: 'Local.txt', parents: [] },
      { id: 'd1', name: 'OldUser.pdf', parents: ['folder-old'], isGoogleDriveItem: true },
    ];
    const p1 = coordinator.enqueue(s1Edit);

    // Steps 4-6: User signs out, S1 invalidated, S2 removes Drive metadata from visible state
    sessionGen = 2;
    isSignedIn = false;
    coordinator.invalidate();
    const s2SignedOut: TestItem[] = [{ id: 'local-1', name: 'Local.txt', parents: [] }];
    uiState = s2SignedOut;
    const revBeforeCommit = coordinator.getRevision();
    const baselineBeforeCommit = coordinator.getLastPersisted();

    // Step 7: T1 commits successfully in IDB after sign-out (cannot be cancelled)
    txCommitGate.resolve();
    await p1;

    // S1's late resolution must NOT overwrite coordinator's revision/baseline or mutate UI
    expect(coordinator.getRevision()).toBe(revBeforeCommit);
    expect(coordinator.getLastPersisted()).toBe(baselineBeforeCommit);
    expect(applyReconciledState).not.toHaveBeenCalled();
    expect(onMergedCleanly).not.toHaveBeenCalled();
    expect(onConflict).not.toHaveBeenCalled();
    expect(idbRev).toBe(2);
    expect(idbValue).toEqual(s1Edit);

    // Steps 8-10: S2 attempts to persist signed-out state, hits CAS conflict against T1
    await coordinator.enqueue(s2SignedOut);

    // Signed-out UI MUST NOT resurrect S1's Drive metadata!
    expect(uiState).toEqual([{ id: 'local-1', name: 'Local.txt', parents: [] }]);
    // Legitimate remote record in IDB MUST remain preserved (not blindly deleted)
    expect(idbValue).toEqual(s1Edit);
    expect(idbRev).toBe(2);

    // Re-enqueuing the same signed-out UI snapshot must NOT loop
    await coordinator.enqueue(uiState);
    expect(idbRev).toBe(2);

    // Subsequent non-conflicting local edit in S2 persists cleanly WITHOUT wiping remote d1 or resurrecting d1 in UI
    const s2LocalEdit: TestItem[] = [{ id: 'local-1', name: 'LocalEdited.txt', parents: ['x'] }];
    uiState = s2LocalEdit;
    await coordinator.enqueue(s2LocalEdit);
    expect(uiState).toEqual(s2LocalEdit);
    expect(idbRev).toBe(3);
    expect(idbValue).toEqual([
      { id: 'local-1', name: 'LocalEdited.txt', parents: ['x'] },
      { id: 'd1', name: 'OldUser.pdf', parents: ['folder-old'], isGoogleDriveItem: true },
    ]);
  });

  it('9. prevents S2 UI resurrection of Drive folders on CAS conflict after late S1 commit (folders parity)', async () => {
    const base = [
      { id: 'local-fold', name: 'Local' },
      { id: 'drive-fold', name: 'Work', isGoogleDriveFolder: true },
    ];
    let sessionGen = 1;
    let isSignedIn = true;
    let idbValue = base;
    let idbRev = 1;
    let uiFolders = base;
    const txCommitGate = createDeferred<void>();
    let blockFirstSave = true;

    const coordinator = createListPersistCoordinator({
      getSessionGeneration: () => sessionGen,
      filterForUi: items =>
        isSignedIn ? items : items.filter(f => !f.isGoogleDriveFolder),
      saveIfRevision: async (value, expectedRev) => {
        if (blockFirstSave) {
          blockFirstSave = false;
          await txCommitGate.promise;
          if (expectedRev !== idbRev) throw new FakeConflictError();
          idbRev += 1;
          idbValue = value;
          return idbRev;
        }
        if (expectedRev !== idbRev) throw new FakeConflictError();
        idbRev += 1;
        idbValue = value;
        return idbRev;
      },
      loadWithRevision: async () => ({ value: idbValue, revision: idbRev }),
      isConflictError: err => err instanceof FakeConflictError,
      applyReconciledState: (_from, merged) => {
        uiFolders = merged;
      },
      onMergedCleanly: vi.fn(),
      onConflict: vi.fn(),
      onExhaustedConflicts: vi.fn(),
      onError: vi.fn(),
    });
    coordinator.setBaseline(base, 1);

    const s1Edit = [
      { id: 'local-fold', name: 'Local' },
      { id: 'drive-fold', name: 'Work Updated', isGoogleDriveFolder: true },
    ];
    const p1 = coordinator.enqueue(s1Edit);

    sessionGen = 2;
    isSignedIn = false;
    coordinator.invalidate();
    const s2SignedOut = [{ id: 'local-fold', name: 'Local' }];
    uiFolders = s2SignedOut;

    txCommitGate.resolve();
    await p1;

    await coordinator.enqueue(s2SignedOut);
    expect(uiFolders).toEqual([{ id: 'local-fold', name: 'Local' }]);
    expect(idbValue).toEqual(s1Edit);
    expect(idbRev).toBe(2);

    // Local folder added while signed out persists without deleting remote drive-fold or resurrecting it in UI
    const s2WithNew = [...uiFolders, { id: 'local-new', name: 'Notes' }];
    uiFolders = s2WithNew;
    await coordinator.enqueue(s2WithNew);
    expect(uiFolders).toEqual([
      { id: 'local-fold', name: 'Local' },
      { id: 'local-new', name: 'Notes' },
    ]);
    expect(idbValue).toEqual([
      { id: 'local-fold', name: 'Local' },
      { id: 'drive-fold', name: 'Work Updated', isGoogleDriveFolder: true },
      { id: 'local-new', name: 'Notes' },
    ]);
  });

  it('10. suppresses conflict toast when signed-out UI boundary only hid remote Drive items', async () => {
    const base: TestItem[] = [
      { id: 'local-1', name: 'Local.txt', parents: [] },
      { id: 'd1', name: 'OldUser.pdf', parents: ['root'], isGoogleDriveItem: true },
    ];
    let idbValue: TestItem[] = [
      { id: 'local-1', name: 'Local.txt', parents: [] },
      { id: 'd1', name: 'OldUser.pdf', parents: ['folder-B'], isGoogleDriveItem: true },
    ];
    let idbRev = 2;
    let uiState: TestItem[] = [{ id: 'local-1', name: 'Local.txt', parents: [] }];
    const onConflict = vi.fn();

    const coordinator = createListPersistCoordinator<TestItem>({
      filterForUi: items => items.filter(f => !f.isGoogleDriveItem),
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
    coordinator.setBaseline(base, 1);

    await coordinator.enqueue(uiState);
    expect(uiState).toEqual([{ id: 'local-1', name: 'Local.txt', parents: [] }]);
    expect(idbValue.find(f => f.id === 'd1')?.parents).toEqual(['folder-B']);
    expect(onConflict).not.toHaveBeenCalled();
  });

  it('11. still notifies user of visible local conflicts when signed-out UI boundary hides remote Drive items', async () => {
    const base: TestItem[] = [
      { id: 'local-1', name: 'Local.txt', parents: ['root'] },
      { id: 'd1', name: 'OldUser.pdf', parents: ['root'], isGoogleDriveItem: true },
    ];
    let idbValue: TestItem[] = [
      { id: 'local-1', name: 'Local.txt', parents: ['remote-local'] },
      { id: 'd1', name: 'OldUser.pdf', parents: ['folder-B'], isGoogleDriveItem: true },
    ];
    let idbRev = 2;
    let uiState: TestItem[] = [{ id: 'local-1', name: 'Local.txt', parents: ['local-edit'] }];
    const onConflict = vi.fn();

    const coordinator = createListPersistCoordinator<TestItem>({
      filterForUi: items => items.filter(f => !f.isGoogleDriveItem),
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
    coordinator.setBaseline(base, 1);

    await coordinator.enqueue(uiState);
    expect(uiState).toEqual([{ id: 'local-1', name: 'Local.txt', parents: ['remote-local'] }]);
    expect(idbValue.find(f => f.id === 'd1')?.parents).toEqual(['folder-B']);
    expect(onConflict).toHaveBeenCalledWith(['local-1'], false);
  });

  it('short-circuits JSON.stringify safely for unchanged reference-equal items in mergeStateListsById', () => {
    const unchanged: TestItem = { id: 'same', name: 'Unchanged.pdf', parents: ['root'] };
    const changedRemote: TestItem = { id: 'remote', name: 'RemoteNew.pdf', parents: ['b'] };
    const changedLocal: TestItem = { id: 'local', name: 'LocalNew.pdf', parents: ['a'] };
    const baseItemRemote: TestItem = { id: 'remote', name: 'RemoteOld.pdf', parents: ['root'] };
    const baseItemLocal: TestItem = { id: 'local', name: 'LocalOld.pdf', parents: ['root'] };

    const spy = vi.spyOn(JSON, 'stringify');
    const res = mergeStateListsById(
      [unchanged, baseItemRemote, baseItemLocal],
      [unchanged, baseItemRemote, changedLocal],
      [unchanged, changedRemote, baseItemLocal]
    );
    expect(res.hasConflict).toBe(false);
    expect(res.hasLocalChangesToPersist).toBe(true);
    expect(res.merged).toEqual([unchanged, changedRemote, changedLocal]);
    // Must skip stringifying `unchanged` completely (0 calls for it)
    const serializedArgs = spy.mock.calls.map(c => (c[0] as TestItem)?.id);
    expect(serializedArgs).not.toContain('same');
    spy.mockRestore();
  });
});
