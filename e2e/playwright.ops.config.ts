import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './ops',
  testMatch: 'disable-email-channel.spec.ts',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: 'list',
  timeout: 120_000,
});
