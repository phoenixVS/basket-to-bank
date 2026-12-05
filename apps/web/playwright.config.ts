import { defineConfig, devices } from '@playwright/test';

/**
 * End-to-end tests against the full local stack (API + worker + web + Postgres + Mailpit).
 * Start infrastructure first: `docker compose up -d && pnpm db:migrate && pnpm db:reset`.
 * The web/API/worker processes are started automatically unless already running.
 */
export default defineConfig({
  testDir: './e2e',
  timeout: 60_000,
  fullyParallel: false,
  retries: 0,
  use: { baseURL: 'http://localhost:5173', trace: 'retain-on-failure' },
  projects: [
    { name: 'desktop', use: { ...devices['Desktop Chrome'] } },
    { name: 'mobile', use: { ...devices['Pixel 7'] } },
  ],
  webServer: {
    command: 'pnpm --dir ../.. dev',
    url: 'http://localhost:5173',
    reuseExistingServer: true,
    timeout: 60_000,
  },
});
