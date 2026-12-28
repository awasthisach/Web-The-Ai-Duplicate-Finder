import { DriveFile } from '../types';

/**
 * Offline Drive blobs are snapshots and may no longer match the current remote
 * file. They must never be treated as proof of a Drive file's current checksum.
 */
export function requiresLiveDriveHashVerification(file: DriveFile): boolean {
  return file.isGoogleDriveItem === true;
}

/**
 * Preserve the file revision observed when its bytes were actually hashed.
 * Callers must not attach a downloaded hash to a later React state revision.
 */
export function createHashVerificationUpdate(
  file: DriveFile,
  hash: string
): Pick<DriveFile, 'contentHash' | 'contentHashModifiedTime'> {
  return {
    contentHash: hash,
    contentHashModifiedTime: file.isGoogleDriveItem ? file.modifiedTime : undefined,
  };
}
