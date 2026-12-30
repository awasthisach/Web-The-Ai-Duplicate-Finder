import { initializeApp, getApps, getApp } from 'firebase/app';
import {
  getAuth,
  signInWithPopup,
  signInWithRedirect,
  getRedirectResult,
  GoogleAuthProvider,
  onAuthStateChanged,
  User,
  signOut,
} from 'firebase/auth';
import firebaseConfig from '../../firebase-applet-config.json';

const app = getApps().length === 0 ? initializeApp(firebaseConfig) : getApp();
export const auth = getAuth(app);

export const SCOPES = [
  'openid',
  'email',
  'https://www.googleapis.com/auth/drive',
];

const provider = new GoogleAuthProvider();
for (const scope of SCOPES) {
  provider.addScope(scope);
}
provider.setCustomParameters({
  prompt: 'select_account',
});

// Keep OAuth access tokens in memory only (never in sessionStorage/localStorage)
let cachedAccessToken: string | null = null;
let tokenExpiresAt: number = 0;
let cachedTokenUid: string | null = null;
let cachedTokenEmail: string | null = null;
let isSigningIn = false;

function isInIframe(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return window.self !== window.top;
  } catch {
    return true;
  }
}

function makeAuthError(message: string, code: string): Error & { code: string } {
  const err = new Error(message) as Error & { code: string };
  err.code = code;
  return err;
}

function persistToken(token: string | null, expiresInSeconds?: number, userUid?: string, userEmail?: string) {
  cachedAccessToken = token;
  cachedTokenUid = token ? userUid || null : null;
  cachedTokenEmail = token && userEmail ? userEmail.trim().toLowerCase() : null;
  tokenExpiresAt = token && expiresInSeconds && expiresInSeconds > 0
    ? Date.now() + expiresInSeconds * 1000
    : 0;
}

/**
 * Returns true when an error object has HTTP status 401 or an error message
 * indicates an expired, revoked, or invalid Google OAuth 2 access token.
 */
export function isAuthExpiredError(errorOrMessage: unknown): boolean {
  if (!errorOrMessage) return false;
  if (typeof errorOrMessage === 'object') {
    const status = (errorOrMessage as { status?: unknown }).status;
    if (typeof status === 'number') {
      return status === 401;
    }
    const message = (errorOrMessage as { message?: unknown }).message;
    return typeof message === 'string' ? isAuthExpiredError(message) : false;
  }
  if (typeof errorOrMessage !== 'string') return false;
  const lower = errorOrMessage.toLowerCase();
  return (
    lower.includes('401') ||
    lower.includes('invalid authentication credentials') ||
    lower.includes('expected oauth 2 access token') ||
    lower.includes('unauthenticated') ||
    lower.includes('unauthorized') ||
    lower.includes('session expired') ||
    lower.includes('sign in expired')
  );
}

export function isTokenBoundToUser(tokenUid: string | null, userUid: string): boolean {
  return tokenUid !== null && tokenUid === userUid;
}

/**
 * Firebase-provider tokens require the exact Firebase UID. Standalone GIS tokens
 * are usable without a Firebase session, or with one only when the Google account
 * email matches the active Firebase account.
 */
export function isTokenUsableForAuth(
  tokenUid: string | null,
  currentUid: string | null,
  tokenEmail: string | null,
  currentEmail: string | null
): boolean {
  if (tokenUid !== null) return currentUid !== null && tokenUid === currentUid;
  if (currentUid === null) return true;
  return !!tokenEmail && !!currentEmail && tokenEmail === currentEmail.trim().toLowerCase();
}

async function waitForAuthStateReady(): Promise<void> {
  // currentUser is null both when no session exists and while Firebase is still
  // restoring persisted auth state. Resolve that ambiguity before accepting GIS.
  await auth.authStateReady();
}

function isTokenExpired(): boolean {
  if (!cachedAccessToken) return true;
  if (!tokenExpiresAt) return false;
  return Date.now() >= tokenExpiresAt - 60_000;
}

export const requestGsiToken = (
  clientId: string,
  prompt: '' | 'none' | 'consent' | 'select_account' = ''
): Promise<{ user: Partial<User>; accessToken: string }> => {
  return new Promise((resolve, reject) => {
    if (typeof window === 'undefined') {
      reject(new Error('Window is not defined'));
      return;
    }

    const google = (window as any).google;
    if (!google?.accounts?.oauth2) {
      reject(
        makeAuthError(
          'Google Identity Services library is still loading. Please try again in a moment.',
          'auth/gsi-not-loaded'
        )
      );
      return;
    }

    let settled = false;
    const settleResolve = (val: { user: Partial<User>; accessToken: string }) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    const settleReject = (err: unknown) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    try {
      const tokenClient = google.accounts.oauth2.initTokenClient({
        client_id: clientId,
        scope: SCOPES.join(' '),
        callback: async (tokenResponse: any) => {
          if (tokenResponse.error) {
            const code =
              tokenResponse.error === 'access_denied'
                ? 'auth/popup-closed-by-user'
                : `auth/${tokenResponse.error}`;
            settleReject(
              makeAuthError(
                tokenResponse.error_description ||
                  tokenResponse.error ||
                  'OAuth token request failed',
                code
              )
            );
            return;
          }
          const accessToken = tokenResponse.access_token;
          if (!accessToken) {
            settleReject(new Error('No access token received from Google'));
            return;
          }
          const expiresIn = Number(tokenResponse.expires_in) || 3600;

          try {
            const userRes = await fetch('https://openidconnect.googleapis.com/v1/userinfo', {
              headers: { Authorization: `Bearer ${accessToken}` },
            });
            if (!userRes.ok) {
              throw makeAuthError(
                'Google could not verify the selected account. Please try signing in again.',
                'auth/google-userinfo-failed'
              );
            }

            const userData = await userRes.json();
            if (
              userData.email_verified !== true ||
              typeof userData.email !== 'string' ||
              !userData.email.trim()
            ) {
              throw makeAuthError(
                'Google did not return a verified email for the selected account.',
                'auth/unverified-google-email'
              );
            }

            persistToken(accessToken, expiresIn, undefined, userData.email);
            settleResolve({
              user: {
                displayName: userData.name || 'Google Drive User',
                email: userData.email,
                photoURL: userData.picture || '',
              } as any,
              accessToken,
            });
          } catch (error) {
            persistToken(null);
            settleReject(
              error instanceof Error && 'code' in error
                ? error
                : makeAuthError(
                    'Unable to verify the selected Google account. Check your connection and try again.',
                    'auth/google-userinfo-failed'
                  )
            );
          }
        },
        error_callback: (error: any) => {
          if (error?.type === 'popup_failed_to_open') {
            settleReject(
              makeAuthError(
                'Popup window was blocked by the browser. Please allow popups for this site or open the app in a new tab.',
                'auth/popup-blocked'
              )
            );
            return;
          }
          if (error?.type === 'popup_closed') {
            settleReject(
              makeAuthError(
                'Sign-in popup was closed before completing.',
                'auth/popup-closed-by-user'
              )
            );
            return;
          }
          settleReject(
            makeAuthError(
              error?.message || error?.type || 'Google Identity Services sign-in failed.',
              'auth/gsi-error'
            )
          );
        },
      });

      tokenClient.requestAccessToken({ prompt });
    } catch (err: any) {
      settleReject(err);
    }
  });
};

export const initAuth = (
  onAuthSuccess?: (user: User, token: string) => void,
  onAuthFailure?: () => void
) => {
  let lastNotifiedUid: string | null = null;
  const notifySuccess = (user: User, token: string) => {
    if (lastNotifiedUid === user.uid && cachedAccessToken === token) return;
    lastNotifiedUid = user.uid;
    if (onAuthSuccess) onAuthSuccess(user, token);
  };

  getRedirectResult(auth)
    .then(result => {
      if (result) {
        const credential = GoogleAuthProvider.credentialFromResult(result);
        if (credential?.accessToken) {
          persistToken(credential.accessToken, 3600, result.user.uid);
          notifySuccess(result.user, cachedAccessToken!);
        }
      }
    })
    .catch(error => {
      console.warn('Redirect auth result warning:', error);
    });

  return onAuthStateChanged(auth, async (user: User | null) => {
    if (user) {
      if (cachedAccessToken && !isTokenExpired() && isTokenUsableForAuth(cachedTokenUid, user.uid, cachedTokenEmail, user.email)) {
        if (!isSigningIn) notifySuccess(user, cachedAccessToken);
      } else if (!isSigningIn) {
        // A Firebase account change invalidates any cached token tied to the old identity.
        if (cachedAccessToken) persistToken(null);
        lastNotifiedUid = null;
        if (onAuthFailure) onAuthFailure();
      }
    } else {
      lastNotifiedUid = null;
      const standaloneGsiTokenIsActive = cachedAccessToken && !isTokenExpired() && cachedTokenUid === null;
      if (!standaloneGsiTokenIsActive) {
        persistToken(null);
        if (onAuthFailure) onAuthFailure();
      }
    }
  });
};

/**
 * Initiates Firebase Google Sign-In directly inside the caller's click gesture.
 * Never chains a second popup after an awaited failure (which loses transient
 * user activation and gets blocked by browser popup blockers).
 */
export const googleSignIn = async (): Promise<{
  user: any;
  accessToken: string;
} | null> => {
  isSigningIn = true;
  try {
    const result = await signInWithPopup(auth, provider);
    const credential = GoogleAuthProvider.credentialFromResult(result);
    const token = credential?.accessToken;
    if (token) {
      persistToken(token, 3600, result.user.uid);
      return { user: result.user, accessToken: token };
    }
    throw makeAuthError(
      'Signed in with Google, but no Drive access token was returned. Please try Direct Google Sign-In (GIS).',
      'auth/missing-access-token'
    );
  } catch (error: any) {
    const code = error?.code || '';
    if (code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request') {
      return null;
    }

    if (code === 'auth/popup-blocked') {
      if (!isInIframe()) {
        try {
          await signInWithRedirect(auth, provider);
          return new Promise(() => {});
        } catch (redirectErr) {
          console.warn('Redirect sign-in error:', redirectErr);
        }
      }
      throw makeAuthError(
        'Popup window was blocked by the browser or embedded preview. Please allow popups for this site or open the app in a new tab to sign in.',
        'auth/popup-blocked'
      );
    }

    console.warn('Firebase popup sign-in encountered error:', error?.message || error);
    throw error;
  } finally {
    isSigningIn = false;
  }
};

/**
 * Direct Google Identity Services sign-in.
 * Must be invoked directly from a user click handler to avoid popup blocking.
 */
export const signInWithGsi = async (): Promise<{
  user: any;
  accessToken: string;
} | null> => {
  isSigningIn = true;
  try {
    const cid = (firebaseConfig as any).oAuthClientId;
    if (!cid) {
      throw makeAuthError('Google OAuth Client ID is not configured.', 'auth/missing-client-id');
    }
    const gsiResult = await requestGsiToken(cid, 'select_account');
    await waitForAuthStateReady();
    const currentUser = auth.currentUser;
    if (!isTokenUsableForAuth(null, currentUser?.uid ?? null, gsiResult.user.email?.trim().toLowerCase() || null, currentUser?.email ?? null)) {
      persistToken(null);
      throw makeAuthError(
        'The selected Google account does not match the active Firebase account. Sign out first or select the same account.',
        'auth/account-mismatch'
      );
    }
    // requestGsiToken already cached this token with Google's actual expires_in value.
    return gsiResult;
  } catch (gsiErr: any) {
    const isCancelled =
      gsiErr?.code === 'auth/popup-closed-by-user' ||
      gsiErr?.message?.includes('user_cancel') ||
      gsiErr?.message?.includes('closed') ||
      gsiErr?.error === 'access_denied';

    if (isCancelled) {
      return null;
    }
    throw gsiErr;
  } finally {
    isSigningIn = false;
  }
};

export const googleSignOut = async (): Promise<boolean> => {
  const token = cachedAccessToken;
  persistToken(null);
  let cleanupSucceeded = true;

  try {
    await signOut(auth);
  } catch (err) {
    cleanupSucceeded = false;
    console.warn('Firebase signOut error:', err);
  }

  if (token) {
    try {
      const response = await fetch('https://oauth2.googleapis.com/revoke', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ token }).toString(),
      });
      if (!response.ok) {
        cleanupSucceeded = false;
        console.warn('Google OAuth token revocation failed:', response.status, response.statusText);
      }
    } catch (err) {
      cleanupSucceeded = false;
      console.warn('Google OAuth token revocation request failed:', err);
    }
  }

  return cleanupSucceeded;
};

export const getAccessToken = async (): Promise<string | null> => {
  if (!cachedAccessToken) return null;
  if (isTokenExpired()) {
    persistToken(null);
    return null;
  }
  await waitForAuthStateReady();
  const currentUser = auth.currentUser;
  if (!isTokenUsableForAuth(
    cachedTokenUid,
    currentUser?.uid ?? null,
    cachedTokenEmail,
    currentUser?.email ?? null
  )) {
    // Do not retain a token known to belong to a different active Firebase account.
    // A null currentUser can also mean initial auth hydration is still in progress.
    if (currentUser) persistToken(null);
    return null;
  }
  return cachedAccessToken;
};

export const setCachedAccessToken = (token: string | null, expiresInSeconds?: number, userUid?: string, userEmail?: string) => {
  persistToken(token, expiresInSeconds, userUid, userEmail);
};

/**
 * Returns a valid cached access token without triggering a popup blocker.
 * Pass `interactive: true` only when called directly from a user click handler.
 */
export const ensureValidToken = async (
  clientId?: string,
  interactive = false
): Promise<string | null> => {
  if (cachedAccessToken && !isTokenExpired()) {
    await waitForAuthStateReady();
    const currentUser = auth.currentUser;
    if (isTokenUsableForAuth(
      cachedTokenUid,
      currentUser?.uid ?? null,
      cachedTokenEmail,
      currentUser?.email ?? null
    )) {
      return cachedAccessToken;
    }
    // Keep a UID-bound token during initial auth hydration, but clear it as soon
    // as an active Firebase user proves that the cached token belongs elsewhere.
    if (currentUser) persistToken(null);
    else return null;
  } else if (cachedAccessToken) {
    persistToken(null);
  }
  if (!interactive) {
    return null;
  }
  const cid = clientId || (firebaseConfig as any).oAuthClientId;
  if (!cid || typeof window === 'undefined') {
    return null;
  }
  const google = (window as any).google;
  if (!google?.accounts?.oauth2) {
    return null;
  }
  try {
    const res = await requestGsiToken(cid, '');
    const currentUser = auth.currentUser;
    if (!isTokenUsableForAuth(cachedTokenUid, currentUser?.uid ?? null, cachedTokenEmail, currentUser?.email ?? null)) {
      persistToken(null);
      return null;
    }
    return res.accessToken;
  } catch {
    return null;
  }
};

let silentRefreshPromise: Promise<string | null> | null = null;

/**
 * Clears any stale cached access token and attempts a single silent GIS token
 * request (`prompt: ''`). Deduplicates concurrent calls and returns null if
 * refresh fails or the returned account does not match the active Firebase user.
 */
export const refreshAccessTokenSilently = async (
  clientId?: string
): Promise<string | null> => {
  if (silentRefreshPromise) {
    return silentRefreshPromise;
  }
  persistToken(null);
  const cid = clientId || (firebaseConfig as any).oAuthClientId;
  if (!cid || typeof window === 'undefined') {
    return null;
  }
  const google = (window as any).google;
  if (!google?.accounts?.oauth2) {
    return null;
  }
  silentRefreshPromise = (async () => {
    try {
      const res = await requestGsiToken(cid, '');
      await waitForAuthStateReady();
      const currentUser = auth.currentUser;
      if (
        !isTokenUsableForAuth(
          cachedTokenUid,
          currentUser?.uid ?? null,
          cachedTokenEmail,
          currentUser?.email ?? null
        )
      ) {
        persistToken(null);
        return null;
      }
      return res.accessToken;
    } catch {
      persistToken(null);
      return null;
    } finally {
      silentRefreshPromise = null;
    }
  })();
  return silentRefreshPromise;
};
