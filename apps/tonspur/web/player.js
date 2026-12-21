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

export function createPlayerController(config, callbacks) {
  let player = null;
  let deviceId = null;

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
      volume: 0.8,
    });

    player.addListener('ready', ({ device_id }) => {
      deviceId = device_id;
      callbacks.onReady?.(device_id);
    });

    player.addListener('not_ready', () => {
      deviceId = null;
      callbacks.onNotReady?.();
    });

    player.addListener('player_state_changed', (state) => {
      if (!state) {
        callbacks.onStateChange?.(null);
        return;
      }
      const currentTrack = state.track_window?.current_track;
      const verdict = checkPlaybackTrack(currentTrack);
      if (verdict.blocked) {
        Promise.resolve(player.pause()).catch(() => {});
        callbacks.onBlocked?.(verdict.reason);
        callbacks.onStateChange?.({ ...state, paused: true, blocked: true });
        return;
      }
      callbacks.onStateChange?.(state);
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
    togglePlay() {
      return player ? player.togglePlay() : Promise.resolve();
    },
    pause() {
      return player ? player.pause() : Promise.resolve();
    },
    nextTrack() {
      return player ? player.nextTrack() : Promise.resolve();
    },
    previousTrack() {
      return player ? player.previousTrack() : Promise.resolve();
    },
    seek(positionMs) {
      return player ? player.seek(positionMs) : Promise.resolve();
    },
    setVolume(value) {
      return player ? player.setVolume(value) : Promise.resolve();
    },
    disconnect() {
      if (player) {
        player.disconnect();
        player = null;
      }
      deviceId = null;
    },
  };
}
