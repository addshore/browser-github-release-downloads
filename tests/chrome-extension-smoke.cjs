const assert = require('node:assert/strict');
const { mkdir, mkdtemp, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { chromium } = require('playwright');

const fixtureUrl = 'https://github.com/extension-ci/smoke/releases/tag/v1';
const assetPath = '/extension-ci/smoke/releases/download/v1/example.zip';
const liveSamples = [
  ['huggle', 'https://github.com/huggle/huggle3-qt-lx/releases/tag/3.4.13'],
  ['jq', 'https://github.com/jqlang/jq/releases/tag/jq-1.7.1'],
  ['ripgrep', 'https://github.com/BurntSushi/ripgrep/releases/tag/14.1.1'],
];

async function captureLiveRelease(context, screenshots, label, liveUrl) {
  // Confirm that the actual built package injects its script on a public release page.
  const live = await context.newPage();
  live.on('console', message => {
    if (message.text().includes('[GitHub Release Downloads]')) console.log(label, message.text());
  });
  live.on('response', response => {
    if (response.url().startsWith('https://api.github.com/repos/')) {
      console.log(label, 'release API:', response.status(), response.url());
    }
  });
  live.on('requestfailed', request => {
    if (request.url().startsWith('https://api.github.com/repos/')) {
      console.log(label, 'release API request failed:', request.failure()?.errorText);
    }
  });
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
  console.log(label, 'repository metadata and first asset:', await live.evaluate(() => ({
    url: location.href,
    repositoryMeta: [...document.querySelectorAll('meta[name="octolytics-dimension-repository_nwo"]')]
      .map(meta => meta.content),
    firstAsset: document.querySelector('a[href*="/releases/download/"]')?.getAttribute('href'),
  })));
  const counters = assets.locator('.githubdownloadscounter:visible');
  await counters.first().waitFor({ state: 'visible', timeout: 20000 });
  const liveRows = await counters.evaluateAll(nodes => nodes.map(counter => ({
    asset: counter.closest('.Box-row')?.querySelector('a[href*="/releases/download/"]')?.textContent.trim(),
    downloads: counter.textContent.trim(),
  })));
  assert(liveRows.some(row => row.asset && /^\d[\d,. ]*$/.test(row.downloads)),
    'Expected a numeric count attached to a live downloadable asset');
  console.log(label + ' live download counters:', JSON.stringify(liveRows));

  // Capture the whole panel instead of a viewport that can cut off the rows.
  await assets.screenshot({
    path: join(screenshots, label + '-live-github-release-with-counters.png'),
    animations: 'disabled',
  });
  const visibleCounters = assets.locator('.githubdownloadscounter:visible');
  console.log('Visible counters in the live screenshot:', await visibleCounters.count());
  await live.close();
  console.log('Built extension injected on a live GitHub release page');
}

async function verifyNavigation(context) {
  const page = await context.newPage();
  try {
    const origin = 'https://github.com';
    const api = 'https://api.github.com/repos/fixture';
    const home = origin + '/Fixture/Slow?tab=readme-ov-file';
    const asset = (repo, downloads) => ({
      assets: [{
        browser_download_url: origin + '/Fixture/' + repo + '/releases/download/v1/demo.zip',
        download_count: downloads,
      }],
    });
    const cors = {
      'access-control-allow-origin': origin,
      'access-control-expose-headers': 'Link',
    };
    const panel = repo => '<h2><a href="/Fixture/' + repo + '/releases">Releases</a></h2>' +
      '<div class="Box-row"><div><a href="/Fixture/' + repo + '/releases/download/v1/demo.zip">demo.zip</a></div>' +
      '<div><span>1 MB</span></div></div>';

    await page.route(home, route => route.fulfill({
      contentType: 'text/html',
      body: '<!doctype html><head><meta name="octolytics-dimension-repository_nwo" content="Fixture/Slow"></head>' +
        '<body>' + panel('Slow') + '</body>',
    }));

    let releaseSlow;
    const slowGate = new Promise(resolve => { releaseSlow = resolve; });
    await page.route(api + '/slow/releases?per_page=100', async route => {
      await slowGate;
      await route.fulfill({ headers: cors, json: [asset('Slow', 10)] });
    });

    await page.route(api + '/releases-tools/releases?per_page=100', route => route.fulfill({
      headers: cors,
      json: [asset('Releases-Tools', 20)],
    }));

    const failedPage = api + '/partial/releases?per_page=100&page=2';
    await page.route(api + '/partial/releases?per_page=100', route => route.fulfill({
      headers: { ...cors, link: '<' + failedPage + '>; rel="next"' },
      json: [asset('Partial', 9)],
    }));
    await page.route(failedPage, route => route.fulfill({ headers: cors, status: 429, json: {} }));

    const firstRequest = page.waitForRequest(api + '/slow/releases?per_page=100');
    await page.goto(home, { waitUntil: 'load' });
    await firstRequest;

    async function navigate(repo, path) {
      await page.evaluate(({repo, path, html}) => {
        history.pushState(null, '', path);
        document.querySelector('meta[name="octolytics-dimension-repository_nwo"]').content = 'Fixture/' + repo;
        document.body.innerHTML = html;
      }, {repo, path, html: panel(repo)});
    }

    const count = page.locator('.githubdownloadscounter');
    const total = page.locator('.githubdownloadstotal');

    await navigate('Releases-Tools', '/Fixture/Releases-Tools/releases/tag/v1');
    await count.waitFor();
    assert.equal(await count.textContent(), '20');
    assert.equal(await total.textContent(), '20');
    const slowResponse = page.waitForResponse(api + '/slow/releases?per_page=100');
    releaseSlow();
    await (await slowResponse).finished();
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal(await count.textContent(), '20', 'Old response changed the current asset count');
    assert.equal(await total.textContent(), '20', 'Old response changed the current repository total');
    assert.equal(await total.locator('.githubdownloadsicon').count(), 1);

    const caughtError = page.waitForEvent('console', {
      predicate: message => message.text().includes('GitHub API request failed: 429'),
    });
    await navigate('Partial', '/Fixture/Partial?tab=repositories');
    await caughtError;
    await page.evaluate(() => { document.body.append(document.createElement('p')); });
    assert.equal(await count.count(), 0, 'Partial data produced an asset count');
    assert.equal(await total.count(), 0, 'Partial data produced a repository total');

    await navigate('Releases-Tools', '/Fixture/Releases-Tools?tab=readme-ov-file');
    await count.waitFor();
    assert.equal(await count.textContent(), '20');
    assert.equal(await total.textContent(), '20');
    console.log('Navigation fixture passed: canonical URLs, stale responses ignored, partial pagination not displayed');
  } finally {
    await page.close();
  }
}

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

    await verifyNavigation(context);
    const liveResults = await Promise.allSettled(liveSamples.map(([label, url]) =>
      captureLiveRelease(context, screenshots, label, url)));
    for (const [index, result] of liveResults.entries()) {
      if (result.status === 'rejected') console.error(liveSamples[index][0], result.reason);
    }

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
    assert(liveResults.every(result => result.status === 'fulfilled'), 'One or more live screenshot checks failed');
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
