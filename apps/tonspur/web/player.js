// Spotify Web Playback SDK controller with runtime video kill-switch.
// Reference: https://developer.spotify.com/documentation/web-playback-sdk/reference

import { checkPlaybackTrack, isPlayableAudioEpisode } from './filter.js';
import {
  AuthError,
  RESUME_REFRESH_BUFFER_MS,
  TransientAuthError,
  getValidAccessToken,
  isSessionExpiring,
  loadSession,
  refreshAccessToken,
} from './pkce.js';
import { isDeviceNotFoundError } from './spotify.js';

let sdkPromise = null;

function getLoadedSdk() {
  if (typeof window !== 'undefined' && window.Spotify && typeof window.Spotify.Player === 'function') {
    return window.Spotify;
  }
  return null;
}

function loadSdk(sdkUrl) {
  const existing = getLoadedSdk();
  if (existing) {
    return Promise.resolve(existing);
  }
  if (sdkPromise) return sdkPromise;

  sdkPromise = new Promise((resolve, reject) => {
    const prevReady = window.onSpotifyWebPlaybackSDKReady;
    window.onSpotifyWebPlaybackSDKReady = () => {
      if (typeof prevReady === 'function') prevReady();
      const loaded = getLoadedSdk();
      if (loaded) {
        resolve(loaded);
      } else {
        sdkPromise = null;
        reject(new Error('Spotify Web Playback SDK loaded without Spotify.Player.'));
      }
    };

    const script = document.createElement('script');
    script.src = sdkUrl;
    script.async = true;
    script.onerror = () => {
      sdkPromise = null;
      reject(new Error('Could not load Spotify Web Playback SDK script.'));
    };
    document.head.appendChild(script);
  });

  return sdkPromise;
}

const DEFAULT_AUTO_ADVANCE_DELAY_MS = 350;
const TRACK_END_WINDOW_MS = 3000;
const DEFAULT_READY_TIMEOUT_MS = 10_000;
const DEFAULT_STATE_CHECK_TIMEOUT_MS = 1_500;
const MAX_PERSISTED_QUEUE_URIS = 200;
// Spotify's embedded SDK hardcodes a 3540s (59 min) token cache from getOAuthToken time.
const SDK_TOKEN_MAX_AGE_MS = 55 * 60_000;
const DEFAULT_MAX_ERROR_RECOVERIES = 2;
const DEFAULT_ERROR_RECOVERY_WINDOW_MS = 60_000;

export function isRecoverableSdkError(eventName, message = '') {
  if (eventName === 'playback_error') return true;
  if (eventName === 'authentication_error') {
    return !/invalid token scopes/i.test(String(message || ''));
  }
  return false;
}

function reloadSdkIfIframePresent(sdkUrl) {
  if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') {
    return null;
  }
  const iframes = [...document.querySelectorAll('iframe[src^="https://sdk.scdn.co/"]')];
  if (iframes.length === 0) {
    return null;
  }
  for (const frame of iframes) {
    try {
      frame.remove();
    } catch {
      // ignore DOM cleanup errors
    }
  }
  for (const script of [...document.querySelectorAll('script[src]')]) {
    const src = script.getAttribute('src') || '';
    if (src === sdkUrl || src.startsWith('https://sdk.scdn.co/')) {
      try {
        script.remove();
      } catch {
        // ignore DOM cleanup errors
      }
    }
  }
  sdkPromise = null;
  if (typeof window !== 'undefined') {
    try {
      window.Spotify = undefined;
    } catch {
      // ignore read-only window.Spotify
    }
  }
  return loadSdk(sdkUrl);
}

export const LAST_PLAYBACK_STORAGE_KEY = 'tonspur_last_playback';
export const AUTOPLAY_RETRY_HINT = 'Wiedergabe wurde vom Browser blockiert. Nochmal auf Play tippen.';

function getDefaultLocalStorage() {
  try {
    return globalThis.localStorage || null;
  } catch {
    return null;
  }
}

export function isOffsettableContextUri(uri) {
  if (typeof uri !== 'string') return false;
  return (
    /^spotify:(album|playlist|show):[^:]+$/.test(uri) ||
    /^spotify:user:[^:]+:playlist:[^:]+$/.test(uri)
  );
}

function isPlayableItemUri(uri) {
  return typeof uri === 'string' && /^spotify:(track|episode):[^:]+$/.test(uri);
}

export function sanitizePlaybackTrack(track, { fromWebApi = false } = {}) {
  if (!track || typeof track !== 'object') return null;
  if (!isPlayableItemUri(track.uri)) return null;
  if (track.is_local) return null;
  if (checkPlaybackTrack(track).blocked) return null;

  if (track.type === 'episode') {
    if (fromWebApi) {
      if (!isPlayableAudioEpisode(track)) return null;
    } else if (track.media_type !== 'audio') {
      // Fail-closed: persisted or SDK episodes must explicitly be audio-only.
      return null;
    }
  } else if (track.type !== 'track') {
    return null;
  }

  const rawImages = Array.isArray(track.album?.images)
    ? track.album.images
    : Array.isArray(track.images)
      ? track.images
      : Array.isArray(track.show?.images)
        ? track.show.images
        : [];
  const images = rawImages
    .filter((img) => img && typeof img.url === 'string' && img.url)
    .slice(0, 6)
    .map((img) => ({
      url: img.url,
      width: Math.max(0, Number(img.width) || 0),
      height: Math.max(0, Number(img.height) || 0),
    }));

  const artists = Array.isArray(track.artists)
    ? track.artists
        .filter((a) => a && typeof a.name === 'string' && a.name)
        .map((a) => {
          const id =
            typeof a.id === 'string' && a.id
              ? a.id
              : typeof a.uri === 'string' && a.uri.startsWith('spotify:artist:')
                ? a.uri.slice('spotify:artist:'.length)
                : '';
          const uri =
            typeof a.uri === 'string' && a.uri.startsWith('spotify:artist:')
              ? a.uri
              : id
                ? `spotify:artist:${id}`
                : '';
          return {
            name: a.name,
            ...(id ? { id } : {}),
            ...(uri ? { uri } : {}),
          };
        })
    : [];

  const albumName =
    typeof track.album?.name === 'string'
      ? track.album.name
      : typeof track.show?.name === 'string'
        ? track.show.name
        : '';
  const albumUri = typeof track.album?.uri === 'string' ? track.album.uri : '';

  return {
    id: typeof track.id === 'string' && track.id ? track.id : null,
    uri: track.uri,
    type: track.type,
    media_type: 'audio',
    name: typeof track.name === 'string' && track.name ? track.name : 'Unknown',
    duration_ms: Math.max(0, Math.round(Number(track.duration_ms) || 0)),
    artists,
    album:
      albumName || albumUri || images.length > 0
        ? { name: albumName, uri: albumUri, images }
        : null,
  };
}

export function createPlaybackSnapshot({
  track,
  contextUri = null,
  positionMs = 0,
  durationMs = 0,
  queue = null,
  userId = null,
  savedAt = Date.now(),
  fromWebApi = false,
} = {}) {
  const cleanTrack = sanitizePlaybackTrack(track, { fromWebApi });
  if (!cleanTrack) return null;

  const safeDuration = Math.max(0, Math.round(Number(durationMs || cleanTrack.duration_ms) || 0));
  const rawPos = Number(positionMs);
  const safePos = Number.isFinite(rawPos)
    ? Math.max(0, safeDuration > 0 ? Math.min(Math.round(rawPos), safeDuration) : Math.round(rawPos))
    : 0;
  const cleanContextUri = typeof contextUri === 'string' && contextUri ? contextUri : null;

  let cleanQueue = null;
  if (
    queue &&
    cleanContextUri &&
    queue.contextUri === cleanContextUri &&
    Array.isArray(queue.uris) &&
    queue.uris.length > 0
  ) {
    const validUris = queue.uris.filter((u) => isPlayableItemUri(u));
    if (validUris.length > 0) {
      let uris = validUris;
      let index = validUris.indexOf(cleanTrack.uri);
      if (index === -1) {
        index = Math.max(0, Math.min(Number(queue.index) || 0, validUris.length - 1));
      }
      if (uris.length > MAX_PERSISTED_QUEUE_URIS) {
        const half = Math.floor(MAX_PERSISTED_QUEUE_URIS / 2);
        const start = Math.max(0, Math.min(index - half, uris.length - MAX_PERSISTED_QUEUE_URIS));
        uris = uris.slice(start, start + MAX_PERSISTED_QUEUE_URIS);
        index = Math.max(0, index - start);
      }
      cleanQueue = {
        contextUri: cleanContextUri,
        uris,
        index,
        hasMore: Boolean(queue.hasMore || validUris.length > uris.length),
      };
    }
  }

  return {
    version: 1,
    userId: typeof userId === 'string' && userId ? userId : null,
    savedAt: Number.isFinite(Number(savedAt)) ? Number(savedAt) : Date.now(),
    track: cleanTrack,
    contextUri: cleanContextUri,
    positionMs: safePos,
    durationMs: safeDuration,
    queue: cleanQueue,
  };
}

export function saveLastPlayback(snapshot, storage = getDefaultLocalStorage()) {
  if (!snapshot || !storage) return false;
  try {
    storage.setItem(LAST_PLAYBACK_STORAGE_KEY, JSON.stringify(snapshot));
    return true;
  } catch {
    return false;
  }
}

export function clearLastPlayback(storage = getDefaultLocalStorage()) {
  try {
    storage?.removeItem(LAST_PLAYBACK_STORAGE_KEY);
  } catch {
    // ignore storage errors
  }
  try {
    globalThis.sessionStorage?.removeItem(LAST_PLAYBACK_STORAGE_KEY);
  } catch {
    // ignore storage errors
  }
}

export function loadLastPlayback({ userId = null, storage = getDefaultLocalStorage() } = {}) {
  if (!storage) return null;
  let raw;
  try {
    raw = storage.getItem(LAST_PLAYBACK_STORAGE_KEY);
  } catch {
    return null;
  }
  if (!raw) return null;

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    clearLastPlayback(storage);
    return null;
  }
  if (!parsed || typeof parsed !== 'object') {
    clearLastPlayback(storage);
    return null;
  }
  if (userId && parsed.userId && parsed.userId !== userId) {
    return null;
  }

  const snapshot = createPlaybackSnapshot({
    track: parsed.track,
    contextUri: parsed.contextUri,
    positionMs: parsed.positionMs,
    durationMs: parsed.durationMs,
    queue: parsed.queue,
    userId: parsed.userId || userId,
    savedAt: parsed.savedAt,
  });
  if (!snapshot) {
    clearLastPlayback(storage);
    return null;
  }
  return snapshot;
}

export function snapshotFromServerPlayback(apiState, { userId = null } = {}) {
  if (!apiState || typeof apiState !== 'object' || !apiState.item) return null;
  if (apiState.currently_playing_type && apiState.currently_playing_type !== 'track' && apiState.currently_playing_type !== 'episode') {
    return null;
  }
  return createPlaybackSnapshot({
    track: apiState.item,
    contextUri: apiState.context?.uri || null,
    positionMs: Number(apiState.progress_ms || 0),
    durationMs: Number(apiState.item.duration_ms || 0),
    userId,
    fromWebApi: true,
  });
}

export function snapshotToPausedPlayerState(snapshot) {
  if (!snapshot?.track) return null;
  return {
    paused: true,
    position: snapshot.positionMs || 0,
    duration: snapshot.durationMs || snapshot.track.duration_ms || 0,
    context: snapshot.contextUri ? { uri: snapshot.contextUri } : null,
    track_window: {
      current_track: snapshot.track,
      next_tracks: [],
      previous_tracks: [],
    },
  };
}

export function buildResumePlayPayload({ trackUri, contextUri = null, positionMs = 0, durationMs = 0, track = null } = {}) {
  if (!isPlayableItemUri(trackUri)) return null;
  if (track && checkPlaybackTrack(track).blocked) return null;

  const safeDuration = Math.max(0, Math.round(Number(durationMs) || 0));
  let safePos = Math.max(0, Math.round(Number(positionMs) || 0));
  if (safeDuration > 0 && safePos >= safeDuration) {
    safePos = 0;
  }

  if (isOffsettableContextUri(contextUri)) {
    return {
      context_uri: contextUri,
      offset: { uri: trackUri },
      position_ms: safePos,
    };
  }
  return {
    uris: [trackUri],
    position_ms: safePos,
  };
}

export function computePlaybackPosition(clock, nowMs = Date.now()) {
  if (!clock || !clock.hasTrack) return 0;
  const duration = Math.max(0, Number(clock.durationMs) || 0);
  const basePos = Math.max(0, Number(clock.basePositionMs) || 0);
  const elapsed = clock.paused ? 0 : Math.max(0, nowMs - Number(clock.baseTimestampMs ?? nowMs));
  const raw = basePos + elapsed;
  return duration > 0 ? Math.min(raw, duration) : raw;
}

export function hasLikelyEnded(prevTrack, state, nowMs = Date.now()) {
  if (!prevTrack) return false;
  if (state) {
    const currentTrack = state.track_window?.current_track;
    const prevTracks = Array.isArray(state.track_window?.previous_tracks)
      ? state.track_window.previous_tracks
      : [];
    const inPreviousTracks = Boolean(
      currentTrack &&
        prevTracks.some(
          (t) =>
            t &&
            ((t.uri && currentTrack.uri && t.uri === currentTrack.uri) ||
              (t.id && currentTrack.id && t.id === currentTrack.id)),
        ),
    );
    if (inPreviousTracks) return true;
    if (prevTrack.maxPosition > 0) return true;
  }
  const duration = Number(state?.duration || prevTrack.duration || 0);
  if (duration > 0) {
    const elapsed = Math.max(0, nowMs - prevTrack.timestamp);
    if (prevTrack.position + elapsed >= Math.max(0, duration - TRACK_END_WINDOW_MS)) {
      return true;
    }
  }
  return false;
}

export function syncContextQueue(queue, state) {
  if (!queue || !state) return queue;
  const stateContextUri = state.context?.uri || null;
  if (stateContextUri && queue.contextUri && stateContextUri !== queue.contextUri) {
    return null;
  }
  const currentUri = state.track_window?.current_track?.uri;
  if (!currentUri || !Array.isArray(queue.uris)) return queue;
  if (queue.uris[queue.index] === currentUri) return queue;
  const forwardIdx = queue.uris.indexOf(currentUri, Math.max(0, queue.index));
  if (forwardIdx !== -1) return { ...queue, index: forwardIdx };
  const anyIdx = queue.uris.indexOf(currentUri);
  if (anyIdx !== -1) return { ...queue, index: anyIdx };
  return queue;
}

export function resolveNextAdvanceAction(queue, finishedTrack, state) {
  const stateContextUri = state?.context?.uri || finishedTrack?.contextUri || null;
  const nextTracks =
    Array.isArray(state?.track_window?.next_tracks) && state.track_window.next_tracks.length > 0
      ? state.track_window.next_tracks
      : Array.isArray(finishedTrack?.nextTracks)
        ? finishedTrack.nextTracks
        : [];
  const disallowSkipNext = Boolean(state?.disallows?.skipping_next ?? finishedTrack?.disallowSkipNext);
  const canSdkNext = Boolean(state && nextTracks.length > 0 && !disallowSkipNext);

  const queueMatches = Boolean(
    queue && (!stateContextUri || stateContextUri === queue.contextUri),
  );
  if (queueMatches && Array.isArray(queue.uris) && queue.uris.length > 0) {
    let idx = queue.index;
    if (finishedTrack?.uri && queue.uris[idx] !== finishedTrack.uri) {
      const forward = queue.uris.indexOf(finishedTrack.uri, Math.max(0, idx));
      idx = forward !== -1 ? forward : queue.uris.indexOf(finishedTrack.uri);
    }
    if (idx >= 0) {
      const nextIdx = idx + 1;
      if (nextIdx < queue.uris.length) {
        const nextUri = queue.uris[nextIdx];
        const sdkMatchesNext = canSdkNext && nextTracks[0]?.uri === nextUri;
        return {
          type: sdkMatchesNext ? 'sdk-next' : 'play-offset',
          nextIndex: nextIdx,
          payload: { context_uri: queue.contextUri, offset: { uri: nextUri } },
        };
      }
      if (!queue.hasMore) {
        return { type: 'none' };
      }
    }
  }

  const inContext = Boolean(stateContextUri || (queueMatches && queue?.contextUri));
  if (inContext && canSdkNext) {
    const nextCandidate = nextTracks[0];
    if (nextCandidate && checkPlaybackTrack(nextCandidate).blocked) {
      return { type: 'none' };
    }
    return { type: 'sdk-next' };
  }

  return { type: 'none' };
}

export function createPlayerController(config, callbacks = {}) {
  let player = null;
  let activeListeners = [];
  let playerGeneration = 0;
  let deviceId = null;
  let lastState = null;
  let lastPlayingTrack = null;
  let userPaused = false;
  let blockedByKillSwitch = false;
  let pendingAdvanceTimer = null;
  let lastAdvancedFromUri = null;
  let attemptedResumeUri = null;
  let inFlightReconnect = null;
  let pendingReady = null;
  let playerActivated = false;
  let initialized = false;
  let lastProvidedToken = null;
  let lastProvidedTokenAt = 0;

  async function ensureFreshSdkToken({
    force = false,
    failedToken = null,
    bufferMs = undefined,
    fallbackOnTransient = false,
  } = {}) {
    const session = loadSession();
    if (!session) return null;

    const expiring = isSessionExpiring(session, bufferMs);
    const alreadyRotated = Boolean(failedToken && session.accessToken !== failedToken && !expiring);
    if (alreadyRotated) {
      return session.accessToken;
    }

    const sameAsPrevious = Boolean(failedToken && session.accessToken === failedToken);
    if (force || expiring || sameAsPrevious) {
      try {
        const refreshed = await refreshAccessToken(config, {
          failedToken: failedToken || (force ? session.accessToken : null),
          onlyIfExpiring: !(force || sameAsPrevious),
          ...(typeof bufferMs === 'number' ? { bufferMs } : {}),
        });
        return refreshed.accessToken;
      } catch (err) {
        if (fallbackOnTransient && err instanceof TransientAuthError && !expiring) {
          return session.accessToken;
        }
        throw err;
      }
    }

    return getValidAccessToken(config);
  }

  function isTokenStale(bufferMs = RESUME_REFRESH_BUFFER_MS) {
    if (!player || !lastProvidedToken) return false;
    const session = loadSession();
    if (!session) return false;
    if (session.accessToken !== lastProvidedToken) return true;
    if (isSessionExpiring(session, bufferMs)) return true;
    if (lastProvidedTokenAt > 0 && Date.now() - lastProvidedTokenAt >= SDK_TOKEN_MAX_AGE_MS) {
      return true;
    }
    return false;
  }

  function cancelPendingAdvance() {
    if (pendingAdvanceTimer !== null) {
      clearTimeout(pendingAdvanceTimer);
      pendingAdvanceTimer = null;
    }
  }

  function cancelPendingReady(cancelError = null) {
    if (!pendingReady) return;
    const pending = pendingReady;
    pendingReady = null;
    if (pending.timerId !== null) {
      clearTimeout(pending.timerId);
    }
    if (cancelError) {
      pending.reject(cancelError);
    }
  }

  function teardownPlayer({ cancelError = null } = {}) {
    playerGeneration += 1;
    cancelPendingAdvance();
    cancelPendingReady(cancelError);

    const oldPlayer = player;
    const listeners = activeListeners;
    player = null;
    activeListeners = [];
    deviceId = null;
    lastState = null;
    lastPlayingTrack = null;
    lastAdvancedFromUri = null;
    attemptedResumeUri = null;
    playerActivated = false;

    if (oldPlayer) {
      if (typeof oldPlayer.removeListener === 'function') {
        for (const [event, handler] of listeners) {
          try {
            oldPlayer.removeListener(event, handler);
          } catch {
            // ignore SDK cleanup errors
          }
        }
      }
      if (typeof oldPlayer.disconnect === 'function') {
        try {
          oldPlayer.disconnect();
        } catch {
          // ignore SDK disconnect errors
        }
      }
    }
  }

  function activateElement() {
    if (player && typeof player.activateElement === 'function') {
      const generation = playerGeneration;
      playerActivated = true;
      try {
        return Promise.resolve(player.activateElement()).catch(() => {
          if (generation === playerGeneration) {
            playerActivated = false;
          }
        });
      } catch {
        if (generation === playerGeneration) {
          playerActivated = false;
        }
        return Promise.resolve();
      }
    }
    return Promise.resolve();
  }

  function scheduleAutoAdvance(finishedTrack, state, generation) {
    cancelPendingAdvance();
    const delay =
      typeof callbacks.autoAdvanceDelayMs === 'number'
        ? callbacks.autoAdvanceDelayMs
        : DEFAULT_AUTO_ADVANCE_DELAY_MS;
    pendingAdvanceTimer = setTimeout(() => {
      pendingAdvanceTimer = null;
      if (generation !== playerGeneration) return;
      if (userPaused || blockedByKillSwitch) return;
      if (lastState && !lastState.paused) return;
      lastAdvancedFromUri = finishedTrack.uri;
      lastPlayingTrack = null;
      callbacks.onTrackEnded?.({ finishedTrack, state });
    }, delay);
  }

  function scheduleAutoResume(trackUri, generation) {
    cancelPendingAdvance();
    const delay =
      typeof callbacks.autoAdvanceDelayMs === 'number'
        ? callbacks.autoAdvanceDelayMs
        : DEFAULT_AUTO_ADVANCE_DELAY_MS;
    pendingAdvanceTimer = setTimeout(() => {
      pendingAdvanceTimer = null;
      if (generation !== playerGeneration) return;
      if (userPaused || blockedByKillSwitch) return;
      const current = lastState?.track_window?.current_track;
      if (!lastState || !lastState.paused || !current || current.uri !== trackUri) return;
      if (checkPlaybackTrack(current).blocked) return;
      attemptedResumeUri = trackUri;
      if (player && typeof player.resume === 'function') {
        Promise.resolve(player.resume()).catch(() => {});
      }
    }, delay);
  }

  function addInstanceListener(instance, generation, event, handler) {
    const wrapped = (...args) => {
      if (generation !== playerGeneration || instance !== player) return;
      handler(...args);
    };
    instance.addListener(event, wrapped);
    activeListeners.push([event, wrapped]);
  }

  function createPlayerInstance(Spotify, reason = 'init', { forceTokenRefresh = false } = {}) {
    teardownPlayer({ cancelError: new Error('Player reconnecting.') });
    const generation = playerGeneration;
    let hasEmittedReady = false;
    let shouldForceFresh = Boolean(forceTokenRefresh);
    let instanceProvidedToken = null;

    const instance = new Spotify.Player({
      name: 'Tonspur Web Player',
      getOAuthToken: (cb) => {
        if (generation !== playerGeneration || instance !== player) return;
        const previousToken = instanceProvidedToken || lastProvidedToken;
        // Spotify's embedded Transport throws TRANSPORT_STALE_TOKEN if getOAuthToken returns
        // the same token string twice. Always refresh when re-requested on the same instance
        // or when recovering from a token/playback error; on non-error reconnects, still prefer
        // a fresh token but fall back if /api/token is transiently unreachable while valid.
        const strictForce = Boolean(shouldForceFresh || instanceProvidedToken);
        const wantFresh = Boolean(strictForce || lastProvidedToken);
        shouldForceFresh = false;
        ensureFreshSdkToken({
          force: wantFresh,
          failedToken: previousToken,
          fallbackOnTransient: !strictForce,
        })
          .then((token) => {
            if (generation !== playerGeneration || instance !== player) return;
            if (token) {
              instanceProvidedToken = token;
              lastProvidedToken = token;
              lastProvidedTokenAt = Date.now();
              cb(token);
            }
          })
          .catch((err) => {
            if (generation !== playerGeneration || instance !== player) return;
            if (pendingReady && pendingReady.generation === generation) {
              teardownPlayer({ cancelError: err instanceof Error ? err : new Error(String(err)) });
              return;
            }
            if (err instanceof AuthError || err instanceof TransientAuthError) {
              if (typeof callbacks.onAuthFailure === 'function') {
                callbacks.onAuthFailure(err);
                return;
              }
            }
            callbacks.onError?.(err?.message || String(err));
          });
      },
      volume: 1,
      enableMediaSession: true,
    });

    player = instance;

    addInstanceListener(instance, generation, 'ready', ({ device_id } = {}) => {
      if (!device_id) return;
      deviceId = device_id;
      const readyReason = !hasEmittedReady ? reason : 'spontaneous';
      hasEmittedReady = true;
      if (pendingReady && pendingReady.generation === generation) {
        const pending = pendingReady;
        pendingReady = null;
        if (pending.timerId !== null) clearTimeout(pending.timerId);
        pending.resolve(device_id);
      }
      callbacks.onReady?.(device_id, {
        reason: readyReason,
        isReconnect: readyReason !== 'init',
      });
    });

    addInstanceListener(instance, generation, 'not_ready', () => {
      deviceId = null;
      cancelPendingAdvance();
      callbacks.onNotReady?.();
    });

    addInstanceListener(instance, generation, 'autoplay_failed', () => {
      if (blockedByKillSwitch || userPaused) return;
      callbacks.onAutoplayFailed?.();
    });

    addInstanceListener(instance, generation, 'player_state_changed', (state) => {
      if (!state) {
        const prev = lastPlayingTrack;
        lastState = null;
        lastPlayingTrack = null;
        if (
          prev &&
          !userPaused &&
          !blockedByKillSwitch &&
          lastAdvancedFromUri !== prev.uri &&
          hasLikelyEnded(prev, null, Date.now())
        ) {
          scheduleAutoAdvance(prev, null, generation);
        }
        callbacks.onStateChange?.(null);
        return;
      }

      const currentTrack = state.track_window?.current_track || null;
      const verdict = checkPlaybackTrack(currentTrack);
      if (verdict.blocked) {
        cancelPendingAdvance();
        blockedByKillSwitch = true;
        lastPlayingTrack = null;
        lastState = { ...state, paused: true, blocked: true };
        Promise.resolve(instance.pause()).catch(() => {});
        callbacks.onBlocked?.(verdict.reason);
        callbacks.onStateChange?.(lastState);
        return;
      }

      lastState = state;

      if (!state.paused && currentTrack) {
        cancelPendingAdvance();
        userPaused = false;
        blockedByKillSwitch = false;
        if (currentTrack.uri !== lastAdvancedFromUri) {
          lastAdvancedFromUri = null;
        }
        if (currentTrack.uri !== attemptedResumeUri) {
          attemptedResumeUri = null;
        }
        const pos = Number(state.position || 0);
        const prevMax =
          lastPlayingTrack && lastPlayingTrack.uri === currentTrack.uri
            ? Math.max(lastPlayingTrack.maxPosition, pos)
            : pos;
        lastPlayingTrack = {
          uri: currentTrack.uri,
          id: currentTrack.id || null,
          duration: Number(state.duration || currentTrack.duration_ms || 0),
          position: pos,
          maxPosition: prevMax,
          timestamp: Number(state.timestamp || Date.now()),
          contextUri: state.context?.uri || null,
          nextTracks: Array.isArray(state.track_window?.next_tracks)
            ? state.track_window.next_tracks
            : [],
          disallowSkipNext: Boolean(state.disallows?.skipping_next),
          repeatMode: Number(state.repeat_mode || 0),
        };
        callbacks.onStateChange?.(state);
        return;
      }

      callbacks.onStateChange?.(state);

      if (userPaused) {
        lastPlayingTrack = null;
        return;
      }
      if (blockedByKillSwitch || state.loading || !lastPlayingTrack || !currentTrack) {
        return;
      }

      const pos = Number(state.position || 0);
      if (pos !== 0) {
        return;
      }

      if (currentTrack.uri === lastPlayingTrack.uri) {
        if (
          Number(state.repeat_mode ?? lastPlayingTrack.repeatMode ?? 0) !== 2 &&
          lastAdvancedFromUri !== currentTrack.uri &&
          hasLikelyEnded(lastPlayingTrack, state, Number(state.timestamp || Date.now()))
        ) {
          scheduleAutoAdvance(lastPlayingTrack, state, generation);
        }
        return;
      }

      // SDK transitioned to an allowed next track while playing, but left it paused at 0
      // (e.g. iOS Safari autoplay pause on track switch). Attempt a single resume.
      if (attemptedResumeUri !== currentTrack.uri) {
        scheduleAutoResume(currentTrack.uri, generation);
      }
    });

    for (const errEvent of [
      'initialization_error',
      'authentication_error',
      'account_error',
      'playback_error',
    ]) {
      addInstanceListener(instance, generation, errEvent, ({ message } = {}) => {
        const safeMessage = typeof message === 'string' && message ? message : errEvent;
        const msg = `${errEvent}: ${safeMessage}`;
        if (pendingReady && pendingReady.generation === generation) {
          teardownPlayer({ cancelError: new Error(msg) });
          return;
        }
        if (errEvent === 'playback_error' && blockedByKillSwitch) {
          return;
        }
        if (
          isRecoverableSdkError(errEvent, safeMessage) &&
          typeof callbacks.onRecoverableError === 'function'
        ) {
          callbacks.onRecoverableError({
            type: errEvent,
            message: safeMessage,
            formatted: msg,
          });
          return;
        }
        callbacks.onError?.(msg);
      });
    }

    return { instance, generation };
  }

  async function init() {
    const Spotify = await loadSdk(config.sdkUrl);
    initialized = true;
    const { instance, generation } = createPlayerInstance(Spotify, 'init');

    const connected = await instance.connect();
    if (generation !== playerGeneration || instance !== player) return;
    if (!connected) {
      callbacks.onError?.('Could not connect the Spotify Web Playback SDK player.');
    }
  }

  function reconnect({
    timeoutMs,
    activate = false,
    reason = 'reconnect',
    forceTokenRefresh = false,
    reloadSdk = false,
  } = {}) {
    if (inFlightReconnect) {
      if (activate && player) {
        activateElement();
      }
      return inFlightReconnect;
    }

    const effectiveTimeout =
      typeof timeoutMs === 'number'
        ? timeoutMs
        : typeof callbacks.readyTimeoutMs === 'number'
          ? callbacks.readyTimeoutMs
          : DEFAULT_READY_TIMEOUT_MS;

    const startOnSdk = (Spotify, { tokenAlreadyRefreshed = false } = {}) => {
      initialized = true;
      const { instance, generation } = createPlayerInstance(Spotify, reason, {
        forceTokenRefresh: !tokenAlreadyRefreshed && forceTokenRefresh,
      });
      // When invoked inside a user gesture and the SDK is already loaded, activate the newly
      // created player synchronously before awaiting connect()/ready (required on iOS Safari).
      if (activate) {
        activateElement();
      }

      const readyPromise = new Promise((resolve, reject) => {
        const timerId = setTimeout(() => {
          if (pendingReady && pendingReady.generation === generation) {
            const timeoutErr = new Error('Timed out waiting for Spotify player to reconnect.');
            teardownPlayer({ cancelError: timeoutErr });
          }
        }, effectiveTimeout);

        pendingReady = { timerId, resolve, reject, generation };
      });

      let connectPromise;
      try {
        connectPromise = Promise.resolve(instance.connect());
      } catch (err) {
        const connectErr = err instanceof Error ? err : new Error(String(err));
        teardownPlayer({ cancelError: connectErr });
        return readyPromise;
      }

      connectPromise.then(
        (connected) => {
          if (generation !== playerGeneration) return;
          if (!connected && pendingReady && pendingReady.generation === generation) {
            teardownPlayer({
              cancelError: new Error('Could not connect the Spotify Web Playback SDK player.'),
            });
          }
        },
        (err) => {
          if (generation !== playerGeneration) return;
          if (pendingReady && pendingReady.generation === generation) {
            const connectErr = err instanceof Error ? err : new Error(String(err));
            teardownPlayer({ cancelError: connectErr });
          }
        },
      );

      return readyPromise;
    };

    let rawPromise;
    if (!activate) {
      // Tear down immediately so no late events or transport calls hit the broken player while
      // refreshing the token or reloading the SDK iframe.
      teardownPlayer({ cancelError: new Error('Player reconnecting.') });
      const startGen = playerGeneration;
      const prepToken =
        forceTokenRefresh && loadSession()
          ? ensureFreshSdkToken({ force: true, failedToken: lastProvidedToken })
          : Promise.resolve(null);
      rawPromise = prepToken.then((refreshedToken) => {
        if (startGen !== playerGeneration) {
          throw new Error('Player disconnected.');
        }
        const startOpts = { tokenAlreadyRefreshed: Boolean(refreshedToken) };
        const reloaded = reloadSdk ? reloadSdkIfIframePresent(config.sdkUrl) : null;
        if (reloaded) {
          return reloaded.then((Spotify) => {
            if (startGen !== playerGeneration) {
              throw new Error('Player disconnected.');
            }
            return startOnSdk(Spotify, startOpts);
          });
        }
        const loadedSdk = getLoadedSdk();
        return loadedSdk
          ? startOnSdk(loadedSdk, startOpts)
          : loadSdk(config.sdkUrl).then((Spotify) => {
              if (startGen !== playerGeneration) {
                throw new Error('Player disconnected.');
              }
              return startOnSdk(Spotify, startOpts);
            });
      });
    } else {
      const loadedSdk = getLoadedSdk();
      rawPromise = loadedSdk
        ? startOnSdk(loadedSdk)
        : loadSdk(config.sdkUrl).then((Spotify) => startOnSdk(Spotify));
    }

    const tracked = rawPromise.finally(() => {
      if (inFlightReconnect === tracked) {
        inFlightReconnect = null;
      }
    });
    inFlightReconnect = tracked;
    return tracked;
  }

  function getCurrentState(timeoutMs = DEFAULT_STATE_CHECK_TIMEOUT_MS) {
    if (!player) return Promise.resolve(null);
    if (typeof player.getCurrentState !== 'function') {
      return Promise.resolve(lastState);
    }
    const instance = player;
    const generation = playerGeneration;
    return new Promise((resolve) => {
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timerId);
        resolve(value);
      };
      const timerId = setTimeout(() => finish(null), timeoutMs);
      Promise.resolve()
        .then(() => instance.getCurrentState())
        .then(
          (state) => finish(generation === playerGeneration ? state : null),
          () => finish(null),
        );
    });
  }

  return {
    init,
    reconnect,
    getDeviceId() {
      return deviceId;
    },
    getLastState() {
      return lastState;
    },
    getCurrentState,
    hasLiveState() {
      return Boolean(player && lastState && !lastState.blocked && lastState.track_window?.current_track?.uri);
    },
    isActivelyPlaying() {
      return Boolean(player && lastState && !lastState.paused && !lastState.blocked);
    },
    isInitialized() {
      return initialized;
    },
    isReconnecting() {
      return Boolean(inFlightReconnect);
    },
    isActivated() {
      return Boolean(player && playerActivated);
    },
    isTokenStale,
    invalidate({ cancelError = null } = {}) {
      inFlightReconnect = null;
      teardownPlayer({ cancelError });
    },
    activateElement,
    notePlaybackRequest() {
      cancelPendingAdvance();
      userPaused = false;
      blockedByKillSwitch = false;
      lastPlayingTrack = null;
      lastAdvancedFromUri = null;
      attemptedResumeUri = null;
    },
    togglePlay() {
      activateElement();
      cancelPendingAdvance();
      if (lastState && !lastState.paused) {
        userPaused = true;
        lastPlayingTrack = null;
      } else {
        userPaused = false;
        blockedByKillSwitch = false;
      }
      return player ? player.togglePlay() : Promise.resolve();
    },
    pause() {
      cancelPendingAdvance();
      userPaused = true;
      lastPlayingTrack = null;
      return player ? player.pause() : Promise.resolve();
    },
    resume() {
      activateElement();
      cancelPendingAdvance();
      userPaused = false;
      blockedByKillSwitch = false;
      return player && typeof player.resume === 'function' ? player.resume() : Promise.resolve();
    },
    nextTrack() {
      activateElement();
      cancelPendingAdvance();
      userPaused = false;
      blockedByKillSwitch = false;
      lastPlayingTrack = null;
      return player ? player.nextTrack() : Promise.resolve();
    },
    previousTrack() {
      activateElement();
      cancelPendingAdvance();
      userPaused = false;
      blockedByKillSwitch = false;
      lastPlayingTrack = null;
      return player ? player.previousTrack() : Promise.resolve();
    },
    seek(positionMs) {
      cancelPendingAdvance();
      const currentTrack = lastState?.track_window?.current_track || null;
      const duration = Number(
        lastState?.duration || currentTrack?.duration_ms || lastPlayingTrack?.duration || 0,
      );
      const rawPos = Number(positionMs);
      const clampedPos = Number.isFinite(rawPos)
        ? Math.max(0, duration > 0 ? Math.min(rawPos, duration) : rawPos)
        : 0;
      const now = Date.now();

      const isPlayingAllowed = Boolean(
        lastState &&
          !lastState.paused &&
          !lastState.blocked &&
          !userPaused &&
          !blockedByKillSwitch &&
          currentTrack &&
          !checkPlaybackTrack(currentTrack).blocked,
      );

      // Keep tracking the active playing track across mid-track seeks so auto-advance still works
      // if the SDK emits no intermediate player_state_changed before track end. Seeking directly
      // to the end (>= duration) or while paused clears lastPlayingTrack so nothing auto-advances.
      if (isPlayingAllowed && (duration <= 0 || clampedPos < duration)) {
        lastAdvancedFromUri = null;
        lastPlayingTrack = {
          uri: currentTrack.uri,
          id: currentTrack.id || null,
          duration,
          position: clampedPos,
          maxPosition: clampedPos,
          timestamp: now,
          contextUri: lastState.context?.uri || lastPlayingTrack?.contextUri || null,
          nextTracks: Array.isArray(lastState.track_window?.next_tracks)
            ? lastState.track_window.next_tracks
            : lastPlayingTrack?.nextTracks || [],
          disallowSkipNext: Boolean(
            lastState.disallows?.skipping_next ?? lastPlayingTrack?.disallowSkipNext,
          ),
          repeatMode: Number(lastState.repeat_mode ?? lastPlayingTrack?.repeatMode ?? 0),
        };
      } else {
        lastPlayingTrack = null;
      }

      if (lastState && !lastState.blocked) {
        lastState = {
          ...lastState,
          position: clampedPos,
          timestamp: now,
        };
      }

      return player ? player.seek(clampedPos) : Promise.resolve();
    },
    disconnect() {
      initialized = false;
      inFlightReconnect = null;
      userPaused = false;
      blockedByKillSwitch = false;
      lastProvidedToken = null;
      lastProvidedTokenAt = 0;
      teardownPlayer({ cancelError: new Error('Player disconnected.') });
    },
  };
}

export function createDeviceRecoveryCoordinator({
  playerCtrl,
  getDevices,
  transferPlayback,
  onStatusChange,
  onRecovered,
  onRecoveryFailed,
  maxErrorRecoveries = DEFAULT_MAX_ERROR_RECOVERIES,
  errorRecoveryWindowMs = DEFAULT_ERROR_RECOVERY_WINDOW_MS,
}) {
  let lastTransferredDeviceId = null;
  let inFlightTransfer = null;
  let inFlightRecovery = null;
  let inFlightResumeCheck = null;
  let errorRecoveryCount = 0;
  let lastErrorRecoveryAt = 0;
  let disposed = false;

  async function ensureTransferred(deviceId, { play = false, allowReconnect = false } = {}) {
    if (!deviceId || disposed) return deviceId;
    if (!play && lastTransferredDeviceId === deviceId) {
      return deviceId;
    }
    if (!play && inFlightTransfer && inFlightTransfer.deviceId === deviceId) {
      return inFlightTransfer.promise;
    }

    const run = async () => {
      try {
        await transferPlayback(deviceId, { play });
        if (!disposed && playerCtrl.getDeviceId() === deviceId) {
          lastTransferredDeviceId = deviceId;
        }
        return deviceId;
      } catch (err) {
        if (lastTransferredDeviceId === deviceId) {
          lastTransferredDeviceId = null;
        }
        if (allowReconnect && isDeviceNotFoundError(err) && !disposed) {
          const nextDeviceId = await recoverDevice(deviceId, {
            activate: false,
            transfer: false,
            reason: 'recovery',
          });
          await transferPlayback(nextDeviceId, { play });
          if (!disposed && playerCtrl.getDeviceId() === nextDeviceId) {
            lastTransferredDeviceId = nextDeviceId;
          }
          return nextDeviceId;
        }
        throw err;
      }
    };

    const promise = run();
    if (!play) {
      const entry = { deviceId, promise };
      inFlightTransfer = entry;
      const clear = () => {
        if (inFlightTransfer === entry) {
          inFlightTransfer = null;
        }
      };
      promise.then(clear, clear);
    }
    return promise;
  }

  function recoverDevice(
    staleDeviceId = null,
    { activate = false, transfer = true, reason = 'recovery', forceTokenRefresh = false, reloadSdk = false } = {},
  ) {
    if (disposed) {
      return Promise.reject(new Error('Player disconnected.'));
    }

    const currentId = playerCtrl.getDeviceId();
    if (staleDeviceId && currentId && currentId !== staleDeviceId && !playerCtrl.isReconnecting()) {
      if (!transfer) {
        return Promise.resolve(currentId);
      }
      return ensureTransferred(currentId, { play: false, allowReconnect: false })
        .catch((err) => {
          if (!isDeviceNotFoundError(err)) throw err;
        })
        .then(() => currentId);
    }

    if (inFlightRecovery) {
      if (activate) {
        playerCtrl.activateElement();
      }
      if (transfer && !inFlightRecovery.willTransfer) {
        // A silent resume reconnect is already in flight; piggyback on it and transfer once ready.
        return inFlightRecovery.promise.then(async (newDeviceId) => {
          if (disposed) throw new Error('Player disconnected.');
          try {
            await ensureTransferred(newDeviceId, { play: false, allowReconnect: false });
          } catch (err) {
            if (!isDeviceNotFoundError(err)) throw err;
          }
          return newDeviceId;
        });
      }
      return inFlightRecovery.promise;
    }

    onStatusChange?.('Reconnecting player...', false);
    const run = async () => {
      try {
        const newDeviceId = await playerCtrl.reconnect({
          activate,
          reason,
          forceTokenRefresh,
          reloadSdk,
        });
        if (disposed) {
          throw new Error('Player disconnected.');
        }
        lastTransferredDeviceId = null;
        if (transfer) {
          try {
            await ensureTransferred(newDeviceId, { play: false, allowReconnect: false });
          } catch (err) {
            if (!isDeviceNotFoundError(err)) {
              throw err;
            }
          }
        }
        onStatusChange?.('Player ready', false);
        return newDeviceId;
      } catch (err) {
        if (!disposed) {
          onStatusChange?.(err?.message || 'Player offline', true);
        }
        throw err;
      }
    };

    const promise = run();
    const entry = { promise, willTransfer: transfer };
    inFlightRecovery = entry;
    const clear = () => {
      if (inFlightRecovery === entry) {
        inFlightRecovery = null;
      }
    };
    promise.then(clear, clear);
    return promise;
  }

  async function ensureDevice({ activate = false, transfer = false } = {}) {
    if (disposed) throw new Error('Player disconnected.');
    if (activate) {
      playerCtrl.activateElement();
    }
    const existingId = playerCtrl.getDeviceId();
    if (existingId && !playerCtrl.isReconnecting() && !inFlightRecovery) {
      if (transfer) {
        await ensureTransferred(existingId, { play: false, allowReconnect: false });
      }
      return existingId;
    }
    return recoverDevice(null, { activate, transfer, reason: 'recovery' });
  }

  async function executeWithDeviceRecovery(
    commandFn,
    { activate = false, requireTransferOnRecovery = true } = {},
  ) {
    if (disposed) throw new Error('Player disconnected.');
    if (activate) {
      playerCtrl.activateElement();
    }

    let deviceId = playerCtrl.getDeviceId();
    const needsTokenRebuild = Boolean(!playerCtrl.isActivelyPlaying() && playerCtrl.isTokenStale?.());
    if (!deviceId || playerCtrl.isReconnecting() || inFlightRecovery || needsTokenRebuild) {
      deviceId = await recoverDevice(null, {
        activate,
        transfer: requireTransferOnRecovery,
        reason: 'recovery',
        forceTokenRefresh: needsTokenRebuild,
      });
      return commandFn(deviceId, { isRetry: false, reconnected: true });
    }

    try {
      return await commandFn(deviceId, { isRetry: false, reconnected: false });
    } catch (err) {
      if (!isDeviceNotFoundError(err) || disposed) {
        throw err;
      }
      const newDeviceId = await recoverDevice(deviceId, {
        activate: false,
        transfer: requireTransferOnRecovery,
        reason: 'recovery',
      });
      return commandFn(newDeviceId, { isRetry: true, reconnected: true });
    }
  }

  function checkConnectionOnResume() {
    if (disposed || !playerCtrl.isInitialized()) {
      return Promise.resolve({ action: 'none', reason: 'not-initialized' });
    }
    if (typeof document !== 'undefined' && document.hidden) {
      return Promise.resolve({ action: 'none', reason: 'hidden' });
    }
    if (inFlightRecovery || playerCtrl.isReconnecting()) {
      return Promise.resolve({ action: 'none', reason: 'recovery-in-flight' });
    }
    if (inFlightResumeCheck) {
      return inFlightResumeCheck;
    }

    const run = async () => {
      try {
        const sdkState = await playerCtrl.getCurrentState();
        if (disposed) return { action: 'none', reason: 'disposed' };
        const effectiveState = sdkState ?? playerCtrl.getLastState();
        if (effectiveState && !effectiveState.paused && !effectiveState.blocked) {
          return { action: 'none', reason: 'local-playing' };
        }

        const deviceId = playerCtrl.getDeviceId();
        if (!deviceId) {
          await recoverDevice(null, {
            activate: false,
            transfer: false,
            reason: 'resume',
            forceTokenRefresh: Boolean(playerCtrl.isTokenStale?.()),
            reloadSdk: true,
          });
          return { action: 'reconnected', reason: 'no-device-id' };
        }

        if (playerCtrl.isTokenStale?.()) {
          if (playerCtrl.isActivelyPlaying()) {
            return { action: 'none', reason: 'local-playing' };
          }
          await recoverDevice(deviceId, {
            activate: false,
            transfer: false,
            reason: 'resume',
            forceTokenRefresh: true,
            reloadSdk: true,
          });
          return { action: 'reconnected', reason: 'token-expired' };
        }

        if (typeof getDevices !== 'function') {
          return { action: 'none', reason: 'no-devices-check' };
        }

        let devicesRes;
        try {
          devicesRes = await getDevices();
        } catch {
          return { action: 'none', reason: 'devices-check-failed' };
        }
        if (disposed) return { action: 'none', reason: 'disposed' };
        if (!Array.isArray(devicesRes?.devices)) {
          return { action: 'none', reason: 'invalid-devices-response' };
        }

        const stillRegistered = devicesRes.devices.some((d) => d && d.id === deviceId);
        if (stillRegistered && !playerCtrl.isTokenStale?.()) {
          return { action: 'none', reason: 'device-present' };
        }

        // Re-check before tearing down: never interrupt playback that started while checking.
        if (playerCtrl.isActivelyPlaying()) {
          return { action: 'none', reason: 'local-playing' };
        }

        const tokenRotated = stillRegistered && Boolean(playerCtrl.isTokenStale?.());
        await recoverDevice(deviceId, {
          activate: false,
          transfer: false,
          reason: 'resume',
          forceTokenRefresh: tokenRotated,
          reloadSdk: tokenRotated,
        });
        return { action: 'reconnected', reason: tokenRotated ? 'token-expired' : 'device-missing' };
      } catch (err) {
        return { action: 'failed', error: err };
      }
    };

    const promise = run().finally(() => {
      if (inFlightResumeCheck === promise) {
        inFlightResumeCheck = null;
      }
    });
    inFlightResumeCheck = promise;
    return promise;
  }

  async function recoverFromPlayerError({ type = 'playback_error', message = '', formatted = '' } = {}) {
    if (disposed) {
      return { action: 'none', reason: 'disposed' };
    }
    const label = formatted || (message ? `${type}: ${message}` : type);

    if (inFlightRecovery) {
      try {
        const deviceId = await inFlightRecovery.promise;
        return { action: 'reconnected', deviceId, coalesced: true };
      } catch (err) {
        return { action: 'failed', error: err, coalesced: true };
      }
    }

    const now = Date.now();
    if (lastErrorRecoveryAt > 0 && now - lastErrorRecoveryAt >= errorRecoveryWindowMs) {
      errorRecoveryCount = 0;
    }

    if (errorRecoveryCount >= maxErrorRecoveries) {
      playerCtrl.invalidate?.({ cancelError: new Error(label) });
      lastTransferredDeviceId = null;
      inFlightTransfer = null;
      onStatusChange?.('Player error', true);
      onRecoveryFailed?.({
        type,
        message: message || type,
        formatted: label,
        exhausted: true,
      });
      return { action: 'exhausted' };
    }

    errorRecoveryCount += 1;
    lastErrorRecoveryAt = now;
    try {
      const deviceId = await recoverDevice(null, {
        activate: false,
        transfer: false,
        reason: 'error-recovery',
        forceTokenRefresh: true,
        reloadSdk: true,
      });
      if (!disposed) {
        onRecovered?.({ type, deviceId });
      }
      return { action: 'reconnected', deviceId };
    } catch (err) {
      if (!disposed) {
        onRecoveryFailed?.({
          type,
          message: message || type,
          formatted: label,
          error: err,
          exhausted: false,
        });
      }
      return { action: 'failed', error: err };
    }
  }

  return {
    markNotReady() {
      lastTransferredDeviceId = null;
      inFlightTransfer = null;
    },
    noteHealthyPlayback() {
      errorRecoveryCount = 0;
      lastErrorRecoveryAt = 0;
    },
    dispose() {
      disposed = true;
      lastTransferredDeviceId = null;
      inFlightTransfer = null;
      inFlightRecovery = null;
      inFlightResumeCheck = null;
      errorRecoveryCount = 0;
      lastErrorRecoveryAt = 0;
    },
    ensureTransferred,
    recoverDevice,
    recoverFromPlayerError,
    ensureDevice,
    executeWithDeviceRecovery,
    checkConnectionOnResume,
  };
}
