import { createLimiter } from '@shared/async';
import { createLogger } from '@shared/log';
import { THUMBNAIL_EDGE } from '@shared/model';
import { errorMessage } from '@shared/rpc';
import type { ThumbnailSource } from '@shared/worker-api';
import { nativeImage, net, protocol } from 'electron';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { fileResponse } from './file-response';
import type { WorkerHost } from './worker-host';

const log = createLogger('protocols');

/** Origin the production renderer is served from. */
export const APP_ORIGIN = 'app://bundle';

/**
 * Content Security Policy of the renderer. Component styles are injected at runtime, hence
 * `'unsafe-inline'` for styles only. Thumbnails come from the `thumb:` scheme, videos from `media:`.
 */
export function contentSecurityPolicy(devServer: string | null): string {
  const connect = devServer === null ? "'self'" : `'self' ${devServer.replace(/^http/, 'ws')}`;
  return [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' thumb: data:",
    'media-src media:',
    "font-src 'self'",
    `connect-src ${connect}`,
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join('; ');
}

/** Must run before the app is ready. */
export function registerSchemes(): void {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: 'app',
      privileges: { standard: true, secure: true, supportFetchAPI: true, codeCache: true },
    },
    { scheme: 'thumb', privileges: { standard: true, secure: true } },
    // `stream` lets the player start before the whole file is read, and seek with byte ranges.
    { scheme: 'media', privileges: { standard: true, secure: true, stream: true } },
  ]);
}

export function handleProtocols(worker: WorkerHost, rendererRoot: string): void {
  protocol.handle('app', (request) => serveApp(request, rendererRoot));
  protocol.handle('thumb', (request) => serveThumbnail(request, worker));
  protocol.handle('media', (request) => serveVideo(request, worker));
}

/**
 * The file below `root` that an `app://bundle/…` URL names; `null` for another host, or a path
 * that would escape `root`.
 */
export function appFile(url: string, root: string): string | null {
  const parsed = URL.parse(url);
  if (parsed?.host.toLowerCase() !== 'bundle') {
    return null;
  }
  let pathname: string;
  try {
    pathname = decodeURIComponent(parsed.pathname);
  } catch {
    return null;
  }
  const file = path.join(root, path.normalize(pathname).replace(/^[/\\]+/, ''));
  return file === root || file.startsWith(root + path.sep) ? file : null;
}

/** Serves the built Angular app, falling back to `index.html` for client-side routes. */
async function serveApp(request: Request, root: string): Promise<Response> {
  const file = appFile(request.url, root);
  if (file === null) {
    return new Response('Forbidden', { status: 403 });
  }
  const target = file !== root && (await isFile(file)) ? file : path.join(root, 'index.html');
  const response = await net.fetch(pathToFileURL(target).toString());
  if (!target.endsWith('.html')) {
    return response;
  }
  const headers = new Headers(response.headers);
  headers.set('Content-Security-Policy', contentSecurityPolicy(null));
  return new Response(response.body, { status: response.status, headers });
}

const CACHE_HEADERS = { 'Cache-Control': 'private, max-age=31536000, immutable' };
const NOT_FOUND = (): Response => new Response(null, { status: 404 });

/** OS thumbnailers are heavy; a few at a time is plenty. */
const systemThumbnails = createLimiter(4);

/**
 * The file id in `<scheme>://file/<id>` URLs; `null` for another host, or an id that is not one.
 */
export function fileId(url: string): number | null {
  const parsed = URL.parse(url);
  if (parsed?.host.toLowerCase() !== 'file') {
    return null;
  }
  const id = Number(parsed.pathname.slice(1));
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

/** `thumb://file/<id>?v=<mtime>`: the version only busts the renderer's image cache. */
async function serveThumbnail(request: Request, worker: WorkerHost): Promise<Response> {
  const id = fileId(request.url);
  if (id === null) {
    return NOT_FOUND();
  }
  const source = await worker.call('thumbnail', id).catch((error: unknown): ThumbnailSource => {
    log.warn(`Thumbnail ${id} unavailable: ${errorMessage(error)}`);
    return { kind: 'none' };
  });
  switch (source.kind) {
    case 'file': {
      const response = await net.fetch(pathToFileURL(source.path).toString());
      return new Response(response.body, {
        status: response.status,
        headers: { 'Content-Type': 'image/webp', ...CACHE_HEADERS },
      });
    }
    case 'system':
      return renderWithSystem(worker, id, source.sourcePath);
    case 'none':
      return NOT_FOUND();
  }
}

const VIDEO_TYPES: Readonly<Record<string, string>> = {
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mov': 'video/quicktime',
  '.qt': 'video/quicktime',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
};

/** `media://file/<id>?v=<mtime>`: an indexed video, never any other file. */
async function serveVideo(request: Request, worker: WorkerHost): Promise<Response> {
  const id = fileId(request.url);
  const file = id === null ? null : await worker.call('videoPath', id).catch(() => null);
  if (file === null) {
    return NOT_FOUND();
  }
  const type = VIDEO_TYPES[path.extname(file).toLowerCase()] ?? 'application/octet-stream';
  return fileResponse(file, request.headers.get('Range'), type);
}

/** QuickLook (macOS) / Shell thumbnails (Windows): HEIC, camera RAW, codecs ffmpeg lacks… */
async function renderWithSystem(
  worker: WorkerHost,
  id: number,
  sourcePath: string,
): Promise<Response> {
  const png = await systemThumbnails(async () => {
    try {
      const image = await nativeImage.createThumbnailFromPath(sourcePath, {
        width: THUMBNAIL_EDGE,
        height: THUMBNAIL_EDGE,
      });
      return image.isEmpty() ? null : new Uint8Array(image.toPNG());
    } catch {
      return null;
    }
  });
  await worker.call('storeThumbnail', id, png).catch(() => null);
  return png
    ? new Response(png, { headers: { 'Content-Type': 'image/png', ...CACHE_HEADERS } })
    : NOT_FOUND();
}

async function isFile(file: string): Promise<boolean> {
  try {
    return (await stat(file)).isFile();
  } catch {
    return false;
  }
}
