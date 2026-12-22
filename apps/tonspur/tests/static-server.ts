import { existsSync, readFileSync, statSync } from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as path from 'node:path';

export interface AppRuntimeConfig {
  clientId: string;
  redirectUri: string;
  accountsBase: string;
  apiBase: string;
  sdkUrl: string;
}

export interface StaticWebServer {
  baseUrl: string;
  redirectUri: string;
  close(): Promise<void>;
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml; charset=utf-8',
};

const STATIC_ASSET_RE = /\.(?:js|mjs|css|json|map|svg|png|jpe?g|gif|webp|ico|woff2?|ttf|webmanifest)$/i;

export async function startStaticWebServer(
  webDir: string,
  buildConfig: (origin: string) => AppRuntimeConfig,
): Promise<StaticWebServer> {
  let origin = '';

  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url || '/', origin);
    const pathname = reqUrl.pathname;

    if (pathname === '/healthz') {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('ok\n');
      return;
    }

    if (pathname === '/config.json') {
      const cfg = buildConfig(origin);
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(JSON.stringify(cfg));
      return;
    }

    const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    const candidate = path.resolve(webDir, rel);
    const insideWebDir = candidate.startsWith(path.resolve(webDir) + path.sep);
    const existsAsFile = insideWebDir && existsSync(candidate) && statSync(candidate).isFile();

    if (!existsAsFile && STATIC_ASSET_RE.test(pathname)) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found\n');
      return;
    }

    const target = existsAsFile ? candidate : path.join(webDir, 'index.html');

    const ext = path.extname(target);
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
    res.end(readFileSync(target));
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  origin = `http://127.0.0.1:${port}`;

  return {
    baseUrl: origin,
    redirectUri: `${origin}/callback`,
    close() {
      return new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    },
  };
}
