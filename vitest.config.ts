import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

/**
 * Tests for the Electron side (main, worker, shared). Run through Electron's Node runtime
 * (`pnpm test:electron`) so native addons match the app. Renderer tests run via `ng test`.
 */
export default defineConfig({
  resolve: {
    alias: { '@shared': fileURLToPath(new URL('./src/shared', import.meta.url)) },
  },
  test: {
    include: ['src/{main,worker,shared}/**/*.spec.ts'],
    environment: 'node',
    // These tests read and write files, run SQLite and start ffmpeg: on a busy machine, many take
    // longer than the defaults (5 s for a test, 10 s for a hook) though nothing is wrong. A hook
    // cut short leaves a library running while the next test deletes its folders.
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
