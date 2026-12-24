import { createHash } from 'node:crypto';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';

export interface PlayRecord {
  deviceId: string | null;
  body: Record<string, unknown>;
  token: string;
}

export interface SearchRecord {
  q: string | null;
  type: string | null;
  limit: number | null;
}

export interface ArtistAlbumsRecord {
  artistId: string;
  includeGroups: string | null;
  limit: number | null;
  offset: number | null;
}

export interface TokenExchangeRecord {
  grantType: string;
  verifierVerified: boolean;
}

export interface PlaylistMutationRecord {
  action: 'create' | 'delete' | 'add' | 'remove';
  playlistId?: string;
  uris?: string[];
  snapshotId?: string;
  body?: Record<string, unknown>;
}

export type FakeRefreshFailure =
  | null
  | 'network_drop'
  | 'invalid_grant'
  | { status: number; body?: unknown };

export interface FakeExternalDevice {
  id: string;
  name: string;
  is_active: boolean;
  type?: string;
}

export interface FakeSpotifyServer {
  baseUrl: string;
  accountsBase: string;
  apiBase: string;
  sdkUrl: string;
  playRequests: PlayRecord[];
  transferRequests: Array<{ device_ids: string[]; play: boolean }>;
  nextRequests: Array<{ deviceId: string | null }>;
  previousRequests: Array<{ deviceId: string | null }>;
  deviceListRequests: number;
  playbackStateRequests: number;
  searchRequests: SearchRecord[];
  artistRequests: string[];
  artistAlbumsRequests: ArtistAlbumsRecord[];
  tokenExchanges: TokenExchangeRecord[];
  playlistMutations: PlaylistMutationRecord[];
  refreshCount: number;
  forceNextUnauthorized: boolean;
  forceNextPlaylistForbidden: boolean;
  forceNextPlayError: { status: number; message: string; reason?: string } | null;
  nextRefreshFailure: FakeRefreshFailure;
  expiredDeviceIds: Set<string>;
  alwaysDeviceNotFound: boolean;
  externalActiveDevice: FakeExternalDevice | null;
  serverPlaybackState: Record<string, unknown> | null;
  revokeAccessToken(token: string): void;
  reset(): void;
  close(): Promise<void>;
}

interface PendingCode {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  scope: string;
}

function sha256Base64Url(input: string): string {
  return createHash('sha256')
    .update(input)
    .digest('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
  });
  res.end(payload);
}

const FAKE_SDK_SCRIPT = `(() => {
  let deviceSeq = 1;
  const players = (window.__fakeSpotifyPlayers = []);
  const log = (window.__fakeSpotifySdkLog = {
    instancesCreated: 0,
    connects: 0,
    disconnects: 0,
    activates: 0,
    activateCalls: [],
    pauses: 0,
    resumes: 0,
    toggles: 0,
    nexts: 0,
    previouses: 0,
    seeks: [],
    volumes: [],
    tokens: [],
    playerOptions: null,
  });

  class FakePlayer {
    constructor(options) {
      this.options = options;
      this.instanceIndex = ++log.instancesCreated;
      this.deviceId = null;
      this.lastToken = null;
      this.activated = false;
      this.disconnected = false;
      log.playerOptions = {
        name: options?.name,
        volume: options?.volume,
        enableMediaSession: options?.enableMediaSession,
      };
      this._listeners = new Map();
      this._state = null;
      players.push(this);
      window.__fakeSpotifyPlayer = this;
    }

    addListener(event, cb) {
      if (!this._listeners.has(event)) this._listeners.set(event, new Set());
      this._listeners.get(event).add(cb);
      return true;
    }

    on(event, cb) {
      return this.addListener(event, cb);
    }

    removeListener(event, cb) {
      this._listeners.get(event)?.delete(cb);
      return true;
    }

    listenerCount() {
      let count = 0;
      for (const set of this._listeners.values()) count += set.size;
      return count;
    }

    emit(event, payload) {
      if (event === 'player_state_changed') this._state = payload;
      for (const cb of [...(this._listeners.get(event) || [])]) {
        cb(payload);
      }
    }

    async connect() {
      log.connects += 1;
      const behavior = window.__fakeSpotifySdkBehavior || {};
      if (behavior.failConnect) {
        return false;
      }
      await new Promise((resolve) => {
        if (typeof this.options?.getOAuthToken === 'function') {
          this.options.getOAuthToken((token) => {
            this.lastToken = token;
            log.tokens.push({ instanceIndex: this.instanceIndex, token });
            resolve();
          });
        } else {
          resolve();
        }
      });
      if (behavior.emitAuthErrorOnConnect && !this.disconnected) {
        setTimeout(() => {
          if (this.disconnected) return;
          this.emit('authentication_error', { message: behavior.emitAuthErrorOnConnect });
        }, 0);
        return true;
      }
      if (behavior.neverEmitReady || this.disconnected) {
        return true;
      }
      const nextDeviceId = 'fake-device-' + deviceSeq++;
      setTimeout(() => {
        if (this.disconnected) return;
        this.deviceId = nextDeviceId;
        this.emit('ready', { device_id: nextDeviceId });
        if (behavior.emitAfterReady && !this.disconnected) {
          const { event, payload } = behavior.emitAfterReady;
          setTimeout(() => {
            if (this.disconnected) return;
            this.emit(event, payload);
          }, 0);
        }
      }, 0);
      return true;
    }

    requestTokenRefresh() {
      return new Promise((resolve) => {
        if (typeof this.options?.getOAuthToken === 'function') {
          this.options.getOAuthToken((token) => {
            this.lastToken = token;
            log.tokens.push({ instanceIndex: this.instanceIndex, token });
            resolve(token);
          });
        } else {
          resolve(null);
        }
      });
    }

    disconnect() {
      this.disconnected = true;
      log.disconnects += 1;
    }

    async activateElement() {
      this.activated = true;
      log.activates += 1;
      log.activateCalls.push({ instanceIndex: this.instanceIndex, deviceId: this.deviceId });
    }

    async pause() {
      log.pauses += 1;
    }

    async resume() {
      log.resumes += 1;
    }

    async togglePlay() {
      log.toggles += 1;
    }

    async nextTrack() {
      log.nexts += 1;
    }

    async previousTrack() {
      log.previouses += 1;
    }

    async seek(pos) {
      // Deliberately emit NO player_state_changed event here: the real Spotify Web Playback SDK
      // (especially on iOS Safari) does not reliably emit an event after seek().
      log.seeks.push(pos);
    }

    async setVolume(vol) {
      log.volumes.push(vol);
    }

    async getCurrentState() {
      return this._state;
    }
  }

  window.Spotify = { Player: FakePlayer };
  if (typeof window.onSpotifyWebPlaybackSDKReady === 'function') {
    window.onSpotifyWebPlaybackSDKReady();
  }
})();
`;

const ART_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="640" viewBox="0 0 640 640">' +
  '<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">' +
  '<stop offset="0%" stop-color="#1db954"/><stop offset="55%" stop-color="#0f3d28"/><stop offset="100%" stop-color="#121212"/>' +
  '</linearGradient></defs>' +
  '<rect width="640" height="640" fill="url(#g)"/>' +
  '<circle cx="320" cy="320" r="190" fill="#121212" fill-opacity="0.82"/>' +
  '<circle cx="320" cy="320" r="130" fill="none" stroke="#1db954" stroke-width="6" stroke-opacity="0.5"/>' +
  '<circle cx="320" cy="320" r="46" fill="#1db954"/>' +
  '<circle cx="320" cy="320" r="14" fill="#121212"/>' +
  '</svg>';

export async function startFakeSpotify(): Promise<FakeSpotifyServer> {
  const pendingCodes = new Map<string, PendingCode>();
  const validAccessTokens = new Set<string>();
  const validRefreshTokens = new Map<string, string>(); // refreshToken -> clientId
  let seq = 1;

  const state = {
    playRequests: [] as PlayRecord[],
    transferRequests: [] as Array<{ device_ids: string[]; play: boolean }>,
    nextRequests: [] as Array<{ deviceId: string | null }>,
    previousRequests: [] as Array<{ deviceId: string | null }>,
    deviceListRequests: 0,
    playbackStateRequests: 0,
    searchRequests: [] as SearchRecord[],
    artistRequests: [] as string[],
    artistAlbumsRequests: [] as ArtistAlbumsRecord[],
    tokenExchanges: [] as TokenExchangeRecord[],
    playlistMutations: [] as PlaylistMutationRecord[],
    refreshCount: 0,
    forceNextUnauthorized: false,
    forceNextPlaylistForbidden: false,
    forceNextPlayError: null as { status: number; message: string; reason?: string } | null,
    nextRefreshFailure: null as FakeRefreshFailure,
    expiredDeviceIds: new Set<string>(),
    alwaysDeviceNotFound: false,
    externalActiveDevice: null as FakeExternalDevice | null,
    serverPlaybackState: null as Record<string, unknown> | null,
    registeredDevices: new Set<string>(),
  };

  interface StoredPlaylist {
    id: string;
    uri: string;
    type: 'playlist';
    name: string;
    public: boolean;
    collaborative: boolean;
    description: string;
    snapshot_id: string;
    owner: { id: string; display_name: string };
    images: Array<{ url: string; width: number; height: number }>;
    external_urls: { spotify: string };
    items: Array<Record<string, unknown>>;
    forbidden?: boolean;
  }

  let baseUrl = '';
  let playlistsStore = new Map<string, StoredPlaylist>();
  let playlistSeq = 1;
  let snapshotSeq = 1;

  function fixtures() {
    const img = (name: string) => [
      { url: `${baseUrl}/art/${name}-640.svg`, width: 640, height: 640 },
      { url: `${baseUrl}/art/${name}-300.svg`, width: 300, height: 300 },
      { url: `${baseUrl}/art/${name}-64.svg`, width: 64, height: 64 },
    ];

    const audioShow = {
      id: 'show-audio-1',
      uri: 'spotify:show:show-audio-1',
      type: 'show',
      name: 'Quiet Frequencies',
      publisher: 'Sound Lab',
      description: 'Pure audio documentary podcast',
      media_type: 'audio',
      images: img('show-audio'),
      external_urls: { spotify: 'https://open.spotify.com/show/show-audio-1' },
      total_episodes: 1,
    };

    const videoShow = {
      id: 'show-video-1',
      uri: 'spotify:show:show-video-1',
      type: 'show',
      name: 'Studio Cameras Live',
      publisher: 'Video Corp',
      description: 'Video-only talk podcast',
      media_type: 'video',
      images: img('show-video'),
      external_urls: { spotify: 'https://open.spotify.com/show/show-video-1' },
      total_episodes: 1,
    };

    const mixedShow = {
      id: 'show-mixed-1',
      uri: 'spotify:show:show-mixed-1',
      type: 'show',
      name: 'Hybrid Talk Show',
      publisher: 'Mixed Media',
      description: 'Podcast with both audio and video episodes',
      media_type: 'mixed',
      images: img('show-mixed'),
      external_urls: { spotify: 'https://open.spotify.com/show/show-mixed-1' },
      total_episodes: 1,
    };

    const audioEpisode = {
      id: 'ep-audio-1',
      uri: 'spotify:episode:ep-audio-1',
      type: 'episode',
      name: 'Episode 1: Tape Hiss',
      description: 'Analog tape story',
      duration_ms: 1_800_000,
      release_date: '2026-11-01',
      images: img('ep-audio'),
      external_urls: { spotify: 'https://open.spotify.com/episode/ep-audio-1' },
      show: audioShow,
    };

    const videoEpisode = {
      id: 'ep-video-1',
      uri: 'spotify:episode:ep-video-1',
      type: 'episode',
      name: 'Video Episode Hidden',
      description: 'Should never be listed',
      duration_ms: 1_200_000,
      release_date: '2026-11-02',
      images: img('ep-video'),
      external_urls: { spotify: 'https://open.spotify.com/episode/ep-video-1' },
      show: videoShow,
    };

    const artist1 = {
      id: 'artist-1',
      uri: 'spotify:artist:artist-1',
      type: 'artist',
      name: 'The Oscillators',
      images: img('artist-1'),
      external_urls: { spotify: 'https://open.spotify.com/artist/artist-1' },
    };

    const artist2 = {
      id: 'artist-2',
      uri: 'spotify:artist:artist-2',
      type: 'artist',
      name: 'Pulse Ensemble',
      images: img('artist-2'),
      external_urls: { spotify: 'https://open.spotify.com/artist/artist-2' },
    };

    const album = {
      id: 'album-1',
      uri: 'spotify:album:album-1',
      type: 'album',
      album_type: 'album',
      album_group: 'album',
      release_date: '2026-02-01',
      name: 'Test Patterns',
      artists: [{ id: 'artist-1', uri: 'spotify:artist:artist-1', name: 'The Oscillators' }],
      images: img('album-1'),
      external_urls: { spotify: 'https://open.spotify.com/album/album-1' },
    };

    const single1 = {
      id: 'single-1',
      uri: 'spotify:album:single-1',
      type: 'album',
      album_type: 'single',
      album_group: 'single',
      release_date: '2026-06-15',
      name: 'Carrier Wave',
      artists: [{ id: 'artist-1', uri: 'spotify:artist:artist-1', name: 'The Oscillators' }],
      images: img('single-1'),
      external_urls: { spotify: 'https://open.spotify.com/album/single-1' },
    };

    const album2 = {
      id: 'album-2',
      uri: 'spotify:album:album-2',
      type: 'album',
      album_type: 'album',
      album_group: 'album',
      release_date: '2025-09-01',
      name: 'Harmonic Suite',
      artists: [{ id: 'artist-2', uri: 'spotify:artist:artist-2', name: 'Pulse Ensemble' }],
      images: img('album-2'),
      external_urls: { spotify: 'https://open.spotify.com/album/album-2' },
    };

    const track = {
      id: 'track-1',
      uri: 'spotify:track:track-1',
      type: 'track',
      name: 'Midnight Signal',
      duration_ms: 215_000,
      is_local: false,
      artists: [{ id: 'artist-1', name: 'The Oscillators' }],
      album,
      external_urls: { spotify: 'https://open.spotify.com/track/track-1' },
    };

    const track2 = {
      id: 'track-2',
      uri: 'spotify:track:track-2',
      type: 'track',
      name: 'Analog Drift',
      duration_ms: 198_000,
      is_local: false,
      artists: [{ id: 'artist-1', name: 'The Oscillators' }],
      album,
      external_urls: { spotify: 'https://open.spotify.com/track/track-2' },
    };

    const playlistForbidden = {
      id: 'playlist-403',
      uri: 'spotify:playlist:playlist-403',
      type: 'playlist' as const,
      name: 'Editorial Mix',
      public: true,
      collaborative: false,
      description: 'Editorial playlist',
      snapshot_id: 'snap-403',
      owner: { id: 'spotify', display_name: 'Spotify' },
      images: img('playlist-403'),
      external_urls: { spotify: 'https://open.spotify.com/playlist/playlist-403' },
    };

    const playlistAllowed = {
      id: 'playlist-ok',
      uri: 'spotify:playlist:playlist-ok',
      type: 'playlist' as const,
      name: 'My Evening Queue',
      public: false,
      collaborative: false,
      description: 'Own private playlist',
      snapshot_id: 'snap-ok-1',
      owner: { id: 'user-1', display_name: 'Test Listener' },
      images: img('playlist-ok'),
      external_urls: { spotify: 'https://open.spotify.com/playlist/playlist-ok' },
    };

    const playlistForeign = {
      id: 'playlist-foreign',
      uri: 'spotify:playlist:playlist-foreign',
      type: 'playlist' as const,
      name: 'Shared Chill',
      public: true,
      collaborative: false,
      description: 'Another user playlist',
      snapshot_id: 'snap-foreign-1',
      owner: { id: 'friend-1', display_name: 'Friend' },
      images: img('playlist-foreign'),
      external_urls: { spotify: 'https://open.spotify.com/playlist/playlist-foreign' },
    };

    return {
      audioShow,
      videoShow,
      mixedShow,
      audioEpisode,
      videoEpisode,
      artist1,
      artist2,
      album,
      single1,
      album2,
      track,
      track2,
      playlistForbidden,
      playlistAllowed,
      playlistForeign,
    };
  }

  function initPlaylistsStore(): void {
    const f = fixtures();
    playlistsStore = new Map<string, StoredPlaylist>([
      [
        f.playlistAllowed.id,
        {
          ...f.playlistAllowed,
          items: [f.track, f.track2, f.audioEpisode, f.videoEpisode],
        },
      ],
      [
        f.playlistForeign.id,
        {
          ...f.playlistForeign,
          items: [f.track],
        },
      ],
      [
        f.playlistForbidden.id,
        {
          ...f.playlistForbidden,
          items: [],
          forbidden: true,
        },
      ],
    ]);
    playlistSeq = 1;
    snapshotSeq = 1;
  }

  function serializePlaylist(pl: StoredPlaylist): Record<string, unknown> {
    const { items: _items, forbidden: _forbidden, ...rest } = pl;
    return rest;
  }

  function extractBearer(req: http.IncomingMessage): string | null {
    const auth = req.headers.authorization;
    if (!auth || !auth.startsWith('Bearer ')) return null;
    return auth.slice('Bearer '.length);
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', baseUrl);
    const pathname = url.pathname;

    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': 'Authorization, Content-Type',
        'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
      });
      res.end();
      return;
    }

    // Cover art SVG
    if (req.method === 'GET' && pathname.startsWith('/art/')) {
      res.writeHead(200, {
        'Content-Type': 'image/svg+xml; charset=utf-8',
        'Access-Control-Allow-Origin': '*',
      });
      res.end(ART_SVG);
      return;
    }

    // Fake Web Playback SDK script
    if (req.method === 'GET' && pathname === '/sdk/spotify-player.js') {
      res.writeHead(200, {
        'Content-Type': 'application/javascript; charset=utf-8',
        'Access-Control-Allow-Origin': '*',
      });
      res.end(FAKE_SDK_SCRIPT);
      return;
    }

    // Accounts: GET /accounts/authorize
    if (req.method === 'GET' && pathname === '/accounts/authorize') {
      const responseType = url.searchParams.get('response_type');
      const clientId = url.searchParams.get('client_id');
      const redirectUri = url.searchParams.get('redirect_uri');
      const challengeMethod = url.searchParams.get('code_challenge_method');
      const codeChallenge = url.searchParams.get('code_challenge');
      const oauthState = url.searchParams.get('state');
      const scope = url.searchParams.get('scope') || '';

      if (
        responseType !== 'code' ||
        !clientId ||
        !redirectUri ||
        challengeMethod !== 'S256' ||
        !codeChallenge ||
        !oauthState
      ) {
        sendJson(res, 400, { error: 'invalid_request' });
        return;
      }

      const code = `code-${seq++}`;
      pendingCodes.set(code, { clientId, redirectUri, codeChallenge, scope });

      const dest = new URL(redirectUri);
      dest.searchParams.set('code', code);
      dest.searchParams.set('state', oauthState);
      res.writeHead(302, { Location: dest.toString() });
      res.end();
      return;
    }

    // Accounts: POST /accounts/api/token
    if (req.method === 'POST' && pathname === '/accounts/api/token') {
      const raw = await readBody(req);
      const params = new URLSearchParams(raw);
      const grantType = params.get('grant_type');
      const clientId = params.get('client_id') || '';

      if (grantType === 'authorization_code') {
        const code = params.get('code') || '';
        const redirectUri = params.get('redirect_uri') || '';
        const codeVerifier = params.get('code_verifier') || '';
        const pending = pendingCodes.get(code);
        pendingCodes.delete(code);

        if (!pending || pending.clientId !== clientId || pending.redirectUri !== redirectUri) {
          state.tokenExchanges.push({ grantType, verifierVerified: false });
          sendJson(res, 400, { error: 'invalid_grant', error_description: 'Invalid authorization code' });
          return;
        }

        const expectedChallenge = sha256Base64Url(codeVerifier);
        if (!codeVerifier || expectedChallenge !== pending.codeChallenge) {
          state.tokenExchanges.push({ grantType, verifierVerified: false });
          sendJson(res, 400, { error: 'invalid_grant', error_description: 'PKCE code_verifier mismatch' });
          return;
        }

        const accessToken = `access-${seq++}`;
        const refreshToken = `refresh-${seq++}`;
        validAccessTokens.add(accessToken);
        validRefreshTokens.set(refreshToken, clientId);
        state.tokenExchanges.push({ grantType, verifierVerified: true });

        sendJson(res, 200, {
          access_token: accessToken,
          token_type: 'Bearer',
          scope: pending.scope,
          expires_in: 3600,
          refresh_token: refreshToken,
        });
        return;
      }

      if (grantType === 'refresh_token') {
        if (state.nextRefreshFailure) {
          const failure = state.nextRefreshFailure;
          state.nextRefreshFailure = null;
          if (failure === 'network_drop') {
            req.socket.destroy();
            return;
          }
          if (failure === 'invalid_grant') {
            sendJson(res, 400, { error: 'invalid_grant', error_description: 'Refresh token revoked' });
            return;
          }
          sendJson(res, failure.status, failure.body ?? { error: 'temporarily_unavailable' });
          return;
        }
        const refreshToken = params.get('refresh_token') || '';
        const expectedClient = validRefreshTokens.get(refreshToken);
        if (!expectedClient || expectedClient !== clientId) {
          sendJson(res, 400, { error: 'invalid_grant', error_description: 'Invalid refresh token' });
          return;
        }

        validRefreshTokens.delete(refreshToken);
        const nextAccess = `access-${seq++}`;
        const nextRefresh = `refresh-${seq++}`;
        validAccessTokens.add(nextAccess);
        validRefreshTokens.set(nextRefresh, clientId);
        state.refreshCount += 1;
        state.tokenExchanges.push({ grantType, verifierVerified: true });

        sendJson(res, 200, {
          access_token: nextAccess,
          token_type: 'Bearer',
          expires_in: 3600,
          refresh_token: nextRefresh,
        });
        return;
      }

      sendJson(res, 400, { error: 'unsupported_grant_type' });
      return;
    }

    // Web API endpoints under /v1/
    if (pathname.startsWith('/v1/')) {
      const token = extractBearer(req);
      if (state.forceNextUnauthorized) {
        state.forceNextUnauthorized = false;
        sendJson(res, 401, { error: { status: 401, message: 'The access token expired' } });
        return;
      }
      if (!token || !validAccessTokens.has(token)) {
        sendJson(res, 401, { error: { status: 401, message: 'Invalid access token' } });
        return;
      }

      const f = fixtures();

      if (req.method === 'GET' && pathname === '/v1/me') {
        sendJson(res, 200, {
          id: 'user-1',
          display_name: 'Test Listener',
          email: 'listener@example.org',
          product: 'premium',
          country: 'DE',
          external_urls: { spotify: 'https://open.spotify.com/user/user-1' },
        });
        return;
      }

      if (req.method === 'GET' && pathname === '/v1/search') {
        const limitRaw = url.searchParams.get('limit');
        const limit = limitRaw ? Number(limitRaw) : null;
        state.searchRequests.push({
          q: url.searchParams.get('q'),
          type: url.searchParams.get('type'),
          limit,
        });
        if (limit !== null && limit > 10) {
          sendJson(res, 400, { error: { status: 400, message: 'Search limit exceeds 10 in Personal Tier' } });
          return;
        }
        sendJson(res, 200, {
          tracks: { items: [f.track, f.track2] },
          albums: { items: [f.album] },
          playlists: { items: [...playlistsStore.values()].map(serializePlaylist) },
          // Deliberately return audio, video, and mixed shows so the client must filter fail-closed.
          shows: { items: [f.audioShow, f.videoShow, f.mixedShow] },
        });
        return;
      }

      if (req.method === 'GET' && pathname === '/v1/me/tracks') {
        sendJson(res, 200, { items: [{ track: f.track }, { track: f.track2 }] });
        return;
      }

      if (req.method === 'GET' && pathname === '/v1/me/albums') {
        sendJson(res, 200, { items: [{ album: f.album }] });
        return;
      }

      if (req.method === 'GET' && pathname === '/v1/me/playlists') {
        sendJson(res, 200, { items: [...playlistsStore.values()].map(serializePlaylist) });
        return;
      }

      if (req.method === 'POST' && pathname === '/v1/me/playlists') {
        if (state.forceNextPlaylistForbidden) {
          state.forceNextPlaylistForbidden = false;
          sendJson(res, 403, { error: { status: 403, message: 'Insufficient client scope' } });
          return;
        }
        const body = JSON.parse((await readBody(req)) || '{}');
        const id = `playlist-created-${playlistSeq++}`;
        const created: StoredPlaylist = {
          id,
          uri: `spotify:playlist:${id}`,
          type: 'playlist',
          name: String(body.name || 'Untitled'),
          public: Boolean(body.public),
          collaborative: Boolean(body.collaborative),
          description: String(body.description || ''),
          snapshot_id: `snap-created-${snapshotSeq++}`,
          owner: { id: 'user-1', display_name: 'Test Listener' },
          images: [{ url: `${baseUrl}/art/${id}.svg`, width: 300, height: 300 }],
          external_urls: { spotify: `https://open.spotify.com/playlist/${id}` },
          items: [],
        };
        playlistsStore.set(id, created);
        state.playlistMutations.push({ action: 'create', playlistId: id, body });
        sendJson(res, 201, serializePlaylist(created));
        return;
      }

      if (req.method === 'DELETE' && pathname === '/v1/me/library') {
        if (state.forceNextPlaylistForbidden) {
          state.forceNextPlaylistForbidden = false;
          sendJson(res, 403, { error: { status: 403, message: 'Insufficient client scope' } });
          return;
        }
        const urisParam = url.searchParams.get('uris') || '';
        const uris = urisParam
          .split(',')
          .map((u) => u.trim())
          .filter(Boolean);
        for (const uri of uris) {
          if (uri.startsWith('spotify:playlist:')) {
            playlistsStore.delete(uri.slice('spotify:playlist:'.length));
          }
        }
        state.playlistMutations.push({ action: 'delete', uris });
        res.writeHead(200, {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Headers': 'Authorization, Content-Type',
          'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
        });
        res.end();
        return;
      }

      if (req.method === 'GET' && pathname === '/v1/me/shows') {
        sendJson(res, 200, {
          items: [{ show: f.audioShow }, { show: f.videoShow }, { show: f.mixedShow }],
        });
        return;
      }

      if (req.method === 'GET' && pathname === '/v1/me/episodes') {
        sendJson(res, 200, {
          items: [{ episode: f.audioEpisode }, { episode: f.videoEpisode }],
        });
        return;
      }

      if (req.method === 'GET' && pathname === '/v1/shows/show-audio-1') {
        sendJson(res, 200, f.audioShow);
        return;
      }

      if (req.method === 'GET' && pathname === '/v1/shows/show-audio-1/episodes') {
        sendJson(res, 200, { items: [f.audioEpisode] });
        return;
      }

      if (req.method === 'GET' && pathname === '/v1/shows/show-video-1') {
        sendJson(res, 200, f.videoShow);
        return;
      }

      if (req.method === 'GET' && pathname === '/v1/shows/show-mixed-1') {
        sendJson(res, 200, f.mixedShow);
        return;
      }

      if (req.method === 'GET' && pathname === '/v1/albums/album-1') {
        sendJson(res, 200, f.album);
        return;
      }

      if (req.method === 'GET' && pathname === '/v1/albums/album-1/tracks') {
        sendJson(res, 200, { items: [f.track, f.track2] });
        return;
      }

      if (req.method === 'GET' && pathname === '/v1/albums/single-1') {
        sendJson(res, 200, f.single1);
        return;
      }

      if (req.method === 'GET' && pathname === '/v1/albums/single-1/tracks') {
        sendJson(res, 200, { items: [f.track] });
        return;
      }

      if (req.method === 'GET' && pathname === '/v1/albums/album-2') {
        sendJson(res, 200, f.album2);
        return;
      }

      if (req.method === 'GET' && pathname === '/v1/albums/album-2/tracks') {
        sendJson(res, 200, { items: [f.track2] });
        return;
      }

      const artistAlbumsMatch = pathname.match(/^\/v1\/artists\/([^/]+)\/albums$/);
      if (req.method === 'GET' && artistAlbumsMatch) {
        const artistId = decodeURIComponent(artistAlbumsMatch[1]);
        const limitRaw = url.searchParams.get('limit');
        const offsetRaw = url.searchParams.get('offset');
        const limit = limitRaw ? Number(limitRaw) : 5;
        const offset = offsetRaw ? Number(offsetRaw) : 0;
        const includeGroups = url.searchParams.get('include_groups');
        state.artistAlbumsRequests.push({ artistId, includeGroups, limit, offset });
        if (limit > 10) {
          sendJson(res, 400, {
            error: { status: 400, message: 'Artist albums limit exceeds 10 in Personal Tier' },
          });
          return;
        }
        const byArtist: Record<string, Array<Record<string, unknown>>> = {
          'artist-1': [f.album, f.single1],
          'artist-2': [f.album2],
        };
        const all = byArtist[artistId];
        if (!all) {
          sendJson(res, 404, { error: { status: 404, message: 'Artist not found' } });
          return;
        }
        const pageItems = all.slice(offset, offset + limit);
        const hasNext = offset + limit < all.length;
        sendJson(res, 200, {
          items: pageItems,
          total: all.length,
          limit,
          offset,
          next: hasNext ? `${baseUrl}/v1/artists/${artistId}/albums?offset=${offset + limit}&limit=${limit}` : null,
        });
        return;
      }

      const artistMatch = pathname.match(/^\/v1\/artists\/([^/]+)$/);
      if (req.method === 'GET' && artistMatch) {
        const artistId = decodeURIComponent(artistMatch[1]);
        state.artistRequests.push(artistId);
        const byId: Record<string, Record<string, unknown>> = {
          'artist-1': f.artist1,
          'artist-2': f.artist2,
        };
        const found = byId[artistId];
        if (!found) {
          sendJson(res, 404, { error: { status: 404, message: 'Artist not found' } });
          return;
        }
        sendJson(res, 200, found);
        return;
      }

      const playlistItemsMatch = pathname.match(/^\/v1\/playlists\/([^/]+)\/items$/);
      if (playlistItemsMatch) {
        const plId = decodeURIComponent(playlistItemsMatch[1]);
        const pl = playlistsStore.get(plId);
        if (!pl) {
          sendJson(res, 404, { error: { status: 404, message: 'Playlist not found' } });
          return;
        }
        if (req.method === 'GET') {
          if (pl.forbidden) {
            sendJson(res, 403, { error: { status: 403, message: 'Forbidden' } });
            return;
          }
          sendJson(res, 200, { items: pl.items.map((item) => ({ item })) });
          return;
        }
        if (req.method === 'POST') {
          if (state.forceNextPlaylistForbidden) {
            state.forceNextPlaylistForbidden = false;
            sendJson(res, 403, { error: { status: 403, message: 'Insufficient client scope' } });
            return;
          }
          const body = JSON.parse((await readBody(req)) || '{}');
          const uris: string[] = Array.isArray(body.uris) ? body.uris : [];
          const catalog = new Map<string, Record<string, unknown>>([
            [f.track.uri, f.track],
            [f.track2.uri, f.track2],
          ]);
          for (const uri of uris) {
            const match = catalog.get(uri);
            if (match) pl.items.push(match);
          }
          pl.snapshot_id = `snap-${pl.id}-${++snapshotSeq}`;
          state.playlistMutations.push({ action: 'add', playlistId: pl.id, uris, body });
          sendJson(res, 201, { snapshot_id: pl.snapshot_id });
          return;
        }
        if (req.method === 'DELETE') {
          if (state.forceNextPlaylistForbidden) {
            state.forceNextPlaylistForbidden = false;
            sendJson(res, 403, { error: { status: 403, message: 'Insufficient client scope' } });
            return;
          }
          const body = JSON.parse((await readBody(req)) || '{}');
          const removeUris = new Set<string>(
            Array.isArray(body.items) ? body.items.map((x: { uri?: string }) => String(x?.uri || '')) : [],
          );
          pl.items = pl.items.filter((item) => !removeUris.has(String(item.uri || '')));
          pl.snapshot_id = `snap-${pl.id}-${++snapshotSeq}`;
          state.playlistMutations.push({
            action: 'remove',
            playlistId: pl.id,
            uris: [...removeUris],
            snapshotId: typeof body.snapshot_id === 'string' ? body.snapshot_id : undefined,
            body,
          });
          sendJson(res, 200, { snapshot_id: pl.snapshot_id });
          return;
        }
      }

      const playlistMatch = pathname.match(/^\/v1\/playlists\/([^/]+)$/);
      if (req.method === 'GET' && playlistMatch) {
        const plId = decodeURIComponent(playlistMatch[1]);
        const pl = playlistsStore.get(plId);
        if (!pl) {
          sendJson(res, 404, { error: { status: 404, message: 'Playlist not found' } });
          return;
        }
        sendJson(res, 200, serializePlaylist(pl));
        return;
      }

      if (req.method === 'GET' && pathname === '/v1/me/player/devices') {
        state.deviceListRequests += 1;
        const devices: Array<Record<string, unknown>> = [];
        for (const id of state.registeredDevices) {
          if (state.expiredDeviceIds.has(id)) continue;
          devices.push({
            id,
            is_active: !state.externalActiveDevice?.is_active,
            is_private_session: false,
            is_restricted: false,
            name: 'Tonspur Web Player',
            type: 'Computer',
            volume_percent: 100,
          });
        }
        if (state.externalActiveDevice) {
          devices.push({
            id: state.externalActiveDevice.id,
            is_active: state.externalActiveDevice.is_active,
            is_private_session: false,
            is_restricted: false,
            name: state.externalActiveDevice.name,
            type: state.externalActiveDevice.type || 'Speaker',
            volume_percent: 80,
          });
        }
        sendJson(res, 200, { devices });
        return;
      }

      if (req.method === 'GET' && pathname === '/v1/me/player') {
        state.playbackStateRequests += 1;
        if (!state.serverPlaybackState) {
          res.writeHead(204, { 'Access-Control-Allow-Origin': '*' });
          res.end();
          return;
        }
        sendJson(res, 200, state.serverPlaybackState);
        return;
      }

      if (req.method === 'PUT' && pathname === '/v1/me/player') {
        const body = JSON.parse((await readBody(req)) || '{}');
        state.transferRequests.push(body);
        const ids: string[] = Array.isArray(body.device_ids) ? body.device_ids : [];
        if (state.alwaysDeviceNotFound || ids.some((id) => state.expiredDeviceIds.has(id))) {
          sendJson(res, 404, {
            error: { status: 404, message: 'Device not found', reason: 'NO_ACTIVE_DEVICE' },
          });
          return;
        }
        for (const id of ids) {
          if (id) state.registeredDevices.add(id);
        }
        res.writeHead(204, { 'Access-Control-Allow-Origin': '*' });
        res.end();
        return;
      }

      if (req.method === 'PUT' && pathname === '/v1/me/player/play') {
        const body = JSON.parse((await readBody(req)) || '{}');
        const deviceId = url.searchParams.get('device_id');
        state.playRequests.push({
          deviceId,
          body,
          token,
        });
        if (state.forceNextPlayError) {
          const err = state.forceNextPlayError;
          state.forceNextPlayError = null;
          sendJson(res, err.status, {
            error: { status: err.status, message: err.message, ...(err.reason ? { reason: err.reason } : {}) },
          });
          return;
        }
        if (state.alwaysDeviceNotFound || (deviceId && state.expiredDeviceIds.has(deviceId))) {
          sendJson(res, 404, {
            error: { status: 404, message: 'Device not found', reason: 'NO_ACTIVE_DEVICE' },
          });
          return;
        }
        if (deviceId) state.registeredDevices.add(deviceId);
        res.writeHead(204, { 'Access-Control-Allow-Origin': '*' });
        res.end();
        return;
      }

      if (req.method === 'POST' && pathname === '/v1/me/player/next') {
        const deviceId = url.searchParams.get('device_id');
        state.nextRequests.push({ deviceId });
        if (state.alwaysDeviceNotFound || (deviceId && state.expiredDeviceIds.has(deviceId))) {
          sendJson(res, 404, {
            error: { status: 404, message: 'Device not found', reason: 'NO_ACTIVE_DEVICE' },
          });
          return;
        }
        res.writeHead(204, { 'Access-Control-Allow-Origin': '*' });
        res.end();
        return;
      }

      if (req.method === 'POST' && pathname === '/v1/me/player/previous') {
        const deviceId = url.searchParams.get('device_id');
        state.previousRequests.push({ deviceId });
        if (state.alwaysDeviceNotFound || (deviceId && state.expiredDeviceIds.has(deviceId))) {
          sendJson(res, 404, {
            error: { status: 404, message: 'Device not found', reason: 'NO_ACTIVE_DEVICE' },
          });
          return;
        }
        res.writeHead(204, { 'Access-Control-Allow-Origin': '*' });
        res.end();
        return;
      }

      if (req.method === 'PUT' && pathname === '/v1/me/player/pause') {
        const deviceId = url.searchParams.get('device_id');
        if (state.alwaysDeviceNotFound || (deviceId && state.expiredDeviceIds.has(deviceId))) {
          sendJson(res, 404, {
            error: { status: 404, message: 'Device not found', reason: 'NO_ACTIVE_DEVICE' },
          });
          return;
        }
        res.writeHead(204, { 'Access-Control-Allow-Origin': '*' });
        res.end();
        return;
      }

      sendJson(res, 404, { error: { status: 404, message: `Unknown fake endpoint: ${pathname}` } });
      return;
    }

    sendJson(res, 404, { error: 'not_found' });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${port}`;
  initPlaylistsStore();

  return {
    baseUrl,
    accountsBase: `${baseUrl}/accounts`,
    apiBase: `${baseUrl}/v1`,
    sdkUrl: `${baseUrl}/sdk/spotify-player.js`,
    get playRequests() {
      return state.playRequests;
    },
    get transferRequests() {
      return state.transferRequests;
    },
    get nextRequests() {
      return state.nextRequests;
    },
    get previousRequests() {
      return state.previousRequests;
    },
    get deviceListRequests() {
      return state.deviceListRequests;
    },
    get playbackStateRequests() {
      return state.playbackStateRequests;
    },
    get searchRequests() {
      return state.searchRequests;
    },
    get artistRequests() {
      return state.artistRequests;
    },
    get artistAlbumsRequests() {
      return state.artistAlbumsRequests;
    },
    get tokenExchanges() {
      return state.tokenExchanges;
    },
    get playlistMutations() {
      return state.playlistMutations;
    },
    get refreshCount() {
      return state.refreshCount;
    },
    get forceNextUnauthorized() {
      return state.forceNextUnauthorized;
    },
    set forceNextUnauthorized(v: boolean) {
      state.forceNextUnauthorized = v;
    },
    get forceNextPlaylistForbidden() {
      return state.forceNextPlaylistForbidden;
    },
    set forceNextPlaylistForbidden(v: boolean) {
      state.forceNextPlaylistForbidden = v;
    },
    get forceNextPlayError() {
      return state.forceNextPlayError;
    },
    set forceNextPlayError(v: { status: number; message: string; reason?: string } | null) {
      state.forceNextPlayError = v;
    },
    get nextRefreshFailure() {
      return state.nextRefreshFailure;
    },
    set nextRefreshFailure(v: FakeRefreshFailure) {
      state.nextRefreshFailure = v;
    },
    get expiredDeviceIds() {
      return state.expiredDeviceIds;
    },
    get alwaysDeviceNotFound() {
      return state.alwaysDeviceNotFound;
    },
    set alwaysDeviceNotFound(v: boolean) {
      state.alwaysDeviceNotFound = v;
    },
    get externalActiveDevice() {
      return state.externalActiveDevice;
    },
    set externalActiveDevice(v: FakeExternalDevice | null) {
      state.externalActiveDevice = v;
    },
    get serverPlaybackState() {
      return state.serverPlaybackState;
    },
    set serverPlaybackState(v: Record<string, unknown> | null) {
      state.serverPlaybackState = v;
    },
    revokeAccessToken(token: string) {
      validAccessTokens.delete(token);
    },
    reset() {
      pendingCodes.clear();
      validAccessTokens.clear();
      validRefreshTokens.clear();
      state.playRequests = [];
      state.transferRequests = [];
      state.nextRequests = [];
      state.previousRequests = [];
      state.deviceListRequests = 0;
      state.playbackStateRequests = 0;
      state.searchRequests = [];
      state.artistRequests = [];
      state.artistAlbumsRequests = [];
      state.tokenExchanges = [];
      state.playlistMutations = [];
      state.refreshCount = 0;
      state.forceNextUnauthorized = false;
      state.forceNextPlaylistForbidden = false;
      state.forceNextPlayError = null;
      state.nextRefreshFailure = null;
      state.expiredDeviceIds.clear();
      state.alwaysDeviceNotFound = false;
      state.externalActiveDevice = null;
      state.serverPlaybackState = null;
      state.registeredDevices.clear();
      initPlaylistsStore();
    },
    close() {
      return new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    },
  };
}
