// Tonspur browser application entrypoint.
// Plain ES modules, no bundler, no third-party runtime dependencies.

import {
  filterAudioEpisodes,
  filterAudioShows,
  filterPlaylistItems,
  isAudioOnlyShow,
} from './filter.js';
import {
  AuthError,
  clearSession,
  handleCallback,
  loadSession,
  startLogin,
} from './pkce.js';
import { createPlayerController } from './player.js';
import {
  SpotifyApiError,
  getAlbum,
  getAlbumTracks,
  getMe,
  getPlaylist,
  getPlaylistItems,
  getSavedAlbums,
  getSavedEpisodes,
  getSavedShows,
  getSavedTracks,
  getShow,
  getShowEpisodes,
  getUserPlaylists,
  searchCatalog,
  startPlayback,
  transferPlayback,
} from './spotify.js';

const SPOTIFY_SVG =
  '<svg class="spotify-logo-sm" viewBox="0 0 24 24" aria-hidden="true" focusable="false">' +
  '<path fill="currentColor" d="M12 1.5C6.2 1.5 1.5 6.2 1.5 12S6.2 22.5 12 22.5 22.5 17.8 22.5 12 17.8 1.5 12 1.5zm4.82 15.14a.75.75 0 0 1-1.03.25c-2.82-1.72-6.37-2.11-10.55-1.16a.75.75 0 1 1-.33-1.46c4.57-1.04 8.49-.6 11.66 1.34a.75.75 0 0 1 .25 1.03zm1.47-3.27a.94.94 0 0 1-1.29.31c-3.23-1.99-8.15-2.56-11.97-1.4a.94.94 0 1 1-.55-1.8c4.36-1.32 9.79-.68 13.5 1.6a.94.94 0 0 1 .31 1.29zm.13-3.4c-3.87-2.3-10.26-2.51-13.96-1.39a1.12 1.12 0 1 1-.65-2.15c4.25-1.29 11.31-1.04 15.77 1.61a1.12 1.12 0 0 1-1.16 1.93z"/>' +
  '</svg>';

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
  nowArt: document.getElementById('now-art'),
  nowTitle: document.getElementById('now-title'),
  nowSubtitle: document.getElementById('now-subtitle'),
  nowSpotifyLink: document.getElementById('now-spotify-link'),
  prevBtn: document.getElementById('prev-btn'),
  playPauseBtn: document.getElementById('play-pause-btn'),
  nextBtn: document.getElementById('next-btn'),
  seekSlider: document.getElementById('seek-slider'),
  timePos: document.getElementById('time-pos'),
  timeDur: document.getElementById('time-dur'),
  deviceStatus: document.getElementById('device-status'),
  volumeSlider: document.getElementById('volume-slider'),
};

let config = null;
let playerCtrl = null;
let activeTab = 'search';
let activeLibraryTab = 'tracks';
let currentDurationMs = 0;

function showNotice(message, kind = 'error', testId = '') {
  const existing = testId ? els.notices.querySelector(`[data-testid="${testId}"]`) : null;
  if (existing) existing.remove();

  const box = document.createElement('div');
  box.className = kind === 'warn' ? 'notice notice-warn' : 'notice';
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

function spotifyExternalUrl(item, fallbackType, fallbackId) {
  if (item?.external_urls?.spotify) return item.external_urls.spotify;
  if (fallbackType && fallbackId) return `https://open.spotify.com/${fallbackType}/${fallbackId}`;
  return 'https://open.spotify.com';
}

function createSpotifyLink(href) {
  const a = document.createElement('a');
  a.className = 'spotify-link';
  a.href = href;
  a.target = '_blank';
  a.rel = 'noopener noreferrer';
  a.innerHTML = `${SPOTIFY_SVG}<span>Spotify</span>`;
  return a;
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

async function playPayload(payload) {
  const deviceId = playerCtrl?.getDeviceId();
  if (!deviceId) {
    showNotice('Player is still connecting to Spotify. Please wait a moment and try again.', 'warn');
    return;
  }
  try {
    await startPlayback(config, deviceId, payload);
  } catch (err) {
    handleError(err);
  }
}

function renderTrackList(tracks, contextUri = null) {
  const list = document.createElement('div');
  list.className = 'list';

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
    sub.textContent = [artists, track.album?.name, formatMs(track.duration_ms)].filter(Boolean).join(' · ');
    meta.append(title, sub);

    const actions = document.createElement('div');
    actions.className = 'row-actions';
    const playBtn = document.createElement('button');
    playBtn.type = 'button';
    playBtn.className = 'btn btn-primary btn-sm';
    playBtn.textContent = 'Play';
    playBtn.addEventListener('click', () => {
      if (contextUri) {
        playPayload({ context_uri: contextUri, offset: { uri: track.uri } });
      } else {
        playPayload({ uris: [track.uri] });
      }
    });
    actions.append(playBtn, createSpotifyLink(spotifyExternalUrl(track, 'track', track.id)));

    row.append(meta, actions);
    list.appendChild(row);
  }

  return list;
}

function renderEpisodeList(episodes) {
  const list = document.createElement('div');
  list.className = 'list';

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
    playBtn.addEventListener('click', () => playPayload({ uris: [ep.uri] }));
    actions.append(playBtn, createSpotifyLink(spotifyExternalUrl(ep, 'episode', ep.id)));

    row.append(meta, actions);
    list.appendChild(row);
  }

  return list;
}

function renderCardGrid(items, { getSubtitle, onOpen, onPlay, fallbackType }) {
  const grid = document.createElement('div');
  grid.className = 'card-grid';

  for (const item of items) {
    const card = document.createElement('article');
    card.className = 'card';

    const artUrl = firstImageUrl(item.images);
    if (artUrl) card.appendChild(createArtImg(artUrl, item.name, 'card-art'));

    const title = document.createElement('div');
    title.className = 'card-title';
    title.textContent = item.name;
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

    actions.appendChild(createSpotifyLink(spotifyExternalUrl(item, fallbackType, item.id)));
    card.append(title, sub, actions);
    grid.appendChild(card);
  }

  return grid;
}

function openDetailView(title) {
  els.searchSection.hidden = true;
  els.librarySection.hidden = true;
  els.detailSection.hidden = false;
  els.detailTitle.textContent = title;
  els.detailContent.replaceChildren();
}

function closeDetailView() {
  els.detailSection.hidden = true;
  els.searchSection.hidden = activeTab !== 'search';
  els.librarySection.hidden = activeTab !== 'library';
}

async function openAlbumDetail(album) {
  openDetailView(album.name);
  try {
    const [fullAlbum, tracksData] = await Promise.all([
      getAlbum(config, album.id),
      getAlbumTracks(config, album.id),
    ]);
    const tracks = (tracksData?.items || []).map((t) => ({
      ...t,
      album: t.album || fullAlbum || album,
    }));
    if (tracks.length === 0) {
      els.detailContent.textContent = 'No playable tracks found in this album.';
      return;
    }
    els.detailContent.appendChild(renderTrackList(tracks, album.uri));
  } catch (err) {
    handleError(err);
  }
}

async function openPlaylistDetail(playlist) {
  openDetailView(playlist.name);
  try {
    const [, itemsData] = await Promise.all([
      getPlaylist(config, playlist.id).catch(() => playlist),
      getPlaylistItems(config, playlist.id),
    ]);
    const allowed = filterPlaylistItems(itemsData?.items || []);
    const tracks = allowed.filter((m) => m.type === 'track');
    const episodes = allowed.filter((m) => m.type === 'episode');

    if (tracks.length === 0 && episodes.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'empty-hint';
      empty.textContent = 'No playable music tracks or audio-only podcast episodes in this playlist.';
      els.detailContent.appendChild(empty);
      return;
    }
    if (tracks.length > 0) {
      els.detailContent.appendChild(renderTrackList(tracks, playlist.uri));
    }
    if (episodes.length > 0) {
      els.detailContent.appendChild(renderEpisodeList(episodes));
    }
  } catch (err) {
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

async function openShowDetail(show) {
  openDetailView(show.name);
  try {
    const verifiedShow = await getShow(config, show.id);
    if (!isAudioOnlyShow(verifiedShow)) {
      const blocked = document.createElement('div');
      blocked.className = 'notice';
      blocked.setAttribute('role', 'alert');
      blocked.textContent = 'This podcast is not marked as audio-only and is blocked in Tonspur.';
      els.detailContent.appendChild(blocked);
      return;
    }
    const episodesData = await getShowEpisodes(config, show.id);
    const episodes = filterAudioEpisodes(episodesData?.items || [], verifiedShow);
    if (episodes.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'empty-hint';
      empty.textContent = 'No episodes available for this audio podcast.';
      els.detailContent.appendChild(empty);
      return;
    }
    els.detailContent.appendChild(renderEpisodeList(episodes));
  } catch (err) {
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
    const audioShows = filterAudioShows(data?.shows?.items || []);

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
          fallbackType: 'album',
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
          fallbackType: 'playlist',
        }),
      );
    }
    if (audioShows.length > 0) {
      appendResultGroup(
        els.searchResults,
        'Audio Podcasts',
        renderCardGrid(audioShows, {
          getSubtitle: (s) => s.publisher || 'Audio podcast',
          onOpen: openShowDetail,
          fallbackType: 'show',
        }),
      );
    }

    if (els.searchResults.childElementCount === 0) {
      const empty = document.createElement('p');
      empty.className = 'empty-hint';
      empty.textContent = 'No matching music or audio-only podcasts found.';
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
          fallbackType: 'album',
        }),
      );
    } else if (section === 'playlists') {
      const data = await getUserPlaylists(config);
      const playlists = (data?.items || []).filter(Boolean);
      if (playlists.length === 0) {
        els.libraryResults.textContent = 'No playlists found.';
        return;
      }
      els.libraryResults.appendChild(
        renderCardGrid(playlists, {
          getSubtitle: (p) => p.owner?.display_name || 'Playlist',
          onOpen: openPlaylistDetail,
          onPlay: (p) => playPayload({ context_uri: p.uri }),
          fallbackType: 'playlist',
        }),
      );
    } else if (section === 'shows') {
      const data = await getSavedShows(config);
      const shows = filterAudioShows((data?.items || []).map((i) => i.show).filter(Boolean));
      if (shows.length === 0) {
        els.libraryResults.textContent = 'No audio-only podcasts saved in your library.';
        return;
      }
      els.libraryResults.appendChild(
        renderCardGrid(shows, {
          getSubtitle: (s) => s.publisher || 'Audio podcast',
          onOpen: openShowDetail,
          fallbackType: 'show',
        }),
      );
    } else if (section === 'episodes') {
      const data = await getSavedEpisodes(config);
      const episodes = filterAudioEpisodes((data?.items || []).map((i) => i.episode).filter(Boolean));
      if (episodes.length === 0) {
        els.libraryResults.textContent = 'No audio-only podcast episodes saved in your library.';
        return;
      }
      els.libraryResults.appendChild(renderEpisodeList(episodes));
    }
  } catch (err) {
    handleError(err);
  }
}

function updateNowPlaying(state) {
  if (!state || state.blocked) {
    els.playPauseBtn.textContent = 'Play';
    if (state?.blocked) {
      els.nowTitle.textContent = 'Playback blocked';
      els.nowSubtitle.textContent = 'Video content is not permitted';
      els.nowArt.hidden = true;
      els.nowSpotifyLink.hidden = true;
    }
    return;
  }

  const track = state.track_window?.current_track;
  if (!track) return;

  els.nowTitle.textContent = track.name || 'Unknown';
  const artists = (track.artists || []).map((a) => a.name).join(', ');
  els.nowSubtitle.textContent = artists || track.album?.name || '';

  const artUrl = firstImageUrl(track.album?.images);
  if (artUrl) {
    els.nowArt.src = artUrl;
    els.nowArt.alt = track.album?.name || track.name || '';
    els.nowArt.hidden = false;
  } else {
    els.nowArt.hidden = true;
  }

  const itemType = track.type === 'episode' ? 'episode' : 'track';
  els.nowSpotifyLink.href = spotifyExternalUrl(track, itemType, track.id);
  els.nowSpotifyLink.hidden = false;

  els.playPauseBtn.textContent = state.paused ? 'Play' : 'Pause';
  currentDurationMs = Number(state.duration || track.duration_ms || 0);
  const positionMs = Number(state.position || 0);
  els.timePos.textContent = formatMs(positionMs);
  els.timeDur.textContent = formatMs(currentDurationMs);
  els.seekSlider.max = String(currentDurationMs || 100);
  els.seekSlider.value = String(Math.min(positionMs, currentDurationMs || 100));
}

function showSignedOut() {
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
}

async function enterSignedInApp() {
  els.authView.hidden = true;
  els.appView.hidden = false;
  els.userControls.hidden = false;
  els.playerBar.hidden = false;

  try {
    const profile = await getMe(config);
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

  playerCtrl = createPlayerController(config, {
    onReady: (deviceId) => {
      els.deviceStatus.textContent = 'Player ready';
      transferPlayback(config, deviceId).catch(() => {});
    },
    onNotReady: () => {
      els.deviceStatus.textContent = 'Player offline';
    },
    onStateChange: (state) => {
      updateNowPlaying(state);
    },
    onBlocked: (reason) => {
      showNotice(reason, 'error', 'video-blocked-notice');
    },
    onError: (message) => {
      showNotice(message, 'error', 'player-error');
    },
  });

  try {
    await playerCtrl.init();
  } catch (err) {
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
    clearNotices();
    showSignedOut();
  });

  els.tabSearch.addEventListener('click', () => setTab('search'));
  els.tabLibrary.addEventListener('click', () => setTab('library'));
  els.detailBackBtn.addEventListener('click', () => closeDetailView());

  for (const btn of document.querySelectorAll('.subtab')) {
    btn.addEventListener('click', () => loadLibrary(btn.dataset.lib));
  }

  els.searchForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const q = els.searchInput.value.trim();
    if (q) runSearch(q);
  });

  els.playPauseBtn.addEventListener('click', () => playerCtrl?.togglePlay());
  els.prevBtn.addEventListener('click', () => playerCtrl?.previousTrack());
  els.nextBtn.addEventListener('click', () => playerCtrl?.nextTrack());
  els.seekSlider.addEventListener('change', () => {
    playerCtrl?.seek(Number(els.seekSlider.value));
  });
  els.volumeSlider.addEventListener('input', () => {
    playerCtrl?.setVolume(Number(els.volumeSlider.value) / 100);
  });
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

  const params = new URLSearchParams(window.location.search);
  const isCallback = window.location.pathname === '/callback' || params.has('code') || params.has('error');

  if (isCallback) {
    try {
      await handleCallback(config, params);
    } catch (err) {
      showSignedOut();
      showNotice(err.message, 'error', 'auth-error');
      return;
    }
  }

  if (loadSession()) {
    await enterSignedInApp();
  } else {
    showSignedOut();
  }
}

boot();
