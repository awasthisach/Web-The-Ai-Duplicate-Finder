import { describe, expect, it } from 'vitest';
import type { DriveFile } from '../../types';
import { checkMoveAuthGuard } from '../driveSafetyGuards';

function makeFile(id: string, isGoogleDriveItem: boolean): DriveFile {
  return {
    id,
    name: `${id}.pdf`,
    mimeType: 'application/pdf',
    size: 100,
    modifiedTime: '2026-12-01T00:00:00Z',
    createdTime: '2026-11-01T00:00:00Z',
    category: 'pdf',
    isOffline: false,
    isEncrypted: false,
    contentHash: '',
    tags: [],
    semanticSummary: '',
    starred: false,
    isGoogleDriveItem,
    parents: ['p1'],
  };
}

describe('Bug A — Real Drive Move requires valid auth token', () => {
  it('blocks moving real Drive files when no token exists even if googleAccessToken state is null', () => {
    const res = checkMoveAuthGuard({
      targets: [makeFile('drive-1', true)],
      token: null,
      hadGoogleSession: false,
    });
    expect(res).toEqual({
      allowed: false,
      reason: 'auth_required',
      message: expect.stringMatching(/sign in/i),
    });
  });

  it('blocks mixed Drive + local batches when token is missing so local state and Undo log stay unchanged', () => {
    const res = checkMoveAuthGuard({
      targets: [makeFile('drive-1', true), makeFile('local-1', false)],
      token: null,
      hadGoogleSession: true,
    });
    expect(res).toEqual({
      allowed: false,
      reason: 'auth_expired',
      message: expect.stringMatching(/reconnect|sign in/i),
    });
  });

  it('allows moving real Drive files when a valid token is available', () => {
    const res = checkMoveAuthGuard({
      targets: [makeFile('drive-1', true), makeFile('local-1', false)],
      token: 'valid-token',
      hadGoogleSession: true,
    });
    expect(res).toEqual({ allowed: true, mode: 'drive' });
  });

  it('keeps Demo/local-only Move working without any Google token (even when demo file has isGoogleDriveItem: true)', () => {
    const res = checkMoveAuthGuard({
      targets: [makeFile('demo-1', true)],
      token: null,
      hadGoogleSession: false,
    });
    expect(res).toEqual({ allowed: true, mode: 'local' });

    const localRes = checkMoveAuthGuard({
      targets: [makeFile('local-1', false)],
      token: null,
      hadGoogleSession: false,
    });
    expect(localRes).toEqual({ allowed: true, mode: 'local' });
  });
});
