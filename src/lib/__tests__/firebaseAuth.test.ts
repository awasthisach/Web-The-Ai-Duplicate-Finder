import { describe, it, expect, vi, afterEach } from 'vitest';
import { auth, requestGsiToken, ensureValidToken, googleSignOut, SCOPES, setCachedAccessToken, isTokenBoundToUser, isTokenUsableForAuth } from '../firebaseAuth';

describe('firebaseAuth popup handling', () => {
  afterEach(() => {
    setCachedAccessToken(null);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('accepts a cached Drive token only for the Firebase user it was issued to', () => {
    expect(isTokenBoundToUser('firebase-user-a', 'firebase-user-a')).toBe(true);
    expect(isTokenBoundToUser('firebase-user-a', 'firebase-user-b')).toBe(false);
    expect(isTokenBoundToUser(null, 'firebase-user-a')).toBe(false);
  });

  it('rejects cached tokens that do not belong to the active Google account', () => {
    expect(isTokenUsableForAuth('uid-a', 'uid-a', null, 'a@example.com')).toBe(true);
    expect(isTokenUsableForAuth('uid-a', 'uid-b', null, 'a@example.com')).toBe(false);
    expect(isTokenUsableForAuth('uid-a', null, null, null)).toBe(false);
    expect(isTokenUsableForAuth(null, null, null, null)).toBe(true);
    expect(isTokenUsableForAuth(null, 'uid-a', 'a@example.com', 'A@example.com')).toBe(true);
    expect(isTokenUsableForAuth(null, 'uid-a', 'b@example.com', 'a@example.com')).toBe(false);
    expect(isTokenUsableForAuth(null, 'uid-a', null, 'a@example.com')).toBe(false);
  });

  it('uses a single non-redundant Drive scope', () => {
    expect(SCOPES).toEqual(['https://www.googleapis.com/auth/drive']);
  });

  it('rejects with auth/popup-blocked when GIS fires popup_failed_to_open', async () => {
    const requestAccessToken = vi.fn();
    let capturedConfig: any;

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

    const promise = requestGsiToken('test-client-id', 'select_account');
    expect(requestAccessToken).toHaveBeenCalledWith({ prompt: 'select_account' });
    expect(typeof capturedConfig?.error_callback).toBe('function');

    capturedConfig.error_callback({ type: 'popup_failed_to_open' });

    await expect(promise).rejects.toMatchObject({
      code: 'auth/popup-blocked',
    });
  });

  it('rejects with auth/popup-closed-by-user when GIS fires popup_closed', async () => {
    let capturedConfig: any;

    vi.stubGlobal('window', {
      google: {
        accounts: {
          oauth2: {
            initTokenClient: vi.fn((cfg: any) => {
              capturedConfig = cfg;
              return { requestAccessToken: vi.fn() };
            }),
          },
        },
      },
    });

    const promise = requestGsiToken('test-client-id');
    capturedConfig.error_callback({ type: 'popup_closed' });

    await expect(promise).rejects.toMatchObject({
      code: 'auth/popup-closed-by-user',
    });
  });

  it('does not trigger a GIS popup during non-interactive ensureValidToken', async () => {
    const initTokenClient = vi.fn();
    vi.stubGlobal('window', {
      google: {
        accounts: {
          oauth2: {
            initTokenClient,
          },
        },
      },
    });

    const token = await ensureValidToken('test-client-id');
    expect(token).toBeNull();
    expect(initTokenClient).not.toHaveBeenCalled();
  });

  it('clears a cached Firebase token when an active different account is detected', async () => {
    const currentUserSpy = vi.spyOn(auth, 'currentUser', 'get');
    currentUserSpy.mockReturnValue({ uid: 'firebase-user-b', email: 'b@example.com' } as any);

    const initTokenClient = vi.fn((config: any) => ({
      requestAccessToken: vi.fn(() => config.error_callback({ type: 'popup_closed' })),
    }));
    vi.stubGlobal('window', {
      google: { accounts: { oauth2: { initTokenClient } } },
    });

    setCachedAccessToken('token-for-user-a', 3600, 'firebase-user-a');
    await expect(ensureValidToken('test-client-id', true)).resolves.toBeNull();

    expect(initTokenClient).toHaveBeenCalledTimes(1);
  });

  it('reports OAuth revocation failure instead of silently claiming success', async () => {
    setCachedAccessToken('test-access-token', 3600);
    const fetchMock = vi.fn().mockResolvedValue(new Response('temporarily unavailable', { status: 503 }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(googleSignOut()).resolves.toBe(false);
    expect(fetchMock).toHaveBeenCalledWith(
      'https://oauth2.googleapis.com/revoke',
      expect.objectContaining({ method: 'POST' })
    );
  });

});
