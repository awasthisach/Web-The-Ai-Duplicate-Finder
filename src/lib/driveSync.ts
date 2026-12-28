import { DriveFile } from '../types';

export interface DriveSyncMerge {
  files: DriveFile[];
  staleOfflineIds: string[];
}

/** Offline blobs and locally computed SHA-256 values are valid only for the exact Drive revision. */
export function mergeDriveFiles(previousFiles: DriveFile[], fetchedFiles: DriveFile[]): DriveSyncMerge {
  const previousDrive = new Map<string, DriveFile>();
  const localFiles: DriveFile[] = [];
  for (const file of previousFiles) {
    if (file.isGoogleDriveItem) previousDrive.set(file.id, file);
    else localFiles.push(file);
  }

  const fetchedById = new Map(fetchedFiles.map(file => [file.id, file]));
  const staleOfflineIds: string[] = [];
  for (const existing of previousDrive.values()) {
    const fetched = fetchedById.get(existing.id);
    if (existing.isOffline && (!fetched || fetched.modifiedTime !== existing.modifiedTime)) {
      staleOfflineIds.push(existing.id);
    }
  }

  const mergedDrive = fetchedFiles.map(fetched => {
    const existing = previousDrive.get(fetched.id);
    if (!existing) return fetched;
    const unchanged = existing.modifiedTime === fetched.modifiedTime;
    return {
      ...fetched,
      isOffline: unchanged && existing.isOffline,
      contentHash:
        fetched.md5Checksum
          ? `md5:${fetched.md5Checksum}`
          : unchanged &&
              (existing.contentHash?.startsWith('sha256:') ||
                existing.contentHash?.startsWith('export-sha256:')) &&
              existing.contentHashModifiedTime === fetched.modifiedTime
            ? existing.contentHash
            : fetched.contentHash,
      contentHashModifiedTime:
        unchanged && existing.contentHashModifiedTime === fetched.modifiedTime
          ? existing.contentHashModifiedTime
          : undefined,
    };
  });

  return { files: [...mergedDrive, ...localFiles], staleOfflineIds };
}
