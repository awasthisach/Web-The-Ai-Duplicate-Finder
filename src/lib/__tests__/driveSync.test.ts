import { describe, expect, it } from 'vitest';
import { DriveFile } from '../../types';
import { mergeDriveFiles } from '../driveSync';

function driveFile(overrides: Partial<DriveFile> = {}): DriveFile {
  return {
    id: 'drive-1', name: 'report.pdf', mimeType: 'application/pdf', size: 100,
    modifiedTime: '2026-12-01T00:00:00.000Z', createdTime: '2026-11-01T00:00:00.000Z',
    category: 'pdf', isOffline: true, isEncrypted: false, contentHash: 'sha256:old',
    contentHashModifiedTime: '2026-12-01T00:00:00.000Z', tags: ['drive'],
    semanticSummary: 'Drive report', starred: false, isGoogleDriveItem: true, ...overrides,
  };
}

describe('mergeDriveFiles', () => {
  it('preserves offline bytes and SHA-256 only when the Drive revision is unchanged', () => {
    const result = mergeDriveFiles([driveFile()], [driveFile({ name: 'renamed.pdf' })]);
    expect(result.files[0].isOffline).toBe(true);
    expect(result.files[0].contentHash).toBe('sha256:old');
    expect(result.staleOfflineIds).toEqual([]);
  });

  it('invalidates offline bytes and local SHA-256 when modifiedTime changes', () => {
    const result = mergeDriveFiles([driveFile()], [driveFile({ modifiedTime: '2026-12-02T00:00:00.000Z', contentHash: '', contentHashModifiedTime: undefined })]);
    expect(result.files[0].isOffline).toBe(false);
    expect(result.files[0].contentHash).toBe('');
    expect(result.files[0].contentHashModifiedTime).toBeUndefined();
    expect(result.staleOfflineIds).toEqual(['drive-1']);
  });

  it('schedules offline blobs for removal when a Drive item disappears from the listing', () => {
    const local = driveFile({ id: 'local-1', isGoogleDriveItem: false });
    const result = mergeDriveFiles([driveFile(), local], []);
    expect(result.files).toEqual([local]);
    expect(result.staleOfflineIds).toEqual(['drive-1']);
  });
});
