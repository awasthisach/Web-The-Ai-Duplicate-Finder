import { DriveFile } from '../types';

export interface DuplicateGroup {
  hash: string;
  confirmed: boolean;
  files: DriveFile[];
  fileCount: number;
  reclaimableSize: number;
}

export function isGoogleWorkspaceNative(mimeType: string): boolean {
  return mimeType.startsWith('application/vnd.google-apps.');
}

/**
 * Groups duplicate files using real Drive md5Checksum (or revision-bound sha256 when computed locally) first.
 * Files without a real checksum (including Workspace `export-sha256:` hashes) are grouped ONLY
 * as unconfirmed candidates. Google Docs/Sheets/Slides do not expose md5Checksum on Drive and
 * are never marked confirmed.
 */
export function findDuplicates(files: DriveFile[]): DuplicateGroup[] {
  const map = new Map<string, { confirmed: boolean; files: DriveFile[] }>();

  for (const file of files) {
    let key = '';
    let confirmed = false;

    const md5 = file.md5Checksum?.trim();
    const isExportHash = Boolean(file.contentHash?.startsWith('export-sha256:'));
    if (md5) {
      key = `md5:${md5.toLowerCase()}`;
      confirmed = true;
    } else if (file.contentHash?.startsWith('md5:') && file.contentHash.length > 4) {
      key = `md5:${file.contentHash.slice(4).toLowerCase()}`;
      confirmed = true;
    } else if (
      !isExportHash &&
      file.contentHash?.startsWith('sha256:') &&
      file.contentHash.length > 7 &&
      (!file.isGoogleDriveItem || file.contentHashModifiedTime === file.modifiedTime)
    ) {
      key = `sha256:${file.contentHash.slice(7).toLowerCase()}`;
      confirmed = true;
    } else if (isGoogleWorkspaceNative(file.mimeType || '')) {
      // Google Workspace native files (even with export-sha256:) remain unconfirmed candidates
      key = `workspace-candidate:${file.name.trim().toLowerCase()}:${file.mimeType}`;
      confirmed = false;
    } else {
      key = `name-size:${file.name.trim().toLowerCase()}:${file.size}`;
      confirmed = false;
    }

    const entry = map.get(key) || { confirmed, files: [] };
    entry.files.push(file);
    map.set(key, entry);
  }

  const groups: DuplicateGroup[] = [];
  for (const [hash, { confirmed, files: fileList }] of map.entries()) {
    if (fileList.length > 1) {
      const reclaimableSize = fileList.slice(1).reduce((acc, f) => acc + (f.size || 0), 0);
      groups.push({
        hash,
        confirmed,
        files: fileList,
        fileCount: fileList.length,
        reclaimableSize,
      });
    }
  }

  // Confirmed MD5/SHA256 groups first, then largest reclaimable size
  return groups.sort((a, b) => {
    if (a.confirmed !== b.confirmed) return a.confirmed ? -1 : 1;
    return b.reclaimableSize - a.reclaimableSize;
  });
}

/** Returns only file IDs from checksum-confirmed duplicate groups. */
export function getMovableDuplicateFileIds(groups: DuplicateGroup[]): Set<string> {
  return new Set(
    groups.filter(group => group.confirmed).flatMap(group => group.files.map(file => file.id))
  );
}

export function countWorkspaceNativeFiles(files: DriveFile[]): number {
  return files.filter(
    file =>
      isGoogleWorkspaceNative(file.mimeType || '') &&
      !file.md5Checksum &&
      !file.contentHash?.startsWith('md5:') &&
      (!file.contentHash?.startsWith('sha256:') || file.contentHash.startsWith('export-sha256:'))
  ).length;
}
