// Tonspur browser application entrypoint.
// Plain ES modules, no bundler, no third-party runtime dependencies.

import { checkPlaybackTrack, filterPlaylistItems } from './filter.js';
import {
  AuthError,
  TransientAuthError,
  clearSession,
  handleCallback,
  loadSession,
  startLogin,
} from './pkce.js';
import {
  AUTOPLAY_RETRY_HINT,
  buildResumePlayPayload,
  clearLastPlayback,
  computePlaybackPosition,
  createDeviceRecoveryCoordinator,
  createPlaybackSnapshot,
  createPlayerController,
  isOffsettableContextUri,
  loadLastPlayback,
  resolveNextAdvanceAction,
  saveLastPlayback,
  snapshotFromServerPlayback,
  snapshotToPausedPlayerState,
  syncContextQueue,
} from './player.js';
import { createPlaylistManager } from './playlists.js';
import {
  ARTIST_ALBUMS_LIMIT,
  SpotifyApiError,
  getAlbum,
  getAlbumTracks,
  getArtist,
  getArtistAlbums,
  getDevices,
  getMe,
  getPlaybackState,
  getPlaylist,
  getPlaylistItems,
  getSavedAlbums,
  getSavedTracks,
  getUserPlaylists,
  isAutoplayBlockedError,
  isDeviceNotFoundError,
  searchCatalog,
  skipToNext,
  skipToPrevious,
  startPlayback,
  transferPlayback,
} from './spotify.js';

const els = {
  notices: document.getElementById('notices'),
  authView: document.getElementById('auth-view'),
  appView: document.getElementById('app-view'),
  userControls: document.getElementById('user-controls'),
  userName: document.getElementById('user-name'),
  loginBtn: document.getElementById('login-btn'),
  logoutBtn: document.getElementById('logout-btn'),
  tabSearch: document.getElementById('tab-search'),
  tabLibrary: document.getElementById('tab-library'),
  searchForm: document.getElementById('search-form'),
  searchInput: document.getElementById('search-input'),
  searchSection: document.getElementById('search-section'),
  searchHint: document.getElementById('search-hint'),
  searchResults: document.getElementById('search-results'),
  librarySection: document.getElementById('library-section'),
  libraryResults: document.getElementById('library-results'),
  detailSection: document.getElementById('detail-section'),
  detailTitle: document.getElementById('detail-title'),
  detailContent: document.getElementById('detail-content'),
  detailBackBtn: document.getElementById('detail-back-btn'),
  playerBar: document.getElementById('player-bar'),
  nowPlaying: document.getElementById('now-playing'),
  nowPlayingTrigger: document.getElementById('now-playing-trigger'),
  nowArt: document.getElementById('now-art'),
  nowTitle: document.getElementById('now-title'),
  nowSubtitle: document.getElementById('now-subtitle'),
  nowAlbum: document.getElementById('now-album'),
  prevBtn: document.getElementById('prev-btn'),
  playPauseBtn: document.getElementById('play-pause-btn'),
  nextBtn: document.getElementById('next-btn'),
  seekSlider: document.getElementById('seek-slider'),
  timePos: document.getElementById('time-pos'),
  timeDur: document.getElementById('time-dur'),
  deviceStatus: document.getElementById('device-status'),
  playerExtra: document.querySelector('.player-extra'),
  nowPlayingDialog: document.getElementById('now-playing-dialog'),
  npBackdropImg: document.getElementById('np-backdrop-img'),
  npCloseBtn: document.getElementById('np-close-btn'),
  npArt: document.getElementById('np-art'),
  npArtPlaceholder: document.getElementById('np-art-placeholder'),
  npTitle: document.getElementById('np-title'),
  npSubtitle: document.getElementById('np-subtitle'),
  npAlbum: document.getElementById('np-album'),
  npAddToPlaylistBtn: document.getElementById('np-add-to-playlist-btn'),
  npSeekSlider: document.getElementById('np-seek-slider'),
  npTimePos: document.getElementById('np-time-pos'),
  npTimeDur: document.getElementById('np-time-dur'),
  npPrevBtn: document.getElementById('np-prev-btn'),
  npPlayPauseBtn: document.getElementById('np-play-pause-btn'),
  npNextBtn: document.getElementById('np-next-btn'),
};

let config = null;
let playerCtrl = null;
let recovery = null;
let activeContextQueue = null;
let lastPlayRequest = null;
let lastKnownPlayback = null;
let autoplayBlocked = false;
let pendingRecoveryPlay = null;
let currentUser = null;
let currentDetailPlaylistId = null;
let detailRequestSeq = 0;
let detailBackStack = [];
let currentDetailOpener = null;
let activeTab = 'search';
let activeLibraryTab = 'tracks';
let currentDurationMs = 0;
let isNowPlayingOpen = false;
let nowPlayingHistoryPushed = false;
let previousFocusEl = null;
let currentPlayingTrack = null;
let lastNpTrackKey = null;
let lastNpTrackTitle = null;
let lastNpArtistKey = null;
let pendingNpArtistScrollReset = false;

const PROGRESS_TICK_MS = 250;
const LAST_PLAYBACK_PERSIST_INTERVAL_MS = 5_000;
let lastPlaybackPersistAt = 0;
const playbackClock = {
  hasTrack: false,
  paused: true,
  durationMs: 0,
  basePositionMs: 0,
  baseTimestampMs: 0,
  timerId: null,
  activeScrubSlider: null,
};

function stopProgressTimer() {
  if (playbackClock.timerId !== null) {
    clearInterval(playbackClock.timerId);
    playbackClock.timerId = null;
  }
}

function resetPlaybackClock() {
  stopProgressTimer();
  playbackClock.hasTrack = false;
  playbackClock.paused = true;
  playbackClock.durationMs = 0;
  playbackClock.basePositionMs = 0;
  playbackClock.baseTimestampMs = 0;
  playbackClock.activeScrubSlider = null;
  currentDurationMs = 0;
}

function renderProgress(positionMs, durationMs = playbackClock.durationMs, { skipSlider = null } = {}) {
  const safeDuration = Math.max(0, Number(durationMs) || 0);
  const clampedPos =
    safeDuration > 0
      ? Math.max(0, Math.min(Number(positionMs) || 0, safeDuration))
      : Math.max(0, Number(positionMs) || 0);
  const posFormatted = formatMs(clampedPos);
  const durFormatted = formatMs(safeDuration);
  const sliderMax = String(safeDuration || 100);
  const sliderVal = String(Math.min(Math.round(clampedPos), safeDuration || 100));

  els.timePos.textContent = posFormatted;
  els.timeDur.textContent = durFormatted;
  els.npTimePos.textContent = posFormatted;
  els.npTimeDur.textContent = durFormatted;

  for (const slider of [els.seekSlider, els.npSeekSlider]) {
    if (!slider) continue;
    slider.max = sliderMax;
    if (slider !== skipSlider) {
      slider.value = sliderVal;
    }
  }
}

function persistLastPlayback({ force = false } = {}) {
  if (!lastKnownPlayback?.track) return;
  const now = Date.now();
  if (!force && now - lastPlaybackPersistAt < LAST_PLAYBACK_PERSIST_INTERVAL_MS) {
    return;
  }
  const pos = Math.max(
    0,
    Math.round(
      playbackClock.hasTrack ? computePlaybackPosition(playbackClock, now) : lastKnownPlayback.positionMs || 0,
    ),
  );
  lastKnownPlayback.positionMs = pos;
  const snapshot = createPlaybackSnapshot({
    track: lastKnownPlayback.track,
    contextUri: lastKnownPlayback.contextUri,
    positionMs: pos,
    durationMs: lastKnownPlayback.durationMs || playbackClock.durationMs || 0,
    queue: activeContextQueue,
    userId: currentUser?.id || null,
    savedAt: now,
  });
  if (snapshot && saveLastPlayback(snapshot)) {
    lastPlaybackPersistAt = now;
  }
}

function applyRestoredSnapshot(snapshot) {
  if (!snapshot?.track) return;
  lastKnownPlayback = {
    trackUri: snapshot.track.uri,
    track: snapshot.track,
    contextUri: snapshot.contextUri || null,
    positionMs: snapshot.positionMs || 0,
    durationMs: snapshot.durationMs || snapshot.track.duration_ms || 0,
    nextTracks: [],
    previousTracks: [],
  };
  if (snapshot.queue) {
    activeContextQueue = snapshot.queue;
  } else if (isOffsettableContextUri(snapshot.contextUri)) {
    activeContextQueue = {
      contextUri: snapshot.contextUri,
      uris: null,
      index: 0,
      hasMore: true,
    };
  } else {
    activeContextQueue = null;
  }
  updateNowPlaying(snapshotToPausedPlayerState(snapshot));
}

function tickProgress() {
  if (!playbackClock.hasTrack || playbackClock.paused) {
    stopProgressTimer();
    return;
  }
  if (playbackClock.activeScrubSlider) return;
  const pos = computePlaybackPosition(playbackClock);
  renderProgress(pos);
  persistLastPlayback();
  if (playbackClock.durationMs > 0 && pos >= playbackClock.durationMs) {
    stopProgressTimer();
  }
}

function syncProgressTimer() {
  if (!playbackClock.hasTrack || playbackClock.paused || playbackClock.activeScrubSlider) {
    stopProgressTimer();
    return;
  }
  if (playbackClock.durationMs > 0 && computePlaybackPosition(playbackClock) >= playbackClock.durationMs) {
    stopProgressTimer();
    return;
  }
  if (playbackClock.timerId === null) {
    playbackClock.timerId = setInterval(tickProgress, PROGRESS_TICK_MS);
  }
}

function commitSeek(targetPositionMs) {
  const safeDuration = Math.max(0, playbackClock.durationMs || currentDurationMs || 0);
  const rawPos = Number(targetPositionMs);
  const clampedPos = Number.isFinite(rawPos)
    ? Math.max(0, safeDuration > 0 ? Math.min(rawPos, safeDuration) : rawPos)
    : 0;

  if (playbackClock.hasTrack) {
    playbackClock.basePositionMs = clampedPos;
    playbackClock.baseTimestampMs = Date.now();
  }
  if (lastKnownPlayback) {
    lastKnownPlayback.positionMs = clampedPos;
    persistLastPlayback({ force: true });
  }
  renderProgress(clampedPos, safeDuration);
  syncProgressTimer();
  if (playerCtrl?.hasLiveState()) {
    Promise.resolve(playerCtrl.seek(clampedPos)).catch(() => {});
  }
}

function bindSeekSlider(slider, { onScrubActivity } = {}) {
  if (!slider) return;
  let pendingSeekCommit = false;
  let lastReleaseCommit = null;

  const beginScrub = () => {
    onScrubActivity?.();
    if (playbackClock.activeScrubSlider === slider) return;
    playbackClock.activeScrubSlider = slider;
    pendingSeekCommit = false;
    lastReleaseCommit = null;
    syncProgressTimer();
  };

  const endScrub = ({ commitIfPending = false } = {}) => {
    if (playbackClock.activeScrubSlider !== slider) return;
    onScrubActivity?.();
    playbackClock.activeScrubSlider = null;
    if (commitIfPending && pendingSeekCommit) {
      pendingSeekCommit = false;
      const val = Number(slider.value);
      lastReleaseCommit = { value: val, at: Date.now() };
      commitSeek(val);
      return;
    }
    pendingSeekCommit = false;
    renderProgress(computePlaybackPosition(playbackClock));
    syncProgressTimer();
  };

  slider.addEventListener('pointerdown', beginScrub);
  slider.addEventListener('touchstart', beginScrub, { passive: true });

  slider.addEventListener('input', () => {
    onScrubActivity?.();
    const previewPos = Number(slider.value);
    if (playbackClock.activeScrubSlider === slider) {
      pendingSeekCommit = true;
    }
    renderProgress(previewPos, playbackClock.durationMs, { skipSlider: slider });
  });

  slider.addEventListener('change', () => {
    onScrubActivity?.();
    const val = Number(slider.value);
    pendingSeekCommit = false;
    playbackClock.activeScrubSlider = null;
    if (
      lastReleaseCommit &&
      lastReleaseCommit.value === val &&
      Date.now() - lastReleaseCommit.at < 250
    ) {
      lastReleaseCommit = null;
      syncProgressTimer();
      return;
    }
    lastReleaseCommit = null;
    commitSeek(val);
  });

  const commitOnRelease = () => endScrub({ commitIfPending: true });
  const cancelScrub = () => endScrub({ commitIfPending: false });

  slider.addEventListener('pointerup', commitOnRelease);
  slider.addEventListener('pointercancel', cancelScrub);
  slider.addEventListener('touchend', commitOnRelease, { passive: true });
  slider.addEventListener('touchcancel', cancelScrub, { passive: true });
  slider.addEventListener('blur', cancelScrub);
  window.addEventListener('pointerup', commitOnRelease);
  window.addEventListener('pointercancel', cancelScrub);
  window.addEventListener('touchend', commitOnRelease, { passive: true });
  window.addEventListener('touchcancel', cancelScrub, { passive: true });
  window.addEventListener('blur', cancelScrub);
}

function showNotice(message, kind = 'error', testId = '') {
  const existing = testId ? els.notices.querySelector(`[data-testid="${testId}"]`) : null;
  if (existing) existing.remove();

  const box = document.createElement('div');
  box.className = kind === 'warn' ? 'notice notice-warn' : kind === 'ok' ? 'notice notice-ok' : 'notice';
  box.setAttribute('role', 'alert');
  if (testId) box.dataset.testid = testId;

  const text = document.createElement('span');
  text.textContent = message;
  box.appendChild(text);

  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'btn btn-secondary btn-sm';
  close.textContent = 'Dismiss';
  close.addEventListener('click', () => box.remove());
  box.appendChild(close);

  els.notices.appendChild(box);
}

function clearNotices() {
  els.notices.replaceChildren();
}

function formatMs(ms) {
  const totalSec = Math.max(0, Math.floor((ms || 0) / 1000));
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  return `${min}:${String(sec).padStart(2, '0')}`;
}

function firstImageUrl(images) {
  if (!Array.isArray(images) || images.length === 0) return '';
  return images[0]?.url || '';
}

function largestImageUrl(images) {
  if (!Array.isArray(images) || images.length === 0) return '';
  let best = null;
  let bestScore = -1;
  for (const img of images) {
    if (!img?.url) continue;
    const width = Number(img.width) || 0;
    const height = Number(img.height) || 0;
    const score = width && height ? width * height : Math.max(width, height);
    if (score > bestScore) {
      bestScore = score;
      best = img.url;
    }
  }
  return best || firstImageUrl(images);
}

function createArtImg(url, alt, className) {
  const img = document.createElement('img');
  img.className = className;
  img.alt = alt || '';
  img.loading = 'lazy';
  if (url) img.src = url;
  return img;
}

function handleError(err) {
  if (err instanceof AuthError) {
    showSignedOut();
    showNotice(err.message, 'error', 'auth-error');
    return;
  }
  if (err instanceof SpotifyApiError && err.status === 401) {
    clearSession();
    clearLastPlayback();
    showSignedOut();
    showNotice('Your Spotify session expired. Please sign in again.', 'error', 'auth-error');
    return;
  }
  if (err instanceof SpotifyApiError && err.status === 403) {
    showNotice(
      'Spotify returned 403 Forbidden. Make sure your Spotify account is allowlisted on this app and has access to this resource.',
      'error',
      'api-forbidden',
    );
    return;
  }
  showNotice(err?.message || 'Unexpected error.', 'error');
}

const playlistMgr = createPlaylistManager({
  getConfig: () => config,
  getCurrentUser: () => currentUser,
  showNotice,
  handleError,
  onPlaylistListChanged: () => {
    if (activeTab === 'library' && activeLibraryTab === 'playlists') {
      loadLibrary('playlists');
    }
  },
  onPlaylistDetailChanged: (pl, { force = false } = {}) => {
    if (!els.detailSection.hidden && (force || currentDetailPlaylistId === pl.id)) {
      openPlaylistDetail(pl);
    }
  },
  onPlaylistDeleted: (pl) => {
    if (!els.detailSection.hidden && currentDetailPlaylistId === pl.id) {
      closeDetailView();
    }
    if (activeTab === 'library' && activeLibraryTab === 'playlists') {
      loadLibrary('playlists');
    }
  },
});

function clearAutoplayNotice() {
  els.notices.querySelector('[data-testid="autoplay-blocked-notice"]')?.remove();
}

function clearPlayerErrorNotice() {
  els.notices.querySelector('[data-testid="player-error"]')?.remove();
}

function showAutoplayRetryNotice() {
  autoplayBlocked = true;
  showNotice(AUTOPLAY_RETRY_HINT, 'warn', 'autoplay-blocked-notice');
}

function buildRestorePayload(kind = 'current') {
  const queue = activeContextQueue;
  const known = lastKnownPlayback;

  if (kind === 'next') {
    if (queue && Array.isArray(queue.uris) && queue.uris.length > 0) {
      let idx = queue.index;
      if (known?.trackUri && queue.uris[idx] !== known.trackUri) {
        const found = queue.uris.indexOf(known.trackUri);
        if (found !== -1) idx = found;
      }
      const nextIdx = idx + 1;
      if (nextIdx < queue.uris.length) {
        return {
          payload: { context_uri: queue.contextUri, offset: { uri: queue.uris[nextIdx] } },
          nextIndex: nextIdx,
        };
      }
      if (!queue.hasMore) {
        return { done: true };
      }
    }
    const nextCandidate = known?.nextTracks?.[0] || null;
    if (nextCandidate?.uri && !checkPlaybackTrack(nextCandidate).blocked) {
      return {
        payload: isOffsettableContextUri(known.contextUri)
          ? { context_uri: known.contextUri, offset: { uri: nextCandidate.uri } }
          : { uris: [nextCandidate.uri] },
        fallbackUri: nextCandidate.uri,
        positionMs: 0,
      };
    }
    return null;
  }

  if (kind === 'prev') {
    if (queue && Array.isArray(queue.uris) && queue.uris.length > 0) {
      let idx = queue.index;
      if (known?.trackUri && queue.uris[idx] !== known.trackUri) {
        const found = queue.uris.indexOf(known.trackUri);
        if (found !== -1) idx = found;
      }
      const prevIdx = Math.max(0, idx - 1);
      return {
        payload: {
          context_uri: queue.contextUri,
          offset: { uri: queue.uris[prevIdx] },
          position_ms: 0,
        },
        nextIndex: prevIdx,
        fallbackUri: queue.uris[prevIdx],
        positionMs: 0,
      };
    }
    const prevCandidate =
      Array.isArray(known?.previousTracks) && known.previousTracks.length > 0
        ? known.previousTracks[known.previousTracks.length - 1]
        : null;
    if (prevCandidate?.uri && !checkPlaybackTrack(prevCandidate).blocked) {
      return {
        payload: isOffsettableContextUri(known.contextUri)
          ? { context_uri: known.contextUri, offset: { uri: prevCandidate.uri } }
          : { uris: [prevCandidate.uri] },
        fallbackUri: prevCandidate.uri,
        positionMs: 0,
      };
    }
    if (known?.trackUri) {
      const payload = buildResumePlayPayload({
        trackUri: known.trackUri,
        contextUri: known.contextUri,
        positionMs: 0,
        durationMs: known.durationMs || 0,
        track: known.track || null,
      });
      if (payload) {
        return { payload, fallbackUri: known.trackUri, positionMs: 0 };
      }
    }
    return null;
  }

  if (known?.trackUri) {
    const pos = Math.max(
      0,
      Math.round(playbackClock.hasTrack ? computePlaybackPosition(playbackClock) : known.positionMs || 0),
    );
    const payload = buildResumePlayPayload({
      trackUri: known.trackUri,
      contextUri: known.contextUri,
      positionMs: pos,
      durationMs: known.durationMs || playbackClock.durationMs || 0,
      track: known.track || null,
    });
    if (payload) {
      return {
        payload,
        fallbackUri: known.trackUri,
        positionMs: payload.position_ms ?? pos,
      };
    }
  }

  if (lastPlayRequest?.payload) {
    return { payload: lastPlayRequest.payload };
  }

  return null;
}

async function playPayload(payload, queue = null) {
  // Unlock audio element synchronously inside the user gesture (required on iOS Safari).
  playerCtrl?.activateElement();
  autoplayBlocked = false;
  pendingRecoveryPlay = null;
  clearAutoplayNotice();

  if (!playerCtrl || !recovery) {
    showNotice('Player is still connecting to Spotify. Please wait a moment and try again.', 'warn');
    return;
  }

  if (queue) {
    activeContextQueue = queue;
  } else if (payload?.context_uri) {
    activeContextQueue = {
      contextUri: payload.context_uri,
      uris: null,
      index: 0,
      hasMore: true,
    };
  } else {
    activeContextQueue = null;
  }
  lastPlayRequest = { payload, queue: activeContextQueue };
  playerCtrl.notePlaybackRequest();

  try {
    await recovery.executeWithDeviceRecovery(
      async (deviceId, { isRetry }) => {
        if (isRetry && !playerCtrl.isActivated()) {
          pendingRecoveryPlay = { payload, at: Date.now() };
        }
        await startPlayback(config, deviceId, payload);
      },
      { activate: true },
    );
  } catch (err) {
    pendingRecoveryPlay = null;
    if (isAutoplayBlockedError(err)) {
      showAutoplayRetryNotice();
      return;
    }
    handleError(err);
  }
}

async function restoreAndRunTransport(
  kind,
  {
    wasAutoplayBlocked = false,
    forceReconnect = false,
    preferStartPlayback = false,
    forceTokenRefresh = false,
  } = {},
) {
  if (!playerCtrl || !recovery) return;
  try {
    if (forceReconnect) {
      await recovery.recoverDevice(playerCtrl.getDeviceId(), {
        activate: true,
        transfer: true,
        reason: 'recovery',
        forceTokenRefresh,
      });
    } else {
      await recovery.ensureDevice({ activate: true, transfer: false });
    }
    const sdkState = await playerCtrl.getCurrentState();
    const sdkTrack = sdkState?.track_window?.current_track || null;
    const canUseSdkTransport = Boolean(
      !preferStartPlayback &&
        sdkTrack?.uri &&
        !sdkState?.blocked &&
        !checkPlaybackTrack(sdkTrack).blocked &&
        !(kind === 'togglePlay' && sdkState.paused && sdkState.disallows?.resuming),
    );
    if (canUseSdkTransport) {
      if (kind === 'togglePlay') {
        if (wasAutoplayBlocked && sdkState.paused) {
          await playerCtrl.resume();
        } else {
          await playerCtrl.togglePlay();
        }
        return;
      }
      if (kind === 'next') {
        await playerCtrl.nextTrack();
        return;
      }
      if (kind === 'prev') {
        await playerCtrl.previousTrack();
        return;
      }
    }

    const restored = buildRestorePayload(kind === 'togglePlay' ? 'current' : kind);
    if (restored?.done) return;
    if (restored?.payload) {
      if (typeof restored.nextIndex === 'number' && activeContextQueue) {
        activeContextQueue = { ...activeContextQueue, index: restored.nextIndex };
      }
      const startWithPayload = (payload) => {
        playerCtrl.notePlaybackRequest();
        return recovery.executeWithDeviceRecovery(
          async (deviceId, { isRetry }) => {
            if (isRetry && !playerCtrl.isActivated()) {
              pendingRecoveryPlay = { payload, at: Date.now() };
            }
            await startPlayback(config, deviceId, payload);
          },
          { activate: true },
        );
      };
      try {
        await startWithPayload(restored.payload);
      } catch (err) {
        const contextRejected =
          err instanceof SpotifyApiError &&
          (err.status === 400 || (err.status === 404 && !isDeviceNotFoundError(err)));
        if (contextRejected && restored.payload.context_uri && restored.fallbackUri) {
          await startWithPayload({
            uris: [restored.fallbackUri],
            position_ms: restored.positionMs ?? 0,
          });
        } else {
          throw err;
        }
      }
      return;
    }

    playerCtrl.notePlaybackRequest();
    if (kind === 'next') {
      await recovery.executeWithDeviceRecovery((deviceId) => skipToNext(config, deviceId), {
        activate: true,
      });
    } else if (kind === 'prev') {
      await recovery.executeWithDeviceRecovery((deviceId) => skipToPrevious(config, deviceId), {
        activate: true,
      });
    } else {
      await recovery.executeWithDeviceRecovery(
        (deviceId) => transferPlayback(config, deviceId, { play: true }),
        { activate: true, requireTransferOnRecovery: false },
      );
    }
  } catch (err) {
    pendingRecoveryPlay = null;
    if (isAutoplayBlockedError(err)) {
      showAutoplayRetryNotice();
      return;
    }
    handleError(err);
  }
}

function runSyncTransportCall(callFn, kind, opts = {}) {
  let result;
  try {
    result = callFn();
  } catch (err) {
    if (isAutoplayBlockedError(err)) {
      showAutoplayRetryNotice();
      return;
    }
    restoreAndRunTransport(kind, { ...opts, forceReconnect: true });
    return;
  }
  Promise.resolve(result).catch((err) => {
    if (isAutoplayBlockedError(err)) {
      showAutoplayRetryNotice();
      return;
    }
    restoreAndRunTransport(kind, { ...opts, forceReconnect: true });
  });
}

function handleTogglePlay() {
  const wasAutoplayBlocked = autoplayBlocked;
  autoplayBlocked = false;
  pendingRecoveryPlay = null;
  clearAutoplayNotice();
  clearPlayerErrorNotice();

  if (!playerCtrl || !recovery) return;

  if (playerCtrl.hasLiveState() && !playerCtrl.isReconnecting()) {
    const liveState = playerCtrl.getLastState();
    if (liveState?.paused && playerCtrl.isTokenStale?.()) {
      // Token expired or rotated while paused in foreground: activate synchronously and rebuild
      // with a fresh token before resuming track/position/context.
      playerCtrl.activateElement();
      restoreAndRunTransport('togglePlay', {
        wasAutoplayBlocked,
        forceReconnect: true,
        preferStartPlayback: true,
        forceTokenRefresh: true,
      });
      return;
    }
    if (
      !wasAutoplayBlocked &&
      liveState?.paused &&
      (!playerCtrl.isActivated() || Boolean(liveState.disallows?.resuming))
    ) {
      // Cold-transferred paused state on a fresh, never-activated SDK device (e.g. after app
      // restart on iOS): unlock audio synchronously and explicitly start on our own device_id.
      playerCtrl.activateElement();
      restoreAndRunTransport('togglePlay', { wasAutoplayBlocked, preferStartPlayback: true });
      return;
    }
    const callFn =
      wasAutoplayBlocked && liveState?.paused
        ? () => playerCtrl.resume()
        : () => playerCtrl.togglePlay();
    runSyncTransportCall(callFn, 'togglePlay', { wasAutoplayBlocked });
    return;
  }

  // Synchronously unlock the current (possibly newly rebuilt) SDK player inside the tap gesture.
  playerCtrl.activateElement();
  restoreAndRunTransport('togglePlay', { wasAutoplayBlocked });
}

function handleNextTrack() {
  autoplayBlocked = false;
  pendingRecoveryPlay = null;
  clearAutoplayNotice();

  if (!playerCtrl || !recovery) return;

  if (playerCtrl.hasLiveState() && !playerCtrl.isReconnecting()) {
    runSyncTransportCall(() => playerCtrl.nextTrack(), 'next');
    return;
  }

  playerCtrl.activateElement();
  restoreAndRunTransport('next');
}

function handlePreviousTrack() {
  autoplayBlocked = false;
  pendingRecoveryPlay = null;
  clearAutoplayNotice();

  if (!playerCtrl || !recovery) return;

  if (playerCtrl.hasLiveState() && !playerCtrl.isReconnecting()) {
    runSyncTransportCall(() => playerCtrl.previousTrack(), 'prev');
    return;
  }

  playerCtrl.activateElement();
  restoreAndRunTransport('prev');
}

async function advanceAfterTrackEnd({ finishedTrack, state }) {
  const action = resolveNextAdvanceAction(activeContextQueue, finishedTrack, state);
  if (action.type === 'none') return;
  if (typeof action.nextIndex === 'number' && activeContextQueue) {
    activeContextQueue = { ...activeContextQueue, index: action.nextIndex };
  }
  if (action.type === 'sdk-next') {
    try {
      await playerCtrl?.nextTrack();
      return;
    } catch {
      // Fall through to payload or Web API recovery below.
    }
  }
  if (action.payload && recovery) {
    try {
      await recovery.executeWithDeviceRecovery(
        (deviceId) => startPlayback(config, deviceId, action.payload),
        { activate: false },
      );
    } catch (err) {
      if (isAutoplayBlockedError(err)) {
        showAutoplayRetryNotice();
        return;
      }
      handleError(err);
    }
    return;
  }
  if (action.type === 'sdk-next' && recovery) {
    try {
      await recovery.executeWithDeviceRecovery((deviceId) => skipToNext(config, deviceId), {
        activate: false,
      });
    } catch (err) {
      if (isAutoplayBlockedError(err)) {
        showAutoplayRetryNotice();
        return;
      }
      handleError(err);
    }
  }
}

function extractArtistId(artist) {
  if (!artist || typeof artist !== 'object') return '';
  if (typeof artist.id === 'string' && artist.id) return artist.id;
  if (typeof artist.uri === 'string' && artist.uri.startsWith('spotify:artist:')) {
    return artist.uri.slice('spotify:artist:'.length);
  }
  return '';
}

function createChevronRightSvg() {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('class', 'np-meta-chevron');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('fill', 'currentColor');
  path.setAttribute(
    'd',
    'M9.29 6.71a1 1 0 0 0 0 1.41L13.17 12l-3.88 3.88a1 1 0 1 0 1.42 1.41l4.59-4.58a1 1 0 0 0 0-1.42l-4.59-4.58a1 1 0 0 0-1.42 0z',
  );
  svg.appendChild(path);
  return svg;
}

function setNpMetaButtonContent(btn, label) {
  const span = document.createElement('span');
  span.className = 'np-meta-label';
  span.textContent = label;
  btn.replaceChildren(span, createChevronRightSvg());
}

function albumLink(album) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'link-btn album-link';
  btn.textContent = album.name;
  btn.addEventListener('click', () => openAlbumDetail(album));
  return btn;
}

function setPlayPause(paused) {
  const state = paused ? 'paused' : 'playing';
  const label = paused ? 'Play' : 'Pause';
  for (const btn of [els.playPauseBtn, els.npPlayPauseBtn]) {
    if (!btn) continue;
    btn.dataset.state = state;
    btn.setAttribute('aria-label', label);
  }
}

function updateNpSubtitleFade() {
  const el = els.npSubtitle;
  if (!el) return;
  if (!isNowPlayingOpen) {
    el.removeAttribute('data-fade');
    return;
  }
  const maxScroll = el.scrollWidth - el.clientWidth;
  if (maxScroll <= 1) {
    el.removeAttribute('data-fade');
    return;
  }
  const canLeft = el.scrollLeft > 1;
  const canRight = el.scrollLeft < maxScroll - 1;
  if (canLeft && canRight) {
    el.dataset.fade = 'both';
  } else if (canLeft) {
    el.dataset.fade = 'left';
  } else if (canRight) {
    el.dataset.fade = 'right';
  } else {
    el.removeAttribute('data-fade');
  }
}

function resetNpSubtitleScroll() {
  els.npSubtitle.scrollLeft = 0;
  pendingNpArtistScrollReset = !isNowPlayingOpen;
  updateNpSubtitleFade();
}

function syncModalNoticesHeight() {
  const height =
    isNowPlayingOpen && els.notices && els.notices.childElementCount > 0
      ? Math.ceil(els.notices.getBoundingClientRect().height)
      : 0;
  document.documentElement.style.setProperty('--modal-notices-height', `${height}px`);
}

function openNowPlayingView() {
  if (isNowPlayingOpen || els.playerBar.hidden) return;
  const active = document.activeElement;
  previousFocusEl =
    active instanceof HTMLElement && active !== document.body ? active : els.nowPlayingTrigger;
  isNowPlayingOpen = true;
  els.nowPlayingDialog.hidden = false;
  if (pendingNpArtistScrollReset) {
    els.npSubtitle.scrollLeft = 0;
    pendingNpArtistScrollReset = false;
  }
  updateNpSubtitleFade();
  els.nowPlayingTrigger.setAttribute('aria-expanded', 'true');
  document.body.classList.add('modal-open');
  syncModalNoticesHeight();
  nowPlayingHistoryPushed = true;
  window.history.pushState({ ...(window.history.state || {}), tonspurNowPlaying: true }, '');
  els.npCloseBtn.focus();
}

function closeNowPlayingView({ fromPopstate = false, restoreFocus = true } = {}) {
  if (!isNowPlayingOpen) return;
  playlistMgr.closeSheet({ restoreFocus: false });
  if (playbackClock.activeScrubSlider === els.npSeekSlider) {
    playbackClock.activeScrubSlider = null;
    renderProgress(computePlaybackPosition(playbackClock));
    syncProgressTimer();
  }
  isNowPlayingOpen = false;
  els.nowPlayingDialog.hidden = true;
  els.nowPlayingTrigger.setAttribute('aria-expanded', 'false');
  document.body.classList.remove('modal-open');
  syncModalNoticesHeight();

  if (nowPlayingHistoryPushed && !fromPopstate) {
    nowPlayingHistoryPushed = false;
    window.history.back();
  } else if (fromPopstate) {
    nowPlayingHistoryPushed = false;
  }

  const target = previousFocusEl;
  previousFocusEl = null;
  if (restoreFocus) {
    const focusTarget = target && target.isConnected ? target : els.nowPlayingTrigger;
    focusTarget?.focus();
  }
}

function trapDialogFocus(e) {
  if (!isNowPlayingOpen || e.key !== 'Tab') return;
  const focusables = [...els.nowPlayingDialog.querySelectorAll('button, input, [tabindex]')].filter(
    (el) => !el.hidden && !el.disabled && el.offsetParent !== null,
  );
  if (focusables.length === 0) return;
  const first = focusables[0];
  const last = focusables[focusables.length - 1];
  if (e.shiftKey && document.activeElement === first) {
    e.preventDefault();
    last.focus();
  } else if (!e.shiftKey && document.activeElement === last) {
    e.preventDefault();
    first.focus();
  }
}

function setDeviceStatus(message, isError = false) {
  els.deviceStatus.textContent = message;
  if (els.playerExtra) {
    els.playerExtra.classList.toggle('is-error', isError);
  }
}

function renderTrackList(tracks, contextUri = null, options = {}) {
  const list = document.createElement('div');
  list.className = 'list';
  const queueUris = options.queueUris || (contextUri ? tracks.map((t) => t.uri).filter(Boolean) : null);

  for (const track of tracks) {
    const row = document.createElement('div');
    row.className = 'list-row';

    const artUrl = firstImageUrl(track.album?.images);
    if (artUrl) row.appendChild(createArtImg(artUrl, track.album?.name || track.name, 'row-art'));

    const meta = document.createElement('div');
    meta.className = 'row-meta';
    const title = document.createElement('div');
    title.className = 'row-title';
    title.textContent = track.name;
    const sub = document.createElement('div');
    sub.className = 'row-sub';
    const artists = (track.artists || []).map((a) => a.name).join(', ');
    // The album name opens the album in the app (not inside that album's own list).
    const album = track.album;
    if (album?.id && album.name && album.uri !== contextUri) {
      if (artists) sub.append(`${artists} · `);
      sub.append(albumLink(album));
      sub.append(` · ${formatMs(track.duration_ms)}`);
    } else {
      const albumLabel = album?.uri && album.uri === contextUri ? '' : album?.name;
      sub.textContent = [artists, albumLabel, formatMs(track.duration_ms)].filter(Boolean).join(' · ');
    }
    meta.append(title, sub);

    const actions = document.createElement('div');
    actions.className = 'row-actions';
    const addBtn = playlistMgr.createAddToPlaylistButton(track);
    if (addBtn) actions.append(addBtn);
    if (options.playlist) {
      const removeBtn = playlistMgr.createRemoveFromPlaylistButton(track, options.playlist);
      if (removeBtn) actions.append(removeBtn);
    }
    const playBtn = document.createElement('button');
    playBtn.type = 'button';
    playBtn.className = 'btn btn-primary btn-sm';
    playBtn.textContent = 'Play';
    playBtn.addEventListener('click', () => {
      if (contextUri) {
        const index = options.queueIndices?.get(track) ?? queueUris.indexOf(track.uri);
        const queue = queueUris
          ? { contextUri, uris: queueUris, index: Math.max(0, index), hasMore: Boolean(options.hasMore) }
          : null;
        playPayload({ context_uri: contextUri, offset: { uri: track.uri } }, queue);
      } else {
        playPayload({ uris: [track.uri] });
      }
    });
    actions.append(playBtn);

    row.append(meta, actions);
    list.appendChild(row);
  }

  return list;
}

function renderEpisodeList(episodes, contextUri = null, options = {}) {
  const list = document.createElement('div');
  list.className = 'list';
  const queueUris = options.queueUris || (contextUri ? episodes.map((e) => e.uri).filter(Boolean) : null);

  for (const ep of episodes) {
    const row = document.createElement('div');
    row.className = 'list-row';
    row.dataset.episodeId = ep.id;

    const artUrl = firstImageUrl(ep.images) || firstImageUrl(ep.show?.images);
    if (artUrl) row.appendChild(createArtImg(artUrl, ep.name, 'row-art'));

    const meta = document.createElement('div');
    meta.className = 'row-meta';
    const title = document.createElement('div');
    title.className = 'row-title';
    title.textContent = ep.name;
    const sub = document.createElement('div');
    sub.className = 'row-sub';
    sub.textContent = [ep.show?.name, ep.release_date, formatMs(ep.duration_ms)].filter(Boolean).join(' · ');
    meta.append(title, sub);

    const actions = document.createElement('div');
    actions.className = 'row-actions';
    const playBtn = document.createElement('button');
    playBtn.type = 'button';
    playBtn.className = 'btn btn-primary btn-sm';
    playBtn.textContent = 'Play';
    playBtn.addEventListener('click', () => {
      if (contextUri) {
        const index = options.queueIndices?.get(ep) ?? queueUris.indexOf(ep.uri);
        const queue = queueUris
          ? { contextUri, uris: queueUris, index: Math.max(0, index), hasMore: Boolean(options.hasMore) }
          : null;
        playPayload({ context_uri: contextUri, offset: { uri: ep.uri } }, queue);
      } else {
        playPayload({ uris: [ep.uri] });
      }
    });
    actions.append(playBtn);

    row.append(meta, actions);
    list.appendChild(row);
  }

  return list;
}

function renderCardGrid(items, { getSubtitle, onOpen, onPlay, getExtraAction }) {
  const grid = document.createElement('div');
  grid.className = 'card-grid';

  for (const item of items) {
    const card = document.createElement('article');
    card.className = 'card';

    const artUrl = firstImageUrl(item.images);
    if (onOpen) {
      const trigger = document.createElement('button');
      trigger.type = 'button';
      trigger.className = 'card-open-trigger';
      if (artUrl) trigger.appendChild(createArtImg(artUrl, '', 'card-art'));

      const title = document.createElement('span');
      title.className = 'card-title';
      title.textContent = item.name;
      trigger.appendChild(title);
      trigger.addEventListener('click', () => onOpen(item));
      card.appendChild(trigger);
    } else {
      if (artUrl) card.appendChild(createArtImg(artUrl, item.name, 'card-art'));

      const title = document.createElement('div');
      title.className = 'card-title';
      title.textContent = item.name;
      card.appendChild(title);
    }

    const sub = document.createElement('div');
    sub.className = 'card-sub';
    sub.textContent = getSubtitle(item);

    const actions = document.createElement('div');
    actions.className = 'card-actions';

    if (onOpen) {
      const openBtn = document.createElement('button');
      openBtn.type = 'button';
      openBtn.className = 'btn btn-secondary btn-sm';
      openBtn.textContent = 'Open';
      openBtn.addEventListener('click', () => onOpen(item));
      actions.appendChild(openBtn);
    }

    if (onPlay) {
      const playBtn = document.createElement('button');
      playBtn.type = 'button';
      playBtn.className = 'btn btn-primary btn-sm';
      playBtn.textContent = 'Play';
      playBtn.addEventListener('click', () => onPlay(item));
      actions.appendChild(playBtn);
    }

    if (getExtraAction) {
      const extraBtn = getExtraAction(item);
      if (extraBtn) actions.appendChild(extraBtn);
    }

    card.append(sub, actions);
    grid.appendChild(card);
  }

  return grid;
}

function openDetailView(title, { pushBack = false, opener = null } = {}) {
  detailRequestSeq += 1;
  if (pushBack && !els.detailSection.hidden && currentDetailOpener) {
    detailBackStack.push(currentDetailOpener);
  } else if (!pushBack) {
    detailBackStack = [];
  }
  currentDetailOpener = opener;
  currentDetailPlaylistId = null;
  document.getElementById('detail-playlist-delete')?.remove();
  els.searchSection.hidden = true;
  els.librarySection.hidden = true;
  els.detailSection.hidden = false;
  els.detailTitle.textContent = title;
  els.detailContent.replaceChildren();
  return detailRequestSeq;
}

function closeDetailView({ popBack = false } = {}) {
  if (popBack && detailBackStack.length > 0) {
    const previous = detailBackStack.pop();
    previous?.();
    return;
  }
  detailRequestSeq += 1;
  detailBackStack = [];
  currentDetailOpener = null;
  currentDetailPlaylistId = null;
  document.getElementById('detail-playlist-delete')?.remove();
  els.detailSection.hidden = true;
  els.searchSection.hidden = activeTab !== 'search';
  els.librarySection.hidden = activeTab !== 'library';
}

function formatAlbumReleaseSubtitle(album) {
  const year = typeof album?.release_date === 'string' ? album.release_date.slice(0, 4) : '';
  const rawType = album?.album_group || album?.album_type || '';
  const typeLabel = rawType ? rawType.charAt(0).toUpperCase() + rawType.slice(1) : '';
  return [year, typeLabel].filter(Boolean).join(' · ');
}

async function openArtistDetail(artist, { pushBack = false } = {}) {
  const artistId = extractArtistId(artist);
  if (!artistId) return;
  const reqId = openDetailView(artist.name || 'Artist', {
    pushBack,
    opener: () => openArtistDetail({ id: artistId, name: artist.name }, { pushBack: false }),
  });

  try {
    const [fullArtist, albumsData] = await Promise.all([
      getArtist(config, artistId).catch(() => artist),
      getArtistAlbums(config, artistId, { offset: 0, limit: ARTIST_ALBUMS_LIMIT }),
    ]);
    if (reqId !== detailRequestSeq) return;

    const effectiveArtist = fullArtist || artist;
    const artistName = effectiveArtist?.name || artist.name || 'Artist';
    els.detailTitle.textContent = artistName;
    currentDetailOpener = () => openArtistDetail({ id: artistId, name: artistName }, { pushBack: false });

    const header = document.createElement('div');
    header.className = 'artist-header';
    header.dataset.testid = 'artist-header';
    const avatarUrl = firstImageUrl(effectiveArtist?.images);
    if (avatarUrl) {
      header.appendChild(createArtImg(avatarUrl, artistName, 'artist-avatar'));
    }
    const headerMeta = document.createElement('div');
    headerMeta.className = 'artist-header-meta';
    const label = document.createElement('div');
    label.className = 'artist-header-label';
    label.textContent = 'Artist';
    const heading = document.createElement('h3');
    heading.className = 'artist-header-name';
    heading.textContent = artistName;
    headerMeta.append(label, heading);
    header.appendChild(headerMeta);
    els.detailContent.appendChild(header);

    const filterAlbums = (items) =>
      (Array.isArray(items) ? items : []).filter((a) => a && a.type === 'album' && a.id && a.uri);

    const initialAlbums = filterAlbums(albumsData?.items);
    if (initialAlbums.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'empty-hint';
      empty.textContent = 'No albums or singles found for this artist.';
      els.detailContent.appendChild(empty);
      return;
    }

    const cardOptions = {
      getSubtitle: formatAlbumReleaseSubtitle,
      onOpen: (a) => openAlbumDetail(a, { pushBack: true }),
      onPlay: (a) => playPayload({ context_uri: a.uri }),
    };
    const grid = renderCardGrid(initialAlbums, cardOptions);
    appendResultGroup(els.detailContent, 'Albums & Singles', grid);

    let nextOffset = (Number(albumsData?.offset) || 0) + (Array.isArray(albumsData?.items) ? albumsData.items.length : 0);
    if (albumsData?.next) {
      const loadMoreBtn = document.createElement('button');
      loadMoreBtn.type = 'button';
      loadMoreBtn.className = 'btn btn-secondary artist-load-more';
      loadMoreBtn.dataset.testid = 'artist-load-more';
      loadMoreBtn.textContent = 'Load more';
      loadMoreBtn.addEventListener('click', async () => {
        loadMoreBtn.disabled = true;
        try {
          const more = await getArtistAlbums(config, artistId, {
            offset: nextOffset,
            limit: ARTIST_ALBUMS_LIMIT,
          });
          if (reqId !== detailRequestSeq) return;
          const moreAlbums = filterAlbums(more?.items);
          if (moreAlbums.length > 0) {
            const moreGrid = renderCardGrid(moreAlbums, cardOptions);
            grid.append(...moreGrid.childNodes);
          }
          nextOffset += Array.isArray(more?.items) ? more.items.length : 0;
          if (!more?.next || moreAlbums.length === 0) {
            loadMoreBtn.remove();
          } else {
            loadMoreBtn.disabled = false;
          }
        } catch (err) {
          loadMoreBtn.disabled = false;
          handleError(err);
        }
      });
      els.detailContent.appendChild(loadMoreBtn);
    }
  } catch (err) {
    if (reqId !== detailRequestSeq) return;
    handleError(err);
  }
}

async function openAlbumDetail(album, { pushBack = false } = {}) {
  const reqId = openDetailView(album.name, {
    pushBack,
    opener: () => openAlbumDetail(album, { pushBack: false }),
  });
  try {
    const [fullAlbum, tracksData] = await Promise.all([
      getAlbum(config, album.id),
      getAlbumTracks(config, album.id),
    ]);
    if (reqId !== detailRequestSeq) return;
    const tracks = (tracksData?.items || []).map((t) => ({
      ...t,
      album: t.album || fullAlbum || album,
    }));
    if (tracks.length === 0) {
      els.detailContent.textContent = 'No playable tracks found in this album.';
      return;
    }
    els.detailContent.appendChild(
      renderTrackList(tracks, album.uri, { hasMore: Boolean(tracksData?.next) }),
    );
  } catch (err) {
    if (reqId !== detailRequestSeq) return;
    handleError(err);
  }
}

async function openPlaylistDetail(playlist, { pushBack = false } = {}) {
  const reqId = openDetailView(playlist.name, {
    pushBack,
    opener: () => openPlaylistDetail(playlist, { pushBack: false }),
  });
  currentDetailPlaylistId = playlist.id;
  try {
    const [fullPlaylist, itemsData] = await Promise.all([
      getPlaylist(config, playlist.id).catch(() => playlist),
      getPlaylistItems(config, playlist.id),
    ]);
    if (reqId !== detailRequestSeq) return;
    const effectivePlaylist = fullPlaylist || playlist;
    const deleteBtn = playlistMgr.createDeletePlaylistButton(effectivePlaylist);
    if (deleteBtn && els.detailTitle.parentElement) {
      deleteBtn.id = 'detail-playlist-delete';
      els.detailTitle.parentElement.appendChild(deleteBtn);
    }
    const allowed = filterPlaylistItems(itemsData?.items || []);
    const tracks = allowed.filter((m) => m.type === 'track');
    const episodes = allowed.filter((m) => m.type === 'episode');

    if (tracks.length === 0 && episodes.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'empty-hint';
      empty.textContent = 'No playable audio tracks found in this playlist.';
      els.detailContent.appendChild(empty);
      return;
    }
    const playlistUri =
      effectivePlaylist.uri || (effectivePlaylist.id ? `spotify:playlist:${effectivePlaylist.id}` : null);
    const queueOpts = {
      queueUris: allowed.map((m) => m.uri).filter(Boolean),
      queueIndices: new Map(allowed.map((m, idx) => [m, idx])),
      hasMore: Boolean(itemsData?.next),
    };
    if (tracks.length > 0) {
      els.detailContent.appendChild(
        renderTrackList(tracks, playlistUri, { playlist: effectivePlaylist, ...queueOpts }),
      );
    }
    if (episodes.length > 0) {
      els.detailContent.appendChild(renderEpisodeList(episodes, playlistUri, queueOpts));
    }
  } catch (err) {
    if (reqId !== detailRequestSeq) return;
    if (err instanceof SpotifyApiError && err.status === 403) {
      const msg = document.createElement('div');
      msg.className = 'notice';
      msg.setAttribute('role', 'alert');
      msg.dataset.testid = 'playlist-forbidden';
      msg.textContent =
        'Spotify denied access to this playlist (403 Forbidden). In Personal / Development Mode, Spotify may restrict reading items of playlists you do not own or collaborate on.';
      els.detailContent.appendChild(msg);
      return;
    }
    handleError(err);
  }
}

function appendResultGroup(container, heading, contentEl) {
  const group = document.createElement('div');
  group.className = 'result-group';
  const h2 = document.createElement('h2');
  h2.textContent = heading;
  group.append(h2, contentEl);
  container.appendChild(group);
}

async function runSearch(query) {
  activeTab = 'search';
  els.tabSearch.classList.add('active');
  els.tabLibrary.classList.remove('active');
  closeDetailView();
  els.searchHint.hidden = true;
  els.searchResults.replaceChildren();

  try {
    const data = await searchCatalog(config, query);
    const tracks = data?.tracks?.items || [];
    const albums = data?.albums?.items || [];
    const playlists = (data?.playlists?.items || []).filter(Boolean);

    if (tracks.length > 0) {
      appendResultGroup(els.searchResults, 'Tracks', renderTrackList(tracks));
    }
    if (albums.length > 0) {
      appendResultGroup(
        els.searchResults,
        'Albums',
        renderCardGrid(albums, {
          getSubtitle: (a) => (a.artists || []).map((x) => x.name).join(', '),
          onOpen: openAlbumDetail,
          onPlay: (a) => playPayload({ context_uri: a.uri }),
        }),
      );
    }
    if (playlists.length > 0) {
      appendResultGroup(
        els.searchResults,
        'Playlists',
        renderCardGrid(playlists, {
          getSubtitle: (p) => p.owner?.display_name || 'Playlist',
          onOpen: openPlaylistDetail,
          onPlay: (p) => playPayload({ context_uri: p.uri }),
        }),
      );
    }

    if (els.searchResults.childElementCount === 0) {
      const empty = document.createElement('p');
      empty.className = 'empty-hint';
      empty.textContent = 'No matching music found.';
      els.searchResults.appendChild(empty);
    }
  } catch (err) {
    handleError(err);
  }
}

async function loadLibrary(section) {
  activeLibraryTab = section;
  for (const btn of document.querySelectorAll('.subtab')) {
    btn.classList.toggle('active', btn.dataset.lib === section);
  }
  els.libraryResults.replaceChildren();

  try {
    if (section === 'tracks') {
      const data = await getSavedTracks(config);
      const tracks = (data?.items || []).map((i) => i.track).filter(Boolean);
      if (tracks.length === 0) {
        els.libraryResults.textContent = 'No liked songs found.';
        return;
      }
      els.libraryResults.appendChild(renderTrackList(tracks));
    } else if (section === 'albums') {
      const data = await getSavedAlbums(config);
      const albums = (data?.items || []).map((i) => i.album).filter(Boolean);
      if (albums.length === 0) {
        els.libraryResults.textContent = 'No saved albums found.';
        return;
      }
      els.libraryResults.appendChild(
        renderCardGrid(albums, {
          getSubtitle: (a) => (a.artists || []).map((x) => x.name).join(', '),
          onOpen: openAlbumDetail,
          onPlay: (a) => playPayload({ context_uri: a.uri }),
        }),
      );
    } else if (section === 'playlists') {
      const data = await getUserPlaylists(config);
      if (activeLibraryTab !== 'playlists') return;
      els.libraryResults.replaceChildren();
      els.libraryResults.appendChild(playlistMgr.createPlaylistsToolbar());
      const playlists = (data?.items || []).filter(Boolean);
      if (playlists.length === 0) {
        const empty = document.createElement('p');
        empty.className = 'empty-hint';
        empty.textContent = 'No playlists found.';
        els.libraryResults.appendChild(empty);
        return;
      }
      els.libraryResults.appendChild(
        renderCardGrid(playlists, {
          getSubtitle: (p) => p.owner?.display_name || 'Playlist',
          onOpen: openPlaylistDetail,
          onPlay: (p) => playPayload({ context_uri: p.uri }),
          getExtraAction: (p) => playlistMgr.createDeletePlaylistButton(p, { compact: true }),
        }),
      );
    }
  } catch (err) {
    handleError(err);
  }
}

function setNowPlayingAddableTrack(track) {
  if (playlistMgr.isAddableTrack(track)) {
    currentPlayingTrack = {
      uri: track.uri,
      name: track.name || 'Unknown',
      type: 'track',
    };
    els.npAddToPlaylistBtn.hidden = false;
  } else {
    currentPlayingTrack = null;
    els.npAddToPlaylistBtn.hidden = true;
  }
}

function updateNowPlaying(state) {
  if (!state || state.blocked) {
    stopProgressTimer();
    playbackClock.hasTrack = false;
    playbackClock.paused = true;
    playbackClock.activeScrubSlider = null;
    playbackClock.basePositionMs = 0;
    playbackClock.durationMs = 0;
    setPlayPause(true);
    setNowPlayingAddableTrack(null);
    els.nowAlbum.hidden = true;
    els.npAlbum.hidden = true;
    if (state?.blocked) {
      els.nowTitle.textContent = 'Playback blocked';
      els.nowSubtitle.textContent = 'Video content is not permitted';
      els.nowArt.hidden = true;
      els.npTitle.textContent = 'Playback blocked';
      lastNpTrackKey = null;
      lastNpTrackTitle = null;
      lastNpArtistKey = null;
      els.npSubtitle.textContent = 'Video content is not permitted';
      resetNpSubtitleScroll();
      els.npArt.hidden = true;
      els.npArtPlaceholder.hidden = false;
      els.npBackdropImg.hidden = true;
    } else {
      lastNpTrackKey = null;
      lastNpTrackTitle = null;
      lastNpArtistKey = null;
    }
    return;
  }

  const track = state.track_window?.current_track;
  if (!track) {
    stopProgressTimer();
    playbackClock.hasTrack = false;
    playbackClock.paused = true;
    playbackClock.activeScrubSlider = null;
    setNowPlayingAddableTrack(null);
    return;
  }

  setNowPlayingAddableTrack(track);

  const titleText = track.name || 'Unknown';
  const rawArtists = Array.isArray(track.artists) ? track.artists.filter((a) => a && a.name) : [];
  const artists = rawArtists.map((a) => a.name).join(', ');
  const subtitleText = artists || track.album?.name || '';

  els.nowTitle.textContent = titleText;
  els.nowSubtitle.textContent = subtitleText;
  els.npTitle.textContent = titleText;

  const artistKey =
    rawArtists.length > 0
      ? rawArtists.map((a) => `${extractArtistId(a)}\0${a.name}`).join('\x1f')
      : `\x1e${subtitleText}`;
  const trackKey = track.uri || track.id || `${titleText}\0${artistKey}`;
  const trackChanged = trackKey !== lastNpTrackKey || titleText !== lastNpTrackTitle;
  const artistsChanged = artistKey !== lastNpArtistKey;

  if (trackChanged || artistsChanged) {
    els.npSubtitle.replaceChildren();
    if (rawArtists.length > 0) {
      for (const artist of rawArtists) {
        const artistId = extractArtistId(artist);
        if (artistId) {
          const artistRef = { id: artistId, name: artist.name };
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'np-meta-btn np-artist-btn';
          btn.dataset.artistId = artistId;
          btn.setAttribute('aria-label', `Artist: ${artist.name}`);
          setNpMetaButtonContent(btn, artist.name);
          btn.addEventListener('click', () => {
            closeNowPlayingView({ restoreFocus: false });
            openArtistDetail(artistRef);
          });
          els.npSubtitle.appendChild(btn);
        } else {
          const span = document.createElement('span');
          span.className = 'np-subtitle-text';
          span.textContent = artist.name;
          els.npSubtitle.appendChild(span);
        }
      }
    } else if (subtitleText) {
      const span = document.createElement('span');
      span.className = 'np-subtitle-text';
      span.textContent = subtitleText;
      els.npSubtitle.appendChild(span);
    }
    lastNpTrackKey = trackKey;
    lastNpTrackTitle = titleText;
    lastNpArtistKey = artistKey;
    resetNpSubtitleScroll();
  } else {
    updateNpSubtitleFade();
  }

  // Album of the current track, opened in the app; the SDK gives its uri (spotify:album:<id>).
  const albumId = track.album?.uri?.startsWith('spotify:album:') ? track.album.uri.slice(14) : '';
  if (albumId && track.album?.name) {
    const albumRef = { id: albumId, name: track.album.name, uri: track.album.uri };
    els.nowAlbum.textContent = track.album.name;
    els.nowAlbum.onclick = () => openAlbumDetail(albumRef);
    els.nowAlbum.hidden = false;

    setNpMetaButtonContent(els.npAlbum, track.album.name);
    els.npAlbum.setAttribute('aria-label', `Album: ${track.album.name}`);
    els.npAlbum.onclick = () => {
      closeNowPlayingView({ restoreFocus: false });
      openAlbumDetail(albumRef);
    };
    els.npAlbum.hidden = false;
  } else {
    els.nowAlbum.hidden = true;
    els.npAlbum.hidden = true;
    els.npAlbum.replaceChildren();
    els.npAlbum.onclick = null;
  }

  const artAlt = track.album?.name || track.name || '';
  const miniArtUrl = firstImageUrl(track.album?.images);
  if (miniArtUrl) {
    els.nowArt.src = miniArtUrl;
    els.nowArt.alt = artAlt;
    els.nowArt.hidden = false;
  } else {
    els.nowArt.hidden = true;
  }

  const largeArtUrl = largestImageUrl(track.album?.images);
  if (largeArtUrl) {
    els.npArt.src = largeArtUrl;
    els.npArt.alt = artAlt;
    els.npArt.hidden = false;
    els.npArtPlaceholder.hidden = true;
    els.npBackdropImg.src = largeArtUrl;
    els.npBackdropImg.hidden = false;
  } else {
    els.npArt.hidden = true;
    els.npArtPlaceholder.hidden = false;
    els.npBackdropImg.hidden = true;
  }

  setPlayPause(state.paused);
  currentDurationMs = Number(state.duration || track.duration_ms || 0);
  const positionMs = Number(state.position || 0);

  playbackClock.hasTrack = true;
  playbackClock.paused = Boolean(state.paused);
  playbackClock.durationMs = currentDurationMs;
  playbackClock.basePositionMs =
    currentDurationMs > 0
      ? Math.max(0, Math.min(positionMs, currentDurationMs))
      : Math.max(0, positionMs);
  playbackClock.baseTimestampMs = Date.now();

  if (playbackClock.activeScrubSlider) {
    const durFormatted = formatMs(currentDurationMs);
    const sliderMax = String(currentDurationMs || 100);
    els.timeDur.textContent = durFormatted;
    els.npTimeDur.textContent = durFormatted;
    els.seekSlider.max = sliderMax;
    els.npSeekSlider.max = sliderMax;
  } else {
    renderProgress(playbackClock.basePositionMs, currentDurationMs);
  }
  syncProgressTimer();
}

function resetNowPlayingUi() {
  els.nowTitle.textContent = 'Nothing playing';
  els.nowSubtitle.textContent = '';
  els.nowArt.hidden = true;
  els.nowArt.removeAttribute('src');
  els.nowAlbum.hidden = true;
  els.nowAlbum.textContent = '';
  els.nowAlbum.onclick = null;
  els.npTitle.textContent = 'Nothing playing';
  lastNpTrackKey = null;
  lastNpTrackTitle = null;
  lastNpArtistKey = null;
  els.npSubtitle.replaceChildren();
  resetNpSubtitleScroll();
  els.npArt.hidden = true;
  els.npArt.removeAttribute('src');
  els.npArtPlaceholder.hidden = false;
  els.npBackdropImg.hidden = true;
  els.npBackdropImg.removeAttribute('src');
  els.npAlbum.hidden = true;
  els.npAlbum.replaceChildren();
  els.npAlbum.onclick = null;
  setPlayPause(true);
  renderProgress(0, 0);
}

function showSignedOut() {
  closeNowPlayingView({ restoreFocus: false });
  playlistMgr.closeSheet({ restoreFocus: false });
  resetPlaybackClock();
  resetNowPlayingUi();
  setNowPlayingAddableTrack(null);
  clearLastPlayback();
  lastPlaybackPersistAt = 0;
  currentUser = null;
  currentDetailPlaylistId = null;
  detailRequestSeq += 1;
  detailBackStack = [];
  currentDetailOpener = null;
  activeContextQueue = null;
  lastPlayRequest = null;
  lastKnownPlayback = null;
  autoplayBlocked = false;
  pendingRecoveryPlay = null;
  if (recovery) {
    recovery.dispose();
    recovery = null;
  }
  if (playerCtrl) {
    playerCtrl.disconnect();
    playerCtrl = null;
  }
  els.authView.hidden = false;
  els.appView.hidden = true;
  els.userControls.hidden = true;
  els.playerBar.hidden = true;
  els.userName.textContent = '';
  els.searchResults.replaceChildren();
  els.libraryResults.replaceChildren();
  els.detailContent.replaceChildren();
  setDeviceStatus('Connecting player...', false);
}

async function enterSignedInApp() {
  els.authView.hidden = true;
  els.appView.hidden = false;
  els.userControls.hidden = false;
  els.playerBar.hidden = false;

  try {
    const profile = await getMe(config);
    currentUser = profile;
    els.userName.textContent = profile.display_name || profile.id || 'Signed in';
    if (profile.product && profile.product !== 'premium') {
      showNotice(
        `Your Spotify account tier is "${profile.product}". Spotify Premium is required for browser playback.`,
        'warn',
        'premium-warning',
      );
    }
  } catch (err) {
    handleError(err);
    return;
  }

  // Restore last played track (display only, never autoplay). Prefer localStorage, fall back
  // to Spotify's server-side playback state (GET /me/player, already covered by existing scopes).
  const expectedUserId = currentUser?.id || null;
  const savedPlayback = loadLastPlayback({ userId: expectedUserId });
  if (savedPlayback) {
    applyRestoredSnapshot(savedPlayback);
  } else {
    getPlaybackState(config)
      .then((serverState) => {
        if ((currentUser?.id || null) !== expectedUserId) return;
        if (playerCtrl?.hasLiveState() || lastPlayRequest || lastKnownPlayback) return;
        const serverSnapshot = snapshotFromServerPlayback(serverState, { userId: expectedUserId });
        if (!serverSnapshot) return;
        applyRestoredSnapshot(serverSnapshot);
        saveLastPlayback(serverSnapshot);
      })
      .catch(() => {
        // Server-side playback fallback is best-effort; never interrupt or show errors on startup.
      });
  }

  if (recovery) {
    recovery.dispose();
    recovery = null;
  }
  if (playerCtrl) {
    playerCtrl.disconnect();
    playerCtrl = null;
  }

  playerCtrl = createPlayerController(config, {
    onReady: (deviceId, meta = {}) => {
      setDeviceStatus('Player ready', false);
      if (meta.reason === 'init') {
        recovery?.ensureTransferred(deviceId, { play: false, allowReconnect: true }).catch(() => {});
      }
    },
    onNotReady: () => {
      recovery?.markNotReady();
      playbackClock.paused = true;
      stopProgressTimer();
      setDeviceStatus('Player offline', true);
    },
    onStateChange: (state) => {
      if (!state) {
        if (lastKnownPlayback?.track) {
          playbackClock.paused = true;
          stopProgressTimer();
          setPlayPause(true);
          persistLastPlayback({ force: true });
          return;
        }
        updateNowPlaying(null);
        return;
      }
      if (!state.paused && !state.blocked) {
        autoplayBlocked = false;
        pendingRecoveryPlay = null;
        clearAutoplayNotice();
        clearPlayerErrorNotice();
        recovery?.noteHealthyPlayback();
      }
      if (!state.blocked) {
        activeContextQueue = syncContextQueue(activeContextQueue, state);
        const track = state.track_window?.current_track;
        if (track?.uri) {
          const contextUri = state.context?.uri || activeContextQueue?.contextUri || null;
          const positionMs = Number(state.position || 0);
          const durationMs = Number(state.duration || track.duration_ms || 0);
          const snapshot = createPlaybackSnapshot({
            track,
            contextUri,
            positionMs,
            durationMs,
            queue: activeContextQueue,
            userId: currentUser?.id || null,
          });
          lastKnownPlayback = {
            trackUri: track.uri,
            track: snapshot?.track || track,
            contextUri,
            positionMs,
            durationMs,
            nextTracks: Array.isArray(state.track_window?.next_tracks)
              ? state.track_window.next_tracks
              : [],
            previousTracks: Array.isArray(state.track_window?.previous_tracks)
              ? state.track_window.previous_tracks
              : [],
          };
          if (snapshot && saveLastPlayback(snapshot)) {
            lastPlaybackPersistAt = Date.now();
          }
        }
        if (
          pendingRecoveryPlay &&
          state.paused &&
          !state.loading &&
          Number(state.position || 0) === 0 &&
          !playerCtrl?.isActivated()
        ) {
          pendingRecoveryPlay = null;
          showAutoplayRetryNotice();
        }
      } else if (state.blocked) {
        autoplayBlocked = false;
        pendingRecoveryPlay = null;
        lastKnownPlayback = null;
        lastPlayRequest = null;
        clearLastPlayback();
      }
      updateNowPlaying(state);
    },
    onTrackEnded: (info) => {
      advanceAfterTrackEnd(info);
    },
    onAutoplayFailed: () => {
      pendingRecoveryPlay = null;
      showAutoplayRetryNotice();
    },
    onBlocked: (reason) => {
      autoplayBlocked = false;
      pendingRecoveryPlay = null;
      lastKnownPlayback = null;
      lastPlayRequest = null;
      clearLastPlayback();
      showNotice(reason, 'error', 'video-blocked-notice');
    },
    onAuthFailure: (err) => {
      handleError(err);
    },
    onRecoverableError: (info) => {
      persistLastPlayback({ force: true });
      playbackClock.paused = true;
      stopProgressTimer();
      setPlayPause(true);
      recovery?.recoverFromPlayerError(info);
    },
    onError: (message) => {
      setDeviceStatus(message, true);
      showNotice(message, 'error', 'player-error');
    },
  });

  recovery = createDeviceRecoveryCoordinator({
    playerCtrl,
    getDevices: () => getDevices(config),
    transferPlayback: (deviceId, opts) => transferPlayback(config, deviceId, opts),
    onStatusChange: setDeviceStatus,
    onRecovered: () => {
      clearPlayerErrorNotice();
    },
    onRecoveryFailed: ({ error, formatted, message, exhausted }) => {
      if (error instanceof AuthError) {
        handleError(error);
        return;
      }
      if (error instanceof TransientAuthError) {
        setDeviceStatus('Player offline', true);
        showNotice(error.message, 'error', 'player-error');
        return;
      }
      const detail = error?.message || formatted || message || 'playback_error';
      if (exhausted) {
        setDeviceStatus('Player error', true);
        showNotice(
          `Playback could not be restored after repeated errors (${detail}). Tap Play to retry or reload the app.`,
          'error',
          'player-error',
        );
        return;
      }
      setDeviceStatus(detail, true);
      showNotice(
        `Could not reconnect playback (${detail}). Tap Play to try again.`,
        'error',
        'player-error',
      );
    },
  });

  try {
    await playerCtrl.init();
  } catch (err) {
    setDeviceStatus(err.message, true);
    showNotice(err.message, 'error', 'player-error');
  }
}

function setTab(tab) {
  activeTab = tab;
  els.tabSearch.classList.toggle('active', tab === 'search');
  els.tabLibrary.classList.toggle('active', tab === 'library');
  closeDetailView();
  if (tab === 'library') {
    loadLibrary(activeLibraryTab);
  }
}

function bindEvents() {
  els.loginBtn.addEventListener('click', () => {
    clearNotices();
    startLogin(config).catch(handleError);
  });

  els.logoutBtn.addEventListener('click', () => {
    clearSession();
    clearLastPlayback();
    clearNotices();
    showSignedOut();
  });

  els.tabSearch.addEventListener('click', () => setTab('search'));
  els.tabLibrary.addEventListener('click', () => setTab('library'));
  els.detailBackBtn.addEventListener('click', () => closeDetailView({ popBack: true }));

  for (const btn of document.querySelectorAll('.subtab')) {
    btn.addEventListener('click', () => loadLibrary(btn.dataset.lib));
  }

  els.searchForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const q = els.searchInput.value.trim();
    if (q) runSearch(q);
  });

  const MINI_BAR_EXCLUDED_SELECTOR =
    'button:not(#now-playing-trigger), a[href], input, select, textarea, label, .progress-row, .transport';
  const MINI_SLIDER_GUARD_Y = 16;
  const MINI_SLIDER_GUARD_X = 12;
  const MINI_TRANSPORT_GUARD = 12;
  const MINI_SCRUB_CLICK_SUPPRESS_MS = 400;
  let lastMiniScrubAt = 0;
  let miniPointerStartedExcluded = false;
  let miniPointerStartedAllowed = false;

  const isPointNearMiniSlider = (clientX, clientY) => {
    if (!els.seekSlider || !Number.isFinite(clientX) || !Number.isFinite(clientY)) return false;
    const sliderRect = els.seekSlider.getBoundingClientRect();
    if (sliderRect.width <= 0 && sliderRect.height <= 0) return false;
    const row = els.seekSlider.closest('.progress-row');
    const rowRect = row ? row.getBoundingClientRect() : sliderRect;
    const top = Math.min(rowRect.top, sliderRect.top - MINI_SLIDER_GUARD_Y);
    const bottom = Math.max(rowRect.bottom, sliderRect.bottom + MINI_SLIDER_GUARD_Y);
    const left = Math.min(rowRect.left, sliderRect.left) - MINI_SLIDER_GUARD_X;
    const right = Math.max(rowRect.right, sliderRect.right) + MINI_SLIDER_GUARD_X;
    return clientX >= left && clientX <= right && clientY >= top && clientY <= bottom;
  };

  const isPointNearMiniTransport = (clientX, clientY) => {
    const transport = els.playPauseBtn?.closest('.transport');
    if (!transport || !Number.isFinite(clientX) || !Number.isFinite(clientY)) return false;
    const rect = transport.getBoundingClientRect();
    if (rect.width <= 0 && rect.height <= 0) return false;
    return (
      clientX >= rect.left - MINI_TRANSPORT_GUARD &&
      clientX <= rect.right + MINI_TRANSPORT_GUARD &&
      clientY >= rect.top - MINI_TRANSPORT_GUARD &&
      clientY <= rect.bottom + MINI_TRANSPORT_GUARD
    );
  };

  const isExcludedMiniBarInteraction = (target, clientX, clientY, { isPointer = true } = {}) => {
    const el = target instanceof Element ? target : null;
    if (el?.closest(MINI_BAR_EXCLUDED_SELECTOR)) return true;
    if (
      isPointer &&
      !el?.closest('#now-playing-trigger, #now-art') &&
      (isPointNearMiniSlider(clientX, clientY) || isPointNearMiniTransport(clientX, clientY))
    ) {
      return true;
    }
    return false;
  };

  els.playerBar.addEventListener('pointerdown', (e) => {
    const excluded = isExcludedMiniBarInteraction(e.target, e.clientX, e.clientY);
    miniPointerStartedExcluded = excluded;
    miniPointerStartedAllowed = !excluded;
  });
  els.playerBar.addEventListener(
    'touchstart',
    (e) => {
      const touch = e.touches?.[0];
      if (!touch) return;
      const excluded = isExcludedMiniBarInteraction(e.target, touch.clientX, touch.clientY);
      miniPointerStartedExcluded = excluded;
      miniPointerStartedAllowed = !excluded;
    },
    { passive: true },
  );

  els.playerBar.addEventListener('click', (e) => {
    const startedExcluded = miniPointerStartedExcluded;
    const startedAllowed = miniPointerStartedAllowed;
    miniPointerStartedExcluded = false;
    miniPointerStartedAllowed = false;
    if (startedExcluded) return;
    const isPointerClick = e.detail > 0;
    if (
      !startedAllowed &&
      isPointerClick &&
      (playbackClock.activeScrubSlider === els.seekSlider ||
        Date.now() - lastMiniScrubAt < MINI_SCRUB_CLICK_SUPPRESS_MS)
    ) {
      return;
    }
    if (isExcludedMiniBarInteraction(e.target, e.clientX, e.clientY, { isPointer: isPointerClick })) {
      return;
    }
    openNowPlayingView();
  });

  els.npCloseBtn.addEventListener('click', () => closeNowPlayingView());
  els.npAddToPlaylistBtn.addEventListener('click', () => {
    if (!currentPlayingTrack) return;
    playlistMgr.openAddToPlaylistMenu(currentPlayingTrack, {
      returnFocusTo: els.npAddToPlaylistBtn,
    });
  });

  document.addEventListener('keydown', (e) => {
    if (!isNowPlayingOpen || playlistMgr.isSheetOpen()) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      closeNowPlayingView();
      return;
    }
    trapDialogFocus(e);
  });

  window.addEventListener('popstate', () => {
    if (isNowPlayingOpen && !window.history.state?.tonspurNowPlaying) {
      closeNowPlayingView({ fromPopstate: true });
    }
  });

  // Optional swipe-down gesture on touchscreens to dismiss the fullscreen view.
  let swipeStartY = null;
  let swipeStartX = null;
  els.nowPlayingDialog.addEventListener(
    'touchstart',
    (e) => {
      if (
        e.touches.length !== 1 ||
        (e.target instanceof Element && e.target.closest('input[type="range"], #np-subtitle'))
      ) {
        swipeStartY = null;
        return;
      }
      if (els.nowPlayingDialog.scrollTop > 0) {
        swipeStartY = null;
        return;
      }
      swipeStartY = e.touches[0].clientY;
      swipeStartX = e.touches[0].clientX;
    },
    { passive: true },
  );
  els.nowPlayingDialog.addEventListener(
    'touchend',
    (e) => {
      if (swipeStartY === null || e.changedTouches.length !== 1) return;
      const dy = e.changedTouches[0].clientY - swipeStartY;
      const dx = Math.abs(e.changedTouches[0].clientX - swipeStartX);
      swipeStartY = null;
      swipeStartX = null;
      if (dy >= 70 && dy > dx * 1.5) {
        closeNowPlayingView();
      }
    },
    { passive: true },
  );

  // Horizontal artist row: edge fade, keyboard focus visibility, and swipe-vs-click guard.
  const ARTIST_ROW_DRAG_PX = 8;
  let artistRowPointerActive = false;
  let artistRowTracking = false;
  let artistRowStartX = 0;
  let artistRowStartScrollLeft = 0;
  let artistRowDragged = false;
  let artistRowSuppressClickUntil = 0;

  const beginArtistRowGesture = (clientX) => {
    artistRowPointerActive = true;
    artistRowTracking = true;
    artistRowStartX = clientX;
    artistRowStartScrollLeft = els.npSubtitle.scrollLeft;
    artistRowDragged = false;
    artistRowSuppressClickUntil = 0;
  };

  const moveArtistRowGesture = (clientX) => {
    if (!artistRowTracking) return;
    if (
      Math.abs(clientX - artistRowStartX) >= ARTIST_ROW_DRAG_PX ||
      Math.abs(els.npSubtitle.scrollLeft - artistRowStartScrollLeft) >= 2
    ) {
      artistRowDragged = true;
      artistRowSuppressClickUntil = Date.now() + 400;
    }
  };

  const endArtistRowGesture = (clientX) => {
    if (
      artistRowTracking &&
      ((Number.isFinite(clientX) && Math.abs(clientX - artistRowStartX) >= ARTIST_ROW_DRAG_PX) ||
        Math.abs(els.npSubtitle.scrollLeft - artistRowStartScrollLeft) >= 2)
    ) {
      artistRowDragged = true;
    }
    if (artistRowDragged) {
      artistRowSuppressClickUntil = Date.now() + 400;
    }
    artistRowTracking = false;
    artistRowPointerActive = false;
  };

  els.npSubtitle.addEventListener('pointerdown', (e) => {
    if (!e.isPrimary || (e.pointerType === 'mouse' && e.button !== 0)) return;
    beginArtistRowGesture(e.clientX);
  });
  els.npSubtitle.addEventListener('pointermove', (e) => {
    if (!e.isPrimary) return;
    moveArtistRowGesture(e.clientX);
  });
  els.npSubtitle.addEventListener(
    'touchstart',
    (e) => {
      if (e.touches.length !== 1) return;
      beginArtistRowGesture(e.touches[0].clientX);
    },
    { passive: true },
  );
  els.npSubtitle.addEventListener(
    'touchmove',
    (e) => {
      if (e.touches.length !== 1) return;
      moveArtistRowGesture(e.touches[0].clientX);
    },
    { passive: true },
  );
  window.addEventListener('pointerup', (e) => {
    if (!artistRowPointerActive && !artistRowTracking) return;
    endArtistRowGesture(e.clientX);
  });
  window.addEventListener('pointercancel', () => {
    if (!artistRowPointerActive && !artistRowTracking) return;
    endArtistRowGesture(NaN);
  });
  window.addEventListener(
    'touchend',
    (e) => {
      if (!artistRowPointerActive && !artistRowTracking && !artistRowDragged) return;
      endArtistRowGesture(e.changedTouches?.[0]?.clientX ?? NaN);
    },
    { passive: true },
  );
  window.addEventListener(
    'touchcancel',
    () => {
      if (!artistRowPointerActive && !artistRowTracking && !artistRowDragged) return;
      endArtistRowGesture(NaN);
    },
    { passive: true },
  );
  els.npSubtitle.addEventListener(
    'scroll',
    () => {
      if (
        (artistRowPointerActive || artistRowTracking) &&
        Math.abs(els.npSubtitle.scrollLeft - artistRowStartScrollLeft) >= 2
      ) {
        artistRowDragged = true;
        artistRowSuppressClickUntil = Date.now() + 400;
      }
      updateNpSubtitleFade();
    },
    { passive: true },
  );
  els.npSubtitle.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      artistRowDragged = false;
      artistRowSuppressClickUntil = 0;
    }
  });
  els.npSubtitle.addEventListener(
    'click',
    (e) => {
      if (artistRowDragged || Date.now() < artistRowSuppressClickUntil) {
        e.preventDefault();
        e.stopImmediatePropagation();
        artistRowDragged = false;
        artistRowSuppressClickUntil = 0;
      }
    },
    { capture: true },
  );
  els.npSubtitle.addEventListener('focusin', (e) => {
    if (artistRowPointerActive || !(e.target instanceof HTMLElement)) return;
    e.target.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    updateNpSubtitleFade();
  });
  window.addEventListener('resize', () => {
    updateNpSubtitleFade();
    syncModalNoticesHeight();
  });
  if (typeof ResizeObserver === 'function' && els.notices) {
    new ResizeObserver(syncModalNoticesHeight).observe(els.notices);
  }
  if (typeof MutationObserver === 'function' && els.notices) {
    new MutationObserver(syncModalNoticesHeight).observe(els.notices, { childList: true });
  }

  els.playPauseBtn.addEventListener('click', handleTogglePlay);
  els.prevBtn.addEventListener('click', handlePreviousTrack);
  els.nextBtn.addEventListener('click', handleNextTrack);
  bindSeekSlider(els.seekSlider, {
    onScrubActivity: () => {
      lastMiniScrubAt = Date.now();
    },
  });

  els.npPlayPauseBtn.addEventListener('click', handleTogglePlay);
  els.npPrevBtn.addEventListener('click', handlePreviousTrack);
  els.npNextBtn.addEventListener('click', handleNextTrack);
  bindSeekSlider(els.npSeekSlider);

  const handleResume = () => {
    if (document.hidden) {
      persistLastPlayback({ force: true });
    } else {
      tickProgress();
      recovery?.checkConnectionOnResume();
    }
  };
  document.addEventListener('visibilitychange', handleResume);
  window.addEventListener('pageshow', handleResume);
  window.addEventListener('pagehide', () => persistLastPlayback({ force: true }));
}

async function boot() {
  bindEvents();

  try {
    const res = await fetch('/config.json', { cache: 'no-store' });
    if (!res.ok) throw new Error(`Could not load /config.json (${res.status})`);
    config = await res.json();
  } catch (err) {
    showNotice(err.message, 'error');
    return;
  }

  // Spotify's license server refuses Widevine licenses to the embedded player in Firefox (403 on
  // widevine-license, 2026-12-21), while Safari (FairPlay) plays. Say so before anyone tries.
  if (/Firefox\//.test(navigator.userAgent)) {
    showNotice(
      'Playback does not work in Firefox: Spotify refuses the playback license to embedded players there. Please use Safari or Chrome.',
      'warn',
      'firefox-notice',
    );
  }

  const params = new URLSearchParams(window.location.search);
  const isCallback =
    params.has('code') ||
    params.has('error') ||
    (window.location.pathname === '/callback' && params.has('state'));

  if (isCallback) {
    try {
      await handleCallback(config, params);
    } catch (err) {
      showSignedOut();
      showNotice(err.message, 'error', 'auth-error');
      return;
    }
  } else if (window.location.pathname !== '/') {
    window.history.replaceState(window.history.state, '', '/');
  }

  if (loadSession()) {
    await enterSignedInApp();
  } else {
    showSignedOut();
  }
}

boot();
