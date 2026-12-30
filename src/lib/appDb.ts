/**
 * IndexedDB state persistence for file metadata, folders, encrypted vault notes,
 * keep-one rules, and write-ahead moveLog records for safe Undo.
 * Preserves full transaction-completion semantics, onversionchange, onblocked,
 * and late-open connection cleanup.
 */

import { MoveLogEntry } from '../types';

const DB_NAME = 'DriveSemanticAppDB';
const STORE_NAME = 'appState';
const MOVE_LOG_STORE = 'moveLog';
const DB_VERSION = 2;

export type AppStateKey = 'files' | 'folders' | 'vault' | 'keepRules';

const REV_KEY_SUFFIX = '__rev';

function revKey(key: AppStateKey): string {
  return `${key}${REV_KEY_SUFFIX}`;
}

function normalizeRevision(raw: unknown): number {
  return typeof raw === 'number' && Number.isInteger(raw) && raw >= 0 ? raw : 0;
}

export class AppStateConflictError extends Error {
  readonly key: AppStateKey;
  readonly expectedRevision: number;
  readonly currentRevision: number;

  constructor(key: AppStateKey, expectedRevision: number, currentRevision: number) {
    super(
      `IndexedDB state conflict for "${key}": expected revision ${expectedRevision}, found ${currentRevision}. Another tab modified this data.`
    );
    this.name = 'AppStateConflictError';
    this.key = key;
    this.expectedRevision = expectedRevision;
    this.currentRevision = currentRevision;
  }
}

let dbPromise: Promise<IDBDatabase> | null = null;

function openAppDB(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    let settled = false;
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      dbPromise = null;
      reject(error);
    };
    if (typeof indexedDB === 'undefined') {
      dbPromise = null;
      reject(new Error('IndexedDB not supported'));
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME);
      }
      if (!db.objectStoreNames.contains(MOVE_LOG_STORE)) {
        const logStore = db.createObjectStore(MOVE_LOG_STORE, {
          keyPath: 'id',
          autoIncrement: true,
        });
        logStore.createIndex('batchId', 'batchId', { unique: false });
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      if (settled) {
        db.close();
        return;
      }
      settled = true;
      db.onclose = () => {
        dbPromise = null;
      };
      db.onversionchange = () => {
        db.close();
        dbPromise = null;
      };
      resolve(db);
    };
    req.onerror = () => fail(req.error || new Error('Could not open app database'));
    req.onblocked = () =>
      fail(
        new Error('App database upgrade is blocked by another tab. Close older app tabs and reload.')
      );
  });
  return dbPromise;
}

export async function loadAppStateWithRevision<T>(
  key: AppStateKey
): Promise<{ value: T | null; revision: number }> {
  const db = await openAppDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readonly');
    const store = tx.objectStore(STORE_NAME);
    const valReq = store.get(key);
    const revReq = store.get(revKey(key));
    let value: T | null = null;
    let revision = 0;
    let requestFailed = false;

    valReq.onsuccess = () => {
      value = (valReq.result as T) ?? null;
    };
    valReq.onerror = () => {
      requestFailed = true;
      reject(valReq.error || new Error('IndexedDB read failed.'));
    };
    revReq.onsuccess = () => {
      revision = normalizeRevision(revReq.result);
    };
    revReq.onerror = () => {
      requestFailed = true;
      reject(revReq.error || new Error('IndexedDB revision read failed.'));
    };
    tx.oncomplete = () => {
      if (!requestFailed) resolve({ value, revision });
    };
    tx.onerror = () => {
      reject(tx.error || new Error('IndexedDB read transaction failed.'));
    };
    tx.onabort = () => {
      reject(tx.error || new Error('IndexedDB read transaction was aborted.'));
    };
  });
}

export async function loadAppState<T>(key: AppStateKey): Promise<T | null> {
  const { value } = await loadAppStateWithRevision<T>(key);
  return value;
}

/**
 * Atomically compares the persisted revision and writes the new value + incremented
 * revision within the same IndexedDB readwrite transaction. Throws AppStateConflictError
 * without modifying stored data if another tab advanced the revision first.
 */
export async function saveAppStateIfRevision<T>(
  key: AppStateKey,
  value: T,
  expectedRevision: number
): Promise<number> {
  const expected = normalizeRevision(expectedRevision);
  const db = await openAppDB();
  return new Promise<number>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    const store = tx.objectStore(STORE_NAME);
    const revGetReq = store.get(revKey(key));
    let settled = false;
    let nextRevision = expected;
    let conflictError: AppStateConflictError | null = null;

    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    revGetReq.onsuccess = () => {
      const currentRevision = normalizeRevision(revGetReq.result);
      if (currentRevision !== expected) {
        conflictError = new AppStateConflictError(key, expected, currentRevision);
        return;
      }
      nextRevision = currentRevision + 1;
      const valPutReq = store.put(value, key);
      const revPutReq = store.put(nextRevision, revKey(key));
      valPutReq.onerror = () => {
        fail(valPutReq.error || new Error('IndexedDB write failed.'));
      };
      revPutReq.onerror = () => {
        fail(revPutReq.error || new Error('IndexedDB revision write failed.'));
      };
    };
    revGetReq.onerror = () => {
      fail(revGetReq.error || new Error('IndexedDB revision check failed.'));
    };
    tx.oncomplete = () => {
      if (settled) return;
      settled = true;
      if (conflictError) {
        reject(conflictError);
      } else {
        resolve(nextRevision);
      }
    };
    tx.onerror = () => {
      fail(tx.error || new Error('IndexedDB write transaction failed.'));
    };
    tx.onabort = () => {
      fail(tx.error || new Error('IndexedDB write transaction was aborted.'));
    };
  });
}

export async function saveAppState<T>(key: AppStateKey, value: T): Promise<void> {
  const db = await openAppDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    const store = tx.objectStore(STORE_NAME);
    const revGetReq = store.get(revKey(key));
    let settled = false;

    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    revGetReq.onsuccess = () => {
      const currentRevision = normalizeRevision(revGetReq.result);
      const valPutReq = store.put(value, key);
      const revPutReq = store.put(currentRevision + 1, revKey(key));
      valPutReq.onerror = () => fail(valPutReq.error || new Error('IndexedDB write failed.'));
      revPutReq.onerror = () => fail(revPutReq.error || new Error('IndexedDB revision write failed.'));
    };
    revGetReq.onerror = () => {
      fail(revGetReq.error || new Error('IndexedDB revision read failed.'));
    };
    tx.oncomplete = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    tx.onerror = () => {
      fail(tx.error || new Error('IndexedDB write transaction failed.'));
    };
    tx.onabort = () => {
      fail(tx.error || new Error('IndexedDB write transaction was aborted.'));
    };
  });
}

export async function addMoveLogEntries(
  entries: Array<Omit<MoveLogEntry, 'id'>>
): Promise<MoveLogEntry[]> {
  if (entries.length === 0) return [];
  const db = await openAppDB();
  return new Promise<MoveLogEntry[]>((resolve, reject) => {
    const tx = db.transaction(MOVE_LOG_STORE, 'readwrite');
    const store = tx.objectStore(MOVE_LOG_STORE);
    const results: MoveLogEntry[] = [];
    let requestFailed = false;

    for (const entry of entries) {
      const req = store.add(entry);
      req.onsuccess = () => {
        results.push({ ...entry, id: Number(req.result) });
      };
      req.onerror = () => {
        requestFailed = true;
        reject(req.error || new Error('moveLog write failed.'));
      };
    }
    tx.oncomplete = () => {
      if (!requestFailed) resolve(results);
    };
    tx.onerror = () => {
      reject(tx.error || new Error('moveLog write transaction failed.'));
    };
    tx.onabort = () => {
      reject(tx.error || new Error('moveLog write transaction was aborted.'));
    };
  });
}

export async function updateMoveLogEntry(entry: MoveLogEntry): Promise<void> {
  if (typeof entry.id !== 'number') {
    throw new Error('Cannot update moveLog entry without numeric id.');
  }
  const db = await openAppDB();
  return new Promise<void>((resolve, reject) => {
    const tx = db.transaction(MOVE_LOG_STORE, 'readwrite');
    tx.objectStore(MOVE_LOG_STORE).put(entry);
    tx.oncomplete = () => resolve();
    tx.onerror = () => {
      reject(tx.error || new Error('moveLog update transaction failed.'));
    };
    tx.onabort = () => {
      reject(tx.error || new Error('moveLog update transaction was aborted.'));
    };
  });
}

export async function getMoveLogEntries(): Promise<MoveLogEntry[]> {
  const db = await openAppDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(MOVE_LOG_STORE, 'readonly');
    const req = tx.objectStore(MOVE_LOG_STORE).getAll();
    let rows: MoveLogEntry[] = [];
    let requestFailed = false;

    req.onsuccess = () => {
      rows = Array.isArray(req.result) ? (req.result as MoveLogEntry[]) : [];
      rows.sort((a, b) => (a.id ?? 0) - (b.id ?? 0));
    };
    req.onerror = () => {
      requestFailed = true;
      reject(req.error || new Error('moveLog read failed.'));
    };
    tx.oncomplete = () => {
      if (!requestFailed) resolve(rows);
    };
    tx.onerror = () => {
      reject(tx.error || new Error('moveLog read transaction failed.'));
    };
    tx.onabort = () => {
      reject(tx.error || new Error('moveLog read transaction was aborted.'));
    };
  });
}

export async function getLastMoveBatch(): Promise<MoveLogEntry[]> {
  const entries = await getMoveLogEntries();
  if (entries.length === 0) return [];
  const latest = entries[entries.length - 1];
  if (latest.batchId) {
    return entries.filter(e => e.batchId === latest.batchId);
  }
  return [latest];
}

export async function hasMoveLogEntries(): Promise<boolean> {
  const db = await openAppDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(MOVE_LOG_STORE, 'readonly');
    const req = tx.objectStore(MOVE_LOG_STORE).count();
    let count = 0;
    let requestFailed = false;

    req.onsuccess = () => {
      count = req.result ?? 0;
    };
    req.onerror = () => {
      requestFailed = true;
      reject(req.error || new Error('moveLog count failed.'));
    };
    tx.oncomplete = () => {
      if (!requestFailed) resolve(count > 0);
    };
    tx.onerror = () => {
      reject(tx.error || new Error('moveLog count transaction failed.'));
    };
    tx.onabort = () => {
      reject(tx.error || new Error('moveLog count transaction was aborted.'));
    };
  });
}

export async function removeMoveLogEntries(ids: number[]): Promise<void> {
  if (ids.length === 0) return;
  const db = await openAppDB();
  return new Promise<void>((resolve, reject) => {
    const tx = db.transaction(MOVE_LOG_STORE, 'readwrite');
    const store = tx.objectStore(MOVE_LOG_STORE);
    for (const id of ids) {
      store.delete(id);
    }
    tx.oncomplete = () => resolve();
    tx.onerror = () => {
      reject(tx.error || new Error('moveLog delete transaction failed.'));
    };
    tx.onabort = () => {
      reject(tx.error || new Error('moveLog delete transaction was aborted.'));
    };
  });
}
