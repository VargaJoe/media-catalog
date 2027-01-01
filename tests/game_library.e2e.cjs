// Real isolated HTTP API and shared game UI. Native profiles use the built
// platform assets with a remote-selection shell fixture, not a physical device.
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs/promises');
const http = require('node:http');
const path = require('node:path');
const { chromium } = require('playwright');
const { installRemoteSelectionNative } = require('./native_remote_selection_fixture.cjs');

const root = path.resolve(__dirname, '..');
const output = path.join(root, '.build', 'game-library-ui', 'e2e');
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const profiles = [
    { name: 'web-desktop', viewport: { width: 1440, height: 1000 } },
    { name: 'web-mobile', viewport: { width: 390, height: 844 } },
    { name: 'windows-remote-shell', platform: 'windows', assets: 'build/client-windows', viewport: { width: 1440, height: 1000 } },
    { name: 'android-remote-shell', platform: 'android', assets: 'mobile/www', viewport: { width: 390, height: 844 } }
].filter(profile => !process.env.MEDIA_CATALOG_GAME_UI_PROFILES ||
    process.env.MEDIA_CATALOG_GAME_UI_PROFILES.split(',').includes(profile.name));

async function serveAssets(directory) {
    const absolute = path.resolve(root, directory);
    const server = http.createServer(async (request, response) => {
        try {
            const pathname = new URL(request.url, 'http://localhost').pathname;
            const file = path.resolve(absolute, '.' + (pathname === '/' ? '/index.html' : pathname));
            if (!file.startsWith(absolute + path.sep)) { response.statusCode = 404; return response.end(); }
            response.setHeader('Cache-Control', 'no-store');
            response.setHeader('Content-Type', ({ '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml',
                '.png': 'image/png', '.woff2': 'font/woff2' })[path.extname(file)] || 'text/html');
            response.end(await fs.readFile(file));
        } catch (_) { response.statusCode = 404; response.end(); }
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    return { server, url: `http://127.0.0.1:${server.address().port}` };
}

(async () => {
    let backend, browser, browserServer, page;
    const assetServers = [], diagnostics = [], errors = [], results = [], assetChecks = [];
    let activeProfile = null;
    try {
        assert.ok(profiles.length, 'At least one known game UI profile must be selected');
        const scratch = path.join(output, 'tmp');
        await fs.mkdir(scratch, { recursive: true });
        await fs.rm(path.join(output, 'failure.png'), { force: true });
        const python = process.env.MEDIA_CATALOG_TEST_PYTHON || path.join(root, '.build', 'agent-access-venv', 'Scripts', 'python.exe');
        backend = spawn(python, ['-u', path.join(__dirname, 'serve_game_library_fixture.py')], {
            cwd: root, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
            env: { ...process.env, TEMP: scratch, TMP: scratch }
        });
        backend.stderr.on('data', chunk => diagnostics.push(String(chunk)));
        const port = await new Promise((resolve, reject) => {
            let stdout = '';
            const timer = setTimeout(() => reject(new Error('Disposable game HTTP API startup timed out')), 30000);
            backend.once('error', error => { clearTimeout(timer); reject(error); });
            backend.once('exit', code => { clearTimeout(timer); reject(new Error(`Disposable game API exited ${code}: ${diagnostics.join('')}`)); });
            backend.stdout.on('data', chunk => {
                stdout += chunk;
                const match = stdout.match(/FIXTURE_PORT=(\d+)/);
                if (match) { clearTimeout(timer); resolve(Number(match[1])); }
            });
        });
        const api = `http://127.0.0.1:${port}`;
        let ready = false;
        for (let attempt = 0; attempt < 100; attempt++) {
            try { if ((await fetch(api + '/api/server-info')).ok) { ready = true; break; } } catch (_) { }
            await pause(100);
        }
        assert.ok(ready, 'Disposable real HTTP API must start');
        const info = await (await fetch(api + '/api/server-info')).json();
        assert.equal(info.game_library_ui, 1);
        const login = await fetch(api + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ password: 'e2e-test-password', client: 'native' }) });
        assert.equal(login.status, 200);
        const ownerToken = (await login.json()).token;
        const request = async (method, route, payload) => {
            const response = await fetch(api + route, { method, headers: { Authorization: 'Bearer ' + ownerToken,
                ...(payload === undefined ? {} : { 'Content-Type': 'application/json' }) },
                ...(payload === undefined ? {} : { body: JSON.stringify(payload) }) });
            assert.equal(response.status, 200, method + ' ' + route + ': ' + await response.clone().text());
            return response.json();
        };
        const create = (title, extra = {}) => request('POST', '/api/items', { title, media_type: 'game', ...extra });
        const ownerships = [
            { key: 'steam:pc', store: 'Steam', platform: 'PC', acquired_on: null, price: null,
                acquisition_status: 'x', source_reference: 'Synthetic Sheet!A2:H2',
                source_payload: { Bought: 'x', raw: ['Preserve this synthetic source', null], row: 2 } },
            { key: 'gog:xbox', store: 'GOG', platform: 'XBOX360', acquired_on: '2026-12-25', price: '0',
                acquisition_status: 'f', url: 'https://example.test/gog/synthetic', external_id: '00017',
                source_reference: 'Synthetic Sheet!A2:H2', source_payload: { Bought: 'f', Date: '2026-12-25', row: 2 } }
        ];
        const base = await create('Synthetic orbital game', { edition: 'Standard',
            source_identity: { namespace: 'synthetic-game-ui', key: 'row:base' },
            game: { is_dlc: false, base_game_id: null }, ownerships,
            acquisition_date: '2020-01-02', acquisition_source: 'Legacy general channel', acquisition_price: 'Legacy unspecified' });
        await request('PUT', `/api/items/${base.id}/metadata`, { platform: 'Legacy platform', developer: 'Synthetic legacy studio' });
        const edition = await create('Synthetic orbital game', { edition: 'Deluxe',
            source_identity: { namespace: 'synthetic-game-ui', key: 'row:edition' } });
        const linked = await create('Synthetic linked expansion', { source_identity: { namespace: 'synthetic-game-ui', key: 'row:linked' },
            game: { is_dlc: true, base_game_id: base.id } });
        const unresolved = await create('Synthetic unresolved expansion', { source_identity: { namespace: 'synthetic-game-ui', key: 'row:unresolved' },
            game: { is_dlc: true, base_game_id: null } });
        const legacy = await create('Synthetic legacy game');
        const book = await request('POST', '/api/items', { title: 'Synthetic protected book', media_type: 'book', notes: 'Preserve book notes' });
        const comic = await request('POST', '/api/items', { title: 'Synthetic protected comic', media_type: 'comic', notes: 'Preserve comic notes' });
        const baseline = {
            base: await request('GET', `/api/items/${base.id}`), metadata: await request('GET', `/api/items/${base.id}/metadata`),
            identities: await request('GET', `/api/items/${base.id}/source-identities`),
            ownerships: await request('GET', `/api/items/${base.id}/ownerships`),
            book: await request('GET', `/api/items/${book.id}`), comic: await request('GET', `/api/items/${comic.id}`),
            ids: (await request('GET', '/api/items')).map(item => item.id).sort((a, b) => a - b)
        };
        const idSet = [base, edition, linked, unresolved, legacy].map(item => item.id);
        for (const profile of profiles.filter(value => value.assets)) {
            const config = await fs.readFile(path.join(root, profile.assets, 'static/client-config.js'), 'utf8');
            assert.match(config, new RegExp(`"platform":"${profile.platform}"`));
            const hashes = {};
            for (const filename of ['game-library.js', 'game-library.css', 'app.js', 'catalog-view.js']) {
                const source = await fs.readFile(path.join(root, 'static', filename));
                const copied = await fs.readFile(path.join(root, profile.assets, 'static', filename));
                hashes[filename] = createHash('sha256').update(source).digest('hex');
                assert.equal(createHash('sha256').update(copied).digest('hex'), hashes[filename],
                    `${profile.platform} must use the current actual copied ${filename}`);
            }
            const assets = await serveAssets(profile.assets);
            assetServers.push(assets.server); profile.url = assets.url;
            assetChecks.push({ platform: profile.platform, asset_directory: profile.assets, current_copy_verified: true, sha256: hashes });
        }
        browserServer = await chromium.launchServer({ headless: true,
            executablePath: process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe', args: ['--disable-gpu'] });
        browser = await chromium.connect(browserServer.wsEndpoint());
        for (const profile of profiles) {
            activeProfile = profile.name;
            const checks = [], context = await browser.newContext({ viewport: profile.viewport });
            if (profile.platform) await installRemoteSelectionNative(context);
            if (profile.platform === 'windows') {
                // Adapt the same remote-selection fixture to the desktop
                // bridge names. No local catalog engine or credentials exist.
                await context.addInitScript(() => {
                    const invoke = (method, options) => window.__remoteSelectionNative(method, options);
                    window.pywebview = { api: {
                        load_catalog_session: () => invoke('loadSession'),
                        open_catalog: value => invoke('openCatalog', { value }),
                        close_catalog: () => invoke('closeCatalog'),
                        set_catalog_resume: enabled => invoke('setResume', { enabled }),
                        save_catalog_page: page => invoke('savePage', { page }),
                        save_catalog_preferences: value => invoke('savePreferences', { value }),
                        load_operation_markers: async () => (await invoke('loadOperationMarkers')).markers,
                        save_operation_marker: async (key, value, expected) => (await invoke('saveOperationMarker', { key, value, expected })).markers,
                        choose_catalog: async () => null,
                        exit_app: async () => { throw new Error('Native exit is outside this remote-shell fixture'); }
                    } };
                });
            }
            page = await context.newPage(); page.setDefaultTimeout(15000);
            page.on('pageerror', error => errors.push({ profile: profile.name, message: error.message }));
            let summaryReads = 0;
            const mutationRequests = [];
            page.on('request', request => {
                if (request.url() === api + '/api/game-library/summary') summaryReads++;
                if (request.url() === `${api}/api/items/${base.id}/ownerships` && request.method() === 'POST') mutationRequests.push(request.postDataJSON());
            });
            await page.goto(profile.url || api);
            if (profile.platform) {
                assert.equal(await page.evaluate(() => MEDIA_CATALOG_CLIENT.platform), profile.platform);
                await page.locator('#entry-remote').click(); await page.locator('#server-url').fill(api);
                await page.locator('#connection-submit').click();
            }
            await page.waitForFunction(() => window.catalogClient?.state === 'authentication' && !document.getElementById('connection-submit').disabled);
            await page.locator('#owner-password').fill('e2e-test-password'); await page.locator('#connection-submit').click();
            await page.waitForFunction(() => window.app && catalogClient.state === 'ready');
            await page.locator('#catalog-menu-toggle').click(); await page.locator('#catalog-menu a[data-page="library"]').click();
            await page.waitForFunction(() => app.gameLibrarySummaryState === 'ready' && document.querySelectorAll('.book-card').length === 7);
            assert.equal(summaryReads, 1, 'One projected summary request per initial library load');
            const card = id => page.locator(`.book-card[onclick="app.viewBook(${id})"]`);
            const panel = page.locator('#game-library-panel');
            const action = name => panel.locator(`[data-game-action="${name}"]`);
            const closeFilters = async () => {
                if (await page.locator('body').getAttribute('data-left-panel') === 'filters') await page.locator('#catalog-menu-close').click();
            };
            const selectFilter = async (field, value) => {
                const select = page.locator('#game-' + field + '-filter');
                if (!(await select.isVisible())) {
                    const trigger = page.locator('#library-sidebar-toggle');
                    await (await trigger.isVisible() ? trigger : page.locator('#library-mobile-filter')).click();
                }
                await select.selectOption(value);
            };
            const count = async value => assert.equal(await page.locator('.book-card').count(), value);
            const editSelected = async id => {
                await page.waitForFunction(id => app.selectedBook?.id === id, id);
                assert.equal(await page.locator('.library-detail-panel form, #game-library-panel').count(), 0);
                await page.locator('.sheet-open').click();
                await page.locator('.item-sheet').waitFor();
                const picker = page.locator('.item-sheet .section-picker select');
                if (await picker.isVisible()) await picker.selectOption('game-details');
                else await page.locator('[data-sheet-tab="game-details"]').click();
                await page.locator('.sheet-game-edit').click();
                await panel.waitFor();
            };
            const open = async item => {
                await closeFilters(); await card(item.id).click();
                await editSelected(item.id);
                await page.waitForFunction(id => app.gameLibrary?.context?.item.id === id &&
                    app.gameLibrary.context.details && !app.gameLibrary.context.busy, item.id);
            };
            const saved = async () => {
                await page.waitForFunction(() => app.gameLibrary?.context && !app.gameLibrary.context.busy &&
                    !app.gameLibrary.context.pending && !app.gameLibrary.context.editor && app.gameLibrary.context.notice);
                assert.match(await panel.locator('.game-feedback').innerText(), /Mentve/);
            };
            const back = async () => {
                if (await panel.isVisible()) {
                    await page.locator('[data-game-close]').click();
                    if (await panel.isVisible()) return;
                }
                const mobile = page.locator('.library-detail-panel .mobile-panel-back');
                await (await mobile.isVisible() ? mobile : page.locator('.library-detail-panel .btn-close-panel')).click();
            };
            const saveDetails = async () => { await panel.locator('[data-game-form="details"] button[type="submit"]').click(); await saved(); };
            // Exercise the same shelf commands through server assets and both packaged remote shells.
            await card(legacy.id).click({button:'right'});
            await page.click('.shelf-dialog [data-private]');
            await page.waitForFunction(() => document.querySelectorAll('.book-card').length === 6);
            await page.click('.shelf-toast button');
            await page.waitForFunction(() => app.gameLibrarySummaryState === 'ready' && document.querySelectorAll('.book-card').length === 7);
            await selectFilter('store', 'Steam');
            await page.click('#shelf-advanced');
            const modal = page.locator('.shelf-dialog');
            assert.equal(await modal.locator('[name=gameStore]').inputValue(), 'Steam');
            await modal.locator('[data-store]').click();
            await modal.locator('[data-name]').fill('Store selection');
            await modal.locator('[data-save]').click();
            await page.locator('.shelf-chip').filter({hasText:'Store selection'}).waitFor();
            await count(1);
            await page.evaluate(() => app.openDynamicGroups());
            await modal.locator('[data-delete]').click();
            await modal.locator('[data-save]').click();
            await modal.getByText('Még nincs mentett szűrésed.').waitFor();
            await modal.locator('header [data-close]').click();
            await count(7);
            checks.push('private item and undo', 'store filter saved as a dynamic group and removed');
            assert.match(await card(base.id).innerText(), /Steam · PC/);
            assert.match(await card(base.id).innerText(), /GOG · XBOX360/);
            assert.match(await card(linked.id).innerText(), /DLC/);
            assert.equal(await card(legacy.id).locator('.game-label').count(), 0);
            await selectFilter('store', 'Steam'); await count(1);
            await selectFilter('platform', 'XBOX360'); await count(0);
            await closeFilters(); await page.locator('#books-list .empty-state button').click(); await count(7);
            await selectFilter('store', 'GOG'); await selectFilter('platform', 'XBOX360'); await count(1);
            await selectFilter('store', ''); await selectFilter('platform', '');
            for (const [kind, expected] of [['base', 3], ['dlc', 2], ['linked', 1], ['unlinked', 1], ['all', 7]]) {
                await selectFilter('kind', kind); await count(expected);
            }
            await page.screenshot({ path: path.join(output, profile.name + '-filters.png'), fullPage: true });
            await closeFilters();
            assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
            await page.screenshot({ path: path.join(output, profile.name + '-library.png'), fullPage: true });
            checks.push('single summary request', 'card store/platform and DLC labels', 'same ownership store/platform pairing', 'base/DLC/link filters', 'empty state and clear');

            await open(base);
            // Library navigation returns to a read-only preview.
            await page.evaluate(() => app.render('library'));
            await editSelected(base.id);
            await page.waitForFunction(id => app.selectedBook?.id === id && app.gameLibrary?.context?.item.id === id &&
                app.gameLibrary.context.details && document.getElementById('game-library-panel')?.getAttribute('aria-busy') === 'false', base.id);
            assert.equal(await panel.locator('.game-ownership').count(), 2);
            const steam = panel.locator('.game-ownership:has([data-owner-key="steam:pc"])');
            const gog = panel.locator('.game-ownership:has([data-owner-key="gog:xbox"])');
            assert.match(await steam.innerText(), /Ismeretlen/);
            assert.equal(await gog.locator('dd').nth(3).innerText(), '0');
            assert.equal(await gog.locator('dd').nth(4).innerText(), 'f');
            await action('add').click();
            assert.equal(await page.evaluate(() => document.activeElement.id), 'game-own-store');
            await page.locator('#game-own-store').fill('Synthetic new store');
            await page.locator('#game-own-platform').fill('Synthetic console');
            await page.locator('#game-own-url').fill('ftp://example.test/invalid');
            await panel.locator('[data-game-form="ownership"] button[type="submit"]').click();
            await panel.locator('[role="alert"]').waitFor();
            assert.equal(await page.locator('#game-own-store').inputValue(), 'Synthetic new store');
            assert.equal(await page.locator('#game-own-url').inputValue(), 'ftp://example.test/invalid');
            await page.screenshot({ path: path.join(output, profile.name + '-draft-validation.png'), fullPage: true });
            page.once('dialog', dialog => dialog.dismiss()); await back();
            assert.equal(await page.locator('#game-own-store').inputValue(), 'Synthetic new store');
            await page.locator('#game-own-url').fill('https://example.test/new');
            await page.locator('#game-own-price').fill('0'); await page.locator('#game-own-acquisition_status').fill('f');
            await panel.locator('[data-game-form="ownership"] button[type="submit"]').click(); await saved();
            const newOwner = (await request('GET', `/api/items/${base.id}/ownerships`)).find(owner => owner.store === 'Synthetic new store');
            assert.ok(newOwner); assert.equal(newOwner.price, '0'); assert.equal(newOwner.acquisition_status, 'f');
            assert.equal(newOwner.acquired_on, null);
            assert.equal(mutationRequests[0].key, newOwner.key); assert.equal(mutationRequests[1].key, newOwner.key);
            await panel.locator(`[data-game-action="edit"][data-owner-key="${newOwner.key}"]`).click();
            await page.locator('#game-own-store').fill('Synthetic edited store');
            await page.locator('#game-own-price').fill(''); await page.locator('#game-own-acquisition_status').fill('a');
            await panel.locator('[data-game-form="ownership"] button[type="submit"]').click(); await saved();
            const edited = (await request('GET', `/api/items/${base.id}/ownerships`)).find(owner => owner.key === newOwner.key);
            assert.equal(edited.store, 'Synthetic edited store'); assert.equal(edited.price, null); assert.equal(edited.acquisition_status, 'a');
            page.once('dialog', dialog => dialog.dismiss());
            await panel.locator(`[data-game-action="delete"][data-owner-key="${newOwner.key}"]`).click();
            assert.equal((await request('GET', `/api/items/${base.id}/ownerships`)).length, 3);
            page.once('dialog', dialog => dialog.accept());
            await panel.locator(`[data-game-action="delete"][data-owner-key="${newOwner.key}"]`).click(); await saved();
            assert.equal((await request('GET', `/api/items/${base.id}/ownerships`)).length, 2);
            checks.push('real 422 preserves draft and stable key', 'focus and unsaved draft confirmation', 'normal ownership add/edit/delete', 'null versus zero and uninterpreted f/a');

            // The real server commits before its response is lost. Reconciliation
            // reads the original key, without creating a replacement ownership.
            let lostPayload = null, lostPosts = 0;
            const ownershipRoute = `${api}/api/items/${base.id}/ownerships`;
            const loseResponse = async route => {
                if (route.request().method() !== 'POST') return route.continue();
                lostPosts++; lostPayload = route.request().postDataJSON();
                const response = await route.fetch(); assert.equal(response.status(), 200);
                await route.abort('failed');
            };
            await page.route(ownershipRoute, loseResponse);
            await action('add').click(); await page.locator('#game-own-store').fill('Synthetic uncertain store');
            await panel.locator('[data-game-form="ownership"] button[type="submit"]').click();
            await action('reconcile').waitFor();
            await page.waitForFunction(() => app.gameLibrary?.context?.pending && !app.gameLibrary.context.busy);
            assert.equal(await page.evaluate(() => document.activeElement.dataset.gameAction), 'reconcile');
            await page.unroute(ownershipRoute, loseResponse);
            await action('reconcile').click(); await saved();
            assert.equal(lostPosts, 1);
            const uncertain = (await request('GET', `/api/items/${base.id}/ownerships`)).filter(owner => owner.key === lostPayload.key);
            assert.equal(uncertain.length, 1); assert.equal(uncertain[0].store, lostPayload.store);
            page.once('dialog', dialog => dialog.accept());
            await panel.locator(`[data-game-action="delete"][data-owner-key="${lostPayload.key}"]`).click(); await saved();
            checks.push('lost HTTP response reconciles committed stable key without duplicate');

            // A request interrupted before delivery is retried only after the
            // fresh server read finds its preserved key absent.
            let interruptedPayload;
            const interruptBeforeDelivery = async route => {
                if (route.request().method() !== 'POST') return route.continue();
                interruptedPayload = route.request().postDataJSON();
                await route.abort('failed');
            };
            await page.route(ownershipRoute, interruptBeforeDelivery);
            await action('add').click(); await page.locator('#game-own-store').fill('Synthetic exact retry store');
            await panel.locator('[data-game-form="ownership"] button[type="submit"]').click();
            await page.waitForFunction(() => app.gameLibrary?.context?.pending && !app.gameLibrary.context.busy);
            await page.unroute(ownershipRoute, interruptBeforeDelivery);
            await action('reconcile').click(); await saved();
            assert.deepEqual(mutationRequests.at(-2), interruptedPayload);
            assert.deepEqual(mutationRequests.at(-1), interruptedPayload);
            assert.equal((await request('GET', `/api/items/${base.id}/ownerships`))
                .filter(owner => owner.key === interruptedPayload.key).length, 1);
            page.once('dialog', dialog => dialog.accept());
            await panel.locator(`[data-game-action="delete"][data-owner-key="${interruptedPayload.key}"]`).click(); await saved();
            checks.push('undelivered write retries identical body and key after fresh absence check');

            await page.screenshot({ path: path.join(output, profile.name + '-details.png'), fullPage: true });
            assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
            assert.equal(await panel.evaluate(element => element.scrollWidth <= element.clientWidth), true);
            await panel.locator(`.game-linked [data-game-action="view"][data-item-id="${linked.id}"]`).click();
            await editSelected(linked.id);
            await page.waitForFunction(id => app.selectedBook?.id === id && app.gameLibrary?.context?.details, linked.id);
            assert.match(await panel.locator('.game-base-selection').innerText(), /Synthetic orbital game.*Standard/);
            await action('clear-base').click();
            let draftDialog = false;
            page.once('dialog', dialog => { draftDialog = true; return dialog.dismiss(); });
            await page.evaluate(id => app.viewBook(id), linked.id);
            assert.equal(draftDialog, true, 'Selecting the same dirty game must confirm before replacing its draft');
            assert.equal(await panel.locator('[name="is_dlc"]').isChecked(), true);
            assert.match(await panel.locator('.game-base-selection').innerText(), /Nincs összekapcsolva/);
            await saveDetails();
            assert.deepEqual(await request('GET', `/api/items/${linked.id}/game`), { is_dlc: true, base_game_id: null });
            await page.locator('#game-base-query').fill('Synthetic orbital game');
            assert.equal(await action('choose-base').count(), 2, 'Same-title editions must both remain distinct choices');
            await panel.locator(`[data-game-action="choose-base"][data-item-id="${base.id}"]`).click();
            assert.match(await panel.locator('.game-base-selection').innerText(), /Synthetic orbital game.*Standard/);
            await saveDetails();
            assert.deepEqual(await request('GET', `/api/items/${linked.id}/game`), { is_dlc: true, base_game_id: base.id });
            await panel.locator(`.game-base-selection [data-game-action="view"][data-item-id="${base.id}"]`).click();
            await editSelected(base.id);
            await page.waitForFunction(id => app.selectedBook?.id === id && app.gameLibrary?.context?.details, base.id);
            assert.match(await panel.locator('.game-linked').innerText(), /Synthetic linked expansion/);
            await back(); await open(unresolved);
            await panel.locator('[name="is_dlc"]').uncheck(); await saveDetails();
            assert.deepEqual(await request('GET', `/api/items/${unresolved.id}/game`), { is_dlc: false, base_game_id: null });
            await panel.locator('[name="is_dlc"]').check(); await saveDetails();
            assert.deepEqual(await request('GET', `/api/items/${unresolved.id}/game`), { is_dlc: true, base_game_id: null });
            checks.push('DLC mark/unmark and unlink/relink', 'same-card dialog dismissal preserves DLC draft',
                'library navigation reopens selected details', 'same-title editions stay separate', 'base and child navigation');

            // Delay an actual detail response, then choose another game. The
            // older response must not replace the new selection or its panel.
            await back();
            let release;
            const held = new Promise(resolve => { release = resolve; });
            let detailRequested;
            const requested = new Promise(resolve => { detailRequested = resolve; });
            const delayDetails = async route => {
                const response = await route.fetch(); detailRequested(); await held;
                await route.fulfill({ response });
            };
            const delayedRoute = `${api}/api/items/${base.id}/game`;
            await page.route(delayedRoute, delayDetails);
            await card(base.id).click();
            await page.waitForFunction(id => app.selectedBook?.id === id, base.id);
            await page.evaluate(id => app.editGameLibrary(id), base.id);
            await Promise.race([requested, pause(15000).then(() => { throw new Error('Delayed real detail route was not requested'); })]);
            // An owner can select a different item while old details are loading.
            await page.evaluate(id => app.viewBook(id), legacy.id);
            await editSelected(legacy.id);
            await page.waitForFunction(id => app.selectedBook?.id === id && app.gameLibrary?.context?.item.id === id &&
                app.gameLibrary.context.details, legacy.id);
            const lateResponse = page.waitForResponse(delayedRoute);
            release(); await lateResponse; await page.unroute(delayedRoute, delayDetails);
            await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
            await page.waitForFunction(id => app.selectedBook?.id === id && app.gameLibrary?.context?.item.id === id &&
                app.gameLibrary.context.details, legacy.id);
            assert.equal(await panel.locator('.game-ownership').count(), 0);
            checks.push('late detail response cannot replace newer item selection');

            assert.deepEqual(await request('GET', `/api/items/${base.id}`), baseline.base);
            assert.deepEqual(await request('GET', `/api/items/${base.id}/metadata`), baseline.metadata);
            assert.deepEqual(await request('GET', `/api/items/${base.id}/source-identities`), baseline.identities);
            assert.deepEqual(await request('GET', `/api/items/${base.id}/ownerships`), baseline.ownerships);
            assert.deepEqual(await request('GET', `/api/items/${book.id}`), baseline.book);
            assert.deepEqual(await request('GET', `/api/items/${comic.id}`), baseline.comic);
            assert.deepEqual((await request('GET', '/api/items')).map(item => item.id).sort((a, b) => a - b), baseline.ids);
            assert.deepEqual((await request('GET', '/api/game-library/summary')).items.map(item => item.item_id), idSet);
            assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
            checks.push('source identities and raw ownership payloads preserved', 'legacy acquisition/platform fields independent',
                'protected books/comics and stable item IDs preserved', 'responsive width without horizontal overflow');
            results.push({ profile: profile.name, runtime: profile.platform ? `${profile.platform} copied assets / remote-selection native shell fixture` : 'real browser / server assets',
                viewport: profile.viewport, passed: true, checks });
            console.log('PASS ' + profile.name + ': ' + checks.length + ' checks');
            await context.close(); page = null;
        }
        for (const receipt of assetChecks) for (const [filename, digest] of Object.entries(receipt.sha256)) {
            for (const directory of ['static', path.join(receipt.asset_directory, 'static')]) {
                const current = await fs.readFile(path.join(root, directory, filename));
                assert.equal(createHash('sha256').update(current).digest('hex'), digest,
                    `${directory}/${filename} changed during browser acceptance`);
            }
        }
        assert.deepEqual(errors, []);
    } catch (error) {
        results.push({ profile: activeProfile, passed: false, message: error.stack });
        await page?.screenshot({ path: path.join(output, 'failure.png'), fullPage: true }).catch(() => {});
        console.error(error.stack);
    } finally {
        if (backend?.pid && backend.exitCode === null && backend.signalCode === null) {
            if (process.platform === 'win32') spawnSync('taskkill.exe', ['/PID', String(backend.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 10000 });
            else backend.kill();
        }
        const ownedBrowser = browserServer?.process();
        await Promise.race([Promise.allSettled([browserServer?.kill(), browser?.close()]), pause(3000)]);
        if (ownedBrowser && ownedBrowser.exitCode === null && ownedBrowser.signalCode === null) {
            if (process.platform === 'win32') spawnSync('taskkill.exe', ['/PID', String(ownedBrowser.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 10000 });
            else ownedBrowser.kill('SIGKILL');
        }
        await Promise.all(assetServers.map(server => new Promise(resolve => { server.close(resolve); server.closeAllConnections?.(); })));
        await fs.mkdir(output, { recursive: true });
        await fs.writeFile(path.join(output, 'fixture-diagnostics.txt'), diagnostics.join(''));
        const report = { generated_at: new Date().toISOString(), real_authenticated_http_api: true,
            native_runtime: 'Built Windows/Android asset copies with remote-selection shell fixture; no physical Android or native executable tested here',
            owner_data_accessed: false, asset_checks: assetChecks, page_errors: errors,
            passed: results.filter(result => result.passed).length, failed: results.filter(result => !result.passed).length, results };
        await fs.writeFile(path.join(output, 'results.json'), JSON.stringify(report, null, 2));
        process.stdout.write(JSON.stringify({ passed: report.passed, failed: report.failed, output }) + '\n', () => process.exit(report.failed ? 1 : 0));
    }
})();
