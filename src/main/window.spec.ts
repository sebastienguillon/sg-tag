import { FFMPEG_DOWNLOAD_PAGE, FFMPEG_RELEASES_URL } from '@shared/ffmpeg-version';
import { describe, expect, it, vi } from 'vitest';
import { createMainWindow, originOf } from './window';

type OpenHandler = (details: { readonly url: string }) => { readonly action: 'allow' | 'deny' };
type NavigateListener = (event: { readonly preventDefault: () => void }, target: string) => void;

/** Just what `createMainWindow` uses of a window; the last one made is kept. */
const electron = vi.hoisted(() => {
  class FakeWindow {
    static last: FakeWindow | null = null;
    openHandler: OpenHandler | null = null;
    willNavigate: NavigateListener | null = null;
    readonly webContents = {
      setWindowOpenHandler: (handler: OpenHandler): void => {
        this.openHandler = handler;
      },
      // Zooming listens here too (see zoom.ts).
      on: (name: string, listener: NavigateListener): void => {
        if (name === 'will-navigate') {
          this.willNavigate = listener;
        }
      },
    };

    constructor() {
      FakeWindow.last = this;
    }

    once(): void {
      // Never shown.
    }

    loadURL(): Promise<void> {
      return Promise.resolve();
    }
  }
  return { FakeWindow, openExternal: vi.fn(() => Promise.resolve()) };
});

vi.mock('electron', () => ({
  BrowserWindow: electron.FakeWindow,
  nativeTheme: { shouldUseDarkColors: false },
  shell: { openExternal: electron.openExternal },
}));

describe('originOf', () => {
  it('gives the scheme and host of the app and of the dev server', () => {
    expect(originOf('app://bundle/index.html')).toBe('app://bundle');
    expect(originOf('APP://Bundle/settings?x=1')).toBe('app://bundle');
    expect(originOf('http://localhost:4317/')).toBe('http://localhost:4317');
  });

  it('tells other pages apart, where URL.origin would say "null" for all of them', () => {
    const app = originOf('app://bundle/');
    for (const url of [
      'file:///C:/Users/Seb/Pictures/%C3%A9t%C3%A9.jpg',
      'file:///home/seb/photo.jpg',
      'data:text/html,<p>hi</p>',
      'about:blank',
      'app://other/',
      'http://localhost:4200/',
    ]) {
      expect(originOf(url), url).not.toBe(app);
    }
    expect(originOf('not a url')).toBeNull();
  });
});

describe('createMainWindow', () => {
  const open = (): InstanceType<typeof electron.FakeWindow> => {
    createMainWindow({ url: 'app://bundle/', preload: '/app/preload.cjs' });
    const window = electron.FakeWindow.last;
    if (window === null) {
      throw new Error('No window was made.');
    }
    return window;
  };

  it('opens the page the interface links to in the default browser, and nothing else', () => {
    const window = open();
    electron.openExternal.mockClear();
    expect(window.openHandler?.({ url: FFMPEG_DOWNLOAD_PAGE })).toEqual({ action: 'deny' });
    expect(electron.openExternal).toHaveBeenCalledExactlyOnceWith(FFMPEG_DOWNLOAD_PAGE);

    electron.openExternal.mockClear();
    for (const url of [
      `${FFMPEG_DOWNLOAD_PAGE}#build-windows`,
      FFMPEG_RELEASES_URL,
      'https://example.com/',
      'file:///C:/Windows/System32/calc.exe',
      'app://bundle/settings',
    ]) {
      expect(window.openHandler?.({ url }), url).toEqual({ action: 'deny' });
    }
    expect(electron.openExternal).not.toHaveBeenCalled();
  });

  it('never leaves the pages of the app', () => {
    const window = open();
    const navigate = (target: string): boolean => {
      const preventDefault = vi.fn();
      window.willNavigate?.({ preventDefault }, target);
      return preventDefault.mock.calls.length === 0;
    };
    expect(navigate('app://bundle/index.html')).toBe(true);
    expect(navigate(FFMPEG_DOWNLOAD_PAGE)).toBe(false);
    expect(navigate('file:///home/seb/photo.jpg')).toBe(false);
    expect(navigate('data:text/html,<p>hi</p>')).toBe(false);
  });
});
