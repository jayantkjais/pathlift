import { chromium } from 'playwright-core';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

export async function withBrowser(run) {
  const dir = await mkdtemp(join(tmpdir(), 'pathlift-tests-'));
  let browser;
  try {
    browser = await chromium.launch({
      ...(process.env.CHROME_BIN
        ? { executablePath: process.env.CHROME_BIN }
        : { channel: 'chrome' }),
      headless: true,
      artifactsDir: dir,
      downloadsPath: dir,
      args: [
        '--disable-background-networking',
        '--disable-sync',
        '--disable-component-update',
        '--disable-crash-reporter',
        '--disable-breakpad',
        '--no-first-run',
        '--disk-cache-dir=' + join(dir, 'cache'),
        '--crash-dumps-dir=' + join(dir, 'crashes'),
      ],
    });
    await run(browser, dir);
  } finally {
    await browser?.close();
    await rm(dir, { recursive: true, force: true });
  }
}
