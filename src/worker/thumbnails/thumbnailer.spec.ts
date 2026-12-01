import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MediaInfo } from '../library/files-repository';
import { ThumbState } from '../library/files-repository';
import type { TestLibrary } from '../testing/test-library';
import { createTestLibrary } from '../testing/test-library';
import { renderImage, renderVideo } from './renderers';
import { Thumbnailer } from './thumbnailer';

// sharp and ffmpeg as the test says: a render runs until it lets it end.
vi.mock('./renderers', () => ({
  renderImage: vi.fn(),
  renderVideo: vi.fn(),
  renderWithFfmpeg: vi.fn(),
  encodeThumbnail: vi.fn(),
}));

/** The disk and a render worker: slow when the machine is busy. */
const WAIT = { timeout: 10_000 };
const PHOTO: MediaInfo = { width: 4, height: 3, durationMs: null, codec: null };

describe('Thumbnailer', () => {
  let cacheDir: string;
  let library: TestLibrary;
  let thumbnailer: Thumbnailer;

  beforeEach(async () => {
    cacheDir = await mkdtemp(path.join(os.tmpdir(), 'sg-tag-thumbnails-'));
    library = createTestLibrary();
    thumbnailer = new Thumbnailer({
      files: library.files,
      cacheDir,
      tools: { ffmpeg: 'ffmpeg', ffprobe: null },
      isOnline: () => true,
      offlineRootIds: () => [],
      onRendered: () => undefined,
      onSettled: () => undefined,
    });
  });

  afterEach(async () => {
    await thumbnailer.stop();
    vi.mocked(renderImage).mockReset();
    vi.mocked(renderVideo).mockReset();
    await rm(cacheDir, { recursive: true, force: true });
  });

  it('waits, as it stops, for the render running, and keeps the thumbnail it made', async () => {
    const rendered = Promise.withResolvers<MediaInfo>();
    vi.mocked(renderImage).mockReturnValueOnce(rendered.promise);
    const id = library.addFile('photo.jpg');
    const thumbnail = thumbnailer.thumbnail(id);
    await vi.waitFor(() => {
      expect(renderImage).toHaveBeenCalled();
    }, WAIT);

    let stopped = false;
    const stopping = thumbnailer.stop().then(() => {
      stopped = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(stopped).toBe(false);

    rendered.resolve(PHOTO);
    await stopping;
    expect(library.files.thumbInfo(id)?.thumbState).toBe(ThumbState.ready);
    expect(await thumbnail).toEqual({ kind: 'file', path: thumbnailer.pathFor(id) });
    // Stopped: nothing more is rendered.
    expect(await thumbnailer.thumbnail(library.addFile('later.jpg'))).toEqual({ kind: 'none' });
    expect(renderImage).toHaveBeenCalledTimes(1);
  });

  it('stops ffmpeg as it stops, and leaves the video to render next time', async () => {
    let signal: AbortSignal | undefined;
    vi.mocked(renderVideo).mockImplementationOnce((_ffmpeg, _ffprobe, _source, _target, given) => {
      signal = given;
      return new Promise((_resolve, reject) => {
        given.addEventListener('abort', () => {
          reject(given.reason as Error);
        });
      });
    });
    const id = library.addFile('clip.mp4');
    const thumbnail = thumbnailer.thumbnail(id);
    await vi.waitFor(() => {
      expect(signal).toBeDefined();
    }, WAIT);

    await thumbnailer.stop();
    expect(signal?.aborted).toBe(true);
    expect(await thumbnail).toEqual({ kind: 'none' });
    // Not failed: rendered when the library opens again.
    expect(library.files.thumbInfo(id)?.thumbState).toBe(ThumbState.pending);
  });
});
