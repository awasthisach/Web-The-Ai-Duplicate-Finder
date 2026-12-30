export interface RevisionedPersisterOptions<T extends { id: string }> {
  saveIfRevision: (value: T[], expectedRevision: number) => Promise<number>;
  loadWithRevision: () => Promise<{ value: T[] | null; revision: number }>;
  isConflictError: (err: unknown) => boolean;
  onConflict: (payload: {
    latestValue: T[] | null;
    mergedValue: T[];
    latestRevision: number;
    savedUserChanges: boolean;
    isLatest: boolean;
  }) => void;
  onError: (err: unknown) => void;
}

export interface RevisionedPersister<T extends { id: string }> {
  setBaseline(value: T[] | null, revision: number): void;
  getRevision(): number;
  persist(snapshot: T[]): Promise<void>;
}

function stableEquals<T>(a: T[] | null, b: T[] | null): boolean {
  if (a === b) return true;
  if (a === null || b === null) return false;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i] && JSON.stringify(a[i]) !== JSON.stringify(b[i])) {
      return false;
    }
  }
  return true;
}

/**
 * Revision-checked IndexedDB persister shared by `files` and `folders`:
 * - Skips writing when a snapshot matches the hydrated/last-saved baseline.
 * - Serializes writes so rapid updates never race their own revision.
 * - On conflict, reloads the latest revision from IndexedDB, preserves the user's
 *   non-empty local changes (never silently dropping them), refreshes the tracked
 *   revision so subsequent saves succeed, and calls `onConflict`.
 */
export function createRevisionedStatePersister<T extends { id: string }>(
  opts: RevisionedPersisterOptions<T>
): RevisionedPersister<T> {
  let revision = 0;
  let lastSaved: T[] | null = null;
  let lastSyncedIds = new Set<string>();
  let queue: Promise<void> = Promise.resolve();
  let enqueueSeq = 0;

  const runPersist = async (snapshot: T[], runSeq: number): Promise<void> => {
    if (stableEquals(snapshot, lastSaved)) {
      return;
    }
    try {
      const nextRev = await opts.saveIfRevision(snapshot, revision);
      revision = nextRev;
      lastSaved = snapshot;
      lastSyncedIds = new Set(snapshot.map(item => item.id));
    } catch (err) {
      if (!opts.isConflictError(err)) {
        opts.onError(err);
        return;
      }
      let latest: { value: T[] | null; revision: number };
      try {
        latest = await opts.loadWithRevision();
      } catch (loadErr) {
        opts.onError(loadErr);
        return;
      }

      revision = latest.revision;
      const remoteList = latest.value ?? [];
      const baseList = lastSaved ?? [];
      const baseById = new Map(baseList.map(item => [item.id, JSON.stringify(item)]));
      const localById = new Map(snapshot.map(item => [item.id, item]));
      const remoteById = new Map(remoteList.map(item => [item.id, item]));

      // Merge so remote additions/edits survive, remote deletions win (D1),
      // and local-only items never in lastSyncedIds are preserved.
      const merged: T[] = [];
      const seen = new Set<string>();
      for (const remoteItem of remoteList) {
        seen.add(remoteItem.id);
        const localItem = localById.get(remoteItem.id);
        if (!localItem) {
          const baseJson = baseById.get(remoteItem.id);
          // Only treat as remote addition (keep it) when it wasn't deleted locally from baseline
          if (baseJson === undefined || JSON.stringify(remoteItem) !== baseJson) {
            merged.push(remoteItem);
          }
          continue;
        }
        const baseJson = baseById.get(remoteItem.id);
        const localJson = JSON.stringify(localItem);
        const localChanged = baseJson === undefined || localJson !== baseJson;
        merged.push(localChanged ? localItem : remoteItem);
      }
      for (const localItem of snapshot) {
        if (
          !seen.has(localItem.id) &&
          !remoteById.has(localItem.id) &&
          !lastSyncedIds.has(localItem.id)
        ) {
          merged.push(localItem);
        }
      }

      let savedUserChanges = false;
      let latestValue: T[] | null = latest.value;
      try {
        const nextRev = await opts.saveIfRevision(merged, latest.revision);
        revision = nextRev;
        lastSaved = merged;
        lastSyncedIds = new Set(merged.map(item => item.id));
        savedUserChanges = true;
      } catch (retryErr) {
        if (opts.isConflictError(retryErr)) {
          try {
            const refreshed = await opts.loadWithRevision();
            revision = refreshed.revision;
            lastSaved = refreshed.value;
            lastSyncedIds = new Set((refreshed.value ?? []).map(item => item.id));
            latestValue = refreshed.value;
          } catch {
            // Keep latest known revision above
          }
        } else {
          opts.onError(retryErr);
          return;
        }
      }

      opts.onConflict({
        latestValue,
        mergedValue: merged,
        latestRevision: revision,
        savedUserChanges,
        isLatest: runSeq === enqueueSeq,
      });
    }
  };

  return {
    setBaseline(value, nextRevision) {
      lastSaved = value;
      revision = nextRevision;
      lastSyncedIds = new Set((value ?? []).map(item => item.id));
    },
    getRevision() {
      return revision;
    },
    persist(snapshot) {
      const runSeq = ++enqueueSeq;
      const next = queue.then(() => runPersist(snapshot, runSeq));
      queue = next.catch(() => undefined);
      return next;
    },
  };
}
