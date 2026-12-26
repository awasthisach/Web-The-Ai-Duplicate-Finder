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
  'https://www.googleapis.com/auth/drive',
];

const provider = new GoogleAuthProvider();
for (const scope of SCOPES) {
  provider.addScope(scope);
}
provider.setCustomParameters({
  prompt: 'select_account',
});

const TOKEN_KEY = 'gdrive_access_token';
const TOKEN_EXP_KEY = 'gdrive_access_token_exp';

let cachedAccessToken: string | null =
  typeof sessionStorage !== 'undefined' ? sessionStorage.getItem(TOKEN_KEY) : null;
let tokenExpiresAt: number =
  typeof sessionStorage !== 'undefined'
    ? parseInt(sessionStorage.getItem(TOKEN_EXP_KEY) || '0', 10) || 0
    : 0;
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

function persistToken(token: string | null, expiresInSeconds?: number) {
  cachedAccessToken = token;
  if (token && expiresInSeconds && expiresInSeconds > 0) {
    tokenExpiresAt = Date.now() + expiresInSeconds * 1000;
  } else if (!token) {
    tokenExpiresAt = 0;
  }

  try {
    if (typeof sessionStorage === 'undefined') return;
    if (token) {
      sessionStorage.setItem(TOKEN_KEY, token);
      if (tokenExpiresAt) sessionStorage.setItem(TOKEN_EXP_KEY, String(tokenExpiresAt));
    } else {
      sessionStorage.removeItem(TOKEN_KEY);
      sessionStorage.removeItem(TOKEN_EXP_KEY);
    }
  } catch {
    // Ignore storage restrictions
  }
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
          persistToken(accessToken, expiresIn);

          try {
            const userRes = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
              headers: { Authorization: `Bearer ${accessToken}` },
            });
            if (userRes.ok) {
              const userData = await userRes.json();
              settleResolve({
                user: {
                  displayName: userData.name || 'Google Drive User',
                  email: userData.email || '',
                  photoURL: userData.picture || '',
                } as any,
                accessToken,
              });
              return;
            }
          } catch {
            // Fallback
          }

          settleResolve({
            user: {
              displayName: 'Google Drive User',
              email: '',
              photoURL: '',
            } as any,
            accessToken,
          });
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
  getRedirectResult(auth)
    .then(result => {
      if (result) {
        const credential = GoogleAuthProvider.credentialFromResult(result);
        if (credential?.accessToken) {
          persistToken(credential.accessToken, 3600);
          if (onAuthSuccess) onAuthSuccess(result.user, cachedAccessToken!);
        }
      }
    })
    .catch(error => {
      console.warn('Redirect auth result warning:', error);
    });

  return onAuthStateChanged(auth, async (user: User | null) => {
    if (user) {
      if (cachedAccessToken) {
        if (onAuthSuccess) onAuthSuccess(user, cachedAccessToken);
      } else if (!isSigningIn) {
        if (onAuthFailure) onAuthFailure();
      }
    } else {
      persistToken(null);
      if (onAuthFailure) onAuthFailure();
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
      persistToken(token, 3600);
      return { user: result.user, accessToken: token };
    }
    if (cachedAccessToken && !isTokenExpired()) {
      return { user: result.user, accessToken: cachedAccessToken };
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
    persistToken(gsiResult.accessToken, 3600);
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

export const googleSignOut = async (): Promise<void> => {
  const token = cachedAccessToken;
  persistToken(null);
  try {
    await signOut(auth);
  } catch (err) {
    console.warn('Firebase signOut error:', err);
  }

  if (token) {
    try {
      await fetch(
        'https://oauth2.googleapis.com/revoke?token=' + encodeURIComponent(token),
        { method: 'POST', mode: 'no-cors' }
      );
    } catch {
      // Ignore revocation network failures
    }
  }
};

export const getAccessToken = async (): Promise<string | null> => {
  return cachedAccessToken;
};

export const setCachedAccessToken = (token: string | null, expiresInSeconds?: number) => {
  persistToken(token, expiresInSeconds);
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
    return cachedAccessToken;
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
    return res.accessToken;
  } catch {
    return null;
  }
};

export const getFirebaseIdToken = async (): Promise<string | null> => {
  const user = auth.currentUser;
  if (!user) return null;
  try {
    return await user.getIdToken();
  } catch {
    return null;
  }
};
