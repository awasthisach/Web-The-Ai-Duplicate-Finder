import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DEMO_FILE_IDS } from '../demoData';
import {
  getOfflineBlob,
  removeOfflineBlob,
  removeOfflineBlobs,
  saveOfflineBlob,
} from '../offlineCache';
import {
  assertRemoteModifiedTimeUnchanged,
  checkSignedOutDriveMoveGuard,
  clearDriveOfflineCacheOnSignOut,
  commitOfflineBlobIfSessionCurrent,
} from '../reliabilityGuards';

describe('main reliability fixes (Findings 1–3)', () => {
  beforeEach(async () => {
    await removeOfflineBlobs(['drive-pin-1', 'drive-pin-2', 'local-keep-1']);
  });

  it('Finding 1: blocks signed-out Move containing a real Drive file', () => {
    const result = checkSignedOutDriveMoveGuard(
      [{ id: 'real-drive-1', isGoogleDriveItem: true }],
      null,
      DEMO_FILE_IDS
    );
    expect(result).toEqual({
      allowed: false,
      message: 'Sign in to Google Drive to move these files.',
    });

    // Mixed batch containing a real Drive file + local file must also be blocked
    const mixed = checkSignedOutDriveMoveGuard(
      [
        { id: 'local-1', isGoogleDriveItem: false },
        { id: 'real-drive-1', isGoogleDriveItem: true },
      ],
      '',
      DEMO_FILE_IDS
    );
    expect(mixed.allowed).toBe(false);
    expect(mixed.message).toBe('Sign in to Google Drive to move these files.');

    // Allowed when a valid token is present
    expect(
      checkSignedOutDriveMoveGuard(
        [{ id: 'real-drive-1', isGoogleDriveItem: true }],
        'valid-oauth-token',
        DEMO_FILE_IDS
      )
    ).toEqual({ allowed: true });
  });

  it('Finding 1: still allows signed-out Move for local-only and demo files', () => {
    expect(
      checkSignedOutDriveMoveGuard(
        [{ id: 'local-1', isGoogleDriveItem: false }],
        null,
        DEMO_FILE_IDS
      )
    ).toEqual({ allowed: true });

    expect(
      checkSignedOutDriveMoveGuard(
        [{ id: 'demo-1', isGoogleDriveItem: true }],
        null,
        DEMO_FILE_IDS
      )
    ).toEqual({ allowed: true });
  });

  it('Finding 2: sign-out during an in-flight pin leaves no Drive blob in DriveSemanticOfflineDB', async () => {
    await saveOfflineBlob('local-keep-1', new Blob(['local'], { type: 'text/plain' }));

    let sessionGen = 1;
    let releasePin!: () => void;
    const pinGate = new Promise<void>(resolve => {
      releasePin = resolve;
    });

    const inFlightPins = new Map<string, Promise<unknown>>();
    const pinPromise = (async () => {
      const capturedSessionGen = sessionGen;
      // Simulate download / sha256 / metadata GET still running when sign-out begins
      await pinGate;
      await commitOfflineBlobIfSessionCurrent({
        fileId: 'drive-pin-1',
        blob: new Blob(['secret-drive-bytes'], { type: 'text/plain' }),
        capturedSessionGen,
        getCurrentSessionGen: () => sessionGen,
        saveBlob: saveOfflineBlob,
        removeBlob: removeOfflineBlob,
      });
    })();
    inFlightPins.set('drive-pin-1', pinPromise);

    // Sign-out bumps generation, starts clearing, then late pin settles
    sessionGen += 1;
    const signOutPromise = clearDriveOfflineCacheOnSignOut({
      driveFileIds: ['drive-pin-1'],
      inFlightPins,
      removeBlobs: removeOfflineBlobs,
      timeoutMs: 2000,
    });
    releasePin();

    await expect(pinPromise).rejects.toMatchObject({ name: 'AbortError' });
    await signOutPromise;

    expect(await getOfflineBlob('drive-pin-1')).toBeNull();
    expect(await getOfflineBlob('local-keep-1')).not.toBeNull();
  });

  it('Finding 2: removes a Drive blob if sign-out happens while saveOfflineBlob is already in flight', async () => {
    let sessionGen = 1;
    let releaseSave!: () => void;
    const saveStarted = new Promise<void>(resolve => {
      releaseSave = resolve;
    });
    let allowFinishSave!: () => void;
    const finishSave = new Promise<void>(resolve => {
      allowFinishSave = resolve;
    });

    const savePromise = commitOfflineBlobIfSessionCurrent({
      fileId: 'drive-pin-2',
      blob: new Blob(['late-commit'], { type: 'text/plain' }),
      capturedSessionGen: sessionGen,
      getCurrentSessionGen: () => sessionGen,
      saveBlob: async (id, blob) => {
        await saveOfflineBlob(id, blob);
        releaseSave();
        await finishSave;
      },
      removeBlob: removeOfflineBlob,
    });

    await saveStarted;
    // Sign out AFTER saveOfflineBlob wrote bytes but BEFORE pin finished
    sessionGen += 1;
    allowFinishSave();

    await expect(savePromise).rejects.toMatchObject({ name: 'AbortError' });
    expect(await getOfflineBlob('drive-pin-2')).toBeNull();
  });

  it('Finding 3: fails closed when after.modifiedTime is missing or differs from before.modifiedTime', () => {
    // Same modifiedTime -> allowed
    expect(() =>
      assertRemoteModifiedTimeUnchanged(
        '2026-12-01T00:00:00.000Z',
        '2026-12-01T00:00:00.000Z',
        'Revision changed.'
      )
    ).not.toThrow();

    // Missing after.modifiedTime -> rejected!
    expect(() =>
      assertRemoteModifiedTimeUnchanged(
        '2026-12-01T00:00:00.000Z',
        undefined,
        'Revision could not be verified.'
      )
    ).toThrow('Revision could not be verified.');

    expect(() =>
      assertRemoteModifiedTimeUnchanged(
        '2026-12-01T00:00:00.000Z',
        '',
        'Revision could not be verified.'
      )
    ).toThrow('Revision could not be verified.');

    // Changed after.modifiedTime -> rejected!
    expect(() =>
      assertRemoteModifiedTimeUnchanged(
        '2026-12-01T00:00:00.000Z',
        '2026-12-02T00:00:00.000Z',
        'Revision changed.'
      )
    ).toThrow('Revision changed.');

    // Missing before.modifiedTime -> does not throw per rule
    expect(() =>
      assertRemoteModifiedTimeUnchanged(undefined, '2026-12-02T00:00:00.000Z', 'Revision changed.')
    ).not.toThrow();

    // Sanity check: clearDriveOfflineCacheOnSignOut also respects timeoutMs without hanging forever
    const neverResolves = new Map<string, Promise<unknown>>([
      ['drive-pin-1', new Promise(() => {})],
    ]);
    const removeBlobs = vi.fn().mockResolvedValue(undefined);
    return clearDriveOfflineCacheOnSignOut({
      driveFileIds: ['drive-pin-1'],
      inFlightPins: neverResolves,
      removeBlobs,
      timeoutMs: 20,
    }).then(() => {
      expect(removeBlobs).toHaveBeenCalledWith(['drive-pin-1']);
    });
  });
});
