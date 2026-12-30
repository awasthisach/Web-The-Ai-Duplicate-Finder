import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { addMoveLogEntries, removeMoveLogEntries } from '../appDb';
import { runWithSingleAuthRetry } from '../driveAuthRetry';
import {
  auth,
  getAccessToken,
  isAuthExpiredError,
  refreshAccessTokenSilently,
  setCachedAccessToken,
} from '../firebaseAuth';
import {
  createGoogleDriveFolder,
  downloadDriveFileBytes,
  DriveApiError,
  listSharedDrives,
  undoLastMove,
  uploadFileToDrive,
} from '../googleDriveService';
import { fetchWithBackoff } from '../rateLimit';

describe('Auth 401 retry, listSharedDrives, DriveApiError, 403 Retry-After, and folder dedupe fixes', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  afterEach(() => {
    setCachedAccessToken(null);
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('retries a Drive call once after a single silent token refresh on 401', async () => {
    const refreshToken = vi.fn().mockResolvedValue('fresh-token');
    const onTokenRefreshed = vi.fn();
    const onAuthExpired = vi.fn();
    const seenTokens: string[] = [];

    const result = await runWithSingleAuthRetry(
      'expired-token',
      async token => {
        seenTokens.push(token);
        if (token === 'expired-token') {
          throw new DriveApiError('Invalid Credentials', 401, 'authError');
        }
        return 'ok';
      },
      {
        isAuthError: isAuthExpiredError,
        refreshToken,
        onTokenRefreshed,
        onAuthExpired,
      }
    );

    expect(result).toBe('ok');
    expect(refreshToken).toHaveBeenCalledTimes(1);
    expect(seenTokens).toEqual(['expired-token', 'fresh-token']);
    expect(onTokenRefreshed).toHaveBeenCalledWith('fresh-token');
    expect(onAuthExpired).not.toHaveBeenCalled();
  });

  it('shows reconnect prompt and never reuses stale token when silent refresh fails', async () => {
    const refreshToken = vi.fn().mockResolvedValue(null);
    const onTokenRefreshed = vi.fn();
    const onAuthExpired = vi.fn();
    const op = vi.fn().mockRejectedValue(new DriveApiError('Token revoked', 401, 'authError'));

    await expect(
      runWithSingleAuthRetry('stale-token', op, {
        isAuthError: isAuthExpiredError,
        refreshToken,
        onTokenRefreshed,
        onAuthExpired,
      })
    ).rejects.toMatchObject({ status: 401 });

    expect(op).toHaveBeenCalledTimes(1);
    expect(refreshToken).toHaveBeenCalledTimes(1);
    expect(onTokenRefreshed).not.toHaveBeenCalled();
    expect(onAuthExpired).toHaveBeenCalledTimes(1);
  });

  it('refreshes silently with GIS prompt:"" and clears stale token on failure', async () => {
    vi.spyOn(auth, 'currentUser', 'get').mockReturnValue({
      uid: 'u1',
      email: 'user@example.com',
    } as any);
    vi.spyOn(auth, 'authStateReady').mockResolvedValue(undefined);

    setCachedAccessToken('stale-token', 3600, undefined, 'user@example.com');

    let capturedConfig: any;
    const requestAccessToken = vi.fn(() => {
      void capturedConfig.callback({ access_token: 'new-silent-token', expires_in: 3600 });
    });
    vi.stubGlobal('window', {
      google: {
        accounts: {
          oauth2: {
            initTokenClient: vi.fn((cfg: any) => {
              capturedConfig = cfg;
              return { requestAccessToken };
            }),
          },
        },
      },
    });
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ email: 'user@example.com', email_verified: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      )
    );

    const token = await refreshAccessTokenSilently('client-id');
    expect(token).toBe('new-silent-token');
    expect(requestAccessToken).toHaveBeenCalledWith({ prompt: '' });

    // Failure case clears cached token and returns null (never falls back to stale token).
    const failRequest = vi.fn(() => {
      capturedConfig.callback({ error: 'interaction_required' });
    });
    vi.stubGlobal('window', {
      google: {
        accounts: {
          oauth2: {
            initTokenClient: vi.fn((cfg: any) => {
              capturedConfig = cfg;
              return { requestAccessToken: failRequest };
            }),
          },
        },
      },
    });
    await expect(refreshAccessTokenSilently('client-id')).resolves.toBeNull();
    await expect(getAccessToken()).resolves.toBeNull();
  });

  it('propagates 403 errors from listSharedDrives instead of returning []', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            error: {
              message: 'Forbidden Shared Drives',
              errors: [{ reason: 'insufficientFilePermissions' }],
            },
          }),
          { status: 403, statusText: 'Forbidden', headers: { 'Content-Type': 'application/json' } }
        )
      )
    );

    await expect(listSharedDrives('tok')).rejects.toMatchObject({
      name: 'DriveApiError',
      status: 403,
      reason: 'insufficientFilePermissions',
      message: 'Forbidden Shared Drives',
    });
  });

  it('cancels listSharedDrives via AbortSignal', async () => {
    const controller = new AbortController();
    const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
      expect(init?.signal).toBe(controller.signal);
      return Promise.reject(new DOMException('The operation was aborted.', 'AbortError'));
    });
    vi.stubGlobal('fetch', fetchMock);
    controller.abort();

    await expect(listSharedDrives('tok', { signal: controller.signal })).rejects.toMatchObject({
      name: 'AbortError',
    });
  });

  it('attaches numeric status 401 on DriveApiError and detects it via isAuthExpiredError without text hints', async () => {
    // Message deliberately omits "401" and "unauthorized".
    const make401 = () =>
      new Response(
        JSON.stringify({
          error: {
            message: 'Credential check failed',
            errors: [{ reason: 'authError' }],
          },
        }),
        { status: 401, statusText: 'Unauthorized', headers: { 'Content-Type': 'application/json' } }
      );

    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(make401()));
    const dlErr = await downloadDriveFileBytes('tok', 'f1', 'text/plain').catch(e => e);
    expect(dlErr).toBeInstanceOf(DriveApiError);
    expect(dlErr.status).toBe(401);
    expect(dlErr.reason).toBe('authError');
    expect(isAuthExpiredError(dlErr)).toBe(true);

    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(make401()));
    const upErr = await uploadFileToDrive('tok', new File(['hi'], 'hi.txt', { type: 'text/plain' })).catch(e => e);
    expect(upErr).toBeInstanceOf(DriveApiError);
    expect(upErr.status).toBe(401);
    expect(isAuthExpiredError(upErr)).toBe(true);

    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(new Response(JSON.stringify({ files: [] }), { status: 200 }))
        .mockResolvedValueOnce(make401())
    );
    const folderErr = await createGoogleDriveFolder('tok', 'New Folder', 'root-1').catch(e => e);
    expect(folderErr).toBeInstanceOf(DriveApiError);
    expect(folderErr.status).toBe(401);
    expect(isAuthExpiredError(folderErr)).toBe(true);

    // Non-401 DriveApiError must NOT be treated as expired even if message mentions "unauthorized".
    expect(isAuthExpiredError(new DriveApiError('Unauthorized action', 403, 'insufficientFilePermissions'))).toBe(false);

    // undoLastMove result.failed also carries numeric status 401.
    const [entry] = await addMoveLogEntries([
      {
        batchId: 'batch-401',
        fileId: 'drive-f1',
        fileName: 'Test.txt',
        fromParents: ['root-1'],
        toParentId: 'folder-2',
        actualParents: ['folder-2'],
        status: 'committed',
        timestamp: new Date().toISOString(),
        isGoogleDriveItem: true,
      },
    ]);
    try {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(make401()));
      const undoRes = await undoLastMove('tok');
      expect(undoRes.failed).toHaveLength(1);
      expect(undoRes.failed[0].status).toBe(401);
      expect(undoRes.failed[0].reason).toBe('authError');
      expect(isAuthExpiredError(undoRes.failed[0])).toBe(true);
    } finally {
      if (typeof entry.id === 'number') await removeMoveLogEntries([entry.id]);
    }
  });

  it('does not retry 403 insufficientPermissions or sharingRateLimitExceeded even with Retry-After', async () => {
    for (const reason of ['insufficientPermissions', 'sharingRateLimitExceeded']) {
      const fetchMock = vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({ error: { errors: [{ reason }] } }),
          {
            status: 403,
            headers: {
              'Content-Type': 'application/json',
              'Retry-After': '1',
            },
          }
        )
      );
      vi.stubGlobal('fetch', fetchMock);
      const res = await fetchWithBackoff('https://example.com', undefined, {
        maxRetries: 3,
        baseMs: 10,
      });
      expect(res.status).toBe(403);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    }
  });

  it('retries 403 with reason userRateLimitExceeded', async () => {
    vi.useFakeTimers();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ error: { errors: [{ reason: 'userRateLimitExceeded' }] } }),
          {
            status: 403,
            headers: { 'Content-Type': 'application/json' },
          }
        )
      )
      .mockResolvedValueOnce(new Response('ok', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const p = fetchWithBackoff('https://example.com', undefined, {
      maxRetries: 2,
      baseMs: 10,
    });
    await vi.runAllTimersAsync();
    const res = await p;

    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('reuses an existing matching folder in createGoogleDriveFolder without sending POST and escapes quotes', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          files: [{ id: 'existing-1', name: "O'Brien\\Docs", parents: ['parent-1'] }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );
    vi.stubGlobal('fetch', fetchMock);

    const folder = await createGoogleDriveFolder('tok', "O'Brien\\Docs", 'parent-1');

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(init.method).toBe('GET');
    const parsedUrl = new URL(String(url));
    expect(parsedUrl.searchParams.get('q')).toBe(
      "name = 'O\\'Brien\\\\Docs' and 'parent-1' in parents and mimeType = 'application/vnd.google-apps.folder' and trashed = false"
    );
    expect(folder).toEqual({
      id: 'existing-1',
      name: "O'Brien\\Docs",
      parentId: 'parent-1',
      isGoogleDriveFolder: true,
    });
  });

  it('safely handles unknown inputs in isAuthExpiredError (D8)', () => {
    expect(isAuthExpiredError(undefined)).toBe(false);
    expect(isAuthExpiredError(null)).toBe(false);
    expect(isAuthExpiredError(401)).toBe(false);
    expect(isAuthExpiredError({})).toBe(false);
    expect(isAuthExpiredError({ status: '401' })).toBe(false);
    expect(isAuthExpiredError({ message: 401 })).toBe(false);
    expect(isAuthExpiredError({ status: 401 })).toBe(true);
    expect(isAuthExpiredError({ status: 403, message: '401 unauthorized' })).toBe(false);
  });
});
