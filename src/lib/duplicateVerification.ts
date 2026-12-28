import { DriveFile } from '../types';

/**
 * Offline Drive blobs are snapshots and may no longer match the current remote
 * file. They must never be treated as proof of a Drive file's current checksum.
 */
export function requiresLiveDriveHashVerification(file: DriveFile): boolean {
  return file.isGoogleDriveItem === true;
}
