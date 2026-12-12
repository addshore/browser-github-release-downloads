const assert = require('node:assert/strict');
const { mkdtemp, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { chromium } = require('playwright');

const fixtureUrl = 'https://github.com/extension-ci/smoke/releases/tag/v1';
const assetPath = '/extension-ci/smoke/releases/download/v1/example.zip';
const liveUrl = 'https://github.com/huggle/huggle3-qt-lx/releases/tag/3.4.13';

async function main() {
  assert(process.argv[2], 'Pass the extracted Chrome ZIP directory');
  const extensionDir = resolve(process.argv[2]);
  const profile = await mkdtemp(join(tmpdir(), 'release-counts-chrome-'));
  let context;
  try {
    context = await chromium.launchPersistentContext(profile, {
      channel: 'chromium',
      args: [
        '--disable-extensions-except=' + extensionDir,
        '--load-extension=' + extensionDir,
      ],
    });

    // Confirm that the actual built package injects its script on a public release page.
    // Do not require the live download count or GitHub's current asset-row layout here.
    const live = await context.newPage();
    const response = await live.goto(liveUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
    assert(response?.ok(), 'Public GitHub release page returned HTTP ' + response?.status());
    await live.locator('script[src^="chrome-extension://"][src$="/scripts/injected.js"]')
      .waitFor({ state: 'attached', timeout: 10000 });
    await live.close();
    console.log('Built extension injected on a live GitHub release page');

    // Stable rendering assertion independent of live API counters and rate limits.
    const fixture = await context.newPage();
    await fixture.route(fixtureUrl, route => route.fulfill({
      contentType: 'text/html',
      body: '<!doctype html><head><meta name="octolytics-dimension-repository_nwo" content="extension-ci/smoke"></head>' +
        '<body><div class="Box-row"><div><a href="' + assetPath + '">example.zip</a></div>' +
        '<div><span>1 MB</span></div></div></body>',
    }));
    await fixture.route('https://api.github.com/repos/extension-ci/smoke/releases*', route => route.fulfill({
      headers: { 'access-control-allow-origin': 'https://github.com' },
      json: [{ assets: [{ browser_download_url: 'https://github.com' + assetPath, download_count: 42 }] }],
    }));
    await fixture.goto(fixtureUrl, { waitUntil: 'domcontentloaded', timeout: 10000 });
    const count = fixture.locator('.Box-row .githubdownloadscounter');
    await count.waitFor({ state: 'visible', timeout: 10000 });
    assert.equal((await count.textContent()).trim(), '42');
    console.log('Built extension rendered the expected count on the release fixture');
  } finally {
    try {
      await context?.close();
    } finally {
      await rm(profile, { recursive: true, force: true });
    }
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
