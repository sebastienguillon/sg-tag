import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { appFile, fileId } from './protocols';

vi.mock('electron', () => ({ nativeImage: {}, net: {}, protocol: {} }));

describe('appFile', () => {
  const root = path.resolve('/app/dist/renderer/browser');

  it('maps app URLs to the files of the bundle', () => {
    expect(appFile('app://bundle/main-ABC.js', root)).toBe(path.join(root, 'main-ABC.js'));
    expect(appFile('app://bundle/media/Inter%20Variable.woff2', root)).toBe(
      path.join(root, 'media', 'Inter Variable.woff2'),
    );
    expect(appFile('app://bundle/', root)).toBe(root);
  });

  it('never leaves the bundle', () => {
    for (const url of [
      'app://bundle/../../secret.txt',
      'app://bundle/%2e%2e/%2e%2e/secret.txt',
      'app://bundle/..%2F..%2Fsecret.txt',
      'app://bundle/..%5C..%5Csecret.txt',
      'app://bundle/C:/Windows/win.ini',
    ]) {
      const file = appFile(url, root);
      expect(file === root || file?.startsWith(root + path.sep), url).toBe(true);
    }
    expect(appFile('app://other/main.js', root)).toBeNull();
    expect(appFile('app://bundle/%E0%A4%A', root)).toBeNull();
  });
});

describe('fileId', () => {
  it('reads the id of a thumbnail or a video', () => {
    expect(fileId('thumb://file/42')).toBe(42);
    expect(fileId('thumb://file/42?v=1700000000000')).toBe(42);
    expect(fileId('media://file/7?v=1700000000000')).toBe(7);
  });

  it('refuses URLs of another shape', () => {
    expect(fileId('thumb://other/42')).toBeNull();
    expect(fileId('thumb://file/')).toBeNull();
    expect(fileId('thumb://file/photo.jpg')).toBeNull();
    expect(fileId('thumb://file/0')).toBeNull();
    expect(fileId('thumb://file/42/43')).toBeNull();
    expect(fileId('not a url')).toBeNull();
  });
});
