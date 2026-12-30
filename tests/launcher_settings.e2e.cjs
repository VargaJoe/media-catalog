// node tests/launcher_settings.e2e.cjs
// Actual shared UI and disposable authenticated API. Native selection/picker
// boundaries are explicit test fixtures; local engines and credentials are not faked.
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs/promises');
const http = require('node:http');
const path = require('node:path');
const { chromium } = require('playwright');
const { installRemoteSelectionNative } = require('./native_remote_selection_fixture.cjs');

const root = path.resolve(__dirname, '..');
const output = path.join(root, 'artifacts', 'launcher-settings-e2e');
const scratch = path.join(root, '.build', 'tmp', 'launcher-settings-e2e');
const skins = ['dense-v1', 'comfortable-v1', 'detailed-v1', 'timeline-v1'];
const profiles = [
    { platform: 'windows', viewport: { width: 1440, height: 900 } },
    { platform: 'android', viewport: { width: 390, height: 844 } }
];
const pause = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
async function deadline(operation, milliseconds, message) {
    let timer;
    try {
        return await Promise.race([operation, new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error(message)), milliseconds);
        })]);
    } finally { clearTimeout(timer); }
}

(async () => {
    const results = [], fixtures = [], assetServers = [], pageErrors = [], diagnostics = [];
    let browserServer, browser, page, currentPlatform = 'setup';
    const check = async (name, action) => {
        const started = Date.now();
        try {
            await action();
            results.push({ platform: currentPlatform, name, passed: true, elapsed_ms: Date.now() - started });
        } catch (error) {
            results.push({ platform: currentPlatform, name, passed: false,
                message: error.stack, elapsed_ms: Date.now() - started });
            await page?.screenshot({ path: path.join(output, `${currentPlatform}-failure.png`), fullPage: true }).catch(() => {});
            console.error(`${currentPlatform} / ${name}: ${error.message}`);
            throw error;
        }
    };
    const startFixture = async () => {
        const python = process.env.MEDIA_CATALOG_TEST_PYTHON || path.join(root, '.build', 'beta-windows-current-venv', 'Scripts', 'python.exe');
        const child = spawn(python, ['-u', path.join(__dirname, 'serve_remote_fixture.py')], {
            cwd: root, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
            env: { ...process.env, TEMP: scratch, TMP: scratch }
        });
        fixtures.push(child);
        child.stderr.on('data', chunk => diagnostics.push(String(chunk)));
        let stdout = '';
        const port = await new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('Disposable API startup timed out')), 30000);
            child.once('error', error => { clearTimeout(timer); reject(error); });
            child.once('exit', code => { clearTimeout(timer); reject(new Error(`Disposable API exited ${code}`)); });
            child.stdout.on('data', chunk => {
                stdout += chunk;
                const match = stdout.match(/FIXTURE_PORT=(\d+)/);
                if (match) { clearTimeout(timer); resolve(Number(match[1])); }
            });
        });
        const address = `http://127.0.0.1:${port}`;
        for (let attempt = 0; attempt < 100; attempt++) {
            try { if ((await fetch(address + '/api/server-info')).ok) return address; } catch (_) { }
            await pause(100);
        }
        throw new Error('Disposable API did not become ready');
    };
    const serveAssets = async platform => {
        const version = (await fs.readFile(path.join(root, 'VERSION'), 'utf8')).trim();
        const server = http.createServer(async (request, response) => {
            try {
                const pathname = new URL(request.url, 'http://localhost').pathname;
                response.setHeader('Cache-Control', 'no-store');
                if (pathname === '/static/client-config.js') {
                    response.setHeader('Content-Type', 'text/javascript');
                    return response.end('window.MEDIA_CATALOG_CLIENT=' + JSON.stringify({ native: true, platform, version }) + ';');
                }
                const relative = pathname === '/' ? 'static/index.html' : pathname.startsWith('/layouts/') ? 'static' + pathname : pathname.slice(1);
                const file = path.resolve(root, relative);
                if (!file.startsWith(path.join(root, 'static') + path.sep)) { response.statusCode = 404; return response.end(); }
                const extension = path.extname(file);
                response.setHeader('Content-Type', ({ '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml',
                    '.png': 'image/png', '.ico': 'image/x-icon' })[extension] || 'text/html');
                response.end(await fs.readFile(file));
            } catch (_) { response.statusCode = 404; response.end(); }
        });
        assetServers.push(server);
        await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
        return `http://127.0.0.1:${server.address().port}`;
    };
    const installSelection = async (context, platform) => {
        const native = await installRemoteSelectionNative(context);
        const choices = [];
        const parent = path.join(scratch, 'generated-windows-catalogues');
        const customParent = path.join(scratch, 'generated-custom-catalogues');
        let selectedParent = parent;
        let failedPreferenceSaves = 0;
        await context.exposeBinding('__launcherPreferenceSave', () => {
            if (failedPreferenceSaves > 0) { failedPreferenceSaves--; return false; }
            return true;
        });
        const gates = new Map();
        const hold = method => {
            assert.equal(gates.has(method), false);
            let entered, release;
            const arrival = new Promise(resolve => entered = resolve);
            const pending = new Promise(resolve => release = resolve);
            const gate = { arrival, entered, pending, release };
            gates.set(method, gate);
            return gate;
        };
        await context.exposeBinding('__launcherGate', async (_, method) => {
            const gate = gates.get(method);
            if (!gate) return;
            gate.entered();
            await gate.pending;
            if (gates.get(method) === gate) gates.delete(method);
        });
        await context.exposeBinding('__launcherChoice', (_, method, options = {}) => {
            choices.push({ method, ...options });
            if (method === 'getFolder') return { path: selectedParent };
            if (method === 'chooseFolder') return { path: selectedParent = customParent };
            // Native pickers are deliberately cancelled. They never synthesize
            // a working local catalogue or replace HTTP authentication.
            return null;
        });
        await context.addInitScript(({ platform }) => {
            if (platform === 'windows') {
                const invoke = async (method, options) => {
                    if (method === 'openCatalog' || method === 'closeCatalog')
                        await window.__launcherGate(method === 'openCatalog' ? 'open' : 'close');
                    if (method === 'savePreferences' && !await window.__launcherPreferenceSave())
                        throw new Error('Synthetic native preference persistence failure');
                    const result = await window.__remoteSelectionNative(method, options);
                    if (method === 'setResume') await window.__launcherGate('resume');
                    if (method === 'savePreferences') await window.__launcherGate('preferences');
                    return result;
                };
                window.pywebview = { api: {
                    load_catalog_session: () => invoke('loadSession'),
                    open_catalog: value => invoke('openCatalog', { value }),
                    close_catalog: () => invoke('closeCatalog'),
                    set_catalog_resume: enabled => invoke('setResume', { enabled }),
                    save_catalog_page: page => invoke('savePage', { page }),
                    save_catalog_preferences: value => invoke('savePreferences', { value }),
                    load_operation_markers: async () => (await invoke('loadOperationMarkers')).markers,
                    save_operation_marker: async (key, value, expected) => (await invoke('saveOperationMarker', { key, value, expected })).markers,
                    choose_catalog: create => window.__launcherChoice('choose', { create }),
                    get_catalog_folder: () => window.__launcherChoice('getFolder'),
                    choose_catalog_folder: () => window.__launcherChoice('chooseFolder'),
                    create_named_catalog: (name, parent) => window.__launcherChoice('createNamed', { name, parent }),
                    exit_app: () => window.__launcherChoice('exit')
                } };
            } else {
                // Run before the page's DOMContentLoaded lifecycle starts. The
                // shared selection fixture retains all real remote/session APIs.
                document.addEventListener('DOMContentLoaded', () => {
                    const plugin = window.Capacitor.Plugins.CatalogRuntime;
                    for (const [method, phase] of [['openCatalog', 'open'], ['closeCatalog', 'close'], ['setResume', 'resume'], ['savePreferences', 'preferences']]) {
                        const original = plugin[method];
                        plugin[method] = async options => {
                            if (phase === 'open' || phase === 'close') await window.__launcherGate(phase);
                            if (phase === 'preferences' && !await window.__launcherPreferenceSave())
                                throw new Error('Synthetic native preference persistence failure');
                            const result = await original(options);
                            if (phase === 'resume' || phase === 'preferences') await window.__launcherGate(phase);
                            return result;
                        };
                    }
                    plugin.chooseCatalog = async ({ create }) => {
                        await window.__launcherChoice('choose', { create });
                        return { cancelled: true };
                    };
                    plugin.exitApp = () => window.__launcherChoice('exit');
                }, { once: true });
            }
        }, { platform });
        return { native, choices, parent, customParent, hold,
            failPreferences: count => { failedPreferenceSaves = count; } };
    };
    const home = async () => {
        await page.locator('#entry-home').waitFor({ state: 'visible' });
        await page.waitForFunction(() => window.catalogClient?.state === 'disconnected' && !document.getElementById('catalog-new').disabled);
    };
    const category = async name => {
        const button = page.locator(`#settings-category-${name}`);
        if (!(await button.isVisible())) await page.locator('#settings-categories-back').click();
        await button.click();
        await page.locator(`#settings-pane-${name}`).waitFor({ state: 'visible' });
    };
    const navigate = async name => {
        if (!(await page.locator('#catalog-menu').isVisible())) await page.locator('#catalog-menu-toggle').click();
        await page.locator(`#catalog-menu a[data-page="${name}"]`).click();
        await page.waitForFunction(target => window.app?.currentPage === target && location.hash === '#' + target, name);
    };
    const connectTo = async address => {
        await page.locator('#entry-remote').click();
        await page.locator('#server-url').fill(address);
        await page.locator('#connection-submit').click();
        await page.waitForFunction(() => window.catalogClient?.state === 'authentication' && !document.getElementById('connection-submit').disabled);
    };
    const apiCall = endpoint => page.evaluate(async endpoint => {
        const response = await catalogClient.fetch(endpoint);
        if (!response.ok) throw new Error(`Disposable API ${endpoint}: ${response.status}`);
        return response.json();
    }, endpoint);

    try {
        await fs.mkdir(output, { recursive: true });
        await fs.mkdir(scratch, { recursive: true });
        browserServer = await chromium.launchServer({ headless: true,
            executablePath: process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe', args: ['--disable-gpu'] });
        browser = await chromium.connect(browserServer.wsEndpoint());
        for (const profile of profiles) {
            currentPlatform = profile.platform;
            const context = await browser.newContext({ viewport: profile.viewport, colorScheme: 'light' });
            try {
                const api = await startFixture();
                const ui = await serveAssets(profile.platform);
                const selection = await installSelection(context, profile.platform);
                page = await context.newPage();
                page.setDefaultTimeout(12000);
                page.on('pageerror', error => pageErrors.push({ platform: profile.platform, message: error.message }));
                page.on('dialog', dialog => dialog.dismiss());
                const writes = [];
                page.on('request', request => {
                    if (request.url().startsWith(api + '/api/') && !['GET', 'HEAD', 'OPTIONS'].includes(request.method()))
                        writes.push({ path: new URL(request.url()).pathname, method: request.method() });
                });
                await page.goto(ui);
                await check('clean initial home before App or authentication', async () => {
                    await home();
                    for (const selector of ['#entry-header', '#entry-settings', '#catalog-new', '#catalog-open', '#entry-remote'])
                        assert.equal(await page.locator(selector).isVisible(), true, selector);
                    for (const selector of ['#server-field', '#connection-form', '#connection-toolbar', '#catalog-header', '#catalog-close', '#settings-panel'])
                        assert.equal(await page.locator(selector).isVisible(), false, selector);
                    assert.equal(await page.evaluate(() => window.app instanceof App), false);
                    assert.deepEqual(writes, []);
                    await page.screenshot({ path: path.join(output, `${profile.platform}-home.png`), fullPage: true });
                });
                await check('named create form cancellation and explicit native picker boundary', async () => {
                    await page.locator('#catalog-new').click();
                    await page.locator('#catalog-create-form').waitFor({ state: 'visible' });
                    assert.equal(await page.locator('#connection-form').isVisible(), false);
                    if (profile.platform === 'windows') {
                        await page.waitForFunction(expected => document.getElementById('catalog-parent').value === expected, selection.parent);
                        await page.locator('#catalog-parent-change').click();
                        await page.waitForFunction(expected => document.getElementById('catalog-parent').value === expected, selection.customParent);
                    } else assert.equal(await page.locator('#catalog-create-storage').isVisible(), true);
                    await page.locator('#catalog-name').fill('Generated collection');
                    await page.screenshot({ path: path.join(output, `${profile.platform}-new.png`), fullPage: true });
                    await page.locator('#catalog-create-cancel').click();
                    await home();
                    assert.equal(selection.choices.some(choice => choice.method === 'createNamed' || choice.method === 'choose'), false);
                    await page.locator('#catalog-open').click();
                    await page.waitForFunction(() => !document.getElementById('catalog-open').disabled);
                    assert.deepEqual(selection.choices.filter(choice => choice.method === 'choose'), [{ method: 'choose', create: false }]);
                    await page.locator('#catalog-new').click();
                    await page.locator('#catalog-name').fill('Generated collection');
                    await page.locator('#catalog-create-submit').click();
                    await page.waitForFunction(() => !document.getElementById('catalog-create-submit').disabled);
                    if (profile.platform === 'windows') assert.deepEqual(selection.choices.find(choice => choice.method === 'createNamed'),
                        { method: 'createNamed', name: 'Generated collection', parent: selection.customParent });
                    else assert.deepEqual(selection.choices.filter(choice => choice.method === 'choose'),
                        [{ method: 'choose', create: false }, { method: 'choose', create: true }]);
                    await page.locator('#catalog-create-cancel').click();
                    await home();
                    assert.deepEqual(writes, []);
                });
                await check('settings before App has categories, four skins, and a home return', async () => {
                    await page.locator('#entry-settings').click();
                    await page.locator('#settings-panel').waitFor({ state: 'visible' });
                    assert.equal(await page.evaluate(() => window.app instanceof App), false);
                    for (const name of ['general', 'appearance', 'catalog', 'about']) await category(name);
                    await category('appearance');
                    assert.deepEqual(await page.locator('#layout-selector option').evaluateAll(options => options.map(option => option.value)), skins);
                    for (const skin of skins) {
                        await page.locator('#layout-selector').selectOption(skin);
                        await page.waitForFunction(expected => document.body.dataset.layout === expected && !!document.getElementById('layout-stylesheet').sheet, skin);
                        assert.equal(await page.evaluate(() => window.app instanceof App), false);
                    }
                    await page.locator('#appearance-selector').selectOption('dark');
                    assert.equal(await page.locator('body').getAttribute('data-theme'), 'dark');
                    await page.screenshot({ path: path.join(output, `${profile.platform}-preapp-settings.png`), fullPage: true });
                    await category('catalog');
                    assert.equal(await page.locator('#settings-catalog-empty').isVisible(), true);
                    assert.equal(await page.locator('#catalog-close').isVisible(), false);
                    await page.locator('#settings-home').click();
                    await home();
                    assert.equal(selection.native.snapshot().preferences.layout, 'timeline-v1');
                    assert.equal(selection.native.snapshot().preferences.appearance, 'dark');
                    assert.deepEqual(writes, []);
                });
                await check('remote selection and login cancel return to local choices before authentication', async () => {
                    await page.locator('#entry-remote').click();
                    assert.equal(await page.locator('#server-field').isVisible(), true);
                    assert.equal(await page.locator('#catalog-close').isVisible(), false);
                    await page.locator('#entry-cancel').click();
                    await home();
                    await connectTo(api);
                    assert.equal(await page.locator('#owner-password').isVisible(), true);
                    assert.equal(await page.evaluate(() => window.app instanceof App), false);
                    assert.equal(await page.locator('#catalog-close').isVisible(), false);
                    assert.equal(await page.locator('#catalog-close').getAttribute('hidden'), '');
                    assert.equal(await page.locator('#connection-toolbar').isVisible(), false);
                    await Promise.all([page.waitForEvent('load'), page.locator('#entry-cancel').click()]);
                    await home();
                    assert.equal(selection.native.snapshot().active, null);
                    assert.deepEqual(writes, []);
                    assert.equal(await page.locator('#catalog-history button').count(), 1);
                });
                await check('held resume response preserves a newer skin preference', async () => {
                    await page.locator('#entry-settings').click();
                    await category('general');
                    const held = selection.hold('resume');
                    try {
                        await page.locator('#catalog-resume').check();
                        await deadline(held.arrival, 12000, 'Native resume save did not arrive');
                        await category('appearance');
                        await page.locator('#layout-selector').selectOption('dense-v1');
                        await page.waitForFunction(() => document.body.dataset.layout === 'dense-v1');
                        for (let attempt = 0; attempt < 100 && selection.native.snapshot().preferences.layout !== 'dense-v1'; attempt++) await pause(20);
                        assert.equal(selection.native.snapshot().preferences.layout, 'dense-v1');
                    } finally { held.release(); }
                    await page.waitForFunction(() => !document.getElementById('catalog-resume').disabled);
                    assert.equal(await page.locator('body').getAttribute('data-layout'), 'dense-v1');
                    assert.equal(selection.native.snapshot().preferences.layout, 'dense-v1');
                    await category('general');
                    assert.equal(await page.locator('#catalog-resume').isChecked(), true);
                    await category('catalog');
                    await page.locator('#settings-home').click();
                    await home();
                });
                await check('pre-App preferences show persistence failure and retry latest saves in order', async () => {
                    await page.locator('#entry-settings').click();
                    await category('appearance');
                    selection.failPreferences(1);
                    await page.locator('#layout-selector').selectOption('comfortable-v1');
                    await page.locator('#settings-feedback').waitFor({ state: 'visible' });
                    assert.match(await page.locator('#settings-feedback').textContent(), /nem sikerült menteni/);
                    assert.equal(selection.native.snapshot().preferences.layout, 'dense-v1');
                    await page.locator('#layout-selector').selectOption('detailed-v1');
                    await page.locator('#settings-feedback').waitFor({ state: 'hidden' });
                    assert.equal(selection.native.snapshot().preferences.layout, 'detailed-v1');
                    assert.equal(await page.locator('#settings-feedback').textContent(), '');
                    const held = selection.hold('preferences');
                    try {
                        await page.locator('#layout-selector').selectOption('dense-v1');
                        await deadline(held.arrival, 12000, 'Native preference save did not arrive');
                        await page.locator('#layout-selector').selectOption('comfortable-v1');
                        assert.equal(selection.native.snapshot().preferences.layout, 'dense-v1');
                    } finally { held.release(); }
                    for (let attempt = 0; attempt < 100 && selection.native.snapshot().preferences.layout !== 'comfortable-v1'; attempt++) await pause(20);
                    assert.equal(selection.native.snapshot().preferences.layout, 'comfortable-v1');
                    assert.equal(await page.locator('body').getAttribute('data-layout'), 'comfortable-v1');
                    await category('catalog');
                    await page.locator('#settings-home').click();
                    await home();
                });
                await check('native remote transition blocks Cancel until selection settles', async () => {
                    const second = await startFixture();
                    await connectTo(api);
                    const closing = selection.hold('close'), opening = selection.hold('open');
                    try {
                        await page.locator('#server-url').fill(second);
                        await page.locator('#connection-submit').click();
                        await deadline(closing.arrival, 12000, 'Native close transition did not arrive');
                        assert.equal(await page.locator('#entry-cancel').isDisabled(), true);
                        await page.keyboard.press('Escape');
                        await page.evaluate(() => document.getElementById('entry-cancel').dispatchEvent(new MouseEvent('click', { bubbles: true })));
                        assert.equal(selection.native.snapshot().active.url, api);
                        closing.release();
                        await deadline(opening.arrival, 12000, 'Native open transition did not arrive');
                        assert.equal(await page.locator('#entry-cancel').isDisabled(), true);
                        await page.keyboard.press('Escape');
                        await page.evaluate(() => document.getElementById('entry-cancel').dispatchEvent(new MouseEvent('click', { bubbles: true })));
                        assert.equal(selection.native.snapshot().active, null);
                        const reloaded = page.waitForEvent('load');
                        opening.release();
                        await reloaded;
                    } finally { closing.release(); opening.release(); }
                    await page.waitForFunction(() => catalogClient.state === 'authentication' && !document.getElementById('entry-cancel').disabled);
                    assert.equal(selection.native.snapshot().active.url, second);
                    assert.equal(await page.locator('#catalog-close').isVisible(), false);
                    await Promise.all([page.waitForEvent('load'), page.locator('#entry-cancel').click()]);
                    await home();
                    assert.equal(selection.native.snapshot().active, null);
                    assert.deepEqual(writes, []);
                });
                await check('real authentication retains settings and catalogue controls', async () => {
                    await connectTo(api);
                    if (await page.locator('#remember-password-field').isVisible()) await page.locator('#remember-password').uncheck();
                    await page.locator('#owner-password').fill('e2e-test-password');
                    await page.locator('#connection-submit').click();
                    await page.waitForFunction(() => catalogClient.state === 'ready' && window.app instanceof App);
                    await page.locator('.overview-metrics').waitFor();
                    assert.equal(await page.locator('#entry-header').isVisible(), false);
                    assert.equal(await page.locator('#catalog-header').isVisible(), true);
                    assert.deepEqual(writes, [{ path: '/api/auth/login', method: 'POST' }]);
                    await page.locator('#catalog-menu-toggle').click();
                    assert.equal(await page.locator('#catalog-close').isVisible(), true);
                    assert.equal(await page.locator('#connection-logout').isVisible(), true);
                    assert.deepEqual(await page.locator('#catalog-menu a[data-page]').evaluateAll(links => links.map(link => link.dataset.page)),
                        ['home', 'library', 'people', 'history', 'progress', 'collections', 'import', 'settings']);
                    await page.locator('#catalog-menu a[data-page="settings"]').click();
                    await page.waitForFunction(() => app.currentPage === 'settings');
                    await category('catalog');
                    assert.equal(await page.locator('#settings-connection-slot #connection-toolbar').isVisible(), true);
                    assert.equal(await page.locator('#settings-catalog-empty').isVisible(), false);
                    assert.equal((await page.locator('#settings-server-address').textContent()).trim(), api);
                    await page.screenshot({ path: path.join(output, `${profile.platform}-connected-settings.png`), fullPage: true });
                    await category('appearance');
                    selection.failPreferences(1);
                    await page.locator('#layout-selector').selectOption('dense-v1');
                    await page.locator('#settings-feedback').waitFor({ state: 'visible' });
                    assert.match(await page.locator('#settings-feedback').textContent(), /nem sikerült menteni/);
                    await page.locator('#layout-selector').selectOption('detailed-v1');
                    await page.locator('#settings-feedback').waitFor({ state: 'hidden' });
                    assert.equal(selection.native.snapshot().preferences.layout, 'detailed-v1');
                    await navigate('library');
                    const actions = profile.viewport.width <= 960 ? '.library-mobile-actions' : '.library-header-actions';
                    assert.equal(await page.locator(actions + (profile.viewport.width <= 960 ? ' .library-add-action' : ' .btn-add-book')).isVisible(), true);
                    await page.locator(actions + ' [aria-label="Keresés"]').click();
                    assert.equal(await page.locator('#library-search').isVisible(), true);
                    await navigate('people');
                    await page.locator('#people-list').waitFor();
                    await navigate('import');
                    assert.equal(await page.locator('#import-file').isVisible(), true);
                });
                await check('healthy real import shows active progress without a recovery banner', async () => {
                    const title = `Generated ${profile.platform} launcher import`;
                    const xml = `<bookinfo><booklist><book><index>99701</index><mainsection><title>${title}</title><bpid>generated</bpid></mainsection></book></booklist></bookinfo>`;
                    await page.locator('#import-file').setInputFiles({ name: 'generated-launcher.xml', mimeType: 'application/xml', buffer: Buffer.from(xml) });
                    await page.locator('#import-preview-button').click();
                    await page.waitForFunction(() => !!app.clz?.preview && !app.clz.busy);
                    assert.equal(await page.evaluate(() => app.clz.preview.new_count), 1);
                    assert.equal(await page.locator('#import-recovery-notice').isVisible(), false);
                    let arrived, release, fulfilled, rejected;
                    const arrival = new Promise(resolve => arrived = resolve);
                    const gate = new Promise(resolve => release = resolve);
                    const completion = new Promise((resolve, reject) => { fulfilled = resolve; rejected = reject; });
                    completion.catch(() => {}); // Observed below, including failures before arrival.
                    const importResponses = [];
                    const delayed = async route => {
                        try {
                            const response = await route.fetch();
                            const receipt = await response.json();
                            importResponses.push({ method: route.request().method(), status: response.status(),
                                imported_count: receipt.imported_count, skipped_count: receipt.skipped_count });
                            arrived();
                            await gate;
                            await route.fulfill({ response });
                            fulfilled();
                        } catch (error) { rejected(error); }
                    };
                    await page.route(api + '/api/import-clz', delayed);
                    try {
                        await page.locator('#import-confirm').click();
                        await deadline(arrival, 12000, 'Real import response did not arrive');
                        await page.waitForFunction(() => app.clz?.busy && app.clz.stage === 'saving');
                        assert.equal(await page.locator('#import-status progress').isVisible(), true);
                        assert.match(await page.locator('#import-status').textContent(), /Importálás folyamatban/);
                        assert.equal(await page.locator('#import-recovery-notice').isVisible(), false);
                        assert.equal((await apiCall('/api/items')).filter(item => item.title === title).length, 1);
                        await page.screenshot({ path: path.join(output, `${profile.platform}-import-progress.png`), fullPage: true });
                    } finally {
                        release();
                        await deadline(completion, 12000, 'Real import response was not fulfilled');
                        await page.unroute(api + '/api/import-clz', delayed);
                    }
                    await page.waitForFunction(() => !!app.clz?.result && !app.clz.busy);
                    assert.equal(await page.evaluate(() => app.clz.result.imported_count), 1,
                        JSON.stringify({ importResponses, importPosts: writes.filter(write => write.path === '/api/import-clz') }));
                    assert.equal(await page.locator('#import-recovery-notice').isVisible(), false);
                    assert.equal(await page.evaluate(() => CatalogIdentity.storage().getItem('media-catalog.pending-import.v1')), null);
                    assert.equal(writes.filter(write => write.path === '/api/import-clz').length, 1);
                });
            } catch (error) {
                console.error(`${profile.platform}: ${error.message}`);
                if (!results.some(result => result.platform === profile.platform && !result.passed))
                    results.push({ platform: profile.platform, name: 'setup', passed: false, message: error.stack });
            } finally {
                await page?.unrouteAll({ behavior: 'ignoreErrors' }).catch(() => {});
                await context.close();
                page = null;
            }
        }
        currentPlatform = 'shared';
        await check('zero browser page errors', async () => assert.deepEqual(pageErrors, []));
    } catch (error) {
        console.error(error.stack);
        if (!results.some(result => !result.passed)) results.push({ platform: currentPlatform, name: 'setup', passed: false, message: error.stack });
    } finally {
        // Windows venv redirectors can leave a real Python child holding the
        // inherited pipes. Each PID here was spawned and owned by this harness.
        for (const child of fixtures) {
            if (process.platform === 'win32' && child.pid && child.exitCode === null && child.signalCode === null)
                spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 10000 });
            else child.kill();
        }
        const ownedBrowser = browserServer?.process();
        await Promise.race([Promise.allSettled([browserServer?.kill(), browser?.close()]), pause(3000)]);
        if (ownedBrowser && ownedBrowser.exitCode === null && ownedBrowser.signalCode === null) {
            if (process.platform === 'win32') spawnSync('taskkill.exe', ['/PID', String(ownedBrowser.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 10000 });
            else ownedBrowser.kill('SIGKILL');
        }
        for (const server of assetServers) await new Promise(resolve => { server.close(resolve); server.closeAllConnections?.(); });
        await fs.writeFile(path.join(output, 'fixture-diagnostics.txt'), diagnostics.join(''));
        const report = { generated_at: new Date().toISOString(), real_authenticated_api: true,
            native_selection_fixture: true, native_local_engine_tested: false, owner_data_accessed: false,
            passed: results.filter(result => result.passed).length, failed: results.filter(result => !result.passed).length,
            page_errors: pageErrors, results };
        await fs.writeFile(path.join(output, 'results.json'), JSON.stringify(report, null, 2));
        // Match the repository's other browser harness: after all owned native
        // processes/servers are stopped, dispose Playwright's protocol handles.
        process.stdout.write(JSON.stringify({ passed: report.passed, failed: report.failed, output }) + '\n',
            () => process.exit(report.failed ? 1 : 0));
    }
})();
