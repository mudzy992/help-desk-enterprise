import { defineConfig } from '@playwright/test';

/*
  The offline harness for the E2E layer: no stack, no browser, ~50 s.

  `testIgnore` keeps the fixtures out. `unit/fixtures/watchdog/` holds a spec that
  sleeps for two minutes on purpose — it is the run `run-e2e-watchdog.spec.ts` asks
  the wrapper to end, and collecting it here would make the harness itself hang for
  two minutes and then fail (2026-12-11: 49 collected, 1 failed, from exactly this).
*/
export default defineConfig({
  testDir: '.',
  testMatch: '*.spec.ts',
  testIgnore: ['fixtures/**'],
  workers: 1,
  retries: 0,
});
