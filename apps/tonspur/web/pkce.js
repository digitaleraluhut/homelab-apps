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

export class AuthError extends Error {
  constructor(message) {
    super(message);
    this.name = 'AuthError';
  }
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

export function loadSession() {
  try {
    const raw = sessionStorage.getItem(SESSION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed.accessToken !== 'string') return null;
    return parsed;
  } catch {
    return null;
  }
}

function saveSession(session) {
  sessionStorage.setItem(SESSION_KEY, JSON.stringify(session));
}

export function clearSession() {
  for (const store of [sessionStorage, localStorage]) {
    try {
      store.removeItem(SESSION_KEY);
      store.removeItem(VERIFIER_KEY);
      store.removeItem(STATE_KEY);
    } catch {
      // ignore storage errors
    }
  }
}

export async function startLogin(config) {
  if (!config.clientId || config.clientId.startsWith('<')) {
    throw new AuthError('Spotify Client ID is not configured yet (tonspur:spotifyClientId).');
  }
  const verifier = randomString(64);
  const state = randomString(32);
  const challenge = await sha256Base64Url(verifier);

  sessionStorage.setItem(VERIFIER_KEY, verifier);
  sessionStorage.setItem(STATE_KEY, state);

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
  const error = searchParams.get('error');
  const code = searchParams.get('code');
  const state = searchParams.get('state');

  const expectedState = sessionStorage.getItem(STATE_KEY);
  const verifier = sessionStorage.getItem(VERIFIER_KEY);
  sessionStorage.removeItem(STATE_KEY);
  sessionStorage.removeItem(VERIFIER_KEY);

  window.history.replaceState({}, '', '/');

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

let inFlightRefresh = null;

export async function refreshAccessToken(config) {
  if (inFlightRefresh) return inFlightRefresh;

  inFlightRefresh = (async () => {
    const current = loadSession();
    if (!current || !current.refreshToken) {
      clearSession();
      throw new AuthError('Your session has expired. Please sign in with Spotify again.');
    }

    const body = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: current.refreshToken,
      client_id: config.clientId,
    });

    const tokenUrl = `${config.accountsBase.replace(/\/$/, '')}/api/token`;
    const res = await fetch(tokenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
    });

    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.access_token) {
      clearSession();
      throw new AuthError('Your Spotify session expired and could not be refreshed. Please sign in again.');
    }

    const updated = {
      accessToken: data.access_token,
      refreshToken: data.refresh_token || current.refreshToken,
      expiresAt: Date.now() + Number(data.expires_in || 3600) * 1000,
      scope: data.scope || current.scope,
    };
    saveSession(updated);
    return updated;
  })();

  try {
    return await inFlightRefresh;
  } finally {
    inFlightRefresh = null;
  }
}

export async function getValidAccessToken(config) {
  const session = loadSession();
  if (!session) return null;
  if (Date.now() >= session.expiresAt - 60_000) {
    const refreshed = await refreshAccessToken(config);
    return refreshed.accessToken;
  }
  return session.accessToken;
}
