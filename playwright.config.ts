import { defineConfig, devices } from '@playwright/test';

/**
 * Playwright configuration for the SauceDemo E2E suite.
 * Docs: https://playwright.dev/docs/test-configuration
 */
export default defineConfig({
  testDir: './tests',
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  workers: process.env.CI ? 2 : undefined,

  reporter: [
    // Full technical report (traces, screenshots, video)
    ['html', { open: 'never', outputFolder: 'playwright-report' }],
    // One-page summary for non-engineers. In CI it becomes the GitHub Pages
    // home page and the HTML report above is published under /details.
    [
      './reporters/executive-reporter.ts',
      {
        outputFolder: 'executive-report',
        title: 'SauceDemo E2E test results',
        detailsUrl: process.env.CI ? 'details/index.html' : '../playwright-report/index.html',
      },
    ],
    ['list'],
  ],

  use: {
    baseURL: 'https://www.saucedemo.com',
    trace: 'on-first-retry',
    screenshot: 'only-on-failure',
    video: 'retain-on-failure',
  },

  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
    },
    {
      name: 'firefox',
      use: { ...devices['Desktop Firefox'] },
    },
    {
      name: 'webkit',
      use: { ...devices['Desktop Safari'] },
    },
    {
      name: 'mobile-chrome',
      use: { ...devices['Pixel 7'] },
    },
  ],
});
