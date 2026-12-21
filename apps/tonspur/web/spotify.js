// Spotify Web API client for Tonspur (direct from browser, no proxy).
// Respects 2026 Personal Tier limits (search limit <= 10, /playlists/{id}/items, explicit 403/429 handling).

import { getValidAccessToken, refreshAccessToken } from './pkce.js';

export const SEARCH_LIMIT = 10;

export class SpotifyApiError extends Error {
  constructor(status, message, reason = '') {
    super(message);
    this.name = 'SpotifyApiError';
    this.status = status;
    this.reason = reason;
  }
}

async function apiRequest(config, path, options = {}, retried = false) {
  const token = await getValidAccessToken(config);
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

  if (res.status === 401 && !retried) {
    await refreshAccessToken(config);
    return apiRequest(config, path, options, true);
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
    type: 'track,album,playlist,show',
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

export function getSavedShows(config) {
  return apiRequest(config, '/me/shows?limit=20');
}

export function getSavedEpisodes(config) {
  return apiRequest(config, '/me/episodes?limit=20');
}

export function getAlbum(config, id) {
  return apiRequest(config, `/albums/${encodeURIComponent(id)}`);
}

export function getAlbumTracks(config, id) {
  return apiRequest(config, `/albums/${encodeURIComponent(id)}/tracks?limit=50`);
}

export function getPlaylist(config, id) {
  return apiRequest(config, `/playlists/${encodeURIComponent(id)}`);
}

export function getPlaylistItems(config, id) {
  return apiRequest(config, `/playlists/${encodeURIComponent(id)}/items?limit=50`);
}

export function getShow(config, id) {
  return apiRequest(config, `/shows/${encodeURIComponent(id)}`);
}

export function getShowEpisodes(config, id) {
  return apiRequest(config, `/shows/${encodeURIComponent(id)}/episodes?limit=20`);
}

export function transferPlayback(config, deviceId) {
  return apiRequest(config, '/me/player', {
    method: 'PUT',
    body: JSON.stringify({ device_ids: [deviceId], play: false }),
  });
}

export function startPlayback(config, deviceId, payload) {
  const qs = deviceId ? `?device_id=${encodeURIComponent(deviceId)}` : '';
  return apiRequest(config, `/me/player/play${qs}`, {
    method: 'PUT',
    body: JSON.stringify(payload),
  });
}
