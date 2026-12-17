import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, access } from 'node:fs/promises';
import test, { before, after } from 'node:test';
import { CookieJar, consentBrowser } from './helpers/consent-browser.mjs';
import { active, buildFixture, pending, version } from './test_website_fixtures.mjs';
import { analyticsConfig } from '../website/analytics-config.mjs';

const en = 'https://media-catalog.vargajoe.eu', hu = 'https://media-catalog.vargajoe.hu';
const id = 'G-V26X7NBFRV';
const settings = { GA4_MEASUREMENT_ID: id, GA4_APP_NAME: 'media-catalog', GA4_STREAM_CONFIGURED: 'true' };
const environment = {
  ...settings, MEDIA_CATALOG_SITE_ORIGIN: en, MEDIA_CATALOG_SITE_ORIGIN_HU: hu,
  MEDIA_CATALOG_DOWNLOAD_WINDOWS_URL: `https://mega.nz/file/TESTwin1#${'A'.repeat(43)}`,
  MEDIA_CATALOG_DOWNLOAD_ANDROID_URL: `https://www.mega.nz/file/TESTapk2#${'B'.repeat(43)}`,
};
const key = 'vj_analytics_consent';
let outputPath, source, shared, configs;

before(async () => {
  await mkdir(new URL('../.build/', import.meta.url), { recursive: true });
  outputPath = await mkdtemp(new URL('../.build/website-ga4-', import.meta.url));
  await buildFixture(pending, { outputPath, environment, production: true });
  source = await readFile(`${outputPath}/analytics.js`, 'utf8');
  shared = await readFile(`${outputPath}/consent.js`, 'utf8');
  assert.equal(shared, await readFile(new URL('../website/consent.js', import.meta.url), 'utf8'));
  configs = {};
  for (const file of ['index.html', 'hu/index.html', 'privacy/index.html', 'hu/privacy/index.html']) {
    const html = await readFile(`${outputPath}/${file}`, 'utf8');
    const [, data] = html.match(/src="\/analytics\.js" data-config="([^"]+)"/);
    configs[file] = data.replaceAll('&quot;', '"');
    assert.match(html, /data-cookie-preferences hidden/);
    assert.match(html, /script-src 'self' https:\/\/www\.googletagmanager\.com/);
    assert.doesNotMatch(html, /<script[^>]*src="https:/);
    assert(html.indexOf('src="/consent.js"') < html.indexOf('src="/analytics.js"'));
    if (file.includes('privacy')) {
      assert.match(html, /vj-consent-explicit/);
      assert.match(html, /vj-consent-legacy-denied/);
    }
    assert(html.includes(file.startsWith('hu/') ? 'A beállításod a vargajoe oldalakra vonatkozik.' : 'Your choice applies to all VargaJoe sites.'));
  }
});

after(async () => { if (outputPath) await rm(outputPath, { recursive: true, force: true }); });

test('build only emits both consent and analytics scripts for the configured production site', async () => {
  const release = { final: true, origin: en, hungarianOrigin: hu };
  for (const invalid of [{}, { ...settings, GA4_STREAM_CONFIGURED: 'false' },
    { ...settings, GA4_APP_NAME: 'other-app' }, { ...settings, GA4_MEASUREMENT_ID: 'G-OTHER_ID' }]) {
    assert.equal(analyticsConfig(invalid, release), null);
  }
  assert.equal(analyticsConfig(settings, { ...release, origin: 'https://preview.netlify.app' }), null);
  assert.equal(analyticsConfig(settings, { ...release, final: false }), null);
  assert.doesNotMatch(await readFile(`${outputPath}/en/index.html`, 'utf8'), /consent\.js|analytics\.js|data-cookie-preferences/);
  for (const file of ['index.html', 'hu/index.html']) {
    const html = await readFile(`${outputPath}/${file}`, 'utf8');
    assert.doesNotMatch(html, /data-download="checksum"/);
    assert.doesNotMatch(html, /data-download="(?:windows|android)"|mega\.nz/);
  }
  const disabled = await mkdtemp(new URL('../.build/website-ga4-disabled-', import.meta.url));
  try {
    await buildFixture(active, { outputPath: disabled, environment, requireDownloads: true });
    const html = await readFile(`${disabled}/index.html`, 'utf8');
    for (const id of ['windows', 'android', 'checksum']) assert(html.includes(`data-download="${id}"`));
    await buildFixture(pending, { outputPath: disabled, environment: {} });
    for (const name of ['consent.js', 'analytics.js']) await assert.rejects(access(`${disabled}/${name}`));
    assert.doesNotMatch(await readFile(`${disabled}/index.html`, 'utf8'), /consent\.js|analytics\.js|data-cookie-preferences/);
  } finally { await rm(disabled, { recursive: true, force: true }); }
});

class Element {
  listeners = {}; attributes = {}; hidden = true;
  constructor(href, dataset = {}) { Object.assign(this, { href, dataset }); }
  addEventListener(name, listener) { this.listeners[name] = listener; }
  getAttribute(name) { return this.attributes[name]; }
  setAttribute(name, value) { this.attributes[name] = value; }
  hasAttribute(name) { return Object.hasOwn(this.attributes, name); }
  closest() { return this.href ? this : null; }
  focus() { this.focused = true; }
}

function visit({ url = `${en}/?private=QUERY#SECRET`, file = 'index.html', referrer = '', saved, jar = new CookieJar(), blockCookieAccess = false } = {}) {
  const banner = new Element(), preferences = new Element('#analytics-consent'), title = new Element();
  const accept = new Element(undefined, { consent: 'granted' }), decline = new Element(undefined, { consent: 'denied' });
  banner.querySelectorAll = () => [accept, decline];
  const inserted = [], storage = new Map(saved ? [[key, saved]] : []);
  const peerLink = new Element(`${file.startsWith('hu/') ? en : hu}/?source=shared&_gl=decorated#download`);
  peerLink.setAttribute('data-language-switch', '');
  const browser = consentBrowser(shared, { url, jar, storage, document: {
    currentScript: { dataset: { config: configs[file] } },
    documentElement: { lang: file.startsWith('hu/') ? 'hu' : 'en' },
    getElementById: name => name === 'analytics-consent' ? banner : title,
    querySelector: () => preferences, querySelectorAll: () => [peerLink], referrer,
    head: { append: tag => inserted.push(tag.src) }, createElement: () => ({}),
  } });
  browser.context.Element = Element;
  browser.context.history = { replaceState: (_, __, href) => { browser.location.href = href; } };
  if (blockCookieAccess) Object.defineProperty(browser.document, 'cookie', {
    get() { throw Error('cookie access blocked'); }, set() { throw Error('cookie access blocked'); },
  });
  browser.run(source);
  return { ...browser, accept, decline, banner, preferences, title, inserted, peerLink,
    address: () => browser.location.href,
    commands: () => JSON.parse(JSON.stringify(browser.window.dataLayer?.map(args => [...args]) ?? [])),
    click: (target, type = 'click', button = 0) => browser.emit(type, { target, type, button }),
    externalChoice: choice => consentBrowser(shared, { url: 'https://another.vargajoe.eu/', jar }).api.set(choice),
  };
}

test('consent gates collection, preserves event metadata and preferences, and revocation stops later events', () => {
  const visitor = visit({ referrer: 'https://referrer.test/private?secret=REF#SECRET' });
  const download = new Element(environment.MEDIA_CATALOG_DOWNLOAD_WINDOWS_URL, { download: 'windows', version });
  visitor.click(download);
  assert.deepEqual(visitor.inserted, []);
  assert.equal(visitor.banner.hidden, false);
  visitor.decline.listeners.click();
  assert.equal(visitor.api.get(), 'denied');
  assert.equal(visitor.storage.has(key), false);
  assert.deepEqual(visitor.inserted, []);
  visitor.preferences.listeners.click({ preventDefault() {} });
  assert.equal(visitor.banner.hidden, false);
  assert.equal(visitor.title.focused, true);
  assert.equal(visitor.decline.getAttribute('aria-pressed'), 'true');
  visitor.accept.listeners.click();
  visitor.click(download);
  visitor.click(new Element(environment.MEDIA_CATALOG_DOWNLOAD_ANDROID_URL, { download: 'android', version }), 'auxclick', 1);
  const github = `https://github.com/VargaJoe/media-catalog/releases/download/v${version}/`;
  for (const asset of active.assets) {
    visitor.click(new Element(github + asset.filename, { download: asset.id, version }));
  }
  visitor.click(new Element(`${en}/SHA256SUMS.txt`, { download: 'checksum' }));
  visitor.click(new Element('https://hub.docker.com/r/example/private?token=DOCKER#SECRET'));
  visitor.click(new Element(`${en}/#download`));
  visitor.click(visitor.peerLink);
  const commands = visitor.commands();
  assert.deepEqual(visitor.inserted, [`https://www.googletagmanager.com/gtag/js?id=${id}`]);
  assert.equal(commands[0][2].analytics_storage, 'denied');
  assert.equal(commands[1][2].analytics_storage, 'granted');
  for (const field of ['ad_storage', 'ad_user_data', 'ad_personalization']) assert.equal(commands[1][2][field], 'denied');
  assert.equal(commands[5][1].send_page_view, false);
  assert.equal(commands[6][0], 'js');
  assert.equal(commands[7][2].send_page_view, false);
  const events = commands.filter(([command]) => command === 'event');
  assert.deepEqual(events.map(([, name, fields]) => [name, fields.link_host, fields.platform]), [
    ['page_view', undefined, undefined], ['download_click', 'mega.nz', 'windows-x64'],
    ['download_click', 'www.mega.nz', 'android'], ['download_click', 'github.com', 'windows-x64'],
    ['download_click', 'github.com', 'android'], ['download_click', 'media-catalog.vargajoe.eu', undefined],
    ['outbound_click', 'hub.docker.com', undefined],
  ]);
  assert.deepEqual(events[0][2], { send_to: id, app_name: 'media-catalog', lang: 'en', page_location: en + '/',
    page_title: 'Home', page_referrer: 'https://referrer.test/' });
  assert.doesNotMatch(JSON.stringify(commands), /QUERY|SECRET|REF|TESTwin1|TESTapk2|token=|SHA256SUMS|releases\/download|\.apk|\.zip/);
  assert.equal(visitor.peerLink.href, `${hu}/?source=shared&_gl=decorated#download`);
  visitor.preferences.listeners.click({ preventDefault() {} });
  visitor.decline.listeners.click();
  assert.equal(visitor.window['ga-disable-' + id], true);
  visitor.click(download);
  assert.equal(visitor.commands().filter(([command]) => command === 'event').length, events.length);
  visitor.accept.listeners.click();
  assert.equal(visitor.inserted.length, 1);
  assert.equal(visitor.commands().filter(([, name]) => name === 'page_view').length, 1);
  visitor.document.cookie = '_ga=old; Path=/; Secure; Domain=.vargajoe.eu';
  visitor.externalChoice('denied');
  visitor.click(download); // Refreshes immediately, without a timer or focus event.
  assert.equal(visitor.window['ga-disable-' + id], true);
  assert.equal(visitor.commands().filter(([command]) => command === 'event').length, events.length);
  assert.doesNotMatch(visitor.document.cookie, /(?:^|; )_ga=/);
});

test('shared denial wins over stale local grants and URL transfers; parent domains keep separate decisions', () => {
  const jar = new CookieJar();
  consentBrowser(shared, { url: 'https://another.vargajoe.eu/', jar }).api.set('denied');
  const visitor = visit({ url: `${en}/?vj_consent=granted&_gl=incoming&source=ok#download`, saved: 'granted', jar, referrer: hu + '/' });
  assert.equal(visitor.api.get(), 'denied');
  assert.equal(visitor.storage.has(key), false);
  assert.equal(visitor.address(), `${en}/?_gl=incoming&source=ok#download`);
  assert.deepEqual(visitor.inserted, []);
  const other = visit({ url: hu + '/', file: 'hu/index.html', jar });
  assert.equal(other.api.get(), null);
  assert.deepEqual(other.inserted, []);
  for (const [host, from, file] of [[en, hu, 'index.html'], [hu, en, 'hu/index.html']]) {
    const denied = visit({ url: `${host}/?vj_consent=granted&_gl=incoming#download`, referrer: from + '/', saved: 'denied', file });
    assert.equal(denied.api.get(), 'denied');
    assert.equal(denied.address(), `${host}/?_gl=incoming#download`);
    assert.deepEqual(denied.inserted, []);
  }
});

test('excluded hosts and routes never initialize shared state; privacy still has one sanitized view', () => {
  for (const url of [`${en}/hu/`, `${en}/private`, `${en}:8443/`, 'https://preview.netlify.app/', 'http://localhost/', en.replace('https:', 'http:') + '/']) {
    const excluded = visit({ url, saved: 'granted' });
    assert.equal(excluded.preferences.hidden, true);
    assert.deepEqual(excluded.commands(), []);
    assert.deepEqual(excluded.jar.writes, []);
    assert.equal(excluded.storage.get(key), 'granted');
  }
  const privacy = visit({ url: `${hu}/privacy/?q=secret#secret`, file: 'hu/privacy/index.html', saved: 'granted' });
  const view = privacy.commands().find(([, name]) => name === 'page_view');
  assert.equal(view[2].page_title, 'Privacy');
  assert.equal(view[2].page_location, `${hu}/privacy/`);
});

test('blocked cookie access keeps preferences usable and cannot authorize Google', () => {
  const visitor = visit({ blockCookieAccess: true });
  assert.equal(visitor.banner.hidden, false);
  assert.doesNotThrow(() => visitor.accept.listeners.click());
  assert.deepEqual(visitor.inserted, []);
  assert.doesNotThrow(() => visitor.decline.listeners.click());
  assert.equal(visitor.window['ga-disable-' + id], true);
  assert.equal(visitor.api.get(), 'denied');
});
