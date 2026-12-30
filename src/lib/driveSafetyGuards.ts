import type { DriveFile } from '../types';
import { DEMO_FILE_IDS } from './demoData';

export type MoveAuthGuardResult =
  | { allowed: true; mode: 'drive' | 'local' }
  | { allowed: false; reason: 'auth_required' | 'auth_expired'; message: string };

/**
 * Ensures real Google Drive files are NEVER moved in local/demo mode when no valid
 * OAuth access token is present. Demo files (DEMO_FILE_IDS, which carry
 * isGoogleDriveItem: true in demoData.ts) and local-only files remain allowed without auth.
 */
export function checkMoveAuthGuard(opts: {
  targets: Array<Pick<DriveFile, 'id' | 'isGoogleDriveItem'>>;
  token: string | null;
  hadGoogleSession: boolean;
}): MoveAuthGuardResult {
  const hasDriveTargets = opts.targets.some(
    file => file.isGoogleDriveItem === true && !DEMO_FILE_IDS.has(file.id)
  );
  if (!hasDriveTargets) {
    return { allowed: true, mode: 'local' };
  }
  if (!opts.token) {
    if (opts.hadGoogleSession) {
      return {
        allowed: false,
        reason: 'auth_expired',
        message: 'Sign in expired. Please reconnect Google Drive to move Drive files.',
      };
    }
    return {
      allowed: false,
      reason: 'auth_required',
      message: 'Please sign in to Google Drive to move Drive files. Local state was not changed.',
    };
  }
  return { allowed: true, mode: 'drive' };
}
