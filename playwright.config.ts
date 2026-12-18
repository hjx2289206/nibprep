import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './tests/e2e',
  timeout: 30_000,
  retries: 0,
  workers: 1,
  reporter: [['list']],
  use: {
    baseURL: 'http://127.0.0.1:5296',
    channel: 'chrome',
    headless: true,
    launchOptions: {
      args: ['--autoplay-policy=no-user-gesture-required'],
    },
  },
  webServer: [
    {
      command: 'tsx tests/e2e/server.ts',
      url: 'http://127.0.0.1:3196/api/health',
      reuseExistingServer: false,
      timeout: 20_000,
    },
    {
      command: 'INKPREP_API_ORIGIN=http://127.0.0.1:3196 vite --config web/vite.config.ts --host 127.0.0.1 --port 5296 --strictPort',
      url: 'http://127.0.0.1:5296',
      reuseExistingServer: false,
      timeout: 20_000,
    },
  ],
});
