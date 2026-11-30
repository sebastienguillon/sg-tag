import { createLogger } from '@shared/log';
import { NEWER_LIBRARY_MESSAGE } from '@shared/worker-api';
import { app, BrowserWindow, dialog, Menu, session } from 'electron';
import path from 'node:path';
import { registerIpc } from './ipc';
import { applicationMenu } from './menu';
import { APP_ORIGIN, contentSecurityPolicy, handleProtocols, registerSchemes } from './protocols';
import { createMainWindow } from './window';
import { WorkerHost } from './worker-host';

const log = createLogger('main');

/** Set by `pnpm dev`: load the renderer from the Angular dev server instead of the bundle. */
const devServer = process.env['SG_TAG_DEV_SERVER_URL'] ?? null;
const rendererUrl = devServer ?? `${APP_ORIGIN}/`;

/** Separate profile (database, thumbnails, window state), e.g. for development or tests. */
const userDataOverride = process.env['SG_TAG_USER_DATA'];
if (userDataOverride !== undefined && userDataOverride !== '') {
  app.setPath('userData', path.resolve(userDataOverride));
}

/** What the app says, before it quits, of a library made by a newer version of SG Tag. */
const NEWER_LIBRARY = {
  title: 'SG Tag cannot open the library',
  detail: NEWER_LIBRARY_MESSAGE,
} as const;

registerSchemes();

if (app.requestSingleInstanceLock()) {
  main().catch((error: unknown) => {
    log.error('Startup failed:', error);
    app.exit(1);
  });
} else {
  app.quit();
}

async function main(): Promise<void> {
  await app.whenReady();
  Menu.setApplicationMenu(applicationMenu());

  // App menu › About SG Tag (macOS). The version is shown once, not as "version (build)".
  app.setAboutPanelOptions({
    applicationName: 'SG Tag',
    applicationVersion: app.getVersion(),
    version: '',
    copyright: 'Copyright © 2026 Sébastien Guillon',
  });

  const dataDir = app.getPath('userData');
  const worker = new WorkerHost({
    entry: path.join(import.meta.dirname, 'worker.js'),
    dataDir,
    resourcesDir: process.resourcesPath,
    appVersion: app.getVersion(),
    onNewerLibrary: () => {
      // Said once: the indexer is not started again. It has closed the library, so nothing is left
      // to end cleanly.
      dialog.showErrorBox(NEWER_LIBRARY.title, NEWER_LIBRARY.detail);
      app.exit(1);
    },
  });
  worker.start();

  handleProtocols(worker, path.join(app.getAppPath(), 'dist', 'renderer', 'browser'));
  registerIpc(worker, new URL(rendererUrl).origin, dataDir);
  hardenSession();

  const openWindow = (): BrowserWindow =>
    createMainWindow({ url: rendererUrl, preload: path.join(import.meta.dirname, 'preload.cjs') });
  let window = openWindow();

  app.on('second-instance', () => {
    // On macOS the app stays open once its last window is closed.
    if (window.isDestroyed()) {
      window = openWindow();
    }
    if (window.isMinimized()) {
      window.restore();
    }
    window.focus();
  });
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      window = openWindow();
    }
  });
  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
      app.quit();
    }
  });

  let stopped = false;
  app.on('before-quit', (event) => {
    if (stopped) {
      return;
    }
    // Let the indexer close its database cleanly before exiting.
    event.preventDefault();
    stopped = true;
    void worker.stop().finally(() => {
      app.quit();
    });
  });
}

function hardenSession(): void {
  session.defaultSession.setPermissionRequestHandler((_webContents, _permission, callback) => {
    callback(false);
  });
  session.defaultSession.setPermissionCheckHandler(() => false);
  if (devServer !== null) {
    // In production the `app:` protocol handler sets the CSP; here the dev server's responses need it.
    session.defaultSession.webRequest.onHeadersReceived(
      { urls: [`${devServer}/*`] },
      (details, callback) => {
        callback({
          responseHeaders: {
            ...details.responseHeaders,
            'Content-Security-Policy': [contentSecurityPolicy(devServer)],
          },
        });
      },
    );
  }
}
