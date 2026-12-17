import test from 'node:test';
import assert from 'node:assert/strict';
import { active, buildFixture, pending, version } from './test_website_fixtures.mjs';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildWebsite, checksumContents, publicAssetNames, safeMegaUrl, validateManifest } from '../website/build.mjs';
import { escapeHtml, renderPage } from '../website/page.mjs';
import { content } from '../website/content.mjs';

const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// Deliberately synthetic, structurally valid public-file links. Never published.
const windowsUrl = `https://mega.nz/file/TESTwin1#${'A'.repeat(43)}`;
const androidUrl = `https://mega.nz/file/TESTapk2#${'b_'.repeat(21)}-`;
const finalEnvironment = { MEDIA_CATALOG_SITE_ORIGIN: 'https://catalog-test.netlify.app',
  MEDIA_CATALOG_DOWNLOAD_WINDOWS_URL: windowsUrl, MEDIA_CATALOG_DOWNLOAD_ANDROID_URL: androidUrl };

async function withFixture(run) {
  await mkdir(path.join(repository, '.build'), { recursive: true });
  const fixture = await mkdtemp(path.join(repository, '.build/website-test-'));
  try { await run(fixture); } finally { await rm(fixture, { recursive: true, force: true }); }
}

async function listFiles(directory, prefix = '') {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = await Promise.all(entries.map(entry => entry.isDirectory()
    ? listFiles(path.join(directory, entry.name), `${prefix}${entry.name}/`) : [`${prefix}${entry.name}`]));
  return files.flat().sort();
}

test('the default website targets the current version and validates its package state', async () => {
  const input = JSON.parse(await readFile(path.join(repository, 'website/releases', version + '.json'), 'utf8'));
  const release = validateManifest(input);
  assert.equal(release.version, version);
  assert.equal(release.assets.length, release.downloadsActive ? 2 : 0);
});

test('native checksums use the canonical package order and LF endings', () => {
  assert.equal(checksumContents([...active.assets].reverse()),
    `${'c'.repeat(64)}  MediaCatalog-${version}-windows-x64.zip\n${'d'.repeat(64)}  MediaCatalog-${version}-android-beta.apk\n`);
});

test('GitHub releases use the exact tag and package names regardless of MEGA settings', async () => {
  const manifest = { ...active, downloadProvider: 'github' };
  const base = 'https://github.com/VargaJoe/media-catalog/releases';
  const urls = active.assets.map(asset => `${base}/download/v${version}/${asset.filename}`);
  assert.throws(() => validateManifest({ ...active, downloadProvider: 'other' }), /provider/);
  const override = structuredClone(manifest);
  override.assets[0].publicUrl = windowsUrl;
  assert.throws(() => validateManifest(override), /generated URLs only/);
  await withFixture(async outputPath => {
    const result = await buildFixture(manifest, { outputPath, environment: finalEnvironment, production: true });
    assert.equal(result.downloads, 2);
    const read = name => readFile(path.join(outputPath, name), 'utf8');
    const release = JSON.parse(await read('release.json'));
    assert.deepEqual(release.assets.map(asset => asset.url), urls);
    assert.equal(await read('SHA256SUMS.txt'), checksumContents(active.assets));
    for (const file of ['index.html', 'en/index.html', 'hu/index.html']) {
      const html = await read(file);
      for (const url of urls) assert.ok(html.includes(`href="${url}"`));
      assert.ok(html.includes(`href="${base}/tag/v${version}"`));
      assert.ok(html.includes(file.startsWith('hu/') ? 'Közvetlen letöltés a GitHubról' : 'Direct download from GitHub Releases'));
      assert.doesNotMatch(html, /mega/i);
    }
    for (const file of ['privacy/index.html', 'hu/privacy/index.html']) {
      const html = await read(file);
      assert.match(html, /href="https:\/\/docs\.github\.com\/en\/site-policy\/privacy-policies\/github-general-privacy-statement"/);
      assert.doesNotMatch(html, /mega/i);
    }
  });
});

test('only complete HTTPS public Mega file links pass, with the full decryption fragment preserved', () => {
  assert.equal(safeMegaUrl(windowsUrl), windowsUrl);
  assert.equal(safeMegaUrl(androidUrl), androidUrl);
  const legacy = `https://mega.nz/#!TESTfile!${'K'.repeat(43)}`;
  assert.equal(safeMegaUrl(legacy), legacy);
  for (const invalid of [
    'http://mega.nz/file/TESTwin1#' + 'A'.repeat(43),
    'https://mega.nz/file/TESTwin1',
    'https://mega.nz/file/TESTwin1#short',
    'https://mega.nz/folder/TESTwin1#' + 'A'.repeat(43),
    'https://mega.nz/fm/TESTwin1',
    'https://mega.nz.evil.test/file/TESTwin1#' + 'A'.repeat(43),
    'https://user:secret@mega.nz/file/TESTwin1#' + 'A'.repeat(43),
    'https://127.0.0.1/file/TESTwin1#' + 'A'.repeat(43),
    'https://example.test/download',
    windowsUrl.replace('mega.nz/', 'mega.nz:8443/'),
    windowsUrl.replace('#', '?token=private#'),
    windowsUrl + '\n', windowsUrl + '" onclick="alert(1)', windowsUrl.replace('/file/', '/file/%0a'),
    'javascript:alert(1)',
  ]) assert.throws(() => safeMegaUrl(invalid), /Invalid public Mega URL/);
  assert.equal(safeMegaUrl(null), null);
  assert.equal(escapeHtml('<script x="&\'">'), '&lt;script x=&quot;&amp;&#39;&quot;&gt;');
});

test('invalid artifact metadata, duplicate assets and path traversal fail validation', () => {
  for (const alter of [
    input => { delete input.downloadsActive; },
    input => { input.downloadsActive = 'false'; },
    input => { input.assets[0].filename = '../../.env'; },
    input => { input.assets[1] = structuredClone(input.assets[0]); },
    input => { input.assets[0].sha256 = 'not-a-checksum'; },
    input => { input.assets[0].bytes = -1; },
    input => { input.sourceCommit = 'short'; },
    input => { input.version = '<img src=x>'; },
  ]) {
    const input = structuredClone(active); alter(input);
    assert.throws(() => validateManifest(input));
  }
  for (const origin of ['http://catalog-test.netlify.app', 'https://localhost', 'https://127.0.0.1',
    'https://catalog-test.netlify.app/private', 'https://user:secret@catalog-test.netlify.app', 'https://example.com']) {
    assert.throws(() => validateManifest(active, { ...finalEnvironment, MEDIA_CATALOG_SITE_ORIGIN: origin }, true), /SITE_ORIGIN/);
  }
});

test('brand navigation preserves the current language and screenshot labels use the app’s public names', () => {
  const release = validateManifest(pending, {});
  for (const [language, root, expectedHome] of [['en', true, './'], ['en', false, '../'], ['hu', false, '../hu/']]) {
    const html = renderPage(release, language, { root });
    assert.ok(html.includes(`class="brand" href="${expectedHome}"`));
    assert.ok(html.includes(`class="footer-brand" href="${expectedHome}"`));
    const names = language === 'hu'
      ? ['Lista', 'Borítópolc', 'Részletes', 'Gyűjtemény']
      : ['List', 'Cover shelf', 'Detailed', 'Collection'];
    assert.deepEqual(Object.values(content[language].skins).map(([name]) => name), names);
    for (const name of names) assert.ok(html.includes(`</span>${name}</button>`));
    assert.ok(html.includes(language === 'hu' ? 'Társasjátékok' : 'Board games'));
    assert.equal(content[language].categories.length, 6);
    assert.doesNotMatch(html, />Comfortable<|>Dense<|>Timeline</);
  }
});

test('pending downloads have no public package data and preserve all localized terms links', async () => {
  await withFixture(async fixture => {
    const outputPath = path.join(fixture, 'output');
    const options = { outputPath, environment: finalEnvironment };
    assert.throws(() => validateManifest({ ...active, downloadsActive: false }), /package metadata/);
    await assert.rejects(buildFixture({ ...pending, version: version + '1' }, options), /match VERSION/);
    await assert.rejects(buildFixture(pending, { ...options, requireDownloads: true }), /downloads are required/);
    await assert.rejects(buildFixture(pending, { outputPath, environment: {}, production: true }), /SITE_ORIGIN/);
    await assert.rejects(buildFixture(active, { outputPath, environment: {}, production: true }), /Final build requires/);
    await buildFixture(active, { ...options, production: true });
    for (const production of [false, true]) {
      const result = await buildFixture(pending, { ...options, production });
      assert.equal(result.downloads, 0);
      assert.equal(result.final, production);
      const release = JSON.parse(await readFile(path.join(outputPath, 'release.json'), 'utf8'));
      assert.deepEqual(release, { generator: 'media-catalog-static-site/v1', version, downloadsActive: false, assets: [] });
      await assert.rejects(readFile(path.join(outputPath, 'SHA256SUMS.txt')), { code: 'ENOENT' });
      const terms = await readFile(path.join(outputPath, 'terms.txt'), 'utf8');
      for (const name of ['LICENSE', 'licenses/MediaCatalog-artwork.txt', 'NOTICE.md']) {
        assert(terms.includes(await readFile(path.join(repository, name), 'utf8')));
      }
      for (const file of ['index.html', 'en/index.html', 'hu/index.html', 'privacy/index.html', 'hu/privacy/index.html']) {
        const html = await readFile(path.join(outputPath, file), 'utf8');
        const link = html.match(/href="([^"]*terms\.txt)" hreflang="en"/);
        assert(link && path.resolve(outputPath, path.dirname(file), link[1]) === path.join(outputPath, 'terms.txt'));
        const hu = file.startsWith('hu/');
        assert.match(html, hu ? /a weboldal kódjára és grafikáira/ : /this website’s code and artwork/);
        assert.doesNotMatch(html, /mega\.nz|mega\.io|hub\.docker\.com|coming soon|hamarosan|data-download="(?:windows|android)"/i);
        assert.doesNotMatch(html, /SHA256SUMS|checksum|ellenőrző|data-download|\.apk|\.zip/i);
        if (!file.includes('privacy')) {
          assert.match(html, hu ? /még nem tölthető le/ : /not yet available for download/);
          assert.match(html, /<body id="top">\s+<a class="skip-link"/);
          assert(html.includes(version));
        }
      }
    }
  });
});

test('preview exposes pending controls and local checksums; final gate fails before changing existing output', async () => {
  await withFixture(async fixture => {
    const outputPath = path.join(fixture, 'output');
    const manifestPath = path.join(fixture, 'active.json');
    await writeFile(manifestPath, JSON.stringify(active));
    const result = await buildWebsite({ manifestPath, outputPath, environment: {} });
    assert.equal(result.downloads, 0);
    const before = await readFile(path.join(outputPath, 'index.html'), 'utf8');
    assert.equal((before.match(/class="button button-dark download-link" type="button" disabled/g) ?? []).length, 2);
    assert.match(before, /This download is not yet available/);
    assert.match(before, /href="\.\/SHA256SUMS\.txt" download/);
    assert.doesNotMatch(before, /href="(?:https:\/\/mega|https:\/\/github)/);
    assert.match(before, /name="robots" content="noindex,nofollow"/);
    assert.equal(await readFile(path.join(outputPath, 'SHA256SUMS.txt'), 'utf8'), checksumContents(active.assets));
    await assert.rejects(buildWebsite({ manifestPath, outputPath, environment: {}, requireDownloads: true }), /Final build requires/);
    await assert.rejects(buildWebsite({ manifestPath, outputPath,
      environment: { MEDIA_CATALOG_SITE_ORIGIN: finalEnvironment.MEDIA_CATALOG_SITE_ORIGIN, MEDIA_CATALOG_DOWNLOAD_WINDOWS_URL: windowsUrl },
      requireDownloads: true }), /ANDROID/);
    assert.equal(await readFile(path.join(outputPath, 'index.html'), 'utf8'), before);
    await assert.rejects(buildWebsite({ manifestPath, outputPath, environment: { ...finalEnvironment, MEDIA_CATALOG_SITE_ORIGIN: '' },
      requireDownloads: true }), /SITE_ORIGIN/);
  });
});

test('final output has static localized navigation, full downloads and metadata, with only approved public files', async () => {
  await withFixture(async fixture => {
    const input = structuredClone(active);
    input.privateBuildLog = 'PRIVATE_SOURCE_SENTINEL';
    input.assets[0].privateToken = 'PRIVATE_ASSET_SENTINEL';
    const inputPath = path.join(fixture, 'private-input.json');
    await writeFile(inputPath, JSON.stringify(input));
    await writeFile(path.join(fixture, '.env'), 'PRIVATE_ENV_SENTINEL');
    await writeFile(path.join(fixture, 'private.apk'), 'PRIVATE_BINARY_SENTINEL');
    const outputPath = path.join(fixture, 'output');
    const result = await buildWebsite({ manifestPath: inputPath, outputPath, environment: { ...finalEnvironment, PRIVATE_TOKEN: 'PRIVATE_ENV_SENTINEL' }, requireDownloads: true });
    assert.equal(result.downloads, 2);
    const files = await listFiles(outputPath);
    const expected = ['index.html', 'en/index.html', 'hu/index.html', 'privacy/index.html', 'hu/privacy/index.html',
      'styles.css', 'site.js', 'release.json', 'SHA256SUMS.txt', 'terms.txt',
      ...publicAssetNames.map(name => `assets/${name}`)];
    if (files.includes('assets/social-preview.png')) expected.push('assets/social-preview.png');
    assert.deepEqual(files, expected.sort());
    for (const [filename, language] of [['index.html', 'en'], ['en/index.html', 'en'], ['hu/index.html', 'hu']]) {
      const html = await readFile(path.join(outputPath, filename), 'utf8');
      assert.match(html, new RegExp(`<html lang="${language}">`));
      assert.match(html, new RegExp(`rel="canonical" href="https://catalog-test.netlify.app/${language === 'hu' ? 'hu/' : ''}"`));
      assert.match(html, /hreflang="en" href="https:\/\/catalog-test\.netlify\.app\/"/);
      assert.match(html, /hreflang="hu" href="https:\/\/catalog-test\.netlify\.app\/hu\/"/);
      assert.match(html, /property="og:image" content="https:\/\/catalog-test\.netlify\.app\/assets\/social-preview\.(?:png|svg)"/);
      assert.match(html, /name="twitter:card" content="summary_large_image"/);
      assert.match(html, /<body id="top" data-copy-success=/);
      assert.ok(html.includes(`href="${windowsUrl}"`));
      for (const platform of ['windows', 'android']) assert(html.includes(`data-download="${platform}" data-version="${active.version}"`));
      assert.ok(html.includes(`href="${androidUrl}"`));
      assert.match(html, /href="(?:\.\/|\.\.\/)hu\/" lang="hu"/);
      assert.match(html, /href="#download"/);
      for (const skin of ['comfortable', 'dense', 'detailed', 'timeline']) assert.match(html, new RegExp(`assets/${skin}-v1\\.png`));
      assert.doesNotMatch(html, /http-equiv="refresh"|name="robots"|<script[^>]*>\s*[^<\s]|PRIVATE_[A-Z_]+_SENTINEL|github\.com|process\.env|\.build\//);
      assert.equal((html.match(/class="button button-dark download-link" href=/g) ?? []).length, 2);
    }
    const publicRelease = JSON.parse(await readFile(path.join(outputPath, 'release.json'), 'utf8'));
    assert.deepEqual(Object.keys(publicRelease).sort(), ['generator', 'version', 'sourceCommit', 'nativeBuildCommit', 'downloadsActive', 'assets'].sort());
    assert.equal(publicRelease.downloadsActive, true);
    assert.equal(publicRelease.assets[0].url, windowsUrl);
    assert.doesNotMatch(JSON.stringify(publicRelease), /PRIVATE_|privateBuildLog|privateToken/);
    // A second valid build can safely replace only its own generated output.
    await buildWebsite({ manifestPath: inputPath, outputPath, environment: {}, requireDownloads: false });
    assert.match(await readFile(path.join(outputPath, 'index.html'), 'utf8'), /This download is not yet available/);
  });
});

test('output cannot replace source or an unrelated existing directory', async () => {
  await withFixture(async fixture => {
    for (const outputPath of [repository, path.join(repository, 'static'), path.join(repository, 'website')]) {
      await assert.rejects(buildWebsite({ outputPath, environment: {} }), /Output must be/);
    }
    const outputPath = path.join(fixture, 'unrelated');
    await mkdir(outputPath);
    await writeFile(path.join(outputPath, 'keep.txt'), 'keep me');
    await assert.rejects(buildWebsite({ outputPath, environment: {} }), /not owned/);
    assert.equal(await readFile(path.join(outputPath, 'keep.txt'), 'utf8'), 'keep me');
  });
});
