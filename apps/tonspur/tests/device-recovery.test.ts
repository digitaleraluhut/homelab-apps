import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  AUTOPLAY_RETRY_HINT,
  LAST_PLAYBACK_STORAGE_KEY,
  buildResumePlayPayload,
  clearLastPlayback,
  createDeviceRecoveryCoordinator,
  createPlaybackSnapshot,
  createPlayerController,
  isOffsettableContextUri,
  isRecoverableSdkError,
  loadLastPlayback,
  saveLastPlayback,
  snapshotFromServerPlayback,
  // @ts-expect-error Plain browser ES modules without .d.ts declarations
} from '../web/player.js';
import {
  AuthError,
  clearSession,
  loadSession,
  // @ts-expect-error Plain browser ES modules without .d.ts declarations
} from '../web/pkce.js';
import {
  SpotifyApiError,
  isAutoplayBlockedError,
  isDeviceNotFoundError,
  // @ts-expect-error Plain browser ES modules without .d.ts declarations
} from '../web/spotify.js';

const TEST_CONFIG = {
  clientId: 'client-123',
  redirectUri: 'https://tonspur.example.org/callback',
  accountsBase: 'https://accounts.spotify.com',
  apiBase: 'https://api.spotify.com/v1',
  sdkUrl: 'https://sdk.scdn.co/spotify-player.js',
};

const VIDEO_EP = {
  id: 'ep-video-1',
  uri: 'spotify:episode:ep-video-1',
  type: 'episode',
  media_type: 'video',
  name: 'Sneaky Video Episode',
  duration_ms: 1_200_000,
};

function make404DeviceNotFound(message = 'Spotify API error (404): Device not found', reason = 'NO_ACTIVE_DEVICE') {
  return new SpotifyApiError(404, message, reason);
}

describe('isDeviceNotFoundError and isAutoplayBlockedError', () => {
  it('detects 404 Device not found / NO_ACTIVE_DEVICE and ignores unrelated errors', () => {
    expect(isDeviceNotFoundError(new SpotifyApiError(404, 'Spotify API error (404): Device not found'))).toBe(true);
    expect(
      isDeviceNotFoundError(
        new SpotifyApiError(404, 'Spotify API error (404): Player command failed: No active device found', 'NO_ACTIVE_DEVICE'),
      ),
    ).toBe(true);
    expect(isDeviceNotFoundError(new SpotifyApiError(404, 'Spotify API error (404): Unknown', 'DEVICE_NOT_FOUND'))).toBe(
      true,
    );

    expect(isDeviceNotFoundError(new SpotifyApiError(404, 'Spotify API error (404): Playlist not found'))).toBe(false);
    expect(isDeviceNotFoundError(new SpotifyApiError(403, 'Forbidden'))).toBe(false);
    expect(isDeviceNotFoundError(new SpotifyApiError(401, 'Expired'))).toBe(false);
    expect(isDeviceNotFoundError(new Error('Device not found'))).toBe(false);
    expect(isDeviceNotFoundError(null)).toBe(false);
  });

  it('detects NotAllowedError and autoplay gesture rejections', () => {
    const domErr = new Error('play() failed because the user didn\'t interact with the document first.');
    domErr.name = 'NotAllowedError';
    expect(isAutoplayBlockedError(domErr)).toBe(true);
    expect(isAutoplayBlockedError(new Error('Autoplay was blocked'))).toBe(true);
    expect(isAutoplayBlockedError(new Error('Network error'))).toBe(false);
    expect(AUTOPLAY_RETRY_HINT).toContain('Nochmal auf Play tippen');
  });
});

describe('player reconnect, device-not-found recovery, and resume checks', () => {
  let players: FakeSdkPlayer[] = [];
  let deviceSeq = 1;
  let nextConnectBehavior: {
    delayMs?: number;
    neverEmitReady?: boolean;
    connectReturnsFalse?: boolean;
    rejectActivate?: Error | null;
  } = {};

  class FakeSdkPlayer {
    options: Record<string, unknown>;
    listeners = new Map<string, Set<(payload: any) => void>>();
    state: any = null;
    deviceId: string | null = null;
    disconnected = false;
    disconnects = 0;
    connects = 0;
    activates = 0;
    activateOrder: string[] = [];
    pauses = 0;
    resumes = 0;
    toggles = 0;
    nexts = 0;
    previouses = 0;
    rejectActivate: Error | null;

    constructor(options: Record<string, unknown>) {
      this.options = options;
      this.rejectActivate = nextConnectBehavior.rejectActivate ?? null;
      players.push(this);
    }

    addListener(event: string, cb: (payload: any) => void) {
      if (!this.listeners.has(event)) this.listeners.set(event, new Set());
      this.listeners.get(event)!.add(cb);
    }

    removeListener(event: string, cb: (payload: any) => void) {
      this.listeners.get(event)?.delete(cb);
    }

    listenerCount() {
      let total = 0;
      for (const set of this.listeners.values()) total += set.size;
      return total;
    }

    emit(event: string, payload?: any) {
      if (event === 'player_state_changed') this.state = payload;
      for (const cb of [...(this.listeners.get(event) || [])]) cb(payload);
    }

    async connect() {
      this.connects += 1;
      this.activateOrder.push('connect');
      const behavior = { ...nextConnectBehavior };
      if (behavior.connectReturnsFalse) return false;
      if (behavior.neverEmitReady) return true;
      const assigned = `sdk-dev-${deviceSeq++}`;
      const emitReady = () => {
        if (this.disconnected) return;
        this.deviceId = assigned;
        this.emit('ready', { device_id: assigned });
      };
      if (typeof behavior.delayMs === 'number' && behavior.delayMs > 0) {
        setTimeout(emitReady, behavior.delayMs);
      } else {
        setTimeout(emitReady, 0);
      }
      return true;
    }

    disconnect() {
      this.disconnected = true;
      this.disconnects += 1;
    }

    async activateElement() {
      this.activates += 1;
      this.activateOrder.push('activate');
      if (this.rejectActivate) {
        throw this.rejectActivate;
      }
    }

    async pause() {
      this.pauses += 1;
    }

    async resume() {
      this.resumes += 1;
    }

    async togglePlay() {
      this.toggles += 1;
    }

    async nextTrack() {
      this.nexts += 1;
    }

    async previousTrack() {
      this.previouses += 1;
    }

    async seek() {}

    async getCurrentState() {
      return this.state;
    }
  }

  beforeEach(() => {
    vi.useFakeTimers();
    players = [];
    deviceSeq = 1;
    nextConnectBehavior = {};
    vi.stubGlobal('window', { Spotify: { Player: FakeSdkPlayer } });
    vi.stubGlobal('document', { hidden: false, visibilityState: 'visible' });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  async function initController(callbacks: Record<string, any> = {}) {
    const ctrl = createPlayerController(TEST_CONFIG, { readyTimeoutMs: 5000, ...callbacks });
    const initP = ctrl.init();
    await vi.advanceTimersByTimeAsync(10);
    await initP;
    return ctrl;
  }

  it('recovers when device vanishes without not_ready: Play -> 404 -> Reconnect -> Transfer -> Retry succeeds, with full teardown of old player', async () => {
    const onReady = vi.fn();
    const onStateChange = vi.fn();
    const ctrl = await initController({ onReady, onStateChange });
    expect(ctrl.getDeviceId()).toBe('sdk-dev-1');
    const oldPlayer = players[0];
    expect(oldPlayer.listenerCount()).toBeGreaterThan(0);

    const transfers: string[] = [];
    const playAttempts: string[] = [];

    const coordinator = createDeviceRecoveryCoordinator({
      playerCtrl: ctrl,
      getDevices: async () => ({ devices: [] }),
      transferPlayback: async (devId: string) => {
        transfers.push(devId);
      },
    });

    const playPromise = coordinator.executeWithDeviceRecovery(
      async (devId: string) => {
        playAttempts.push(devId);
        if (devId === 'sdk-dev-1') {
          throw make404DeviceNotFound();
        }
        return 'ok';
      },
      { activate: true },
    );

    await vi.advanceTimersByTimeAsync(10);
    await expect(playPromise).resolves.toBe('ok');

    expect(playAttempts).toEqual(['sdk-dev-1', 'sdk-dev-2']);
    expect(transfers).toEqual(['sdk-dev-2']);
    expect(ctrl.getDeviceId()).toBe('sdk-dev-2');
    expect(players).toHaveLength(2);

    // Old player must be fully disconnected with zero leftover listeners, and late events ignored.
    expect(oldPlayer.disconnected).toBe(true);
    expect(oldPlayer.disconnects).toBe(1);
    expect(oldPlayer.listenerCount()).toBe(0);
    onStateChange.mockClear();
    oldPlayer.emit('player_state_changed', { paused: false, position: 1000, track_window: {} });
    oldPlayer.emit('not_ready');
    expect(onStateChange).not.toHaveBeenCalled();
    expect(ctrl.getDeviceId()).toBe('sdk-dev-2');
  });

  it('retries exactly once on persistent 404 and surfaces a clean 404 error without looping', async () => {
    const ctrl = await initController();
    const transfers: string[] = [];
    const playAttempts: string[] = [];

    const coordinator = createDeviceRecoveryCoordinator({
      playerCtrl: ctrl,
      getDevices: async () => ({ devices: [] }),
      transferPlayback: async (devId: string) => {
        transfers.push(devId);
        throw make404DeviceNotFound();
      },
    });

    const playPromise = coordinator.executeWithDeviceRecovery(
      async (devId: string) => {
        playAttempts.push(devId);
        throw make404DeviceNotFound();
      },
      { activate: true },
    );
    const settled = playPromise.catch((err: unknown) => err);

    await vi.advanceTimersByTimeAsync(50);
    const error = await settled;

    expect(error).toBeInstanceOf(SpotifyApiError);
    expect((error as any).status).toBe(404);
    expect(playAttempts).toEqual(['sdk-dev-1', 'sdk-dev-2']);
    expect(transfers).toEqual(['sdk-dev-2']);
    expect(players).toHaveLength(2);
  });

  it('coalesces parallel 404 failures into a single reconnect and a single transfer', async () => {
    const ctrl = await initController();
    nextConnectBehavior = { delayMs: 50 };

    const transfers: string[] = [];
    const attemptsA: string[] = [];
    const attemptsB: string[] = [];
    const attemptsC: string[] = [];

    const coordinator = createDeviceRecoveryCoordinator({
      playerCtrl: ctrl,
      getDevices: async () => ({ devices: [] }),
      transferPlayback: async (devId: string) => {
        transfers.push(devId);
      },
    });

    const runCmd = (log: string[]) =>
      coordinator.executeWithDeviceRecovery(async (devId: string) => {
        log.push(devId);
        if (devId === 'sdk-dev-1') throw make404DeviceNotFound();
        return devId;
      });

    const all = Promise.all([runCmd(attemptsA), runCmd(attemptsB), runCmd(attemptsC)]);
    await vi.advanceTimersByTimeAsync(100);
    const results = await all;

    expect(results).toEqual(['sdk-dev-2', 'sdk-dev-2', 'sdk-dev-2']);
    expect(players).toHaveLength(2);
    expect(transfers).toEqual(['sdk-dev-2']);
    expect(attemptsA).toEqual(['sdk-dev-1', 'sdk-dev-2']);
    expect(attemptsB).toEqual(['sdk-dev-1', 'sdk-dev-2']);
    expect(attemptsC).toEqual(['sdk-dev-1', 'sdk-dev-2']);
  });

  it('recovers transferPlayback itself once on 404 and does not loop on persistent 404', async () => {
    const ctrl = await initController();
    const transfers: string[] = [];

    const coordinator = createDeviceRecoveryCoordinator({
      playerCtrl: ctrl,
      getDevices: async () => ({ devices: [] }),
      transferPlayback: async (devId: string) => {
        transfers.push(devId);
        if (devId === 'sdk-dev-1') throw make404DeviceNotFound();
      },
    });

    const p = coordinator.ensureTransferred('sdk-dev-1', { play: false, allowReconnect: true });
    await vi.advanceTimersByTimeAsync(10);
    await expect(p).resolves.toBe('sdk-dev-2');
    expect(transfers).toEqual(['sdk-dev-1', 'sdk-dev-2']);
    expect(players).toHaveLength(2);
  });

  it('times out cleanly if SDK never emits ready during reconnect and tears down the hung player', async () => {
    const ctrl = await initController({ readyTimeoutMs: 1000 });
    nextConnectBehavior = { neverEmitReady: true };

    const reconnectPromise = ctrl.reconnect({ timeoutMs: 1000 });
    const caught = reconnectPromise.catch((err: unknown) => err);

    await vi.advanceTimersByTimeAsync(1050);
    const err = await caught;
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toMatch(/timed out/i);

    const hungPlayer = players[1];
    expect(hungPlayer.disconnected).toBe(true);
    expect(hungPlayer.listenerCount()).toBe(0);
    expect(ctrl.getDeviceId()).toBeNull();
    expect(ctrl.isReconnecting()).toBe(false);
  });

  it('activates the newly created player synchronously inside the user gesture when reconnecting with activate=true', async () => {
    const ctrl = await initController();
    // Simulate player already offline (not_ready fired), then user taps Play.
    players[0].emit('not_ready');
    expect(ctrl.getDeviceId()).toBeNull();

    nextConnectBehavior = { delayMs: 100 };
    const reconnectP = ctrl.reconnect({ activate: true, reason: 'recovery' });

    // Even BEFORE any timer/await resolves, the new player is constructed and activateElement() ran synchronously!
    expect(players).toHaveLength(2);
    const newPlayer = players[1];
    expect(newPlayer.activates).toBe(1);
    expect(newPlayer.activateOrder).toEqual(['activate', 'connect']);
    expect(ctrl.isActivated()).toBe(true);

    await vi.advanceTimersByTimeAsync(120);
    await expect(reconnectP).resolves.toBe('sdk-dev-2');
  });

  it('tracks isActivated=false after async reconnect or rejected activateElement, and true after next gesture', async () => {
    const ctrl = await initController();
    const p = ctrl.reconnect({ activate: false, reason: 'recovery' });
    await vi.advanceTimersByTimeAsync(10);
    await p;
    expect(ctrl.isActivated()).toBe(false);

    await ctrl.activateElement();
    expect(players[1].activates).toBe(1);
    expect(ctrl.isActivated()).toBe(true);

    // If Safari rejects activateElement with NotAllowedError, isActivated resets to false.
    const notAllowed = new Error('NotAllowedError');
    notAllowed.name = 'NotAllowedError';
    nextConnectBehavior = { rejectActivate: notAllowed };
    const p2 = ctrl.reconnect({ activate: true, reason: 'recovery' });
    await vi.advanceTimersByTimeAsync(10);
    await p2;
    expect(ctrl.isActivated()).toBe(false);
  });

  it('proactive checkConnectionOnResume does NOT interrupt active local playback and does NOT hijack another active device', async () => {
    const ctrl = await initController();
    const transfers: string[] = [];
    let devicesResponse: Array<Record<string, unknown>> = [];

    const coordinator = createDeviceRecoveryCoordinator({
      playerCtrl: ctrl,
      getDevices: async () => ({ devices: devicesResponse }),
      transferPlayback: async (devId: string) => {
        transfers.push(devId);
      },
    });

    // 1. Active local playback running -> NEVER disconnect/reconnect even if devices list is empty.
    players[0].emit('player_state_changed', {
      paused: false,
      position: 15_000,
      duration: 200_000,
      track_window: {
        current_track: { id: 't1', uri: 'spotify:track:t1', type: 'track', media_type: 'audio' },
      },
    });
    const resWhilePlaying = await coordinator.checkConnectionOnResume();
    expect(resWhilePlaying).toEqual({ action: 'none', reason: 'local-playing' });
    expect(players).toHaveLength(1);
    expect(transfers).toHaveLength(0);

    // 2. Paused locally, device still present at Spotify -> no reconnect.
    players[0].emit('player_state_changed', {
      paused: true,
      position: 15_000,
      duration: 200_000,
      track_window: {
        current_track: { id: 't1', uri: 'spotify:track:t1', type: 'track', media_type: 'audio' },
      },
    });
    devicesResponse = [{ id: 'sdk-dev-1', is_active: false }];
    const resPresent = await coordinator.checkConnectionOnResume();
    expect(resPresent).toEqual({ action: 'none', reason: 'device-present' });
    expect(players).toHaveLength(1);
    expect(transfers).toHaveLength(0);

    // 3. Paused locally, our device vanished, ANOTHER device (e.g. living room speaker) is active:
    //    rebuild connection silently WITHOUT calling transferPlayback!
    devicesResponse = [{ id: 'other-speaker-99', name: 'Sonos', is_active: true }];
    const checkP1 = coordinator.checkConnectionOnResume();
    const checkP2 = coordinator.checkConnectionOnResume(); // coalesced with checkP1 (e.g. visibilitychange + pageshow)
    await vi.advanceTimersByTimeAsync(20);
    const [r1, r2] = await Promise.all([checkP1, checkP2]);
    expect(r1).toEqual({ action: 'reconnected', reason: 'device-missing' });
    expect(r2).toEqual({ action: 'reconnected', reason: 'device-missing' });
    expect(players).toHaveLength(2);
    expect(ctrl.getDeviceId()).toBe('sdk-dev-2');
    expect(transfers).toHaveLength(0); // NEVER hijacked the active speaker!
  });

  it('keeps the audio-only runtime kill-switch fully active on the rebuilt player instance', async () => {
    const onBlocked = vi.fn();
    const onTrackEnded = vi.fn();
    const ctrl = await initController({ onBlocked, onTrackEnded, autoAdvanceDelayMs: 200 });

    const reconnectP = ctrl.reconnect({ reason: 'recovery' });
    await vi.advanceTimersByTimeAsync(10);
    await reconnectP;

    const rebuiltPlayer = players[1];
    rebuiltPlayer.emit('player_state_changed', {
      paused: false,
      position: 0,
      duration: 1_200_000,
      track_window: { current_track: VIDEO_EP, next_tracks: [], previous_tracks: [] },
    });

    await vi.advanceTimersByTimeAsync(500);
    expect(rebuiltPlayer.pauses).toBe(1);
    expect(rebuiltPlayer.resumes).toBe(0);
    expect(onBlocked).toHaveBeenCalledTimes(1);
    expect(onTrackEnded).not.toHaveBeenCalled();
  });

  it('reports hasLiveState=false when SDK state has no loaded current_track', async () => {
    const ctrl = await initController();
    expect(ctrl.hasLiveState()).toBe(false);

    players[0].emit('player_state_changed', {
      paused: true,
      position: 0,
      duration: 0,
      track_window: { current_track: null, next_tracks: [], previous_tracks: [] },
    });
    expect(ctrl.hasLiveState()).toBe(false);

    players[0].emit('player_state_changed', {
      paused: true,
      position: 12_000,
      duration: 215_000,
      track_window: {
        current_track: { id: 't1', uri: 'spotify:track:t1', type: 'track', media_type: 'audio', name: 'Track 1' },
        next_tracks: [],
        previous_tracks: [],
      },
    });
    expect(ctrl.hasLiveState()).toBe(true);
  });
});

describe('last playback persistence, server fallback, resume payloads, and audio-only fail-closed guard', () => {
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

  const AUDIO_TRACK = {
    id: 'track-1',
    uri: 'spotify:track:track-1',
    type: 'track',
    media_type: 'audio',
    name: 'Midnight Signal',
    duration_ms: 215_000,
    artists: [{ name: 'The Oscillators' }],
    album: {
      name: 'Test Patterns',
      uri: 'spotify:album:album-1',
      images: [{ url: 'https://img.example/640.jpg', width: 640, height: 640 }],
    },
  };

  it('saves, loads, and clears playback snapshot with context, position, queue, and userId scoping', () => {
    const storage = createMemoryStorage();
    const snap = createPlaybackSnapshot({
      track: AUDIO_TRACK,
      contextUri: 'spotify:playlist:playlist-ok',
      positionMs: 75_400,
      durationMs: 215_000,
      queue: {
        contextUri: 'spotify:playlist:playlist-ok',
        uris: ['spotify:track:track-1', 'spotify:track:track-2'],
        index: 0,
        hasMore: false,
      },
      userId: 'user-1',
    });

    expect(snap).toBeTruthy();
    expect(saveLastPlayback(snap, storage)).toBe(true);
    expect(storage.getItem(LAST_PLAYBACK_STORAGE_KEY)).toBeTruthy();

    const loaded = loadLastPlayback({ userId: 'user-1', storage });
    expect(loaded).toMatchObject({
      userId: 'user-1',
      contextUri: 'spotify:playlist:playlist-ok',
      positionMs: 75_400,
      durationMs: 215_000,
      track: {
        uri: 'spotify:track:track-1',
        name: 'Midnight Signal',
        media_type: 'audio',
      },
      queue: {
        contextUri: 'spotify:playlist:playlist-ok',
        uris: ['spotify:track:track-1', 'spotify:track:track-2'],
        index: 0,
      },
    });

    // Different user does not see previous user's saved track.
    expect(loadLastPlayback({ userId: 'user-2', storage })).toBeNull();

    // Sign out clears storage completely.
    clearLastPlayback(storage);
    expect(storage.length).toBe(0);
    expect(loadLastPlayback({ userId: 'user-1', storage })).toBeNull();
  });

  it('rejects and purges video, non-audio, ad, or unverified episodes fail-closed from storage and server fallback', () => {
    const storage = createMemoryStorage();

    // Tampered video episode in localStorage is rejected and deleted.
    storage.setItem(
      LAST_PLAYBACK_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        userId: 'user-1',
        track: VIDEO_EP,
        positionMs: 10_000,
        durationMs: 1_200_000,
      }),
    );
    expect(loadLastPlayback({ userId: 'user-1', storage })).toBeNull();
    expect(storage.getItem(LAST_PLAYBACK_STORAGE_KEY)).toBeNull();

    // Persisted episode without explicit media_type === 'audio' is rejected fail-closed.
    storage.setItem(
      LAST_PLAYBACK_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        userId: 'user-1',
        track: { id: 'ep-1', uri: 'spotify:episode:ep-1', type: 'episode', name: 'Unknown Ep' },
        positionMs: 5_000,
      }),
    );
    expect(loadLastPlayback({ userId: 'user-1', storage })).toBeNull();
    expect(storage.getItem(LAST_PLAYBACK_STORAGE_KEY)).toBeNull();

    // Server fallback (GET /me/player): accepts music tracks and audio-only show episodes, rejects video/mixed/ads/local.
    expect(
      snapshotFromServerPlayback(
        {
          currently_playing_type: 'track',
          progress_ms: 42_000,
          context: { uri: 'spotify:album:album-1' },
          item: { ...AUDIO_TRACK, media_type: undefined, is_local: false },
        },
        { userId: 'user-1' },
      ),
    ).toMatchObject({
      contextUri: 'spotify:album:album-1',
      positionMs: 42_000,
      track: { uri: 'spotify:track:track-1', type: 'track', media_type: 'audio' },
    });

    expect(
      snapshotFromServerPlayback({
        currently_playing_type: 'episode',
        progress_ms: 10_000,
        item: {
          id: 'ep-vid',
          uri: 'spotify:episode:ep-vid',
          type: 'episode',
          name: 'Video Podcast',
          show: { media_type: 'video', name: 'Video Show' },
        },
      }),
    ).toBeNull();

    expect(
      snapshotFromServerPlayback({
        currently_playing_type: 'episode',
        progress_ms: 10_000,
        item: {
          id: 'ep-mixed',
          uri: 'spotify:episode:ep-mixed',
          type: 'episode',
          name: 'Mixed Podcast',
          show: { media_type: 'mixed', name: 'Mixed Show' },
        },
      }),
    ).toBeNull();

    expect(
      snapshotFromServerPlayback({
        currently_playing_type: 'ad',
        progress_ms: 5_000,
        item: { ...AUDIO_TRACK },
      }),
    ).toBeNull();

    expect(
      snapshotFromServerPlayback({
        currently_playing_type: 'track',
        progress_ms: 5_000,
        item: { ...AUDIO_TRACK, is_local: true },
      }),
    ).toBeNull();
  });

  it('builds PUT /me/player/play resume payloads with context+offset+position_ms and handles non-offsettable contexts and end-of-track clamping', () => {
    expect(isOffsettableContextUri('spotify:playlist:playlist-ok')).toBe(true);
    expect(isOffsettableContextUri('spotify:album:album-1')).toBe(true);
    expect(isOffsettableContextUri('spotify:user:alice:playlist:pl1')).toBe(true);
    expect(isOffsettableContextUri('spotify:artist:artist-1')).toBe(false);
    expect(isOffsettableContextUri('spotify:user:alice:collection')).toBe(false);

    expect(
      buildResumePlayPayload({
        trackUri: 'spotify:track:track-1',
        contextUri: 'spotify:playlist:playlist-ok',
        positionMs: 83_000,
        durationMs: 215_000,
        track: AUDIO_TRACK,
      }),
    ).toEqual({
      context_uri: 'spotify:playlist:playlist-ok',
      offset: { uri: 'spotify:track:track-1' },
      position_ms: 83_000,
    });

    // Non-offsettable context falls back to uris + position_ms (avoids Spotify 400).
    expect(
      buildResumePlayPayload({
        trackUri: 'spotify:track:track-1',
        contextUri: 'spotify:artist:artist-1',
        positionMs: 30_000,
        durationMs: 215_000,
        track: AUDIO_TRACK,
      }),
    ).toEqual({
      uris: ['spotify:track:track-1'],
      position_ms: 30_000,
    });

    // At or past end of track resets position_ms to 0.
    expect(
      buildResumePlayPayload({
        trackUri: 'spotify:track:track-1',
        contextUri: 'spotify:album:album-1',
        positionMs: 215_000,
        durationMs: 215_000,
        track: AUDIO_TRACK,
      }),
    ).toEqual({
      context_uri: 'spotify:album:album-1',
      offset: { uri: 'spotify:track:track-1' },
      position_ms: 0,
    });

    // Blocked track returns null.
    expect(
      buildResumePlayPayload({
        trackUri: VIDEO_EP.uri,
        contextUri: 'spotify:playlist:playlist-ok',
        positionMs: 10_000,
        durationMs: 1_200_000,
        track: VIDEO_EP,
      }),
    ).toBeNull();
  });
});

describe('long-session token expiry, playback_error/authentication_error recovery, and loop prevention', () => {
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

  let players: TokenAwareFakePlayer[] = [];
  let deviceSeq = 1;
  let localStorageMock: Storage;
  let fetchMock: ReturnType<typeof vi.fn>;
  let nextBehavior: {
    emitAfterReady?: { event: string; payload: any } | null;
    failConnect?: boolean;
  } = {};

  class TokenAwareFakePlayer {
    options: Record<string, any>;
    listeners = new Map<string, Set<(payload: any) => void>>();
    state: any = null;
    deviceId: string | null = null;
    tokens: string[] = [];
    disconnected = false;
    activates = 0;
    pauses = 0;

    constructor(options: Record<string, any>) {
      this.options = options;
      players.push(this);
    }

    addListener(event: string, cb: (payload: any) => void) {
      if (!this.listeners.has(event)) this.listeners.set(event, new Set());
      this.listeners.get(event)!.add(cb);
    }

    removeListener(event: string, cb: (payload: any) => void) {
      this.listeners.get(event)?.delete(cb);
    }

    emit(event: string, payload?: any) {
      if (event === 'player_state_changed') this.state = payload;
      for (const cb of [...(this.listeners.get(event) || [])]) cb(payload);
    }

    requestToken(): Promise<string> {
      return new Promise((resolve) => {
        this.options.getOAuthToken((token: string) => {
          this.tokens.push(token);
          resolve(token);
        });
      });
    }

    async connect() {
      const behavior = { ...nextBehavior };
      if (behavior.failConnect) return false;
      await this.requestToken();
      if (this.disconnected) return true;
      const assigned = `sdk-session-${deviceSeq++}`;
      setTimeout(() => {
        if (this.disconnected) return;
        this.deviceId = assigned;
        this.emit('ready', { device_id: assigned });
        if (behavior.emitAfterReady) {
          const { event, payload } = behavior.emitAfterReady;
          setTimeout(() => {
            if (!this.disconnected) this.emit(event, payload);
          }, 0);
        }
      }, 0);
      return true;
    }

    disconnect() {
      this.disconnected = true;
    }

    async activateElement() {
      this.activates += 1;
    }

    async pause() {
      this.pauses += 1;
    }

    async getCurrentState() {
      return this.state;
    }
  }

  function seedSession(overrides: Record<string, unknown> = {}) {
    localStorageMock.setItem(
      'tonspur_session',
      JSON.stringify({
        accessToken: 'access-1',
        refreshToken: 'refresh-1',
        expiresAt: Date.now() + 3_600_000,
        scope: 'streaming',
        ...overrides,
      }),
    );
  }

  beforeEach(() => {
    vi.useFakeTimers();
    players = [];
    deviceSeq = 1;
    nextBehavior = {};
    localStorageMock = createMemoryStorage();
    fetchMock = vi.fn();
    vi.stubGlobal('localStorage', localStorageMock);
    vi.stubGlobal('sessionStorage', createMemoryStorage());
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('window', { Spotify: { Player: TokenAwareFakePlayer } });
    vi.stubGlobal('document', { hidden: false, visibilityState: 'visible' });
    clearSession();
  });

  afterEach(() => {
    clearSession();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('classifies recoverable SDK errors accurately', () => {
    expect(isRecoverableSdkError('playback_error', 'Playback error')).toBe(true);
    expect(isRecoverableSdkError('authentication_error', 'Authentication failed')).toBe(true);
    expect(isRecoverableSdkError('authentication_error', 'Invalid token scopes.')).toBe(false);
    expect(isRecoverableSdkError('account_error', 'Premium required')).toBe(false);
    expect(isRecoverableSdkError('initialization_error', 'DRM missing')).toBe(false);
  });

  it('never returns the same token twice when SDK re-requests getOAuthToken (prevents TRANSPORT_STALE_TOKEN)', async () => {
    seedSession({ accessToken: 'access-1', refreshToken: 'refresh-1', expiresAt: Date.now() + 3_600_000 });
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({ access_token: 'access-2', refresh_token: 'refresh-2', expires_in: 3600 }),
        { status: 200 },
      ),
    );

    const ctrl = createPlayerController(TEST_CONFIG, { readyTimeoutMs: 5000 });
    const initP = ctrl.init();
    await vi.advanceTimersByTimeAsync(10);
    await initP;
    expect(players[0].tokens).toEqual(['access-1']);
    expect(fetchMock).toHaveBeenCalledTimes(0);

    // SDK asks getOAuthToken a second time even while expiresAt is still > 60s away (e.g. 59 min or 401 retry).
    const secondToken = await players[0].requestToken();
    expect(secondToken).toBe('access-2');
    expect(players[0].tokens).toEqual(['access-1', 'access-2']);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('recovers from expired token + playback_error by refreshing token, rebuilding player silently, and keeping kill-switch active', async () => {
    seedSession({ accessToken: 'access-1', refreshToken: 'refresh-1', expiresAt: Date.now() + 3_600_000 });
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({ access_token: 'access-2', refresh_token: 'refresh-2', expires_in: 3600 }),
        { status: 200 },
      ),
    );

    const onBlocked = vi.fn();
    const onRecovered = vi.fn();
    const onRecoveryFailed = vi.fn();
    let coordinator: any;

    const ctrl = createPlayerController(TEST_CONFIG, {
      readyTimeoutMs: 5000,
      onBlocked,
      onRecoverableError: (info: any) => {
        coordinator.recoverFromPlayerError(info);
      },
    });
    const transfers: string[] = [];
    coordinator = createDeviceRecoveryCoordinator({
      playerCtrl: ctrl,
      getDevices: async () => ({ devices: [] }),
      transferPlayback: async (devId: string) => {
        transfers.push(devId);
      },
      onRecovered,
      onRecoveryFailed,
    });

    const initP = ctrl.init();
    await vi.advanceTimersByTimeAsync(10);
    await initP;
    expect(ctrl.getDeviceId()).toBe('sdk-session-1');

    // Simulate 60 minutes passing -> token expired -> SDK emits playback_error.
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    players[0].emit('playback_error', { message: 'Playback error' });
    await vi.advanceTimersByTimeAsync(20);

    expect(players).toHaveLength(2);
    expect(players[0].disconnected).toBe(true);
    expect(players[1].tokens).toEqual(['access-2']);
    expect(ctrl.getDeviceId()).toBe('sdk-session-2');
    expect(loadSession()?.accessToken).toBe('access-2');
    // Silent rebuild: no automatic transfer/autoplay!
    expect(transfers).toHaveLength(0);
    expect(onRecovered).toHaveBeenCalledTimes(1);
    expect(onRecoveryFailed).not.toHaveBeenCalled();

    // Audio-only kill-switch stays active on the rebuilt player.
    players[1].emit('player_state_changed', {
      paused: false,
      position: 0,
      duration: 1_200_000,
      track_window: { current_track: VIDEO_EP, next_tracks: [], previous_tracks: [] },
    });
    expect(players[1].pauses).toBe(1);
    expect(onBlocked).toHaveBeenCalledTimes(1);
  });

  it('bounds automatic error recovery on persistent playback_error without looping and surfaces failure cleanly', async () => {
    seedSession({ accessToken: 'access-1', refreshToken: 'refresh-1', expiresAt: Date.now() + 3_600_000 });
    let tokenSeq = 2;
    fetchMock.mockImplementation(async () =>
      new Response(
        JSON.stringify({
          access_token: `access-${tokenSeq}`,
          refresh_token: `refresh-${tokenSeq++}`,
          expires_in: 3600,
        }),
        { status: 200 },
      ),
    );

    const onRecoveryFailed = vi.fn();
    let coordinator: any;
    const ctrl = createPlayerController(TEST_CONFIG, {
      readyTimeoutMs: 5000,
      onRecoverableError: (info: any) => {
        coordinator.recoverFromPlayerError(info);
      },
    });
    coordinator = createDeviceRecoveryCoordinator({
      playerCtrl: ctrl,
      getDevices: async () => ({ devices: [] }),
      transferPlayback: async () => {},
      onRecoveryFailed,
      maxErrorRecoveries: 2,
    });

    const initP = ctrl.init();
    await vi.advanceTimersByTimeAsync(10);
    await initP;

    // Every rebuilt player immediately fails with playback_error.
    nextBehavior = { emitAfterReady: { event: 'playback_error', payload: { message: 'DRM broken' } } };
    players[0].emit('playback_error', { message: 'DRM broken' });

    await vi.advanceTimersByTimeAsync(500);

    // 1 initial + 2 bounded automatic recoveries = 3 players total; no infinite loop!
    expect(players).toHaveLength(3);
    expect(ctrl.getDeviceId()).toBeNull();
    expect(ctrl.hasLiveState()).toBe(false);
    expect(onRecoveryFailed).toHaveBeenCalledTimes(1);
    expect(onRecoveryFailed.mock.calls[0][0]).toMatchObject({
      type: 'playback_error',
      exhausted: true,
    });
  });

  it('stops recovery immediately on invalid_grant (AuthError) without looping', async () => {
    seedSession({ accessToken: 'access-1', refreshToken: 'refresh-1', expiresAt: Date.now() + 3_600_000 });
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 }),
    );

    const onRecoveryFailed = vi.fn();
    let coordinator: any;
    const ctrl = createPlayerController(TEST_CONFIG, {
      readyTimeoutMs: 5000,
      onRecoverableError: (info: any) => {
        coordinator.recoverFromPlayerError(info);
      },
    });
    coordinator = createDeviceRecoveryCoordinator({
      playerCtrl: ctrl,
      getDevices: async () => ({ devices: [] }),
      transferPlayback: async () => {},
      onRecoveryFailed,
    });

    const initP = ctrl.init();
    await vi.advanceTimersByTimeAsync(10);
    await initP;

    seedSession({ accessToken: 'access-1', refreshToken: 'refresh-1', expiresAt: Date.now() - 10_000 });
    players[0].emit('authentication_error', { message: 'Authentication failed' });
    await vi.advanceTimersByTimeAsync(50);

    expect(players).toHaveLength(1);
    expect(onRecoveryFailed).toHaveBeenCalledTimes(1);
    expect(onRecoveryFailed.mock.calls[0][0].error).toBeInstanceOf(AuthError);
    expect(loadSession()).toBeNull();
  });

  it('proactively rebuilds on checkConnectionOnResume when token expired during long pause without interrupting active playback', async () => {
    seedSession({ accessToken: 'access-1', refreshToken: 'refresh-1', expiresAt: Date.now() + 3_600_000 });
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({ access_token: 'access-2', refresh_token: 'refresh-2', expires_in: 3600 }),
        { status: 200 },
      ),
    );

    const transfers: string[] = [];
    const ctrl = createPlayerController(TEST_CONFIG, { readyTimeoutMs: 5000 });
    const coordinator = createDeviceRecoveryCoordinator({
      playerCtrl: ctrl,
      getDevices: async () => ({ devices: [{ id: 'sdk-session-1', is_active: false }] }),
      transferPlayback: async (devId: string) => {
        transfers.push(devId);
      },
    });

    const initP = ctrl.init();
    await vi.advanceTimersByTimeAsync(10);
    await initP;

    // 1. Active playback running even after 56 min -> NEVER interrupt!
    players[0].emit('player_state_changed', {
      paused: false,
      position: 10_000,
      duration: 200_000,
      track_window: {
        current_track: { id: 't1', uri: 'spotify:track:t1', type: 'track', media_type: 'audio' },
      },
    });
    await vi.advanceTimersByTimeAsync(56 * 60_000);
    expect(await coordinator.checkConnectionOnResume()).toEqual({ action: 'none', reason: 'local-playing' });
    expect(players).toHaveLength(1);

    // 2. Paused locally after token expiry -> silently refreshes token and rebuilds player without transfer!
    players[0].emit('player_state_changed', {
      paused: true,
      position: 10_000,
      duration: 200_000,
      track_window: {
        current_track: { id: 't1', uri: 'spotify:track:t1', type: 'track', media_type: 'audio' },
      },
    });
    const resP = coordinator.checkConnectionOnResume();
    await vi.advanceTimersByTimeAsync(20);
    await expect(resP).resolves.toEqual({ action: 'reconnected', reason: 'token-expired' });
    expect(players).toHaveLength(2);
    expect(players[1].tokens).toEqual(['access-2']);
    expect(transfers).toHaveLength(0);
  });

  it('removes a stale real Spotify SDK iframe and reloads the script when reloadSdk is requested', async () => {
    seedSession({ accessToken: 'access-1', refreshToken: 'refresh-1', expiresAt: Date.now() + 3_600_000 });
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({ access_token: 'access-2', refresh_token: 'refresh-2', expires_in: 3600 }),
        { status: 200 },
      ),
    );

    const fakeIframe = { remove: vi.fn() };
    const fakeScript = {
      getAttribute: (name: string) => (name === 'src' ? TEST_CONFIG.sdkUrl : null),
      remove: vi.fn(),
    };
    const appendedScripts: any[] = [];
    const docStub: any = {
      hidden: false,
      visibilityState: 'visible',
      querySelectorAll: (sel: string) => {
        if (sel.includes('iframe')) return [fakeIframe];
        if (sel.includes('script')) return [fakeScript];
        return [];
      },
      createElement: (tag: string) => ({ tagName: tag.toUpperCase(), src: '', async: false }),
      head: {
        appendChild: (el: any) => {
          appendedScripts.push(el);
          setTimeout(() => {
            (globalThis.window as any).Spotify = { Player: TokenAwareFakePlayer };
            (globalThis.window as any).onSpotifyWebPlaybackSDKReady?.();
          }, 0);
        },
      },
    };
    vi.stubGlobal('document', docStub);

    const ctrl = createPlayerController(TEST_CONFIG, { readyTimeoutMs: 5000 });
    const initP = ctrl.init();
    await vi.advanceTimersByTimeAsync(10);
    await initP;

    const reconnectP = ctrl.reconnect({
      activate: false,
      reason: 'error-recovery',
      forceTokenRefresh: true,
      reloadSdk: true,
    });
    await vi.advanceTimersByTimeAsync(20);
    await expect(reconnectP).resolves.toBe('sdk-session-2');

    expect(fakeIframe.remove).toHaveBeenCalledTimes(1);
    expect(fakeScript.remove).toHaveBeenCalledTimes(1);
    expect(appendedScripts).toHaveLength(1);
    expect(appendedScripts[0].src).toBe(TEST_CONFIG.sdkUrl);
    expect(players[1].tokens).toEqual(['access-2']);
  });
});
