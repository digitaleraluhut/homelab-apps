import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Unit tests for playlist auto-advance detection, context queue resolution,
// iOS Safari activation/autoplay handling, and audio-only kill-switch invariants.
import {
  computePlaybackPosition,
  createPlayerController,
  hasLikelyEnded,
  resolveNextAdvanceAction,
  syncContextQueue,
  // @ts-expect-error Plain browser ES modules without .d.ts declarations
} from '../web/player.js';

const TEST_CONFIG = {
  clientId: 'client-123',
  redirectUri: 'https://tonspur.example.org/callback',
  accountsBase: 'https://accounts.spotify.com',
  apiBase: 'https://api.spotify.com/v1',
  sdkUrl: 'https://sdk.scdn.co/spotify-player.js',
};

const TRACK_1 = {
  id: 'track-1',
  uri: 'spotify:track:track-1',
  type: 'track',
  media_type: 'audio',
  name: 'Midnight Signal',
  duration_ms: 215_000,
};

const TRACK_2 = {
  id: 'track-2',
  uri: 'spotify:track:track-2',
  type: 'track',
  media_type: 'audio',
  name: 'Analog Drift',
  duration_ms: 198_000,
};

const AUDIO_EP = {
  id: 'ep-audio-1',
  uri: 'spotify:episode:ep-audio-1',
  type: 'episode',
  media_type: 'audio',
  name: 'Episode 1: Tape Hiss',
  duration_ms: 1_800_000,
};

const VIDEO_EP = {
  id: 'ep-video-1',
  uri: 'spotify:episode:ep-video-1',
  type: 'episode',
  media_type: 'video',
  name: 'Sneaky Video Episode',
  duration_ms: 1_200_000,
};

describe('hasLikelyEnded', () => {
  it('detects end when current_track appears in previous_tracks', () => {
    const prev = { uri: TRACK_1.uri, id: TRACK_1.id, duration: 215_000, position: 0, maxPosition: 0, timestamp: 1000 };
    const state = {
      paused: true,
      position: 0,
      duration: 215_000,
      track_window: { current_track: TRACK_1, previous_tracks: [TRACK_1], next_tracks: [TRACK_2] },
    };
    expect(hasLikelyEnded(prev, state, 1200)).toBe(true);
  });

  it('detects end when track progressed (>0) and reset to paused position 0', () => {
    const prev = { uri: TRACK_1.uri, id: TRACK_1.id, duration: 215_000, position: 5000, maxPosition: 5000, timestamp: 1000 };
    const state = {
      paused: true,
      position: 0,
      duration: 215_000,
      track_window: { current_track: TRACK_1, previous_tracks: [], next_tracks: [TRACK_2] },
    };
    expect(hasLikelyEnded(prev, state, 1200)).toBe(true);
  });

  it('detects end when elapsed playback time reaches track duration without intermediate events', () => {
    const prev = { uri: TRACK_1.uri, id: TRACK_1.id, duration: 215_000, position: 0, maxPosition: 0, timestamp: 10_000 };
    const state = {
      paused: true,
      position: 0,
      duration: 215_000,
      track_window: { current_track: TRACK_1, previous_tracks: [], next_tracks: [TRACK_2] },
    };
    expect(hasLikelyEnded(prev, state, 10_000 + 214_500)).toBe(true);
  });

  it('does NOT misclassify immediate autoplay pause at 0:00 as track end', () => {
    const prev = { uri: TRACK_1.uri, id: TRACK_1.id, duration: 215_000, position: 0, maxPosition: 0, timestamp: 10_000 };
    const state = {
      paused: true,
      position: 0,
      duration: 215_000,
      track_window: { current_track: TRACK_1, previous_tracks: [], next_tracks: [TRACK_2] },
    };
    expect(hasLikelyEnded(prev, state, 10_150)).toBe(false);
  });

  it('for state=null, only treats near-duration as track end (never mid-track device transfer)', () => {
    const midTrack = { uri: TRACK_1.uri, id: TRACK_1.id, duration: 215_000, position: 45_000, maxPosition: 45_000, timestamp: 10_000 };
    expect(hasLikelyEnded(midTrack, null, 11_000)).toBe(false);
    expect(hasLikelyEnded(midTrack, null, 10_000 + 170_000)).toBe(true);
  });
});

describe('computePlaybackPosition', () => {
  it('advances while playing, stays fixed when paused, and clamps to duration', () => {
    expect(computePlaybackPosition(null, 5000)).toBe(0);
    expect(
      computePlaybackPosition(
        { hasTrack: false, paused: false, durationMs: 200_000, basePositionMs: 10_000, baseTimestampMs: 1000 },
        5000,
      ),
    ).toBe(0);
    expect(
      computePlaybackPosition(
        { hasTrack: true, paused: true, durationMs: 200_000, basePositionMs: 45_000, baseTimestampMs: 1000 },
        10_000,
      ),
    ).toBe(45_000);
    expect(
      computePlaybackPosition(
        { hasTrack: true, paused: false, durationMs: 200_000, basePositionMs: 45_000, baseTimestampMs: 1000 },
        4500,
      ),
    ).toBe(48_500);
    expect(
      computePlaybackPosition(
        { hasTrack: true, paused: false, durationMs: 200_000, basePositionMs: 198_000, baseTimestampMs: 1000 },
        10_000,
      ),
    ).toBe(200_000);
  });
});

describe('syncContextQueue and resolveNextAdvanceAction', () => {
  const plUri = 'spotify:playlist:playlist-ok';

  it('prefers sdk-next when SDK next_tracks matches the next allowed playlist item', () => {
    const queue = { contextUri: plUri, uris: [TRACK_1.uri, TRACK_2.uri, AUDIO_EP.uri], index: 0, hasMore: false };
    const finished = { uri: TRACK_1.uri, contextUri: plUri, nextTracks: [TRACK_2], disallowSkipNext: false };
    const state = {
      context: { uri: plUri },
      track_window: { current_track: TRACK_1, next_tracks: [TRACK_2], previous_tracks: [TRACK_1] },
      disallows: {},
    };
    expect(resolveNextAdvanceAction(queue, finished, state)).toEqual({
      type: 'sdk-next',
      nextIndex: 1,
      payload: { context_uri: plUri, offset: { uri: TRACK_2.uri } },
    });
  });

  it('falls back to play-offset when SDK next_tracks is empty or state is null', () => {
    const queue = { contextUri: plUri, uris: [TRACK_1.uri, TRACK_2.uri, AUDIO_EP.uri], index: 1, hasMore: false };
    const finished = { uri: TRACK_2.uri, contextUri: plUri, nextTracks: [], disallowSkipNext: false };
    expect(resolveNextAdvanceAction(queue, finished, null)).toEqual({
      type: 'play-offset',
      nextIndex: 2,
      payload: { context_uri: plUri, offset: { uri: AUDIO_EP.uri } },
    });
  });

  it('skips filtered-out video episode in queue by jumping to next allowed item with play-offset', () => {
    const queue = { contextUri: plUri, uris: [TRACK_1.uri, TRACK_2.uri], index: 0, hasMore: false };
    const finished = { uri: TRACK_1.uri, contextUri: plUri, nextTracks: [VIDEO_EP], disallowSkipNext: false };
    const state = {
      context: { uri: plUri },
      track_window: { current_track: TRACK_1, next_tracks: [VIDEO_EP], previous_tracks: [TRACK_1] },
      disallows: {},
    };
    expect(resolveNextAdvanceAction(queue, finished, state)).toEqual({
      type: 'play-offset',
      nextIndex: 1,
      payload: { context_uri: plUri, offset: { uri: TRACK_2.uri } },
    });
  });

  it('stops cleanly at the end of allowed playlist items when hasMore is false (does not advance into trailing video)', () => {
    const queue = { contextUri: plUri, uris: [TRACK_1.uri, AUDIO_EP.uri], index: 1, hasMore: false };
    const finished = { uri: AUDIO_EP.uri, contextUri: plUri, nextTracks: [VIDEO_EP], disallowSkipNext: false };
    const state = {
      context: { uri: plUri },
      track_window: { current_track: AUDIO_EP, next_tracks: [VIDEO_EP], previous_tracks: [AUDIO_EP] },
      disallows: {},
    };
    expect(resolveNextAdvanceAction(queue, finished, state)).toEqual({ type: 'none' });
  });

  it('does not advance standalone tracks without context', () => {
    const finished = { uri: TRACK_1.uri, contextUri: null, nextTracks: [], disallowSkipNext: false };
    const state = {
      context: { uri: null },
      track_window: { current_track: TRACK_1, next_tracks: [], previous_tracks: [TRACK_1] },
      disallows: {},
    };
    expect(resolveNextAdvanceAction(null, finished, state)).toEqual({ type: 'none' });
  });

  it('clears queue when context URI switches away, and advances index forward on duplicate tracks', () => {
    const queue = { contextUri: plUri, uris: [TRACK_1.uri, TRACK_2.uri, TRACK_1.uri], index: 1, hasMore: false };
    const synced = syncContextQueue(queue, {
      context: { uri: plUri },
      track_window: { current_track: TRACK_1 },
    });
    expect(synced.index).toBe(2);

    const switched = syncContextQueue(queue, {
      context: { uri: 'spotify:album:other' },
      track_window: { current_track: TRACK_1 },
    });
    expect(switched).toBeNull();
  });
});

describe('createPlayerController auto-advance and kill-switch invariants', () => {
  class MockPlayer {
    options: Record<string, unknown>;
    listeners = new Map<string, Set<(payload: any) => void>>();
    pauses = 0;
    resumes = 0;
    activates = 0;
    nexts = 0;
    toggles = 0;

    constructor(options: Record<string, unknown>) {
      this.options = options;
      lastPlayer = this;
    }
    addListener(event: string, cb: (payload: any) => void) {
      if (!this.listeners.has(event)) this.listeners.set(event, new Set());
      this.listeners.get(event)!.add(cb);
    }
    emit(event: string, payload?: any) {
      for (const cb of this.listeners.get(event) || []) cb(payload);
    }
    async connect() {
      this.emit('ready', { device_id: 'mock-dev-1' });
      return true;
    }
    disconnect() {}
    async activateElement() {
      this.activates += 1;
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
    async previousTrack() {}
    async seek() {}
  }

  let lastPlayer: MockPlayer | null = null;

  beforeEach(() => {
    vi.useFakeTimers();
    lastPlayer = null;
    vi.stubGlobal('window', {
      Spotify: { Player: MockPlayer },
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('enables MediaSession, exposes activateElement, and fires onTrackEnded after grace delay when stalled', async () => {
    const onTrackEnded = vi.fn();
    const ctrl = createPlayerController(TEST_CONFIG, { onTrackEnded, autoAdvanceDelayMs: 200 });
    await ctrl.init();

    expect(lastPlayer!.options.enableMediaSession).toBe(true);
    await ctrl.activateElement();
    expect(lastPlayer!.activates).toBe(1);

    lastPlayer!.emit('player_state_changed', {
      paused: false,
      position: 10_000,
      duration: 215_000,
      timestamp: 1000,
      context: { uri: 'spotify:playlist:pl-1' },
      track_window: { current_track: TRACK_1, next_tracks: [TRACK_2], previous_tracks: [] },
    });
    lastPlayer!.emit('player_state_changed', {
      paused: true,
      position: 0,
      duration: 215_000,
      timestamp: 2000,
      context: { uri: 'spotify:playlist:pl-1' },
      track_window: { current_track: TRACK_1, next_tracks: [TRACK_2], previous_tracks: [TRACK_1] },
    });

    vi.advanceTimersByTime(100);
    expect(onTrackEnded).not.toHaveBeenCalled();
    vi.advanceTimersByTime(150);
    expect(onTrackEnded).toHaveBeenCalledTimes(1);
    expect(onTrackEnded.mock.calls[0][0].finishedTrack.uri).toBe(TRACK_1.uri);
  });

  it('cancels pending auto-advance if SDK natively moves to the next track (no double-skip)', async () => {
    const onTrackEnded = vi.fn();
    const ctrl = createPlayerController(TEST_CONFIG, { onTrackEnded, autoAdvanceDelayMs: 200 });
    await ctrl.init();

    lastPlayer!.emit('player_state_changed', {
      paused: false,
      position: 210_000,
      duration: 215_000,
      track_window: { current_track: TRACK_1, next_tracks: [TRACK_2], previous_tracks: [] },
    });
    lastPlayer!.emit('player_state_changed', {
      paused: true,
      position: 0,
      duration: 215_000,
      track_window: { current_track: TRACK_1, next_tracks: [TRACK_2], previous_tracks: [TRACK_1] },
    });

    vi.advanceTimersByTime(100);
    // SDK natively starts track 2 before grace delay expires.
    lastPlayer!.emit('player_state_changed', {
      paused: false,
      position: 0,
      duration: 198_000,
      track_window: { current_track: TRACK_2, next_tracks: [], previous_tracks: [TRACK_1] },
    });

    vi.advanceTimersByTime(500);
    expect(onTrackEnded).not.toHaveBeenCalled();
  });

  it('does NOT auto-advance when the user manually pauses', async () => {
    const onTrackEnded = vi.fn();
    const ctrl = createPlayerController(TEST_CONFIG, { onTrackEnded, autoAdvanceDelayMs: 200 });
    await ctrl.init();

    lastPlayer!.emit('player_state_changed', {
      paused: false,
      position: 5000,
      duration: 215_000,
      track_window: { current_track: TRACK_1, next_tracks: [TRACK_2], previous_tracks: [] },
    });
    await ctrl.togglePlay(); // User clicks pause -> activates element + marks userPaused
    lastPlayer!.emit('player_state_changed', {
      paused: true,
      position: 0,
      duration: 215_000,
      track_window: { current_track: TRACK_1, next_tracks: [TRACK_2], previous_tracks: [] },
    });

    vi.advanceTimersByTime(500);
    expect(onTrackEnded).not.toHaveBeenCalled();
  });

  it('does NOT auto-advance after manual seek to start (0) or directly to track end', async () => {
    const onTrackEnded = vi.fn();
    const ctrl = createPlayerController(TEST_CONFIG, { onTrackEnded, autoAdvanceDelayMs: 200 });
    await ctrl.init();

    // 1. Playing at 60s, user seeks to end -> SDK settles at paused@0 without resuming.
    lastPlayer!.emit('player_state_changed', {
      paused: false,
      position: 60_000,
      duration: 215_000,
      track_window: { current_track: TRACK_1, next_tracks: [TRACK_2], previous_tracks: [] },
    });
    await ctrl.seek(215_000);
    lastPlayer!.emit('player_state_changed', {
      paused: true,
      position: 0,
      duration: 215_000,
      track_window: { current_track: TRACK_1, next_tracks: [TRACK_2], previous_tracks: [TRACK_1] },
    });
    vi.advanceTimersByTime(500);
    expect(onTrackEnded).not.toHaveBeenCalled();

    // 2. Playing at 60s, user seeks back to 0:00 -> transient paused@0 must not false-skip.
    lastPlayer!.emit('player_state_changed', {
      paused: false,
      position: 60_000,
      duration: 215_000,
      track_window: { current_track: TRACK_1, next_tracks: [TRACK_2], previous_tracks: [] },
    });
    await ctrl.seek(0);
    lastPlayer!.emit('player_state_changed', {
      paused: true,
      position: 0,
      duration: 215_000,
      track_window: { current_track: TRACK_1, next_tracks: [TRACK_2], previous_tracks: [] },
    });
    vi.advanceTimersByTime(500);
    expect(onTrackEnded).not.toHaveBeenCalled();

    // 3. After seeking mid-track and resuming playback, normal track end still advances.
    lastPlayer!.emit('player_state_changed', {
      paused: false,
      position: 180_000,
      duration: 215_000,
      track_window: { current_track: TRACK_1, next_tracks: [TRACK_2], previous_tracks: [] },
    });
    lastPlayer!.emit('player_state_changed', {
      paused: true,
      position: 0,
      duration: 215_000,
      track_window: { current_track: TRACK_1, next_tracks: [TRACK_2], previous_tracks: [TRACK_1] },
    });
    vi.advanceTimersByTime(250);
    expect(onTrackEnded).toHaveBeenCalledTimes(1);
  });

  it('attempts a single resume if SDK moves to an allowed next track in paused state at 0:00', async () => {
    const onTrackEnded = vi.fn();
    const ctrl = createPlayerController(TEST_CONFIG, { onTrackEnded, autoAdvanceDelayMs: 200 });
    await ctrl.init();

    lastPlayer!.emit('player_state_changed', {
      paused: false,
      position: 210_000,
      duration: 215_000,
      track_window: { current_track: TRACK_1, next_tracks: [TRACK_2], previous_tracks: [] },
    });
    // SDK loaded TRACK_2, but Safari left it paused at position 0.
    lastPlayer!.emit('player_state_changed', {
      paused: true,
      position: 0,
      duration: 198_000,
      track_window: { current_track: TRACK_2, next_tracks: [], previous_tracks: [TRACK_1] },
    });

    vi.advanceTimersByTime(250);
    expect(lastPlayer!.resumes).toBe(1);
    expect(onTrackEnded).not.toHaveBeenCalled();
  });

  it('NEVER resumes or auto-advances when the next track is blocked by the audio-only kill-switch', async () => {
    const onTrackEnded = vi.fn();
    const onBlocked = vi.fn();
    const onAutoplayFailed = vi.fn();
    const ctrl = createPlayerController(TEST_CONFIG, {
      onTrackEnded,
      onBlocked,
      onAutoplayFailed,
      autoAdvanceDelayMs: 200,
    });
    await ctrl.init();

    lastPlayer!.emit('player_state_changed', {
      paused: false,
      position: 210_000,
      duration: 215_000,
      track_window: { current_track: TRACK_1, next_tracks: [VIDEO_EP], previous_tracks: [] },
    });
    // Next track is a video episode -> kill-switch must pause and never resume/advance.
    lastPlayer!.emit('player_state_changed', {
      paused: true,
      position: 0,
      duration: 1_200_000,
      track_window: { current_track: VIDEO_EP, next_tracks: [TRACK_2], previous_tracks: [TRACK_1] },
    });
    lastPlayer!.emit('autoplay_failed');

    vi.advanceTimersByTime(1000);
    expect(lastPlayer!.pauses).toBe(1);
    expect(lastPlayer!.resumes).toBe(0);
    expect(onBlocked).toHaveBeenCalledTimes(1);
    expect(onTrackEnded).not.toHaveBeenCalled();
    expect(onAutoplayFailed).not.toHaveBeenCalled();
  });

  it('still auto-advances when seeking near track end without any intermediate player_state_changed', async () => {
    const onTrackEnded = vi.fn();
    const ctrl = createPlayerController(TEST_CONFIG, { onTrackEnded, autoAdvanceDelayMs: 200 });
    await ctrl.init();

    // Track 1 is playing near the beginning.
    lastPlayer!.emit('player_state_changed', {
      paused: false,
      position: 10_000,
      duration: 215_000,
      timestamp: Date.now(),
      context: { uri: 'spotify:playlist:pl-1' },
      track_window: { current_track: TRACK_1, next_tracks: [TRACK_2], previous_tracks: [] },
    });

    // User seeks 5s before end; SDK emits NO player_state_changed for the seek.
    await ctrl.seek(210_000);

    // 5s later the track finishes and SDK settles at paused@0.
    vi.advanceTimersByTime(5000);
    lastPlayer!.emit('player_state_changed', {
      paused: true,
      position: 0,
      duration: 215_000,
      timestamp: Date.now(),
      context: { uri: 'spotify:playlist:pl-1' },
      track_window: { current_track: TRACK_1, next_tracks: [TRACK_2], previous_tracks: [TRACK_1] },
    });

    vi.advanceTimersByTime(250);
    expect(onTrackEnded).toHaveBeenCalledTimes(1);
    expect(onTrackEnded.mock.calls[0][0].finishedTrack.uri).toBe(TRACK_1.uri);
  });

  it('also auto-advances on state=null after seeking near end once remaining duration elapses', async () => {
    const onTrackEnded = vi.fn();
    const ctrl = createPlayerController(TEST_CONFIG, { onTrackEnded, autoAdvanceDelayMs: 200 });
    await ctrl.init();

    lastPlayer!.emit('player_state_changed', {
      paused: false,
      position: 10_000,
      duration: 215_000,
      timestamp: Date.now(),
      context: { uri: 'spotify:playlist:pl-1' },
      track_window: { current_track: TRACK_1, next_tracks: [TRACK_2], previous_tracks: [] },
    });

    await ctrl.seek(210_000);
    vi.advanceTimersByTime(5000);
    lastPlayer!.emit('player_state_changed', null);

    vi.advanceTimersByTime(250);
    expect(onTrackEnded).toHaveBeenCalledTimes(1);
    expect(onTrackEnded.mock.calls[0][0].finishedTrack.uri).toBe(TRACK_1.uri);
  });

  it('does NOT start playback or auto-advance when seeking while paused', async () => {
    const onTrackEnded = vi.fn();
    const ctrl = createPlayerController(TEST_CONFIG, { onTrackEnded, autoAdvanceDelayMs: 200 });
    await ctrl.init();

    lastPlayer!.emit('player_state_changed', {
      paused: true,
      position: 30_000,
      duration: 215_000,
      timestamp: Date.now(),
      context: { uri: 'spotify:playlist:pl-1' },
      track_window: { current_track: TRACK_1, next_tracks: [TRACK_2], previous_tracks: [] },
    });

    await ctrl.seek(210_000);
    vi.advanceTimersByTime(6000);
    lastPlayer!.emit('player_state_changed', {
      paused: true,
      position: 0,
      duration: 215_000,
      timestamp: Date.now(),
      context: { uri: 'spotify:playlist:pl-1' },
      track_window: { current_track: TRACK_1, next_tracks: [TRACK_2], previous_tracks: [TRACK_1] },
    });

    vi.advanceTimersByTime(500);
    expect(lastPlayer!.resumes).toBe(0);
    expect(lastPlayer!.toggles).toBe(0);
    expect(lastPlayer!.nexts).toBe(0);
    expect(onTrackEnded).not.toHaveBeenCalled();
  });
});
