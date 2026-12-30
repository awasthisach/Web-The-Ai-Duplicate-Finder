import { expect, test } from '@playwright/test';

async function waitForAppDb(page: import('@playwright/test').Page) {
  await page.waitForFunction(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('DriveSemanticAppDB');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const hasStores =
      db.objectStoreNames.contains('appState') && db.objectStoreNames.contains('moveLog');
    const files = hasStores
      ? await new Promise<unknown>(resolve => {
          const req = db.transaction('appState', 'readonly').objectStore('appState').get('files');
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => resolve(null);
        })
      : null;
    db.close();
    return hasStores && Array.isArray(files) && files.length > 0;
  }, undefined, { timeout: 10_000 });
}

test('surfaces unfinished pending WAL records on startup after reload', async ({ page }) => {
  await page.goto('/');
  await waitForAppDb(page);

  await page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('DriveSemanticAppDB', 2);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction('moveLog', 'readwrite');
      tx.objectStore('moveLog').add({
        batchId: 'wal-reload-test',
        fileId: 'drive-file-1',
        fileName: 'PendingMove.pdf',
        fromParents: ['root'],
        toParentId: 'archive',
        status: 'pending',
        timestamp: new Date().toISOString(),
        isGoogleDriveItem: true,
      });
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
    db.close();
  });

  await page.reload();
  await expect(page.getByText(/unfinished Move WAL record/i)).toBeVisible({ timeout: 10_000 });
});

test('prevents stale cross-tab Vault save from overwriting newer encrypted notes', async ({ context }) => {
  const tabA = await context.newPage();
  await tabA.goto('/');
  await waitForAppDb(tabA);

  const tabB = await context.newPage();
  await tabB.goto('/');
  await waitForAppDb(tabB);

  // Tab B adds a note and advances vault__rev
  await tabB.getByRole('button', { name: 'Encrypted Vault', exact: true }).click();
  await tabB.getByRole('button', { name: 'New Encrypted Note' }).click();
  await tabB.getByPlaceholder('Title (e.g. Tax PINs, Recovery Keys)').fill('Tab B Secret');
  await tabB.getByPlaceholder(/Confidential content/).fill('Saved by tab B');
  await tabB.getByPlaceholder(/Encryption passphrase/).fill('StrongPassphrase123');
  await tabB.getByRole('button', { name: 'Encrypt & Save' }).click();
  await expect(tabB.getByText('Encrypted note', { exact: true })).toBeVisible();

  // Tab A (loaded at the older revision) attempts to save a note and must be rejected
  await tabA.getByRole('button', { name: 'Encrypted Vault', exact: true }).click();
  await tabA.getByRole('button', { name: 'New Encrypted Note' }).click();
  await tabA.getByPlaceholder('Title (e.g. Tax PINs, Recovery Keys)').fill('Tab A Stale');
  await tabA.getByPlaceholder(/Confidential content/).fill('Must not overwrite tab B');
  await tabA.getByPlaceholder(/Encryption passphrase/).fill('StrongPassphrase123');
  await tabA.getByRole('button', { name: 'Encrypt & Save' }).click();

  await expect(tabA.getByText(/Another browser tab modified the Vault/i)).toBeVisible();

  // Verify IndexedDB still holds only Tab B's encrypted record
  const storedCount = await tabB.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('DriveSemanticAppDB', 2);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const vault = await new Promise<unknown>(resolve => {
      const req = db.transaction('appState', 'readonly').objectStore('appState').get('vault');
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    });
    db.close();
    return Array.isArray(vault) ? vault.length : -1;
  });
  expect(storedCount).toBe(1);

  await tabA.close();
  await tabB.close();
});

test('prevents stale cross-tab files update from overwriting newer tab metadata', async ({ context }) => {
  const tabA = await context.newPage();
  await tabA.goto('/');
  await waitForAppDb(tabA);

  const initialRev = await tabA.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('DriveSemanticAppDB', 2);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const rev = await new Promise<unknown>(resolve => {
      const req = db.transaction('appState', 'readonly').objectStore('appState').get('files__rev');
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(0);
    });
    db.close();
    return typeof rev === 'number' ? rev : 0;
  });

  const tabB = await context.newPage();
  await tabB.goto('/');
  await waitForAppDb(tabB);

  // Tab B moves the first demo file to Financial Records, advancing files__rev in IndexedDB
  const firstFile = 'Q3 Financial Performance Report 2026.xlsx';
  await tabB.getByRole('button', { name: `Select ${firstFile}` }).click();
  await tabB.getByRole('button', { name: /Move to folder/ }).click();
  const dialogB = tabB.getByRole('dialog', { name: /Move 1 file/ });
  await dialogB.waitFor({ state: 'visible' });
  await dialogB.getByRole('button', { name: /Financial Records/ }).click();
  await dialogB.getByRole('button', { name: 'Move Here' }).click();
  await expect(tabB.getByText(/Moved 1 file\(s\) \(Demo\/local mode\)/i)).toBeVisible();

  // Wait for Tab B's persistence queue to commit the updated files array and revision
  const revAfterB = await tabB.waitForFunction(async (baseRev: number) => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('DriveSemanticAppDB', 2);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const rev = await new Promise<unknown>(resolve => {
      const req = db.transaction('appState', 'readonly').objectStore('appState').get('files__rev');
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(0);
    });
    db.close();
    return typeof rev === 'number' && rev > baseRev ? rev : false;
  }, initialRev, { timeout: 10_000 });
  const committedRevB = await revAfterB.jsonValue();

  // Tab A (still holding the older files__rev) moves the SAME file to a DIFFERENT folder -> must hit conflict guard
  await tabA.getByRole('button', { name: `Select ${firstFile}` }).click();
  await tabA.getByRole('button', { name: /Move to folder/ }).click();
  const dialogA = tabA.getByRole('dialog', { name: /Move 1 file/ });
  await dialogA.waitFor({ state: 'visible' });
  await dialogA.getByRole('button', { name: /Engineering & AI/ }).click();
  await dialogA.getByRole('button', { name: 'Move Here' }).click();

  await expect(tabA.getByText(/Another tab updated saved file metadata/i)).toBeVisible({ timeout: 10_000 });

  const stateAfterA = await tabA.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('DriveSemanticAppDB', 2);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const read = (key: string) =>
      new Promise<unknown>(resolve => {
        const req = db.transaction('appState', 'readonly').objectStore('appState').get(key);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(null);
      });
    const rev = await read('files__rev');
    const files = (await read('files')) as Array<{ name: string; parents?: string[] }>;
    db.close();
    return {
      rev,
      parents: files?.find(f => f.name === 'Q3 Financial Performance Report 2026.xlsx')?.parents,
    };
  });
  expect(stateAfterA.rev).toBe(committedRevB);
  expect(stateAfterA.parents).toEqual(['f-1']);

  await tabA.close();
  await tabB.close();
});

test('does not overwrite Tab B conflicted file1 when Tab A moves file2 after a conflict', async ({ context }) => {
  const tabA = await context.newPage();
  await tabA.goto('/');
  await waitForAppDb(tabA);

  const initialRev = await tabA.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('DriveSemanticAppDB', 2);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const rev = await new Promise<unknown>(resolve => {
      const req = db.transaction('appState', 'readonly').objectStore('appState').get('files__rev');
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(0);
    });
    db.close();
    return typeof rev === 'number' ? rev : 0;
  });

  const tabB = await context.newPage();
  await tabB.goto('/');
  await waitForAppDb(tabB);

  const file1 = 'Q3 Financial Performance Report 2026.xlsx';
  const file2 = 'Product Strategy & AI Roadmap 2026.pdf';

  // 1. Tab B moves file1 to Financial Records (f-1) and commits.
  await tabB.getByRole('button', { name: `Select ${file1}` }).click();
  await tabB.getByRole('button', { name: /Move to folder/ }).click();
  const dialogB = tabB.getByRole('dialog', { name: /Move 1 file/ });
  await dialogB.waitFor({ state: 'visible' });
  await dialogB.getByRole('button', { name: /Financial Records/ }).click();
  await dialogB.getByRole('button', { name: 'Move Here' }).click();
  await expect(tabB.getByText(/Moved 1 file\(s\) \(Demo\/local mode\)/i)).toBeVisible();

  const revAfterB = await tabB.waitForFunction(async (baseRev: number) => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('DriveSemanticAppDB', 2);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const rev = await new Promise<unknown>(resolve => {
      const req = db.transaction('appState', 'readonly').objectStore('appState').get('files__rev');
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(0);
    });
    db.close();
    return typeof rev === 'number' && rev > baseRev ? rev : false;
  }, initialRev, { timeout: 10_000 });
  const committedRevB = await revAfterB.jsonValue();

  // 2. Tab A (stale) tries to move file1 to Engineering & AI (f-2) -> conflict.
  await tabA.getByRole('button', { name: `Select ${file1}` }).click();
  await tabA.getByRole('button', { name: /Move to folder/ }).click();
  const dialogA1 = tabA.getByRole('dialog', { name: /Move 1 file/ });
  await dialogA1.waitFor({ state: 'visible' });
  await dialogA1.getByRole('button', { name: /Engineering & AI/ }).click();
  await dialogA1.getByRole('button', { name: 'Move Here' }).click();
  await expect(tabA.getByText(/Another tab updated saved file metadata/i)).toBeVisible({ timeout: 10_000 });

  // Deselect file1 if still selected, then move file2 to Marketing & Brand (f-3).
  const file1Btn = tabA.getByRole('button', { name: `Select ${file1}` });
  if (await file1Btn.getAttribute('aria-pressed') === 'true') {
    await file1Btn.click();
  }
  await tabA.getByRole('button', { name: `Select ${file2}` }).click();
  await tabA.getByRole('button', { name: /Move to folder/ }).click();
  const dialogA2 = tabA.getByRole('dialog', { name: /Move 1 file/ });
  await dialogA2.waitFor({ state: 'visible' });
  await dialogA2.getByRole('button', { name: /Marketing & Brand/ }).click();
  await dialogA2.getByRole('button', { name: 'Move Here' }).click();

  await tabA.waitForFunction(async (baseRev: number) => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('DriveSemanticAppDB', 2);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const rev = await new Promise<unknown>(resolve => {
      const req = db.transaction('appState', 'readonly').objectStore('appState').get('files__rev');
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(0);
    });
    db.close();
    return typeof rev === 'number' && rev > baseRev;
  }, committedRevB, { timeout: 10_000 });

  const finalState = await tabA.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('DriveSemanticAppDB', 2);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const files = await new Promise<Array<{ name: string; parents?: string[] }>>(resolve => {
      const req = db.transaction('appState', 'readonly').objectStore('appState').get('files');
      req.onsuccess = () => resolve(Array.isArray(req.result) ? req.result : []);
      req.onerror = () => resolve([]);
    });
    db.close();
    return {
      file1Parents: files.find(f => f.name === 'Q3 Financial Performance Report 2026.xlsx')?.parents,
      file2Parents: files.find(f => f.name === 'Product Strategy & AI Roadmap 2026.pdf')?.parents,
    };
  });

  // Tab B's move on file1 MUST survive AND Tab A's move on file2 MUST be saved.
  expect(finalState.file1Parents).toEqual(['f-1']);
  expect(finalState.file2Parents).toEqual(['f-3']);

  await tabA.close();
  await tabB.close();
});

test('does not re-save unchanged files or folders on hydration reload', async ({ page }) => {
  await page.goto('/');
  await waitForAppDb(page);

  // Seed a clean folders record too, then reload and verify neither revision increments.
  const before = await page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('DriveSemanticAppDB', 2);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const read = (key: string) =>
      new Promise<unknown>(resolve => {
        const req = db.transaction('appState', 'readonly').objectStore('appState').get(key);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(undefined);
      });
    const filesRev = (await read('files__rev')) ?? 0;
    const foldersRev = (await read('folders__rev')) ?? 0;
    db.close();
    return { filesRev, foldersRev };
  });

  await page.reload();
  await waitForAppDb(page);
  // Give persistence effects a chance to fire erroneously if the bug is present.
  await page.waitForTimeout(800);

  const after = await page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('DriveSemanticAppDB', 2);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const read = (key: string) =>
      new Promise<unknown>(resolve => {
        const req = db.transaction('appState', 'readonly').objectStore('appState').get(key);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(undefined);
      });
    const filesRev = (await read('files__rev')) ?? 0;
    const foldersRev = (await read('folders__rev')) ?? 0;
    db.close();
    return { filesRev, foldersRev };
  });

  expect(after).toEqual(before);
});

test('merges non-overlapping cross-tab file updates instead of silently dropping Tab A save', async ({ context }) => {
  const tabA = await context.newPage();
  await tabA.goto('/');
  await waitForAppDb(tabA);

  const tabB = await context.newPage();
  await tabB.goto('/');
  await waitForAppDb(tabB);

  const firstFile = 'Q3 Financial Performance Report 2026.xlsx';
  const secondFile = 'Product Strategy & AI Roadmap 2026.pdf';

  // Tab B moves firstFile (advances files__rev)
  await tabB.getByRole('button', { name: `Select ${firstFile}` }).click();
  await tabB.getByRole('button', { name: /Move to folder/ }).click();
  await tabB.getByRole('dialog', { name: /Move 1 file/ }).waitFor({ state: 'visible' });
  await tabB.getByRole('button', { name: 'Move Here' }).click();
  await expect(tabB.getByText(/Moved 1 file\(s\) \(Demo\/local mode\)/i)).toBeVisible();

  await tabB.waitForFunction(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('DriveSemanticAppDB', 2);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const files = await new Promise<Array<{ name: string; parents?: string[] }>>(resolve => {
      const req = db.transaction('appState', 'readonly').objectStore('appState').get('files');
      req.onsuccess = () => resolve(Array.isArray(req.result) ? req.result : []);
      req.onerror = () => resolve([]);
    });
    db.close();
    const target = files.find(f => f.name === 'Q3 Financial Performance Report 2026.xlsx');
    return Boolean(target && Array.isArray(target.parents) && target.parents.length === 0);
  }, undefined, { timeout: 10_000 });

  // Wait for Tab B's move to complete; now Tab A (still on older rev) moves secondFile
  await tabA.getByRole('button', { name: `Select ${secondFile}` }).click();
  await tabA.getByRole('button', { name: /Move to folder/ }).click();
  await tabA.getByRole('dialog', { name: /Move 1 file/ }).waitFor({ state: 'visible' });
  await tabA.getByRole('button', { name: 'Move Here' }).click();

  // Both non-overlapping edits must be persisted in IndexedDB after 3-way merge.
  await tabA.waitForFunction(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('DriveSemanticAppDB', 2);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const files = await new Promise<Array<{ name: string; parents?: string[] }>>(resolve => {
      const req = db.transaction('appState', 'readonly').objectStore('appState').get('files');
      req.onsuccess = () => resolve(Array.isArray(req.result) ? req.result : []);
      req.onerror = () => resolve([]);
    });
    db.close();
    const f1 = files.find(f => f.name === 'Q3 Financial Performance Report 2026.xlsx');
    const f2 = files.find(f => f.name === 'Product Strategy & AI Roadmap 2026.pdf');
    return Boolean(
      f1 && Array.isArray(f1.parents) && f1.parents.length === 0 &&
      f2 && Array.isArray(f2.parents) && f2.parents.length === 0
    );
  }, undefined, { timeout: 10_000 });

  await tabA.close();
  await tabB.close();
});

test('does not expose old authenticated Drive metadata after signed-out reload while preserving IndexedDB records', async ({ page }) => {
  await page.goto('/');
  await waitForAppDb(page);

  // Simulate S1's late-committing transaction T1 having left authenticated Drive
  // file and folder metadata in IndexedDB while the user is signed out.
  const seeded = await page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('DriveSemanticAppDB', 2);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const read = (key: string) =>
      new Promise<unknown>(resolve => {
        const req = db.transaction('appState', 'readonly').objectStore('appState').get(key);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(undefined);
      });
    const filesRev = ((await read('files__rev')) as number | undefined) ?? 0;
    const foldersRev = ((await read('folders__rev')) as number | undefined) ?? 0;

    const nextFilesRev = filesRev + 1;
    const nextFoldersRev = foldersRev + 1;
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction('appState', 'readwrite');
      const store = tx.objectStore('appState');
      store.put(
        [
          {
            id: 'local-after-signout-1',
            name: 'Local Personal Notes.txt',
            mimeType: 'text/plain',
            size: 1200,
            modifiedTime: new Date().toISOString(),
            createdTime: new Date().toISOString(),
            category: 'document',
            isOffline: false,
            isEncrypted: false,
            contentHash: 'hash-local-note',
            tags: ['local'],
            semanticSummary: 'Local non-Drive file',
            starred: false,
            isGoogleDriveItem: false,
            parents: [],
          },
          {
            id: 'real-drive-secret-1',
            name: 'Private SignedOut Leak.pdf',
            mimeType: 'application/pdf',
            size: 2048,
            modifiedTime: new Date().toISOString(),
            createdTime: new Date().toISOString(),
            category: 'pdf',
            isOffline: false,
            isEncrypted: false,
            contentHash: 'hash-drive-secret',
            tags: ['secret'],
            semanticSummary: 'Must not show after signed-out reload',
            starred: false,
            isGoogleDriveItem: true,
            parents: ['real-drive-folder-1'],
          },
        ],
        'files'
      );
      store.put(nextFilesRev, 'files__rev');
      store.put(
        [
          { id: 'local-folder-1', name: 'Local Archive', fileCount: 1, isGoogleDriveFolder: false },
          { id: 'real-drive-folder-1', name: 'Secret Drive Folder', fileCount: 1, isGoogleDriveFolder: true },
        ],
        'folders'
      );
      store.put(nextFoldersRev, 'folders__rev');
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
    db.close();
    return { filesRev: nextFilesRev, foldersRev: nextFoldersRev };
  });

  await page.reload();
  await expect(page.getByText('Local Personal Notes.txt')).toBeVisible({ timeout: 10_000 });
  // Allow persistence effects to fire if a feedback loop exists.
  await page.waitForTimeout(800);

  // Signed-out UI MUST NOT display old authenticated Drive file or folder metadata.
  await expect(page.getByText('Private SignedOut Leak.pdf')).toHaveCount(0);
  await page.getByRole('button', { name: 'Select Local Personal Notes.txt' }).click();
  await page.getByRole('button', { name: /Move to folder/ }).click();
  const moveDialog = page.getByRole('dialog', { name: /Move 1 file/ });
  await moveDialog.waitFor({ state: 'visible' });
  await expect(moveDialog.getByText('Local Archive')).toBeVisible();
  await expect(moveDialog.getByText('Secret Drive Folder')).toHaveCount(0);
  await page.keyboard.press('Escape');

  // IndexedDB MUST still preserve remote Drive records and MUST NOT bump revisions.
  const after = await page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('DriveSemanticAppDB', 2);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const read = (key: string) =>
      new Promise<unknown>(resolve => {
        const req = db.transaction('appState', 'readonly').objectStore('appState').get(key);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(undefined);
      });
    const files = (await read('files')) as Array<{ id: string }>;
    const folders = (await read('folders')) as Array<{ id: string }>;
    const filesRev = (await read('files__rev')) as number;
    const foldersRev = (await read('folders__rev')) as number;
    db.close();
    return {
      fileIds: files.map(f => f.id),
      folderIds: folders.map(f => f.id),
      filesRev,
      foldersRev,
    };
  });

  expect(after.fileIds).toContain('real-drive-secret-1');
  expect(after.folderIds).toContain('real-drive-folder-1');
  expect(after.filesRev).toBe(seeded.filesRev);
  expect(after.foldersRev).toBe(seeded.foldersRev);
});

async function seedPinnedDriveFile(page: import('@playwright/test').Page) {
  return page.evaluate(async () => {
    const openDb = (name: string, version: number, storeName: string) =>
      new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open(name, version);
        request.onupgradeneeded = () => {
          if (!request.result.objectStoreNames.contains(storeName)) {
            request.result.createObjectStore(storeName);
          }
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });

    const offlineDb = await openDb('DriveSemanticOfflineDB', 1, 'offlineBlobs');
    await new Promise<void>((resolve, reject) => {
      const tx = offlineDb.transaction('offlineBlobs', 'readwrite');
      tx.objectStore('offlineBlobs').put(new Blob(['hello'], { type: 'text/plain' }), 'real-1');
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
    offlineDb.close();

    const appDb = await openDb('DriveSemanticAppDB', 2, 'appState');
    const currentRev = await new Promise<number>(resolve => {
      const req = appDb.transaction('appState', 'readonly').objectStore('appState').get('files__rev');
      req.onsuccess = () => resolve(typeof req.result === 'number' ? req.result : 0);
      req.onerror = () => resolve(0);
    });
    const nextRev = currentRev + 1;
    await new Promise<void>((resolve, reject) => {
      const tx = appDb.transaction('appState', 'readwrite');
      const store = tx.objectStore('appState');
      store.put(
        [
          {
            id: 'real-1',
            name: 'PinnedReal.txt',
            mimeType: 'text/plain',
            size: 5,
            modifiedTime: '2026-12-29T00:00:00.000Z',
            createdTime: '2026-12-29T00:00:00.000Z',
            category: 'document',
            isOffline: true,
            isEncrypted: false,
            contentHash: '',
            tags: [],
            semanticSummary: '',
            starred: false,
            isGoogleDriveItem: true,
            parents: [],
          },
        ],
        'files'
      );
      store.put(nextRev, 'files__rev');
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
    appDb.close();
    return nextRev;
  });
}

async function readPinnedDriveRecordState(page: import('@playwright/test').Page) {
  return page.evaluate(async () => {
    const appDb = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('DriveSemanticAppDB', 2);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const readApp = (key: string) =>
      new Promise<unknown>(resolve => {
        const req = appDb.transaction('appState', 'readonly').objectStore('appState').get(key);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(undefined);
      });
    const files = (await readApp('files')) as Array<{ id: string; isOffline?: boolean }> | undefined;
    const filesRev = (await readApp('files__rev')) as number | undefined;
    appDb.close();

    const offlineDb = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('DriveSemanticOfflineDB', 1);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const blobText = await new Promise<string | null>(resolve => {
      const req = offlineDb.transaction('offlineBlobs', 'readonly').objectStore('offlineBlobs').get('real-1');
      req.onsuccess = async () => {
        if (req.result instanceof Blob) {
          resolve(await req.result.text());
        } else {
          resolve(null);
        }
      };
      req.onerror = () => resolve(null);
    });
    offlineDb.close();

    return {
      fileIds: Array.isArray(files) ? files.map(f => f.id) : [],
      real1Offline: Array.isArray(files) ? files.find(f => f.id === 'real-1')?.isOffline : undefined,
      filesRev,
      blobText,
    };
  });
}

test('pinned Drive file stays visible in Offline Files after reload without sign-out', async ({ page }) => {
  await page.goto('/');
  await waitForAppDb(page);

  const seededRev = await seedPinnedDriveFile(page);

  await page.reload();
  await page.getByRole('button', { name: 'Offline Files', exact: true }).click();

  // Pinned Drive file with real cached bytes MUST stay visible and openable without Google token.
  await expect(page.getByText('PinnedReal.txt')).toBeVisible({ timeout: 10_000 });
  await page.getByText('PinnedReal.txt').click();
  await expect(page.getByRole('button', { name: /Cached \(Unpin\)/ })).toBeVisible({ timeout: 10_000 });
  await expect(page.locator('iframe[title="preview"]')).toHaveAttribute('src', /^blob:/);

  const after = await readPinnedDriveRecordState(page);
  expect(after.fileIds).toContain('real-1');
  expect(after.real1Offline).toBe(true);
  expect(after.filesRev).toBe(seededRev);
  expect(after.blobText).toBe('hello');
});

test('after explicit sign-out, pinned Drive file is hidden from UI but its IndexedDB record is preserved', async ({ page }) => {
  await page.goto('/');
  await waitForAppDb(page);

  const seededRev = await seedPinnedDriveFile(page);

  // NOTE: Headless E2E cannot click the live `#account-signout-btn` (rendered only when
  // connected via real Google OAuth, which is unverified in CI). Seed the persisted
  // explicit sign-out marker written by handleGoogleSignOut to verify post-sign-out reload.
  await page.evaluate(() => {
    localStorage.setItem('drive_explicit_signout_v1', '1');
  });

  await page.reload();
  // Wait for hydration to finish replacing initial demo files with the filtered empty list
  // (no fixed sleep), then flush React effects so any buggy persistence write executes.
  await expect(page.getByText('No files found. Try another search or sync Drive.')).toBeVisible({ timeout: 10_000 });
  await page.evaluate(
    () => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
  );

  // Must remain hidden from both the main view and Offline Files tab.
  await expect(page.getByText('PinnedReal.txt')).toHaveCount(0);
  await page.getByRole('button', { name: 'Offline Files', exact: true }).click();
  await expect(page.getByText('0 file(s) available without internet connection.')).toBeVisible({ timeout: 10_000 });
  await expect(page.getByText('No files saved for offline access yet.')).toBeVisible({ timeout: 10_000 });
  await expect(page.getByText('PinnedReal.txt')).toHaveCount(0);

  // IndexedDB records must remain preserved (not accidentally deleted).
  const after = await readPinnedDriveRecordState(page);
  expect(after.fileIds).toContain('real-1');
  expect(after.real1Offline).toBe(true);
  expect(after.filesRev).toBe(seededRev);
  expect(after.blobText).toBe('hello');
});
