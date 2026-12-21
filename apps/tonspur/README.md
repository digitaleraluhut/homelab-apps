# tonspur

> Part of [homelab-apps](../../README.md) — an audio-only browser player for Spotify music.

Tonspur lets a person sign in directly in the browser with their own Spotify Premium account (Authorization Code with PKCE; no oauth2-proxy and no other login), browse/search music via the Spotify Web API, and play audio via Spotify's official Web Playback SDK. It is **not** a network or media proxy and never renders video.

- **No custom container image**: plain HTML, CSS, and ES-module JavaScript in `web/` (no bundler, no runtime npm dependencies) are packaged with runtime `config.json` into a Kubernetes `ConfigMap` (well under 1 MiB) and served by a pinned `nginxinc/nginx-unprivileged` image on port `8080`.
- **Fail-closed video exclusion**:
  - Zero `<video>` tags and zero embed `<iframe>` elements (CSP allows `frame-src https://sdk.scdn.co` solely for the Web Playback SDK's hidden `0×0` audio container iframe).
  - Search and library UI surface music only (tracks, albums, playlists); any podcast episodes appearing inside playlists are filtered fail-closed so only shows whose `media_type` is strictly `"audio"` pass (`"mixed"`, `"video"`, and unknown shows are hidden).
  - Runtime kill-switch: on `player_state_changed`, if `current_track.media_type === "video"` (or `type` is not `"track"`/`"episode"`), the player immediately calls `pause()` and shows an alert banner.
- **Security**: Pod Security `restricted` (`runAsNonRoot`, UID/GID `101`, `allowPrivilegeEscalation: false`, `capabilities.drop: ["ALL"]`, `seccompProfile: RuntimeDefault`, `readOnlyRootFilesystem: true` with `emptyDir` mounts for `/tmp` and `/var/cache/nginx`, `enableServiceLinks: false`), `AuthType.NONE` (Spotify PKCE is the only login).
- **Browser session persistence (PWA)**: The Spotify PKCE session (access + refresh token) and temporary OAuth `state`/`code_verifier` are stored in `localStorage` so an iOS Home-Screen PWA survives background termination and OAuth redirect roundtrips (legacy `sessionStorage` sessions are migrated automatically). The session is only cleared on explicit **Sign out** or a genuine OAuth `invalid_grant`; transient refresh failures (offline/network errors, `429`, `5xx`) keep the session and retry automatically (including on `visibilitychange`, `pageshow`, and `online`). Storing the refresh token in `localStorage` is an intentional trade-off so users stay signed in across PWA restarts: the token persists in the browser until Sign out or Spotify revocation/expiry, which is mitigated by keeping the strict CSP unchanged (`script-src 'self' https://sdk.scdn.co` with no `'unsafe-inline'`, tight `connect-src`, no third-party frontend bundles, no `innerHTML`).

## Upstream facts

| Question | Answer | Source |
|---|---|---|
| Base web server image | `docker.io/nginxinc/nginx-unprivileged:1.31.7-alpine@sha256:b5047b9b76845eac124358373c6852377c52e4b05834a47647e955dd91cb8f1e` (multi-arch index; UID/GID `101`, port `8080`, same pinned image as `apps/wiki`) | <https://github.com/nginx/docker-nginx-unprivileged> |
| Web Playback SDK requirements | Requires an active Spotify Premium subscription (mobile-only Premium plans excluded); loads `https://sdk.scdn.co/spotify-player.js`; supported on Chrome, Firefox, Safari, and Edge across desktop and mobile (iOS requires a user gesture to start playback); relies on browser EME/Widevine DRM | <https://developer.spotify.com/documentation/web-playback-sdk> |
| Web Playback SDK iframe & parent-page CSP | Inspecting `https://sdk.scdn.co/spotify-player.js` (25,561 bytes, fetched 2026-12-21): `setupPlayerEnv` creates a hidden `0×0` `<iframe>` (`alt="Audio Playback Container"`, `allow="encrypted-media; autoplay"`) pointing to `https://sdk.scdn.co/embedded/index.html` and communicates via `postMessage`. It makes no `fetch`, `XMLHttpRequest`, or `WebSocket` calls in the parent document (all streaming/EME/dealer traffic runs inside that cross-origin iframe). Parent CSP therefore needs `script-src 'self' https://sdk.scdn.co`, `frame-src https://sdk.scdn.co`, `connect-src 'self' https://accounts.spotify.com https://api.spotify.com`, and `media-src 'none'` | <https://sdk.scdn.co/spotify-player.js> (`setupPlayerEnv`: `var r="https://sdk.scdn.co/embedded/index.html" ... e.document.createElement("iframe"); return r.src=t ... r.allow="encrypted-media; autoplay"`) |
| Web Playback SDK player object & `media_type` | `Spotify.Player` emits `ready` (`{ device_id }`) and `player_state_changed` (`WebPlaybackState`). `track_window.current_track` (`WebPlaybackTrack`) exposes `type` (`"track" \| "episode" \| "ad"`) and `media_type` (`"audio" \| "video"`) | <https://developer.spotify.com/documentation/web-playback-sdk/reference> |
| Authorization Code with PKCE flow | Browser SPA flow without a client secret: `S256` `code_challenge` on `GET https://accounts.spotify.com/authorize`, code exchange and refresh on `POST https://accounts.spotify.com/api/token` (`application/x-www-form-urlencoded`); access tokens last 1 hour, refresh tokens expire 6 months after original authorization (June 2026) | <https://developer.spotify.com/documentation/web-api/tutorials/code-pkce-flow> |
| Required OAuth scopes | `streaming`, `user-read-email`, `user-read-private`, `user-read-playback-state`, `user-modify-playback-state`, `user-read-currently-playing`, `user-library-read`, `user-read-playback-position`, `playlist-read-private`, `playlist-read-collaborative`, `playlist-modify-private`, `playlist-modify-public` | <https://developer.spotify.com/documentation/web-api/concepts/scopes> |
| Playback & search endpoints | `PUT /v1/me/player` (transfer), `PUT /v1/me/player/play` (start playback), `GET /v1/search` (capped at `limit <= 10` in Personal/Development Mode), `GET /v1/playlists/{playlist_id}/items` (replaces legacy `/tracks`) | <https://developer.spotify.com/documentation/web-api/reference/start-a-users-playback>, <https://developer.spotify.com/documentation/web-api/reference/transfer-a-users-playback>, <https://developer.spotify.com/documentation/web-api/reference/search>, <https://developer.spotify.com/documentation/web-api/changelog> |
| Playlist management endpoints | `POST /v1/me/playlists` (create), `POST /v1/playlists/{playlist_id}/items` (add items), `DELETE /v1/playlists/{playlist_id}/items` (remove items with `items` + `snapshot_id`), `DELETE /v1/me/library?uris=spotify:playlist:{id}` (delete/unfollow; replaces deprecated `/playlists/{id}/followers`) | <https://developer.spotify.com/documentation/web-api/reference/create-playlist>, <https://developer.spotify.com/documentation/web-api/reference/add-items-to-playlist>, <https://developer.spotify.com/documentation/web-api/reference/remove-items-playlist>, <https://developer.spotify.com/documentation/web-api/reference/remove-library-items> |
| Episode vs. Show video metadata | `Episode` objects have **no** `media_type` or video flag; `Show` objects expose `media_type` (`string`, e.g. `"audio"`). Episode-level pre-playback filtering therefore cannot be guaranteed via Web API alone, so Tonspur enforces `show.media_type === "audio"` fail-closed plus the SDK runtime kill-switch | <https://developer.spotify.com/documentation/web-api/reference/get-an-episode>, <https://developer.spotify.com/documentation/web-api/reference/get-a-show> |
| Personal Tier (Development Mode) limits | Developer account requires Spotify Premium; up to 5 allowlisted users per app (User Management tab; non-allowlisted users get `403 Forbidden`); pooled per-account quota across up to 25 Client IDs (`429` with `reason: "QUOTA_EXCEEDED"` + `Retry-After`) | <https://developer.spotify.com/documentation/web-api/concepts/quota-modes> |
| Developer Terms, Policy & Design rules | Streaming SDAs must be strictly non-commercial and must not replicate Spotify's core user experience without written permission; must display cover art, metadata, official Spotify logo/attribution, and links back to Spotify; app/domain names must not start with `"Spot"` or mimic Spotify marks | <https://developer.spotify.com/terms>, <https://developer.spotify.com/policy>, <https://developer.spotify.com/documentation/design> |
| Redirect URI rules | Non-loopback web redirect URIs must use `https://` and match registered URIs character-for-character; `localhost` is disallowed (local development must use `http://127.0.0.1:<port>/...` or `http://[::1]:<port>/...`) | <https://developer.spotify.com/documentation/web-api/concepts/redirect_uri> |
| **Unverified in official docs** | (1) Exact runtime behavior of Web Playback SDK when playing a video podcast episode (`media_type` value vs. audio-only vs. error) — needs live test. (2) Exhaustive enum values of `Show.media_type` (`"mixed"` and `"video"` are from empirical reports, not a closed enum in docs). (3) Exact Personal Tier `403` scope on followed playlists and exact post-Dec-2026 endpoint restrictions. (4) Exact numeric quota/rate-limit thresholds. (5) Exact minimum browser versions on the SDK Supported Browsers table. (6) Whether PKCE refresh always rotates/invalidates the prior `refresh_token` (handled defensively). | Checked against `developer.spotify.com` (2026-12-20) |

## Browsers (tested by the owner, 2026-12-21)

- **Works:** Safari on iOS. Volume comes from the device (the app has no volume control).
- The app has no links to Spotify's own player and no Spotify logo (owner, 2026-12-21), so nothing leads
  to video; only the text "Powered by Spotify" remains.
- **Does not play: Firefox** (macOS), also with Enhanced Tracking Protection off: login and library
  work, but the license request of Spotify's embedded player
  (`POST https://api.spotify.com/v1/widevine-license/v1/audio/license`) returns 403 and the SDK reports
  `playback_error`. open.spotify.com plays in the same browser, so Spotify refuses the license to the
  embedded SDK there; the cause is not documented by Spotify. Use Safari or a Chromium browser.
  The app shows Firefox users a notice when it opens. Why Safari plays: Spotify's embedded player
  (`sdk.scdn.co/embedded/index.js`) uses FairPlay in Safari (`fairplay-license`), PlayReady in Edge on
  Windows and Widevine in Firefox and Chrome; only the Widevine license is refused here.

## Owner setup

### 1. Create the Spotify app

1. Sign in to <https://developer.spotify.com/dashboard> with a **Spotify Premium** account.
2. Click **Create app**:
   - **App name**: `Tonspur` (do not include `"Spot"` or Spotify trademarks).
   - **Redirect URI**: `https://tonspur.<domain>/callback` (exact HTTPS match).
   - **APIs used**: select **Web API** and **Web Playback SDK**.
3. Open **Settings → Basic Information** and copy the **Client ID** (PKCE uses no Client Secret).
4. Open **Settings → User Management** and allowlist up to **5 Spotify Premium users** (name + Spotify account email).

### 2. Initialize and configure the Pulumi stack

```bash
cd apps/tonspur
pulumi stack init mrsimpson/tonspur/dev
pulumi config set tonspur:homelabStack mrsimpson/homelab/dev
pulumi config set tonspur:spotifyClientId <CLIENT_ID>
```

Commit `Pulumi.dev.yaml` (no secrets are stored). On merge to `main`, `deploy-apps.yml` deploys Tonspur to `https://tonspur.<domain>`.

## Configuration

| Key | Required | Default | Meaning |
|---|---|---|---|
| `tonspur:homelabStack` | yes | — | StackReference of the base homelab stack |
| `tonspur:spotifyClientId` | yes | — | Public Spotify OAuth Client ID (PKCE; not a secret) |
| `tonspur:domainPrefix` | no | `tonspur` | Subdomain (`<domainPrefix>.<domain>`) |
| `tonspur:nginxImage` | no | pinned `1.31.7-alpine@sha256:...` | Pinned `nginx-unprivileged` image (`tag@sha256:...`) |
| `tonspur:accountsBase` | no | `https://accounts.spotify.com` | Spotify Accounts base URL (overridden in tests) |
| `tonspur:apiBase` | no | `https://api.spotify.com/v1` | Spotify Web API base URL (overridden in tests) |
| `tonspur:sdkUrl` | no | `https://sdk.scdn.co/spotify-player.js` | Web Playback SDK script URL (overridden in tests) |
