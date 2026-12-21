import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Unit tests for playlist Web API calls (with mocked fetch) and playlist helpers.
// Imported directly from apps/tonspur/web ES modules.
// @ts-expect-error Plain browser ES modules without .d.ts declarations
import { SCOPES } from '../web/pkce.js';
// @ts-expect-error Plain browser ES modules without .d.ts declarations
import { hasPlaylistWriteScopes, isAddableTrack, isEditablePlaylist } from '../web/playlists.js';
import {
  SpotifyApiError,
  addItemsToPlaylist,
  createPlaylist,
  deletePlaylist,
  removePlaylistItems,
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

describe('playlist OAuth scopes and ownership helpers', () => {
  it('requests playlist-modify-private and playlist-modify-public in PKCE SCOPES', () => {
    const scopeList = String(SCOPES).split(' ');
    expect(scopeList).toContain('playlist-modify-private');
    expect(scopeList).toContain('playlist-modify-public');
  });

  it('detects whether a session has the required playlist write scopes', () => {
    expect(hasPlaylistWriteScopes(null)).toBe(false);
    expect(hasPlaylistWriteScopes({ accessToken: 't', scope: 'streaming playlist-read-private' })).toBe(false);
    expect(hasPlaylistWriteScopes({ accessToken: 't', scope: 'playlist-modify-private' })).toBe(false);
    expect(
      hasPlaylistWriteScopes({
        accessToken: 't',
        scope: 'streaming playlist-modify-private playlist-modify-public',
      }),
    ).toBe(true);
  });

  it('treats owned and collaborative playlists as editable, and foreign playlists as read-only', () => {
    const me = { id: 'user-1' };
    expect(isEditablePlaylist({ owner: { id: 'user-1' }, collaborative: false }, me)).toBe(true);
    expect(isEditablePlaylist({ owner: { id: 'someone-else' }, collaborative: true }, me)).toBe(true);
    expect(isEditablePlaylist({ owner: { id: 'someone-else' }, collaborative: false }, me)).toBe(false);
    expect(isEditablePlaylist({ owner: { id: 'user-1' }, collaborative: false }, null)).toBe(false);
    expect(isEditablePlaylist(null, me)).toBe(false);
  });

  it('allows only non-local Spotify music tracks in isAddableTrack', () => {
    expect(isAddableTrack({ uri: 'spotify:track:t1', type: 'track', name: 'Song' })).toBe(true);
    expect(isAddableTrack({ uri: 'spotify:track:t1' })).toBe(true);
    expect(isAddableTrack({ uri: 'spotify:track:t1', type: 'track', is_local: true })).toBe(false);
    expect(isAddableTrack({ uri: 'spotify:episode:ep1', type: 'episode', media_type: 'audio' })).toBe(false);
    expect(isAddableTrack({ uri: 'spotify:episode:ep1' })).toBe(false);
    expect(isAddableTrack({ uri: 'spotify:local:a:b:c:120', type: 'track' })).toBe(false);
    expect(isAddableTrack({ type: 'track', name: 'No URI' })).toBe(false);
    expect(isAddableTrack(null)).toBe(false);
  });
});

describe('Spotify Web API playlist endpoints (mocked fetch)', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    const sessionStorageMock = createMemoryStorage();
    sessionStorageMock.setItem(
      'tonspur_session',
      JSON.stringify({
        accessToken: 'tok-abc',
        refreshToken: 'ref-xyz',
        expiresAt: Date.now() + 3_600_000,
        scope: SCOPES,
      }),
    );
    vi.stubGlobal('sessionStorage', sessionStorageMock);
    vi.stubGlobal('localStorage', createMemoryStorage());

    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('creates a private playlist by default via POST /v1/me/playlists', async () => {
    const created = { id: 'pl-1', uri: 'spotify:playlist:pl-1', name: 'Focus', public: false };
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify(created), { status: 201, headers: { 'Content-Type': 'application/json' } }),
    );

    const res = await createPlaylist(TEST_CONFIG, { name: 'Focus' });
    expect(res).toEqual(created);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.spotify.com/v1/me/playlists');
    expect(init.method).toBe('POST');
    expect(init.headers.Authorization).toBe('Bearer tok-abc');
    expect(init.headers['Content-Type']).toBe('application/json');
    expect(JSON.parse(init.body)).toEqual({ name: 'Focus', public: false });
  });

  it('creates a public playlist with optional description via POST /v1/me/playlists', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ id: 'pl-2', name: 'Roadtrip', public: true }), { status: 201 }),
    );

    await createPlaylist(TEST_CONFIG, { name: 'Roadtrip', isPublic: true, description: 'Summer' });

    const [, init] = fetchMock.mock.calls[0];
    expect(JSON.parse(init.body)).toEqual({ name: 'Roadtrip', public: true, description: 'Summer' });
  });

  it('adds items via POST /v1/playlists/{id}/items with uris array', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ snapshot_id: 'snap-2' }), { status: 201 }),
    );

    const res = await addItemsToPlaylist(TEST_CONFIG, 'pl-1', ['spotify:track:t1']);
    expect(res).toEqual({ snapshot_id: 'snap-2' });

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.spotify.com/v1/playlists/pl-1/items');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual({ uris: ['spotify:track:t1'] });
  });

  it('removes items via DELETE /v1/playlists/{id}/items with items array and snapshot_id', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ snapshot_id: 'snap-3' }), { status: 200 }),
    );

    const res = await removePlaylistItems(TEST_CONFIG, 'pl-1', ['spotify:track:t1'], 'snap-2');
    expect(res).toEqual({ snapshot_id: 'snap-3' });

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.spotify.com/v1/playlists/pl-1/items');
    expect(init.method).toBe('DELETE');
    expect(JSON.parse(init.body)).toEqual({
      items: [{ uri: 'spotify:track:t1' }],
      snapshot_id: 'snap-2',
    });
  });

  it('omits snapshot_id from DELETE /v1/playlists/{id}/items when none is passed', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ snapshot_id: 'snap-4' }), { status: 200 }),
    );

    await removePlaylistItems(TEST_CONFIG, 'pl-1', ['spotify:track:t1']);

    const [, init] = fetchMock.mock.calls[0];
    expect(JSON.parse(init.body)).toEqual({
      items: [{ uri: 'spotify:track:t1' }],
    });
  });

  it('deletes (unfollows) a playlist via DELETE /v1/me/library?uris=spotify:playlist:{id}', async () => {
    fetchMock.mockResolvedValueOnce(new Response('', { status: 200 }));

    const res = await deletePlaylist(TEST_CONFIG, 'pl-1');
    expect(res).toBeNull();

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.spotify.com/v1/me/library?uris=spotify%3Aplaylist%3Apl-1');
    expect(init.method).toBe('DELETE');
    expect(init.headers.Authorization).toBe('Bearer tok-abc');

    // Also accepts full URI without double-prefixing.
    fetchMock.mockResolvedValueOnce(new Response('', { status: 200 }));
    await deletePlaylist(TEST_CONFIG, 'spotify:playlist:pl-2');
    expect(fetchMock.mock.calls[1][0]).toBe(
      'https://api.spotify.com/v1/me/library?uris=spotify%3Aplaylist%3Apl-2',
    );
  });

  it('surfaces 403 Forbidden as SpotifyApiError(403)', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: { status: 403, message: 'Insufficient client scope' } }), {
        status: 403,
      }),
    );

    await expect(createPlaylist(TEST_CONFIG, { name: 'Blocked' })).rejects.toMatchObject({
      name: 'SpotifyApiError',
      status: 403,
    });
  });
});
