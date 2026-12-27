// Run with Playwright installed and MEDIA_CATALOG_TEST_PYTHON pointing to the backend venv.
// Only Android remote-selection persistence is injected; HTTP/auth stays real.
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');
const { chromium } = require('playwright');
const { installRemoteSelectionNative } = require('./native_remote_selection_fixture.cjs');
const root = path.resolve(__dirname, '..');

(async () => {
    let backend, assets, browser;
    const errors = [];
    try {
        backend = spawn(process.env.MEDIA_CATALOG_TEST_PYTHON || path.join(root, '.venv/Scripts/python.exe'),
            ['-u', path.join(__dirname, 'serve_remote_fixture.py')], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
        let diagnostics = '';
        backend.stderr.on('data', chunk => { diagnostics += chunk; });
        const backendPort = await new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('API fixture timeout: ' + diagnostics)), 30000);
            backend.once('error', reject);
            backend.once('exit', code => reject(new Error(`API fixture exited ${code}: ${diagnostics}`)));
            backend.stdout.on('data', chunk => {
                const match = String(chunk).match(/FIXTURE_PORT=(\d+)/);
                if (match) { clearTimeout(timer); resolve(Number(match[1])); }
            });
        });
        const api = `http://127.0.0.1:${backendPort}`;
        for (let i = 0; i < 50; i++) {
            try { if ((await fetch(api + '/api/server-info')).ok) break; } catch (_) {}
            await new Promise(resolve => setTimeout(resolve, 100));
        }
        assets = http.createServer(async (req, res) => {
            try {
                const pathname = new URL(req.url, 'http://localhost').pathname;
                if (pathname === '/static/client-config.js') {
                    res.setHeader('Content-Type', 'text/javascript');
                    return res.end('window.MEDIA_CATALOG_CLIENT={native:true,platform:"android"};');
                }
                const relative = pathname === '/' ? 'static/index.html'
                    : pathname.startsWith('/layouts/') ? 'static' + pathname : pathname.slice(1);
                const file = path.resolve(root, relative);
                if (!file.startsWith(path.join(root, 'static') + path.sep)) { res.statusCode = 404; return res.end(); }
                res.setHeader('Content-Type', file.endsWith('.js') ? 'text/javascript' : file.endsWith('.css') ? 'text/css' : 'text/html');
                res.end(await fs.readFile(file));
            } catch (_) { res.statusCode = 404; res.end(); }
        });
        await new Promise(resolve => assets.listen(0, '127.0.0.1', resolve));
        const ui = `http://127.0.0.1:${assets.address().port}`;
        browser = await chromium.launch({ headless: true, args: ['--disable-gpu'], executablePath: process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe' });
        const context = await browser.newContext();
        await installRemoteSelectionNative(context);
        const page = await context.newPage();
        const navigate = async name => { await page.locator('#catalog-menu-toggle').click(); await page.locator('#catalog-drawer a[data-page="' + name + '"]').click(); };
        const filterButton = () => page.locator(page.viewportSize().width <= 960 ? '#library-mobile-filter' : '#library-sidebar-toggle');
        page.setDefaultTimeout(15000);
        page.setDefaultNavigationTimeout(15000);
        page.on('pageerror', error => errors.push(error.message));
        page.on('dialog', dialog => dialog.accept());

        await page.goto(ui);
        console.log('Checking disconnected startup and sign-in…');
        if (!(await page.locator('#server-url').isVisible())) await page.locator('#entry-remote').click();
            await page.locator('#server-url').fill('http://127.0.0.1:1');
        await page.locator('#connection-submit').click();
        await page.waitForFunction(() => window.catalogClient?.state === 'unavailable');
        assert.equal(await page.locator('#connection-panel').isVisible(), true);
        assert.equal(await page.locator('#app').isVisible(), false);
        await Promise.all([page.waitForEvent('load'), page.locator('#entry-cancel').click()]);
        await page.waitForFunction(() => window.catalogClient?.state === 'disconnected' && !document.getElementById('catalog-launcher').hidden);
        if (!(await page.locator('#server-url').isVisible())) await page.locator('#entry-remote').click();
            await page.locator('#server-url').fill(api);
        await page.locator('#connection-submit').click();
        await page.locator('#owner-password').waitFor({ state: 'visible' });
        await page.locator('#owner-password').fill('e2e-test-password');
        await page.locator('#connection-submit').click();
        await page.waitForFunction(() => window.catalogClient?.state === 'ready');
        console.log('Checking catalog form and server-backed media…');
        await navigate('library');
        await page.getByRole('button', { name: 'Felvitel', exact: true }).click();
        await page.getByRole('button', { name: /Kézi felvitel/ }).click();
        await page.locator('[onclick="app.selectMediaType(\'game\')"]').click();
        await page.locator('#item-form input[name="title"]').fill('Remote game fixture');
        await page.locator('#item-form button[type="submit"]').click();
        await page.waitForFunction(() => app.books.some(book => book.title === 'Remote game fixture'));
        const created = await page.evaluate(() => app.books.find(book => book.title === 'Remote game fixture').id);
        const token = await page.evaluate(() => catalogClient.token);
        const updated = await fetch(api + `/api/items/${created}`, {
            method: 'PUT', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ title: 'Changed from another client', covers: JSON.stringify(['covers/fixture.png']) }),
        });
        assert.equal(updated.status, 200);
        await navigate('home');
        await navigate('library');
        await page.waitForFunction(() => app.books.some(book => book.title === 'Changed from another client'));
        await page.waitForFunction(() => [...document.querySelectorAll('img[data-catalog-media]')].some(img => img.src.startsWith('blob:') && img.complete && img.naturalWidth > 0));
        assert.equal(await page.evaluate(() => Object.values(localStorage).some(value => value.includes(catalogClient.token))), false);

        // A broken cover must not send a signed-in reader back to the password form.
        await page.route(api + '/media/**', route => route.abort('connectionrefused'));
        await navigate('home');
        await navigate('library');
        await page.waitForFunction(() => [...document.querySelectorAll('img[data-catalog-media]')]
            .some(img => img.alt === 'Cover unavailable'));
        assert.equal(await page.locator('#connection-panel').isVisible(), false);
        assert.equal(await page.locator('#app').isVisible(), true);
        assert.equal(await page.evaluate(() => catalogClient.state), 'ready');
        assert.equal(await page.evaluate(() => catalogClient.fetch('/api/auth/session').then(r => r.status)), 200);
        await page.unroute(api + '/media/**');

        await navigate('import');
        await page.locator('#import-file').setInputFiles({ name: 'remote-fixture.xml', mimeType: 'text/xml',
            buffer: Buffer.from('<gameinfo><gamelist><game><index>9</index><title>Imported remote fixture</title></game></gamelist></gameinfo>') });
        await page.getByRole('button', { name: 'Előnézet készítése', exact: true }).click();
        await page.locator('#import-confirm').waitFor();
        await page.locator('#import-confirm').click();
        await page.waitForFunction(() => document.getElementById('import-status')?.textContent.includes('Import eredménye'));
        assert.equal(await page.evaluate(() => app.clz.result.imported_count), 1);
        await navigate('library');
        await page.waitForFunction(() => app.books.some(book => book.title === 'Imported remote fixture'));

        // Story 29: the Timeline is a single surface on a phone, with full-width
        // filters and details; desktop keeps its split panels.
        await page.setViewportSize({ width: 390, height: 844 });
        await navigate('settings');
        await page.locator('#settings-category-appearance').click();
        await page.locator('#layout-selector').selectOption('timeline-v1');
        await navigate('library');
        await page.evaluate(() => app.render('library'));
        await page.waitForFunction(() => document.body.dataset.layout === 'timeline-v1');
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
        assert.equal(await page.evaluate(() => {
            const nav = document.querySelector('.navbar').getBoundingClientRect();
            const header = document.querySelector('.library-header-banner').getBoundingClientRect();
            return nav.height < 90 && header.top >= nav.bottom;
        }), true);
        assert.equal(await page.locator('.alpha-pagination').isVisible(), false);
        await page.setViewportSize({ width: 320, height: 700 });
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
        await page.setViewportSize({ width: 390, height: 844 });
        await fs.mkdir(path.join(root, 'artifacts'), { recursive: true });
        await page.screenshot({ path: path.join(root, 'artifacts/story29-mobile-library.png') });

        await filterButton().click();
        await page.waitForFunction(() => document.querySelector('#catalog-drawer').getBoundingClientRect().left >= -1);
        assert.equal(await page.evaluate(() => {
            const panel = document.querySelector('#catalog-drawer').getBoundingClientRect();
            return panel.left >= -1 && panel.width < innerWidth - 20 && panel.height < innerHeight;
        }), true);
        await page.screenshot({ path: path.join(root, 'artifacts/story29-mobile-filters.png') });
        await page.locator('.library-sidebar .media-filter-button').first().click();
        assert.equal(await page.locator('.library-sidebar').isVisible(), false);

        await page.locator('.book-card').first().click();
        await page.locator('.library-detail-panel.open').waitFor();
        await page.waitForFunction(() => document.querySelector('.library-detail-panel').getBoundingClientRect().width > 50);
        assert.equal(await page.evaluate(() => {
            const panel = document.querySelector('.library-detail-panel').getBoundingClientRect();
            return panel.left === 0 && panel.width === innerWidth && panel.height === innerHeight;
        }), true);
        await page.screenshot({ path: path.join(root, 'artifacts/story29-mobile-details.png') });
        assert.equal(await page.evaluate(() => mediaCatalogHandleBack()), true);
        assert.equal(await page.locator('.library-detail-panel').isVisible(), false);

        // A selected cover must resolve in the mobile detail panel, replacing
        // its pending icon only after the protected image has loaded.
        await page.locator('.book-card:has(img[data-catalog-media])').first().click();
        await page.waitForFunction(() => document.querySelector('.library-detail-panel.open img[data-catalog-media]')?.dataset.mediaReady === 'true');
        assert.equal(await page.locator('.library-detail-panel.open .catalog-cover-pending').isVisible(), false);
        await page.evaluate(() => app.backToLibrary());

        await page.locator('.book-card').first().click();
        await page.locator('.library-detail-panel.open').waitFor();
        await page.locator('.sheet-open').click();
        await page.locator('.sheet-edit').click();
        await page.locator('#edit-item-form').waitFor();
        await page.locator('#book-form-container.active').waitFor();
        assert.equal(await page.evaluate(() => {
            const form = document.querySelector('#book-form-container').getBoundingClientRect();
            return form.left === 0 && form.width === innerWidth && form.height === innerHeight;
        }), true);
        await page.screenshot({ path: path.join(root, 'artifacts/story29-mobile-edit.png') });
        await page.setViewportSize({ width: 390, height: 500 });
        assert.equal(await page.evaluate(() => {
            const actions = document.querySelector('#book-form-container .form-actions').getBoundingClientRect();
            const editor = document.querySelector('#book-form-container form');
            return actions.bottom <= innerHeight && editor.scrollHeight > editor.clientHeight;
        }), true);
        await page.screenshot({ path: path.join(root, 'artifacts/story29-mobile-edit-small-height.png') });
        await page.setViewportSize({ width: 390, height: 844 });
        assert.equal(await page.evaluate(() => {
            const original = window.confirm;
            window.confirm = () => false;
            const handled = mediaCatalogHandleBack();
            window.confirm = original;
            return handled && document.querySelector('#book-form-container').classList.contains('active');
        }), true);
        assert.equal(await page.evaluate(() => mediaCatalogHandleBack()), true);
        assert.equal(await page.locator('#book-form-container').isVisible(), false);
        assert.equal(await page.evaluate(() => app.editingBookId), null);
        await page.locator('.mobile-panel-back').last().click();

        await page.setViewportSize({ width: 844, height: 390 });
        await filterButton().click();
        assert.equal(await page.evaluate(() => document.querySelector('#catalog-drawer').getBoundingClientRect().width < innerWidth - 20), true);
        assert.equal(await page.evaluate(() => mediaCatalogHandleBack()), true);
        await page.setViewportSize({ width: 1440, height: 900 });
        await filterButton().click();
        await page.waitForFunction(() => document.querySelector('#catalog-drawer').getBoundingClientRect().width >= 279);
        assert.equal(await page.evaluate(() => {
            const width = document.querySelector('#catalog-drawer').getBoundingClientRect().width;
            return width >= 279 && width <= 280;
        }), true);
        await filterButton().click();
        await page.locator('.book-card').first().click();
        await page.locator('.library-detail-panel.open').waitFor();
        assert.equal(await page.evaluate(() => {
            const panel = document.querySelector('.library-detail-panel');
            const toolbar = document.querySelector('.library-header-banner').getBoundingClientRect();
            const actions = panel.querySelector('.detail-panel-actions').getBoundingClientRect();
            return panel.getBoundingClientRect().width > 0
                && panel.getBoundingClientRect().width < innerWidth
                && toolbar.top >= 0 && toolbar.bottom <= innerHeight
                && actions.top >= 0 && actions.bottom <= innerHeight;
        }), true);
        await page.evaluate(() => app.backToLibrary());

        // Same-origin browser cookie login also sees the native client's item.
        const web = await context.newPage();
        web.on('pageerror', error => errors.push(error.message));
        await web.goto(api);
        await web.locator('#owner-password').waitFor({ state: 'visible' });
        await web.locator('#owner-password').fill('e2e-test-password');
        await web.locator('#connection-submit').click();
        await web.waitForFunction(() => catalogClient.state === 'ready');
        await web.locator('#catalog-menu-toggle').click();
        await web.locator('#catalog-drawer a[data-page="library"]').click();
        await web.waitForFunction(() => app.books.some(book => book.title === 'Changed from another client'));

        // Lost native session closes the catalog and asks for sign-in.
        await fetch(api + '/api/auth/logout', { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
        await page.evaluate(() => catalogClient.fetch('/api/items'));
        await page.waitForFunction(() => window.catalogClient?.state === 'authentication');
        assert.equal(await page.locator('#app').isVisible(), false);
        await page.locator('#owner-password').fill('e2e-test-password');
        await page.locator('#connection-submit').click();
        await page.waitForFunction(() => window.catalogClient?.state === 'ready');

        // Simulated outage after startup keeps a usable locally loaded shell.
        await page.route(api + '/**', route => route.abort('connectionrefused'));
        await page.evaluate(() => catalogClient.fetch('/api/items', { method: 'POST', body: '{}' }).catch(() => {}));
        await page.waitForFunction(() => window.catalogClient?.state === 'unavailable');
        assert.match(await page.locator('#connection-message').innerText(), /may have reached/);
        await page.unroute(api + '/**');
        await page.locator('#connection-retry').click();
        await page.waitForFunction(() => window.catalogClient?.state === 'ready');

        await page.setViewportSize({ width: 390, height: 844 });
        await navigate('settings');
        await fs.mkdir(path.join(root, 'artifacts'), { recursive: true });
        await page.screenshot({ path: path.join(root, 'artifacts/remote-client-mobile.png'), fullPage: true });
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
        const serverSwitchNavigations = [];
        const recordServerSwitchNavigation = frame => {
            if (frame === page.mainFrame()) serverSwitchNavigations.push(frame.url());
        };
        page.on('framenavigated', recordServerSwitchNavigation);
        // Close discards the launched App and reloads the packaged document;
        // choose the replacement remote endpoint from the empty launcher.
        const serverSwitchReload = page.waitForNavigation({ waitUntil: 'domcontentloaded' });
        await page.locator('#catalog-menu-toggle').click();
        await page.locator('#catalog-close').click();
        await serverSwitchReload;
        await page.waitForFunction(() => window.catalogClient?.state === 'disconnected' && !document.getElementById('catalog-launcher').hidden);
        if (!(await page.locator('#server-url').isVisible())) await page.locator('#entry-remote').click();
            await page.locator('#server-url').fill('http://127.0.0.1:1');
        await page.locator('#connection-submit').click();
        try {
            await page.waitForFunction(() => window.catalogClient?.base === 'http://127.0.0.1:1' && window.catalogClient.state === 'unavailable');
        } catch (error) {
            console.error('Server-switch diagnostics:', { mainFrameNavigations: serverSwitchNavigations, pageErrors: errors,
                document: await page.evaluate(() => ({ url: location.href, readyState: document.readyState,
                    client: window.catalogClient ? { base: catalogClient.base, state: catalogClient.state } : null,
                    app: typeof window.app })).catch(diagnosticError => ({ unavailable: diagnosticError.message })) });
            throw error;
        }
        page.off('framenavigated', recordServerSwitchNavigation);
        assert.ok(serverSwitchNavigations.length, 'Native server change reloads the locally packaged document');
        assert.equal(await page.evaluate(() => window.app instanceof App), false);
        assert.equal(await page.evaluate(() => catalogClient.token), null);
        await page.screenshot({ path: path.join(root, 'artifacts/remote-client-disconnected.png'), fullPage: true });
        assert.deepEqual(errors, []);
        console.log('PASS: native offline start, real API login/CRUD/cover, web cookie login, session loss, recovery, server switch, mobile layout.');
    } finally {
        if (browser) await browser.close();
        if (assets) await new Promise(resolve => assets.close(resolve));
        if (backend) backend.kill();
    }
})().catch(error => { console.error(error); process.exitCode = 1; });
