import { describe, expect, it, vi } from 'vitest';
import {
  createListPersistCoordinator,
  mergeStateListsById,
} from '../driveSafetyGuards';

interface Item {
  id: string;
  name: string;
  parents?: string[];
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

function createFakeRevisionStore<T extends { id: string }>(initialValue: T[], initialRev = 1) {
  let value: T[] = initialValue;
  let revision = initialRev;
  const saves: Array<{ value: T[]; expectedRevision: number; nextRevision?: number }> = [];
  return {
    getValue: () => value,
    getRevision: () => revision,
    getSaves: () => saves,
    remoteWrite: (nextValue: T[]) => {
      value = nextValue;
      revision += 1;
      return revision;
    },
    saveIfRevision: async (nextValue: T[], expectedRevision: number): Promise<number> => {
      if (expectedRevision !== revision) {
        saves.push({ value: nextValue, expectedRevision });
        throw new FakeConflictError(`expected ${expectedRevision}, got ${revision}`);
      }
      revision += 1;
      value = nextValue;
      saves.push({ value: nextValue, expectedRevision, nextRevision: revision });
      return revision;
    },
    loadWithRevision: async () => ({ value, revision }),
  };
}

describe('Bug B — 3-way merge for cross-tab files/folders revision conflicts', () => {
  it('merges non-overlapping edits from both tabs without losing either change', () => {
    const base: Item[] = [
      { id: 'f1', name: 'One.pdf', parents: ['root'] },
      { id: 'f2', name: 'Two.pdf', parents: ['root'] },
    ];
    const remote: Item[] = [
      { id: 'f1', name: 'One.pdf', parents: ['folder-B'] },
      { id: 'f2', name: 'Two.pdf', parents: ['root'] },
    ];
    const local: Item[] = [
      { id: 'f1', name: 'One.pdf', parents: ['root'] },
      { id: 'f2', name: 'Two.pdf', parents: ['folder-A'] },
    ];

    const res = mergeStateListsById(base, local, remote);
    expect(res.hasConflict).toBe(false);
    expect(res.conflictedIds).toEqual([]);
    expect(res.hasLocalChangesToPersist).toBe(true);
    expect(res.merged).toEqual([
      { id: 'f1', name: 'One.pdf', parents: ['folder-B'] },
      { id: 'f2', name: 'Two.pdf', parents: ['folder-A'] },
    ]);
  });

  it('keeps new additions from both tabs cleanly', () => {
    const base: Item[] = [{ id: 'f1', name: 'One.pdf' }];
    const remote: Item[] = [{ id: 'f1', name: 'One.pdf' }, { id: 'fB', name: 'FromB.pdf' }];
    const local: Item[] = [{ id: 'f1', name: 'One.pdf' }, { id: 'fA', name: 'FromA.pdf' }];

    const res = mergeStateListsById(base, local, remote);
    expect(res.hasConflict).toBe(false);
    expect(res.hasLocalChangesToPersist).toBe(true);
    expect(res.merged.map(i => i.id)).toEqual(['f1', 'fB', 'fA']);
  });

  it('detects true conflict when both tabs edit the same item differently and keeps remote', () => {
    const base: Item[] = [{ id: 'f1', name: 'One.pdf', parents: ['root'] }];
    const remote: Item[] = [{ id: 'f1', name: 'One.pdf', parents: ['folder-B'] }];
    const local: Item[] = [{ id: 'f1', name: 'One.pdf', parents: ['folder-A'] }];

    const res = mergeStateListsById(base, local, remote);
    expect(res.hasConflict).toBe(true);
    expect(res.conflictedIds).toEqual(['f1']);
    expect(res.hasLocalChangesToPersist).toBe(false);
    expect(res.merged).toBe(remote);
  });

  it('honors deletion in one tab when the other tab left the item untouched', () => {
    const base: Item[] = [
      { id: 'f1', name: 'One.pdf' },
      { id: 'f2', name: 'Two.pdf' },
    ];
    const remote: Item[] = [{ id: 'f1', name: 'One.pdf' }];
    const local: Item[] = [
      { id: 'f1', name: 'One.pdf', parents: ['x'] },
      { id: 'f2', name: 'Two.pdf' },
    ];

    const res = mergeStateListsById(base, local, remote);
    expect(res.hasConflict).toBe(false);
    expect(res.hasLocalChangesToPersist).toBe(true);
    expect(res.merged).toEqual([{ id: 'f1', name: 'One.pdf', parents: ['x'] }]);
  });

  it('keeps local edit and marks unpersisted when remote deleted the item', () => {
    const base: Item[] = [{ id: 'f1', name: 'One.pdf', parents: ['root'] }];
    const remote: Item[] = [];
    const local: Item[] = [{ id: 'f1', name: 'One.pdf', parents: ['folder-A'] }];

    const res = mergeStateListsById(base, local, remote);
    expect(res.hasConflict).toBe(true);
    expect(res.conflictedIds).toEqual(['f1']);
    expect(res.hasLocalChangesToPersist).toBe(true);
    expect(res.merged).toEqual([{ id: 'f1', name: 'One.pdf', parents: ['folder-A'] }]);
  });
});

describe('Bug B — createListPersistCoordinator conflict reconciliation & rapid edits', () => {
  it('reconciles UI state on conflict so a subsequent move on file2 never overwrites Tab B file1', async () => {
    const base: Item[] = [
      { id: 'f1', name: 'One.pdf', parents: ['root'] },
      { id: 'f2', name: 'Two.pdf', parents: ['root'] },
    ];
    const store = createFakeRevisionStore(base, 1);
    let uiState = base;
    const onConflict = vi.fn();
    const onMergedCleanly = vi.fn();
    const onError = vi.fn();

    const coordinator = createListPersistCoordinator<Item>({
      saveIfRevision: store.saveIfRevision,
      loadWithRevision: store.loadWithRevision,
      isConflictError: err => err instanceof FakeConflictError,
      applyReconciledState: (from, merged, pending, rebased) => {
        uiState =
          uiState === from
            ? merged
            : pending !== null && rebased !== null && uiState === pending
              ? rebased
              : mergeStateListsById(from, uiState, merged).merged;
      },
      onMergedCleanly,
      onConflict,
      onExhaustedConflicts: vi.fn(),
      onError,
    });
    coordinator.setBaseline(base, 1);

    // Tab B moves f1 -> folder-X (rev 2)
    store.remoteWrite([
      { id: 'f1', name: 'One.pdf', parents: ['folder-X'] },
      { id: 'f2', name: 'Two.pdf', parents: ['root'] },
    ]);

    // Tab A moves f1 -> folder-Y (conflict!)
    uiState = [
      { id: 'f1', name: 'One.pdf', parents: ['folder-Y'] },
      { id: 'f2', name: 'Two.pdf', parents: ['root'] },
    ];
    await coordinator.enqueue(uiState);

    expect(onConflict).toHaveBeenCalledWith(['f1'], false);
    expect(uiState).toEqual([
      { id: 'f1', name: 'One.pdf', parents: ['folder-X'] },
      { id: 'f2', name: 'Two.pdf', parents: ['root'] },
    ]);
    expect(store.getRevision()).toBe(2);

    // Tab A next moves f2 -> folder-Z based on reconciled UI state
    uiState = uiState.map(item => (item.id === 'f2' ? { ...item, parents: ['folder-Z'] } : item));
    await coordinator.enqueue(uiState);

    expect(store.getValue()).toEqual([
      { id: 'f1', name: 'One.pdf', parents: ['folder-X'] },
      { id: 'f2', name: 'Two.pdf', parents: ['folder-Z'] },
    ]);
    expect(store.getRevision()).toBe(3);
    expect(onError).not.toHaveBeenCalled();
  });

  it('keeps remote on conflicted item and saves non-conflicting change from the same batch', async () => {
    const base: Item[] = [
      { id: 'f1', name: 'One.pdf', parents: ['root'] },
      { id: 'f2', name: 'Two.pdf', parents: ['root'] },
    ];
    const store = createFakeRevisionStore(base, 1);
    let uiState = base;
    const onConflict = vi.fn();

    const coordinator = createListPersistCoordinator<Item>({
      saveIfRevision: store.saveIfRevision,
      loadWithRevision: store.loadWithRevision,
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

    // Tab B moves f1 -> folder-X
    store.remoteWrite([
      { id: 'f1', name: 'One.pdf', parents: ['folder-X'] },
      { id: 'f2', name: 'Two.pdf', parents: ['root'] },
    ]);

    // Tab A changed both f1 (conflict) and f2 (non-conflicting) in one batch
    uiState = [
      { id: 'f1', name: 'One.pdf', parents: ['folder-Y'] },
      { id: 'f2', name: 'Two.pdf', parents: ['folder-Z'] },
    ];
    await coordinator.enqueue(uiState);

    expect(onConflict).toHaveBeenCalledWith(['f1'], true);
    expect(uiState).toEqual([
      { id: 'f1', name: 'One.pdf', parents: ['folder-X'] },
      { id: 'f2', name: 'Two.pdf', parents: ['folder-Z'] },
    ]);
    expect(store.getValue()).toEqual(uiState);
    expect(store.getRevision()).toBe(3);
  });

  it('preserves rapid consecutive edits made during an in-flight clean merge', async () => {
    const base: Item[] = [
      { id: 'f1', name: 'One.pdf', parents: ['root'] },
      { id: 'f2', name: 'Two.pdf', parents: ['root'] },
      { id: 'f3', name: 'Three.pdf', parents: ['root'] },
    ];
    const store = createFakeRevisionStore(base, 1);
    const gate = createDeferred<void>();
    let blockNextLoad = true;
    let uiState = base;
    const onMergedCleanly = vi.fn();

    const coordinator = createListPersistCoordinator<Item>({
      saveIfRevision: store.saveIfRevision,
      loadWithRevision: async () => {
        if (blockNextLoad) {
          blockNextLoad = false;
          await gate.promise;
        }
        return store.loadWithRevision();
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
      onMergedCleanly,
      onConflict: vi.fn(),
      onExhaustedConflicts: vi.fn(),
      onError: vi.fn(),
    });
    coordinator.setBaseline(base, 1);

    // Tab B edits f3 (rev 2)
    store.remoteWrite([
      { id: 'f1', name: 'One.pdf', parents: ['root'] },
      { id: 'f2', name: 'Two.pdf', parents: ['root'] },
      { id: 'f3', name: 'Three.pdf', parents: ['folder-B'] },
    ]);

    // Tab A edits f1 (triggers conflict -> blocked inside loadWithRevision)
    const edit1: Item[] = [
      { id: 'f1', name: 'One.pdf', parents: ['folder-A1'] },
      { id: 'f2', name: 'Two.pdf', parents: ['root'] },
      { id: 'f3', name: 'Three.pdf', parents: ['root'] },
    ];
    uiState = edit1;
    const p1 = coordinator.enqueue(edit1);

    // Rapid edit 2 (f2) arrives WHILE edit 1's merge load is still in flight
    const edit2: Item[] = [
      { id: 'f1', name: 'One.pdf', parents: ['folder-A1'] },
      { id: 'f2', name: 'Two.pdf', parents: ['folder-A2'] },
      { id: 'f3', name: 'Three.pdf', parents: ['root'] },
    ];
    uiState = edit2;
    void coordinator.enqueue(edit2);

    gate.resolve();
    await p1;

    // f1 (edit1), f2 (edit2), AND f3 (remote) must ALL survive!
    const expected: Item[] = [
      { id: 'f1', name: 'One.pdf', parents: ['folder-A1'] },
      { id: 'f2', name: 'Two.pdf', parents: ['folder-A2'] },
      { id: 'f3', name: 'Three.pdf', parents: ['folder-B'] },
    ];
    expect(uiState).toEqual(expected);
    expect(store.getValue()).toEqual(expected);
    expect(onMergedCleanly).toHaveBeenCalledTimes(1);
  });

  it('rebases rapid edit made during an in-flight conflict merge so stale file1 never overwrites remote', async () => {
    const base: Item[] = [
      { id: 'f1', name: 'One.pdf', parents: ['root'] },
      { id: 'f2', name: 'Two.pdf', parents: ['root'] },
    ];
    const store = createFakeRevisionStore(base, 1);
    const gate = createDeferred<void>();
    let blockNextLoad = true;
    let uiState = base;
    const onConflict = vi.fn();

    const coordinator = createListPersistCoordinator<Item>({
      saveIfRevision: store.saveIfRevision,
      loadWithRevision: async () => {
        if (blockNextLoad) {
          blockNextLoad = false;
          await gate.promise;
        }
        return store.loadWithRevision();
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
      onConflict,
      onExhaustedConflicts: vi.fn(),
      onError: vi.fn(),
    });
    coordinator.setBaseline(base, 1);

    // Tab B moves f1 -> folder-X (rev 2)
    store.remoteWrite([
      { id: 'f1', name: 'One.pdf', parents: ['folder-X'] },
      { id: 'f2', name: 'Two.pdf', parents: ['root'] },
    ]);

    // Tab A moves f1 -> folder-Y (conflicts -> blocked in loadWithRevision)
    const edit1: Item[] = [
      { id: 'f1', name: 'One.pdf', parents: ['folder-Y'] },
      { id: 'f2', name: 'Two.pdf', parents: ['root'] },
    ];
    uiState = edit1;
    const p1 = coordinator.enqueue(edit1);

    // While edit1's conflict merge is in flight, Tab A rapidly moves f2 -> folder-Z
    // (note edit2 still carries stale conflicted f1: folder-Y!)
    const edit2: Item[] = [
      { id: 'f1', name: 'One.pdf', parents: ['folder-Y'] },
      { id: 'f2', name: 'Two.pdf', parents: ['folder-Z'] },
    ];
    uiState = edit2;
    void coordinator.enqueue(edit2);

    gate.resolve();
    await p1;

    const expected: Item[] = [
      { id: 'f1', name: 'One.pdf', parents: ['folder-X'] },
      { id: 'f2', name: 'Two.pdf', parents: ['folder-Z'] },
    ];
    expect(uiState).toEqual(expected);
    expect(store.getValue()).toEqual(expected);
    expect(store.getRevision()).toBe(3);
    expect(onConflict).toHaveBeenCalledWith(['f1'], false);
  });

  it('does not overwrite remote when the same conflicted item is edited again during an in-flight conflict merge', async () => {
    const base: Item[] = [{ id: 'f1', name: 'One.pdf', parents: ['root'] }];
    const store = createFakeRevisionStore(base, 1);
    const gate = createDeferred<void>();
    let blockNextLoad = true;
    let uiState = base;
    const onConflict = vi.fn();

    const coordinator = createListPersistCoordinator<Item>({
      saveIfRevision: store.saveIfRevision,
      loadWithRevision: async () => {
        if (blockNextLoad) {
          blockNextLoad = false;
          await gate.promise;
        }
        return store.loadWithRevision();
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
      onConflict,
      onExhaustedConflicts: vi.fn(),
      onError: vi.fn(),
    });
    coordinator.setBaseline(base, 1);

    store.remoteWrite([{ id: 'f1', name: 'One.pdf', parents: ['folder-X'] }]);

    const edit1: Item[] = [{ id: 'f1', name: 'One.pdf', parents: ['folder-Y'] }];
    uiState = edit1;
    const p1 = coordinator.enqueue(edit1);

    const edit2: Item[] = [{ id: 'f1', name: 'One.pdf', parents: ['folder-Z'] }];
    uiState = edit2;
    void coordinator.enqueue(edit2);

    gate.resolve();
    await p1;

    expect(uiState).toEqual([{ id: 'f1', name: 'One.pdf', parents: ['folder-X'] }]);
    expect(store.getValue()).toEqual([{ id: 'f1', name: 'One.pdf', parents: ['folder-X'] }]);
    expect(store.getRevision()).toBe(2);
    expect(onConflict).toHaveBeenCalledWith(['f1'], false);
  });

  it('handles multi-attempt retry without reverting a conflict resolved on attempt 1', async () => {
    const base: Item[] = [
      { id: 'f1', name: 'One.pdf', parents: ['root'] },
      { id: 'f2', name: 'Two.pdf', parents: ['root'] },
      { id: 'f3', name: 'Three.pdf', parents: ['root'] },
    ];
    const store = createFakeRevisionStore(base, 1);
    let uiState = base;
    let injectTabCAfterAttempt1 = true;
    const onConflict = vi.fn();

    const coordinator = createListPersistCoordinator<Item>({
      saveIfRevision: async (val, expectedRev) => {
        if (expectedRev === 2 && injectTabCAfterAttempt1) {
          injectTabCAfterAttempt1 = false;
          // Tab C sneaks in right before attempt 2 saves merged1!
          store.remoteWrite([
            { id: 'f1', name: 'One.pdf', parents: ['folder-B'] },
            { id: 'f2', name: 'Two.pdf', parents: ['root'] },
            { id: 'f3', name: 'Three.pdf', parents: ['folder-C'] },
          ]);
        }
        return store.saveIfRevision(val, expectedRev);
      },
      loadWithRevision: store.loadWithRevision,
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

    // Tab B edits f1 -> folder-B (rev 2)
    store.remoteWrite([
      { id: 'f1', name: 'One.pdf', parents: ['folder-B'] },
      { id: 'f2', name: 'Two.pdf', parents: ['root'] },
      { id: 'f3', name: 'Three.pdf', parents: ['root'] },
    ]);

    // Tab A edits both f1 (conflicts with B) and f2 (non-conflicting)
    uiState = [
      { id: 'f1', name: 'One.pdf', parents: ['folder-A'] },
      { id: 'f2', name: 'Two.pdf', parents: ['folder-A2'] },
      { id: 'f3', name: 'Three.pdf', parents: ['root'] },
    ];
    await coordinator.enqueue(uiState);

    const expected: Item[] = [
      { id: 'f1', name: 'One.pdf', parents: ['folder-B'] },
      { id: 'f2', name: 'Two.pdf', parents: ['folder-A2'] },
      { id: 'f3', name: 'Three.pdf', parents: ['folder-C'] },
    ];
    expect(uiState).toEqual(expected);
    expect(store.getValue()).toEqual(expected);
    expect(store.getRevision()).toBe(4);
    expect(onConflict).toHaveBeenCalledWith(['f1'], true);
  });

  it('skips unchanged hydrated snapshot without writing to storage', async () => {
    const base: Item[] = [{ id: 'f1', name: 'One.pdf', parents: ['root'] }];
    const store = createFakeRevisionStore(base, 5);
    const coordinator = createListPersistCoordinator<Item>({
      saveIfRevision: store.saveIfRevision,
      loadWithRevision: store.loadWithRevision,
      isConflictError: err => err instanceof FakeConflictError,
      applyReconciledState: vi.fn(),
      onMergedCleanly: vi.fn(),
      onConflict: vi.fn(),
      onExhaustedConflicts: vi.fn(),
      onError: vi.fn(),
    });
    coordinator.setBaseline(base, 5);

    await coordinator.enqueue(base);
    expect(store.getSaves()).toHaveLength(0);
    expect(store.getRevision()).toBe(5);
  });

  it('leaves baseline, revision, and UI untouched on non-conflict persistence errors', async () => {
    const base: Item[] = [{ id: 'f1', name: 'One.pdf', parents: ['root'] }];
    const onError = vi.fn();
    const applyReconciledState = vi.fn();
    const coordinator = createListPersistCoordinator<Item>({
      saveIfRevision: async () => {
        throw new Error('QuotaExceededError');
      },
      loadWithRevision: async () => ({ value: base, revision: 1 }),
      isConflictError: err => err instanceof FakeConflictError,
      applyReconciledState,
      onMergedCleanly: vi.fn(),
      onConflict: vi.fn(),
      onExhaustedConflicts: vi.fn(),
      onError,
    });
    coordinator.setBaseline(base, 1);

    await coordinator.enqueue([{ id: 'f1', name: 'One.pdf', parents: ['folder-A'] }]);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(applyReconciledState).not.toHaveBeenCalled();
    expect(coordinator.getRevision()).toBe(1);
    expect(coordinator.getLastPersisted()).toBe(base);
  });

  it('reconciles UI and avoids infinite re-enqueue when conflict retries are exhausted', async () => {
    const base: Item[] = [
      { id: 'f1', name: 'One.pdf', parents: ['root'] },
      { id: 'f2', name: 'Two.pdf', parents: ['root'] },
    ];
    let remoteRev = 1;
    let uiState = base;
    let saveCalls = 0;
    const onConflict = vi.fn();
    const onExhaustedConflicts = vi.fn();

    const coordinator = createListPersistCoordinator<Item>({
      maxAttempts: 2,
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
      { id: 'f2', name: 'Two.pdf', parents: ['local-ok'] },
    ];
    await coordinator.enqueue(uiState);

    expect(saveCalls).toBe(2);
    expect(onExhaustedConflicts).toHaveBeenCalledWith(true, ['f1']);
    expect(onConflict).not.toHaveBeenCalled();
    // UI keeps remote on conflicted f1 and local on f2
    expect(uiState).toEqual([
      { id: 'f1', name: 'One.pdf', parents: ['remote-3'] },
      { id: 'f2', name: 'Two.pdf', parents: ['local-ok'] },
    ]);
    // Re-enqueuing the exact reconciled snapshot does NOT trigger an infinite retry loop
    await coordinator.enqueue(uiState);
    expect(saveCalls).toBe(2);
  });

  it('applies identical conflict reconciliation semantics to folders', async () => {
    const baseFolders = [
      { id: 'fold-1', name: 'Finance', fileCount: 1 },
      { id: 'fold-2', name: 'Engineering', fileCount: 2 },
    ];
    const store = createFakeRevisionStore(baseFolders, 1);
    let uiFolders = baseFolders;
    const onConflict = vi.fn();

    const coordinator = createListPersistCoordinator({
      saveIfRevision: store.saveIfRevision,
      loadWithRevision: store.loadWithRevision,
      isConflictError: err => err instanceof FakeConflictError,
      applyReconciledState: (_from, merged) => {
        uiFolders = merged;
      },
      onMergedCleanly: vi.fn(),
      onConflict,
      onExhaustedConflicts: vi.fn(),
      onError: vi.fn(),
    });
    coordinator.setBaseline(baseFolders, 1);

    // Tab B renames fold-1
    store.remoteWrite([
      { id: 'fold-1', name: 'Finance 2026', fileCount: 1 },
      { id: 'fold-2', name: 'Engineering', fileCount: 2 },
    ]);

    // Tab A renames fold-1 differently (conflict)
    uiFolders = [
      { id: 'fold-1', name: 'Tax Records', fileCount: 1 },
      { id: 'fold-2', name: 'Engineering', fileCount: 2 },
    ];
    await coordinator.enqueue(uiFolders);

    expect(onConflict).toHaveBeenCalledWith(['fold-1'], false);
    expect(uiFolders[0].name).toBe('Finance 2026');

    // Tab A then adds fold-3 -> fold-1 MUST remain 'Finance 2026'
    uiFolders = [...uiFolders, { id: 'fold-3', name: 'Legal', fileCount: 0 }];
    await coordinator.enqueue(uiFolders);

    expect(store.getValue()).toEqual([
      { id: 'fold-1', name: 'Finance 2026', fileCount: 1 },
      { id: 'fold-2', name: 'Engineering', fileCount: 2 },
      { id: 'fold-3', name: 'Legal', fileCount: 0 },
    ]);
  });
});
