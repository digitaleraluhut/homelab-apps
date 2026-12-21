// Minimal management for the signed-in user's own Spotify playlists.
// Kept in a dedicated module so app.js, index.html, and styles.css need only small hooks.

import { loadSession } from './pkce.js';
import {
  SpotifyApiError,
  addItemsToPlaylist,
  createPlaylist,
  deletePlaylist,
  getUserPlaylists,
  removePlaylistItems,
} from './spotify.js';

export const PLAYLIST_WRITE_SCOPES = ['playlist-modify-private', 'playlist-modify-public'];
export const RELOGIN_PLAYLIST_NOTICE = 'Für Playlist-Bearbeitung bitte neu anmelden';

export function hasPlaylistWriteScopes(session = loadSession()) {
  if (!session || typeof session.scope !== 'string') return false;
  const granted = new Set(session.scope.trim().split(/\s+/).filter(Boolean));
  return PLAYLIST_WRITE_SCOPES.every((scope) => granted.has(scope));
}

export function isEditablePlaylist(playlist, currentUser) {
  if (!playlist) return false;
  if (playlist.collaborative === true) return true;
  const userId = currentUser?.id;
  if (!userId) return false;
  return playlist.owner?.id === userId;
}

export function isAddableTrack(track) {
  if (!track || !track.uri || track.is_local) return false;
  if (track.type && track.type !== 'track') return false;
  return String(track.uri).startsWith('spotify:track:');
}

function createTrashSvg() {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('class', 'pl-icon');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('fill', 'currentColor');
  path.setAttribute(
    'd',
    'M6 19c0 1.1.9 2 2 2h8c1.1 0 2-.9 2-2V7H6v12zM19 4h-3.5l-1-1h-5l-1 1H5v2h14V4z',
  );
  svg.appendChild(path);
  return svg;
}

export function createPlaylistManager({
  getConfig,
  getCurrentUser,
  showNotice,
  handleError,
  onPlaylistListChanged,
  onPlaylistDetailChanged,
  onPlaylistDeleted,
}) {
  let activeBackdrop = null;
  let activeKeyHandler = null;
  let activeReturnFocusEl = null;

  function isSheetOpen() {
    return Boolean(activeBackdrop && activeBackdrop.isConnected);
  }

  function closeSheet({ restoreFocus = true } = {}) {
    if (activeBackdrop) {
      activeBackdrop.remove();
      activeBackdrop = null;
    }
    if (activeKeyHandler) {
      document.removeEventListener('keydown', activeKeyHandler);
      activeKeyHandler = null;
    }
    const focusTarget = activeReturnFocusEl;
    activeReturnFocusEl = null;
    if (
      restoreFocus &&
      focusTarget &&
      focusTarget.isConnected &&
      !focusTarget.hidden &&
      !focusTarget.disabled
    ) {
      focusTarget.focus();
    }
  }

  function ensureWriteScope() {
    if (!hasPlaylistWriteScopes(loadSession())) {
      showNotice(RELOGIN_PLAYLIST_NOTICE, 'warn', 'playlist-scope-notice');
      return false;
    }
    return true;
  }

  function handleWriteError(err) {
    if (err instanceof SpotifyApiError && err.status === 403) {
      showNotice(RELOGIN_PLAYLIST_NOTICE, 'warn', 'playlist-scope-notice');
      return;
    }
    handleError(err);
  }

  function openSheet({ title, subtitle = '', testId, buildBody, returnFocusTo = null }) {
    const inheritedFocusEl = isSheetOpen() ? activeReturnFocusEl : null;
    closeSheet({ restoreFocus: false });

    const active = document.activeElement;
    activeReturnFocusEl =
      returnFocusTo ||
      inheritedFocusEl ||
      (active instanceof HTMLElement && active !== document.body ? active : null);

    const backdrop = document.createElement('div');
    backdrop.className = 'pl-sheet-backdrop';
    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) closeSheet();
    });

    const sheet = document.createElement('div');
    sheet.className = 'pl-sheet';
    sheet.setAttribute('role', 'dialog');
    sheet.setAttribute('aria-modal', 'true');
    sheet.setAttribute('aria-label', title);
    if (testId) sheet.dataset.testid = testId;

    const header = document.createElement('div');
    header.className = 'pl-sheet-header';

    const titleWrap = document.createElement('div');
    titleWrap.className = 'pl-sheet-titles';

    const heading = document.createElement('h3');
    heading.className = 'pl-sheet-title';
    heading.textContent = title;
    titleWrap.appendChild(heading);

    if (subtitle) {
      const sub = document.createElement('div');
      sub.className = 'pl-sheet-sub';
      sub.textContent = subtitle;
      titleWrap.appendChild(sub);
    }

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'btn btn-secondary btn-sm btn-row-icon';
    closeBtn.setAttribute('aria-label', 'Schließen');
    closeBtn.dataset.testid = 'sheet-close-btn';
    closeBtn.textContent = '×';
    closeBtn.addEventListener('click', () => closeSheet());

    header.append(titleWrap, closeBtn);

    const body = document.createElement('div');
    body.className = 'pl-sheet-body';
    buildBody(body);

    sheet.append(header, body);
    backdrop.appendChild(sheet);
    document.body.appendChild(backdrop);
    activeBackdrop = backdrop;

    if (!sheet.contains(document.activeElement)) {
      const initialFocus = body.querySelector('input, button') || closeBtn;
      initialFocus.focus();
    }

    activeKeyHandler = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        closeSheet();
        return;
      }
      if (e.key === 'Tab') {
        const focusables = [...sheet.querySelectorAll('button, input, [tabindex]')].filter(
          (el) => !el.hidden && !el.disabled && el.offsetParent !== null,
        );
        if (focusables.length === 0) return;
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        if (!sheet.contains(document.activeElement)) {
          e.preventDefault();
          (e.shiftKey ? last : first).focus();
        } else if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    document.addEventListener('keydown', activeKeyHandler);
  }

  function openCreatePlaylistDialog({ trackToAdd = null, returnFocusTo = null } = {}) {
    if (!ensureWriteScope()) return;

    openSheet({
      title: 'Neue Playlist',
      subtitle: trackToAdd ? `Titel „${trackToAdd.name}“ wird hinzugefügt` : '',
      testId: 'create-playlist-dialog',
      returnFocusTo,
      buildBody: (body) => {
        const form = document.createElement('form');
        form.className = 'pl-form';

        const nameLabel = document.createElement('label');
        nameLabel.className = 'pl-label';
        nameLabel.textContent = 'Name';

        const nameInput = document.createElement('input');
        nameInput.type = 'text';
        nameInput.className = 'pl-input';
        nameInput.required = true;
        nameInput.maxLength = 100;
        nameInput.placeholder = 'Name der Playlist';
        nameInput.autocomplete = 'off';
        nameInput.dataset.testid = 'playlist-name-input';
        nameLabel.appendChild(nameInput);

        const publicLabel = document.createElement('label');
        publicLabel.className = 'pl-checkbox-row';

        const publicInput = document.createElement('input');
        publicInput.type = 'checkbox';
        publicInput.checked = false;
        publicInput.dataset.testid = 'playlist-public-checkbox';

        const publicText = document.createElement('span');
        publicText.textContent = 'Öffentliche Playlist (Standard: privat)';
        publicLabel.append(publicInput, publicText);

        const actions = document.createElement('div');
        actions.className = 'pl-sheet-actions';

        const cancelBtn = document.createElement('button');
        cancelBtn.type = 'button';
        cancelBtn.className = 'btn btn-secondary btn-sm';
        cancelBtn.textContent = 'Abbrechen';
        cancelBtn.addEventListener('click', () => closeSheet());

        const submitBtn = document.createElement('button');
        submitBtn.type = 'submit';
        submitBtn.className = 'btn btn-primary btn-sm';
        submitBtn.textContent = 'Erstellen';
        submitBtn.dataset.testid = 'playlist-create-submit';

        actions.append(cancelBtn, submitBtn);
        form.append(nameLabel, publicLabel, actions);

        form.addEventListener('submit', async (e) => {
          e.preventDefault();
          const name = nameInput.value.trim();
          if (!name) {
            nameInput.focus();
            return;
          }
          submitBtn.disabled = true;
          try {
            const created = await createPlaylist(getConfig(), {
              name,
              isPublic: publicInput.checked,
            });
            if (trackToAdd?.uri && created?.id) {
              await addItemsToPlaylist(getConfig(), created.id, [trackToAdd.uri]);
            }
            closeSheet();
            showNotice(
              trackToAdd
                ? `Playlist „${created?.name || name}“ erstellt und Titel hinzugefügt.`
                : `Playlist „${created?.name || name}“ erstellt.`,
              'ok',
              'playlist-action-ok',
            );
            onPlaylistListChanged?.();
          } catch (err) {
            submitBtn.disabled = false;
            handleWriteError(err);
          }
        });

        body.appendChild(form);
        queueMicrotask(() => nameInput.focus());
      },
    });
  }

  function openAddToPlaylistMenu(track, { returnFocusTo = null } = {}) {
    if (!isAddableTrack(track)) return;
    if (!ensureWriteScope()) return;

    openSheet({
      title: 'Zu Playlist hinzufügen',
      subtitle: track.name,
      testId: 'add-to-playlist-menu',
      returnFocusTo,
      buildBody: (body) => {
        const newBtn = document.createElement('button');
        newBtn.type = 'button';
        newBtn.className = 'pl-menu-item pl-menu-item-new';
        newBtn.dataset.testid = 'menu-new-playlist-btn';
        newBtn.textContent = '+ Neue Playlist…';
        newBtn.addEventListener('click', () => openCreatePlaylistDialog({ trackToAdd: track }));
        body.appendChild(newBtn);

        const list = document.createElement('div');
        list.className = 'pl-menu-list';
        const loading = document.createElement('p');
        loading.className = 'empty-hint pl-menu-status';
        loading.textContent = 'Playlists werden geladen…';
        list.appendChild(loading);
        body.appendChild(list);

        getUserPlaylists(getConfig())
          .then((data) => {
            if (!list.isConnected) return;
            const user = getCurrentUser();
            const editable = (data?.items || []).filter((p) => isEditablePlaylist(p, user));
            list.replaceChildren();
            if (editable.length === 0) {
              const empty = document.createElement('p');
              empty.className = 'empty-hint pl-menu-status';
              empty.textContent = 'Keine eigenen Playlists vorhanden.';
              list.appendChild(empty);
              return;
            }
            for (const pl of editable) {
              const itemBtn = document.createElement('button');
              itemBtn.type = 'button';
              itemBtn.className = 'pl-menu-item';
              itemBtn.dataset.testid = 'menu-playlist-item';
              itemBtn.dataset.playlistId = pl.id;

              const nameSpan = document.createElement('span');
              nameSpan.className = 'pl-menu-name';
              nameSpan.textContent = pl.name;

              const metaSpan = document.createElement('span');
              metaSpan.className = 'pl-menu-meta';
              metaSpan.textContent = pl.public ? 'Öffentlich' : 'Privat';

              itemBtn.append(nameSpan, metaSpan);
              itemBtn.addEventListener('click', async () => {
                for (const btn of body.querySelectorAll('button')) btn.disabled = true;
                try {
                  await addItemsToPlaylist(getConfig(), pl.id, [track.uri]);
                  closeSheet();
                  showNotice(`„${track.name}“ zu „${pl.name}“ hinzugefügt.`, 'ok', 'playlist-action-ok');
                  onPlaylistDetailChanged?.(pl);
                  onPlaylistListChanged?.();
                } catch (err) {
                  for (const btn of body.querySelectorAll('button')) btn.disabled = false;
                  handleWriteError(err);
                }
              });
              list.appendChild(itemBtn);
            }
          })
          .catch((err) => {
            closeSheet();
            handleWriteError(err);
          });
      },
    });
  }

  function openDeletePlaylistDialog(playlist, { returnFocusTo = null } = {}) {
    if (!playlist?.id || !isEditablePlaylist(playlist, getCurrentUser())) return;
    if (!ensureWriteScope()) return;

    openSheet({
      title: 'Playlist löschen?',
      testId: 'delete-playlist-dialog',
      returnFocusTo,
      buildBody: (body) => {
        const msg = document.createElement('p');
        msg.className = 'pl-confirm-text';
        msg.textContent = `„${playlist.name}“ wirklich aus deiner Bibliothek entfernen?`;

        const actions = document.createElement('div');
        actions.className = 'pl-sheet-actions';

        const cancelBtn = document.createElement('button');
        cancelBtn.type = 'button';
        cancelBtn.className = 'btn btn-secondary btn-sm';
        cancelBtn.textContent = 'Abbrechen';
        cancelBtn.addEventListener('click', () => closeSheet());

        const confirmBtn = document.createElement('button');
        confirmBtn.type = 'button';
        confirmBtn.className = 'btn btn-danger btn-sm';
        confirmBtn.textContent = 'Löschen';
        confirmBtn.dataset.testid = 'confirm-delete-playlist-btn';
        confirmBtn.addEventListener('click', async () => {
          confirmBtn.disabled = true;
          try {
            await deletePlaylist(getConfig(), playlist.uri || `spotify:playlist:${playlist.id}`);
            closeSheet();
            showNotice(`Playlist „${playlist.name}“ gelöscht.`, 'ok', 'playlist-action-ok');
            onPlaylistDeleted?.(playlist);
          } catch (err) {
            confirmBtn.disabled = false;
            handleWriteError(err);
          }
        });

        actions.append(cancelBtn, confirmBtn);
        body.append(msg, actions);
      },
    });
  }

  async function removeTrackFromPlaylist(track, playlist, buttonEl) {
    if (!track?.uri || !playlist?.id || !isEditablePlaylist(playlist, getCurrentUser())) return;
    if (!ensureWriteScope()) return;

    if (buttonEl) buttonEl.disabled = true;
    try {
      await removePlaylistItems(getConfig(), playlist.id, [track.uri], playlist.snapshot_id || '');
      showNotice(`„${track.name}“ aus „${playlist.name}“ entfernt.`, 'ok', 'playlist-action-ok');
      onPlaylistDetailChanged?.(playlist, { force: true });
    } catch (err) {
      if (buttonEl) buttonEl.disabled = false;
      handleWriteError(err);
    }
  }

  function createAddToPlaylistButton(track) {
    // Only music tracks may be added; never podcast episodes.
    if (!isAddableTrack(track)) return null;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn btn-secondary btn-sm btn-row-icon';
    btn.setAttribute('aria-label', 'Zu Playlist hinzufügen');
    btn.title = 'Zu Playlist hinzufügen';
    btn.dataset.testid = 'add-to-playlist-btn';
    btn.textContent = '+';
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      openAddToPlaylistMenu(track, { returnFocusTo: btn });
    });
    return btn;
  }

  function createRemoveFromPlaylistButton(track, playlist) {
    if (!isAddableTrack(track)) return null;
    if (!playlist?.id || !isEditablePlaylist(playlist, getCurrentUser())) return null;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn btn-secondary btn-sm btn-row-icon btn-danger-subtle';
    btn.setAttribute('aria-label', 'Aus Playlist entfernen');
    btn.title = 'Aus Playlist entfernen';
    btn.dataset.testid = 'remove-from-playlist-btn';
    btn.textContent = '×';
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      removeTrackFromPlaylist(track, playlist, btn);
    });
    return btn;
  }

  function createDeletePlaylistButton(playlist, { compact = false } = {}) {
    if (!playlist?.id || !isEditablePlaylist(playlist, getCurrentUser())) return null;
    const btn = document.createElement('button');
    btn.type = 'button';
    if (compact) {
      btn.className = 'btn btn-secondary btn-sm btn-row-icon btn-danger-subtle';
      btn.setAttribute('aria-label', 'Playlist löschen');
      btn.title = 'Playlist löschen';
      btn.dataset.testid = 'card-delete-playlist-btn';
      btn.appendChild(createTrashSvg());
    } else {
      btn.className = 'btn btn-secondary btn-sm btn-danger-subtle';
      btn.dataset.testid = 'playlist-delete-btn';
      btn.textContent = 'Löschen';
    }
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      openDeletePlaylistDialog(playlist, { returnFocusTo: btn });
    });
    return btn;
  }

  function createPlaylistsToolbar() {
    const bar = document.createElement('div');
    bar.className = 'playlists-toolbar';

    const createBtn = document.createElement('button');
    createBtn.type = 'button';
    createBtn.className = 'btn btn-primary btn-sm';
    createBtn.dataset.testid = 'new-playlist-btn';
    createBtn.textContent = '+ Neue Playlist';
    createBtn.addEventListener('click', () => openCreatePlaylistDialog({ returnFocusTo: createBtn }));

    bar.appendChild(createBtn);
    return bar;
  }

  return {
    closeSheet,
    isSheetOpen,
    isAddableTrack,
    canEditPlaylist: (playlist) => isEditablePlaylist(playlist, getCurrentUser()),
    createAddToPlaylistButton,
    createRemoveFromPlaylistButton,
    createDeletePlaylistButton,
    createPlaylistsToolbar,
    openCreatePlaylistDialog,
    openAddToPlaylistMenu,
    openDeletePlaylistDialog,
  };
}
