/**
 * IndexedDB state persistence for file metadata, folders, and encrypted vault notes.
 * Replaces localStorage to avoid silent 5MB quota truncation/loss.
 */

const DB_NAME = 'DriveSemanticAppDB';
const STORE_NAME = 'appState';
const DB_VERSION = 1;

export type AppStateKey = 'files' | 'folders' | 'vault';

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
    req.onblocked = () => fail(new Error('App database upgrade is blocked by another tab. Close older app tabs and reload.'));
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
