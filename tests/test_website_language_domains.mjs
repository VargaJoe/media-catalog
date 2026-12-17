import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request as httpRequest } from 'node:http';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { once } from 'node:events';
import { runInNewContext } from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { active, buildFixture, pending } from './test_website_fixtures.mjs';
import { checksumContents, validateManifest } from '../website/build.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
await mkdir(path.join(root, '.build'), { recursive: true });
const environment = {
  MEDIA_CATALOG_SITE_ORIGIN: 'https://media-catalog.vargajoe.eu',
  MEDIA_CATALOG_SITE_ORIGIN_HU: 'https://media-catalog.vargajoe.hu',
  MEDIA_CATALOG_DOWNLOAD_WINDOWS_URL: `https://mega.nz/file/TESTwin1#${'A'.repeat(43)}`,
  MEDIA_CATALOG_DOWNLOAD_ANDROID_URL: `https://mega.nz/file/TESTapk2#${'B'.repeat(43)}`,
};

test('separate language origins reject invalid, missing-English and duplicate host configuration', () => {
  for (const hungarian of [environment.MEDIA_CATALOG_SITE_ORIGIN, 'http://catalog.vargajoe.hu', 'https://catalog.vargajoe.hu/hu/', 'https://user:secret@catalog.vargajoe.hu']) {
    assert.throws(() => validateManifest(pending, { ...environment, MEDIA_CATALOG_SITE_ORIGIN_HU: hungarian }, true), /SITE_ORIGIN_HU/);
  }
  assert.throws(() => validateManifest(pending, { MEDIA_CATALOG_SITE_ORIGIN_HU: environment.MEDIA_CATALOG_SITE_ORIGIN_HU }), /requires MEDIA_CATALOG_SITE_ORIGIN/);
});

test('previews and non-production origins have no sitemap or discovery rewrites', async () => {
  const outputPath = await mkdtemp(path.join(root, '.build/website-search-'));
  try {
    const alternate = { ...environment, MEDIA_CATALOG_SITE_ORIGIN: 'https://catalog-test.netlify.app' };
    for (const [production, settings] of [[true, alternate], [false, environment]]) {
      await buildFixture(pending, { outputPath, production, environment: settings });
      assert.doesNotMatch(await readFile(path.join(outputPath, '_redirects'), 'utf8'), /robots\.txt|sitemap\.xml/);
      for (const language of ['en', 'hu']) {
        for (const file of ['robots.txt', 'sitemap.xml']) {
          await assert.rejects(readFile(path.join(outputPath, language, file)), {code: 'ENOENT'});
        }
      }
    }
  } finally {
    await rm(outputPath, { recursive: true, force: true });
  }
});

test('language roots serve static translations with working assets, metadata and one-hop legacy links', async () => {
  const outputPath = await mkdtemp(path.join(root, '.build/website-domains-'));
  let server;
  try {
    await buildFixture(active, { outputPath, environment, production: true });
    const rules = (await readFile(path.join(outputPath, '_redirects'), 'utf8')).trim().split('\n').map(line => {
      const [from, to, status] = line.split(/\s+/);
      return { from, to, status: Number.parseInt(status, 10) };
    });
    // Execute generated exact-path Netlify rules against real HTTP requests.
    // A 200 rewrite selects a static file and does not redirect/re-run rules.
    server = createServer(async (request, response) => {
      const url = new URL(request.url, `https://${request.headers.host}`);
      const rule = rules.find(rule => rule.from === url.pathname || rule.from === url.origin + url.pathname);
      if (rule && rule.status !== 200) {
        response.writeHead(rule.status, { Location: rule.to + url.search }); response.end(); return;
      }
      const pathname = rule?.to || url.pathname;
      const relative = pathname.endsWith('/') ? pathname + 'index.html' : pathname;
      try { const data = await readFile(path.join(outputPath, relative)); response.writeHead(200); response.end(data); }
      catch { response.writeHead(404); response.end(); }
    });
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    const request = url => new Promise((resolve, reject) => {
      const request = httpRequest({ hostname: '127.0.0.1', port: server.address().port,
        path: url.pathname + url.search, headers: { host: url.host } }, response => {
        const chunks = [];
        response.on('data', chunk => chunks.push(chunk));
        response.on('end', () => {
          const body = Buffer.concat(chunks);
          resolve({ status: response.statusCode, headers: { get: key => response.headers[key] },
            text: async () => body.toString('utf8'), arrayBuffer: async () => body });
        });
        response.on('error', reject);
      });
      request.on('error', reject); request.end();
    });
    for (const [host, language] of [['media-catalog.vargajoe.eu', 'en'], ['media-catalog.vargajoe.hu', 'hu'], ['catalog-test.netlify.app', 'en']]) {
      const url = new URL(`https://${host}/`);
      const response = await request(url);
      assert.equal(response.status, 200, `${host} root never redirects`);
      const html = await response.text();
      assert.equal(html.match(/<html lang="([^"]+)">/)[1], language, host);
      const canonical = language === 'hu' ? environment.MEDIA_CATALOG_SITE_ORIGIN_HU : environment.MEDIA_CATALOG_SITE_ORIGIN;
      assert(html.includes(`rel="canonical" href="${canonical}/"`));
      const robots = await request(new URL('/robots.txt', url));
      const sitemap = await request(new URL('/sitemap.xml', url));
      if (host.endsWith('.netlify.app')) {
        assert.equal(robots.status, 404);
        assert.equal(sitemap.status, 404);
      } else {
        assert.equal(robots.status, 200);
        assert.equal(sitemap.status, 200);
        assert.equal(await robots.text(), `User-agent: *\nAllow: /\nSitemap: ${canonical}/sitemap.xml\n`);
        const xml = await sitemap.text();
        assert(xml.includes('<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">'));
        assert.deepEqual([...xml.matchAll(/<loc>(.*?)<\/loc>/g)].map(match => match[1]), [`${canonical}/`]);
      }
      assert(html.includes(`property="og:url" content="${canonical}/"`));
      assert(html.includes(`property="og:image" content="${canonical}/assets/social-preview.png"`));
      for (const [lang, origin] of [['en', environment.MEDIA_CATALOG_SITE_ORIGIN], ['hu', environment.MEDIA_CATALOG_SITE_ORIGIN_HU]]) {
        assert(html.includes(`href="${origin}/" lang="${lang}" hreflang="${lang}"`), 'Native domain switch works without JavaScript');
        assert(html.includes(`hreflang="${lang}" href="${origin}/"`));
      }
      assert(html.includes('class="brand" href="/"'));
      assert(html.includes(environment.MEDIA_CATALOG_DOWNLOAD_WINDOWS_URL));
      assert(html.includes(environment.MEDIA_CATALOG_DOWNLOAD_ANDROID_URL));
      assert.match(html, /href="\/privacy\/">(?:Privacy|Adatkezelés)<\/a>/);
      const privacy = await request(new URL('/privacy/', url));
      assert.equal(privacy.status, 200);
      const privacyHtml = await privacy.text();
      assert.match(privacyHtml, new RegExp(`<html lang="${language}">`));
      for (const [page, base] of [[html, url], [privacyHtml, new URL('/privacy/', url)]]) {
        const link = page.match(/href="([^"]*terms\.txt)"/);
        assert(link);
        const terms = await request(new URL(link[1], base));
        assert.equal(terms.status, 200);
        assert.match(await terms.text(), /LicenseRef-MediaCatalog-Artwork-1\.1/);
      }
      assert.match(privacyHtml, /href="\/styles.css"/);
      assert.doesNotMatch(privacyHtml, /data-cookie-preferences|analytics\.js/);
      for (const relative of ['../styles.css', '../assets/brand-wordmark.svg', '../assets/social-preview.png', '../SHA256SUMS.txt']) {
        const asset = await request(new URL(relative, url)); assert.equal(asset.status, 200, `${host} ${relative}`);
        if (relative.endsWith('SHA256SUMS.txt')) assert.equal(await asset.text(), checksumContents(active.assets));
        else await asset.arrayBuffer();
      }
      for (const pathname of ['/.env', '/library.db', '/netlify.toml', '/not-found']) {
        const response = await request(new URL(pathname, url)); assert.equal(response.status, 404); await response.arrayBuffer();
      }
    }
    for (const host of ['media-catalog.vargajoe.eu', 'media-catalog.vargajoe.hu', 'catalog-test.netlify.app']) {
      for (const [language, destination] of [['en', environment.MEDIA_CATALOG_SITE_ORIGIN], ['hu', environment.MEDIA_CATALOG_SITE_ORIGIN_HU]]) {
        for (const suffix of ['', '/', '/index.html']) {
          const response = await request(new URL(`https://${host}/${language}${suffix}?source=shared`));
          assert.equal(response.status, 301); assert.equal(response.headers.get('location'), `${destination}/?source=shared`);
          const final = await request(new URL(response.headers.get('location')));
          assert.equal(final.status, 200, 'Legacy language URLs redirect only once');
          assert.equal((await final.text()).match(/<html lang="([^"]+)">/)[1], language);
        }
      }
    }
  } finally {
    if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
    await rm(outputPath, { recursive: true, force: true });
  }
});

test('language switching preserves query and section without a conflicting language hint', async () => {
  const links = [{ href: `${environment.MEDIA_CATALOG_SITE_ORIGIN}/` }, { href: `${environment.MEDIA_CATALOG_SITE_ORIGIN_HU}/` }];
  const listeners = {};
  const search = '?source=shared&lang=en&vj_consent=granted&_gl=incoming';
  const location = { href: `${environment.MEDIA_CATALOG_SITE_ORIGIN}/${search}#download`, search, hash: '#download' };
  runInNewContext(await readFile(path.join(root, 'website/site.js'), 'utf8'), {
    URL,
    document: { querySelector: () => null, querySelectorAll: selector => selector === '[data-language-switch]' ? links : [], getElementById: () => null },
    window: { location, addEventListener: (event, handler) => { listeners[event] = handler; } },
  });
  assert.equal(links[1].href, `${environment.MEDIA_CATALOG_SITE_ORIGIN_HU}/?source=shared#download`);
  location.hash = '#looks'; listeners.hashchange();
  assert.equal(links[0].href, `${environment.MEDIA_CATALOG_SITE_ORIGIN}/?source=shared#looks`);
  assert.equal(links[1].href, `${environment.MEDIA_CATALOG_SITE_ORIGIN_HU}/?source=shared#looks`);
});
