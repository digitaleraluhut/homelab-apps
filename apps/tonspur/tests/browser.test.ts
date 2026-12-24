import { accessSync, constants, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { startFakeSpotify, type FakeSpotifyServer } from './fake-spotify';
import { startStaticWebServer, type StaticWebServer } from './static-server';

// Black-box browser contract tests using playwright-core against apps/tonspur/web
// and the local fake Spotify server. Skipped cleanly with a message only when no
// browser binary is available.

type BrowserLike = {
  newContext(options?: Record<string, unknown>): Promise<any>;
  close(): Promise<void>;
};

function isExecutable(p: string): boolean {
  try {
    accessSync(p, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function findInPath(names: string[]): string[] {
  const dirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  const found: string[] = [];
  for (const name of names) {
    for (const dir of dirs) {
      const candidate = path.join(dir, name);
      if (isExecutable(candidate)) {
        found.push(candidate);
        break;
      }
    }
  }
  return found;
}

function findBrowsersUnder(root: string, maxDepth = 4): string[] {
  const targets = new Set(['chrome', 'chromium', 'chromium-browser', 'chrome-headless-shell', 'headless_shell']);
  const found: string[] = [];
  const walk = (dir: string, depth: number) => {
    if (depth > maxDepth) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full, depth + 1);
      } else if ((entry.isFile() || entry.isSymbolicLink()) && targets.has(entry.name) && isExecutable(full)) {
        found.push(full);
      }
    }
  };
  walk(root, 0);
  return found;
}

async function launchBrowser(): Promise<{
  browser: BrowserLike | null;
  chromeHome: string;
  label: string;
  reason: string;
}> {
  let playwright: any;
  try {
    playwright = await import('playwright-core');
  } catch (err) {
    return { browser: null, chromeHome: '', label: '', reason: `playwright-core is not installed (${String(err)})` };
  }

  const chromium = playwright.chromium;
  const attempts: Array<{ label: string; opts: Record<string, unknown> }> = [];
  if (process.env.CHROME_PATH) {
    attempts.push({
      label: `CHROME_PATH=${process.env.CHROME_PATH}`,
      opts: { headless: true, executablePath: process.env.CHROME_PATH },
    });
  } else {
    const home = os.homedir();
    const discovered = [
      ...findInPath(['chromium', 'chromium-browser', 'google-chrome', 'google-chrome-stable']),
      ...findBrowsersUnder(path.join(home, '.agent-browser')),
      ...findBrowsersUnder(path.join(home, '.cache', 'ms-playwright')),
    ];
    for (const bin of discovered) {
      attempts.push({ label: bin, opts: { headless: true, executablePath: bin } });
    }
    attempts.push({ label: 'channel "chrome"', opts: { headless: true, channel: 'chrome' } });
    attempts.push({ label: 'Playwright default chromium', opts: { headless: true } });
  }

  const chromeHome = mkdtempSync(path.join(os.tmpdir(), 'tonspur-chrome-'));
  const chromeEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) chromeEnv[k] = v;
  }
  chromeEnv.HOME = chromeHome;
  chromeEnv.XDG_CONFIG_HOME = path.join(chromeHome, 'config');
  chromeEnv.XDG_CACHE_HOME = path.join(chromeHome, 'cache');
  mkdirSync(chromeEnv.XDG_CONFIG_HOME, { recursive: true });
  mkdirSync(chromeEnv.XDG_CACHE_HOME, { recursive: true });

  const errors: string[] = [];
  const launchVariants: Array<{ label: string; extra: Record<string, unknown> }> = [
    { label: 'default', extra: { headless: true } },
    {
      label: '--headless=new --no-sandbox --disable-gpu --use-gl=disabled',
      extra: {
        headless: false,
        args: ['--headless=new', '--no-sandbox', '--disable-setuid-sandbox', '--disable-gpu', '--use-gl=disabled'],
      },
    },
  ];

  for (const attempt of attempts) {
    for (const variant of launchVariants) {
      let candidate: BrowserLike | null = null;
      try {
        const opts = {
          ...attempt.opts,
          ...variant.extra,
          env: chromeEnv,
          timeout: 5000,
        };
        candidate = await chromium.launch(opts);
        // Probe that a renderer page can start and stay alive (inside Landlock/seccomp sandboxes,
        // launch() can succeed while the renderer/GPU requires --no-sandbox --use-gl=disabled).
        const probeCtx = await candidate.newContext();
        const probePage = await Promise.race([
          probeCtx.newPage(),
          new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error('probe newPage timed out')), 3000),
          ),
        ]);
        await probePage.goto('about:blank', { timeout: 3000 });
        await probePage.waitForTimeout(250);
        await probeCtx.close();
        return { browser: candidate, chromeHome, label: `${attempt.label} (${variant.label})`, reason: '' };
      } catch (err) {
        if (candidate) await candidate.close().catch(() => {});
        errors.push(`${attempt.label} [${variant.label}]: ${(err as Error).message.split('\n')[0]}`);
      }
    }
  }
  rmSync(chromeHome, { recursive: true, force: true });
  return { browser: null, chromeHome: '', label: '', reason: `no browser could be launched (${errors.join('; ')})` };
}

const WEB_DIR = path.resolve(__dirname, '../web');

let fake: FakeSpotifyServer;
let web: StaticWebServer;
let browser: BrowserLike | null = null;
let chromeHomeDir = '';
let skipReason = '';

async function waitForCondition(check: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for expected fake Spotify request');
    await new Promise((r) => setTimeout(r, 20));
  }
}

async function signIn(page: any): Promise<void> {
  await page.goto(web.baseUrl);
  await page.click('#login-btn');
  await page.waitForSelector('#app-view:not([hidden])');
  await page.waitForFunction(
    () => document.querySelector('#device-status')?.textContent?.includes('Player ready'),
  );
  await waitForCondition(() => fake.transferRequests.length >= 1);
}

beforeAll(async () => {
  fake = await startFakeSpotify();
  web = await startStaticWebServer(WEB_DIR, (origin) => ({
    clientId: 'test-client-id',
    redirectUri: `${origin}/callback`,
    accountsBase: fake.accountsBase,
    apiBase: fake.apiBase,
    sdkUrl: fake.sdkUrl,
  }));

  const launched = await launchBrowser();
  browser = launched.browser;
  chromeHomeDir = launched.chromeHome;
  skipReason = launched.reason;
  if (!browser) {
    console.warn(`[tonspur browser tests] Skipping browser tests: ${skipReason}`);
  } else {
    console.info(`[tonspur browser tests] Using browser: ${launched.label}`);
  }
}, 20_000);

beforeEach(() => {
  fake.reset();
});

afterAll(async () => {
  if (browser) await browser.close();
  if (chromeHomeDir) rmSync(chromeHomeDir, { recursive: true, force: true });
  if (web) await web.close();
  if (fake) await fake.close();
});

describe('tonspur browser contract tests', () => {
  it('completes PKCE login (state verified, code_verifier verified by fake) and refreshes expired tokens', async (ctx) => {
    if (!browser) {
      ctx.skip();
      return;
    }

    const context = await browser.newContext();
    const page = await context.newPage();
    try {
      // 1. State mismatch on callback must be rejected without exchanging a code.
      await page.goto(`${web.baseUrl}/callback?code=bogus&state=tampered`);
      await page.waitForSelector('[data-testid="auth-error"]');
      expect(await page.textContent('[data-testid="auth-error"]')).toMatch(/state mismatch/i);
      expect(fake.tokenExchanges).toHaveLength(0);

      // 2. Real PKCE login round-trip.
      await signIn(page);
      expect(await page.textContent('#user-name')).toBe('Test Listener');
      expect(await page.textContent('.attribution')).toContain('Powered by Spotify');
      expect(fake.tokenExchanges).toEqual([{ grantType: 'authorization_code', verifierVerified: true }]);

      // 3. Force 401 on the next API call to verify transparent refresh_token grant.
      fake.forceNextUnauthorized = true;
      await page.fill('#search-input', 'Quiet');
      await page.click('#search-btn');
      await page.waitForSelector('#search-results .result-group');
      expect(fake.refreshCount).toBe(1);
    } finally {
      await context.close();
    }
  });

  it('searches music only (no podcasts in search or library UI), enforces limit <= 10, and renders no video/iframe', async (ctx) => {
    if (!browser) {
      ctx.skip();
      return;
    }

    const context = await browser.newContext();
    const page = await context.newPage();
    try {
      await signIn(page);

      // Search placeholder and library subtabs do not surface podcasts.
      const placeholder = (await page.getAttribute('#search-input', 'placeholder')) || '';
      expect(placeholder.toLowerCase()).not.toContain('podcast');
      const subtabKeys = await page.locator('.subtab').evaluateAll((els) =>
        els.map((el) => (el as HTMLElement).dataset.lib),
      );
      expect(subtabKeys).toEqual(['tracks', 'albums', 'playlists']);

      await page.fill('#search-input', 'show');
      await page.click('#search-btn');
      await page.waitForSelector('#search-results .result-group');

      const resultsText = (await page.textContent('#search-results')) || '';
      expect(resultsText).toContain('Midnight Signal');
      expect(resultsText).toContain('Test Patterns');
      expect(resultsText).toContain('My Evening Queue');
      expect(resultsText).not.toContain('Audio Podcasts');
      expect(resultsText).not.toContain('Quiet Frequencies');
      expect(resultsText).not.toContain('Studio Cameras Live');
      expect(resultsText).not.toContain('Hybrid Talk Show');

      expect(fake.searchRequests).toHaveLength(1);
      expect(fake.searchRequests[0].type).toBe('track,album,playlist');
      expect(fake.searchRequests[0].limit).toBeLessThanOrEqual(10);

      // Cover art present; no <video> and no non-SDK <iframe>.
      expect(await page.locator('video').count()).toBe(0);
      expect(await page.locator('iframe:not([src^="https://sdk.scdn.co/"])').count()).toBe(0);
      expect(await page.locator('#search-results img').count()).toBeGreaterThan(0);
      // No way out to Spotify's own player: no links to open.spotify.com, no Spotify logo.
      expect(await page.locator('a[href*="open.spotify.com"]').count()).toBe(0);
      expect(await page.locator('svg.spotify-logo, svg.spotify-logo-sm').count()).toBe(0);
    } finally {
      await context.close();
    }
  });

  it('plays a music track via PUT /v1/me/player/play and filters video episodes out of playlists fail-closed', async (ctx) => {
    if (!browser) {
      ctx.skip();
      return;
    }

    const context = await browser.newContext();
    const page = await context.newPage();
    try {
      await signIn(page);
      await page.fill('#search-input', 'Midnight');
      await page.click('#search-btn');
      const trackRow = page.locator('#search-results .list-row', { hasText: 'Midnight Signal' });
      await trackRow.waitFor();
      await trackRow.getByRole('button', { name: 'Play', exact: true }).click();

      await waitForCondition(() => fake.playRequests.length >= 1);
      expect(fake.playRequests).toHaveLength(1);
      expect(fake.playRequests[0]).toMatchObject({
        deviceId: 'fake-device-1',
        body: { uris: ['spotify:track:track-1'] },
      });

      // Opening a playlist that contains tracks, an audio episode, and a video episode must
      // exclude the video episode fail-closed while keeping audio items playable.
      await page.click('#tab-library');
      await page.click('.subtab[data-lib="playlists"]');
      const okCard = page.locator('#library-results .card', { hasText: 'My Evening Queue' });
      await okCard.waitFor();
      await okCard.getByRole('button', { name: 'Open' }).click();
      await page.waitForSelector('#detail-content .list-row');

      const detailText = (await page.textContent('#detail-content')) || '';
      expect(detailText).toContain('Midnight Signal');
      expect(detailText).toContain('Episode 1: Tape Hiss');
      expect(detailText).not.toContain('Video Episode Hidden');
    } finally {
      await context.close();
    }
  });

  it('pauses immediately and shows a notice when the player emits media_type "video"', async (ctx) => {
    if (!browser) {
      ctx.skip();
      return;
    }

    const context = await browser.newContext();
    const page = await context.newPage();
    try {
      await signIn(page);

      await page.evaluate(() => {
        (window as any).__fakeSpotifyPlayer.emit('player_state_changed', {
          paused: false,
          position: 1000,
          duration: 60000,
          track_window: {
            current_track: {
              id: 'ep-video-sneaky',
              uri: 'spotify:episode:ep-video-sneaky',
              type: 'episode',
              media_type: 'video',
              name: 'Sneaky Video Episode',
              artists: [],
              album: { name: 'Video Show', images: [] },
            },
          },
        });
      });

      const notice = page.locator('[data-testid="video-blocked-notice"]');
      await notice.waitFor();
      expect(await notice.textContent()).toMatch(/video/i);
      const pauses = await page.evaluate(() => (window as any).__fakeSpotifySdkLog.pauses);
      expect(pauses).toBeGreaterThanOrEqual(1);
    } finally {
      await context.close();
    }
  });

  it('shows a clear error message when opening a playlist that returns 403', async (ctx) => {
    if (!browser) {
      ctx.skip();
      return;
    }

    const context = await browser.newContext();
    const page = await context.newPage();
    try {
      await signIn(page);
      await page.click('#tab-library');
      await page.click('.subtab[data-lib="playlists"]');

      const forbiddenCard = page.locator('#library-results .card', { hasText: 'Editorial Mix' });
      await forbiddenCard.waitFor();
      await forbiddenCard.getByRole('button', { name: 'Open' }).click();

      const alert = page.locator('[data-testid="playlist-forbidden"]');
      await alert.waitFor();
      expect(await alert.textContent()).toMatch(/403/);
    } finally {
      await context.close();
    }
  });

  it('clears the session and disconnects the player on logout', async (ctx) => {
    if (!browser) {
      ctx.skip();
      return;
    }

    const context = await browser.newContext();
    const page = await context.newPage();
    try {
      await signIn(page);
      await page.click('#logout-btn');
      await page.waitForSelector('#auth-view:not([hidden])');

      const stateAfterLogout = await page.evaluate(() => ({
        sessionLen: sessionStorage.length,
        localLen: localStorage.length,
        disconnects: (window as any).__fakeSpotifySdkLog?.disconnects ?? 0,
      }));
      expect(stateAfterLogout.sessionLen).toBe(0);
      expect(stateAfterLogout.localLen).toBe(0);
      expect(stateAfterLogout.disconnects).toBeGreaterThanOrEqual(1);

      // Reload stays signed out.
      await page.reload();
      await page.waitForSelector('#auth-view:not([hidden])');
    } finally {
      await context.close();
    }
  });

  it('tells Firefox users up front that playback will not work there, and nobody else', async (ctx) => {
    if (!browser) {
      ctx.skip();
      return;
    }
    const firefoxUa = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14.7; rv:133.0) Gecko/20100101 Firefox/133.0';
    const firefox = await browser.newContext({ userAgent: firefoxUa });
    const other = await browser.newContext();
    try {
      const ffPage = await firefox.newPage();
      await ffPage.goto(`${web.baseUrl}/`);
      await ffPage.waitForSelector('[data-testid="firefox-notice"]');
      expect(await ffPage.textContent('[data-testid="firefox-notice"]')).toMatch(/Firefox/);

      const page = await other.newPage();
      await page.goto(`${web.baseUrl}/`);
      await page.waitForLoadState('networkidle');
      expect(await page.locator('[data-testid="firefox-notice"]').count()).toBe(0);
    } finally {
      await firefox.close();
      await other.close();
    }
  });

  it('shows the player controls as icons and switches play and pause with the player state', async (ctx) => {
    if (!browser) {
      ctx.skip();
      return;
    }
    const context = await browser.newContext();
    const page = await context.newPage();
    try {
      await signIn(page);
      for (const id of ['prev-btn', 'play-pause-btn', 'next-btn']) {
        expect(await page.locator(`#${id} svg`).count()).toBeGreaterThan(0);
        expect((await page.textContent(`#${id}`))?.trim()).toBe('');
      }
      const emit = (paused: boolean) =>
        page.evaluate((p) => {
          (window as any).__fakeSpotifyPlayer.emit('player_state_changed', {
            paused: p,
            position: 0,
            duration: 60000,
            track_window: {
              current_track: {
                id: 'track-1',
                uri: 'spotify:track:track-1',
                type: 'track',
                media_type: 'audio',
                name: 'Midnight Signal',
                artists: [{ name: 'The Oscillators' }],
                album: { name: 'Test Patterns', uri: 'spotify:album:album-1', images: [] },
              },
            },
          });
        }, paused);
      await emit(false);
      await page.waitForSelector('#play-pause-btn[aria-label="Pause"]');
      expect(await page.isVisible('#play-pause-btn .icon-pause')).toBe(true);
      expect(await page.isVisible('#play-pause-btn .icon-play')).toBe(false);
      await emit(true);
      await page.waitForSelector('#play-pause-btn[aria-label="Play"]');
      expect(await page.isVisible('#play-pause-btn .icon-play')).toBe(true);
    } finally {
      await context.close();
    }
  });

  it('opens the album inside the app from a track row and from the now-playing bar', async (ctx) => {
    if (!browser) {
      ctx.skip();
      return;
    }
    const context = await browser.newContext();
    const page = await context.newPage();
    try {
      await signIn(page);
      await page.fill('#search-input', 'Midnight');
      await page.click('#search-btn');
      await page.waitForSelector('#search-results .album-link');
      await page.click('#search-results .album-link');
      await page.waitForFunction(() => document.querySelector('#detail-title')?.textContent === 'Test Patterns');
      expect(await page.isVisible('#detail-title')).toBe(true);
      // Inside the album's own list the album name is not a link again.
      expect(await page.locator('#detail-content .album-link').count()).toBe(0);

      await page.evaluate(() => {
        (window as any).__fakeSpotifyPlayer.emit('player_state_changed', {
          paused: false,
          position: 0,
          duration: 60000,
          track_window: {
            current_track: {
              id: 'track-1',
              uri: 'spotify:track:track-1',
              type: 'track',
              media_type: 'audio',
              name: 'Midnight Signal',
              artists: [{ name: 'The Oscillators' }],
              album: { name: 'Test Patterns', uri: 'spotify:album:album-1', images: [] },
            },
          },
        });
      });
      await page.waitForSelector('#now-album:not([hidden])');
      expect(await page.textContent('#now-album')).toBe('Test Patterns');
      await page.evaluate(() => {
        (document.querySelector('#detail-title') as HTMLElement).textContent = '';
      });
      await page.click('#now-album');
      await page.waitForFunction(() => document.querySelector('#detail-title')?.textContent === 'Test Patterns');
      // Never a link out to Spotify's own player.
      expect(await page.locator('a[href*="open.spotify.com"]').count()).toBe(0);
    } finally {
      await context.close();
    }
  });

  it('opens fullscreen Now Playing from the player bar, mirrors live state, selects largest cover, and closes via button, Escape, Back, and album link', async (ctx) => {
    if (!browser) {
      ctx.skip();
      return;
    }

    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    try {
      await signIn(page);

      // Emit a track with unsorted album.images so we verify largestImageUrl picks 640x640.
      const emitTrack = (opts: {
        name: string;
        artist: string;
        paused: boolean;
        position: number;
        duration: number;
        images: Array<{ url: string; width: number; height: number }>;
      }) =>
        page.evaluate((o) => {
          (window as any).__fakeSpotifyPlayer.emit('player_state_changed', {
            paused: o.paused,
            position: o.position,
            duration: o.duration,
            track_window: {
              current_track: {
                id: 'track-1',
                uri: 'spotify:track:track-1',
                type: 'track',
                media_type: 'audio',
                name: o.name,
                artists: [{ name: o.artist }],
                album: { name: 'Test Patterns', uri: 'spotify:album:album-1', images: o.images },
              },
            },
          });
        }, opts);

      await emitTrack({
        name: 'Midnight Signal',
        artist: 'The Oscillators',
        paused: false,
        position: 45_000,
        duration: 215_000,
        images: [
          { url: `${fake.baseUrl}/art/album-1-64.svg`, width: 64, height: 64 },
          { url: `${fake.baseUrl}/art/album-1-640.svg`, width: 640, height: 640 },
          { url: `${fake.baseUrl}/art/album-1-300.svg`, width: 300, height: 300 },
        ],
      });

      // Clicking controls, slider, or album link in the mini-player must NOT open the fullscreen dialog.
      await page.click('#play-pause-btn');
      await page.click('#prev-btn');
      await page.click('#next-btn');
      await page.click('#seek-slider');
      await page.click('#now-album');
      expect(await page.isVisible('#now-playing-dialog')).toBe(false);

      // Re-emit fresh track state (clicking #seek-slider above legitimately updated the seek position).
      await emitTrack({
        name: 'Midnight Signal',
        artist: 'The Oscillators',
        paused: false,
        position: 45_000,
        duration: 215_000,
        images: [
          { url: `${fake.baseUrl}/art/album-1-64.svg`, width: 64, height: 64 },
          { url: `${fake.baseUrl}/art/album-1-640.svg`, width: 640, height: 640 },
          { url: `${fake.baseUrl}/art/album-1-300.svg`, width: 300, height: 300 },
        ],
      });

      // Clicking the cover/title area opens the fullscreen Now Playing dialog.
      await page.click('#now-playing-trigger');
      const dialog = page.locator('#now-playing-dialog');
      await dialog.waitFor({ state: 'visible' });

      // Accessibility attributes, focus management, and background scroll lock.
      expect(await dialog.getAttribute('role')).toBe('dialog');
      expect(await dialog.getAttribute('aria-modal')).toBe('true');
      expect(await page.evaluate(() => document.activeElement?.id)).toBe('np-close-btn');
      expect(await page.evaluate(() => getComputedStyle(document.body).overflow)).toBe('hidden');

      // Largest image selected; no video or canvas rendered.
      expect(await page.getAttribute('#np-art', 'src')).toBe(`${fake.baseUrl}/art/album-1-640.svg`);
      expect(await page.locator('#now-playing-dialog video, #now-playing-dialog canvas').count()).toBe(0);
      expect(await page.textContent('#np-title')).toBe('Midnight Signal');
      expect(await page.textContent('#np-subtitle')).toBe('The Oscillators');
      expect(await page.textContent('#np-album')).toBe('Test Patterns');
      expect(await page.textContent('#np-time-pos')).toMatch(/^0:4[56]$/);
      expect(await page.textContent('#np-time-dur')).toBe('3:35');
      expect(await page.getAttribute('#np-play-pause-btn', 'aria-label')).toBe('Pause');

      // Desktop cover art is square and capped around 420px.
      const artBox = await page.locator('#np-art').boundingBox();
      expect(artBox).toBeTruthy();
      expect(Math.abs(artBox!.width - artBox!.height)).toBeLessThanOrEqual(2);
      expect(artBox!.width).toBeLessThanOrEqual(422);

      // Live updates from the player state mirror directly into the open view.
      await emitTrack({
        name: 'Dawn Carrier',
        artist: 'Signal Path',
        paused: true,
        position: 92_000,
        duration: 180_000,
        images: [{ url: `${fake.baseUrl}/art/album-2-640.svg`, width: 640, height: 640 }],
      });
      expect(await page.textContent('#np-title')).toBe('Dawn Carrier');
      expect(await page.textContent('#np-subtitle')).toBe('Signal Path');
      expect(await page.textContent('#np-time-pos')).toBe('1:32');
      expect(await page.textContent('#np-time-dur')).toBe('3:00');
      expect(await page.getAttribute('#np-play-pause-btn', 'aria-label')).toBe('Play');

      // Controls inside the dialog drive the same SDK player.
      await page.click('#np-play-pause-btn');
      await page.click('#np-prev-btn');
      await page.click('#np-next-btn');
      const sdkLog = await page.evaluate(() => (window as any).__fakeSpotifySdkLog);
      expect(sdkLog.toggles).toBe(2);
      expect(sdkLog.previouses).toBe(2);
      expect(sdkLog.nexts).toBe(2);

      // 1. Close via Chevron-Down button restores focus & unlocks scroll.
      await page.click('#np-close-btn');
      await dialog.waitFor({ state: 'hidden' });
      expect(await page.evaluate(() => document.activeElement?.id)).toBe('now-playing-trigger');
      expect(await page.evaluate(() => getComputedStyle(document.body).overflow)).not.toBe('hidden');

      // 2. Re-open by clicking the cover art, then close via Escape.
      await page.click('#now-art');
      await dialog.waitFor({ state: 'visible' });
      await page.keyboard.press('Escape');
      await dialog.waitFor({ state: 'hidden' });
      expect(await page.evaluate(() => document.activeElement?.id)).toBe('now-playing-trigger');

      // 3. Re-open, then close via browser Back (history state).
      await page.click('#now-playing-trigger');
      await dialog.waitFor({ state: 'visible' });
      await page.goBack();
      await dialog.waitFor({ state: 'hidden' });
      expect(await page.evaluate(() => document.activeElement?.id)).toBe('now-playing-trigger');

      // 4. Re-open, click Album link -> closes fullscreen view and opens the album detail.
      await page.evaluate(() => {
        (document.querySelector('#detail-title') as HTMLElement).textContent = '';
      });
      await page.click('#now-playing-trigger');
      await dialog.waitFor({ state: 'visible' });
      await page.click('#np-album');
      await dialog.waitFor({ state: 'hidden' });
      await page.waitForFunction(() => document.querySelector('#detail-title')?.textContent === 'Test Patterns');
      expect(await page.isVisible('#detail-section')).toBe(true);
    } finally {
      await context.close();
    }
  });

  for (const viewport of [
    { label: 'mobile 390x844', width: 390, height: 844 },
    { label: 'desktop 1280x800', width: 1280, height: 800 },
  ]) {
    it(`manages own playlists end-to-end (create, add, remove, delete) at ${viewport.label}`, async (ctx) => {
      if (!browser) {
        ctx.skip();
        return;
      }

      const context = await browser.newContext({
        viewport: { width: viewport.width, height: viewport.height },
      });
      const page = await context.newPage();
      const assertNoHorizontalOverflow = async () => {
        const { scrollWidth, clientWidth } = await page.evaluate(() => ({
          scrollWidth: document.documentElement.scrollWidth,
          clientWidth: document.documentElement.clientWidth,
        }));
        expect(scrollWidth).toBeLessThanOrEqual(clientWidth);
      };

      try {
        await signIn(page);

        // 1. Open Library -> Playlists and verify edit controls only appear on own playlists.
        await page.click('#tab-library');
        await page.click('.subtab[data-lib="playlists"]');
        await page.waitForSelector('[data-testid="new-playlist-btn"]');

        const ownCard = page.locator('#library-results .card', { hasText: 'My Evening Queue' });
        const foreignCard = page.locator('#library-results .card', { hasText: 'Shared Chill' });
        const forbiddenCard = page.locator('#library-results .card', { hasText: 'Editorial Mix' });
        await ownCard.waitFor();
        await assertNoHorizontalOverflow();
        expect(await ownCard.locator('[data-testid="card-delete-playlist-btn"]').count()).toBe(1);
        expect(await foreignCard.locator('[data-testid="card-delete-playlist-btn"]').count()).toBe(0);
        expect(await forbiddenCard.locator('[data-testid="card-delete-playlist-btn"]').count()).toBe(0);

        // 2. Create a new playlist (default private).
        await page.click('[data-testid="new-playlist-btn"]');
        await page.waitForSelector('[data-testid="create-playlist-dialog"]');
        expect(await page.isChecked('[data-testid="playlist-public-checkbox"]')).toBe(false);
        await page.fill('[data-testid="playlist-name-input"]', 'Nachtfahrt');
        await page.click('[data-testid="playlist-create-submit"]');

        const createdCard = page.locator('#library-results .card', { hasText: 'Nachtfahrt' });
        await createdCard.waitFor();
        expect(fake.playlistMutations.at(-1)).toMatchObject({
          action: 'create',
          body: { name: 'Nachtfahrt', public: false },
        });

        // 3. Add a track from Search to the newly created playlist via the '+' menu.
        await page.fill('#search-input', 'Midnight');
        await page.click('#search-btn');
        await page.waitForSelector('#search-results .list-row');
        const trackRow = page.locator('#search-results .list-row', { hasText: 'Midnight Signal' });
        await trackRow.locator('[data-testid="add-to-playlist-btn"]').click();

        const menu = page.locator('[data-testid="add-to-playlist-menu"]');
        await menu.waitFor();
        await menu.locator('[data-testid="menu-playlist-item"]', { hasText: 'Nachtfahrt' }).waitFor();
        await assertNoHorizontalOverflow();

        // Only own playlists are listed; foreign playlists must not appear in the picker.
        const menuText = (await menu.textContent()) || '';
        expect(menuText).toContain('My Evening Queue');
        expect(menuText).toContain('Nachtfahrt');
        expect(menuText).not.toContain('Shared Chill');
        expect(menuText).not.toContain('Editorial Mix');
        expect(await menu.locator('[data-testid="menu-new-playlist-btn"]').count()).toBe(1);

        await menu.locator('[data-testid="menu-playlist-item"]', { hasText: 'Nachtfahrt' }).click();
        await page.waitForSelector('[data-testid="playlist-action-ok"]');
        expect(fake.playlistMutations.at(-1)).toMatchObject({
          action: 'add',
          uris: ['spotify:track:track-1'],
        });

        // 3b. Also verify "Neue Playlist…" inside the '+' menu creates a playlist and adds the track.
        const track2Row = page.locator('#search-results .list-row', { hasText: 'Analog Drift' });
        await track2Row.locator('[data-testid="add-to-playlist-btn"]').click();
        await menu.waitFor();
        await menu.locator('[data-testid="menu-new-playlist-btn"]').click();
        await page.waitForSelector('[data-testid="create-playlist-dialog"]');
        await page.fill('[data-testid="playlist-name-input"]', 'Spontan Public');
        await page.check('[data-testid="playlist-public-checkbox"]');
        await page.click('[data-testid="playlist-create-submit"]');
        await page.waitForFunction(
          () => document.querySelector('[data-testid="playlist-action-ok"]')?.textContent?.includes('Spontan Public'),
        );
        expect(fake.playlistMutations.slice(-2)).toMatchObject([
          { action: 'create', body: { name: 'Spontan Public', public: true } },
          { action: 'add', uris: ['spotify:track:track-2'] },
        ]);

        // 4. Verify '+' also works in Liked Songs and Album Detail, podcast subtabs remain removed,
        //    and episodes inside a playlist NEVER get a '+' or remove button.
        await page.click('#tab-library');
        expect(await page.locator('.subtab[data-lib="shows"], .subtab[data-lib="episodes"]').count()).toBe(0);
        await page.click('.subtab[data-lib="tracks"]');
        await page.waitForSelector('#library-results .list-row [data-testid="add-to-playlist-btn"]');

        await page.click('.subtab[data-lib="albums"]');
        await page.locator('#library-results .card', { hasText: 'Test Patterns' }).getByRole('button', { name: 'Open' }).click();
        await page.waitForSelector('#detail-content .list-row [data-testid="add-to-playlist-btn"]');

        await page.click('#tab-library');
        await page.click('.subtab[data-lib="playlists"]');
        await ownCard.getByRole('button', { name: 'Open' }).click();
        const epRow = page.locator('#detail-content .list-row[data-episode-id="ep-audio-1"]');
        await epRow.waitFor();
        expect(await epRow.locator('[data-testid="add-to-playlist-btn"]').count()).toBe(0);
        expect(await epRow.locator('[data-testid="remove-from-playlist-btn"]').count()).toBe(0);

        // 5. Open foreign readable playlist -> NO Delete button and NO Remove buttons.
        await page.click('#detail-back-btn');
        await foreignCard.getByRole('button', { name: 'Open' }).click();
        await page.waitForSelector('#detail-content .list-row');
        expect(await page.locator('[data-testid="playlist-delete-btn"]').count()).toBe(0);
        expect(await page.locator('[data-testid="remove-from-playlist-btn"]').count()).toBe(0);
        // Tracks inside foreign playlists can still be added to own playlists.
        expect(await page.locator('#detail-content [data-testid="add-to-playlist-btn"]').count()).toBe(1);

        // 6. Open own playlist ("Nachtfahrt") -> verify added track, remove it with snapshot_id, then delete playlist.
        await page.click('#detail-back-btn');
        await createdCard.getByRole('button', { name: 'Open' }).click();
        const addedRow = page.locator('#detail-content .list-row', { hasText: 'Midnight Signal' });
        await addedRow.waitFor();
        await assertNoHorizontalOverflow();
        expect(await page.locator('[data-testid="playlist-delete-btn"]').count()).toBe(1);

        await addedRow.locator('[data-testid="remove-from-playlist-btn"]').click();
        await page.waitForFunction(
          () => document.querySelector('#detail-content')?.textContent?.includes('No playable audio tracks found in this playlist.'),
        );
        const removeRec = fake.playlistMutations.find((m) => m.action === 'remove');
        expect(removeRec).toMatchObject({
          action: 'remove',
          uris: ['spotify:track:track-1'],
        });
        expect(removeRec?.snapshotId).toMatch(/^snap-/);

        // 7. Delete playlist from Detail view (with confirmation).
        await page.click('[data-testid="playlist-delete-btn"]');
        await page.waitForSelector('[data-testid="delete-playlist-dialog"]');
        await page.click('[data-testid="confirm-delete-playlist-btn"]');
        await page.waitForSelector('#library-section:not([hidden])');
        await page.waitForFunction(
          () => !document.querySelector('#library-results')?.textContent?.includes('Nachtfahrt'),
        );
        expect(fake.playlistMutations.at(-1)).toMatchObject({
          action: 'delete',
          uris: [expect.stringMatching(/^spotify:playlist:playlist-created-/)],
        });
      } finally {
        await context.close();
      }
    });
  }

  it('prompts the user to sign in again when playlist write scopes are missing or Spotify returns 403', async (ctx) => {
    if (!browser) {
      ctx.skip();
      return;
    }

    const context = await browser.newContext();
    const page = await context.newPage();
    try {
      await signIn(page);

      // 1. Simulate an older session without playlist-modify-* scopes.
      await page.evaluate(() => {
        const s = JSON.parse(localStorage.getItem('tonspur_session') || '{}');
        s.scope = 'streaming user-read-email playlist-read-private';
        localStorage.setItem('tonspur_session', JSON.stringify(s));
      });

      await page.click('#tab-library');
      await page.click('.subtab[data-lib="playlists"]');
      await page.waitForSelector('[data-testid="new-playlist-btn"]');
      await page.click('[data-testid="new-playlist-btn"]');

      const scopeNotice = page.locator('[data-testid="playlist-scope-notice"]');
      await scopeNotice.waitFor();
      expect(await scopeNotice.textContent()).toContain('Für Playlist-Bearbeitung bitte neu anmelden');
      expect(fake.playlistMutations).toHaveLength(0);

      // 2. Restore scopes in storage, then force a server-side 403 on write.
      await page.evaluate(() => {
        const s = JSON.parse(localStorage.getItem('tonspur_session') || '{}');
        s.scope = 'streaming playlist-read-private playlist-modify-private playlist-modify-public';
        localStorage.setItem('tonspur_session', JSON.stringify(s));
      });
      await scopeNotice.getByRole('button', { name: 'Dismiss' }).click();

      fake.forceNextPlaylistForbidden = true;
      await page.click('[data-testid="new-playlist-btn"]');
      await page.fill('[data-testid="playlist-name-input"]', 'Will Fail 403');
      await page.click('[data-testid="playlist-create-submit"]');

      await scopeNotice.waitFor();
      expect(await scopeNotice.textContent()).toContain('Für Playlist-Bearbeitung bitte neu anmelden');
    } finally {
      await context.close();
    }
  });

  for (const viewport of [
    { label: 'mobile 390x844', width: 390, height: 844 },
    { label: 'desktop 1280x800', width: 1280, height: 800 },
  ]) {
    it(`adds the currently playing track from fullscreen Now Playing, creates a new playlist, enforces Escape/focus order, and hides on episodes/empty state at ${viewport.label}`, async (ctx) => {
      if (!browser) {
        ctx.skip();
        return;
      }

      const context = await browser.newContext({
        viewport: { width: viewport.width, height: viewport.height },
      });
      const page = await context.newPage();
      const assertNoHorizontalOverflow = async () => {
        const { scrollWidth, clientWidth } = await page.evaluate(() => ({
          scrollWidth: document.documentElement.scrollWidth,
          clientWidth: document.documentElement.clientWidth,
        }));
        expect(scrollWidth).toBeLessThanOrEqual(clientWidth);
      };

      const emitPlayerState = (currentTrack: Record<string, unknown> | null) =>
        page.evaluate((track) => {
          (window as any).__fakeSpotifyPlayer.emit('player_state_changed', {
            paused: false,
            position: 42_000,
            duration: 215_000,
            track_window: {
              current_track: track,
            },
          });
        }, currentTrack);

      const track1 = {
        id: 'track-1',
        uri: 'spotify:track:track-1',
        type: 'track',
        media_type: 'audio',
        name: 'Midnight Signal',
        artists: [{ name: 'The Oscillators' }],
        album: {
          name: 'Test Patterns',
          uri: 'spotify:album:album-1',
          images: [{ url: `${fake.baseUrl}/art/album-1-640.svg`, width: 640, height: 640 }],
        },
      };
      const track2 = {
        id: 'track-2',
        uri: 'spotify:track:track-2',
        type: 'track',
        media_type: 'audio',
        name: 'Analog Drift',
        artists: [{ name: 'The Oscillators' }],
        album: {
          name: 'Test Patterns',
          uri: 'spotify:album:album-1',
          images: [{ url: `${fake.baseUrl}/art/album-1-640.svg`, width: 640, height: 640 }],
        },
      };
      const audioEpisode = {
        id: 'ep-audio-1',
        uri: 'spotify:episode:ep-audio-1',
        type: 'episode',
        media_type: 'audio',
        name: 'Episode 1: Tape Hiss',
        artists: [],
        album: { name: 'Quiet Frequencies', images: [] },
      };

      try {
        await signIn(page);

        const dialog = page.locator('#now-playing-dialog');
        const addBtn = page.locator('#np-add-to-playlist-btn');
        const menu = page.locator('[data-testid="add-to-playlist-menu"]');
        const createDialog = page.locator('[data-testid="create-playlist-dialog"]');

        // 1. In "Nothing playing" state, the add-to-playlist button is hidden.
        await page.click('#now-playing-trigger');
        await dialog.waitFor({ state: 'visible' });
        expect(await addBtn.isVisible()).toBe(false);

        // 2. When a music track plays, the button appears with the required aria-label.
        await emitPlayerState(track1);
        await addBtn.waitFor({ state: 'visible' });
        expect(await addBtn.getAttribute('aria-label')).toBe('Zu Playlist hinzufügen');
        await assertNoHorizontalOverflow();

        // 3. Clicking '+' opens the reused playlist picker sheet ABOVE the fullscreen dialog.
        await addBtn.click();
        await menu.waitFor({ state: 'visible' });
        await menu.locator('[data-testid="menu-playlist-item"]', { hasText: 'My Evening Queue' }).waitFor();
        await assertNoHorizontalOverflow();

        const zLayers = await page.evaluate(() => ({
          dialogZ: Number(getComputedStyle(document.querySelector('#now-playing-dialog')!).zIndex),
          sheetZ: Number(getComputedStyle(document.querySelector('.pl-sheet-backdrop')!).zIndex),
        }));
        expect(zLayers.sheetZ).toBeGreaterThan(zLayers.dialogZ);

        const menuText = (await menu.textContent()) || '';
        expect(menuText).toContain('Midnight Signal');
        expect(menuText).toContain('My Evening Queue');
        expect(menuText).not.toContain('Shared Chill');
        expect(menuText).not.toContain('Editorial Mix');
        expect(await menu.locator('[data-testid="menu-new-playlist-btn"]').count()).toBe(1);

        // Tab stays trapped inside the sheet and is not hijacked by the underlying Now Playing dialog.
        for (let i = 0; i < 4; i++) {
          await page.keyboard.press('Tab');
          const insideSheet = await page.evaluate(() =>
            Boolean(document.querySelector('.pl-sheet')?.contains(document.activeElement)),
          );
          expect(insideSheet).toBe(true);
        }

        // 4. Escape order: 1st Escape closes only the sheet & returns focus to the '+' button;
        //    2nd Escape closes the fullscreen Now Playing dialog & returns focus to trigger.
        await page.keyboard.press('Escape');
        await menu.waitFor({ state: 'hidden' });
        expect(await dialog.isVisible()).toBe(true);
        expect(await page.evaluate(() => document.activeElement?.id)).toBe('np-add-to-playlist-btn');

        await page.keyboard.press('Escape');
        await dialog.waitFor({ state: 'hidden' });
        expect(await page.evaluate(() => document.activeElement?.id)).toBe('now-playing-trigger');

        // 5. Re-open fullscreen Now Playing and add the current track to an existing own playlist.
        await page.click('#now-playing-trigger');
        await dialog.waitFor({ state: 'visible' });
        await addBtn.click();
        await menu.locator('[data-testid="menu-playlist-item"]', { hasText: 'My Evening Queue' }).click();

        await menu.waitFor({ state: 'hidden' });
        expect(await dialog.isVisible()).toBe(true);
        expect(await page.evaluate(() => document.activeElement?.id)).toBe('np-add-to-playlist-btn');
        const okNotice = page.locator('[data-testid="playlist-action-ok"]');
        await okNotice.waitFor({ state: 'visible' });
        expect(fake.playlistMutations.at(-1)).toMatchObject({
          action: 'add',
          playlistId: 'playlist-ok',
          uris: ['spotify:track:track-1'],
        });
        await okNotice.getByRole('button', { name: 'Dismiss' }).click();

        // 6. Track change updates the target URI; create a new playlist from inside the sheet.
        await emitPlayerState(track2);
        expect(await page.textContent('#np-title')).toBe('Analog Drift');
        await addBtn.click();
        await menu.waitFor({ state: 'visible' });
        expect(await menu.textContent()).toContain('Analog Drift');

        // Opening "Neue Playlist…" and pressing Escape still returns focus to the '+' button.
        await menu.locator('[data-testid="menu-new-playlist-btn"]').click();
        await createDialog.waitFor({ state: 'visible' });
        await page.keyboard.press('Escape');
        await createDialog.waitFor({ state: 'hidden' });
        expect(await dialog.isVisible()).toBe(true);
        expect(await page.evaluate(() => document.activeElement?.id)).toBe('np-add-to-playlist-btn');

        // Create the playlist and verify Track 2's URI is added.
        await addBtn.click();
        await menu.locator('[data-testid="menu-new-playlist-btn"]').click();
        await createDialog.waitFor({ state: 'visible' });
        await page.fill('[data-testid="playlist-name-input"]', 'Vollbild Mix');
        await page.click('[data-testid="playlist-create-submit"]');

        await createDialog.waitFor({ state: 'hidden' });
        expect(await dialog.isVisible()).toBe(true);
        expect(await page.evaluate(() => document.activeElement?.id)).toBe('np-add-to-playlist-btn');
        await page.waitForFunction(
          () => document.querySelector('[data-testid="playlist-action-ok"]')?.textContent?.includes('Vollbild Mix'),
        );
        expect(fake.playlistMutations.slice(-2)).toMatchObject([
          { action: 'create', body: { name: 'Vollbild Mix', public: false } },
          { action: 'add', uris: ['spotify:track:track-2'] },
        ]);
        await okNotice.getByRole('button', { name: 'Dismiss' }).click();

        // 7. Episodes and missing tracks hide the '+' button.
        await emitPlayerState(audioEpisode);
        expect(await addBtn.isVisible()).toBe(false);

        await emitPlayerState(track1);
        await addBtn.waitFor({ state: 'visible' });

        await emitPlayerState(null);
        expect(await addBtn.isVisible()).toBe(false);

        // 8. Missing write scopes and 403 surface the same relogin notice visibly over the dialog.
        await emitPlayerState(track1);
        await addBtn.waitFor({ state: 'visible' });

        await page.evaluate(() => {
          const s = JSON.parse(localStorage.getItem('tonspur_session') || '{}');
          s.scope = 'streaming user-read-email playlist-read-private';
          localStorage.setItem('tonspur_session', JSON.stringify(s));
        });
        const mutationsBefore = fake.playlistMutations.length;
        await addBtn.click();
        const scopeNotice = page.locator('[data-testid="playlist-scope-notice"]');
        await scopeNotice.waitFor({ state: 'visible' });
        expect(await scopeNotice.textContent()).toContain('Für Playlist-Bearbeitung bitte neu anmelden');
        expect(await menu.isVisible()).toBe(false);
        expect(fake.playlistMutations).toHaveLength(mutationsBefore);
        await scopeNotice.getByRole('button', { name: 'Dismiss' }).click();

        await page.evaluate(() => {
          const s = JSON.parse(localStorage.getItem('tonspur_session') || '{}');
          s.scope = 'streaming playlist-read-private playlist-modify-private playlist-modify-public';
          localStorage.setItem('tonspur_session', JSON.stringify(s));
        });
        fake.forceNextPlaylistForbidden = true;
        await addBtn.click();
        await menu.locator('[data-testid="menu-playlist-item"]', { hasText: 'My Evening Queue' }).click();
        await scopeNotice.waitFor({ state: 'visible' });
        expect(await scopeNotice.textContent()).toContain('Für Playlist-Bearbeitung bitte neu anmelden');
      } finally {
        await context.close();
      }
    });
  }

  it('activates the SDK element on Play, auto-advances through playlist items in order after track end, and stops before filtered video episodes', async (ctx) => {
    if (!browser) {
      ctx.skip();
      return;
    }

    const context = await browser.newContext();
    const page = await context.newPage();
    try {
      await signIn(page);

      // Verify enableMediaSession is enabled on the SDK Player instance.
      const playerOpts = await page.evaluate(() => (window as any).__fakeSpotifySdkLog.playerOptions);
      expect(playerOpts?.enableMediaSession).toBe(true);

      // Open "My Evening Queue" ([track-1, track-2, ep-audio-1, (filtered) ep-video-1]).
      await page.click('#tab-library');
      await page.click('.subtab[data-lib="playlists"]');
      const plCard = page.locator('#library-results .card', { hasText: 'My Evening Queue' });
      await plCard.waitFor();
      await plCard.getByRole('button', { name: 'Open' }).click();
      await page.waitForSelector('#detail-content .list-row');

      // Start the first track in the playlist.
      const firstRow = page.locator('#detail-content .list-row', { hasText: 'Midnight Signal' });
      await firstRow.getByRole('button', { name: 'Play', exact: true }).click();
      await waitForCondition(() => fake.playRequests.length >= 1);

      expect(fake.playRequests[0]).toMatchObject({
        deviceId: 'fake-device-1',
        body: {
          context_uri: 'spotify:playlist:playlist-ok',
          offset: { uri: 'spotify:track:track-1' },
        },
      });
      // activateElement() must have been called inside the Play click gesture for iOS Safari.
      const activatesAfterPlay = await page.evaluate(() => (window as any).__fakeSpotifySdkLog.activates);
      expect(activatesAfterPlay).toBeGreaterThanOrEqual(1);

      // 1. Track 1 plays and then ends in a stalled paused@0 state while SDK knows next_tracks=[track-2].
      await page.evaluate(() => {
        const player = (window as any).__fakeSpotifyPlayer;
        const track1 = {
          id: 'track-1',
          uri: 'spotify:track:track-1',
          type: 'track',
          media_type: 'audio',
          name: 'Midnight Signal',
          artists: [{ name: 'The Oscillators' }],
          album: { name: 'Test Patterns', uri: 'spotify:album:album-1', images: [] },
        };
        const track2 = {
          id: 'track-2',
          uri: 'spotify:track:track-2',
          type: 'track',
          media_type: 'audio',
          name: 'Analog Drift',
          artists: [{ name: 'The Oscillators' }],
          album: { name: 'Test Patterns', uri: 'spotify:album:album-1', images: [] },
        };
        player.emit('player_state_changed', {
          paused: false,
          position: 210_000,
          duration: 215_000,
          context: { uri: 'spotify:playlist:playlist-ok' },
          track_window: { current_track: track1, next_tracks: [track2], previous_tracks: [] },
        });
        player.emit('player_state_changed', {
          paused: true,
          position: 0,
          duration: 215_000,
          context: { uri: 'spotify:playlist:playlist-ok' },
          track_window: { current_track: track1, next_tracks: [track2], previous_tracks: [track1] },
        });
      });

      await page.waitForFunction(() => (window as any).__fakeSpotifySdkLog.nexts >= 1, undefined, {
        timeout: 2000,
      });

      // 2. Track 2 plays and ends with empty next_tracks -> app falls back to PUT /me/player/play
      //    for the next allowed playlist item in order (ep-audio-1).
      await page.evaluate(() => {
        const player = (window as any).__fakeSpotifyPlayer;
        const track2 = {
          id: 'track-2',
          uri: 'spotify:track:track-2',
          type: 'track',
          media_type: 'audio',
          name: 'Analog Drift',
          artists: [{ name: 'The Oscillators' }],
          album: { name: 'Test Patterns', uri: 'spotify:album:album-1', images: [] },
        };
        player.emit('player_state_changed', {
          paused: false,
          position: 195_000,
          duration: 198_000,
          context: { uri: 'spotify:playlist:playlist-ok' },
          track_window: { current_track: track2, next_tracks: [], previous_tracks: [] },
        });
        player.emit('player_state_changed', {
          paused: true,
          position: 0,
          duration: 198_000,
          context: { uri: 'spotify:playlist:playlist-ok' },
          track_window: { current_track: track2, next_tracks: [], previous_tracks: [track2] },
        });
      });

      await waitForCondition(() => fake.playRequests.length >= 2);
      expect(fake.playRequests[1]).toMatchObject({
        deviceId: 'fake-device-1',
        body: {
          context_uri: 'spotify:playlist:playlist-ok',
          offset: { uri: 'spotify:episode:ep-audio-1' },
        },
      });

      // 3. Allowed audio episode finishes (only the filtered-out video episode remains in the playlist):
      //    must NOT advance further into the video episode.
      const nextsBeforeEpEnd = await page.evaluate(() => (window as any).__fakeSpotifySdkLog.nexts);
      await page.evaluate(() => {
        const player = (window as any).__fakeSpotifyPlayer;
        const epAudio = {
          id: 'ep-audio-1',
          uri: 'spotify:episode:ep-audio-1',
          type: 'episode',
          media_type: 'audio',
          name: 'Episode 1: Tape Hiss',
          artists: [],
          album: { name: 'Quiet Frequencies', images: [] },
        };
        player.emit('player_state_changed', {
          paused: false,
          position: 1_795_000,
          duration: 1_800_000,
          context: { uri: 'spotify:playlist:playlist-ok' },
          track_window: { current_track: epAudio, next_tracks: [], previous_tracks: [] },
        });
        player.emit('player_state_changed', {
          paused: true,
          position: 0,
          duration: 1_800_000,
          context: { uri: 'spotify:playlist:playlist-ok' },
          track_window: { current_track: epAudio, next_tracks: [], previous_tracks: [epAudio] },
        });
      });
      await page.waitForTimeout(500);
      expect(fake.playRequests).toHaveLength(2);
      expect(await page.evaluate(() => (window as any).__fakeSpotifySdkLog.nexts)).toBe(nextsBeforeEpEnd);
    } finally {
      await context.close();
    }
  });

  it('keeps the audio-only kill-switch active on playlist track transitions and surfaces autoplay_failed until resumed', async (ctx) => {
    if (!browser) {
      ctx.skip();
      return;
    }

    const context = await browser.newContext();
    const page = await context.newPage();
    try {
      await signIn(page);

      // Start playlist playback.
      await page.click('#tab-library');
      await page.click('.subtab[data-lib="playlists"]');
      const plCard = page.locator('#library-results .card', { hasText: 'My Evening Queue' });
      await plCard.waitFor();
      await plCard.getByRole('button', { name: 'Play', exact: true }).click();
      await waitForCondition(() => fake.playRequests.length >= 1);

      // Track 1 plays, then SDK transitions directly to a blocked video item.
      await page.evaluate(() => {
        const player = (window as any).__fakeSpotifyPlayer;
        const track1 = {
          id: 'track-1',
          uri: 'spotify:track:track-1',
          type: 'track',
          media_type: 'audio',
          name: 'Midnight Signal',
          artists: [{ name: 'The Oscillators' }],
          album: { name: 'Test Patterns', uri: 'spotify:album:album-1', images: [] },
        };
        const videoEp = {
          id: 'ep-video-1',
          uri: 'spotify:episode:ep-video-1',
          type: 'episode',
          media_type: 'video',
          name: 'Video Episode Hidden',
          artists: [],
          album: { name: 'Studio Cameras Live', images: [] },
        };
        player.emit('player_state_changed', {
          paused: false,
          position: 210_000,
          duration: 215_000,
          context: { uri: 'spotify:playlist:playlist-ok' },
          track_window: { current_track: track1, next_tracks: [videoEp], previous_tracks: [] },
        });
        player.emit('player_state_changed', {
          paused: false,
          position: 0,
          duration: 1_200_000,
          context: { uri: 'spotify:playlist:playlist-ok' },
          track_window: { current_track: videoEp, next_tracks: [], previous_tracks: [track1] },
        });
      });

      const blockedNotice = page.locator('[data-testid="video-blocked-notice"]');
      await blockedNotice.waitFor();
      expect(await page.textContent('#now-title')).toBe('Playback blocked');

      // Wait past auto-advance delay: must remain paused, never resume, never skip/play another track.
      await page.waitForTimeout(500);
      const logAfterBlock = await page.evaluate(() => (window as any).__fakeSpotifySdkLog);
      expect(logAfterBlock.pauses).toBeGreaterThanOrEqual(1);
      expect(logAfterBlock.resumes).toBe(0);
      expect(logAfterBlock.nexts).toBe(0);
      expect(fake.playRequests).toHaveLength(1);

      // Simulate user playing an allowed track again and hitting Safari autoplay_failed -> notice shown,
      // then dismissed automatically once playback resumes.
      await plCard.getByRole('button', { name: 'Play', exact: true }).click();
      await waitForCondition(() => fake.playRequests.length >= 2);
      await page.evaluate(() => {
        (window as any).__fakeSpotifyPlayer.emit('autoplay_failed', { message: 'Autoplay blocked' });
      });
      const autoplayNotice = page.locator('[data-testid="autoplay-blocked-notice"]');
      await autoplayNotice.waitFor();

      await page.evaluate(() => {
        (window as any).__fakeSpotifyPlayer.emit('player_state_changed', {
          paused: false,
          position: 1000,
          duration: 215_000,
          context: { uri: 'spotify:playlist:playlist-ok' },
          track_window: {
            current_track: {
              id: 'track-1',
              uri: 'spotify:track:track-1',
              type: 'track',
              media_type: 'audio',
              name: 'Midnight Signal',
              artists: [{ name: 'The Oscillators' }],
              album: { name: 'Test Patterns', uri: 'spotify:album:album-1', images: [] },
            },
            next_tracks: [],
            previous_tracks: [],
          },
        });
      });
      await autoplayNotice.waitFor({ state: 'detached' });
    } finally {
      await context.close();
    }
  });

  it('survives PWA restart (fresh tab with empty sessionStorage) and refreshes on visibility/pageshow', async (ctx) => {
    if (!browser) {
      ctx.skip();
      return;
    }

    const context = await browser.newContext();
    const page1 = await context.newPage();
    try {
      await signIn(page1);

      const stored = await page1.evaluate(() => ({
        local: localStorage.getItem('tonspur_session'),
        session: sessionStorage.getItem('tonspur_session'),
      }));
      expect(stored.local).toBeTruthy();
      expect(stored.session).toBeNull();

      // Close the page and open a brand-new page in the same context (simulates iOS terminating
      // the PWA and relaunching it: sessionStorage is empty, localStorage survives).
      await page1.close();
      const page2 = await context.newPage();
      await page2.goto(web.baseUrl);
      await page2.waitForSelector('#app-view:not([hidden])');
      expect(await page2.textContent('#user-name')).toBe('Test Listener');
      expect(await page2.evaluate(() => sessionStorage.length)).toBe(0);

      // Simulate returning to the PWA with a soon-to-expire token: pageshow proactively refreshes.
      await page2.evaluate(() => {
        const s = JSON.parse(localStorage.getItem('tonspur_session') || '{}');
        s.expiresAt = Date.now() + 60_000;
        localStorage.setItem('tonspur_session', JSON.stringify(s));
        window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
      });
      await waitForCondition(() => fake.refreshCount >= 1);
      expect(fake.refreshCount).toBe(1);
    } finally {
      await context.close();
    }
  });

  it('keeps the session on transient refresh failures (network error, 503) and clears it only on invalid_grant', async (ctx) => {
    if (!browser) {
      ctx.skip();
      return;
    }

    const context = await browser.newContext();
    const page = await context.newPage();
    try {
      await signIn(page);

      const expireToken = () =>
        page.evaluate(() => {
          const s = JSON.parse(localStorage.getItem('tonspur_session') || '{}');
          s.expiresAt = Date.now() - 5_000;
          localStorage.setItem('tonspur_session', JSON.stringify(s));
        });

      // 1. Network error during token refresh must keep the session and stay signed in.
      await expireToken();
      let abortNextToken = true;
      await page.route('**/accounts/api/token', (route: any) => {
        if (abortNextToken) {
          abortNextToken = false;
          return route.abort('failed');
        }
        return route.continue();
      });

      await page.fill('#search-input', 'Midnight');
      await page.click('#search-btn');
      await page.waitForSelector('#notices .notice');
      expect(await page.isVisible('#app-view')).toBe(true);
      expect(await page.isVisible('#auth-view')).toBe(false);
      expect(await page.evaluate(() => localStorage.getItem('tonspur_session'))).toBeTruthy();

      // 2. Transient 503 during token refresh must also keep the session.
      fake.nextRefreshFailure = { status: 503, body: { error: 'temporarily_unavailable' } };
      await page.click('#search-btn');
      await page.waitForSelector('#notices .notice');
      expect(await page.isVisible('#app-view')).toBe(true);
      expect(await page.evaluate(() => localStorage.getItem('tonspur_session'))).toBeTruthy();

      // 3. Once Spotify recovers, retrying succeeds with the preserved refresh token.
      await page.click('#search-btn');
      await page.waitForSelector('#search-results .result-group');
      expect(fake.refreshCount).toBe(1);

      // 4. Genuine invalid_grant clears the session and returns to the sign-in screen.
      await expireToken();
      fake.nextRefreshFailure = 'invalid_grant';
      await page.click('#search-btn');
      await page.waitForSelector('#auth-view:not([hidden])');
      await page.waitForSelector('[data-testid="auth-error"]');
      expect(await page.evaluate(() => localStorage.getItem('tonspur_session'))).toBeNull();
    } finally {
      await context.close();
    }
  });

  it('opens playlists and albums via cover click, title click, and keyboard in Search and Library without affecting Play buttons', async (ctx) => {
    if (!browser) {
      ctx.skip();
      return;
    }

    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    try {
      await signIn(page);

      // 1. Search view: Playlist card cover click, title click, keyboard Enter, and Play isolation.
      await page.fill('#search-input', 'test');
      await page.click('#search-btn');
      await page.waitForSelector('#search-results .card');

      const searchPlaylistCard = page.locator('#search-results .card', { hasText: 'My Evening Queue' });
      const searchAlbumCard = page.locator('#search-results .card', { hasText: 'Test Patterns' });

      // Clicking Play on a playlist card only starts playback and keeps detail closed.
      await searchPlaylistCard.getByRole('button', { name: 'Play', exact: true }).click();
      await waitForCondition(() => fake.playRequests.length >= 1);
      expect(fake.playRequests.at(-1)?.body).toEqual({ context_uri: 'spotify:playlist:playlist-ok' });
      expect(await page.isVisible('#detail-section')).toBe(false);

      // Clicking the playlist cover opens playlist detail.
      await searchPlaylistCard.locator('.card-art').click();
      await page.waitForSelector('#detail-content .list-row');
      expect(await page.textContent('#detail-title')).toBe('My Evening Queue');
      expect(await page.textContent('#detail-content')).not.toContain('Video Episode Hidden');

      // Back -> clicking the playlist title also opens detail.
      await page.click('#detail-back-btn');
      await page.waitForSelector('#search-section:not([hidden])');
      await searchPlaylistCard.locator('.card-title').click();
      await page.waitForSelector('#detail-content .list-row');
      expect(await page.textContent('#detail-title')).toBe('My Evening Queue');

      // Back -> keyboard Enter on the card open trigger opens playlist detail.
      await page.click('#detail-back-btn');
      await searchPlaylistCard.locator('.card-open-trigger').focus();
      await page.keyboard.press('Enter');
      await page.waitForSelector('#detail-content .list-row');
      expect(await page.textContent('#detail-title')).toBe('My Evening Queue');

      // Back -> Album card in Search: Play stays on search, cover click opens album detail.
      await page.click('#detail-back-btn');
      await searchAlbumCard.getByRole('button', { name: 'Play', exact: true }).click();
      await waitForCondition(() => fake.playRequests.length >= 2);
      expect(fake.playRequests.at(-1)?.body).toEqual({ context_uri: 'spotify:album:album-1' });
      expect(await page.isVisible('#detail-section')).toBe(false);

      await searchAlbumCard.locator('.card-art').click();
      await page.waitForSelector('#detail-content .list-row');
      expect(await page.textContent('#detail-title')).toBe('Test Patterns');

      // 2. Library view: Playlists (cover click, Space key, Play isolation).
      await page.click('#tab-library');
      await page.click('.subtab[data-lib="playlists"]');
      const libPlaylistCard = page.locator('#library-results .card', { hasText: 'My Evening Queue' });
      await libPlaylistCard.waitFor();

      await libPlaylistCard.getByRole('button', { name: 'Play', exact: true }).click();
      await waitForCondition(() => fake.playRequests.length >= 3);
      expect(await page.isVisible('#detail-section')).toBe(false);

      await libPlaylistCard.locator('.card-art').click();
      await page.waitForSelector('#detail-content .list-row');
      expect(await page.textContent('#detail-title')).toBe('My Evening Queue');

      await page.click('#detail-back-btn');
      await libPlaylistCard.locator('.card-open-trigger').focus();
      await page.keyboard.press('Space');
      await page.waitForSelector('#detail-content .list-row');
      expect(await page.textContent('#detail-title')).toBe('My Evening Queue');

      // 3. Library view: Albums (cover click, Enter key, Play isolation).
      await page.click('#detail-back-btn');
      await page.click('.subtab[data-lib="albums"]');
      const libAlbumCard = page.locator('#library-results .card', { hasText: 'Test Patterns' });
      await libAlbumCard.waitFor();

      await libAlbumCard.getByRole('button', { name: 'Play', exact: true }).click();
      await waitForCondition(() => fake.playRequests.length >= 4);
      expect(await page.isVisible('#detail-section')).toBe(false);

      await libAlbumCard.locator('.card-art').click();
      await page.waitForSelector('#detail-content .list-row');
      expect(await page.textContent('#detail-title')).toBe('Test Patterns');

      await page.click('#detail-back-btn');
      await libAlbumCard.locator('.card-open-trigger').focus();
      await page.keyboard.press('Enter');
      await page.waitForSelector('#detail-content .list-row');
      expect(await page.textContent('#detail-title')).toBe('Test Patterns');
    } finally {
      await context.close();
    }
  });

  it('keeps time and progress advancing after seeking in mini-player and fullscreen even without follow-up SDK events, preserves post-seek auto-advance, and stays paused when seeking while paused', async (ctx) => {
    if (!browser) {
      ctx.skip();
      return;
    }

    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    try {
      await signIn(page);

      const track1 = {
        id: 'track-1',
        uri: 'spotify:track:track-1',
        type: 'track',
        media_type: 'audio',
        name: 'Midnight Signal',
        artists: [{ name: 'The Oscillators' }],
        album: { name: 'Test Patterns', uri: 'spotify:album:album-1', images: [] },
      };
      const track2 = {
        id: 'track-2',
        uri: 'spotify:track:track-2',
        type: 'track',
        media_type: 'audio',
        name: 'Analog Drift',
        artists: [{ name: 'The Oscillators' }],
        album: { name: 'Test Patterns', uri: 'spotify:album:album-1', images: [] },
      };

      const emitState = (opts: {
        paused: boolean;
        position: number;
        duration?: number;
        previousTracks?: unknown[];
      }) =>
        page.evaluate(
          ({ o, t1, t2 }) => {
            (window as any).__fakeSpotifyPlayer.emit('player_state_changed', {
              paused: o.paused,
              position: o.position,
              duration: o.duration ?? 215_000,
              context: { uri: 'spotify:playlist:playlist-ok' },
              track_window: {
                current_track: t1,
                next_tracks: [t2],
                previous_tracks: o.previousTracks ?? [],
              },
            });
          },
          { o: opts, t1: track1, t2: track2 },
        );

      // Start playing Track 1 at 0:10.
      await emitState({ paused: false, position: 10_000 });
      expect(await page.textContent('#time-pos')).toBe('0:10');

      // 1. Seek via mini-player slider (#seek-slider) to 2:00 (120_000ms) with pointerdown -> input -> pointerup -> change.
      //    Fake-SDK intentionally emits NO player_state_changed after seek().
      await page.evaluate(() => {
        const slider = document.querySelector('#seek-slider') as HTMLInputElement;
        slider.dispatchEvent(new Event('pointerdown', { bubbles: true }));
        slider.value = '120000';
        slider.dispatchEvent(new Event('input', { bubbles: true }));
        slider.dispatchEvent(new Event('pointerup', { bubbles: true }));
        slider.dispatchEvent(new Event('change', { bubbles: true }));
      });

      const seeksAfterMini = await page.evaluate(() => (window as any).__fakeSpotifySdkLog.seeks);
      expect(seeksAfterMini).toEqual([120_000]);
      expect(await page.textContent('#time-pos')).toBe('2:00');
      expect(await page.textContent('#np-time-pos')).toBe('2:00');
      expect(await page.inputValue('#np-seek-slider')).toBe('120000');

      // Progress must keep ticking forward on both sliders and time displays without any SDK event.
      await page.waitForFunction(
        () => {
          const miniTime = document.querySelector('#time-pos')?.textContent || '';
          const npTime = document.querySelector('#np-time-pos')?.textContent || '';
          const miniVal = Number((document.querySelector('#seek-slider') as HTMLInputElement)?.value || 0);
          const npVal = Number((document.querySelector('#np-seek-slider') as HTMLInputElement)?.value || 0);
          return miniTime !== '2:00' && npTime === miniTime && miniVal >= 121_000 && npVal >= 121_000;
        },
        undefined,
        { timeout: 3000 },
      );

      // 2. Open fullscreen view and seek via #np-seek-slider simulating iOS Safari release WITHOUT a 'change' event.
      await page.click('#now-playing-trigger');
      await page.locator('#now-playing-dialog').waitFor({ state: 'visible' });

      await page.evaluate(() => {
        const slider = document.querySelector('#np-seek-slider') as HTMLInputElement;
        slider.dispatchEvent(new Event('touchstart', { bubbles: true }));
        slider.value = '150000';
        slider.dispatchEvent(new Event('input', { bubbles: true }));
        slider.dispatchEvent(new Event('touchend', { bubbles: true }));
        // Deliberately do NOT dispatch 'change' to verify iOS Safari resilience.
      });

      const seeksAfterNp = await page.evaluate(() => (window as any).__fakeSpotifySdkLog.seeks);
      expect(seeksAfterNp).toEqual([120_000, 150_000]);
      expect(await page.textContent('#np-time-pos')).toBe('2:30');
      expect(await page.textContent('#time-pos')).toBe('2:30');
      expect(await page.inputValue('#seek-slider')).toBe('150000');

      await page.waitForFunction(
        () => {
          const npTime = document.querySelector('#np-time-pos')?.textContent || '';
          const miniTime = document.querySelector('#time-pos')?.textContent || '';
          const npVal = Number((document.querySelector('#np-seek-slider') as HTMLInputElement)?.value || 0);
          const miniVal = Number((document.querySelector('#seek-slider') as HTMLInputElement)?.value || 0);
          return npTime !== '2:30' && miniTime === npTime && npVal >= 151_000 && miniVal >= 151_000;
        },
        undefined,
        { timeout: 3000 },
      );

      // 3. Interrupted scrub (pointerdown -> pointercancel without pointerup/change) must NOT freeze progress.
      const posBeforeCancel = Number(await page.inputValue('#np-seek-slider'));
      await page.evaluate(() => {
        const slider = document.querySelector('#np-seek-slider') as HTMLInputElement;
        slider.dispatchEvent(new Event('pointerdown', { bubbles: true }));
        slider.dispatchEvent(new Event('pointercancel', { bubbles: true }));
      });
      await page.waitForFunction(
        (prev) => Number((document.querySelector('#np-seek-slider') as HTMLInputElement)?.value || 0) > prev + 400,
        posBeforeCancel,
        { timeout: 2500 },
      );

      // 4. Seek shortly before end (210_000ms) with NO intermediate SDK event, then track finishes -> auto-advance works.
      await page.evaluate(() => {
        const slider = document.querySelector('#np-seek-slider') as HTMLInputElement;
        slider.value = '210000';
        slider.dispatchEvent(new Event('input', { bubbles: true }));
        slider.dispatchEvent(new Event('change', { bubbles: true }));
      });
      await emitState({ paused: true, position: 0, previousTracks: [track1] });
      await page.waitForFunction(() => (window as any).__fakeSpotifySdkLog.nexts >= 1, undefined, {
        timeout: 2000,
      });

      // 5. Seek while paused: updates position on both sliders, starts nothing, and does NOT tick forward.
      await emitState({ paused: true, position: 30_000 });
      const logBeforePausedSeek = await page.evaluate(() => ({
        resumes: (window as any).__fakeSpotifySdkLog.resumes,
        toggles: (window as any).__fakeSpotifySdkLog.toggles,
        nexts: (window as any).__fakeSpotifySdkLog.nexts,
      }));
      await page.evaluate(() => {
        const slider = document.querySelector('#np-seek-slider') as HTMLInputElement;
        slider.value = '90000';
        slider.dispatchEvent(new Event('input', { bubbles: true }));
        slider.dispatchEvent(new Event('change', { bubbles: true }));
      });
      expect(await page.textContent('#np-time-pos')).toBe('1:30');
      expect(await page.textContent('#time-pos')).toBe('1:30');

      await page.waitForTimeout(1200);
      expect(await page.textContent('#np-time-pos')).toBe('1:30');
      expect(await page.textContent('#time-pos')).toBe('1:30');
      expect(await page.inputValue('#np-seek-slider')).toBe('90000');
      expect(await page.inputValue('#seek-slider')).toBe('90000');

      const logAfterPausedSeek = await page.evaluate(() => ({
        resumes: (window as any).__fakeSpotifySdkLog.resumes,
        toggles: (window as any).__fakeSpotifySdkLog.toggles,
        nexts: (window as any).__fakeSpotifySdkLog.nexts,
      }));
      expect(logAfterPausedSeek).toEqual(logBeforePausedSeek);
    } finally {
      await context.close();
    }
  });

  it('recovers from 404 Device not found when device disappears without not_ready (Play + auto-advance), cleans up old player, and retries exactly once on persistent 404', async (ctx) => {
    if (!browser) {
      ctx.skip();
      return;
    }

    const context = await browser.newContext();
    const page = await context.newPage();
    try {
      await signIn(page);

      // Open "My Evening Queue" playlist to test Play recovery + auto-advance recovery.
      await page.click('#tab-library');
      await page.click('.subtab[data-lib="playlists"]');
      const plCard = page.locator('#library-results .card', { hasText: 'My Evening Queue' });
      await plCard.waitFor();
      await plCard.getByRole('button', { name: 'Open' }).click();
      await page.waitForSelector('#detail-content .list-row');

      // 1. Device fake-device-1 silently disappears at Spotify WITHOUT any 'not_ready' event!
      fake.expiredDeviceIds.add('fake-device-1');
      const firstRow = page.locator('#detail-content .list-row', { hasText: 'Midnight Signal' });
      await firstRow.getByRole('button', { name: 'Play', exact: true }).click();

      // Should hit 404 on fake-device-1, reconnect to fake-device-2, transfer, and retry Play once -> success!
      await waitForCondition(() => fake.playRequests.length >= 2);
      expect(fake.playRequests.map((r) => r.deviceId)).toEqual(['fake-device-1', 'fake-device-2']);
      expect(fake.transferRequests.map((r) => r.device_ids)).toEqual([['fake-device-1'], ['fake-device-2']]);
      expect(await page.textContent('#device-status')).toContain('Player ready');
      expect(await page.locator('#notices .notice').count()).toBe(0);

      // Old player instance must be disconnected with zero lingering listeners.
      const sdkStats = await page.evaluate(() => ({
        playersCount: (window as any).__fakeSpotifyPlayers.length,
        oldDisconnected: (window as any).__fakeSpotifyPlayers[0].disconnected,
        oldListeners: (window as any).__fakeSpotifyPlayers[0].listenerCount(),
        newDeviceId: (window as any).__fakeSpotifyPlayer.deviceId,
      }));
      expect(sdkStats).toEqual({
        playersCount: 2,
        oldDisconnected: true,
        oldListeners: 0,
        newDeviceId: 'fake-device-2',
      });

      // 2. Auto-advance also recovers if fake-device-2 disappears silently before track end.
      fake.expiredDeviceIds.add('fake-device-2');
      await page.evaluate(() => {
        const player = (window as any).__fakeSpotifyPlayer;
        const track1 = {
          id: 'track-1',
          uri: 'spotify:track:track-1',
          type: 'track',
          media_type: 'audio',
          name: 'Midnight Signal',
          artists: [{ name: 'The Oscillators' }],
          album: { name: 'Test Patterns', uri: 'spotify:album:album-1', images: [] },
        };
        player.emit('player_state_changed', {
          paused: false,
          position: 210_000,
          duration: 215_000,
          context: { uri: 'spotify:playlist:playlist-ok' },
          track_window: { current_track: track1, next_tracks: [], previous_tracks: [] },
        });
        player.emit('player_state_changed', {
          paused: true,
          position: 0,
          duration: 215_000,
          context: { uri: 'spotify:playlist:playlist-ok' },
          track_window: { current_track: track1, next_tracks: [], previous_tracks: [track1] },
        });
      });

      await waitForCondition(() => fake.playRequests.length >= 4);
      expect(fake.playRequests.slice(2).map((r) => r.deviceId)).toEqual(['fake-device-2', 'fake-device-3']);
      expect(fake.playRequests[3].body).toEqual({
        context_uri: 'spotify:playlist:playlist-ok',
        offset: { uri: 'spotify:track:track-2' },
      });

      // 3. Persistent 404: Play -> 404 -> exactly one reconnect & one retry -> clean error notice!
      fake.alwaysDeviceNotFound = true;
      const playCountBefore = fake.playRequests.length;
      const connectsBefore = await page.evaluate(() => (window as any).__fakeSpotifySdkLog.connects);

      await firstRow.getByRole('button', { name: 'Play', exact: true }).click();
      await page.waitForSelector('#notices .notice');
      await page.waitForTimeout(200);

      expect(fake.playRequests.slice(playCountBefore).map((r) => r.deviceId)).toEqual([
        'fake-device-3',
        'fake-device-4',
      ]);
      const connectsAfter = await page.evaluate(() => (window as any).__fakeSpotifySdkLog.connects);
      expect(connectsAfter).toBe(connectsBefore + 1);
      expect(await page.textContent('#notices .notice')).toMatch(/404.*Device not found/i);
    } finally {
      await context.close();
    }
  });

  it('proactively rebuilds stale connection on visibilitychange/pageshow without hijacking another active device or interrupting active playback', async (ctx) => {
    if (!browser) {
      ctx.skip();
      return;
    }

    const context = await browser.newContext();
    const page = await context.newPage();
    try {
      await signIn(page);
      expect(fake.transferRequests).toHaveLength(1);

      // 1. Active local playback running: returning via visibilitychange/pageshow must NOT reconnect!
      await page.evaluate(() => {
        (window as any).__fakeSpotifyPlayer.emit('player_state_changed', {
          paused: false,
          position: 30_000,
          duration: 215_000,
          track_window: {
            current_track: {
              id: 'track-1',
              uri: 'spotify:track:track-1',
              type: 'track',
              media_type: 'audio',
              name: 'Midnight Signal',
              artists: [{ name: 'The Oscillators' }],
              album: { name: 'Test Patterns', uri: 'spotify:album:album-1', images: [] },
            },
            next_tracks: [],
            previous_tracks: [],
          },
        });
      });
      fake.expiredDeviceIds.add('fake-device-1');
      await page.evaluate(() => {
        document.dispatchEvent(new Event('visibilitychange'));
        window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
      });
      await page.waitForTimeout(150);
      expect(await page.evaluate(() => (window as any).__fakeSpotifyPlayers.length)).toBe(1);
      expect(fake.transferRequests).toHaveLength(1);

      // 2. Local playback is paused, our device vanished, and ANOTHER device (living room speaker) is active:
      //    visibilitychange/pageshow rebuilds silently to fake-device-2 WITHOUT calling transferPlayback!
      fake.externalActiveDevice = { id: 'sonos-living-room', name: 'Living Room', is_active: true };
      await page.evaluate(() => {
        (window as any).__fakeSpotifyPlayer.emit('player_state_changed', {
          paused: true,
          position: 30_000,
          duration: 215_000,
          track_window: {
            current_track: {
              id: 'track-1',
              uri: 'spotify:track:track-1',
              type: 'track',
              media_type: 'audio',
              name: 'Midnight Signal',
              artists: [{ name: 'The Oscillators' }],
              album: { name: 'Test Patterns', uri: 'spotify:album:album-1', images: [] },
            },
            next_tracks: [],
            previous_tracks: [],
          },
        });
        document.dispatchEvent(new Event('visibilitychange'));
        window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
      });

      await page.waitForFunction(
        () => (window as any).__fakeSpotifyPlayer?.deviceId === 'fake-device-2',
        undefined,
        { timeout: 2000 },
      );
      await page.waitForTimeout(150);
      expect(await page.evaluate(() => (window as any).__fakeSpotifyPlayers.length)).toBe(2);
      // Still ONLY the initial sign-in transfer: never hijacked the active Sonos speaker!
      expect(fake.transferRequests).toHaveLength(1);
    } finally {
      await context.close();
    }
  });

  it('handles iOS Safari autoplay block after reconnect with "Nochmal auf Play tippen", activates the new player on next tap, keeps mini/fullscreen transport buttons working after rebuild, and keeps video kill-switch intact', async (ctx) => {
    if (!browser) {
      ctx.skip();
      return;
    }

    const context = await browser.newContext();
    const page = await context.newPage();
    try {
      await signIn(page);

      // Open playlist and start track 1, emit active state so mini-player has track + queue context.
      await page.click('#tab-library');
      await page.click('.subtab[data-lib="playlists"]');
      const plCard = page.locator('#library-results .card', { hasText: 'My Evening Queue' });
      await plCard.waitFor();
      await plCard.getByRole('button', { name: 'Open' }).click();
      await page.waitForSelector('#detail-content .list-row');

      // Expire device 1 silently, click Play -> triggers 404 -> reconnects to fake-device-2 -> retries Play.
      fake.expiredDeviceIds.add('fake-device-1');
      const firstRow = page.locator('#detail-content .list-row', { hasText: 'Midnight Signal' });
      await firstRow.getByRole('button', { name: 'Play', exact: true }).click();
      await waitForCondition(() => fake.playRequests.length >= 2);
      expect(fake.playRequests[1].deviceId).toBe('fake-device-2');

      // Simulate iOS Safari blocking autoplay on the newly created player after async 404 retry.
      await page.evaluate(() => {
        (window as any).__fakeSpotifyPlayer.emit('autoplay_failed', { message: 'Autoplay blocked' });
      });

      const autoplayNotice = page.locator('[data-testid="autoplay-blocked-notice"]');
      await autoplayNotice.waitFor();
      expect(await autoplayNotice.textContent()).toContain('Nochmal auf Play tippen');

      // Next tap on mini-player Play button activates the NEW player synchronously and replays on fake-device-2!
      const activatesOnNewBefore = await page.evaluate(() => (window as any).__fakeSpotifyPlayer.activated);
      expect(activatesOnNewBefore).toBe(false);

      await page.click('#play-pause-btn');
      await waitForCondition(() => fake.playRequests.length >= 3);
      expect(fake.playRequests[2]).toMatchObject({
        deviceId: 'fake-device-2',
        body: {
          context_uri: 'spotify:playlist:playlist-ok',
          offset: { uri: 'spotify:track:track-1' },
        },
      });
      expect(await page.evaluate(() => (window as any).__fakeSpotifyPlayer.activated)).toBe(true);
      await autoplayNotice.waitFor({ state: 'detached' });

      // Mini-player Next and Prev buttons after rebuild (even with no live SDK state yet) must drive playback,
      // not silently run into the void.
      await page.click('#next-btn');
      await waitForCondition(() => fake.playRequests.length >= 4);
      expect(fake.playRequests[3]).toMatchObject({
        deviceId: 'fake-device-2',
        body: {
          context_uri: 'spotify:playlist:playlist-ok',
          offset: { uri: 'spotify:track:track-2' },
        },
      });

      // Open fullscreen Now Playing and verify fullscreen Prev button also works after rebuild.
      await page.click('#now-playing-trigger');
      await page.locator('#now-playing-dialog').waitFor({ state: 'visible' });
      await page.click('#np-prev-btn');
      await waitForCondition(() => fake.playRequests.length >= 5);
      expect(fake.playRequests[4]).toMatchObject({
        deviceId: 'fake-device-2',
        body: {
          context_uri: 'spotify:playlist:playlist-ok',
          offset: { uri: 'spotify:track:track-1' },
          position_ms: 0,
        },
      });

      // Audio-only kill-switch must remain active on the rebuilt player instance.
      await page.evaluate(() => {
        (window as any).__fakeSpotifyPlayer.emit('player_state_changed', {
          paused: false,
          position: 500,
          duration: 600_000,
          track_window: {
            current_track: {
              id: 'ep-video-rebuilt',
              uri: 'spotify:episode:ep-video-rebuilt',
              type: 'episode',
              media_type: 'video',
              name: 'Blocked After Reconnect',
              artists: [],
              album: { name: 'Video Show', images: [] },
            },
          },
        });
      });
      const blockedNotice = page.locator('[data-testid="video-blocked-notice"]');
      await blockedNotice.waitFor();
      expect(await page.evaluate(() => (window as any).__fakeSpotifySdkLog.pauses)).toBeGreaterThanOrEqual(1);
    } finally {
      await context.close();
    }
  });

  it('restores last played track after app restart with Fake-SDK having no loaded track, plays from mini-player and fullscreen in context at last position without autoplay, auto-advances, and clears on sign out', async (ctx) => {
    if (!browser) {
      ctx.skip();
      return;
    }

    const context = await browser.newContext();
    const page = await context.newPage();
    try {
      await signIn(page);

      // 1. Open "My Evening Queue" playlist and play Track 1, then emit active SDK playback at 1:15.
      await page.click('#tab-library');
      await page.click('.subtab[data-lib="playlists"]');
      const plCard = page.locator('#library-results .card', { hasText: 'My Evening Queue' });
      await plCard.waitFor();
      await plCard.getByRole('button', { name: 'Open' }).click();
      await page.waitForSelector('#detail-content .list-row');
      const firstRow = page.locator('#detail-content .list-row', { hasText: 'Midnight Signal' });
      await firstRow.getByRole('button', { name: 'Play', exact: true }).click();
      await waitForCondition(() => fake.playRequests.length >= 1);

      await page.evaluate((baseUrl) => {
        (window as any).__fakeSpotifyPlayer.emit('player_state_changed', {
          paused: false,
          position: 75_000,
          duration: 215_000,
          context: { uri: 'spotify:playlist:playlist-ok' },
          track_window: {
            current_track: {
              id: 'track-1',
              uri: 'spotify:track:track-1',
              type: 'track',
              media_type: 'audio',
              name: 'Midnight Signal',
              duration_ms: 215_000,
              artists: [{ name: 'The Oscillators' }],
              album: {
                name: 'Test Patterns',
                uri: 'spotify:album:album-1',
                images: [{ url: `${baseUrl}/art/album-1-640.svg`, width: 640, height: 640 }],
              },
            },
            next_tracks: [],
            previous_tracks: [],
          },
        });
      }, fake.baseUrl);
      expect(await page.textContent('#now-title')).toBe('Midnight Signal');

      // Pause/seek to 1:23 (83_000ms) so exact position is persisted before restart.
      await page.evaluate(() => {
        const slider = document.querySelector('#seek-slider') as HTMLInputElement;
        slider.value = '83000';
        slider.dispatchEvent(new Event('input', { bubbles: true }));
        slider.dispatchEvent(new Event('change', { bubbles: true }));
      });
      expect(await page.textContent('#time-pos')).toBe('1:23');

      // 2. Restart the app (full page reload -> new Fake-SDK player with NO loaded track!).
      const playCountBeforeReload = fake.playRequests.length;
      const transferCountBeforeReload = fake.transferRequests.length;
      await page.reload();
      await page.waitForSelector('#app-view:not([hidden])');
      await page.waitForFunction(
        () => document.querySelector('#device-status')?.textContent?.includes('Player ready'),
      );
      await waitForCondition(() => fake.transferRequests.length >= transferCountBeforeReload + 1);

      // Must NOT auto-play on startup, and Fake-SDK has no loaded track (_state === null).
      await page.waitForTimeout(150);
      expect(fake.playRequests).toHaveLength(playCountBeforeReload);
      expect(fake.transferRequests.at(-1)).toMatchObject({ device_ids: ['fake-device-1'], play: false });
      expect(await page.evaluate(() => (window as any).__fakeSpotifyPlayer.getCurrentState())).toBeNull();

      // Even if the SDK emits player_state_changed(null) on cold boot, restored track stays visible.
      await page.evaluate(() => {
        (window as any).__fakeSpotifyPlayer.emit('player_state_changed', null);
      });

      // Last played track is displayed (paused) in both mini-player and fullscreen Now Playing.
      expect(await page.textContent('#now-title')).toBe('Midnight Signal');
      expect(await page.textContent('#now-subtitle')).toBe('The Oscillators');
      expect(await page.textContent('#now-album')).toBe('Test Patterns');
      expect(await page.textContent('#time-pos')).toBe('1:23');
      expect(await page.textContent('#time-dur')).toBe('3:35');
      expect(await page.getAttribute('#play-pause-btn', 'aria-label')).toBe('Play');
      expect(await page.textContent('#np-title')).toBe('Midnight Signal');
      expect(await page.textContent('#np-time-pos')).toBe('1:23');
      expect(await page.getAttribute('#np-play-pause-btn', 'aria-label')).toBe('Play');

      // 3. Tap Play in mini-player -> synchronously activates SDK and calls PUT /me/player/play on own device_id!
      //    Note: pagehide persists the live clock position right as the page unloads (>= 83_000ms).
      await page.click('#play-pause-btn');
      await waitForCondition(() => fake.playRequests.length >= playCountBeforeReload + 1);
      const miniResumeReq = fake.playRequests.at(-1)!;
      expect(miniResumeReq).toMatchObject({
        deviceId: 'fake-device-1',
        body: {
          context_uri: 'spotify:playlist:playlist-ok',
          offset: { uri: 'spotify:track:track-1' },
        },
      });
      const resumedPos = Number(miniResumeReq.body.position_ms);
      expect(resumedPos).toBeGreaterThanOrEqual(83_000);
      expect(resumedPos).toBeLessThan(85_000);
      const sdkAfterMiniPlay = await page.evaluate(() => ({
        activated: (window as any).__fakeSpotifyPlayer.activated,
        activates: (window as any).__fakeSpotifySdkLog.activates,
      }));
      expect(sdkAfterMiniPlay.activated).toBe(true);
      expect(sdkAfterMiniPlay.activates).toBeGreaterThanOrEqual(1);

      // 4. Restart again and tap Play from fullscreen Now Playing (#np-play-pause-btn).
      const playCountBeforeReload2 = fake.playRequests.length;
      await page.reload();
      await page.waitForSelector('#app-view:not([hidden])');
      await page.waitForFunction(
        () => document.querySelector('#device-status')?.textContent?.includes('Player ready'),
      );
      expect(fake.playRequests).toHaveLength(playCountBeforeReload2);

      await page.click('#now-playing-trigger');
      await page.locator('#now-playing-dialog').waitFor({ state: 'visible' });
      await page.click('#np-play-pause-btn');
      await waitForCondition(() => fake.playRequests.length >= playCountBeforeReload2 + 1);
      expect(fake.playRequests.at(-1)).toMatchObject({
        deviceId: 'fake-device-1',
        body: {
          context_uri: 'spotify:playlist:playlist-ok',
          offset: { uri: 'spotify:track:track-1' },
          position_ms: resumedPos,
        },
      });
      expect(await page.evaluate(() => (window as any).__fakeSpotifyPlayer.activated)).toBe(true);

      // 5. After resumed track finishes, the restored playlist queue auto-advances to Track 2.
      const playCountBeforeEnd = fake.playRequests.length;
      await page.evaluate(() => {
        const player = (window as any).__fakeSpotifyPlayer;
        const track1 = {
          id: 'track-1',
          uri: 'spotify:track:track-1',
          type: 'track',
          media_type: 'audio',
          name: 'Midnight Signal',
          duration_ms: 215_000,
          artists: [{ name: 'The Oscillators' }],
          album: { name: 'Test Patterns', uri: 'spotify:album:album-1', images: [] },
        };
        player.emit('player_state_changed', {
          paused: false,
          position: 210_000,
          duration: 215_000,
          context: { uri: 'spotify:playlist:playlist-ok' },
          track_window: { current_track: track1, next_tracks: [], previous_tracks: [] },
        });
        player.emit('player_state_changed', {
          paused: true,
          position: 0,
          duration: 215_000,
          context: { uri: 'spotify:playlist:playlist-ok' },
          track_window: { current_track: track1, next_tracks: [], previous_tracks: [track1] },
        });
      });
      await waitForCondition(() => fake.playRequests.length >= playCountBeforeEnd + 1);
      expect(fake.playRequests.at(-1)).toMatchObject({
        deviceId: 'fake-device-1',
        body: {
          context_uri: 'spotify:playlist:playlist-ok',
          offset: { uri: 'spotify:track:track-2' },
        },
      });

      // 6. Cold-transferred paused state on restart (SDK pushes paused state on an unactivated player):
      //    Play must still activate synchronously and explicitly call PUT /me/player/play on own device_id.
      await page.click('#np-close-btn');
      await page.reload();
      await page.waitForSelector('#app-view:not([hidden])');
      await page.waitForFunction(
        () => document.querySelector('#device-status')?.textContent?.includes('Player ready'),
      );
      const playCountBeforeColdTransfer = fake.playRequests.length;
      await page.evaluate(() => {
        (window as any).__fakeSpotifyPlayer.emit('player_state_changed', {
          paused: true,
          position: 42_000,
          duration: 215_000,
          context: { uri: 'spotify:playlist:playlist-ok' },
          track_window: {
            current_track: {
              id: 'track-1',
              uri: 'spotify:track:track-1',
              type: 'track',
              media_type: 'audio',
              name: 'Midnight Signal',
              duration_ms: 215_000,
              artists: [{ name: 'The Oscillators' }],
              album: { name: 'Test Patterns', uri: 'spotify:album:album-1', images: [] },
            },
            next_tracks: [],
            previous_tracks: [],
          },
        });
      });
      expect(await page.evaluate(() => (window as any).__fakeSpotifyPlayer.activated)).toBe(false);
      await page.click('#play-pause-btn');
      await waitForCondition(() => fake.playRequests.length >= playCountBeforeColdTransfer + 1);
      expect(fake.playRequests.at(-1)).toMatchObject({
        deviceId: 'fake-device-1',
        body: {
          context_uri: 'spotify:playlist:playlist-ok',
          offset: { uri: 'spotify:track:track-1' },
          position_ms: 42_000,
        },
      });
      expect(await page.evaluate(() => (window as any).__fakeSpotifyPlayer.activated)).toBe(true);

      // 7. Sign out deletes persisted last playback from localStorage completely.
      await page.click('#logout-btn');
      await page.waitForSelector('#auth-view:not([hidden])');
      const afterLogout = await page.evaluate(() => ({
        localLen: localStorage.length,
        sessionLen: sessionStorage.length,
      }));
      expect(afterLogout).toEqual({ localLen: 0, sessionLen: 0 });

      // Signing back in starts clean with "Nothing playing".
      await signIn(page);
      expect(await page.textContent('#now-title')).toBe('Nothing playing');
    } finally {
      await context.close();
    }
  });

  it('falls back to GET /me/player when localStorage is empty, falls back to track URI on stale context 400, and enforces fail-closed audio-only filtering on restored tracks', async (ctx) => {
    if (!browser) {
      ctx.skip();
      return;
    }

    const context = await browser.newContext();
    const page = await context.newPage();
    try {
      // 1. Server-side fallback (GET /me/player) with an allowed music track in an album context.
      fake.serverPlaybackState = {
        currently_playing_type: 'track',
        is_playing: false,
        progress_ms: 45_000,
        context: { uri: 'spotify:album:album-1', type: 'album' },
        item: {
          id: 'track-1',
          uri: 'spotify:track:track-1',
          type: 'track',
          name: 'Midnight Signal',
          duration_ms: 215_000,
          is_local: false,
          artists: [{ id: 'artist-1', name: 'The Oscillators' }],
          album: {
            id: 'album-1',
            uri: 'spotify:album:album-1',
            name: 'Test Patterns',
            images: [{ url: `${fake.baseUrl}/art/album-1-640.svg`, width: 640, height: 640 }],
          },
        },
      };

      await signIn(page);
      await page.waitForFunction(
        () => document.querySelector('#now-title')?.textContent === 'Midnight Signal',
      );
      expect(fake.playbackStateRequests).toBeGreaterThanOrEqual(1);
      expect(fake.playRequests).toHaveLength(0); // Never autoplays!
      expect(await page.textContent('#time-pos')).toBe('0:45');
      expect(await page.getAttribute('#play-pause-btn', 'aria-label')).toBe('Play');

      // 2. If Spotify rejects the saved context_uri/offset with 400 (e.g. removed from playlist),
      //    Tonspur falls back once to playing the track URI directly at the saved position.
      fake.forceNextPlayError = { status: 400, message: 'Invalid offset for context' };
      await page.click('#play-pause-btn');
      await waitForCondition(() => fake.playRequests.length >= 2);
      expect(fake.playRequests[0]).toMatchObject({
        deviceId: 'fake-device-1',
        body: {
          context_uri: 'spotify:album:album-1',
          offset: { uri: 'spotify:track:track-1' },
          position_ms: 45_000,
        },
      });
      expect(fake.playRequests[1]).toMatchObject({
        deviceId: 'fake-device-1',
        body: {
          uris: ['spotify:track:track-1'],
          position_ms: 45_000,
        },
      });

      // 3. Tampered video episode in localStorage is rejected fail-closed and purged on restart.
      //    Navigate to a same-origin static asset first so pagehide on the previous app page
      //    completes before we tamper localStorage for the next cold boot.
      fake.serverPlaybackState = null;
      await page.goto(`${web.baseUrl}/config.json`);
      await page.evaluate(() => {
        localStorage.setItem(
          'tonspur_last_playback',
          JSON.stringify({
            version: 1,
            userId: 'user-1',
            track: {
              id: 'ep-video-1',
              uri: 'spotify:episode:ep-video-1',
              type: 'episode',
              media_type: 'video',
              name: 'Sneaky Video Episode',
              duration_ms: 1_200_000,
            },
            positionMs: 12_000,
            durationMs: 1_200_000,
          }),
        );
      });
      await page.goto(web.baseUrl);
      await page.waitForSelector('#app-view:not([hidden])');
      await page.waitForFunction(
        () => document.querySelector('#device-status')?.textContent?.includes('Player ready'),
      );
      expect(await page.textContent('#now-title')).toBe('Nothing playing');
      expect(await page.evaluate(() => localStorage.getItem('tonspur_last_playback'))).toBeNull();

      // 4. Server-side GET /me/player returning a video episode is blocked fail-closed.
      fake.serverPlaybackState = {
        currently_playing_type: 'episode',
        is_playing: false,
        progress_ms: 30_000,
        item: {
          id: 'ep-video-1',
          uri: 'spotify:episode:ep-video-1',
          type: 'episode',
          name: 'Video Episode Hidden',
          duration_ms: 1_200_000,
          show: { id: 'show-video-1', name: 'Studio Cameras Live', media_type: 'video' },
        },
      };
      await page.reload();
      await page.waitForSelector('#app-view:not([hidden])');
      await page.waitForFunction(
        () => document.querySelector('#device-status')?.textContent?.includes('Player ready'),
      );
      await page.waitForTimeout(150);
      expect(await page.textContent('#now-title')).toBe('Nothing playing');
      expect(await page.evaluate(() => localStorage.getItem('tonspur_last_playback'))).toBeNull();

      // 5. Runtime video kill-switch also clears persisted last playback from localStorage.
      await page.evaluate(() => {
        localStorage.setItem(
          'tonspur_last_playback',
          JSON.stringify({
            version: 1,
            userId: 'user-1',
            track: {
              id: 'track-1',
              uri: 'spotify:track:track-1',
              type: 'track',
              media_type: 'audio',
              name: 'Midnight Signal',
              duration_ms: 215_000,
            },
            positionMs: 5_000,
            durationMs: 215_000,
          }),
        );
        (window as any).__fakeSpotifyPlayer.emit('player_state_changed', {
          paused: false,
          position: 1000,
          duration: 600_000,
          track_window: {
            current_track: {
              id: 'ep-video-sneaky',
              uri: 'spotify:episode:ep-video-sneaky',
              type: 'episode',
              media_type: 'video',
              name: 'Sneaky Video Episode',
              artists: [],
              album: { name: 'Video Show', images: [] },
            },
          },
        });
      });
      await page.locator('[data-testid="video-blocked-notice"]').waitFor();
      expect(await page.evaluate(() => localStorage.getItem('tonspur_last_playback'))).toBeNull();
    } finally {
      await context.close();
    }
  });

  it('opens fullscreen Now Playing by tapping anywhere on the mini-player bar except buttons, links, and slider/scrubbing zone, with accessible keyboard trigger and no nested buttons', async (ctx) => {
    if (!browser) {
      ctx.skip();
      return;
    }

    for (const vp of [
      { width: 1280, height: 800, label: 'desktop' },
      { width: 390, height: 844, label: 'mobile' },
    ]) {
      const context = await browser.newContext({ viewport: { width: vp.width, height: vp.height } });
      const page = await context.newPage();
      try {
        await signIn(page);
        await page.evaluate((baseUrl) => {
          (window as any).__fakeSpotifyPlayer.emit('player_state_changed', {
            paused: false,
            position: 45_000,
            duration: 215_000,
            track_window: {
              current_track: {
                id: 'track-1',
                uri: 'spotify:track:track-1',
                type: 'track',
                media_type: 'audio',
                name: 'Midnight Signal',
                artists: [{ id: 'artist-1', uri: 'spotify:artist:artist-1', name: 'The Oscillators' }],
                album: {
                  name: 'Test Patterns',
                  uri: 'spotify:album:album-1',
                  images: [{ url: `${baseUrl}/art/album-1-640.svg`, width: 640, height: 640 }],
                },
              },
            },
          });
        }, fake.baseUrl);

        const dialog = page.locator('#now-playing-dialog');

        // No nested buttons anywhere in the mini-player bar; trigger has valid ARIA.
        expect(await page.locator('#player-bar button button').count()).toBe(0);
        expect(await page.getAttribute('#now-playing-trigger', 'aria-haspopup')).toBe('dialog');
        expect(await page.getAttribute('#now-playing-trigger', 'aria-expanded')).toBe('false');

        // Keyboard Enter on trigger opens dialog, Escape restores focus.
        await page.locator('#now-playing-trigger').focus();
        await page.keyboard.press('Enter');
        await dialog.waitFor({ state: 'visible' });
        expect(await page.getAttribute('#now-playing-trigger', 'aria-expanded')).toBe('true');
        await page.keyboard.press('Escape');
        await dialog.waitFor({ state: 'hidden' });
        expect(await page.evaluate(() => document.activeElement?.id)).toBe('now-playing-trigger');

        // Clicking empty / non-control areas of the mini-player bar opens the fullscreen view.
        if (vp.label === 'desktop') {
          await page.click('#device-status');
          await dialog.waitFor({ state: 'visible' });
          await page.click('#np-close-btn');
          await dialog.waitFor({ state: 'hidden' });
        } else {
          // On mobile, click in the top padding / empty right edge of the mini-player bar (away from slider/buttons).
          const barBox = (await page.locator('#player-bar').boundingBox())!;
          const nowBox = (await page.locator('#now-playing').boundingBox())!;
          await page.mouse.click(nowBox.x + nowBox.width - 4, barBox.y + 4);
          await dialog.waitFor({ state: 'visible' });
          await page.click('#np-close-btn');
          await dialog.waitFor({ state: 'hidden' });
        }

        // Buttons and album link must NOT open fullscreen.
        await page.click('#prev-btn');
        await page.click('#play-pause-btn');
        await page.click('#next-btn');
        if (vp.label === 'desktop') {
          await page.click('#now-album');
        }
        expect(await dialog.isVisible()).toBe(false);

        // Clicking slider, time labels, and generous margin around slider must NOT open fullscreen.
        await page.click('#time-pos');
        await page.click('#time-dur');
        await page.click('#seek-slider');
        const sliderBox = (await page.locator('#seek-slider').boundingBox())!;
        await page.mouse.click(sliderBox.x + sliderBox.width / 2, sliderBox.y - 8);
        await page.mouse.click(sliderBox.x + sliderBox.width / 2, sliderBox.y + sliderBox.height + 8);
        expect(await dialog.isVisible()).toBe(false);

        // Scrubbing the slider and dragging pointer UP onto the bar before releasing must NEVER open fullscreen.
        const barBox = (await page.locator('#player-bar').boundingBox())!;
        await page.mouse.move(sliderBox.x + sliderBox.width * 0.25, sliderBox.y + sliderBox.height / 2);
        await page.mouse.down();
        await page.mouse.move(sliderBox.x + sliderBox.width * 0.6, barBox.y + 6, { steps: 4 });
        await page.mouse.up();
        expect(await dialog.isVisible()).toBe(false);
      } finally {
        await context.close();
      }
    }
  });

  it('navigates from fullscreen Now Playing to individual artists (multi-artist), spaces >= 44px non-underlined targets, enforces 2026 limit <= 10, and supports Back navigation', async (ctx) => {
    if (!browser) {
      ctx.skip();
      return;
    }

    const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const page = await context.newPage();
    try {
      await signIn(page);

      // Emit a track with two artists (using SDK uri format spotify:artist:<id>).
      await page.evaluate((baseUrl) => {
        (window as any).__fakeSpotifyPlayer.emit('player_state_changed', {
          paused: false,
          position: 45_000,
          duration: 215_000,
          track_window: {
            current_track: {
              id: 'track-1',
              uri: 'spotify:track:track-1',
              type: 'track',
              media_type: 'audio',
              name: 'Midnight Signal',
              artists: [
                { uri: 'spotify:artist:artist-1', name: 'The Oscillators' },
                { uri: 'spotify:artist:artist-2', name: 'Pulse Ensemble' },
              ],
              album: {
                name: 'Test Patterns',
                uri: 'spotify:album:album-1',
                images: [{ url: `${baseUrl}/art/album-1-640.svg`, width: 640, height: 640 }],
              },
            },
          },
        });
      }, fake.baseUrl);

      await page.click('#now-playing-trigger');
      const dialog = page.locator('#now-playing-dialog');
      await dialog.waitFor({ state: 'visible' });

      // Both artists are individual clickable buttons, neither artist nor album is underlined,
      // both meet >= 44px touch target size, and artist/album targets are clearly separated.
      const artist1Btn = page.locator('#np-subtitle button.np-artist-btn[data-artist-id="artist-1"]');
      const artist2Btn = page.locator('#np-subtitle button.np-artist-btn[data-artist-id="artist-2"]');
      const albumBtn = page.locator('#np-album');
      await artist1Btn.waitFor({ state: 'visible' });
      await artist2Btn.waitFor({ state: 'visible' });
      await albumBtn.waitFor({ state: 'visible' });

      const layoutMetrics = await page.evaluate(() => {
        const a1 = document.querySelector('#np-subtitle button[data-artist-id="artist-1"]') as HTMLElement;
        const a2 = document.querySelector('#np-subtitle button[data-artist-id="artist-2"]') as HTMLElement;
        const alb = document.querySelector('#np-album') as HTMLElement;
        const r1 = a1.getBoundingClientRect();
        const r2 = a2.getBoundingClientRect();
        const ra = alb.getBoundingClientRect();
        return {
          a1Decoration: getComputedStyle(a1).textDecorationLine,
          a2Decoration: getComputedStyle(a2).textDecorationLine,
          albumDecoration: getComputedStyle(alb).textDecorationLine,
          a1Height: r1.height,
          a1Width: r1.width,
          a2Height: r2.height,
          a2Width: r2.width,
          albumHeight: ra.height,
          albumWidth: ra.width,
          gapToAlbum: ra.top - Math.max(r1.bottom, r2.bottom),
          scrollWidth: document.documentElement.scrollWidth,
          clientWidth: document.documentElement.clientWidth,
        };
      });
      expect(layoutMetrics.a1Decoration).toBe('none');
      expect(layoutMetrics.a2Decoration).toBe('none');
      expect(layoutMetrics.albumDecoration).toBe('none');
      expect(layoutMetrics.a1Height).toBeGreaterThanOrEqual(44);
      expect(layoutMetrics.a1Width).toBeGreaterThanOrEqual(44);
      expect(layoutMetrics.a2Height).toBeGreaterThanOrEqual(44);
      expect(layoutMetrics.a2Width).toBeGreaterThanOrEqual(44);
      expect(layoutMetrics.albumHeight).toBeGreaterThanOrEqual(44);
      expect(layoutMetrics.albumWidth).toBeGreaterThanOrEqual(44);
      expect(layoutMetrics.gapToAlbum).toBeGreaterThanOrEqual(10);
      expect(layoutMetrics.scrollWidth).toBeLessThanOrEqual(layoutMetrics.clientWidth);

      // Click second artist -> closes fullscreen view and opens minimal Artist view.
      await artist2Btn.click();
      await dialog.waitFor({ state: 'hidden' });
      await page.waitForSelector('[data-testid="artist-header"]');
      expect(await page.textContent('#detail-title')).toBe('Pulse Ensemble');
      expect(await page.locator('[data-testid="artist-header"] img.artist-avatar').count()).toBe(1);
      expect(await page.textContent('#detail-content')).toContain('Harmonic Suite');
      expect(fake.artistRequests).toEqual(['artist-2']);
      expect(fake.artistAlbumsRequests).toHaveLength(1);
      expect(fake.artistAlbumsRequests[0]).toMatchObject({
        artistId: 'artist-2',
        includeGroups: 'album,single',
      });
      expect(fake.artistAlbumsRequests[0].limit).toBeLessThanOrEqual(10);
      expect(await page.locator('a[href*="open.spotify.com"]').count()).toBe(0);
      expect(await page.locator('video').count()).toBe(0);

      // Back returns from Artist view to Search tab.
      await page.click('#detail-back-btn');
      await page.waitForSelector('#search-section:not([hidden])');

      // Reload page to verify persisted track retains clickable artist IDs, then open Artist 1.
      await page.reload();
      await page.waitForSelector('#app-view:not([hidden])');
      await page.click('#now-playing-trigger');
      await dialog.waitFor({ state: 'visible' });
      await artist1Btn.waitFor({ state: 'visible' });
      await artist1Btn.click();
      await dialog.waitFor({ state: 'hidden' });
      await page.waitForSelector('[data-testid="artist-header"]');
      expect(await page.textContent('#detail-title')).toBe('The Oscillators');
      const artist1Content = (await page.textContent('#detail-content')) || '';
      expect(artist1Content).toContain('Test Patterns');
      expect(artist1Content).toContain('Carrier Wave');

      // Open a single card from the Artist view -> Back returns to Artist view -> Back returns to Search.
      const singleCard = page.locator('#detail-content .card', { hasText: 'Carrier Wave' });
      await singleCard.locator('.card-open-trigger').click();
      await page.waitForFunction(() => document.querySelector('#detail-title')?.textContent === 'Carrier Wave');
      await page.waitForSelector('#detail-content .list-row');

      await page.click('#detail-back-btn');
      await page.waitForSelector('[data-testid="artist-header"]');
      expect(await page.textContent('#detail-title')).toBe('The Oscillators');

      await page.click('#detail-back-btn');
      await page.waitForSelector('#search-section:not([hidden])');
    } finally {
      await context.close();
    }
  });

  it('serves unknown navigation paths with 200, loads root-relative assets, normalizes URL to /, restores last track, preserves OAuth callback, and returns 404 for missing static assets', async (ctx) => {
    if (!browser) {
      ctx.skip();
      return;
    }

    const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const page = await context.newPage();
    try {
      // 1. Real missing static assets return 404 (not index.html).
      for (const missingAsset of ['/config.js', '/does-not-exist.js', '/missing.css', '/missing.json']) {
        const res = await context.request.get(`${web.baseUrl}${missingAsset}`);
        expect(res.status()).toBe(404);
      }

      // 2. Sign in and play/persist a track so we can verify restoration after deep-path navigation.
      await signIn(page);
      await page.evaluate((baseUrl) => {
        (window as any).__fakeSpotifyPlayer.emit('player_state_changed', {
          paused: false,
          position: 62_000,
          duration: 215_000,
          context: { uri: 'spotify:album:album-1' },
          track_window: {
            current_track: {
              id: 'track-1',
              uri: 'spotify:track:track-1',
              type: 'track',
              media_type: 'audio',
              name: 'Midnight Signal',
              duration_ms: 215_000,
              artists: [{ uri: 'spotify:artist:artist-1', name: 'The Oscillators' }],
              album: {
                name: 'Test Patterns',
                uri: 'spotify:album:album-1',
                images: [{ url: `${baseUrl}/art/album-1-640.svg`, width: 640, height: 640 }],
              },
            },
          },
        });
      }, fake.baseUrl);
      expect(await page.textContent('#now-title')).toBe('Midnight Signal');

      // 3. Navigate to unknown deep paths (simulating iOS PWA lock-screen/deep-link navigation):
      //    must return 200, load all app assets cleanly, normalize URL to '/', and restore the track.
      for (const deepPath of ['/track/track-1', '/some/deep/unknown/path', '/embedded/index.html', '/callback']) {
        const failedAssets: string[] = [];
        const onResponse = (resp: any) => {
          if (resp.url().startsWith(web.baseUrl) && resp.status() >= 400) {
            failedAssets.push(`${resp.status()} ${resp.url()}`);
          }
        };
        page.on('response', onResponse);
        const navRes = await page.goto(`${web.baseUrl}${deepPath}`);
        expect(navRes?.status()).toBe(200);
        await page.waitForSelector('#app-view:not([hidden])');
        await page.waitForFunction(() => window.location.pathname === '/');
        await page.waitForFunction(
          () => document.querySelector('#now-title')?.textContent === 'Midnight Signal',
        );
        page.off('response', onResponse);

        expect(failedAssets).toEqual([]);
        expect(await page.evaluate(() => window.location.pathname + window.location.search)).toBe('/');
        expect(await page.locator('[data-testid="auth-error"]').count()).toBe(0);
      }

      // 4. OAuth callback with error/code params is NOT disrupted by URL normalization.
      await page.goto(`${web.baseUrl}/callback?error=access_denied&state=test`);
      await page.waitForSelector('[data-testid="auth-error"]');
      expect(await page.textContent('[data-testid="auth-error"]')).toMatch(/cancelled or denied/i);
      expect(await page.evaluate(() => window.location.pathname)).toBe('/');
    } finally {
      await context.close();
    }
  });

  it('renders fullscreen multi-artist buttons in one horizontally scrollable row at 390x844, preserves scroll across state updates, resets on track change, blocks swipe-dismiss/click, and keeps keyboard focus unclipped', async (ctx) => {
    if (!browser) {
      ctx.skip();
      return;
    }

    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true });
    const page = await context.newPage();
    try {
      await signIn(page);

      const fourArtists = [
        { uri: 'spotify:artist:artist-1', name: 'The Oscillators' },
        { uri: 'spotify:artist:artist-2', name: 'Pulse Ensemble' },
        { uri: 'spotify:artist:artist-3', name: 'Analog Horizon' },
        { uri: 'spotify:artist:artist-4', name: 'Velvet Synthesizer' },
      ];

      const emitFourArtistTrack = (opts: {
        id?: string;
        name?: string;
        paused?: boolean;
        position?: number;
        artists?: Array<{ uri: string; name: string }>;
      } = {}) =>
        page.evaluate(
          ({ baseUrl, o }) => {
            const trackId = o.id ?? 'track-1';
            (window as any).__fakeSpotifyPlayer.emit('player_state_changed', {
              paused: o.paused ?? false,
              position: o.position ?? 45_000,
              duration: 215_000,
              track_window: {
                current_track: {
                  id: trackId,
                  uri: `spotify:track:${trackId}`,
                  type: 'track',
                  media_type: 'audio',
                  name: o.name ?? 'Midnight Signal',
                  artists: o.artists,
                  album: {
                    name: 'Test Patterns',
                    uri: 'spotify:album:album-1',
                    images: [{ url: `${baseUrl}/art/album-1-640.svg`, width: 640, height: 640 }],
                  },
                },
              },
            });
          },
          { baseUrl: fake.baseUrl, o: { ...opts, artists: opts.artists ?? fourArtists } },
        );

      await emitFourArtistTrack();

      await page.click('#now-playing-trigger');
      const dialog = page.locator('#now-playing-dialog');
      await dialog.waitFor({ state: 'visible' });

      // 1. All 4 artists sit on ONE horizontal row, overflow horizontally without squishing,
      //    album stays cleanly below, '+' button is never overlapped, scrollbar is hidden.
      const layout = await page.evaluate(() => {
        const sub = document.querySelector('#np-subtitle') as HTMLElement;
        const buttons = [...sub.querySelectorAll('button.np-artist-btn')] as HTMLElement[];
        const album = document.querySelector('#np-album') as HTMLElement;
        const addBtn = document.querySelector('#np-add-to-playlist-btn') as HTMLElement;
        const subStyle = getComputedStyle(sub);
        const subRect = sub.getBoundingClientRect();
        const albumRect = album.getBoundingClientRect();
        const addRect = addBtn.getBoundingClientRect();
        const btnMetrics = buttons.map((b) => {
          const r = b.getBoundingClientRect();
          const label = b.querySelector('.np-meta-label') as HTMLElement;
          const style = getComputedStyle(b);
          return {
            id: b.dataset.artistId,
            top: r.top,
            bottom: r.bottom,
            left: r.left,
            right: r.right,
            width: r.width,
            height: r.height,
            flexShrink: style.flexShrink,
            whiteSpace: style.whiteSpace,
            labelScrollWidth: label.scrollWidth,
            labelClientWidth: label.clientWidth,
          };
        });
        return {
          count: buttons.length,
          scrollWidth: sub.scrollWidth,
          clientWidth: sub.clientWidth,
          scrollLeft: sub.scrollLeft,
          fade: sub.dataset.fade ?? null,
          flexWrap: subStyle.flexWrap,
          overflowX: subStyle.overflowX,
          scrollbarWidth: subStyle.scrollbarWidth,
          subRect: { top: subRect.top, bottom: subRect.bottom, left: subRect.left, right: subRect.right },
          albumRect: { top: albumRect.top, bottom: albumRect.bottom },
          addRect: { left: addRect.left, right: addRect.right },
          pageScrollWidth: document.documentElement.scrollWidth,
          pageClientWidth: document.documentElement.clientWidth,
          btnMetrics,
        };
      });

      expect(layout.count).toBe(4);
      expect(layout.flexWrap).toBe('nowrap');
      expect(layout.overflowX).toBe('auto');
      expect(layout.scrollbarWidth).toBe('none');
      expect(layout.scrollWidth).toBeGreaterThan(layout.clientWidth);
      expect(layout.scrollLeft).toBe(0);
      expect(layout.fade).toBe('right');
      expect(layout.pageScrollWidth).toBeLessThanOrEqual(layout.pageClientWidth);
      expect(layout.subRect.right).toBeLessThanOrEqual(layout.addRect.left + 0.5);

      const firstBtn = layout.btnMetrics[0];
      for (let i = 0; i < layout.btnMetrics.length; i++) {
        const b = layout.btnMetrics[i];
        expect(Math.abs(b.top - firstBtn.top)).toBeLessThanOrEqual(1);
        expect(Math.abs(b.bottom - firstBtn.bottom)).toBeLessThanOrEqual(1);
        expect(b.height).toBeGreaterThanOrEqual(44);
        expect(b.flexShrink).toBe('0');
        expect(b.whiteSpace).toBe('nowrap');
        expect(b.labelScrollWidth).toBeLessThanOrEqual(b.labelClientWidth + 1);
        if (i > 0) {
          expect(b.left).toBeGreaterThan(layout.btnMetrics[i - 1].right);
        }
      }
      expect(layout.albumRect.top - firstBtn.bottom).toBeGreaterThanOrEqual(10);

      // 2. Scrolling updates edge fade and is PRESERVED across state updates of the same track,
      //    while a track change resets scrollLeft back to 0.
      const midScroll = await page.evaluate(() => {
        const sub = document.querySelector('#np-subtitle') as HTMLElement;
        (window as any).__artistBtnRef = sub.querySelector('button.np-artist-btn');
        sub.scrollLeft = 140;
        sub.dispatchEvent(new Event('scroll'));
        return { scrollLeft: sub.scrollLeft, fade: sub.dataset.fade ?? null };
      });
      expect(midScroll.scrollLeft).toBeGreaterThanOrEqual(100);
      expect(midScroll.fade).toBe('both');

      // Emit a state update for the SAME track (paused + updated position).
      await emitFourArtistTrack({ paused: true, position: 98_000 });
      const afterStateUpdate = await page.evaluate(() => {
        const sub = document.querySelector('#np-subtitle') as HTMLElement;
        return {
          scrollLeft: sub.scrollLeft,
          sameNode: sub.querySelector('button.np-artist-btn') === (window as any).__artistBtnRef,
        };
      });
      expect(afterStateUpdate.scrollLeft).toBe(midScroll.scrollLeft);
      expect(afterStateUpdate.sameNode).toBe(true);

      // Scroll all the way to the right end -> left fade only.
      const endFade = await page.evaluate(() => {
        const sub = document.querySelector('#np-subtitle') as HTMLElement;
        sub.scrollLeft = sub.scrollWidth;
        sub.dispatchEvent(new Event('scroll'));
        return sub.dataset.fade ?? null;
      });
      expect(endFade).toBe('left');

      // Track change resets scrollLeft to 0 (even if the new track also has 4 artists).
      await emitFourArtistTrack({ id: 'track-2', name: 'Analog Drift', paused: false, position: 1_000 });
      const afterTrackChange = await page.evaluate(() => {
        const sub = document.querySelector('#np-subtitle') as HTMLElement;
        return { scrollLeft: sub.scrollLeft, fade: sub.dataset.fade ?? null };
      });
      expect(afterTrackChange.scrollLeft).toBe(0);
      expect(afterTrackChange.fade).toBe('right');

      // 3. Keyboard focus scrolls an offscreen artist into view with its 4px focus ring unclipped.
      await page.locator('#np-subtitle button[data-artist-id="artist-1"]').focus();
      await page.keyboard.press('Tab');
      await page.keyboard.press('Tab');
      await page.keyboard.press('Tab');
      const focusMetrics = await page.evaluate(() => {
        const sub = document.querySelector('#np-subtitle') as HTMLElement;
        const active = document.activeElement as HTMLElement;
        const subRect = sub.getBoundingClientRect();
        const btnRect = active.getBoundingClientRect();
        return {
          activeArtistId: active?.dataset.artistId ?? null,
          scrollLeft: sub.scrollLeft,
          topClearance: btnRect.top - subRect.top,
          bottomClearance: subRect.bottom - btnRect.bottom,
          leftClearance: btnRect.left - subRect.left,
          rightClearance: subRect.right - btnRect.right,
        };
      });
      expect(focusMetrics.activeArtistId).toBe('artist-4');
      expect(focusMetrics.scrollLeft).toBeGreaterThan(0);
      expect(focusMetrics.topClearance).toBeGreaterThanOrEqual(4);
      expect(focusMetrics.bottomClearance).toBeGreaterThanOrEqual(4);
      expect(focusMetrics.leftClearance).toBeGreaterThanOrEqual(4);
      expect(focusMetrics.rightClearance).toBeGreaterThanOrEqual(4);

      // Reset scroll to 0 to test swipe gestures on the first artist button.
      await page.evaluate(() => {
        const sub = document.querySelector('#np-subtitle') as HTMLElement;
        sub.scrollLeft = 0;
        sub.dispatchEvent(new Event('scroll'));
      });

      // 4. Touch swipe starting inside the artist row (even with downward drift) must NOT dismiss
      //    the fullscreen dialog and must NOT count as a click on an artist.
      await page.evaluate(() => {
        const btn = document.querySelector('#np-subtitle button[data-artist-id="artist-1"]') as HTMLElement;
        const rect = btn.getBoundingClientRect();
        const startX = rect.left + rect.width * 0.8;
        const startY = rect.top + rect.height / 2;
        const makeTouch = (x: number, y: number) =>
          new Touch({ identifier: 1, target: btn, clientX: x, clientY: y, pageX: x, pageY: y });
        btn.dispatchEvent(
          new TouchEvent('touchstart', {
            bubbles: true,
            cancelable: true,
            touches: [makeTouch(startX, startY)],
            targetTouches: [makeTouch(startX, startY)],
            changedTouches: [makeTouch(startX, startY)],
          }),
        );
        btn.dispatchEvent(
          new TouchEvent('touchmove', {
            bubbles: true,
            cancelable: true,
            touches: [makeTouch(startX - 45, startY + 80)],
            targetTouches: [makeTouch(startX - 45, startY + 80)],
            changedTouches: [makeTouch(startX - 45, startY + 80)],
          }),
        );
        btn.dispatchEvent(
          new TouchEvent('touchend', {
            bubbles: true,
            cancelable: true,
            touches: [],
            targetTouches: [],
            changedTouches: [makeTouch(startX - 45, startY + 80)],
          }),
        );
        // Even if a synthetic click follows right after the swipe, it must be suppressed.
        btn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }));
      });
      expect(await dialog.isVisible()).toBe(true);
      expect(fake.artistRequests).toEqual([]);

      // Mouse/pointer drag across an artist button must also NOT trigger a click.
      const btn1Box = (await page.locator('#np-subtitle button[data-artist-id="artist-1"]').boundingBox())!;
      await page.mouse.move(btn1Box.x + btn1Box.width - 10, btn1Box.y + btn1Box.height / 2);
      await page.mouse.down();
      await page.mouse.move(btn1Box.x + 10, btn1Box.y + btn1Box.height / 2, { steps: 5 });
      await page.mouse.up();
      expect(await dialog.isVisible()).toBe(true);
      expect(fake.artistRequests).toEqual([]);

      // 5. A normal tap/click after swiping still navigates to the artist cleanly.
      await page.locator('#np-subtitle button[data-artist-id="artist-2"]').click();
      await dialog.waitFor({ state: 'hidden' });
      await page.waitForSelector('[data-testid="artist-header"]');
      expect(await page.textContent('#detail-title')).toBe('Pulse Ensemble');
      expect(fake.artistRequests).toEqual(['artist-2']);
    } finally {
      await context.close();
    }
  });

  it('recovers from expired token and playback_error after a long session: refreshes token, rebuilds player without autoplay, preserves track/position/context, and next Play tap activates synchronously and succeeds', async (ctx) => {
    if (!browser) {
      ctx.skip();
      return;
    }

    const context = await browser.newContext();
    const page = await context.newPage();
    try {
      await signIn(page);

      // 1. Open "My Evening Queue" playlist and start Track 1, then emit live playback at 1:15.
      await page.click('#tab-library');
      await page.click('.subtab[data-lib="playlists"]');
      const plCard = page.locator('#library-results .card', { hasText: 'My Evening Queue' });
      await plCard.waitFor();
      await plCard.getByRole('button', { name: 'Open' }).click();
      await page.waitForSelector('#detail-content .list-row');
      const firstRow = page.locator('#detail-content .list-row', { hasText: 'Midnight Signal' });
      await firstRow.getByRole('button', { name: 'Play', exact: true }).click();
      await waitForCondition(() => fake.playRequests.length >= 1);

      const initialToken = await page.evaluate(() => (window as any).__fakeSpotifyPlayer.lastToken);
      expect(initialToken).toBeTruthy();

      await page.evaluate((baseUrl) => {
        (window as any).__fakeSpotifyPlayer.emit('player_state_changed', {
          paused: false,
          position: 75_000,
          duration: 215_000,
          context: { uri: 'spotify:playlist:playlist-ok' },
          track_window: {
            current_track: {
              id: 'track-1',
              uri: 'spotify:track:track-1',
              type: 'track',
              media_type: 'audio',
              name: 'Midnight Signal',
              duration_ms: 215_000,
              artists: [{ id: 'artist-1', uri: 'spotify:artist:artist-1', name: 'The Oscillators' }],
              album: {
                name: 'Test Patterns',
                uri: 'spotify:album:album-1',
                images: [{ url: `${baseUrl}/art/album-1-640.svg`, width: 640, height: 640 }],
              },
            },
            next_tracks: [],
            previous_tracks: [],
          },
        });
      }, fake.baseUrl);
      expect(await page.textContent('#now-title')).toBe('Midnight Signal');

      // 2. Simulate 60-minute token expiry on Spotify + SDK emitting playback_error.
      const playCountBeforeError = fake.playRequests.length;
      const transferCountBeforeError = fake.transferRequests.length;
      fake.revokeAccessToken(initialToken);
      await page.evaluate(() => {
        const s = JSON.parse(localStorage.getItem('tonspur_session') || '{}');
        s.expiresAt = Date.now() - 5_000;
        localStorage.setItem('tonspur_session', JSON.stringify(s));
        (window as any).__fakeSpotifyPlayer.emit('playback_error', { message: 'Playback error' });
      });

      // Recovery must refresh the token and rebuild the SDK player to fake-device-2 WITHOUT autoplaying!
      await page.waitForFunction(
        () => (window as any).__fakeSpotifyPlayer?.deviceId === 'fake-device-2',
        undefined,
        { timeout: 3000 },
      );
      await page.waitForTimeout(150);

      expect(fake.refreshCount).toBe(1);
      expect(fake.playRequests).toHaveLength(playCountBeforeError); // No automatic playback!
      expect(fake.transferRequests).toHaveLength(transferCountBeforeError); // No device hijack!

      const recovered = await page.evaluate(() => ({
        playersCount: (window as any).__fakeSpotifyPlayers.length,
        oldDisconnected: (window as any).__fakeSpotifyPlayers[0].disconnected,
        newDeviceId: (window as any).__fakeSpotifyPlayer.deviceId,
        newToken: (window as any).__fakeSpotifyPlayer.lastToken,
        newActivated: (window as any).__fakeSpotifyPlayer.activated,
        title: document.querySelector('#now-title')?.textContent,
        playLabel: document.querySelector('#play-pause-btn')?.getAttribute('aria-label'),
        timePos: document.querySelector('#time-pos')?.textContent,
        status: document.querySelector('#device-status')?.textContent,
        errorNotices: document.querySelectorAll('[data-testid="player-error"]').length,
      }));
      expect(recovered.playersCount).toBe(2);
      expect(recovered.oldDisconnected).toBe(true);
      expect(recovered.newDeviceId).toBe('fake-device-2');
      expect(recovered.newToken).toBeTruthy();
      expect(recovered.newToken).not.toBe(initialToken);
      expect(recovered.newActivated).toBe(false);
      expect(recovered.title).toBe('Midnight Signal');
      expect(recovered.playLabel).toBe('Play');
      expect(recovered.timePos).toMatch(/^1:1[56]$/);
      expect(recovered.status).toContain('Player ready');
      expect(recovered.errorNotices).toBe(0);

      // 3. Next tap on Play synchronously activates fake-device-2 and resumes Track 1 in playlist context
      //    at the preserved position using the newly refreshed token!
      await page.click('#play-pause-btn');
      await waitForCondition(() => fake.playRequests.length >= playCountBeforeError + 1);

      const resumedPlay = fake.playRequests.at(-1)!;
      expect(resumedPlay.deviceId).toBe('fake-device-2');
      expect(resumedPlay.token).toBe(recovered.newToken);
      expect(resumedPlay.body).toMatchObject({
        context_uri: 'spotify:playlist:playlist-ok',
        offset: { uri: 'spotify:track:track-1' },
      });
      expect(Number(resumedPlay.body.position_ms)).toBeGreaterThanOrEqual(75_000);
      expect(Number(resumedPlay.body.position_ms)).toBeLessThan(80_000);
      expect(await page.evaluate(() => (window as any).__fakeSpotifyPlayer.activated)).toBe(true);
    } finally {
      await context.close();
    }
  });

  it('stops reconnecting after bounded retries on persistent playback_error and displays an understandable error message without looping', async (ctx) => {
    if (!browser) {
      ctx.skip();
      return;
    }

    const context = await browser.newContext();
    const page = await context.newPage();
    try {
      await signIn(page);

      // Configure Fake-SDK so every rebuilt player emits playback_error right after ready.
      await page.evaluate(() => {
        (window as any).__fakeSpotifySdkBehavior = {
          emitAfterReady: {
            event: 'playback_error',
            payload: { message: 'Persistent audio pipeline failure' },
          },
        };
        (window as any).__fakeSpotifyPlayer.emit('playback_error', {
          message: 'Persistent audio pipeline failure',
        });
      });

      const notice = page.locator('[data-testid="player-error"]');
      await notice.waitFor({ timeout: 3000 });
      await page.waitForTimeout(300);

      // Must stop after 2 bounded automatic recoveries (1 initial + 2 rebuilt = 3 total) with no loop.
      const sdkStats = await page.evaluate(() => ({
        playersCount: (window as any).__fakeSpotifyPlayers.length,
        connects: (window as any).__fakeSpotifySdkLog.connects,
        lastDisconnected: (window as any).__fakeSpotifyPlayer.disconnected,
      }));
      expect(sdkStats.playersCount).toBe(3);
      expect(sdkStats.connects).toBe(3);
      expect(sdkStats.lastDisconnected).toBe(true);

      const noticeText = (await notice.textContent()) || '';
      expect(noticeText).toMatch(/could not be restored|repeated errors/i);
      expect(noticeText).toContain('Persistent audio pipeline failure');
    } finally {
      await context.close();
    }
  });

  it('proactively refreshes expired token and rebuilds player silently on visibilitychange after long pause so next Play tap works immediately', async (ctx) => {
    if (!browser) {
      ctx.skip();
      return;
    }

    const context = await browser.newContext();
    const page = await context.newPage();
    try {
      await signIn(page);
      const initialToken = await page.evaluate(() => (window as any).__fakeSpotifyPlayer.lastToken);

      // Load a paused track at 0:52 in album context.
      await page.evaluate((baseUrl) => {
        (window as any).__fakeSpotifyPlayer.emit('player_state_changed', {
          paused: true,
          position: 52_000,
          duration: 215_000,
          context: { uri: 'spotify:album:album-1' },
          track_window: {
            current_track: {
              id: 'track-1',
              uri: 'spotify:track:track-1',
              type: 'track',
              media_type: 'audio',
              name: 'Midnight Signal',
              duration_ms: 215_000,
              artists: [{ id: 'artist-1', uri: 'spotify:artist:artist-1', name: 'The Oscillators' }],
              album: {
                name: 'Test Patterns',
                uri: 'spotify:album:album-1',
                images: [{ url: `${baseUrl}/art/album-1-640.svg`, width: 640, height: 640 }],
              },
            },
            next_tracks: [],
            previous_tracks: [],
          },
        });
      }, fake.baseUrl);

      // Simulate returning to PWA after > 60 minutes (token expired on Spotify and locally).
      fake.revokeAccessToken(initialToken);
      const transfersBefore = fake.transferRequests.length;
      await page.evaluate(() => {
        const s = JSON.parse(localStorage.getItem('tonspur_session') || '{}');
        s.expiresAt = Date.now() - 60_000;
        localStorage.setItem('tonspur_session', JSON.stringify(s));
        document.dispatchEvent(new Event('visibilitychange'));
      });

      await page.waitForFunction(
        () => (window as any).__fakeSpotifyPlayer?.deviceId === 'fake-device-2',
        undefined,
        { timeout: 3000 },
      );
      await page.waitForTimeout(150);

      // No autoplay, no device hijack, single token refresh!
      expect(fake.refreshCount).toBe(1);
      expect(fake.playRequests).toHaveLength(0);
      expect(fake.transferRequests).toHaveLength(transfersBefore);
      const newToken = await page.evaluate(() => (window as any).__fakeSpotifyPlayer.lastToken);
      expect(newToken).not.toBe(initialToken);

      // Tapping Play activates fake-device-2 synchronously and resumes the track at 0:52!
      await page.click('#play-pause-btn');
      await waitForCondition(() => fake.playRequests.length >= 1);
      expect(fake.playRequests[0]).toMatchObject({
        deviceId: 'fake-device-2',
        token: newToken,
        body: {
          context_uri: 'spotify:album:album-1',
          offset: { uri: 'spotify:track:track-1' },
          position_ms: 52_000,
        },
      });
      expect(await page.evaluate(() => (window as any).__fakeSpotifyPlayer.activated)).toBe(true);
    } finally {
      await context.close();
    }
  });

  for (const vp of [
    { label: 'iPhone SE with status bar (375x647)', width: 375, height: 647, minArtWithNotice: 150 },
    { label: 'small SE with status bar (320x548)', width: 320, height: 548, minArtWithNotice: 80 },
    { label: 'iPhone 14 (390x844)', width: 390, height: 844, minArtWithNotice: 240 },
    { label: 'desktop (1280x800)', width: 1280, height: 800, minArtWithNotice: 240 },
  ]) {
    it(`fits fullscreen Now Playing without clipping, scrolling, or overlap at ${vp.label} including 2-line title, multi-artist, and visible notice`, async (ctx) => {
      if (!browser) {
        ctx.skip();
        return;
      }

      const context = await browser.newContext({ viewport: { width: vp.width, height: vp.height } });
      const page = await context.newPage();
      try {
        await signIn(page);

        // List view: topbar and mini-player stay completely inside the viewport with no horizontal overflow.
        const listMetrics = await page.evaluate(() => {
          const topbar = document.querySelector('.topbar')!.getBoundingClientRect();
          const bar = document.querySelector('#player-bar')!.getBoundingClientRect();
          return {
            topbarTop: topbar.top,
            topbarRight: topbar.right,
            barTop: bar.top,
            barBottom: bar.bottom,
            barRight: bar.right,
            scrollWidth: document.documentElement.scrollWidth,
            clientWidth: document.documentElement.clientWidth,
            innerWidth: window.innerWidth,
            innerHeight: window.innerHeight,
          };
        });
        expect(listMetrics.topbarTop).toBeGreaterThanOrEqual(0);
        expect(listMetrics.topbarRight).toBeLessThanOrEqual(listMetrics.innerWidth + 1);
        expect(listMetrics.barBottom).toBeLessThanOrEqual(listMetrics.innerHeight + 1);
        expect(listMetrics.barRight).toBeLessThanOrEqual(listMetrics.innerWidth + 1);
        expect(listMetrics.scrollWidth).toBeLessThanOrEqual(listMetrics.clientWidth);

        // Emit a track with a long 2-line title, 4 artists, and an album.
        await page.evaluate((baseUrl) => {
          (window as any).__fakeSpotifyPlayer.emit('player_state_changed', {
            paused: false,
            position: 45_000,
            duration: 215_000,
            track_window: {
              current_track: {
                id: 'track-1',
                uri: 'spotify:track:track-1',
                type: 'track',
                media_type: 'audio',
                name: 'Midnight Signal Through Endless Analog Twilight Waves',
                artists: [
                  { uri: 'spotify:artist:artist-1', name: 'The Oscillators' },
                  { uri: 'spotify:artist:artist-2', name: 'Pulse Ensemble' },
                  { uri: 'spotify:artist:artist-3', name: 'Analog Horizon' },
                  { uri: 'spotify:artist:artist-4', name: 'Velvet Synthesizer' },
                ],
                album: {
                  name: 'Test Patterns — Collector Edition',
                  uri: 'spotify:album:album-1',
                  images: [{ url: `${baseUrl}/art/album-1-640.svg`, width: 640, height: 640 }],
                },
              },
            },
          });
        }, fake.baseUrl);

        await page.click('#now-playing-trigger');
        const dialog = page.locator('#now-playing-dialog');
        await dialog.waitFor({ state: 'visible' });

        const checkFullscreenLayout = async (expectNotice: boolean) => {
          const metrics = await page.evaluate((withNotice) => {
            const dlg = document.querySelector('#now-playing-dialog') as HTMLElement;
            const rect = (sel: string) => {
              const el = document.querySelector(sel) as HTMLElement | null;
              if (!el) return null;
              const r = el.getBoundingClientRect();
              return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height };
            };
            const noticeEl = withNotice ? (document.querySelector('#notices .notice') as HTMLElement | null) : null;
            return {
              vw: window.innerWidth,
              vh: window.innerHeight,
              dlgScrollHeight: dlg.scrollHeight,
              dlgClientHeight: dlg.clientHeight,
              docScrollWidth: document.documentElement.scrollWidth,
              docClientWidth: document.documentElement.clientWidth,
              notice: noticeEl ? noticeEl.getBoundingClientRect().toJSON() : null,
              topbar: rect('.np-topbar'),
              closeBtn: rect('#np-close-btn'),
              art: rect('#np-art'),
              metaRow: rect('.np-meta-row'),
              title: rect('#np-title'),
              subtitle: rect('#np-subtitle'),
              album: rect('#np-album'),
              addBtn: rect('#np-add-to-playlist-btn'),
              progress: rect('.np-progress'),
              slider: rect('#np-seek-slider'),
              timePos: rect('#np-time-pos'),
              timeDur: rect('#np-time-dur'),
              transport: rect('.np-transport'),
              prevBtn: rect('#np-prev-btn'),
              playBtn: rect('#np-play-pause-btn'),
              nextBtn: rect('#np-next-btn'),
            };
          }, expectNotice);

          expect(metrics.dlgScrollHeight).toBeLessThanOrEqual(metrics.dlgClientHeight + 1);
          expect(metrics.docScrollWidth).toBeLessThanOrEqual(metrics.docClientWidth);

          const requiredBoxes = [
            metrics.topbar,
            metrics.closeBtn,
            metrics.art,
            metrics.metaRow,
            metrics.title,
            metrics.subtitle,
            metrics.album,
            metrics.addBtn,
            metrics.progress,
            metrics.slider,
            metrics.timePos,
            metrics.timeDur,
            metrics.transport,
            metrics.prevBtn,
            metrics.playBtn,
            metrics.nextBtn,
          ];
          for (const box of requiredBoxes) {
            expect(box).toBeTruthy();
            expect(box!.top).toBeGreaterThanOrEqual(-0.5);
            expect(box!.left).toBeGreaterThanOrEqual(-0.5);
            expect(box!.bottom).toBeLessThanOrEqual(metrics.vh + 0.5);
            expect(box!.right).toBeLessThanOrEqual(metrics.vw + 0.5);
          }

          // Square and clearly visible album art.
          expect(Math.abs(metrics.art!.width - metrics.art!.height)).toBeLessThanOrEqual(2);
          expect(metrics.art!.width).toBeGreaterThanOrEqual(expectNotice ? vp.minArtWithNotice : vp.minArtWithNotice + 40);
          expect(metrics.art!.width).toBeLessThanOrEqual(422);

          // Touch targets remain large.
          expect(metrics.playBtn!.width).toBeGreaterThanOrEqual(52);
          expect(metrics.playBtn!.height).toBeGreaterThanOrEqual(52);
          expect(metrics.prevBtn!.width).toBeGreaterThanOrEqual(44);
          expect(metrics.nextBtn!.width).toBeGreaterThanOrEqual(44);

          // Strict vertical ordering with zero overlap.
          if (expectNotice) {
            expect(metrics.notice).toBeTruthy();
            expect(metrics.notice.top).toBeGreaterThanOrEqual(-0.5);
            expect(metrics.notice.bottom).toBeLessThanOrEqual(metrics.topbar!.top + 1);
          }
          expect(metrics.topbar!.bottom).toBeLessThanOrEqual(metrics.art!.top + 1);
          expect(metrics.art!.bottom).toBeLessThanOrEqual(metrics.metaRow!.top + 1);
          expect(metrics.metaRow!.bottom).toBeLessThanOrEqual(metrics.progress!.top + 1);
          expect(metrics.progress!.bottom).toBeLessThanOrEqual(metrics.transport!.top + 1);
        };

        // 1. Without notice
        await checkFullscreenLayout(false);

        // 2. With a visible notice (autoplay blocked warning)
        await page.evaluate(() => {
          (window as any).__fakeSpotifyPlayer.emit('autoplay_failed', { message: 'Autoplay blocked' });
        });
        await page.locator('[data-testid="autoplay-blocked-notice"]').waitFor({ state: 'visible' });
        // Let ResizeObserver update --modal-notices-height on next frame.
        await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
        await checkFullscreenLayout(true);
      } finally {
        await context.close();
      }
    });
  }

  for (const vp of [
    { label: 'iPhone SE with status bar (375x647)', width: 375, height: 647 },
    { label: 'small SE with status bar (320x548)', width: 320, height: 548 },
  ]) {
    it(`renders a taller mobile mini-player with >=52px play, >=44px prev/next, slider spacing, single-line ellipsis, list clearance, and tap-near-play guard at ${vp.label}`, async (ctx) => {
      if (!browser) {
        ctx.skip();
        return;
      }

      const context = await browser.newContext({ viewport: { width: vp.width, height: vp.height } });
      const page = await context.newPage();
      try {
        await signIn(page);

        // Populate search results so the list extends past the viewport and we can verify bottom padding clearance.
        await page.fill('#search-input', 'show');
        await page.click('#search-btn');
        await page.waitForSelector('#search-results .list-row');

        await page.evaluate((baseUrl) => {
          (window as any).__fakeSpotifyPlayer.emit('player_state_changed', {
            paused: false,
            position: 45_000,
            duration: 215_000,
            track_window: {
              current_track: {
                id: 'track-1',
                uri: 'spotify:track:track-1',
                type: 'track',
                media_type: 'audio',
                name: 'Midnight Signal Through Endless Analog Twilight Waves (Extended Mix)',
                artists: [
                  { uri: 'spotify:artist:artist-1', name: 'The Oscillators' },
                  { uri: 'spotify:artist:artist-2', name: 'Pulse Ensemble' },
                ],
                album: {
                  name: 'Test Patterns',
                  uri: 'spotify:album:album-1',
                  images: [{ url: `${baseUrl}/art/album-1-640.svg`, width: 640, height: 640 }],
                },
              },
            },
          });
        }, fake.baseUrl);

        const metrics = await page.evaluate(() => {
          const rect = (sel: string) => {
            const r = document.querySelector(sel)!.getBoundingClientRect();
            return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height };
          };
          const titleEl = document.querySelector('#now-title') as HTMLElement;
          const subEl = document.querySelector('#now-subtitle') as HTMLElement;
          const titleStyle = getComputedStyle(titleEl);
          const subStyle = getComputedStyle(subEl);
          return {
            vw: window.innerWidth,
            vh: window.innerHeight,
            docScrollWidth: document.documentElement.scrollWidth,
            docClientWidth: document.documentElement.clientWidth,
            bar: rect('#player-bar'),
            nowPlaying: rect('#now-playing'),
            title: rect('#now-title'),
            subtitle: rect('#now-subtitle'),
            titleWhiteSpace: titleStyle.whiteSpace,
            titleTextOverflow: titleStyle.textOverflow,
            subWhiteSpace: subStyle.whiteSpace,
            subTextOverflow: subStyle.textOverflow,
            progressRow: rect('.progress-row'),
            slider: rect('#seek-slider'),
            transport: rect('.transport'),
            prev: rect('#prev-btn'),
            play: rect('#play-pause-btn'),
            next: rect('#next-btn'),
          };
        });

        // No horizontal overflow and all mini-player controls stay inside the viewport.
        expect(metrics.docScrollWidth).toBeLessThanOrEqual(metrics.docClientWidth);
        for (const box of [metrics.bar, metrics.nowPlaying, metrics.slider, metrics.prev, metrics.play, metrics.next]) {
          expect(box.top).toBeGreaterThanOrEqual(0);
          expect(box.left).toBeGreaterThanOrEqual(0);
          expect(box.bottom).toBeLessThanOrEqual(metrics.vh + 0.5);
          expect(box.right).toBeLessThanOrEqual(metrics.vw + 0.5);
        }

        // Large touch targets: Play/Pause >= 52px and clearly the largest; Prev/Next >= 44px.
        expect(metrics.play.width).toBeGreaterThanOrEqual(52);
        expect(metrics.play.height).toBeGreaterThanOrEqual(52);
        expect(metrics.prev.width).toBeGreaterThanOrEqual(44);
        expect(metrics.prev.height).toBeGreaterThanOrEqual(44);
        expect(metrics.next.width).toBeGreaterThanOrEqual(44);
        expect(metrics.next.height).toBeGreaterThanOrEqual(44);
        expect(metrics.play.width).toBeGreaterThan(metrics.prev.width);
        expect(metrics.play.height).toBeGreaterThan(metrics.prev.height);
        expect(metrics.play.width).toBeGreaterThan(metrics.next.width);

        // Clear spacing between slider and transport buttons (no crowding/overlap).
        expect(metrics.play.top - metrics.slider.bottom).toBeGreaterThanOrEqual(10);
        expect(metrics.slider.top - metrics.nowPlaying.bottom).toBeGreaterThanOrEqual(8);

        // Single-line title/artist with ellipsis and sensible width even at 320px.
        expect(metrics.titleWhiteSpace).toBe('nowrap');
        expect(metrics.titleTextOverflow).toBe('ellipsis');
        expect(metrics.subWhiteSpace).toBe('nowrap');
        expect(metrics.subTextOverflow).toBe('ellipsis');
        expect(metrics.title.height).toBeLessThanOrEqual(26);
        expect(metrics.subtitle.height).toBeLessThanOrEqual(24);
        expect(metrics.title.width).toBeGreaterThanOrEqual(180);

        // List bottom padding clears the taller mini-player when scrolled all the way down.
        const lastRowClearance = await page.evaluate(() => {
          window.scrollTo(0, document.documentElement.scrollHeight);
          const barRect = document.querySelector('#player-bar')!.getBoundingClientRect();
          const containerRect = document.querySelector('.container')!.getBoundingClientRect();
          const containerPadBottom = parseFloat(getComputedStyle(document.querySelector('.container')!).paddingBottom);
          const groups = document.querySelectorAll('#search-results .result-group');
          const lastGroup = groups[groups.length - 1] as HTMLElement | undefined;
          return {
            barTop: barRect.top,
            barHeight: barRect.height,
            containerPadBottom,
            containerBottom: containerRect.bottom,
            lastGroupBottom: lastGroup ? lastGroup.getBoundingClientRect().bottom : 0,
          };
        });
        expect(lastRowClearance.containerPadBottom).toBeGreaterThanOrEqual(lastRowClearance.barHeight);
        expect(lastRowClearance.lastGroupBottom).toBeLessThanOrEqual(lastRowClearance.barTop + 1);

        const dialog = page.locator('#now-playing-dialog');

        // Tapping NEAR Play (between Prev & Play, between Play & Next, just above Play, just below Play,
        // and to the left/right of Prev/Next on the transport row) must NOT open fullscreen.
        const nearPlayPoints = [
          { x: (metrics.prev.right + metrics.play.left) / 2, y: metrics.play.top + metrics.play.height / 2 },
          { x: (metrics.play.right + metrics.next.left) / 2, y: metrics.play.top + metrics.play.height / 2 },
          { x: metrics.play.left + metrics.play.width / 2, y: metrics.play.top - 6 },
          { x: metrics.play.left + metrics.play.width / 2, y: Math.min(metrics.vh - 2, metrics.play.bottom + 6) },
          { x: Math.max(4, metrics.prev.left - 12), y: metrics.play.top + metrics.play.height / 2 },
          { x: Math.min(metrics.vw - 4, metrics.next.right + 12), y: metrics.play.top + metrics.play.height / 2 },
        ];
        for (const pt of nearPlayPoints) {
          await page.mouse.click(pt.x, pt.y);
          expect(await dialog.isVisible()).toBe(false);
        }

        // Tapping the bar's track/title area still opens fullscreen Now Playing.
        await page.click('#now-playing-trigger');
        await dialog.waitFor({ state: 'visible' });
        await page.click('#np-close-btn');
        await dialog.waitFor({ state: 'hidden' });
      } finally {
        await context.close();
      }
    });
  }
});
