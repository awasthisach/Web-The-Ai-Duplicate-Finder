import { describe, expect, it } from 'vitest';
import { DriveFile } from '../../types';
import { findDuplicates, getMovableDuplicateFileIds } from '../duplicateEngine';
import { createHashVerificationUpdate, requiresLiveDriveHashVerification } from '../duplicateVerification';

function makeFile(id: string, overrides: Partial<DriveFile> = {}): DriveFile {
  return {
    id,
    name: 'report.pdf',
    mimeType: 'application/pdf',
    size: 1024,
    modifiedTime: '2026-01-01T00:00:00.000Z',
    createdTime: '2025-12-01T00:00:00.000Z',
    category: 'pdf',
    isOffline: false,
    isEncrypted: false,
    contentHash: '',
    tags: [],
    semanticSummary: '',
    starred: false,
    ...overrides,
  };
}

describe('duplicate hash verification source', () => {
  it('requires a live Drive download instead of trusting an offline snapshot', () => {
    expect(requiresLiveDriveHashVerification(makeFile('drive', { isGoogleDriveItem: true }))).toBe(true);
    expect(requiresLiveDriveHashVerification(makeFile('local'))).toBe(false);
  });
});

describe('duplicate move eligibility', () => {
  it('does not trust a Drive SHA-256 hash without matching modification-time provenance', () => {
    const stale = findDuplicates([
      makeFile('drive-stale-a', { isGoogleDriveItem: true, contentHash: 'sha256:abc123', modifiedTime: '2026-12-01T00:00:00.000Z' }),
      makeFile('drive-stale-b', { isGoogleDriveItem: true, contentHash: 'sha256:abc123', modifiedTime: '2026-12-01T00:00:00.000Z' }),
    ]);
    expect(stale).toHaveLength(1);
    expect(stale[0].confirmed).toBe(false);
    expect(getMovableDuplicateFileIds(stale).size).toBe(0);

    const current = findDuplicates([
      makeFile('drive-current-a', { isGoogleDriveItem: true, contentHash: 'sha256:abc123', contentHashModifiedTime: '2026-12-01T00:00:00.000Z', modifiedTime: '2026-12-01T00:00:00.000Z' }),
      makeFile('drive-current-b', { isGoogleDriveItem: true, contentHash: 'sha256:abc123', contentHashModifiedTime: '2026-12-01T00:00:00.000Z', modifiedTime: '2026-12-01T00:00:00.000Z' }),
    ]);
    expect(current).toHaveLength(1);
    expect(current[0].confirmed).toBe(true);
    expect(getMovableDuplicateFileIds(current)).toEqual(new Set(['drive-current-a', 'drive-current-b']));
  });

  it('does not allow name-and-size candidates to be moved', () => {
    const groups = findDuplicates([
      makeFile('candidate-a'),
      makeFile('candidate-b'),
    ]);

    expect(groups).toHaveLength(1);
    expect(groups[0].confirmed).toBe(false);
    expect(getMovableDuplicateFileIds(groups).size).toBe(0);
  });

  it('allows only files in checksum-confirmed MD5 groups', () => {
    const groups = findDuplicates([
      makeFile('verified-a', { md5Checksum: 'abcdef123456' }),
      makeFile('verified-b', { md5Checksum: 'ABCDEF123456' }),
      makeFile('candidate-a', { name: 'other.pdf', size: 2048 }),
      makeFile('candidate-b', { name: 'other.pdf', size: 2048 }),
    ]);

    expect(groups).toHaveLength(2);
    expect(getMovableDuplicateFileIds(groups)).toEqual(new Set(['verified-a', 'verified-b']));
  });

  it('allows a candidate group only after matching SHA-256 hashes are available', () => {
    const groups = findDuplicates([
      makeFile('sha-a', { contentHash: 'sha256:abc123' }),
      makeFile('sha-b', { contentHash: 'sha256:abc123' }),
    ]);

    expect(groups).toHaveLength(1);
    expect(groups[0].confirmed).toBe(true);
    expect(getMovableDuplicateFileIds(groups)).toEqual(new Set(['sha-a', 'sha-b']));
  });

  it('does not group same-name files when their SHA-256 hashes differ', () => {
    const groups = findDuplicates([
      makeFile('sha-a', { contentHash: 'sha256:abc123' }),
      makeFile('sha-b', { contentHash: 'sha256:def456' }),
    ]);

    expect(groups).toHaveLength(0);
    expect(getMovableDuplicateFileIds(groups).size).toBe(0);
  });
});


describe('SHA-256 verification revision provenance', () => {
  it('keeps the modified time observed during download instead of a later React state revision', () => {
    const downloadedRevision = makeFile('drive-a', {
      isGoogleDriveItem: true,
      modifiedTime: '2026-12-01T00:00:00.000Z',
    });
    const verification = createHashVerificationUpdate(downloadedRevision, 'sha256:abc123');
    const nowUpdatedRemotely = {
      ...downloadedRevision,
      ...verification,
      modifiedTime: '2026-12-02T00:00:00.000Z',
    };
    const otherCurrentRevision = makeFile('drive-b', {
      isGoogleDriveItem: true,
      contentHash: 'sha256:abc123',
      contentHashModifiedTime: '2026-12-02T00:00:00.000Z',
      modifiedTime: '2026-12-02T00:00:00.000Z',
    });

    expect(nowUpdatedRemotely.contentHashModifiedTime).toBe('2026-12-01T00:00:00.000Z');
    const groups = findDuplicates([nowUpdatedRemotely, otherCurrentRevision]);
    // The stale result must not match a current-revision hash or unlock a move.
    expect(groups).toHaveLength(0);
    expect(getMovableDuplicateFileIds(groups).size).toBe(0);
  });
});
