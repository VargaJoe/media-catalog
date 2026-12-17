// Real disposable authenticated APIs and Chrome UI. Native credential storage
// and remote-catalog selection persistence are injected. No auth or local engine
// is faked: this proves shared orchestration, not device encryption/local runtime.
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');
const { chromium } = require('playwright');
const { operationMarkersFixture } = require('./native_remote_selection_fixture.cjs');
const root = path.resolve(__dirname, '..');
const artifacts = path.join(root, 'artifacts/remembered-login-e2e');
const secret = 'e2e-test-password';
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };

async function serveAPI(children) {
    const temporary = path.join(artifacts, 'tmp');
    await fs.mkdir(temporary, { recursive: true });
    const backend = spawn(process.env.MEDIA_CATALOG_TEST_PYTHON || path.join(root, '.venv/Scripts/python.exe'),
        ['-B', '-u', path.join(__dirname, 'serve_remembered_fixture.py')], { cwd: root, env: { ...process.env, TMP: temporary, TEMP: temporary, TMPDIR: temporary }, stdio: ['ignore', 'pipe', 'pipe'] });
    children.push(backend);
    let diagnostics = '';
    backend.stderr.on('data', data => { diagnostics = (diagnostics + data).slice(-4000); });
    const port = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('API startup timeout: ' + diagnostics)), 30000);
        backend.once('error', error => { clearTimeout(timer); reject(error); });
        backend.once('exit', code => { clearTimeout(timer); reject(new Error(`API exited ${code}: ${diagnostics}`)); });
        backend.stdout.on('data', data => {
            const match = String(data).match(/FIXTURE_PORT=(\d+)/);
            if (match) { clearTimeout(timer); resolve(Number(match[1])); }
        });
    });
    const api = `http://127.0.0.1:${port}`;
    for (let n = 0; n < 60; n++) {
        try { if ((await fetch(api + '/api/server-info')).ok) return api; } catch (_) {}
        await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw new Error('API never became ready');
}

(async () => {
    const children = [], errors = [], nativeCalls = [], logins = [], values = new Map();
    const mode = { storeFailure: false, forgetFailure: false, gate: null, entered: null };
    // Mirrors one live native plugin lifetime across WebView reloads. It stores
    // selection/preferences only; all auth and catalog traffic uses the real API.
    const lifecycle = { version: 1, active: null, history: [], resume_on_start: false,
        preferences: { layout: 'comfortable-v1', appearance: 'system' } };
    const lifecycleState = () => structuredClone({ ...lifecycle, connection: null });
    const checks = [];
    let assets, browser;
    const mark = value => { checks.push(value); console.log('PASS: ' + value); };
    try {
        const api = await serveAPI(children);
        const second = await serveAPI(children);
        await fs.mkdir(artifacts, { recursive: true });
        assets = http.createServer(async (request, response) => {
            try {
                const pathname = new URL(request.url, 'http://localhost').pathname;
                if (pathname === '/static/client-config.js') {
                    response.setHeader('Content-Type', 'text/javascript');
                    return response.end('window.MEDIA_CATALOG_CLIENT={native:true,platform:"android"};');
                }
                const relative = pathname === '/' ? 'static/index.html' : pathname.startsWith('/layouts/') ? 'static' + pathname : pathname.slice(1);
                const file = path.resolve(root, relative);
                if (!file.startsWith(path.join(root, 'static') + path.sep)) { response.statusCode = 404; return response.end(); }
                response.setHeader('Content-Type', file.endsWith('.js') ? 'text/javascript' : file.endsWith('.css') ? 'text/css' : file.endsWith('.svg') ? 'image/svg+xml' : file.endsWith('.png') ? 'image/png' : 'text/html');
                response.end(await fs.readFile(file));
            } catch (_) { response.statusCode = 404; response.end(); }
        });
        await new Promise(resolve => assets.listen(0, '127.0.0.1', resolve));
        const ui = `http://127.0.0.1:${assets.address().port}`;
        browser = await chromium.launch({ headless: true, args: ['--disable-gpu'], executablePath: process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe' });
        const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
        const operations=operationMarkersFixture();
        await context.exposeBinding('__rememberedNative', async (_, plugin, method, options) => {
            options ||= {};
            if (plugin === 'CatalogRuntime') {
                const metadata=operations(method,options);if(metadata)return metadata;
                if (method === 'loadSession') return lifecycleState();
                if (method === 'openCatalog') {
                    assert.equal(lifecycle.active, null, 'Close the selected catalog before switching');
                    assert.equal(options.value.mode, 'remote', 'This fixture never substitutes a native local engine');
                    assert.ok([api, second].includes(options.value.url));
                    lifecycle.active = { mode: 'remote', url: options.value.url, page: options.value.page || 'home' };
                    lifecycle.history = [structuredClone(lifecycle.active), ...lifecycle.history.filter(item => item.url !== lifecycle.active.url)].slice(0, 10);
                    return lifecycleState();
                }
                if (method === 'closeCatalog') { lifecycle.active = null; return lifecycleState(); }
                if (method === 'setResume') { lifecycle.resume_on_start = options.enabled === true; return lifecycleState(); }
                if (method === 'savePage') {
                    assert.ok(['home','library','people','import','settings'].includes(options.page));
                    if (lifecycle.active) {
                        lifecycle.active.page = options.page;
                        lifecycle.history = [structuredClone(lifecycle.active), ...lifecycle.history.filter(item => item.url !== lifecycle.active.url)].slice(0, 10);
                    }
                    return lifecycleState();
                }
                if (method === 'savePreferences') { Object.assign(lifecycle.preferences, options.value); return lifecycleState(); }
                throw new Error('Unexpected native catalog lifecycle method: ' + method);
            }
            assert.equal(plugin, 'RememberedLogin');
            assert.ok([api, second].includes(options.server), 'Every native call is bound to the selected canonical server');
            nativeCalls.push({ method, server: options.server });
            if (method === 'load') {
                mode.entered?.resolve();
                if (mode.gate) await mode.gate.promise;
                return { remembered: values.has(options.server), password: values.get(options.server) || null };
            }
            if (method === 'store') {
                assert.equal(options.password, secret, 'Only a verified test password reaches store');
                if (mode.storeFailure) throw Object.assign(new Error('Injected storage failure; private detail'), { code: 'REMEMBER_STORAGE_UNAVAILABLE' });
                values.set(options.server, options.password);
                return { saved: true };
            }
            if (method === 'forget') {
                if (mode.forgetFailure) throw Object.assign(new Error('Injected forget failure; private detail'), { code: 'REMEMBER_STORAGE_UNAVAILABLE' });
                values.delete(options.server);
                return { forgotten: true };
            }
            throw new Error('Unexpected native method');
        });
        await context.addInitScript(() => {
            window.Capacitor = { nativePromise: (plugin, method, options) => window.__rememberedNative(plugin, method, options) };
        });
        const page = await context.newPage();
        const settingsPage = async () => { if (!(await page.locator('#settings-panel').isVisible())) { await page.locator('#catalog-menu-toggle').click(); await page.locator('#catalog-drawer a[data-page="settings"]').click(); } if (!(await page.locator('#settings-category-catalog').isVisible())) await page.locator('#settings-categories-back').click(); await page.locator('#settings-category-catalog').click(); };
        page.setDefaultTimeout(20000);
        page.on('pageerror', error => { errors.push(error.stack); console.error('Browser error:', error.stack); });
        page.on('request', request => { if (request.url().endsWith('/api/auth/login')) logins.push({ server: new URL(request.url()).origin }); });
        const ready = () => page.waitForFunction(() => window.catalogClient?.state === 'ready' && !document.getElementById('connection-submit').disabled);
        const prompt = () => page.waitForFunction(() => window.catalogClient?.state === 'authentication' && !document.getElementById('connection-submit').disabled);
        const launcher = () => page.waitForFunction(() => window.catalogClient?.state === 'disconnected' && !document.getElementById('catalog-launcher').hidden && !document.getElementById('connection-submit').disabled);
        async function openRemote(server = api) {
            await launcher();
            if (!(await page.locator('#server-url').isVisible())) await page.locator('#entry-remote').click();
            await page.locator('#server-url').fill(server);
            await page.locator('#connection-submit').click();
        }
        async function closeCatalog() {
            if (!(await page.locator('#catalog-header').isVisible())) {
                await page.locator('#entry-cancel').click();
                await launcher();
                return;
            }
            if (await page.locator('#catalog-header').isVisible() && !(await page.locator('#catalog-menu').isVisible())) await page.locator('#catalog-menu-toggle').click();
            await page.locator('#catalog-close').click();
            await launcher();
        }
        async function manual(remember = false, password = secret) {
            await page.locator('#owner-password').fill(password);
            await page.locator('#remember-password').setChecked(remember);
            await page.locator('#connection-submit').click();
        }
        async function revoke() {
            const token = await page.evaluate(() => catalogClient.token);
            assert.ok(token);
            assert.equal((await fetch(api + '/api/auth/logout', { method: 'POST', headers: { Authorization: `Bearer ${token}` } })).status, 200);
            await page.evaluate(() => catalogClient.fetch('/api/items'));
            await prompt();
        }
        await page.goto(ui);
        await openRemote();
        await prompt();
        assert.equal(await page.locator('#remember-password').isChecked(), true);
        assert.equal(await page.locator('#remember-password-field').innerText(), 'Bejelentkezve maradok ezen az eszközön');
        await manual(false);
        await ready();
        assert.equal(values.size, 0);
        assert.equal(nativeCalls.some(call => call.method === 'store'), false);
        await page.reload();
        await prompt();
        assert.equal(await page.locator('#owner-password').inputValue(), '');
        await manual(true, 'wrong-fixture-password');
        await prompt();
        assert.equal(values.size, 0);
        assert.equal(nativeCalls.some(call => call.method === 'store'), false);
        await page.screenshot({ path: path.join(artifacts, 'opt-in-password-form.png'), fullPage: true });
        await manual(true);
        await ready();
        assert.equal(values.get(api), secret);
        assert.equal(await page.locator('#connection-forget').isVisible(), false, 'Remembered controls are hidden from the library');
        await settingsPage();
        assert.equal(await page.locator('#connection-forget').isVisible(), true);
        assert.equal(await page.locator('#owner-password').inputValue(), '');
        assert.equal(await page.evaluate(() => [...Object.values(localStorage), ...Object.values(sessionStorage)].some(value => value.includes('e2e-test-password') || value.includes(catalogClient.token))), false);
        mark('Explicitly deselected remember and wrong-password opt-in never store; successful explicit opt-in stores only at native boundary; DOM/web storage contain no credentials');

        const beforeCold = logins.length;
        await page.reload();
        await ready();
        assert.equal(logins.length, beforeCold + 1);
        assert.equal(await page.locator('#owner-password').inputValue(), '');
        assert.equal(await page.locator('#connection-panel').isVisible(), false);
        await page.screenshot({ path: path.join(artifacts, 'remembered-mobile-ready.png'), fullPage: true });
        const generation = await page.evaluate(() => catalogClient.generation);
        await page.evaluate(() => {
            const review = document.createElement('div');
            review.id = 'foreground-review-fixture'; review.className = 'modal-overlay';
            review.textContent = 'Unsaved review fixture'; document.body.appendChild(review);
            window.dispatchEvent(new Event('media-catalog-resume'));
            window.dispatchEvent(new Event('online'));
        });
        assert.equal(await page.evaluate(() => catalogClient.generation), generation);
        assert.equal(await page.locator('#foreground-review-fixture').isVisible(), true);
        await page.evaluate(() => document.getElementById('foreground-review-fixture').remove());
        mark('Cold reload automatically signs in; ready foreground return retains token, generation and open review');

        const beforeTokenRetry = { loads: nativeCalls.filter(call => call.method === 'load').length, logins: logins.length };
        await page.route(api + '/api/server-info', route => route.abort('connectionrefused'));
        await page.evaluate(() => catalogClient.setState('unavailable', 'Injected network interruption'));
        await page.locator('#connection-retry').click();
        await page.waitForFunction(() => window.catalogClient?.state === 'unavailable' && !document.getElementById('connection-submit').disabled);
        await page.unroute(api + '/api/server-info');
        await page.locator('#connection-retry').click();
        await ready();
        assert.equal(logins.length, beforeTokenRetry.logins);
        assert.equal(nativeCalls.filter(call => call.method === 'load').length, beforeTokenRetry.loads);
        mark('Network reconnect with a live in-memory token uses no password or native load');

        await revoke();
        await page.route(api + '/api/auth/login', route => route.abort('connectionrefused'));
        await page.evaluate(() => window.dispatchEvent(new Event('media-catalog-resume')));
        await page.waitForFunction(() => window.catalogClient?.state === 'unavailable' && !document.getElementById('connection-submit').disabled);
        assert.equal(values.get(api), secret);
        await page.unroute(api + '/api/auth/login');
        await page.locator('#connection-retry').click();
        await ready();
        mark('Expired session foreground reauth is bounded; login transport failure retains saved credential and Retry succeeds');

        values.set(api, 'obsolete-fixture-password');
        const beforeInvalid = logins.length;
        await page.reload();
        await prompt();
        assert.equal(values.has(api), false);
        assert.match(await page.locator('#connection-message').innerText(), /már nem érvényes/);
        assert.equal(logins.length, beforeInvalid + 1);
        await page.reload();
        await prompt();
        assert.equal(logins.length, beforeInvalid + 1);
        await manual(true);
        await ready();
        mark('Real API 401 forgets an obsolete saved password once, prompts actionably and cannot retry blindly on reload');

        mode.gate = deferred(); mode.entered = deferred();
        const entered = mode.entered.promise;
        const beforeCancelled = logins.length;
        await page.reload();
        await entered;
        await page.locator('#connection-other-login').click();
        mode.gate.resolve(); mode.gate = null; mode.entered = null;
        await prompt();
        assert.equal(logins.length, beforeCancelled);
        assert.equal(await page.evaluate(() => catalogClient.token), null);
        await page.reload();
        await prompt();
        assert.equal(logins.length, beforeCancelled);
        const blockedLoads = nativeCalls.filter(call => call.method === 'load').length;
        await closeCatalog();
        await openRemote(); await prompt();
        assert.equal(logins.length, beforeCancelled);
        assert.equal(nativeCalls.filter(call => call.method === 'load').length, blockedLoads,
            'Manual server entry restores the durable cancellation guard before attempting saved login');
        // Earlier test profiles stored a single raw URL rather than a JSON list.
        await page.evaluate(base => localStorage.setItem('media-catalog.manual-login.v1', base), api);
        await page.reload(); await prompt();
        assert.equal(logins.length, beforeCancelled);
        await manual(true);
        await ready();
        mark('Másik belépés cancels delayed native load across reload, including earlier single-server markers, without a secret request');

        mode.forgetFailure = true;
        const beforeLogoutToken = await page.evaluate(() => catalogClient.token);
        await settingsPage();
        await page.locator('#catalog-menu-toggle').click();
        await page.locator('#connection-logout').click();
        await page.waitForFunction(() => window.catalogClient?.state === 'authentication' && !document.getElementById('connection-forget').disabled);
        assert.equal(await page.evaluate(() => catalogClient.token), null);
        assert.equal(await page.locator('#connection-submit').isDisabled(), true);
        assert.equal(values.has(api), true);
        assert.equal((await fetch(api + '/api/auth/session', { headers: { Authorization: `Bearer ${beforeLogoutToken}` } })).status, 401);
        assert.match(await page.locator('#connection-message').innerText(), /törlése nem sikerült/);
        const beforeFailedLogout = logins.length;
        await page.reload();
        await page.waitForFunction(() => window.catalogClient?.state === 'authentication');
        assert.equal(logins.length, beforeFailedLogout);
        assert.equal(await page.locator('#connection-submit').isDisabled(), true);
        mode.forgetFailure = false;
        await page.locator('#connection-forget').click();
        await launcher();
        await openRemote();
        await prompt();
        assert.equal(values.has(api), false);
        await page.reload(); await prompt();
        assert.equal(logins.length, beforeFailedLogout);
        mark('Explicit logout waits for deletion; failure clears volatile token, blocks cold auto-login, and deletion retry finishes logout');

        await manual(false); await ready();
        await settingsPage();
        await page.locator('#connection-remember').click();
        assert.equal(await page.locator('#remember-password').isChecked(), true);
        await manual(true, 'wrong-fixture-password'); await prompt();
        assert.equal(values.has(api), false);
        await manual(true); await ready();
        assert.equal(values.get(api), secret);
        await settingsPage();
        await page.locator('#connection-forget').click();
        await page.waitForFunction(() => !document.getElementById('connection-remember').disabled);
        assert.equal(values.has(api), false);
        assert.equal(await page.evaluate(() => catalogClient.state), 'ready');
        await page.reload(); await prompt();
        mark('Ready opt-in verifies the re-entered password; explicit forget keeps the current session and disables saved cold login');

        mode.storeFailure = true;
        await manual(true); await ready();
        assert.equal(values.has(api), false);
        assert.match(await page.locator('#remembered-login-message').innerText(), /Sikeres belépés, de/);
        assert.equal((await page.locator('#remembered-login-message').innerText()).includes('private detail'), false);
        await page.reload(); await prompt();
        mode.storeFailure = false;
        await manual(true); await ready();
        mark('Native save failure is reported honestly while login works; it never claims saved state or leaks exception details');

        await settingsPage();
        await closeCatalog();
        const beforeSwitch = logins.length;
        const beforeSwitchNative = nativeCalls.length;
        await openRemote(second);
        await prompt();
        assert.equal(await page.evaluate(() => catalogClient.base), second);
        assert.equal(await page.evaluate(() => catalogClient.token), null);
        assert.equal(logins.length, beforeSwitch);
        assert.equal(nativeCalls.some(call => call.method === 'store' && call.server === second), false);
        assert.ok(nativeCalls.slice(beforeSwitchNative).every(call => call.server === second), 'The new server can only inspect its own saved credential');
        await manual(true); await ready();
        assert.equal(values.get(api), secret);
        assert.equal(values.get(second), secret);
        mark('Server switch discards the old view/session and sends no old password; second-server explicit opt-in remains separately bound');

        const markerFailureToken = await page.evaluate(() => catalogClient.token);
        await page.evaluate(() => {
            const setItem = Storage.prototype.setItem;
            Storage.prototype.setItem = function (key, value) {
                if (key === 'media-catalog.manual-login.v1' || key === 'media-catalog.logout-pending.v1') {
                    throw new DOMException('Injected marker quota failure', 'QuotaExceededError');
                }
                return setItem.call(this, key, value);
            };
        });
        await settingsPage();
        await page.locator('#catalog-menu-toggle').click();
        await page.locator('#connection-logout').click();
        await launcher();
        assert.equal(values.has(second), false);
        assert.equal((await fetch(second + '/api/auth/session', { headers: { Authorization: `Bearer ${markerFailureToken}` } })).status, 401);
        mark('Nonsecret marker storage failure cannot prevent native credential deletion or real bearer revocation');

        const web = await context.newPage();
        web.on('pageerror', error => errors.push(error.message));
        await web.goto(api);
        await web.waitForFunction(() => catalogClient.state === 'authentication');
        for (const id of ['remember-password-field', 'connection-remember', 'connection-forget', 'connection-other-login']) {
            assert.equal(await web.locator('#' + id).isVisible(), false);
        }
        mark('Remembered-password controls are absent from the same-origin web client');
        assert.deepEqual(errors, []);
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
        await fs.writeFile(path.join(artifacts, 'results.json'), JSON.stringify({ native_boundary: 'injected test-only credential and remote-catalog selection bridges; encryption and local engine require real Android checks', real_api: 'two disposable authenticated servers; test login budget 100 per 60s for controlled lifecycle cases (production/default fixture remains 10)', browser: 'Chrome', checks, credential_material_written: false }, null, 2) + '\n');
    } finally {
        mode.gate?.resolve();
        if (browser) await browser.close();
        if (assets) await new Promise(resolve => assets.close(resolve));
        children.forEach(child => child.kill());
    }
})().catch(error => { console.error(error); process.exitCode = 1; });
