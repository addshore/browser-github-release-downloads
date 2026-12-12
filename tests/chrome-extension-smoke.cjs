const assert = require('node:assert/strict');
const { mkdir, mkdtemp, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { chromium } = require('playwright');

const fixtureUrl = 'https://github.com/extension-ci/smoke/releases/tag/v1';
const assetPath = '/extension-ci/smoke/releases/download/v1/example.zip';
const liveUrl = 'https://github.com/huggle/huggle3-qt-lx/releases/tag/3.4.13';

async function main() {
  assert(process.argv[2], 'Pass the extracted Chrome ZIP directory');
  assert(process.argv[3], 'Pass a directory for smoke test screenshots');
  const extensionDir = resolve(process.argv[2]);
  const screenshots = resolve(process.argv[3]);
  await mkdir(screenshots, { recursive: true });
  const profile = await mkdtemp(join(tmpdir(), 'release-counts-chrome-'));
  let context;
  try {
    context = await chromium.launchPersistentContext(profile, {
      channel: 'chromium',
      viewport: { width: 1440, height: 1000 },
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
    // Scrolling the heading into view isn't enough: GitHub can load the rows lazily.
    const assets = live.locator('details').filter({
      has: live.locator('summary').filter({ hasText: /\bAssets\b/ }),
    }).first();
    const summary = assets.locator('summary').first();
    await summary.scrollIntoViewIfNeeded({ timeout: 10000 });
    if (await assets.getAttribute('open') === null) await summary.click();
    const firstDownload = assets.locator('a[href*="/releases/download/"]').first();
    await firstDownload.waitFor({ state: 'visible', timeout: 20000 });
    const counters = assets.locator('.githubdownloadscounter:visible');
    await counters.first().waitFor({ state: 'visible', timeout: 20000 });
    const liveRows = await counters.evaluateAll(nodes => nodes.map(counter => ({
      asset: counter.closest('.Box-row')?.querySelector('a[href*="/releases/download/"]')?.textContent.trim(),
      downloads: counter.textContent.trim(),
    })));
    assert(liveRows.some(row => row.asset && /^\d[\d,. ]*$/.test(row.downloads)),
      'Expected a numeric count attached to a live downloadable asset');
    console.log('Live download counters:', JSON.stringify(liveRows));

    // Capture the whole panel instead of a viewport that can cut off the rows.
    await assets.screenshot({
      path: join(screenshots, 'live-github-release-with-counters.png'),
      animations: 'disabled',
    });
    const visibleCounters = assets.locator('.githubdownloadscounter:visible');
    console.log('Visible counters in the live screenshot:', await visibleCounters.count());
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
    await fixture.screenshot({ path: join(screenshots, 'controlled-counter-fixture.png'), animations: 'disabled' });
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
