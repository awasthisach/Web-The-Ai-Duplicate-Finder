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
  'https://www.googleapis.com/auth/drive.readonly',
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

export const requestGsiToken = async (
  clientId: string
): Promise<{ user: Partial<User>; accessToken: string }> => {
  return new Promise((resolve, reject) => {
    if (typeof window === 'undefined') {
      reject(new Error('Window is not defined'));
      return;
    }

    const google = (window as any).google;
    if (!google?.accounts?.oauth2) {
      reject(new Error('Google Identity Services library is not loaded.'));
      return;
    }

    try {
      const tokenClient = google.accounts.oauth2.initTokenClient({
        client_id: clientId,
        scope: SCOPES.join(' '),
        callback: async (tokenResponse: any) => {
          if (tokenResponse.error) {
            reject(
              new Error(
                tokenResponse.error_description ||
                  tokenResponse.error ||
                  'OAuth token request failed'
              )
            );
            return;
          }
          const accessToken = tokenResponse.access_token;
          if (!accessToken) {
            reject(new Error('No access token received from Google'));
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
              resolve({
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

          resolve({
            user: {
              displayName: 'Google Drive User',
              email: '',
              photoURL: '',
            } as any,
            accessToken,
          });
        },
      });

      tokenClient.requestAccessToken({ prompt: '' });
    } catch (err: any) {
      reject(err);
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

export const googleSignIn = async (): Promise<{
  user: any;
  accessToken: string;
} | null> => {
  isSigningIn = true;
  let primaryError: any = null;

  // Attempt standard Firebase signInWithPopup first
  try {
    const result = await signInWithPopup(auth, provider);
    const credential = GoogleAuthProvider.credentialFromResult(result);
    const token = credential?.accessToken;
    if (token) {
      persistToken(token, 3600);
      return { user: result.user, accessToken: token };
    }
    // If credential didn't contain access token, try GSI or cached
    if (cachedAccessToken) {
      return { user: result.user, accessToken: cachedAccessToken };
    }
  } catch (error: any) {
    primaryError = error;
    console.warn('Firebase popup sign-in encountered error:', error?.message || error);
  }

  // Fallback to Google Identity Services Token Client if configured
  if (
    typeof window !== 'undefined' &&
    (window as any).google?.accounts?.oauth2 &&
    (firebaseConfig as any).oAuthClientId
  ) {
    try {
      const gsiResult = await requestGsiToken((firebaseConfig as any).oAuthClientId);
      persistToken(gsiResult.accessToken, 3600);
      return gsiResult;
    } catch (gsiErr: any) {
      const isCancelled =
        gsiErr?.message?.includes('user_cancel') ||
        gsiErr?.message?.includes('closed') ||
        gsiErr?.error === 'access_denied';

      if (isCancelled) {
        return null;
      }
      console.warn('GSI fallback token request failed:', gsiErr);
    }
  }

  if (primaryError) {
    // If popup was blocked or closed, try redirect
    const isPopupError =
      primaryError?.code === 'auth/popup-closed-by-user' ||
      primaryError?.code === 'auth/popup-blocked' ||
      primaryError?.code === 'auth/cancelled-popup-request';

    if (isPopupError) {
      try {
        await signInWithRedirect(auth, provider);
        return new Promise(() => {});
      } catch (redirectErr) {
        console.warn('Redirect sign-in error:', redirectErr);
      }
    }
    throw primaryError;
  }

  throw new Error('Google Sign-In could not be completed.');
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

export const ensureValidToken = async (clientId?: string): Promise<string | null> => {
  if (cachedAccessToken && !isTokenExpired()) {
    return cachedAccessToken;
  }
  const cid = clientId || (firebaseConfig as any).oAuthClientId;
  if (!cid || typeof window === 'undefined') {
    return cachedAccessToken;
  }
  const google = (window as any).google;
  if (!google?.accounts?.oauth2) {
    return cachedAccessToken;
  }
  try {
    const res = await requestGsiToken(cid);
    return res.accessToken;
  } catch {
    return cachedAccessToken;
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
