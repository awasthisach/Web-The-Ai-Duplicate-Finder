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

  // Tab B moves the first demo file, advancing files__rev in IndexedDB
  const firstFile = 'Q3 Financial Performance Report 2026.xlsx';
  await tabB.getByRole('button', { name: `Select ${firstFile}` }).click();
  await tabB.getByRole('button', { name: /Move to folder/ }).click();
  await tabB.getByRole('dialog', { name: /Move 1 file/ }).waitFor({ state: 'visible' });
  await tabB.getByRole('button', { name: 'Move Here' }).click();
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

  // Tab A (still holding the older files__rev) performs a local move -> must hit conflict guard
  await tabA.getByRole('button', { name: `Select ${firstFile}` }).click();
  await tabA.getByRole('button', { name: /Move to folder/ }).click();
  await tabA.getByRole('dialog', { name: /Move 1 file/ }).waitFor({ state: 'visible' });
  await tabA.getByRole('button', { name: 'Move Here' }).click();

  await expect(tabA.getByText(/Another tab updated saved file metadata/i)).toBeVisible({ timeout: 10_000 });

  const revAfterA = await tabA.evaluate(async () => {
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
    return rev;
  });
  expect(revAfterA).toBe(committedRevB);

  await tabA.close();
  await tabB.close();
});
