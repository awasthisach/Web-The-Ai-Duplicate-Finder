import { expect, test } from '@playwright/test';
import type { DriveFile } from '../src/types';

async function waitForAppStatePersistence(page: import('@playwright/test').Page) {
  await page.waitForFunction(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('DriveSemanticAppDB');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const files = await new Promise<unknown>(resolve => {
      const request = db.transaction('appState', 'readonly').objectStore('appState').get('files');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => resolve(null);
    });
    db.close();
    return Array.isArray(files) && files.length > 0;
  }, undefined, { timeout: 10000 });
}

test('boots the dashboard and searches Hindi terms', async ({ page }) => {
  await page.goto('/');

  await expect(page.getByRole('heading', { name: 'Drive Semantic Search' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Try Demo Drive' })).toBeVisible();
  await expect(page.getByText('Q3 Financial Performance Report 2026.xlsx')).toBeVisible();

  await page.getByRole('button', { name: 'Semantic Search', exact: true }).click();
  const search = page.getByPlaceholder(/बजट रिपोर्ट/);
  await search.fill('बजट');
  await expect(page.getByText('Q3 Financial Performance Report 2026.xlsx')).toBeVisible();

  await search.fill('!!!');
  await expect(page.getByText(/No matching files found/)).toBeVisible();
});

test('encrypts and decrypts a Unicode vault note and enforces the passphrase minimum', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Encrypted Vault', exact: true }).click();
  await page.getByRole('button', { name: 'New Encrypted Note' }).click();

  await page.getByPlaceholder('Title (e.g. Tax PINs, Recovery Keys)').fill('गोपनीय परीक्षण');
  await page.getByPlaceholder(/Confidential content/).fill('यह गोपनीय संदेश केवल सही पासफ्रेज़ से खुलेगा।');

  const passphrase = page.getByPlaceholder(/Encryption passphrase/);
  await passphrase.fill('short-pass');
  expect(await passphrase.evaluate((input: HTMLInputElement) => input.validity.tooShort)).toBe(true);

  await passphrase.fill('StrongPassphrase123');
  await page.getByRole('button', { name: 'Encrypt & Save' }).click();

  await expect(page.getByText('Encrypted note', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Decrypt', exact: true }).click();
  await page.getByPlaceholder('Enter passphrase to decrypt').fill('StrongPassphrase123');
  await page.getByRole('button', { name: 'Unlock' }).click();

  await expect(page.getByText('गोपनीय परीक्षण', { exact: true })).toBeVisible();
  await expect(page.getByText('यह गोपनीय संदेश केवल सही पासफ्रेज़ से खुलेगा।', { exact: true })).toBeVisible();
});

test('keeps name-and-size duplicate candidates blocked from selection and moving', async ({ page }) => {
  await page.goto('/');
  await waitForAppStatePersistence(page);

  const duplicateFiles: DriveFile[] = ['candidate-a', 'candidate-b'].map(id => ({
    id,
    name: 'same-report.pdf',
    mimeType: 'application/pdf',
    size: 2048,
    modifiedTime: '2026-12-01T00:00:00.000Z',
    createdTime: '2026-11-01T00:00:00.000Z',
    category: 'pdf',
    isOffline: false,
    isEncrypted: false,
    contentHash: '',
    tags: [],
    semanticSummary: '',
    starred: false,
    isGoogleDriveItem: false,
  }));

  await page.evaluate(async (files: DriveFile[]) => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('DriveSemanticAppDB');
      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains('appState')) {
          request.result.createObjectStore('appState');
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });

    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction('appState', 'readwrite');
      transaction.objectStore('appState').put(files, 'files');
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
    db.close();
  }, duplicateFiles);

  await page.reload();
  await page.getByRole('button', { name: 'Duplicate Organizer', exact: true }).click();

  await expect(page.getByRole('heading', { name: 'Duplicate Organizer' })).toBeVisible();
  await expect(page.getByText('Candidate (संभावित) — verify SHA-256 before moving')).toBeVisible();

  const blockedSelections = page.getByRole('button', {
    name: 'same-report.pdf requires SHA-256 verification before selection',
  });
  await expect(blockedSelections).toHaveCount(2);
  for (const button of await blockedSelections.all()) {
    await expect(button).toBeDisabled();
  }

  const moveButtons = page.getByRole('button', { name: 'Move', exact: true });
  await expect(moveButtons).toHaveCount(2);
  for (const button of await moveButtons.all()) {
    await expect(button).toBeDisabled();
  }
  await expect(page.getByRole('button', { name: 'Move selected (0)' })).toBeDisabled();
});


test('shows only files whose offline bytes exist in IndexedDB', async ({ page }) => {
  await page.goto('/');
  await waitForAppStatePersistence(page);

  const offlineFiles: DriveFile[] = [
    {
      id: 'cached-file',
      name: 'actually-cached.txt',
      mimeType: 'text/plain',
      size: 14,
      modifiedTime: '2026-12-01T00:00:00.000Z',
      createdTime: '2026-11-01T00:00:00.000Z',
      category: 'document',
      isOffline: true,
      isEncrypted: false,
      contentHash: '',
      tags: [],
      semanticSummary: '',
      starred: false,
      isGoogleDriveItem: false,
    },
    {
      id: 'missing-cache-file',
      name: 'missing-bytes.txt',
      mimeType: 'text/plain',
      size: 12,
      modifiedTime: '2026-12-01T00:00:00.000Z',
      createdTime: '2026-11-01T00:00:00.000Z',
      category: 'document',
      isOffline: true,
      isEncrypted: false,
      contentHash: '',
      tags: [],
      semanticSummary: '',
      starred: false,
      isGoogleDriveItem: false,
    },
  ];

  await page.evaluate(async (files: DriveFile[]) => {
    const openDb = (name: string, storeName: string) => new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(name);
      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains(storeName)) {
          request.result.createObjectStore(storeName);
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });

    const appDb = await openDb('DriveSemanticAppDB', 'appState');
    await new Promise<void>((resolve, reject) => {
      const tx = appDb.transaction('appState', 'readwrite');
      tx.objectStore('appState').put(files, 'files');
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
    appDb.close();

    const offlineDb = await openDb('DriveSemanticOfflineDB', 'offlineBlobs');
    await new Promise<void>((resolve, reject) => {
      const tx = offlineDb.transaction('offlineBlobs', 'readwrite');
      tx.objectStore('offlineBlobs').put(new Blob(['offline bytes']), 'cached-file');
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
    offlineDb.close();
  }, offlineFiles);

  await page.reload();
  await page.getByRole('button', { name: 'Offline Files', exact: true }).click();

  await expect(page.getByText('actually-cached.txt', { exact: true })).toBeVisible();
  await expect(page.getByText('missing-bytes.txt', { exact: true })).toHaveCount(0);
});


test('keeps file preview and move dialog keyboard accessible', async ({ page }) => {
  await page.goto('/');
  const preview = page.getByRole('button', { name: 'Preview Q3 Financial Performance Report 2026.xlsx' });
  await expect(preview).toBeVisible();

  await page.getByRole('button', { name: 'Select Q3 Financial Performance Report 2026.xlsx' }).click();
  await page.getByRole('button', { name: /Move to folder/ }).click();
  const dialog = page.getByRole('dialog', { name: /Move 1 file/ });
  await expect(dialog).toBeVisible();
  await expect(page.getByRole('button', { name: 'Close' })).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(page.getByRole('button', { name: 'Move Here' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
});
