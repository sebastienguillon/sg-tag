import { renameSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { MockInstance } from 'vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FileRecord, FilesRepository } from '../library/files-repository';
import { ThumbState } from '../library/files-repository';
import type { RootRecord } from '../library/roots-repository';
import type { TestLibrary } from '../testing/test-library';
import { createTestLibrary } from '../testing/test-library';
import type * as Fingerprint from './fingerprint';
import { fingerprint } from './fingerprint';
import { Fingerprinter } from './fingerprinter';

// The real `fingerprint`, watched: the order in which the files start to be read.
vi.mock('./fingerprint', async (importOriginal) => {
  const original = await importOriginal<typeof Fingerprint>();
  return { ...original, fingerprint: vi.fn(original.fingerprint) };
});

/** Every file holds its own name, padded to the same size. */
const SIZE = 64;
/** Longer than `vi.waitFor`'s 1 s: the disk is slow when the machine is busy. */
const WAIT = { timeout: 10_000 };

interface IndexOptions {
  readonly mtimeMs?: number;
  /** Defaults to a done thumbnail: what background work waits for. */
  readonly thumb?: ThumbState;
  readonly root?: RootRecord;
}

describe('Fingerprinter', () => {
  let dir: string;
  let library: TestLibrary;
  let root: RootRecord;
  let offline: Set<number>;
  let fingerprinter: Fingerprinter;
  let setFingerprint: MockInstance<FilesRepository['setFingerprint']>;
  let clock: number;

  const file = (relative: string): string => path.join(dir, ...relative.split('/'));
  const write = async (relative: string): Promise<void> => {
    await mkdir(path.dirname(file(relative)), { recursive: true });
    await writeFile(file(relative), relative.padEnd(SIZE));
  };
  const record = (relative: string, mtimeMs = clock++, at = root): FileRecord => ({
    rootId: at.id,
    path: file(relative),
    dir: path
      .relative(at.path, path.dirname(file(relative)))
      .split(path.sep)
      .join('/'),
    name: path.basename(relative),
    ext: 'jpg',
    kind: 'image',
    size: SIZE,
    mtimeMs,
    birthtimeMs: null,
    fileId: null,
  });
  /** Indexes a file, on disk or not, and returns its id. Later files are newer. */
  const index = (relative: string, options: IndexOptions = {}): number => {
    const id = library.files.insert(record(relative, options.mtimeMs, options.root));
    library.files.setThumb(id, options.thumb ?? ThumbState.ready);
    return id;
  };
  const add = async (relative: string, options: IndexOptions = {}): Promise<number> => {
    await write(relative);
    return index(relative, options);
  };
  /** Names of the files fingerprinted so far, in order. */
  const stored = (): string[] =>
    setFingerprint.mock.calls.map(([target]) => path.basename(target.path));
  /** Names of the files that started to be read so far, in order. */
  const started = (): string[] =>
    vi.mocked(fingerprint).mock.calls.map(([filePath]) => path.basename(filePath));
  const fingerprintOf = (relative: string): string | null =>
    library.files.findByPath(file(relative))?.fingerprint ?? null;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'sg-tag-prints-'));
    library = createTestLibrary();
    root = library.roots.insert(dir);
    offline = new Set();
    clock = 1_000;
    vi.mocked(fingerprint).mockClear();
    setFingerprint = vi.spyOn(library.files, 'setFingerprint');
    fingerprinter = new Fingerprinter({
      files: library.files,
      offlineRootIds: () => [...offline],
    });
  });

  afterEach(async () => {
    await fingerprinter.stop();
    await rm(dir, { recursive: true, force: true });
  });

  it('fingerprints files in the background once their thumbnail is done, newest first', async () => {
    const ready = await add('ready.jpg', { mtimeMs: 1_000, thumb: ThumbState.pending });
    const system = await add('system.jpg', { mtimeMs: 3_000, thumb: ThumbState.pending });
    const failed = await add('failed.jpg', { mtimeMs: 2_000, thumb: ThumbState.pending });
    await add('pending.jpg', { mtimeMs: 4_000, thumb: ThumbState.pending });
    fingerprinter.startBackground();

    // Thumbnails from the OS, or none at all, are done too.
    library.files.setThumb(ready, ThumbState.ready);
    library.files.setThumb(system, ThumbState.system);
    library.files.setThumb(failed, ThumbState.failed);
    fingerprinter.wake();

    await vi.waitFor(() => {
      expect(stored()).toEqual(['system.jpg', 'failed.jpg', 'ready.jpg']);
    }, WAIT);
    expect(fingerprintOf('system.jpg')).not.toBeNull();
    expect(fingerprintOf('pending.jpg')).toBeNull();
  });

  it('skips files on drives that are not connected', async () => {
    const away = library.roots.insert(file('away'));
    await add('here.jpg');
    await add('away/away.jpg', { root: away });
    offline.add(away.id);
    fingerprinter.startBackground();
    await vi.waitFor(() => {
      expect(stored()).toEqual(['here.jpg']);
    }, WAIT);

    offline.delete(away.id);
    fingerprinter.retryFailed();
    await vi.waitFor(() => {
      expect(stored()).toEqual(['here.jpg', 'away.jpg']);
    }, WAIT);
  });

  it('fingerprints tagged files ahead of background work, and only them', async () => {
    for (const name of ['1.jpg', '2.jpg', '3.jpg', '4.jpg', '5.jpg']) {
      await add(name);
    }
    const tagged = await add('tagged.jpg', { thumb: ThumbState.pending });
    const untagged = await add('untagged.jpg', { thumb: ThumbState.pending });
    library.tags.addToFiles([tagged], ['keep']);

    fingerprinter.startBackground();
    fingerprinter.prioritize([tagged, untagged]);

    await vi.waitFor(() => {
      expect(stored()).toHaveLength(6);
    }, WAIT);
    expect(stored()).toContain('tagged.jpg');
    // Ahead of the background files that waited: it starts to be read before the last of them.
    // Which is read to the end first is left to the system. The tagged file and a background file
    // are read at once, and under load Windows was seen to take 20 to 75 ms to open the tagged
    // file while the four files that waited were read in 1 to 6 ms each: its fingerprint was then
    // stored last, though it had started to be read second.
    expect(started().at(-1)).toBe('1.jpg');
    expect(fingerprintOf('untagged.jpg')).toBeNull();
  });

  it('leaves an unreadable file alone until it changes or a drive comes back', async () => {
    index('retried.jpg', { mtimeMs: 5_000 });
    const woken = index('woken.jpg', { mtimeMs: 4_000 });
    await add('first.jpg', { mtimeMs: 1_000 });
    fingerprinter.startBackground();
    await vi.waitFor(() => {
      expect(stored()).toEqual(['first.jpg']);
    }, WAIT);

    // Readable now, but not tried again on mere new work.
    await write('retried.jpg');
    await write('woken.jpg');
    await add('second.jpg', { mtimeMs: 2_000 });
    fingerprinter.wake();
    await vi.waitFor(() => {
      expect(stored()).toEqual(['first.jpg', 'second.jpg']);
    }, WAIT);

    fingerprinter.wake([woken]);
    await vi.waitFor(() => {
      expect(stored()).toEqual(['first.jpg', 'second.jpg', 'woken.jpg']);
    }, WAIT);

    fingerprinter.retryFailed();
    await vi.waitFor(() => {
      expect(stored()).toEqual(['first.jpg', 'second.jpg', 'woken.jpg', 'retried.jpg']);
    }, WAIT);
  });

  it('reads a file renamed while it was queued where it is now', async () => {
    const moved = await add('before.jpg', { mtimeMs: 1_000 });
    await add('newer.jpg', { mtimeMs: 2_000 });

    // newer.jpg is being read; before.jpg waits with the path it had.
    fingerprinter.startBackground();
    renameSync(file('before.jpg'), file('after.jpg'));
    library.files.relocate(moved, record('after.jpg', 1_000));
    fingerprinter.wake([moved]);

    await vi.waitFor(() => {
      expect(fingerprintOf('after.jpg')).not.toBeNull();
    }, WAIT);
  });

  it('reads a tagged file renamed while it was queued where it is now, without waiting for its thumbnail', async () => {
    await add('background.jpg');
    const first = await add('first.jpg', { thumb: ThumbState.pending });
    const moved = await add('before.jpg', { mtimeMs: 1_000, thumb: ThumbState.pending });
    library.tags.addToFiles([first, moved], ['keep']);

    // background.jpg and first.jpg are being read; before.jpg waits with the path it had.
    fingerprinter.startBackground();
    fingerprinter.prioritize([first]);
    fingerprinter.prioritize([moved]);
    renameSync(file('before.jpg'), file('after.jpg'));
    library.files.relocate(moved, record('after.jpg', 1_000));
    fingerprinter.prioritize([moved]);
    fingerprinter.wake([moved]);

    await vi.waitFor(() => {
      expect(fingerprintOf('after.jpg')).not.toBeNull();
    }, WAIT);
  });

  it('stops refilling background work', async () => {
    await add('a.jpg');
    fingerprinter.startBackground();
    await vi.waitFor(() => {
      expect(stored()).toEqual(['a.jpg']);
    }, WAIT);

    await fingerprinter.stop();
    await add('b.jpg');
    fingerprinter.wake();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(stored()).toEqual(['a.jpg']);
  });

  it('lets the files being read finish as it stops, and reads no more', async () => {
    const real = await vi.importActual<typeof Fingerprint>('./fingerprint');
    await add('a.jpg', { mtimeMs: 2_000 });
    await add('b.jpg', { mtimeMs: 1_000 });
    const reading = Promise.withResolvers<undefined>();
    vi.mocked(fingerprint).mockImplementationOnce(async (filePath, size) => {
      await reading.promise;
      return real.fingerprint(filePath, size);
    });
    // One background file at a time: a.jpg is read, b.jpg waits.
    fingerprinter.startBackground();
    await vi.waitFor(() => {
      expect(started()).toEqual(['a.jpg']);
    }, WAIT);

    let stopped = false;
    const stopping = fingerprinter.stop().then(() => {
      stopped = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(stopped).toBe(false);
    reading.resolve(undefined);
    await stopping;
    // Stored before the library can close its database.
    expect(stored()).toEqual(['a.jpg']);
    expect(started()).toEqual(['a.jpg']);
  });
});
