import { defineConfig, devices } from '@playwright/test';

// e2e/global-setup.ts starts Anvil and deploys with scripts/devnet.sh on a free port, then serves the built
// app with `vite preview`; its returned function tears both down. Run with `pnpm e2e` (builds first).
export default defineConfig({
  testDir: './e2e',
  globalSetup: './e2e/global-setup.ts',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 240_000,
  expect: { timeout: 30_000 },
  reporter: [['list']],
  use: { ...devices['Desktop Chrome'], headless: true, trace: 'retain-on-failure' },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
});
