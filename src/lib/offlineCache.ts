const DB_NAME = 'DriveSemanticOfflineDB';
const STORE_NAME = 'offlineBlobs';
const DB_VERSION = 1;

let dbPromise: Promise<IDBDatabase> | null = null;

function openOfflineDB(): Promise<IDBDatabase> {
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
      return reject(new Error('IndexedDB not supported'));
    }
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME);
      }
    };
    request.onsuccess = () => {
      const db = request.result;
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
    request.onerror = () => fail(request.error || new Error('Could not open offline cache'));
    request.onblocked = () => fail(new Error('Offline cache upgrade is blocked by another tab. Close older app tabs and reload.'));
  });
  return dbPromise;
}

function runTransaction<T>(
  db: IDBDatabase,
  mode: IDBTransactionMode,
  operation: (store: IDBObjectStore) => IDBRequest<T> | void
): Promise<T | undefined> {
  return new Promise((resolve, reject) => {
    let tx: IDBTransaction;
    let request: IDBRequest<T> | void;
    let result: T | undefined;
    try {
      tx = db.transaction(STORE_NAME, mode);
      request = operation(tx.objectStore(STORE_NAME));
    } catch (error) {
      reject(error);
      return;
    }

    if (request) {
      request.onsuccess = () => {
        result = request!.result;
      };
      request.onerror = () => reject(request!.error || new Error('Offline cache request failed'));
    }
    tx.oncomplete = () => resolve(result);
    tx.onerror = () => reject(tx.error || new Error('Offline cache transaction failed'));
    tx.onabort = () => reject(tx.error || new Error('Offline cache transaction was aborted'));
  });
}

export async function getOfflineBlob(fileId: string): Promise<Blob | null> {
  const db = await openOfflineDB();
  const result = await runTransaction<Blob>(db, 'readonly', store => store.get(fileId));
  return result || null;
}

export async function saveOfflineBlob(fileId: string, blob: Blob): Promise<void> {
  const db = await openOfflineDB();
  await runTransaction(db, 'readwrite', store => store.put(blob, fileId));
}

export async function removeOfflineBlob(fileId: string): Promise<void> {
  const db = await openOfflineDB();
  await runTransaction(db, 'readwrite', store => store.delete(fileId));
}

export async function removeOfflineBlobs(fileIds: string[]): Promise<void> {
  if (fileIds.length === 0) return;
  const db = await openOfflineDB();
  await runTransaction(db, 'readwrite', store => {
    for (const id of fileIds) {
      store.delete(id);
    }
  });
}

export function isOfflineAvailable(): boolean {
  return typeof indexedDB !== 'undefined';
}
