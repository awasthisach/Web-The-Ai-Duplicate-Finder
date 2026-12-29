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

export async function loadAppState<T>(key: AppStateKey): Promise<T | null> {
  const db = await openAppDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readonly');
    const req = tx.objectStore(STORE_NAME).get(key);
    let value: T | null = null;
    let requestFailed = false;

    req.onsuccess = () => {
      value = (req.result as T) ?? null;
    };
    req.onerror = () => {
      requestFailed = true;
      reject(req.error || new Error('IndexedDB read failed.'));
    };
    tx.oncomplete = () => {
      if (!requestFailed) resolve(value);
    };
    tx.onerror = () => {
      reject(tx.error || new Error('IndexedDB read transaction failed.'));
    };
    tx.onabort = () => {
      reject(tx.error || new Error('IndexedDB read transaction was aborted.'));
    };
  });
}

export async function saveAppState<T>(key: AppStateKey, value: T): Promise<void> {
  const db = await openAppDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).put(value, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => {
      reject(tx.error || new Error('IndexedDB write transaction failed.'));
    };
    tx.onabort = () => {
      reject(tx.error || new Error('IndexedDB write transaction was aborted.'));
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
