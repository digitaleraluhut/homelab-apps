import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  AuthError,
  SCOPES,
  TransientAuthError,
  clearSession,
  getValidAccessToken,
  handleCallback,
  loadSession,
  refreshAccessToken,
  startLogin,
  // @ts-expect-error Plain browser ES modules without .d.ts declarations
} from '../web/pkce.js';
import {
  getMe,
  getSavedTracks,
  // @ts-expect-error Plain browser ES modules without .d.ts declarations
} from '../web/spotify.js';

const TEST_CONFIG = {
  clientId: 'client-123',
  redirectUri: 'https://tonspur.example.org/callback',
  accountsBase: 'https://accounts.spotify.com',
  apiBase: 'https://api.spotify.com/v1',
  sdkUrl: 'https://sdk.scdn.co/spotify-player.js',
};

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.has(key) ? store.get(key)! : null;
    },
    key(index: number) {
      return [...store.keys()][index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, String(value));
    },
  };
}

function createFakeEventTarget() {
  const listeners = new Map<string, Set<(event: any) => void>>();
  return {
    addEventListener(type: string, cb: (event: any) => void) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(cb);
    },
    removeEventListener(type: string, cb: (event: any) => void) {
      listeners.get(type)?.delete(cb);
    },
    dispatchEvent(event: { type: string; persisted?: boolean }) {
      for (const cb of listeners.get(event.type) || []) {
        cb(event);
      }
      return true;
    },
  };
}

function seedSession(
  storage: Storage,
  overrides: Partial<{
    accessToken: string;
    refreshToken: string;
    expiresAt: number;
    scope: string;
  }> = {},
) {
  const session = {
    accessToken: 'access-1',
    refreshToken: 'refresh-1',
    expiresAt: Date.now() + 3_600_000,
    scope: SCOPES,
    ...overrides,
  };
  storage.setItem('tonspur_session', JSON.stringify(session));
  return session;
}

describe('PKCE session persistence, refresh resilience, and 401 handling', () => {
  let localStorageMock: Storage;
  let sessionStorageMock: Storage;
  let fetchMock: ReturnType<typeof vi.fn>;
  let docTarget: ReturnType<typeof createFakeEventTarget> & { visibilityState: string };
  let winTarget: ReturnType<typeof createFakeEventTarget> & {
    location: { assign: ReturnType<typeof vi.fn> };
    history: { replaceState: ReturnType<typeof vi.fn> };
  };

  beforeEach(() => {
    localStorageMock = createMemoryStorage();
    sessionStorageMock = createMemoryStorage();
    fetchMock = vi.fn();
    docTarget = Object.assign(createFakeEventTarget(), { visibilityState: 'visible' });
    winTarget = Object.assign(createFakeEventTarget(), {
      location: { assign: vi.fn() },
      history: { replaceState: vi.fn() },
    });

    vi.stubGlobal('localStorage', localStorageMock);
    vi.stubGlobal('sessionStorage', sessionStorageMock);
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('document', docTarget);
    vi.stubGlobal('window', winTarget);
    clearSession();
  });

  afterEach(() => {
    clearSession();
    vi.unstubAllGlobals();
  });

  it('persists session and PKCE verifier/state in localStorage across PWA restarts (empty sessionStorage)', async () => {
    await startLogin(TEST_CONFIG);
    expect(winTarget.location.assign).toHaveBeenCalledTimes(1);
    const authorizeUrl = new URL(winTarget.location.assign.mock.calls[0][0]);
    const state = authorizeUrl.searchParams.get('state')!;
    expect(state).toBeTruthy();

    // PKCE state & verifier live in localStorage, not sessionStorage.
    expect(localStorageMock.getItem('tonspur_pkce_state')).toBe(state);
    expect(localStorageMock.getItem('tonspur_pkce_verifier')).toBeTruthy();
    expect(sessionStorageMock.getItem('tonspur_pkce_state')).toBeNull();

    // Simulate iOS PWA restart/new browsing context wiping sessionStorage before callback.
    sessionStorageMock.clear();

    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          access_token: 'access-fresh',
          refresh_token: 'refresh-fresh',
          expires_in: 3600,
          scope: SCOPES,
        }),
        { status: 200 },
      ),
    );

    const session = await handleCallback(
      TEST_CONFIG,
      new URLSearchParams({ code: 'auth-code-1', state }),
    );
    expect(session.accessToken).toBe('access-fresh');
    expect(session.refreshToken).toBe('refresh-fresh');

    // Temporary PKCE keys are cleaned up; session stays in localStorage.
    expect(localStorageMock.getItem('tonspur_pkce_state')).toBeNull();
    expect(localStorageMock.getItem('tonspur_pkce_verifier')).toBeNull();
    expect(localStorageMock.getItem('tonspur_session')).toBeTruthy();
    expect(sessionStorageMock.getItem('tonspur_session')).toBeNull();

    // Simulate closing and restarting the PWA (fresh sessionStorage).
    sessionStorageMock.clear();
    expect(loadSession()).toMatchObject({
      accessToken: 'access-fresh',
      refreshToken: 'refresh-fresh',
    });
  });

  it('migrates legacy sessionStorage sessions to localStorage on load', () => {
    seedSession(sessionStorageMock, { accessToken: 'legacy-access', refreshToken: 'legacy-refresh' });
    expect(localStorageMock.getItem('tonspur_session')).toBeNull();

    const loaded = loadSession();
    expect(loaded).toMatchObject({ accessToken: 'legacy-access', refreshToken: 'legacy-refresh' });
    expect(localStorageMock.getItem('tonspur_session')).toBeTruthy();
    expect(sessionStorageMock.getItem('tonspur_session')).toBeNull();
  });

  it('keeps the session on network errors, 429, and 5xx during refresh and succeeds on retry', async () => {
    seedSession(localStorageMock, { expiresAt: Date.now() - 10_000 });

    // 1. Network failure (offline on wake-up).
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await expect(getValidAccessToken(TEST_CONFIG)).rejects.toBeInstanceOf(TransientAuthError);
    expect(loadSession()).toMatchObject({ accessToken: 'access-1', refreshToken: 'refresh-1' });

    // 2. 429 Too Many Requests.
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'rate_limited' }), { status: 429 }),
    );
    await expect(getValidAccessToken(TEST_CONFIG)).rejects.toBeInstanceOf(TransientAuthError);
    expect(loadSession()).toMatchObject({ accessToken: 'access-1', refreshToken: 'refresh-1' });

    // 3. 503 Service Unavailable.
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'server_error' }), { status: 503 }),
    );
    await expect(getValidAccessToken(TEST_CONFIG)).rejects.toBeInstanceOf(TransientAuthError);
    expect(loadSession()).toMatchObject({ accessToken: 'access-1', refreshToken: 'refresh-1' });

    // 4. Subsequent attempt once back online succeeds and rotates tokens.
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          access_token: 'access-2',
          refresh_token: 'refresh-2',
          expires_in: 3600,
        }),
        { status: 200 },
      ),
    );
    const token = await getValidAccessToken(TEST_CONFIG);
    expect(token).toBe('access-2');
    expect(loadSession()).toMatchObject({ accessToken: 'access-2', refreshToken: 'refresh-2' });
  });

  it('clears the session and throws AuthError on genuine invalid_grant', async () => {
    seedSession(localStorageMock, { expiresAt: Date.now() - 10_000 });

    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({ error: 'invalid_grant', error_description: 'Refresh token revoked' }),
        { status: 400 },
      ),
    );

    await expect(getValidAccessToken(TEST_CONFIG)).rejects.toBeInstanceOf(AuthError);
    expect(loadSession()).toBeNull();
    expect(localStorageMock.getItem('tonspur_session')).toBeNull();
    expect(sessionStorageMock.getItem('tonspur_session')).toBeNull();
  });

  it('clears both localStorage and sessionStorage on Sign out (clearSession)', () => {
    seedSession(localStorageMock);
    seedSession(sessionStorageMock);
    localStorageMock.setItem('tonspur_pkce_state', 's');
    localStorageMock.setItem('tonspur_pkce_verifier', 'v');

    clearSession();

    expect(loadSession()).toBeNull();
    expect(localStorageMock.length).toBe(0);
    expect(sessionStorageMock.length).toBe(0);
  });

  it('does not resurrect a session if Sign out happens while a refresh is in flight', async () => {
    seedSession(localStorageMock, { expiresAt: Date.now() - 10_000 });

    let resolveFetch!: (res: Response) => void;
    fetchMock.mockReturnValueOnce(
      new Promise<Response>((resolve) => {
        resolveFetch = resolve;
      }),
    );

    const pending = refreshAccessToken(TEST_CONFIG);
    clearSession();

    resolveFetch(
      new Response(
        JSON.stringify({ access_token: 'access-zombie', refresh_token: 'refresh-zombie', expires_in: 3600 }),
        { status: 200 },
      ),
    );

    await expect(pending).rejects.toBeInstanceOf(AuthError);
    expect(loadSession()).toBeNull();
  });

  it('preserves a newer rotated refresh token if another context rotated it before invalid_grant arrived', async () => {
    seedSession(localStorageMock, {
      accessToken: 'access-old',
      refreshToken: 'refresh-old',
      expiresAt: Date.now() - 10_000,
    });

    fetchMock.mockImplementationOnce(async () => {
      // Simulate another tab rotating and persisting a fresh session while our request was in flight.
      seedSession(localStorageMock, {
        accessToken: 'access-from-other-tab',
        refreshToken: 'refresh-from-other-tab',
        expiresAt: Date.now() + 3_600_000,
      });
      return new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 });
    });

    const result = await refreshAccessToken(TEST_CONFIG);
    expect(result.accessToken).toBe('access-from-other-tab');
    expect(loadSession()).toMatchObject({
      accessToken: 'access-from-other-tab',
      refreshToken: 'refresh-from-other-tab',
    });
  });

  it('coalesces parallel and staggered 401 responses in spotify.js into a single token refresh', async () => {
    seedSession(localStorageMock, {
      accessToken: 'access-stale',
      refreshToken: 'refresh-1',
      expiresAt: Date.now() + 3_600_000,
    });

    let tokenRefreshCalls = 0;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/api/token')) {
        tokenRefreshCalls += 1;
        return new Response(
          JSON.stringify({
            access_token: 'access-rotated',
            refresh_token: 'refresh-2',
            expires_in: 3600,
          }),
          { status: 200 },
        );
      }
      const auth = (init?.headers as Record<string, string>)?.Authorization;
      if (auth === 'Bearer access-stale') {
        return new Response(JSON.stringify({ error: { status: 401, message: 'Expired' } }), { status: 401 });
      }
      if (url.endsWith('/me')) {
        return new Response(JSON.stringify({ id: 'user-1', display_name: 'Test' }), { status: 200 });
      }
      return new Response(JSON.stringify({ items: [] }), { status: 200 });
    });

    const [me, tracks] = await Promise.all([getMe(TEST_CONFIG), getSavedTracks(TEST_CONFIG)]);
    expect(me).toMatchObject({ id: 'user-1' });
    expect(tracks).toEqual({ items: [] });
    expect(tokenRefreshCalls).toBe(1);
    expect(loadSession()).toMatchObject({ accessToken: 'access-rotated', refreshToken: 'refresh-2' });
  });

  it('keeps the session when Spotify API still returns 401 after a successful refresh', async () => {
    seedSession(localStorageMock, {
      accessToken: 'access-1',
      refreshToken: 'refresh-1',
      expiresAt: Date.now() + 3_600_000,
    });

    fetchMock
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: { status: 401, message: 'Expired' } }), { status: 401 }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ access_token: 'access-2', refresh_token: 'refresh-2', expires_in: 3600 }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: { status: 401, message: 'Temporary edge rejection' } }), {
          status: 401,
        }),
      );

    await expect(getMe(TEST_CONFIG)).rejects.toBeInstanceOf(TransientAuthError);
    expect(loadSession()).toMatchObject({ accessToken: 'access-2', refreshToken: 'refresh-2' });
  });

  it('proactively refreshes near-expiring tokens on visibilitychange and pageshow without clearing on offline', async () => {
    // First register config with an initially valid token.
    seedSession(localStorageMock, {
      accessToken: 'access-1',
      refreshToken: 'refresh-1',
      expiresAt: Date.now() + 3_600_000,
    });
    expect(await getValidAccessToken(TEST_CONFIG)).toBe('access-1');

    // Move expiry within the 5-minute resume window and simulate waking up offline.
    seedSession(localStorageMock, {
      accessToken: 'access-1',
      refreshToken: 'refresh-1',
      expiresAt: Date.now() + 120_000,
    });
    fetchMock.mockRejectedValueOnce(new TypeError('Offline'));
    docTarget.visibilityState = 'visible';
    docTarget.dispatchEvent({ type: 'visibilitychange' });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    // Wait for the rejected refresh microtasks/finally to settle before simulating reconnect.
    await new Promise((resolve) => setTimeout(resolve, 10));
    // Session must remain intact after failed wake-up refresh.
    expect(loadSession()).toMatchObject({ accessToken: 'access-1', refreshToken: 'refresh-1' });

    // Next pageshow once network is back refreshes cleanly.
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({ access_token: 'access-resumed', refresh_token: 'refresh-resumed', expires_in: 3600 }),
        { status: 200 },
      ),
    );
    winTarget.dispatchEvent({ type: 'pageshow', persisted: true });
    await vi.waitFor(() => expect(loadSession()?.accessToken).toBe('access-resumed'));
    expect(loadSession()).toMatchObject({
      accessToken: 'access-resumed',
      refreshToken: 'refresh-resumed',
    });

    // Online event also recovers an expired session once connectivity returns.
    seedSession(localStorageMock, {
      accessToken: 'access-resumed',
      refreshToken: 'refresh-resumed',
      expiresAt: Date.now() - 1_000,
    });
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({ access_token: 'access-online', refresh_token: 'refresh-online', expires_in: 3600 }),
        { status: 200 },
      ),
    );
    winTarget.dispatchEvent({ type: 'online' });
    await vi.waitFor(() => expect(loadSession()?.accessToken).toBe('access-online'));
    expect(loadSession()).toMatchObject({
      accessToken: 'access-online',
      refreshToken: 'refresh-online',
    });
  });
});
