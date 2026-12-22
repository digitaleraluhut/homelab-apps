// Spotify Web Playback SDK controller with runtime video kill-switch.
// Reference: https://developer.spotify.com/documentation/web-playback-sdk/reference

import { checkPlaybackTrack } from './filter.js';
import { getValidAccessToken } from './pkce.js';

let sdkPromise = null;

function loadSdk(sdkUrl) {
  if (window.Spotify && typeof window.Spotify.Player === 'function') {
    return Promise.resolve(window.Spotify);
  }
  if (sdkPromise) return sdkPromise;

  sdkPromise = new Promise((resolve, reject) => {
    const prevReady = window.onSpotifyWebPlaybackSDKReady;
    window.onSpotifyWebPlaybackSDKReady = () => {
      if (typeof prevReady === 'function') prevReady();
      if (window.Spotify && typeof window.Spotify.Player === 'function') {
        resolve(window.Spotify);
      } else {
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

export function createPlayerController(config, callbacks) {
  let player = null;
  let deviceId = null;
  let lastState = null;
  let lastPlayingTrack = null;
  let userPaused = false;
  let blockedByKillSwitch = false;
  let pendingAdvanceTimer = null;
  let lastAdvancedFromUri = null;
  let attemptedResumeUri = null;

  function cancelPendingAdvance() {
    if (pendingAdvanceTimer !== null) {
      clearTimeout(pendingAdvanceTimer);
      pendingAdvanceTimer = null;
    }
  }

  function activateElement() {
    if (player && typeof player.activateElement === 'function') {
      return Promise.resolve(player.activateElement()).catch(() => {});
    }
    return Promise.resolve();
  }

  function scheduleAutoAdvance(finishedTrack, state) {
    cancelPendingAdvance();
    const delay =
      typeof callbacks.autoAdvanceDelayMs === 'number'
        ? callbacks.autoAdvanceDelayMs
        : DEFAULT_AUTO_ADVANCE_DELAY_MS;
    pendingAdvanceTimer = setTimeout(() => {
      pendingAdvanceTimer = null;
      if (userPaused || blockedByKillSwitch) return;
      if (lastState && !lastState.paused) return;
      lastAdvancedFromUri = finishedTrack.uri;
      lastPlayingTrack = null;
      callbacks.onTrackEnded?.({ finishedTrack, state });
    }, delay);
  }

  function scheduleAutoResume(trackUri) {
    cancelPendingAdvance();
    const delay =
      typeof callbacks.autoAdvanceDelayMs === 'number'
        ? callbacks.autoAdvanceDelayMs
        : DEFAULT_AUTO_ADVANCE_DELAY_MS;
    pendingAdvanceTimer = setTimeout(() => {
      pendingAdvanceTimer = null;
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

  async function init() {
    const Spotify = await loadSdk(config.sdkUrl);

    player = new Spotify.Player({
      name: 'Tonspur Web Player',
      getOAuthToken: (cb) => {
        getValidAccessToken(config)
          .then((token) => {
            if (token) cb(token);
          })
          .catch((err) => callbacks.onError?.(err.message));
      },
      volume: 1,
      enableMediaSession: true,
    });

    player.addListener('ready', ({ device_id }) => {
      deviceId = device_id;
      callbacks.onReady?.(device_id);
    });

    player.addListener('not_ready', () => {
      deviceId = null;
      cancelPendingAdvance();
      callbacks.onNotReady?.();
    });

    player.addListener('autoplay_failed', () => {
      if (blockedByKillSwitch || userPaused) return;
      callbacks.onAutoplayFailed?.();
    });

    player.addListener('player_state_changed', (state) => {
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
          scheduleAutoAdvance(prev, null);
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
        Promise.resolve(player.pause()).catch(() => {});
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
          scheduleAutoAdvance(lastPlayingTrack, state);
        }
        return;
      }

      // SDK transitioned to an allowed next track while playing, but left it paused at 0
      // (e.g. iOS Safari autoplay pause on track switch). Attempt a single resume.
      if (attemptedResumeUri !== currentTrack.uri) {
        scheduleAutoResume(currentTrack.uri);
      }
    });

    for (const errEvent of [
      'initialization_error',
      'authentication_error',
      'account_error',
      'playback_error',
    ]) {
      player.addListener(errEvent, ({ message }) => {
        callbacks.onError?.(`${errEvent}: ${message}`);
      });
    }

    const connected = await player.connect();
    if (!connected) {
      callbacks.onError?.('Could not connect the Spotify Web Playback SDK player.');
    }
  }

  return {
    init,
    getDeviceId() {
      return deviceId;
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
      cancelPendingAdvance();
      lastState = null;
      lastPlayingTrack = null;
      userPaused = false;
      blockedByKillSwitch = false;
      lastAdvancedFromUri = null;
      attemptedResumeUri = null;
      if (player) {
        player.disconnect();
        player = null;
      }
      deviceId = null;
    },
  };
}
