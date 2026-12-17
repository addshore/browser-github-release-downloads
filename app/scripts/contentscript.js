'use strict';

(async () => {
  try {
    const repositoryMeta = 'meta[name="octolytics-dimension-repository_nwo"]';
    let activeRepository = null;
    let activeRequest = null;
    let releaseData = null;

    /**
     * Override the pushState method on page load to detect dynamic page loads.
     */
    function hookPushState() {
      document.addEventListener('DOMContentLoaded', () => {
        const script = document.createElement('script');
        script.setAttribute('type', 'text/javascript');
        // Determine browser: Firefox || Chrome
        const browserAPI = window.browser || window.chrome;
        const script_url = browserAPI.runtime.getURL('/scripts/injected.js')
        script.setAttribute('src', script_url);
        document.head.appendChild(script);
      });
    }

    /**
     * Extract the repository identity from supported GitHub paths, ignoring query/hash.
     */
    function getRepository(url) {
      const parsedUrl = new URL(url);
      if (parsedUrl.origin !== 'https://github.com') return null;

      const [, owner, repo, section] = parsedUrl.pathname.replace(/\/+$/, '').split('/');
      if (!owner || !repo || (section && section !== 'releases')) return null;
      try {
        const parts = [decodeURIComponent(owner), decodeURIComponent(repo)];
        if (!parts.every((part) => /^[\w.-]+$/.test(part))) return null;
        return parts.join('/').toLowerCase();
      } catch {
        return null;
      }
    }

    /**
     * Read the url of the next page out of a GitHub Link header.
     */
    function getNextPageUrl(linkHeader) {
      if (!linkHeader) return null;

      const next = linkHeader.split(',').find((part) => part.includes('rel="next"'));
      const match = next && next.match(/<([^>]+)>/);
      return match ? match[1] : null;
    }

    /**
     * Build download map: URL → count if on release page.
     * Every page of releases is requested so that the total is not limited to the first 30 releases.
     */
    async function getReleaseUrls(repository) {
      let apiUrl = `https://api.github.com/repos/${repository}/releases?per_page=100`;
      const downloadMap = new Map();
      let totalDownloads = 0;

      while (apiUrl) {
        const response = await fetch(apiUrl);
        if (!response.ok) {
          // noinspection ExceptionCaughtLocallyJS
          throw new Error(`GitHub API request failed: ${response.status}`);
        }

        const releases = await response.json();

        for (const release of releases) {
          for (const asset of release.assets || []) {
            const url = decodeURI(asset.browser_download_url);
            downloadMap.set(url, asset.download_count);
            totalDownloads += asset.download_count;
          }
        }

        apiUrl = getNextPageUrl(response.headers.get('Link'));
      }
      return {downloadMap, totalDownloads};
    }

    /**
     * Locate the container of the "Releases" heading of the repository sidebar.
     */
    function getReleasesHeading() {
      // The sidebar is the expected location, the whole page is only a fallback in case
      // GitHub renames the sidebar section.
      const sidebar = document.querySelector('[class*="SidebarSection-module__sidebarSection"]');

      for (const scope of [sidebar, document]) {
        if (!scope) continue;

        for (const link of scope.querySelectorAll('h2 a[href]')) {
          try {
            if (new URL(link.href).pathname.toLowerCase() === `/${activeRepository}/releases`) return link.parentElement;
          } catch (e) {
            // Invalid URL format
          }
        }
      }

      return null;
    }

    /**
     * Display the downloads of all releases next to the "Releases" heading of the sidebar.
     */
    function processTotalDownloads(totalDownloads) {
      if (totalDownloads <= 0) return;

      const count = totalDownloads.toLocaleString();
      const heading = getReleasesHeading();
      if (!heading) return;

      const existing = heading.querySelector('.githubdownloadstotal');
      if (existing) {
        // Only write when the value changed, otherwise this observer callback would re-trigger itself.
        if (existing.lastChild.textContent !== count) {
          existing.lastChild.textContent = count;
        }
        return;
      }

      const dwnCount = document.createElement('span');
      dwnCount.className = 'githubdownloadstotal';
      dwnCount.title = 'Downloads across all releases';

      const dwnIcon = document.createElement('span');
      dwnIcon.className = 'githubdownloadsicon';
      dwnCount.appendChild(dwnIcon);
      dwnCount.appendChild(document.createTextNode(count));

      heading.appendChild(dwnCount);
    }

    /**
     * Processes all anchor tags, injecting download counts where applicable.
     */
    function processAnchors(downloadMap) {
      const anchors = document.getElementsByTagName('a');
      for (const el of anchors) {
        if (el.dataset.downloadProcessed) continue; // skip if already handled

        const href = el.getAttribute('href');
        if (!href) continue;

        const linkUrl = decodeURI(href.startsWith('/')
          ? `https://github.com${href}`
          : href);

        if (!downloadMap.has(linkUrl)) continue;

        const dwnCount = document.createElement('small');
        dwnCount.className = 'githubdownloadscounter text-gray float-right';
        dwnCount.textContent = downloadMap.get(linkUrl);
        dwnCount.style.marginLeft = '5px';

        // Add an icon span
        const dwnIcon = document.createElement('span');
        dwnCount.appendChild(dwnIcon);

        // Locate the size container: the second cell of the asset row, which holds the hash,
        // the size and the upload date of the asset.
        const sizeContainer = el.closest('.Box-row')?.children?.[1];
        if (sizeContainer?.children?.[0]) {
          sizeContainer.insertBefore(dwnCount, sizeContainer.children[0]);
          dwnCount.style.minWidth = `${dwnCount.offsetWidth + 3}px`;
          el.dataset.downloadProcessed = 'true';
        }
      }
    }

    function updatePage() {
      const repository = getRepository(window.location.href);
      if (repository !== activeRepository) {
        activeRepository = repository;
        activeRequest = null;
        releaseData = null;

        for (const badge of document.querySelectorAll('.githubdownloadscounter, .githubdownloadstotal')) {
          badge.remove();
        }
        for (const anchor of document.querySelectorAll('a[data-download-processed]')) {
          delete anchor.dataset.downloadProcessed;
        }
      }

      // During client-side navigation the URL and GitHub's metadata may update at
      // different times. Wait for them to agree before loading or rendering.
      const meta = document.querySelector(repositoryMeta);
      if (!repository || meta?.content?.toLowerCase() !== repository) return;

      if (releaseData) {
        processAnchors(releaseData.downloadMap);
        processTotalDownloads(releaseData.totalDownloads);
      } else if (!activeRequest) {
        const request = getReleaseUrls(repository);
        activeRequest = request;
        request.then((data) => {
          if (request !== activeRequest) return;
          releaseData = data;
          updatePage();
        }).catch((err) => {
          if (request === activeRequest) console.error('[GitHub Release Downloads] Error:', err);
        });
      }
    }

    hookPushState();

    if (document.readyState === 'loading') {
      await new Promise((resolve) => document.addEventListener('DOMContentLoaded', resolve, {once: true}));
    }

    // GitHub replaces the body while navigating; keep a single observer on the
    // root. Watch the repository meta attribute as well as replaced markup.
    new MutationObserver(updatePage).observe(document.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['content'],
    });
    window.addEventListener('pushStateChange', updatePage);
    updatePage();
  } catch (err) {
    console.error('[GitHub Release Downloads] Error:', err);
  }
})();
