import 'fake-indexeddb/auto';
import { describe, it, expect } from 'vitest';
import { saveOfflineBlob, getOfflineBlob, removeOfflineBlob, removeOfflineBlobs } from '../offlineCache';
import { saveAppState, loadAppState } from '../appDb';
import { DriveFile, FolderItem, VaultFile } from '../../types';

describe('offlineCache (IndexedDB)', () => {
  it('saves, retrieves, and removes cached blobs', async () => {
    const payload = new Blob(['नमस्ते Google Drive'], { type: 'text/plain' });
    await saveOfflineBlob('file-idb-1', payload);

    const retrieved = await getOfflineBlob('file-idb-1');
    expect(retrieved).not.toBeNull();
    expect(await retrieved!.text()).toBe('नमस्ते Google Drive');
    expect(retrieved!.type).toBe('text/plain');

    await removeOfflineBlob('file-idb-1');
    expect(await getOfflineBlob('file-idb-1')).toBeNull();
  });

  it('batch-removes orphaned Drive blobs on sign-out', async () => {
    await saveOfflineBlob('drive-a', new Blob(['a']));
    await saveOfflineBlob('drive-b', new Blob(['b']));
    await saveOfflineBlob('local-c', new Blob(['c']));

    await removeOfflineBlobs(['drive-a', 'drive-b']);
    expect(await getOfflineBlob('drive-a')).toBeNull();
    expect(await getOfflineBlob('drive-b')).toBeNull();
    expect(await getOfflineBlob('local-c')).not.toBeNull();
    await removeOfflineBlob('local-c');
  });
});

describe('appDb (IndexedDB state persistence)', () => {
  it('persists and reloads files, folders, and encrypted vault entries', async () => {
    const files: DriveFile[] = [
      {
        id: 'd1',
        name: 'बजट.xlsx',
        mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        size: 2048,
        modifiedTime: '2026-12-01T00:00:00Z',
        createdTime: '2026-12-01T00:00:00Z',
        category: 'spreadsheet',
        isOffline: false,
        isEncrypted: false,
        md5Checksum: 'abc123',
        contentHash: 'md5:abc123',
        tags: ['finance'],
        semanticSummary: 'वार्षिक बजट',
        starred: true,
        isGoogleDriveItem: true,
        parents: ['root-id'],
      },
    ];
    const folders: FolderItem[] = [
      { id: 'folder-1', name: 'Archive', isGoogleDriveFolder: true },
    ];
    const vault: VaultFile[] = [
      {
        id: 'v1',
        name: 'Secret',
        encryptedData: 'ciphertext',
        iv: 'iv-b64',
        salt: 'salt-b64',
        size: 42,
        createdTime: '2026-12-01T00:00:00Z',
        category: 'document',
        tags: ['vault'],
      },
    ];

    await saveAppState('files', files);
    await saveAppState('folders', folders);
    await saveAppState('vault', vault);

    expect(await loadAppState<DriveFile[]>('files')).toEqual(files);
    expect(await loadAppState<FolderItem[]>('folders')).toEqual(folders);
    expect(await loadAppState<VaultFile[]>('vault')).toEqual(vault);
  });
});
