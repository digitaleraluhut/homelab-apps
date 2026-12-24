// Spotify OAuth 2.0 Authorization Code Flow with PKCE (browser-only, no client secret).
// Reference: https://developer.spotify.com/documentation/web-api/tutorials/code-pkce-flow

export const SCOPES = [
  'streaming',
  'user-read-email',
  'user-read-private',
  'user-read-playback-state',
  'user-modify-playback-state',
  'user-read-currently-playing',
  'user-library-read',
  'user-read-playback-position',
  'playlist-read-private',
  'playlist-read-collaborative',
  'playlist-modify-private',
  'playlist-modify-public',
].join(' ');

const SESSION_KEY = 'tonspur_session';
const VERIFIER_KEY = 'tonspur_pkce_verifier';
const STATE_KEY = 'tonspur_pkce_state';
const REFRESH_LOCK_NAME = 'tonspur_token_refresh';
const EXPIRY_SKEW_MS = 60_000;
export const RESUME_REFRESH_BUFFER_MS = 5 * 60_000;

export class AuthError extends Error {
  constructor(message) {
    super(message);
    this.name = 'AuthError';
  }
}

export class TransientAuthError extends Error {
  constructor(message, { status = 0, retryable = true, cause } = {}) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = 'TransientAuthError';
    this.status = status;
    this.retryable = retryable;
  }
}

function getStorage(kind) {
  try {
    return (kind === 'local' ? globalThis.localStorage : globalThis.sessionStorage) || null;
  } catch {
    return null;
  }
}

function readStorageItem(kind, key) {
  try {
    return getStorage(kind)?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

function writeStorageItem(kind, key, value) {
  try {
    const store = getStorage(kind);
    if (!store) return false;
    store.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

function removeStorageItem(kind, key) {
  try {
    getStorage(kind)?.removeItem(key);
  } catch {
    // ignore storage errors
  }
}

function readPersistentOrSession(key) {
  const fromLocal = readStorageItem('local', key);
  if (fromLocal !== null) return fromLocal;
  return readStorageItem('session', key);
}

function writePersistentWithFallback(key, value) {
  if (writeStorageItem('local', key, value)) {
    removeStorageItem('session', key);
    return true;
  }
  return writeStorageItem('session', key, value);
}

function parseSession(raw) {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed.accessToken !== 'string' || !parsed.accessToken) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function isSessionExpiring(session, bufferMs = EXPIRY_SKEW_MS) {
  if (!session || typeof session.expiresAt !== 'number' || !Number.isFinite(session.expiresAt)) {
    return true;
  }
  return Date.now() >= session.expiresAt - bufferMs;
}

function randomString(length) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~';
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  let out = '';
  for (let i = 0; i < length; i += 1) {
    out += alphabet[bytes[i] % alphabet.length];
  }
  return out;
}

function base64UrlEncode(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

async function sha256Base64Url(input) {
  const data = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest('SHA-256', data);
  return base64UrlEncode(digest);
}

let inFlightRefresh = null;
let logoutGeneration = 0;
let lastAuthConfig = null;
let registeredDoc = null;
let registeredWin = null;

function maybeRefreshOnResume() {
  if (!lastAuthConfig) return;
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
  const session = loadSession();
  if (!session || !session.refreshToken) return;
  if (!isSessionExpiring(session, RESUME_REFRESH_BUFFER_MS)) return;
  refreshAccessToken(lastAuthConfig, {
    onlyIfExpiring: true,
    bufferMs: RESUME_REFRESH_BUFFER_MS,
  }).catch(() => {
    // Keep session on transient errors; invalid_grant already cleared storage.
  });
}

function handleVisibilityChange() {
  if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
    maybeRefreshOnResume();
  }
}

function handlePageShow() {
  maybeRefreshOnResume();
}

function handleOnline() {
  maybeRefreshOnResume();
}

export function registerSessionConfig(config) {
  if (config && typeof config === 'object' && config.accountsBase && config.clientId) {
    lastAuthConfig = config;
  }
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function' && registeredDoc !== document) {
    document.addEventListener('visibilitychange', handleVisibilityChange);
    registeredDoc = document;
  }
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function' && registeredWin !== window) {
    window.addEventListener('pageshow', handlePageShow);
    window.addEventListener('online', handleOnline);
    registeredWin = window;
  }
}

export function loadSession() {
  const fromLocal = parseSession(readStorageItem('local', SESSION_KEY));
  if (fromLocal) return fromLocal;

  // Migrate legacy sessionStorage sessions from earlier releases to localStorage.
  const fromSession = parseSession(readStorageItem('session', SESSION_KEY));
  if (fromSession) {
    if (writeStorageItem('local', SESSION_KEY, JSON.stringify(fromSession))) {
      removeStorageItem('session', SESSION_KEY);
    }
    return fromSession;
  }

  return null;
}

function saveSession(session) {
  writePersistentWithFallback(SESSION_KEY, JSON.stringify(session));
}

export function clearSession() {
  logoutGeneration += 1;
  inFlightRefresh = null;
  for (const kind of ['session', 'local']) {
    removeStorageItem(kind, SESSION_KEY);
    removeStorageItem(kind, VERIFIER_KEY);
    removeStorageItem(kind, STATE_KEY);
  }
}

export async function startLogin(config) {
  if (!config.clientId || config.clientId.startsWith('<')) {
    throw new AuthError('Spotify Client ID is not configured yet (tonspur:spotifyClientId).');
  }
  registerSessionConfig(config);
  const verifier = randomString(64);
  const state = randomString(32);
  const challenge = await sha256Base64Url(verifier);

  // Store PKCE verifier and state in localStorage so iOS Home-Screen PWA OAuth redirects
  // (which may open in a fresh browsing context or reload the WebView) survive the roundtrip.
  writePersistentWithFallback(VERIFIER_KEY, verifier);
  writePersistentWithFallback(STATE_KEY, state);

  const params = new URLSearchParams({
    response_type: 'code',
    client_id: config.clientId,
    scope: SCOPES,
    code_challenge_method: 'S256',
    code_challenge: challenge,
    redirect_uri: config.redirectUri,
    state,
  });

  const authorizeUrl = `${config.accountsBase.replace(/\/$/, '')}/authorize?${params.toString()}`;
  window.location.assign(authorizeUrl);
}

export async function handleCallback(config, searchParams) {
  registerSessionConfig(config);
  const error = searchParams.get('error');
  const code = searchParams.get('code');
  const state = searchParams.get('state');

  const expectedState = readPersistentOrSession(STATE_KEY);
  const verifier = readPersistentOrSession(VERIFIER_KEY);
  for (const kind of ['local', 'session']) {
    removeStorageItem(kind, STATE_KEY);
    removeStorageItem(kind, VERIFIER_KEY);
  }

  if (typeof window !== 'undefined' && typeof window.history?.replaceState === 'function') {
    window.history.replaceState({}, '', '/');
  }

  if (error) {
    throw new AuthError(`Spotify sign-in was cancelled or denied (${error}).`);
  }
  if (!code) {
    throw new AuthError('Spotify callback is missing the authorization code.');
  }
  if (!state || !expectedState || state !== expectedState) {
    throw new AuthError('OAuth state mismatch. Please try signing in again.');
  }
  if (!verifier) {
    throw new AuthError('Missing PKCE verifier in browser session. Please sign in again.');
  }

  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    redirect_uri: config.redirectUri,
    client_id: config.clientId,
    code_verifier: verifier,
  });

  const tokenUrl = `${config.accountsBase.replace(/\/$/, '')}/api/token`;
  const res = await fetch(tokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) {
    throw new AuthError(
      `Token exchange failed (${res.status}): ${data.error_description || data.error || 'unknown error'}.`,
    );
  }

  const session = {
    accessToken: data.access_token,
    refreshToken: data.refresh_token || '',
    expiresAt: Date.now() + Number(data.expires_in || 3600) * 1000,
    scope: data.scope || SCOPES,
  };
  saveSession(session);
  return session;
}

async function withRefreshLock(fn) {
  const locks = typeof navigator !== 'undefined' ? navigator?.locks : null;
  if (locks && typeof locks.request === 'function') {
    return locks.request(REFRESH_LOCK_NAME, () => fn());
  }
  return fn();
}

async function runRefresh(config, options = {}) {
  const { failedToken = null, onlyIfExpiring = false, bufferMs = EXPIRY_SKEW_MS } = options;
  const initialSession = loadSession();
  const initialAccessToken = initialSession?.accessToken || null;

  return withRefreshLock(async () => {
    const current = loadSession();
    if (!current) {
      throw new AuthError('Your session has expired. Please sign in with Spotify again.');
    }

    const fresh = !isSessionExpiring(current, bufferMs);

    // If another request or tab already rotated the token while we were waiting, reuse it
    // instead of sending the old rotating refresh token again.
    if (failedToken && current.accessToken !== failedToken && fresh) {
      return current;
    }
    if (onlyIfExpiring && fresh) {
      return current;
    }
    if (initialAccessToken && current.accessToken !== initialAccessToken && fresh) {
      return current;
    }

    if (!current.refreshToken) {
      clearSession();
      throw new AuthError('Your session has expired. Please sign in with Spotify again.');
    }

    const usedRefreshToken = current.refreshToken;
    const startLogoutGen = logoutGeneration;

    const body = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: usedRefreshToken,
      client_id: config.clientId,
    });

    const tokenUrl = `${config.accountsBase.replace(/\/$/, '')}/api/token`;
    let res;
    try {
      res = await fetch(tokenUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body,
      });
    } catch (err) {
      throw new TransientAuthError(
        'Could not reach Spotify to refresh your session. Your login is kept and will retry automatically.',
        { status: 0, retryable: true, cause: err },
      );
    }

    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const oauthError = typeof data?.error === 'string' ? data.error : '';
      if (oauthError === 'invalid_grant') {
        const latest = loadSession();
        if (latest && latest.refreshToken && latest.refreshToken !== usedRefreshToken) {
          // Another context rotated and persisted a newer refresh token; never wipe it.
          if (!isSessionExpiring(latest, EXPIRY_SKEW_MS) && (!failedToken || latest.accessToken !== failedToken)) {
            return latest;
          }
          throw new TransientAuthError('Session token was refreshed concurrently. Please retry.', {
            status: res.status,
            retryable: true,
          });
        }
        clearSession();
        throw new AuthError('Your Spotify session expired and could not be refreshed. Please sign in again.');
      }

      throw new TransientAuthError(
        `Temporary error refreshing Spotify session (${res.status}). Your login is kept and will retry.`,
        { status: res.status, retryable: true },
      );
    }

    if (!data?.access_token) {
      throw new TransientAuthError(
        'Unexpected response while refreshing Spotify session. Your login is kept and will retry.',
        { status: res.status, retryable: true },
      );
    }

    // Do not resurrect a session if the user explicitly signed out while the refresh was in flight.
    if (logoutGeneration !== startLogoutGen || !loadSession()) {
      throw new AuthError('Signed out.');
    }

    const updated = {
      accessToken: data.access_token,
      refreshToken: data.refresh_token || current.refreshToken,
      expiresAt: Date.now() + Number(data.expires_in || 3600) * 1000,
      scope: data.scope || current.scope,
    };
    saveSession(updated);
    return updated;
  });
}

export async function refreshAccessToken(config, options = {}) {
  registerSessionConfig(config);
  if (inFlightRefresh) {
    const result = await inFlightRefresh;
    if (!options.failedToken || result.accessToken !== options.failedToken) {
      return result;
    }
  }

  const promise = runRefresh(config, options);
  inFlightRefresh = promise;
  try {
    return await promise;
  } finally {
    if (inFlightRefresh === promise) {
      inFlightRefresh = null;
    }
  }
}

export async function getValidAccessToken(config) {
  registerSessionConfig(config);
  const session = loadSession();
  if (!session) return null;
  if (isSessionExpiring(session, EXPIRY_SKEW_MS)) {
    const refreshed = await refreshAccessToken(config, {
      onlyIfExpiring: true,
      bufferMs: EXPIRY_SKEW_MS,
    });
    return refreshed.accessToken;
  }
  return session.accessToken;
}
