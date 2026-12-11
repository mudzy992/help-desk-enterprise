import { defineConfig } from '@playwright/test';

/*
  Fixture for `unit/run-e2e-watchdog.spec.ts`: one spec that outlives every bound
  the wrapper has, so the test can watch the wrapper end the run instead of the
  run ending the wrapper. `testDir` points at this directory (not at `unit/`), and
  the unit config's `testMatch: '*.spec.ts'` does not cross directories, so this
  file is never collected as a test of its own.
*/
export default defineConfig({
  testDir: __dirname,
  testMatch: 'sleep.spec.ts',
  workers: 1,
  retries: 0,
  timeout: 120_000,
});
