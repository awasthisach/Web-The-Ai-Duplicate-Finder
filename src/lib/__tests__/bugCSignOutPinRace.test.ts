import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import { getOfflineBlob, removeOfflineBlob, removeOfflineBlobs, saveOfflineBlob } from '../offlineCache';
import {
  clearDriveOfflineCacheOnSignOut,
  commitOfflineBlobIfSessionCurrent,
} from '../driveSafetyGuards';

describe('Bug C — In-flight offline pin must not leave Drive bytes cached after sign-out', () => {
  beforeEach(async () => {
    await removeOfflineBlobs(['drive-secret-1', 'drive-secret-2', 'local-keep-1']);
  });

  it('proves a late-completing saveOfflineBlob after sign-out leaves Drive bytes stranded unless guarded', async () => {
    let releasePinSave!: () => void;
    const pinSaveStarted = new Promise<void>(resolve => {
      releasePinSave = resolve;
    });

    // Simulate current vulnerable flow: sign-out runs removeOfflineBlobs BEFORE saveOfflineBlob commits.
    const lateSave = pinSaveStarted.then(() =>
      saveOfflineBlob('drive-secret-1', new Blob(['private-drive-data']))
    );
    await removeOfflineBlobs(['drive-secret-1']);
    releasePinSave();
    await lateSave;

    // This proves the race window is real: the Drive blob survives sign-out if unguarded.
    const stranded = await getOfflineBlob('drive-secret-1');
    expect(stranded).not.toBeNull();
    expect(await stranded!.text()).toBe('private-drive-data');
  });

  it('removes late-committing Drive blob and rejects marker commit when session changed during save', async () => {
    const inFlight = new Map<string, Promise<unknown>>();
    let sessionGen = 1;
    let releaseWrite!: () => void;
    const writeGate = new Promise<void>(resolve => {
      releaseWrite = resolve;
    });

    const pinPromise = commitOfflineBlobIfSessionCurrent({
      fileId: 'drive-secret-1',
      blob: new Blob(['sensitive-bytes']),
      sessionGeneration: sessionGen,
      getCurrentSessionGeneration: () => sessionGen,
      isAborted: () => false,
      inFlightWrites: inFlight,
      saveBlob: async (id, blob) => {
        await writeGate;
        await saveOfflineBlob(id, blob);
      },
      removeBlob: removeOfflineBlob,
    });

    // User clicks Sign out while the IndexedDB save is still in flight.
    sessionGen += 1;
    const signOutPromise = clearDriveOfflineCacheOnSignOut({
      driveFileIds: [], // even if file wasn't in the snapshot list, inFlight tracks it
      inFlightWrites: inFlight,
      removeBlobs: removeOfflineBlobs,
    });

    releaseWrite();
    const [committed] = await Promise.all([pinPromise, signOutPromise]);

    expect(committed).toBe(false);
    expect(await getOfflineBlob('drive-secret-1')).toBeNull();
  });

  it('preserves unrelated local blobs while purging in-flight and existing Drive blobs on sign-out', async () => {
    await saveOfflineBlob('local-keep-1', new Blob(['local-user-file']));
    await saveOfflineBlob('drive-secret-2', new Blob(['existing-drive-blob']));

    const inFlight = new Map<string, Promise<unknown>>();
    const sessionGen = 1;

    // Normal active-session save succeeds.
    const ok = await commitOfflineBlobIfSessionCurrent({
      fileId: 'drive-secret-1',
      blob: new Blob(['fresh-drive-blob']),
      sessionGeneration: sessionGen,
      getCurrentSessionGeneration: () => sessionGen,
      isAborted: () => false,
      inFlightWrites: inFlight,
      saveBlob: saveOfflineBlob,
      removeBlob: removeOfflineBlob,
    });
    expect(ok).toBe(true);
    expect(await getOfflineBlob('drive-secret-1')).not.toBeNull();

    // Sign-out clears Drive blobs while leaving local-only blob untouched.
    await clearDriveOfflineCacheOnSignOut({
      driveFileIds: ['drive-secret-1', 'drive-secret-2'],
      inFlightWrites: inFlight,
      removeBlobs: removeOfflineBlobs,
    });

    expect(await getOfflineBlob('drive-secret-1')).toBeNull();
    expect(await getOfflineBlob('drive-secret-2')).toBeNull();
    expect(await getOfflineBlob('local-keep-1')).not.toBeNull();
  });
});
