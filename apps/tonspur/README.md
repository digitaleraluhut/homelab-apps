# tonspur

> Part of [homelab-apps](../../README.md) — an audio-only browser player for Spotify music.

This directory only deploys Tonspur. The app (web files, nginx and CSP, tests, image build, browser
notes and Spotify API facts) lives in [mrsimpson/tonspur](https://github.com/mrsimpson/tonspur).

A merge there publishes `ghcr.io/mrsimpson/tonspur:1.0.<n>`. Renovate raises `tonspur:webImage` in
`Pulumi.dev.yaml` and merges it, which deploys the new version. To roll back, revert that commit.

The stack creates the namespace (Pod Security `restricted`), the deployment with a read-only root
file system, the route without oauth2-proxy (Spotify PKCE is the only login) and the runtime
`config.json`, mounted at `/etc/tonspur`.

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
pulumi config set tonspur:webImage ghcr.io/mrsimpson/tonspur:<version>@sha256:<digest>
```

Commit `Pulumi.dev.yaml` (no secrets are stored). On merge to `main`, `deploy-apps.yml` deploys Tonspur to `https://tonspur.<domain>`.

## Configuration

| Key | Required | Default | Meaning |
|---|---|---|---|
| `tonspur:homelabStack` | yes | — | StackReference of the base homelab stack |
| `tonspur:spotifyClientId` | yes | — | Public Spotify OAuth Client ID (PKCE; not a secret) |
| `tonspur:webImage` | yes | — | The app image, pinned as `ghcr.io/mrsimpson/tonspur:<version>@sha256:...` |
| `tonspur:domainPrefix` | no | `tonspur` | Subdomain (`<domainPrefix>.<domain>`) |
| `tonspur:accountsBase` | no | `https://accounts.spotify.com` | Spotify Accounts base URL (overridden in tests) |
| `tonspur:apiBase` | no | `https://api.spotify.com/v1` | Spotify Web API base URL (overridden in tests) |
| `tonspur:sdkUrl` | no | `https://sdk.scdn.co/spotify-player.js` | Web Playback SDK script URL (overridden in tests) |
