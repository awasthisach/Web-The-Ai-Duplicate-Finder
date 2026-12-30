import 'fake-indexeddb/auto';
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import {
  DEFAULT_KEEP_RULES,
  KeepRules,
  pickKeeper,
  autoSelectCopies,
  normalizeKeepRules,
  computeSimilarityScore,
} from '../keepRules';
import { findDuplicates, DuplicateGroup } from '../duplicateEngine';
import {
  undoLastMove,
  moveDriveFileWithLog,
  dismissMoveLogEntriesLocked,
} from '../googleDriveService';
import * as appDb from '../appDb';
import { DriveFile } from '../../types';

function makeFile(overrides: Partial<DriveFile> & { id: string }): DriveFile {
  return {
    name: 'Report.pdf',
    mimeType: 'application/pdf',
    size: 1024,
    modifiedTime: '2026-10-01T00:00:00Z',
    createdTime: '2026-10-01T00:00:00Z',
    category: 'pdf',
    isOffline: false,
    isEncrypted: false,
    contentHash: 'md5:abc123',
    md5Checksum: 'abc123',
    tags: [],
    semanticSummary: '',
    starred: false,
    ownedByMe: false,
    parents: ['root'],
    ...overrides,
  };
}

function makeGroup(files: DriveFile[], confirmed = true, hash = 'md5:abc123'): DuplicateGroup {
  return {
    hash,
    confirmed,
    files,
    fileCount: files.length,
    reclaimableSize: files.slice(1).reduce((sum, f) => sum + (f.size || 0), 0),
  };
}

async function clearMoveLog() {
  const existing = await appDb.getMoveLogEntries();
  if (existing.length > 0) {
    await appDb.removeMoveLogEntries(
      existing.map(e => e.id).filter((id): id is number => typeof id === 'number')
    );
  }
}

describe('keepRules (pickKeeper & autoSelectCopies)', () => {
  it('default order picks a starred file over an unstarred one', () => {
    const unstarred = makeFile({ id: 'a-unstarred', starred: false, ownedByMe: true });
    const starred = makeFile({ id: 'z-starred', starred: true, ownedByMe: false });
    const result = pickKeeper(makeGroup([unstarred, starred]), DEFAULT_KEEP_RULES);
    expect(result.keeper.id).toBe('z-starred');
    expect(result.reason).toBe('starred');
  });

  it('picks the file inside the keep folder before other rules', () => {
    const starredOutside = makeFile({ id: 'a', starred: true, parents: ['other'] });
    const inKeep = makeFile({ id: 'z', starred: false, parents: ['keep-folder'] });
    const rules: KeepRules = { ...DEFAULT_KEEP_RULES, keepFolderId: 'keep-folder' };
    const result = pickKeeper(makeGroup([starredOutside, inKeep]), rules);
    expect(result.keeper.id).toBe('z');
    expect(result.reason).toBe('inKeepFolder');
  });

  it('newest modifiedTime wins when no earlier rule applies', () => {
    const older = makeFile({ id: 'a-older', modifiedTime: '2026-01-01T00:00:00Z' });
    const newer = makeFile({ id: 'z-newer', modifiedTime: '2026-12-15T10:30:00Z' });
    const badDate = makeFile({ id: '0-bad', modifiedTime: 'not-a-date' });
    const result = pickKeeper(makeGroup([badDate, older, newer]), DEFAULT_KEEP_RULES);
    expect(result.keeper.id).toBe('z-newer');
    expect(result.reason).toBe('newestModified');
  });

  it('a name with "copy" or "(1)" loses against a clean name', () => {
    const withCopy = makeFile({ id: 'a-copy', name: 'Budget Copy.pdf' });
    const withNum = makeFile({ id: 'b-num', name: 'Budget (1).pdf' });
    const clean = makeFile({ id: 'z-clean', name: 'Budget.pdf' });
    const result = pickKeeper(makeGroup([withCopy, withNum, clean]), DEFAULT_KEEP_RULES);
    expect(result.keeper.id).toBe('z-clean');
    expect(result.reason).toBe('noCopyMarkerInName');
  });

  it('largerSize ignores size 0 for Google Workspace native files', () => {
    const doc = makeFile({
      id: 'doc-1',
      name: 'Notes',
      mimeType: 'application/vnd.google-apps.document',
      size: 0,
      md5Checksum: undefined,
      contentHash: '',
    });
    const pdf = makeFile({
      id: 'pdf-1',
      name: 'Notes',
      mimeType: 'application/pdf',
      size: 2048,
      md5Checksum: undefined,
      contentHash: '',
    });
    const rules: KeepRules = { order: ['largerSize', 'driveIdTieBreak'] };
    const result = pickKeeper(makeGroup([doc, pdf], false), rules);
    expect(result.keeper.id).toBe('pdf-1');
    expect(result.reason).toBe('largerSize');
  });

  it('driveIdTieBreak gives the same keeper on repeated calls with the input reversed', () => {
    const f1 = makeFile({ id: 'file-alpha', name: 'Same.pdf' });
    const f2 = makeFile({ id: 'file-beta', name: 'Same.pdf' });
    const f3 = makeFile({ id: 'file-gamma', name: 'Same.pdf' });

    const r1 = pickKeeper(makeGroup([f3, f2, f1]), DEFAULT_KEEP_RULES);
    const r2 = pickKeeper(makeGroup([f1, f2, f3]), DEFAULT_KEEP_RULES);
    expect(r1.keeper.id).toBe('file-alpha');
    expect(r2.keeper.id).toBe('file-alpha');
    expect(r1.reason).toBe('driveIdTieBreak');
    expect(r2.reason).toBe('driveIdTieBreak');
  });

  it('autoSelectCopies never selects the keeper of any group', () => {
    const g1 = makeGroup([
      makeFile({ id: 'g1-a', starred: false }),
      makeFile({ id: 'g1-b', starred: true }),
      makeFile({ id: 'g1-c', starred: false }),
    ]);
    const g2 = makeGroup(
      [
        makeFile({ id: 'g2-a', modifiedTime: '2026-01-01T00:00:00Z' }),
        makeFile({ id: 'g2-b', modifiedTime: '2026-11-01T00:00:00Z' }),
      ],
      true,
      'md5:def456'
    );
    const res = autoSelectCopies([g1, g2], DEFAULT_KEEP_RULES, { includeCandidates: true });
    for (const entry of res.plan) {
      expect(entry.copyIds).not.toContain(entry.keeperId);
      expect(res.selectedIds).not.toContain(entry.keeperId);
    }
    expect(res.selectedIds.sort()).toEqual(['g1-a', 'g1-c', 'g2-a']);
  });

  it('candidate groups are excluded when includeCandidates is false', () => {
    const confirmed = makeGroup([makeFile({ id: 'c1' }), makeFile({ id: 'c2' })], true, 'md5:111');
    const candidate = makeGroup(
      [
        makeFile({ id: 'u1', md5Checksum: undefined, contentHash: '' }),
        makeFile({ id: 'u2', md5Checksum: undefined, contentHash: '' }),
      ],
      false,
      'name-size:report.pdf:1024'
    );
    const res = autoSelectCopies([confirmed, candidate], DEFAULT_KEEP_RULES, {
      includeCandidates: false,
    });
    expect(res.plan).toHaveLength(1);
    expect(res.plan[0].groupHash).toBe('md5:111');
    expect(res.selectedIds).toEqual(['c2']);
  });

  it('candidate groups are included when includeCandidates is true', () => {
    const confirmed = makeGroup([makeFile({ id: 'c1' }), makeFile({ id: 'c2' })], true, 'md5:111');
    const candidate = makeGroup(
      [
        makeFile({ id: 'u1', md5Checksum: undefined, contentHash: '' }),
        makeFile({ id: 'u2', md5Checksum: undefined, contentHash: '' }),
      ],
      false,
      'name-size:report.pdf:1024'
    );
    const res = autoSelectCopies([confirmed, candidate], DEFAULT_KEEP_RULES, {
      includeCandidates: true,
    });
    expect(res.plan).toHaveLength(2);
    expect(res.selectedIds).toEqual(['c2', 'u2']);
  });

  it('a group with a single file is never in the plan', () => {
    const single = makeGroup([makeFile({ id: 'only-1' })], true, 'md5:solo');
    const res = autoSelectCopies([single], DEFAULT_KEEP_RULES, { includeCandidates: true });
    expect(res.plan).toEqual([]);
    expect(res.selectedIds).toEqual([]);
  });

  it('normalizeKeepRules completes missing rules and drops duplicates', () => {
    const normalized = normalizeKeepRules({
      order: ['starred', 'starred', 'newestModified'],
      keepFolderId: '  fld-1  ',
    });
    expect(normalized.order).toHaveLength(8);
    expect(normalized.order.slice(0, 2)).toEqual(['starred', 'newestModified']);
    expect(normalized.keepFolderId).toBe('fld-1');
    expect(normalized.preferBestPhoto).toBe(true);
  });

  it('Best photo mode prioritizes higherResolution then largerSize over earlier rules for photo groups', () => {
    const smallStarred = makeFile({
      id: 'p-small',
      name: 'vacation.jpg',
      mimeType: 'image/jpeg',
      category: 'image',
      starred: true,
      size: 500_000,
      imageMediaMetadata: { width: 1280, height: 720 },
    });
    const highRes = makeFile({
      id: 'p-high',
      name: 'vacation (1).jpg',
      mimeType: 'image/jpeg',
      category: 'image',
      starred: false,
      size: 2_500_000,
      imageMediaMetadata: { width: 4032, height: 3024 },
    });
    const group = makeGroup([smallStarred, highRes], false, 'name-size:vacation:0');

    const bestOn = pickKeeper(group, { ...DEFAULT_KEEP_RULES, preferBestPhoto: true });
    expect(bestOn.keeper.id).toBe('p-high');
    expect(bestOn.reason).toBe('higherResolution');

    const bestOff = pickKeeper(group, { ...DEFAULT_KEEP_RULES, preferBestPhoto: false });
    expect(bestOff.keeper.id).toBe('p-small');
    expect(bestOff.reason).toBe('starred');
  });

  it('computeSimilarityScore returns 100% for confirmed exact matches and <= 99% metadata score for candidates', () => {
    const keeper = makeFile({
      id: 'k1',
      name: 'Annual Budget Report.pdf',
      category: 'pdf',
      mimeType: 'application/pdf',
      size: 2048,
      tags: ['finance', 'budget'],
    });
    const exactCopy = makeFile({
      id: 'c1',
      name: 'Copy.pdf',
      category: 'pdf',
      mimeType: 'application/pdf',
      size: 2048,
    });
    expect(computeSimilarityScore(exactCopy, keeper, true, 'md5:abc123')).toEqual({
      percent: 100,
      kind: 'exact',
      label: 'MD5 exact',
    });

    const hindiRelated = makeFile({
      id: 'h1',
      name: 'वार्षिक बजट रिपोर्ट.pdf',
      category: 'pdf',
      mimeType: 'application/pdf',
      size: 2048,
      tags: ['बजट'],
    });
    const metaResult = computeSimilarityScore(hindiRelated, keeper, false, 'name-size:budget:2048');
    expect(metaResult.kind).toBe('metadata');
    expect(metaResult.percent).toBeGreaterThan(40);
    expect(metaResult.percent).toBeLessThanOrEqual(99);
  });
});

describe('moveDriveFileWithLog (write-ahead moveLog)', () => {
  beforeEach(clearMoveLog);

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('fails closed without calling Drive PATCH when pre-move WAL write fails', async () => {
    vi.spyOn(appDb, 'addMoveLogEntries').mockRejectedValueOnce(new Error('QuotaExceededError'));
    const fetchMock = vi.fn().mockImplementation(async (_url: RequestInfo | URL, init?: RequestInit) => {
      if ((init?.method || 'GET').toUpperCase() === 'GET') {
        return new Response(JSON.stringify({ id: 'f1', parents: ['src-1'], modifiedTime: '2026-12-01T00:00:00Z' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      throw new Error('PATCH must NOT be called');
    });
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      moveDriveFileWithLog('tok', {
        batchId: 'b1',
        fileId: 'f1',
        fileName: 'Doc.pdf',
        newParentId: 'dest-1',
        oldParents: ['src-1'],
      })
    ).rejects.toThrow('QuotaExceededError');

    expect(fetchMock.mock.calls.some(([, init]) => (init?.method || 'GET').toUpperCase() === 'PATCH')).toBe(false);
  });

  it('retains pending entry and returns logWarning when remote Move succeeds but IndexedDB commit fails', async () => {
    vi.spyOn(appDb, 'updateMoveLogEntry').mockRejectedValueOnce(new Error('IDB commit error'));
    const fetchMock = vi.fn().mockImplementation(async (_url: RequestInfo | URL, init?: RequestInit) => {
      if ((init?.method || 'GET').toUpperCase() === 'GET') {
        return new Response(JSON.stringify({ id: 'f-wal', parents: ['src-1'], modifiedTime: '2026-12-01T00:00:00Z' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ id: 'f-wal', parents: ['dest-1'] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const moved = await moveDriveFileWithLog('tok', {
      batchId: 'b-wal',
      fileId: 'f-wal',
      fileName: 'Wal.pdf',
      newParentId: 'dest-1',
      oldParents: ['src-1'],
    });

    expect(moved.parents).toEqual(['dest-1']);
    expect(moved.logWarning).toContain('IDB commit error');

    const stored = await appDb.getMoveLogEntries();
    expect(stored).toHaveLength(1);
    expect(stored[0].status).toBe('pending');
    expect(stored[0].fileId).toBe('f-wal');
  });
});

describe('undoLastMove (drift guard, crash recovery, cleanup isolation & locking)', () => {
  beforeEach(clearMoveLog);

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('checks live GET parents, reverses matching files, and isolates PATCH failures', async () => {
    await appDb.addMoveLogEntries([
      {
        batchId: 'b-old',
        fileId: 'old-file',
        fileName: 'Old.pdf',
        fromParents: ['orig-old'],
        toParentId: 'review-old',
        actualParents: ['review-old'],
        status: 'committed',
        timestamp: '2026-12-01T00:00:00Z',
        isGoogleDriveItem: true,
      },
    ]);
    await appDb.addMoveLogEntries([
      {
        batchId: 'b-new',
        fileId: 'file/1',
        fileName: 'One.pdf',
        fromParents: ['p1', 'p2'],
        toParentId: 'dest-99',
        actualParents: ['dest-99'],
        status: 'committed',
        timestamp: '2026-12-02T00:00:00Z',
        isGoogleDriveItem: true,
      },
      {
        batchId: 'b-new',
        fileId: 'file-2',
        fileName: 'Two.pdf',
        fromParents: ['p3'],
        toParentId: 'dest-99',
        actualParents: ['dest-99'],
        status: 'committed',
        timestamp: '2026-12-02T00:00:00Z',
        isGoogleDriveItem: true,
      },
    ]);

    const calls: Array<{ method: string; url: string }> = [];
    const fetchMock = vi.fn().mockImplementation(async (url: RequestInfo | URL, init?: RequestInit) => {
      const s = String(url);
      const method = (init?.method || 'GET').toUpperCase();
      calls.push({ method, url: s });
      if (method === 'GET') {
        return new Response(JSON.stringify({ id: 'x', parents: ['dest-99'] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (s.includes('file%2F1')) {
        return new Response(JSON.stringify({ id: 'file/1', parents: ['p1', 'p2'] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ error: { message: 'Permission denied' } }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const res = await undoLastMove('tok-123');
    expect(calls.filter(c => c.method === 'GET')).toHaveLength(2);
    const patch1 = calls.find(c => c.method === 'PATCH' && c.url.includes('file%2F1'))!;
    const parsed = new URL(patch1.url);
    expect(parsed.searchParams.get('addParents')).toBe('p1,p2');
    expect(parsed.searchParams.get('removeParents')).toBe('dest-99');
    expect(parsed.searchParams.get('supportsAllDrives')).toBe('true');

    expect(res.undone.map(e => e.fileId)).toEqual(['file/1']);
    expect(res.failed.map(f => f.entry.fileId)).toEqual(['file-2']);
    expect(res.drifted).toEqual([]);

    const remaining = await appDb.getMoveLogEntries();
    expect(remaining.map(e => e.fileId)).toEqual(['old-file', 'file-2']);
  });

  it('blocks Undo without PATCH when Drive shows external manual move (drift)', async () => {
    await appDb.addMoveLogEntries([
      {
        batchId: 'b-drift',
        fileId: 'drift-1',
        fileName: 'MovedManually.pdf',
        fromParents: ['orig-1'],
        toParentId: 'review-1',
        actualParents: ['review-1'],
        status: 'committed',
        timestamp: '2026-12-03T00:00:00Z',
        isGoogleDriveItem: true,
      },
    ]);

    const fetchMock = vi.fn().mockImplementation(async (_url: RequestInfo | URL, init?: RequestInit) => {
      if ((init?.method || 'GET').toUpperCase() === 'PATCH') {
        throw new Error('PATCH must NOT be called when drifted');
      }
      return new Response(JSON.stringify({ id: 'drift-1', parents: ['user-custom-folder'] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const res = await undoLastMove('tok-123');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(res.drifted).toHaveLength(1);
    expect(res.drifted[0].currentParents).toEqual(['user-custom-folder']);
    expect(res.undone).toEqual([]);
    expect(res.failed).toEqual([]);

    // Log entry MUST remain retained
    const remaining = await appDb.getMoveLogEntries();
    expect(remaining.map(e => e.fileId)).toEqual(['drift-1']);
  });

  it('reconciles already-restored files without issuing a redundant PATCH', async () => {
    await appDb.addMoveLogEntries([
      {
        batchId: 'b-recover',
        fileId: 'rec-1',
        fileName: 'AlreadyBack.pdf',
        fromParents: ['orig-1'],
        toParentId: 'review-1',
        actualParents: ['review-1'],
        status: 'cleanup_pending',
        timestamp: '2026-12-03T00:00:00Z',
        isGoogleDriveItem: true,
      },
    ]);

    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ id: 'rec-1', parents: ['orig-1'] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    );
    vi.stubGlobal('fetch', fetchMock);

    const res = await undoLastMove('tok-123');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(res.alreadyRestored.map(e => e.fileId)).toEqual(['rec-1']);
    expect(res.undone).toEqual([]);
    expect(await appDb.getMoveLogEntries()).toEqual([]);
  });

  it('separates IndexedDB cleanup failure from a succeeded remote PATCH', async () => {
    await appDb.addMoveLogEntries([
      {
        batchId: 'b-clean',
        fileId: 'clean-1',
        fileName: 'CleanFail.pdf',
        fromParents: ['orig-1'],
        toParentId: 'review-1',
        actualParents: ['review-1'],
        status: 'committed',
        timestamp: '2026-12-03T00:00:00Z',
        isGoogleDriveItem: true,
      },
    ]);

    vi.spyOn(appDb, 'removeMoveLogEntries').mockRejectedValueOnce(new Error('IDB delete blocked'));
    const fetchMock = vi.fn().mockImplementation(async (_url: RequestInfo | URL, init?: RequestInit) => {
      if ((init?.method || 'GET').toUpperCase() === 'GET') {
        return new Response(JSON.stringify({ id: 'clean-1', parents: ['review-1'] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ id: 'clean-1', parents: ['orig-1'] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const res = await undoLastMove('tok-123');
    expect(res.undone.map(e => e.fileId)).toEqual(['clean-1']);
    expect(res.failed).toEqual([]);
    expect(res.cleanupFailed).toHaveLength(1);
    expect(res.cleanupFailed[0].error).toContain('IDB delete blocked');
  });

  it('returns busy=true when another tab holds the Web Locks mutex', async () => {
    await appDb.addMoveLogEntries([
      {
        batchId: 'b-lock',
        fileId: 'lock-1',
        fileName: 'Locked.pdf',
        fromParents: ['orig-1'],
        toParentId: 'review-1',
        status: 'committed',
        timestamp: '2026-12-03T00:00:00Z',
        isGoogleDriveItem: true,
      },
    ]);

    const mockLocks = {
      request: vi.fn((_name: string, _opts: unknown, cb: (lock: null) => unknown) => cb(null)),
    };
    vi.stubGlobal('navigator', { locks: mockLocks });
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const res = await undoLastMove('tok-123');
    expect(res.busy).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('deletes pending WAL entry on definite 403 rejection, but retains pending entry on ambiguous 503/network error', async () => {
    let patchCount = 0;
    const fetchMock = vi.fn().mockImplementation(async (_url: RequestInfo | URL, init?: RequestInit) => {
      if ((init?.method || 'GET').toUpperCase() === 'GET') {
        return new Response(JSON.stringify({ id: 'x', parents: ['orig-1'], modifiedTime: '2026-12-01T00:00:00Z' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      patchCount++;
      if (patchCount === 1) {
        return new Response(JSON.stringify({ error: { message: 'Forbidden' } }), { status: 403 });
      }
      return new Response(JSON.stringify({ error: { message: 'Service Unavailable' } }), { status: 503 });
    });
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      moveDriveFileWithLog('tok-123', {
        batchId: 'b-403',
        fileId: 'f-403',
        fileName: 'Denied.pdf',
        newParentId: 'dest-1',
        oldParents: ['orig-1'],
      })
    ).rejects.toThrow('Forbidden');
    expect(await appDb.getMoveLogEntries()).toHaveLength(0);

    let ambiguousErr: any;
    try {
      await moveDriveFileWithLog('tok-123', {
        batchId: 'b-503',
        fileId: 'f-503',
        fileName: 'MaybeMoved.pdf',
        newParentId: 'dest-1',
        oldParents: ['orig-1'],
      });
    } catch (e) {
      ambiguousErr = e;
    }
    expect(ambiguousErr?.pendingRetained).toBe(true);
    const entries = await appDb.getMoveLogEntries();
    expect(entries).toHaveLength(1);
    expect(entries[0].status).toBe('pending');
    expect(entries[0].fileId).toBe('f-503');
  });

  it('unblocks an older healthy batch after explicitly dismissing a newer drifted entry', async () => {
    await appDb.addMoveLogEntries([
      {
        batchId: 'b-old',
        fileId: 'old-1',
        fileName: 'OldOk.pdf',
        fromParents: ['orig-old'],
        toParentId: 'dest-old',
        actualParents: ['dest-old'],
        status: 'committed',
        timestamp: '2026-12-01T00:00:00Z',
        isGoogleDriveItem: true,
      },
      {
        batchId: 'b-drifted',
        fileId: 'drift-9',
        fileName: 'MovedOutside.pdf',
        fromParents: ['orig-drift'],
        toParentId: 'dest-drift',
        actualParents: ['dest-drift'],
        status: 'committed',
        timestamp: '2026-12-02T00:00:00Z',
        isGoogleDriveItem: true,
      },
    ]);

    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes('/files/drift-9?') && (init?.method || 'GET') === 'GET') {
        return new Response(JSON.stringify({ id: 'drift-9', parents: ['external-folder'] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/files/old-1?') && (init?.method || 'GET') === 'GET') {
        return new Response(JSON.stringify({ id: 'old-1', parents: ['dest-old'] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ id: 'old-1', parents: ['orig-old'] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const first = await undoLastMove('tok-123');
    expect(first.drifted).toHaveLength(1);
    const driftedId = first.drifted[0].entry.id!;

    const dismissed = await dismissMoveLogEntriesLocked([driftedId]);
    expect(dismissed.dismissed).toBe(1);

    const second = await undoLastMove('tok-123');
    expect(second.undone.map(e => e.fileId)).toEqual(['old-1']);
    expect(await appDb.getMoveLogEntries()).toHaveLength(0);
  });

  it('persists keepRules in appState store alongside existing keys', async () => {
    const custom: KeepRules = { ...DEFAULT_KEEP_RULES, keepFolderId: 'keep-42' };
    await appDb.saveAppState('keepRules', custom);
    expect(await appDb.loadAppState<KeepRules>('keepRules')).toEqual(custom);
  });
});

describe('export-sha256 honest duplicate classification', () => {
  it('export-sha256 hashes are NOT treated as confirmed duplicates', () => {
    const gDoc1 = makeFile({
      id: 'g1',
      name: 'Proposal',
      mimeType: 'application/vnd.google-apps.document',
      size: 0,
      md5Checksum: undefined,
      contentHash: 'export-sha256:deadbeef1234',
    });
    const gDoc2 = makeFile({
      id: 'g2',
      name: 'Proposal',
      mimeType: 'application/vnd.google-apps.document',
      size: 0,
      md5Checksum: undefined,
      contentHash: 'export-sha256:deadbeef1234',
    });
    const groups = findDuplicates([gDoc1, gDoc2]);
    expect(groups).toHaveLength(1);
    expect(groups[0].confirmed).toBe(false);
    expect(groups[0].hash.startsWith('workspace-candidate:')).toBe(true);
  });
});
