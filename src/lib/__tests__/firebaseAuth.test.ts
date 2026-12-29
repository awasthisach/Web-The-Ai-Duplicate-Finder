import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  auth,
  requestGsiToken,
  ensureValidToken,
  googleSignOut,
  signInWithGsi,
  getAccessToken,
  SCOPES,
  setCachedAccessToken,
  isTokenBoundToUser,
  isTokenUsableForAuth,
  isAuthExpiredError,
} from '../firebaseAuth';

describe('firebaseAuth popup handling', () => {
  afterEach(() => {
    setCachedAccessToken(null);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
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
    expect(SCOPES).toEqual(['openid', 'email', 'https://www.googleapis.com/auth/drive']);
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

  it('rejects a GIS token for a different Google account and clears it', async () => {
    vi.spyOn(auth, 'currentUser', 'get').mockReturnValue({
      uid: 'firebase-user-active',
      email: 'active@example.com',
    } as any);

    let capturedConfig: any;
    const requestAccessToken = vi.fn(() => {
      void capturedConfig.callback({ access_token: 'token-for-other-account', expires_in: 3600 });
    });
    vi.stubGlobal('window', {
      google: {
        accounts: {
          oauth2: {
            initTokenClient: vi.fn(config => {
              capturedConfig = config;
              return { requestAccessToken };
            }),
          },
        },
      },
    });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(
      JSON.stringify({ email: 'other@example.com', email_verified: true }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    )));

    await expect(signInWithGsi()).rejects.toMatchObject({ code: 'auth/account-mismatch' });
    await expect(getAccessToken()).resolves.toBeNull();
    expect(requestAccessToken).toHaveBeenCalledTimes(1);
  });

  it('accepts a GIS token when its verified email matches the active Firebase account', async () => {
    vi.spyOn(auth, 'currentUser', 'get').mockReturnValue({
      uid: 'firebase-user-active',
      email: 'ACTIVE@example.com',
    } as any);

    let capturedConfig: any;
    const requestAccessToken = vi.fn(() => {
      void capturedConfig.callback({ access_token: 'token-for-active-account', expires_in: 3600 });
    });
    vi.stubGlobal('window', {
      google: {
        accounts: {
          oauth2: {
            initTokenClient: vi.fn(config => {
              capturedConfig = config;
              return { requestAccessToken };
            }),
          },
        },
      },
    });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(
      JSON.stringify({ email: 'active@example.com', email_verified: true, name: 'Active User' }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    )));

    await expect(signInWithGsi()).resolves.toMatchObject({
      accessToken: 'token-for-active-account',
      user: { email: 'active@example.com' },
    });
    await expect(getAccessToken()).resolves.toBe('token-for-active-account');
  });




  it('waits for Firebase auth hydration before accepting a standalone GIS token', async () => {
    const currentUserSpy = vi.spyOn(auth, 'currentUser', 'get');
    currentUserSpy.mockReturnValue(null);
    vi.spyOn(auth, 'authStateReady').mockImplementation(async () => {
      currentUserSpy.mockReturnValue({
        uid: 'firebase-user-active',
        email: 'active@example.com',
      } as any);
    });

    let capturedConfig: any;
    vi.stubGlobal('window', {
      google: {
        accounts: {
          oauth2: {
            initTokenClient: vi.fn(config => {
              capturedConfig = config;
              return {
                requestAccessToken: vi.fn(() => {
                  void capturedConfig.callback({ access_token: 'token-for-other-account', expires_in: 3600 });
                }),
              };
            }),
          },
        },
      },
    });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(
      JSON.stringify({ email: 'other@example.com', email_verified: true }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    )));

    await expect(signInWithGsi()).rejects.toMatchObject({ code: 'auth/account-mismatch' });
    await expect(getAccessToken()).resolves.toBeNull();
  });

  it('preserves the GIS token expiry returned by Google', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-28T00:00:00.000Z'));
    vi.spyOn(auth, 'currentUser', 'get').mockReturnValue({
      uid: 'firebase-user-active',
      email: 'active@example.com',
    } as any);

    let capturedConfig: any;
    const requestAccessToken = vi.fn(() => {
      void capturedConfig.callback({ access_token: 'short-lived-token', expires_in: 120 });
    });
    vi.stubGlobal('window', {
      google: { accounts: { oauth2: { initTokenClient: vi.fn(config => {
        capturedConfig = config;
        return { requestAccessToken };
      }) } } },
    });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(
      JSON.stringify({ email: 'active@example.com', email_verified: true }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    )));

    await expect(signInWithGsi()).resolves.toMatchObject({
      accessToken: 'short-lived-token',
    });
    vi.advanceTimersByTime(61_000);
    await expect(getAccessToken()).resolves.toBeNull();
  });

  it('rejects a GIS token when Google does not confirm a verified email', async () => {
    let capturedConfig: any;
    const requestAccessToken = vi.fn(() => {
      void capturedConfig.callback({ access_token: 'token-with-unverified-email', expires_in: 3600 });
    });
    vi.stubGlobal('window', {
      google: { accounts: { oauth2: { initTokenClient: vi.fn(config => {
        capturedConfig = config;
        return { requestAccessToken };
      }) } } },
    });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(
      JSON.stringify({ email: 'unverified@example.com', email_verified: false }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    )));

    await expect(requestGsiToken('test-client-id')).rejects.toMatchObject({
      code: 'auth/unverified-google-email',
    });
    await expect(getAccessToken()).resolves.toBeNull();
  });

  it('fails closed when Google UserInfo cannot be reached', async () => {
    let capturedConfig: any;
    const requestAccessToken = vi.fn(() => {
      void capturedConfig.callback({ access_token: 'token-without-identity', expires_in: 3600 });
    });
    vi.stubGlobal('window', {
      google: { accounts: { oauth2: { initTokenClient: vi.fn(config => {
        capturedConfig = config;
        return { requestAccessToken };
      }) } } },
    });
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('network unavailable')));

    await expect(requestGsiToken('test-client-id')).rejects.toMatchObject({
      code: 'auth/google-userinfo-failed',
    });
    await expect(getAccessToken()).resolves.toBeNull();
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

  it('detects Google 401 / invalid OAuth credential errors without false positives', () => {
    expect(
      isAuthExpiredError(
        'Request had invalid authentication credentials. Expected OAuth 2 access token, login cookie or other valid authentication credential.'
      )
    ).toBe(true);
    expect(isAuthExpiredError('Google Drive API error (401): Unauthorized')).toBe(true);
    expect(isAuthExpiredError('Sign in expired')).toBe(true);
    expect(isAuthExpiredError('Invalid parameter value')).toBe(false);
    expect(isAuthExpiredError('Forbidden (403): Insufficient permissions')).toBe(false);
    expect(isAuthExpiredError('Internal Server Error (500)')).toBe(false);
    expect(isAuthExpiredError(null)).toBe(false);
  });
});
