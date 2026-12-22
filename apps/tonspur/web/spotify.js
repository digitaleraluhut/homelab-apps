// Spotify Web API client for Tonspur (direct from browser, no proxy).
// Respects 2026 Personal Tier limits (search limit <= 10, /playlists/{id}/items, explicit 403/429 handling).

import { TransientAuthError, getValidAccessToken, refreshAccessToken } from './pkce.js';

export const SEARCH_LIMIT = 10;
export const ARTIST_ALBUMS_LIMIT = 10;

export class SpotifyApiError extends Error {
  constructor(status, message, reason = '') {
    super(message);
    this.name = 'SpotifyApiError';
    this.status = status;
    this.reason = reason;
  }
}

export function isDeviceNotFoundError(err) {
  if (!err || Number(err.status) !== 404) return false;
  const reason = typeof err.reason === 'string' ? err.reason.toUpperCase() : '';
  if (reason === 'NO_ACTIVE_DEVICE' || reason === 'DEVICE_NOT_FOUND') return true;
  const msg = typeof err.message === 'string' ? err.message : '';
  return /device not found|no active device/i.test(msg);
}

export function isAutoplayBlockedError(err) {
  if (!err) return false;
  const name = typeof err.name === 'string' ? err.name : '';
  if (name === 'NotAllowedError') return true;
  const msg = typeof err.message === 'string' ? err.message : '';
  return /notallowederror|autoplay|user gesture|didn't interact/i.test(msg);
}

async function apiRequest(config, path, options = {}, retryState = { retried: false, tokenOverride: null }) {
  const token = retryState.tokenOverride || (await getValidAccessToken(config));
  if (!token) {
    throw new SpotifyApiError(401, 'Not signed in.');
  }

  const base = config.apiBase.replace(/\/$/, '');
  const url = `${base}${path}`;
  const headers = {
    Authorization: `Bearer ${token}`,
    ...(options.body ? { 'Content-Type': 'application/json' } : {}),
    ...(options.headers || {}),
  };

  const res = await fetch(url, { ...options, headers });

  if (res.status === 401 && !retryState.retried) {
    const refreshed = await refreshAccessToken(config, { failedToken: token });
    return apiRequest(config, path, options, {
      retried: true,
      tokenOverride: refreshed.accessToken,
    });
  }

  if (res.status === 204) return null;

  const text = await res.text();
  let json = null;
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
  }

  if (!res.ok) {
    const apiMessage = json?.error?.message || json?.message || res.statusText || 'Request failed';
    const reason = json?.error?.reason || json?.reason || '';
    if (res.status === 401) {
      // Token refresh already succeeded without invalid_grant, so keep the stored session
      // instead of throwing SpotifyApiError(401) which triggers a forced sign-out.
      throw new TransientAuthError(`Spotify temporarily rejected the refreshed token (401): ${apiMessage}`, {
        status: 401,
        retryable: true,
      });
    }
    if (res.status === 429) {
      const retryAfter = res.headers.get('Retry-After');
      const kind = reason === 'QUOTA_EXCEEDED' ? 'Spotify API quota exceeded' : 'Spotify rate limit reached';
      const waitNote = retryAfter ? ` Retry after ${retryAfter}s.` : '';
      throw new SpotifyApiError(429, `${kind}.${waitNote}`, reason);
    }
    if (res.status === 403) {
      throw new SpotifyApiError(403, apiMessage, reason);
    }
    throw new SpotifyApiError(res.status, `Spotify API error (${res.status}): ${apiMessage}`, reason);
  }

  return json;
}

export function getMe(config) {
  return apiRequest(config, '/me');
}

export function searchCatalog(config, query, offset = 0) {
  const params = new URLSearchParams({
    q: query,
    type: 'track,album,playlist',
    limit: String(SEARCH_LIMIT),
    offset: String(offset),
  });
  return apiRequest(config, `/search?${params.toString()}`);
}

export function getSavedTracks(config) {
  return apiRequest(config, '/me/tracks?limit=20');
}

export function getSavedAlbums(config) {
  return apiRequest(config, '/me/albums?limit=20');
}

export function getUserPlaylists(config) {
  return apiRequest(config, '/me/playlists?limit=20');
}

export function getAlbum(config, id) {
  return apiRequest(config, `/albums/${encodeURIComponent(id)}`);
}

export function getAlbumTracks(config, id) {
  return apiRequest(config, `/albums/${encodeURIComponent(id)}/tracks?limit=50`);
}

export function getArtist(config, id) {
  return apiRequest(config, `/artists/${encodeURIComponent(id)}`);
}

export function getArtistAlbums(
  config,
  id,
  { offset = 0, limit = ARTIST_ALBUMS_LIMIT, includeGroups = 'album,single' } = {},
) {
  const safeLimit = Math.max(1, Math.min(ARTIST_ALBUMS_LIMIT, Math.round(Number(limit) || ARTIST_ALBUMS_LIMIT)));
  const safeOffset = Math.max(0, Math.round(Number(offset) || 0));
  const params = new URLSearchParams({
    include_groups: includeGroups,
    limit: String(safeLimit),
    offset: String(safeOffset),
  });
  return apiRequest(config, `/artists/${encodeURIComponent(id)}/albums?${params.toString()}`);
}

export function getPlaylist(config, id) {
  return apiRequest(config, `/playlists/${encodeURIComponent(id)}`);
}

export function getPlaylistItems(config, id) {
  return apiRequest(config, `/playlists/${encodeURIComponent(id)}/items?limit=50`);
}

export function getDevices(config) {
  return apiRequest(config, '/me/player/devices');
}

export function getPlaybackState(config) {
  return apiRequest(config, '/me/player');
}

export function transferPlayback(config, deviceId, { play = false } = {}) {
  return apiRequest(config, '/me/player', {
    method: 'PUT',
    body: JSON.stringify({ device_ids: [deviceId], play: Boolean(play) }),
  });
}

export function startPlayback(config, deviceId, payload) {
  const qs = deviceId ? `?device_id=${encodeURIComponent(deviceId)}` : '';
  return apiRequest(config, `/me/player/play${qs}`, {
    method: 'PUT',
    body: JSON.stringify(payload),
  });
}

export function pausePlayback(config, deviceId) {
  const qs = deviceId ? `?device_id=${encodeURIComponent(deviceId)}` : '';
  return apiRequest(config, `/me/player/pause${qs}`, {
    method: 'PUT',
  });
}

export function skipToNext(config, deviceId) {
  const qs = deviceId ? `?device_id=${encodeURIComponent(deviceId)}` : '';
  return apiRequest(config, `/me/player/next${qs}`, {
    method: 'POST',
  });
}

export function skipToPrevious(config, deviceId) {
  const qs = deviceId ? `?device_id=${encodeURIComponent(deviceId)}` : '';
  return apiRequest(config, `/me/player/previous${qs}`, {
    method: 'POST',
  });
}

// Playlist management (2026 Web API endpoints: /me/playlists, /playlists/{id}/items, /me/library).

export function createPlaylist(config, { name, isPublic = false, description } = {}) {
  const payload = { name, public: Boolean(isPublic) };
  if (description) payload.description = description;
  return apiRequest(config, '/me/playlists', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export function deletePlaylist(config, playlistUriOrId) {
  const uri = String(playlistUriOrId).startsWith('spotify:playlist:')
    ? String(playlistUriOrId)
    : `spotify:playlist:${playlistUriOrId}`;
  const params = new URLSearchParams({ uris: uri });
  return apiRequest(config, `/me/library?${params.toString()}`, {
    method: 'DELETE',
  });
}

export function addItemsToPlaylist(config, playlistId, uris) {
  return apiRequest(config, `/playlists/${encodeURIComponent(playlistId)}/items`, {
    method: 'POST',
    body: JSON.stringify({ uris }),
  });
}

export function removePlaylistItems(config, playlistId, uris, snapshotId = '') {
  const payload = {
    items: uris.map((uri) => ({ uri })),
  };
  if (snapshotId) payload.snapshot_id = snapshotId;
  return apiRequest(config, `/playlists/${encodeURIComponent(playlistId)}/items`, {
    method: 'DELETE',
    body: JSON.stringify(payload),
  });
}
