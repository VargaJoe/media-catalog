// node tests/whole_app.e2e.cjs [--matrix-only | --flows-only | --panels-only]
// Real authenticated API fixtures only; all data and media are disposable.
// Android remote selection is a test-only bridge; auth/catalog traffic stays real.
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');
const { chromium } = require('playwright');
const { installRemoteSelectionNative } = require('./native_remote_selection_fixture.cjs');

const root = path.resolve(__dirname, '..');
const version = require('node:fs').readFileSync(path.join(root,'VERSION'),'utf8').trim();
const output = path.join(root, 'artifacts', 'whole-app-e2e');
const scratch = path.join(root, '.build', 'tmp');
const skins = ['dense-v1', 'comfortable-v1', 'detailed-v1', 'timeline-v1'];
const viewports = [{ width: 320, height: 700 }, { width: 390, height: 844 },
    { width: 844, height: 390 }, { width: 1440, height: 900 }];
const pages = { home: 'Áttekintés', library: 'Katalógus', people: 'Személyek', import: 'Importálás', settings: 'Beállítások' };
const mediaTypes = ['book', 'comic', 'movie', 'music', 'game', 'board_game'];
const longName = 'Árvíztűrő Tükörfúrógép Anna — ' + 'Kitalált hosszú alkotói név '.repeat(5);
const samples = mediaTypes.map((media_type, index) => ({ media_type,
    title: `Kitalált ${media_type} ${index + 1} — ` + 'Hosszú, ékezetes tételcím '.repeat(3),
    authors: longName, collection_status: index % 2 === 0, date_added: `2026-01-0${index + 1}` }));
const xmlEscape = value => String(value).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c]));
const bookXml = rows => '<bookinfo><booklist>' + rows.map(row => `<book><index>${row.index}</index><mainsection><title>${xmlEscape(row.title)}</title><bpid>fictional</bpid><authors><author><person><displayname>${xmlEscape(row.person || '')}</displayname></person><roleid>dfAuthor</roleid></author></authors></mainsection><coverfront>${xmlEscape(row.cover || '')}</coverfront></book>`).join('') + '</booklist></bookinfo>';

(async () => {
    const fixtures = [], results = [], errors = [], writes = [], fixtureDiagnostics = [];
    let assets, browserServer, browser, context, page, api, ui, records, person;
    let dialogDecision = 'accept';
    const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
    const check = async (name, action) => {
        const started = Date.now();
        try { await action(); results.push({ name, passed: true, elapsed_ms: Date.now() - started }); }
        catch (error) {
            results.push({ name, passed: false, message: error.stack, elapsed_ms: Date.now() - started });
            console.error(`FAIL ${name}: ${error.message}`);
            if (page) await page.screenshot({ path: path.join(output, `failure-${results.filter(result => !result.passed).length}.png`), fullPage: true }).catch(() => {});
            // Restore a usable shell between independent groups after preserving evidence.
            if (page) await page.evaluate(() => { if (window.catalogClient?.state === 'ready') { app.hidePersonForm(true); app.hideForm(); if (app.selectedBook) app.backToLibrary(); } }).catch(() => {});
        }
    };
    process.once('SIGINT', () => { for (const child of fixtures) child.kill(); process.exit(130); });
    const settle = async () => {
        await page.evaluate(async () => {
            await Promise.all(document.getAnimations().filter(animation => Number.isFinite(animation.effect?.getComputedTiming().endTime)).map(animation => animation.finished.catch(() => {})));
            await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        });
    };
    const startFixture = async () => {
        const child = spawn(process.env.MEDIA_CATALOG_TEST_PYTHON || path.join(root, '.venv', 'Scripts', 'python.exe'),
            ['-u', path.join(__dirname, 'serve_remote_fixture.py')], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, TEMP: scratch, TMP: scratch } });
        fixtures.push(child);
        let diagnostics = '', stdout = '';
        child.stderr.on('data', chunk => { diagnostics += chunk; fixtureDiagnostics.push(String(chunk)); });
        const port = await new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('API fixture timeout: ' + diagnostics)), 30000);
            child.once('error', error => { clearTimeout(timer); reject(error); });
            child.once('exit', code => { clearTimeout(timer); reject(new Error(`API fixture exited ${code}: ${diagnostics}`)); });
            child.stdout.on('data', chunk => { stdout += chunk; const match = stdout.match(/FIXTURE_PORT=(\d+)/); if (match) { clearTimeout(timer); resolve(Number(match[1])); } });
        });
        const address = `http://127.0.0.1:${port}`;
        for (let attempt = 0; attempt < 100; attempt++) {
            try { if ((await fetch(address + '/api/server-info')).ok) return address; } catch (_) {}
            await pause(100);
        }
        throw new Error('Fixture failed to become ready: ' + diagnostics);
    };
    const apiCall = (endpoint, method = 'GET', body) => page.evaluate(async ({ endpoint, method, body }) => {
        const response = await catalogClient.fetch(endpoint, { method, headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
        if (!response.ok) throw new Error(`Real API ${method} ${endpoint}: ${response.status} ${await response.text()}`);
        return response.json();
    }, { endpoint, method, body });
    const signIn = async address => {
        await page.waitForFunction(() => ['disconnected', 'authentication'].includes(window.catalogClient?.state) && !document.getElementById('connection-submit').disabled);
        if (await page.evaluate(() => catalogClient.state === 'disconnected')) {
            if (!(await page.locator('#server-url').isVisible())) await page.locator('#entry-remote').click();
            await page.locator('#server-url').fill(address);
            await page.locator('#connection-submit').click();
        }
        await page.waitForFunction(() => window.catalogClient?.state === 'authentication' && !document.getElementById('connection-submit').disabled);
        await page.locator('#remember-password').setChecked(false);
        await page.locator('#owner-password').fill('e2e-test-password');
        await page.locator('#connection-submit').click();
        await page.waitForFunction(() => window.catalogClient?.state === 'ready' && window.app instanceof App);
        // Finish the initial UI read before test-only fixture writes begin.
        await page.waitForFunction(() => app.currentPage !== 'home' || !!document.querySelector('.overview-metrics'));
    };
    const navigate = async destination => {
        if (!(await page.locator('#catalog-menu').isVisible())) {
            await page.locator('#catalog-menu-toggle').click();
        }
        await page.locator(`#catalog-drawer a[data-page="${destination}"]`).click();
        await page.waitForFunction(target => app.currentPage === target && location.hash === '#' + target, destination);
        if (destination === 'home') await page.locator('.overview-metrics').waitFor();
        if (destination === 'library') await page.locator('#books-list .book-card, #books-list .empty-state').first().waitFor();
        if (destination === 'people') await page.waitForFunction(() => !document.getElementById('people-list').textContent.includes('betöltése'));
        if (destination === 'settings') {
            if (!(await page.locator('#settings-category-appearance').isVisible())) await page.locator('#settings-categories-back').click();
            await page.locator('#settings-category-appearance').click();
        }
        await settle();
    };
    const countIs = expected => page.waitForFunction(n => document.querySelectorAll('#books-list .book-card').length === n && document.getElementById('library-item-count')?.textContent === String(n), expected);
    const snapshot = async () => ({ items: await apiCall('/api/items'), people: await apiCall('/api/people'), links: await apiCall(`/api/people/${person.id}/items`) });
    const chooseXml = async (contents, filename = 'fictional.xml') => page.locator('#import-file').setInputFiles({ name: filename, mimeType: 'application/xml', buffer: Buffer.from(contents) });
    const preview = async contents => {
        await chooseXml(contents);
        await page.locator('#import-preview-button').click();
        await page.waitForFunction(() => app.clz?.preview && !app.clz.busy);
        return page.evaluate(() => app.clz.preview);
    };
    const values = selector => page.locator(selector).allTextContents();
    const visibleContent = async destination => {
        assert.equal(await page.locator('#shell-page-title').textContent(), pages[destination]);
        const section = page.locator(destination === 'settings' ? '#settings-panel' : '#app');
        assert.equal(await section.isVisible(), true);
        const meaningful = { home: '.overview-metrics .metric', library: '#books-list .book-card', people: '.person-choice', import: '#import-file', settings: '#layout-selector' };
        assert.ok(await page.locator(meaningful[destination]).count() > 0);
        assert.equal(await page.locator(meaningful[destination]).first().isVisible(), true);
        const overflow = await page.evaluate(() => ({ width: innerWidth, root: document.documentElement.scrollWidth, body: document.body.scrollWidth,
            elements: [...document.querySelectorAll('#app *:not(script), #settings-panel *, #catalog-header *')].filter(element => {
                const rect = element.getBoundingClientRect(); const style = getComputedStyle(element);
                return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && !element.closest('[hidden]') && (rect.left < -1 || rect.right > innerWidth + 1);
            }).map(element => ({ tag: element.tagName, class: element.className, width: element.getBoundingClientRect().width })).slice(0, 6) }));
        assert.ok(overflow.root <= overflow.width + 1 && overflow.body <= overflow.width + 1, `Horizontal overflow: ${JSON.stringify(overflow)}`);
        const contrastFailures = await page.locator('#app .whole-heading h2, #app .whole-heading p, #settings-panel .settings-page-heading h2, #settings-panel .settings-page-heading p, #app .metric span, #app .type-summary button > span, #app .person-choice span:nth-child(2)').evaluateAll(elements => {
            const luminance = color => {
                const rgb = color.match(/[\d.]+/g).slice(0, 3).map(value => { const channel = Number(value) / 255; return channel <= .04045 ? channel / 12.92 : ((channel + .055) / 1.055) ** 2.4; });
                return .2126 * rgb[0] + .7152 * rgb[1] + .0722 * rgb[2];
            };
            return elements.filter(element => element.getBoundingClientRect().height && !element.closest('[hidden]')).map(element => {
                const style = getComputedStyle(element); let parent = element, background;
                do { background = getComputedStyle(parent).backgroundColor; parent = parent.parentElement; } while (parent && (background === 'rgba(0, 0, 0, 0)' || background === 'transparent'));
                const fg = luminance(style.color), bg = luminance(background); const ratio = (Math.max(fg, bg) + .05) / (Math.min(fg, bg) + .05);
                const minimum = parseFloat(style.fontSize) >= 24 || (parseFloat(style.fontSize) >= 18.66 && Number(style.fontWeight) >= 700) ? 3 : 4.5;
                return { text: element.textContent.slice(0, 50), ratio, minimum, foreground: style.color, background };
            }).filter(result => result.ratio < result.minimum);
        });
        assert.deepEqual(contrastFailures, [], `Unreadable text contrast: ${JSON.stringify(contrastFailures)}`);
    };
    try {
        await fs.mkdir(output, { recursive: true }); await fs.mkdir(scratch, { recursive: true });
        api = await startFixture();
        assets = http.createServer(async (request, response) => {
            try {
                const pathname = new URL(request.url, 'http://localhost').pathname;
                if (pathname === '/static/client-config.js') {
                    response.setHeader('Content-Type', 'text/javascript');
                    return response.end('window.MEDIA_CATALOG_CLIENT='+JSON.stringify({native:true,platform:'android',version})+';');
                }
                const relative = pathname === '/' ? 'static/index.html' : pathname.startsWith('/layouts/') ? 'static' + pathname : pathname.slice(1);
                const file = path.resolve(root, relative);
                if (!file.startsWith(path.join(root, 'static') + path.sep)) { response.statusCode = 404; return response.end(); }
                response.setHeader('Content-Type', file.endsWith('.js') ? 'text/javascript' : file.endsWith('.css') ? 'text/css' : file.endsWith('.svg') ? 'image/svg+xml' : file.endsWith('.png') ? 'image/png' : 'text/html');
                response.end(await fs.readFile(file));
            } catch (_) { response.statusCode = 404; response.end(); }
        });
        await new Promise(resolve => assets.listen(0, '127.0.0.1', resolve)); ui = `http://127.0.0.1:${assets.address().port}`;
        browserServer = await chromium.launchServer({ headless: true, executablePath: process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe', args: ['--disable-gpu'] });
        browser = await chromium.connect(browserServer.wsEndpoint());
        context = await browser.newContext({ viewport: viewports[1], colorScheme: 'light' });
        await installRemoteSelectionNative(context);
        page = await context.newPage(); page.setDefaultTimeout(10000);
        page.on('pageerror', error => errors.push(error.message));
        page.on('dialog', dialog => dialog[dialogDecision]());
        page.on('request', request => { if (request.url().includes('/api/') && !['GET', 'HEAD', 'OPTIONS'].includes(request.method())) writes.push({ path: new URL(request.url()).pathname, method: request.method() }); });
        await page.goto(ui); await signIn(api);
        records = [];
        for (const sample of samples) records.push(await apiCall('/api/items', 'POST', sample));
        person = await apiCall('/api/people', 'POST', { name: longName });
        await apiCall(`/api/items/${records[0].id}/people`, 'POST', { person_id: person.id, role_type: 'author' });
        await apiCall(`/api/items/${records[2].id}/people`, 'POST', { person_id: person.id, role_type: 'actor', character_name: 'Kitalált szereplő' });

        if (!process.argv.includes('--matrix-only')) for (const skin of skins) {
            for (const width of [390, 1024, 1440]) await check(`shared panel ${skin} ${width}`, async () => {
                await page.setViewportSize({ width, height: 900 });
                await navigate('settings'); await page.locator('#layout-selector').selectOption(skin);
                await navigate('library'); await countIs(6);
                const mobile = width <= 960;
                const filter = page.locator(mobile ? '#library-mobile-filter' : '#library-sidebar-toggle');
                const rect = selector => page.locator(selector).boundingBox();
                const closed = await rect('#catalog-main');
                assert.equal(await page.locator('#catalog-desktop-nav').count(), 0);
                await page.locator('#catalog-menu-toggle').click(); await settle();
                assert.equal(await page.locator('body').getAttribute('data-left-panel'), 'menu');
                assert.equal(await page.locator('#library-sidebar').isVisible(), false);
                await settle(); const menu = await rect('#catalog-drawer');
                if (mobile) {
                    const links = await page.locator('#catalog-menu .nav-link').evaluateAll(nodes =>
                        nodes.map(node => {
                            const { y, width, height } = node.getBoundingClientRect();
                            return { y, width, height, menuWidth: node.closest('nav').clientWidth };
                        }));
                    assert.ok(links.length > 1);
                    for (const [index, link] of links.entries()) {
                        assert.ok(link.width >= link.menuWidth - 1, 'Each mobile navigation link should fill its row');
                        assert.ok(link.height >= 44, 'Mobile navigation targets must be at least 44px tall');
                        if (index) assert.ok(link.y >= links[index - 1].y + links[index - 1].height);
                    }
                    assert.ok(menu.width < width - 20);
                    assert.equal((await rect('#catalog-main')).width, closed.width);
                    assert.equal(await page.locator('.library-content').evaluate(el => el.inert), true);
                    assert.equal(await page.locator('#catalog-header').evaluate(el => el.inert), false);
                    assert.equal(await filter.evaluate(el => Boolean(el.closest('[inert]'))), false);
                } else {
                    const open = await rect('#catalog-main');
                    assert.ok(open.width < closed.width - 250);
                    assert.ok(open.x >= menu.x + menu.width - 1);
                    await page.locator('#catalog-menu-pin').click();
                    await navigate('people');
                    assert.equal(await page.locator('#catalog-menu').isVisible(), true);
                    await navigate('library'); await page.locator('#catalog-menu-pin').click();
                }
                await filter.click(); await settle();
                assert.equal(await page.locator('#catalog-menu').isVisible(), false);
                assert.equal(await page.locator('#catalog-filter-slot #library-sidebar').isVisible(), true);
                const filters = await rect('#catalog-drawer');
                assert.ok(Math.abs(filters.width - menu.width) < 1); assert.ok(Math.abs(filters.x - menu.x) < 1);
                await page.screenshot({ path:path.join(output, `shared-panel-${skin}-${width}-filters.png`) });
                if (mobile) {
                    assert.ok(filters.y + filters.height <= (await rect('.library-mobile-actions')).y + 1);
                    await page.keyboard.press('Tab');
                    assert.equal(await page.evaluate(() => !document.activeElement.closest('[inert]')), true);
                }
                await page.locator('#catalog-menu-toggle').click();
                assert.equal(await page.locator('#library-sidebar').isVisible(), false);
                await filter.click(); await page.keyboard.press('Escape');
                assert.equal(await page.locator('#catalog-drawer-overlay').isVisible(), false);
                assert.equal(await filter.getAttribute('aria-expanded'), 'false');
                assert.equal(await page.locator('.library-content').evaluate(el => el.inert), false);
                assert.equal((await rect('#catalog-main')).width, closed.width);
                await page.locator('#books-list .book-card').first().click();
                await page.locator('.library-detail-panel.open').waitFor();
                if (!mobile) {
                    const before = await rect('.library-content'); await filter.click();
                    const after = await rect('.library-content'), right = await rect('.library-detail-panel');
                    assert.ok(after.width < before.width - 250); assert.ok(after.width >= 250);
                    assert.ok(after.x + after.width <= right.x + 1);
                    await page.screenshot({ path:path.join(output, `shared-panel-${skin}-${width}-three-columns.png`) });
                    await filter.click(); await page.locator('.btn-close-panel').click();
                } else {
                    assert.ok((await rect('.library-detail-panel')).width >= width - 1);
                    await page.locator('.library-detail-panel .mobile-panel-back').click();
                }
                await visibleContent('library');
                await page.screenshot({ path:path.join(output, `shared-panel-${skin}-${width}.png`), fullPage:true });
            });
        }

        if (!process.argv.includes('--matrix-only')) {
            await check('remote shelf paints before optional summaries and reuses the list after settings', async () => {
                await navigate('home');
                let items = 0, people = 0, release;
                const gate = new Promise(resolve => { release = resolve; });
                const list = route => { items++; return route.continue(); };
                const persons = route => { people++; return route.continue(); };
                const delayed = async route => { await gate; await route.continue(); };
                await page.route(api+'/api/items',list);
                await page.route(api+'/api/people',persons);
                await page.route(api+'/api/items/creator-summary',delayed);
                try {
                    await navigate('library');
                    await countIs(6);
                    assert.equal(await page.evaluate(()=>app.creatorState),'loading');
                    assert.equal(people,0);
                    release();
                    await page.waitForFunction(()=>app.creatorState==='ready' && app.loadedShelf === catalogClient.generation);
                    await navigate('settings');
                    await page.locator('#layout-selector').selectOption('dense-v1');
                    await navigate('library');
                    await countIs(6);
                    assert.equal(items,1,'Presentation changes do not require a second full download');
                } finally {
                    release();
                    await page.unroute(api+'/api/items/creator-summary',delayed);
                    await page.unroute(api+'/api/items',list);
                    await page.unroute(api+'/api/people',persons);
                }
            });
            await check('remote list failure retries in place without losing the session', async () => {
                await page.route(api+'/api/items',route=>route.abort('timedout'),{times:1});
                await page.evaluate(()=>app.render('library'));
                const retry = page.locator('#library-load-status button');
                await retry.waitFor();
                assert.equal(await page.evaluate(()=>catalogClient.state),'ready');
                assert.equal(await page.locator('#connection-panel').isVisible(),false);
                await retry.click();
                await countIs(6);
                assert.equal(await page.locator('#library-load-status').isVisible(),false);
            });
            await check('shared panel delayed mobile detail releases menu inert state', async () => {
                await page.setViewportSize({ width:390, height:844 }); await navigate('library');
                let arrived, release;
                const arrival = new Promise(resolve => arrived=resolve), gate = new Promise(resolve => release=resolve);
                const endpoint = `${api}/api/items/${records[0].id}/metadata`;
                await page.route(endpoint, async route => { const response=await route.fetch(); arrived(); await gate; await route.fulfill({response}); });
                try {
                    await page.locator('#books-list .book-card').filter({hasText:records[0].title}).click(); await arrival;
                    await page.locator('#catalog-menu-toggle').click(); release();
                    await page.locator('.library-detail-panel.open').waitFor();
                    assert.equal(await page.locator('#catalog-drawer-overlay').isVisible(), false);
                    assert.equal(await page.locator('.library-detail-panel').evaluate(el => el.inert), false);
                    await page.locator('.library-detail-panel .mobile-panel-back').click();
                    assert.equal(await page.locator('#catalog-header').evaluate(el => el.inert), false);
                } finally { release(); await page.unroute(endpoint); }
            });
            await check('shared filters survive preserved photo draft and recovery actions stay reachable', async () => {
                await navigate('library');
                await page.evaluate(() => { window.savedFilters=document.getElementById('library-sidebar'); app.showPhotoBookIntake(); });
                await page.locator('.photo-intake input[name="title"]').fill('Panel recovery fixture');
                await page.evaluate(() => catalogClient.setState('unavailable','Fixture outage'));
                assert.equal(await page.locator('#catalog-close').isVisible(), false);
                assert.equal(await page.locator('#entry-cancel').isVisible(), true);
                assert.equal(await page.locator('#launcher-exit-slot #catalog-exit').isVisible(), true);
                await page.evaluate(() => { catalogClient.setState('ready','Resumed'); app.handleRouteChange(); });
                assert.equal(await page.locator('.photo-intake input[name="title"]').inputValue(), 'Panel recovery fixture');
                await page.evaluate(() => app.hideForm());
                await page.locator('#library-mobile-filter').click(); await settle();
                assert.equal(await page.locator('#library-sidebar').isVisible(), true);
                assert.equal(await page.evaluate(() => savedFilters===document.getElementById('library-sidebar')), true);
                await page.keyboard.press('Escape');
            });
            await check('shared desktop menu defers Escape to modal and narrow detail owns background inert', async () => {
                await page.setViewportSize({width:1440,height:900}); await navigate('library');
                await page.locator('#catalog-menu-toggle').click();
                await page.locator('.library-header-actions .btn-add-book').click();
                await page.locator('#book-form-container.active').waitFor();
                await page.keyboard.press('Escape');
                assert.equal(await page.locator('#book-form-container.active').count(), 0);
                assert.equal(await page.locator('#catalog-menu').isVisible(), true);
                await page.locator('#books-list .book-card').first().click();
                await page.locator('.library-detail-panel.open').waitFor();
                await page.setViewportSize({width:390,height:844}); await settle();
                assert.equal(await page.locator('#catalog-drawer-overlay').isVisible(), false);
                assert.equal(await page.locator('.library-detail-panel').evaluate(el=>el.inert), false);
                assert.equal(await page.locator('.library-content').evaluate(el=>el.inert), true);
                assert.equal(await page.locator('.library-mobile-actions').evaluate(el=>el.inert), true);
                await page.locator('.library-detail-panel .mobile-panel-back').click();
                assert.equal(await page.locator('.library-content').evaluate(el=>el.inert), false);
                for (const destination of ['home','import','settings']) {
                    await navigate(destination); await page.locator('#catalog-menu-toggle').click();
                    await page.evaluate(()=>app.syncLibraryPanels());
                    assert.equal(await page.locator(destination==='settings'?'#settings-panel':'#app').evaluate(el=>el.inert), true);
                    await page.keyboard.press('Escape');
                    assert.equal(await page.locator(destination==='settings'?'#settings-panel':'#app').evaluate(el=>el.inert), false);
                }
            });
        }

        if (!process.argv.includes('--flows-only') && !process.argv.includes('--panels-only')) for (const skin of skins) {
            await navigate('settings'); await page.locator('#layout-selector').selectOption(skin);
            await page.waitForFunction(() => document.getElementById('layout-stylesheet').sheet !== null);
            for (const viewport of viewports) {
                await page.setViewportSize(viewport);
                for (const destination of Object.keys(pages)) await check(`matrix ${skin} ${destination} ${viewport.width}x${viewport.height}`, async () => {
                    await navigate(destination); await visibleContent(destination);
                    await page.screenshot({ path: path.join(output, `${skin}-${destination}-${viewport.width}x${viewport.height}.png`), fullPage: true });
                });
            }
        }
        if (!process.argv.includes('--matrix-only') && !process.argv.includes('--panels-only')) {
            await page.setViewportSize(viewports[1]); await navigate('settings'); await page.locator('#layout-selector').selectOption('comfortable-v1');
            await check('dashboard real six-type and owned/missing drilldowns reset prior filters', async () => {
                await page.evaluate(() => { app.libraryQuery = 'does-not-match'; app.libraryLetter = 'z'; app.libraryOwnedOnly = true; app.libraryOwnership = 'owned'; app.currentMediaTypeFilter = 'movie'; });
                await navigate('home');
                assert.deepEqual((await values('.overview-metrics strong')).map(Number), [6, 3, 3]);
                assert.deepEqual((await values('.type-summary strong')).map(Number), [1, 1, 1, 1, 1, 1]);
                for (let index = 0; index < mediaTypes.length; index++) {
                    await page.locator('.type-summary button').nth(index).click(); await countIs(1);
                    assert.equal(await page.evaluate(() => app.currentMediaTypeFilter), mediaTypes[index]);
                    assert.equal(await page.locator('.book-title').textContent(), records[index].title);
                    await navigate('home');
                }
                for (const [index, count, owned] of [[0, 6, null], [1, 3, true], [2, 3, false]]) {
                    await page.locator('.overview-metrics button').nth(index).click(); await countIs(count);
                    if (owned !== null) assert.deepEqual((await values('#books-list .book-title')).sort(), records.filter(item => item.collection_status === owned).map(item => item.title).sort());
                    await navigate('home');
                }
            });
            await check('recent item opens detail and native back returns to overview', async () => {
                await navigate('home'); await page.locator('.recent-item').first().click(); await page.locator('.library-detail-panel').waitFor({ state: 'visible' });
                await page.waitForFunction(() => document.querySelector('.library-detail-panel .mobile-panel-back')?.textContent === '← Áttekintés');
                assert.equal(await page.evaluate(() => mediaCatalogHandleBack()), true); await page.waitForFunction(() => app.currentPage === 'home');
                await page.locator('.overview-metrics').waitFor();
            });
            await check('overview origin survives refused route and Android-back discard', async () => {
                await navigate('home'); await page.locator('.recent-item').first().click();
                await page.waitForFunction(() => document.querySelector('.library-detail-panel .mobile-panel-back')?.textContent === '← Áttekintés');
                const item = await page.evaluate(() => ({ id: app.selectedBook.id, title: app.selectedBook.title }));
                await page.locator('.sheet-open').click(); await page.locator('.sheet-edit').click(); await page.locator('#edit-item-form').waitFor();
                await page.locator('#edit-item-form input[name="title"]').fill('Kitalált elvethető áttekintési módosítás');
                dialogDecision = 'dismiss';
                try {
                    const [routeDialog] = await Promise.all([page.waitForEvent('dialog'), page.evaluate(() => { location.hash = '#settings'; })]);
                    assert.match(routeDialog.message(), /Elveted/);
                    await page.waitForFunction(() => location.hash === '#library' && app.currentPage === 'library');
                    assert.equal(await page.locator('#edit-item-form').isVisible(), true);
                    assert.equal(await page.evaluate(() => app.catalogReturn?.page), 'home');
                    assert.equal(await page.locator('#edit-item-form input[name="title"]').inputValue(), 'Kitalált elvethető áttekintési módosítás');
                    const [backDialog, handled] = await Promise.all([page.waitForEvent('dialog'), page.evaluate(() => mediaCatalogHandleBack())]);
                    assert.match(backDialog.message(), /Elveted/); assert.equal(handled, true);
                    assert.equal(await page.locator('#edit-item-form').isVisible(), true);
                    assert.equal(await page.evaluate(() => app.catalogReturn?.page), 'home');
                } finally { dialogDecision = 'accept'; }
                await page.locator('#book-form-container').getByRole('button', { name: 'Cancel', exact: true }).click();
                await page.locator('#edit-item-form').waitFor({ state: 'detached' });
                assert.equal(await page.evaluate(() => app.catalogReturn?.page), 'home');
                assert.equal(await page.evaluate(() => mediaCatalogHandleBack()), true);
                await page.waitForFunction(() => app.currentPage === 'home'); await page.locator('.overview-metrics').waitFor();
                assert.equal((await apiCall(`/api/items/${item.id}`)).title, item.title);
            });
            await check('person real linked roles and item/back flow', async () => {
                await navigate('people'); await page.locator('.person-choice').click(); await page.locator('.person-linked-item').first().waitFor();
                assert.deepEqual(await values('.person-linked-item small'), ['Szerző', 'Színész · Kitalált szereplő']);
                await page.locator('.person-linked-item').first().click(); await page.locator('.library-detail-panel').waitFor({ state: 'visible' });
                await page.waitForFunction(() => document.querySelector('.library-detail-panel .mobile-panel-back')?.textContent === '← Személyek');
                await page.locator('.sheet-open').click(); await page.locator('.sheet-edit').click(); await page.locator('#edit-item-form').waitFor();
                await page.locator('#edit-item-form input[name="title"]').fill('Kitalált elvethető személytétel-módosítás');
                dialogDecision = 'dismiss';
                try {
                    const [backDialog] = await Promise.all([page.waitForEvent('dialog'), page.goBack()]);
                    assert.match(backDialog.message(), /Elveted/);
                    await page.waitForFunction(() => location.hash === '#library' && app.currentPage === 'library');
                    assert.equal(await page.locator('#edit-item-form').isVisible(), true);
                    assert.equal(await page.evaluate(() => app.catalogReturn?.page), 'people');
                    assert.equal(await page.evaluate(() => app.catalogReturn?.person), person.id);
                } finally { dialogDecision = 'accept'; }
                await page.locator('#book-form-container').getByRole('button', { name: 'Cancel', exact: true }).click();
                await page.locator('#edit-item-form').waitFor({ state: 'detached' });
                await page.locator('.library-detail-panel .mobile-panel-back').click(); await page.waitForFunction(() => app.currentPage === 'people');
                await page.locator('.person-linked-item').first().waitFor();
                assert.equal(await page.locator('#person-detail h3').textContent(), longName);
                assert.equal((await apiCall(`/api/items/${records[0].id}`)).title, records[0].title);
                assert.equal(await page.evaluate(() => mediaCatalogHandleBack()), true); await page.locator('#people-search').waitFor({ state: 'visible' });
                await page.locator('#people-search').fill('arvizturo'); assert.equal(await page.locator('.person-choice').count(), 1);
                await page.locator('#people-search').fill('no-such-person'); assert.equal(await page.locator('.person-choice').count(), 0);
                assert.match(await page.locator('#people-list').textContent(), /Nincs találat/); await page.locator('#people-search').fill('');
            });
            await check('person modal keyboard trap and explicit discard choices', async () => {
                await navigate('people'); await page.getByRole('button', { name: '+ Új személy', exact: true }).click();
                assert.equal(await page.locator('#person-name').evaluate(element => element === document.activeElement), true);
                await page.locator('#person-name').fill('Elvethető kitalált név');
                await page.locator('#person-form button').last().focus(); await page.keyboard.press('Tab');
                assert.equal(await page.locator('#person-form-container').evaluate(element => element.contains(document.activeElement)), true);
                dialogDecision = 'dismiss'; await page.keyboard.press('Escape'); assert.equal(await page.locator('#person-form-container').isVisible(), true);
                dialogDecision = 'accept'; await page.keyboard.press('Escape'); assert.equal(await page.locator('#person-form-container').isVisible(), false);
                assert.equal((await apiCall('/api/people')).some(entry => entry.name === 'Elvethető kitalált név'), false);
            });
            await check('person UI add/edit/delete API readback and linked item retention', async () => {
                await navigate('people'); await page.getByRole('button', { name: '+ Új személy', exact: true }).click();
                const peopleBefore = await apiCall('/api/people');
                await page.locator('#person-name').fill('   '); await page.locator('#person-form').getByRole('button', { name: 'Mentés', exact: true }).click();
                assert.equal(await page.locator('#person-name').evaluate(element => element.checkValidity()), false);
                assert.deepEqual(await apiCall('/api/people'), peopleBefore);
                await page.locator('#person-name').fill('Kitalált új személy'); await page.locator('#person-form').getByRole('button', { name: 'Mentés', exact: true }).click();
                await page.locator('#person-form-container').waitFor({ state: 'hidden' });
                const created = (await apiCall('/api/people')).find(entry => entry.name === 'Kitalált új személy'); assert.ok(created);
                await apiCall(`/api/items/${records[1].id}/people`, 'POST', { person_id: created.id, role_type: 'illustrator' });
                await navigate('people');
                if (await page.locator('.people-back').isVisible()) await page.locator('.people-back').click();
                await page.locator('.person-choice').filter({ hasText: 'Kitalált új személy' }).click(); await page.locator('.person-linked-item').waitFor();
                await page.locator('#person-detail').getByRole('button', { name: 'Szerkesztés', exact: true }).click();
                await page.locator('#person-name').fill('Kitalált módosított személy'); await page.locator('#person-form').getByRole('button', { name: 'Mentés', exact: true }).click();
                await page.locator('#person-form-container').waitFor({ state: 'hidden' });
                assert.equal((await apiCall(`/api/people/${created.id}`)).name, 'Kitalált módosított személy');
                assert.equal((await apiCall(`/api/people/${created.id}/items`))[0].item_id, records[1].id);
                await page.locator('.person-linked-item').waitFor();
                dialogDecision = 'dismiss'; await page.locator('#person-detail').getByRole('button', { name: 'Törlés', exact: true }).click();
                assert.equal((await apiCall(`/api/people/${created.id}`)).name, 'Kitalált módosított személy');
                dialogDecision = 'accept'; await page.locator('#person-detail').getByRole('button', { name: 'Törlés', exact: true }).click();
                await page.waitForFunction(() => !app.personBusy);
                assert.equal((await apiCall('/api/people')).some(entry => entry.id === created.id), false);
                assert.equal((await apiCall(`/api/items/${records[1].id}`)).title, records[1].title);
                assert.equal((await apiCall(`/api/items/${records[1].id}/people`)).some(link => link.person_id === created.id), false);
            });
            const xml = bookXml([{ index: 78001, title: 'Kitalált CLZ első', person: 'Kitalált CLZ szerző' },
                { index: 78001, title: 'Kitalált CLZ első', person: 'Kitalált CLZ szerző' }, { index: 78002, title: 'Kitalált CLZ második' }]);
            await check('preview repeated/cancel zero catalog/person/link writes', async () => {
                await navigate('import'); const before = await snapshot(); const writesBefore = writes.length;
                for (let repeat = 0; repeat < 2; repeat++) {
                    const result = await preview(xml); assert.deepEqual([result.total_count, result.new_count, result.skipped_count, result.invalid_count, result.media_type], [3, 2, 1, 0, 'book']);
                    assert.deepEqual(result.rows.map(row => row.status), ['new', 'skipped', 'new']); assert.equal(result.truncated, false);
                    assert.deepEqual(await snapshot(), before);
                    await page.getByRole('button', { name: 'Előnézet elvetése', exact: true }).click();
                    assert.equal(await page.locator('#import-confirm').count(), 0);
                }
                assert.deepEqual(writes.slice(writesBefore).map(write => write.path), ['/api/import-clz/preview', '/api/import-clz/preview']);
            });
            await check('confirmed import double-submit exactly one POST/readback/fresh dashboard/repeat dedupe', async () => {
                await navigate('import'); await preview(xml); const start = writes.length;
                await page.evaluate(() => { const button = document.getElementById('import-confirm'); button.click(); button.click(); });
                await page.waitForFunction(() => app.clz?.result && !app.clz.busy);
                const result = await page.evaluate(() => app.clz.result);
                assert.deepEqual([result.imported_count, result.skipped_count, result.failed_count, result.partial_count], [2, 1, 0, 0]);
                assert.deepEqual(result.rows.map(row => row.status), ['imported', 'skipped', 'imported']);
                assert.equal(writes.slice(start).filter(write => write.path === '/api/import-clz').length, 1);
                const items = await apiCall('/api/items'); assert.equal(items.length, 8); assert.equal(items.filter(item => item.title === 'Kitalált CLZ első').length, 1);
                const importedPerson = (await apiCall('/api/people')).find(entry => entry.name === 'Kitalált CLZ szerző'); assert.ok(importedPerson);
                assert.equal((await apiCall(`/api/people/${importedPerson.id}/items`)).length, 1);
                await navigate('home'); assert.deepEqual((await values('.overview-metrics strong')).map(Number), [8, 5, 3]);
                await navigate('import'); await page.getByRole('button', { name: 'Új import', exact: true }).click();
                const repeated = await preview(xml); assert.deepEqual([repeated.new_count, repeated.skipped_count], [0, 3]); assert.equal(await page.locator('#import-confirm').isDisabled(), true);
                await page.getByRole('button', { name: 'Előnézet elvetése', exact: true }).click();
            });
            await check('malformed/unsupported/filename/oversize rejection performs no writes', async () => {
                await navigate('import'); const before = await snapshot(); const start = writes.length;
                for (const [contents, name, text] of [['<bookinfo>', 'bad.xml', 'HTTP 400'], ['<unexpected/>', 'bad.xml', 'HTTP 400'], ['<bookinfo/>', 'bad.txt', '10 MiB']]) {
                    await chooseXml(contents, name); await page.locator('#import-preview-button').click();
                    await page.waitForFunction(() => !!app.clz?.error && !app.clz.busy);
                    assert.match(await page.locator('#import-status').textContent(), new RegExp(text));
                    assert.equal(await page.locator('#import-confirm').count(), 0);
                }
                await chooseXml('x'.repeat(10 * 1024 * 1024 + 1)); await page.locator('#import-preview-button').click();
                await page.waitForFunction(() => !!app.clz?.error); assert.match(await page.locator('#import-status').textContent(), /10 MiB/);
                assert.deepEqual(await snapshot(), before); assert.equal(writes.slice(start).filter(write => write.path === '/api/import-clz').length, 0);
                await page.getByRole('button', { name: 'Mégse', exact: true }).click();
            });
            await check('bounded 205-row real preview keeps totals and visible truncation', async () => {
                await navigate('import'); const before = await snapshot();
                const result = await preview(bookXml(Array.from({ length: 205 }, (_, index) => ({ index: 79000 + index, title: `Kitalált mintavétel ${index}` }))));
                assert.deepEqual([result.total_count, result.new_count, result.rows.length, result.truncated], [205, 205, 200, true]);
                assert.equal(await page.locator('.import-row').count(), 200); assert.match(await page.locator('#import-status').textContent(), /első 200 sor.*205/s);
                assert.deepEqual(await snapshot(), before); await page.getByRole('button', { name: 'Előnézet elvetése', exact: true }).click();
            });
            await check('real missing-cover partial receipt and API catalog retention', async () => {
                await navigate('import'); await preview(bookXml([{ index: 79800, title: 'Kitalált figyelmeztetéses tétel', cover: 'never-existing-fixture-cover.png' }]));
                await page.locator('#import-confirm').click(); await page.waitForFunction(() => app.clz?.result && !app.clz.busy);
                const result = await page.evaluate(() => app.clz.result);
                assert.equal(result.partial_count, 1); assert.equal(result.failed_count, 0); assert.equal(result.rows[0].status, 'partial');
                assert.ok(result.warnings.some(warning => warning.includes('unavailable')));
                assert.match(await page.locator('.status-badge').textContent(), /figyelmeztetéssel/);
                assert.equal((await apiCall('/api/items')).filter(item => item.title === 'Kitalált figyelmeztetéses tétel').length, 1);
                await navigate('home'); assert.deepEqual((await values('.overview-metrics strong')).map(Number), [9, 6, 3]);
                await navigate('import'); await page.getByRole('button', { name: 'Új import', exact: true }).click();
            });
            await check('overview manual save/delete refreshes real counts', async () => {
                await navigate('home'); await page.getByRole('button', { name: '+ Felvitel', exact: true }).click();
                await page.getByRole('button', { name: 'Kézi felvitel', exact: true }).click();
                await page.locator('.media-type-button').filter({ hasText: 'Music' }).click();
                await page.locator('#item-form [name="title"]').fill('Kitalált kézi dashboard próba');
                await page.locator('#item-form [name="collection_status"]').selectOption('false');
                await page.locator('#item-form button[type="submit"]').click();
                await page.locator('#book-form-container').waitFor({ state: 'hidden' });
                const saved = (await apiCall('/api/items')).find(item => item.title === 'Kitalált kézi dashboard próba'); assert.ok(saved);
                assert.equal(saved.collection_status, false); await navigate('home');
                assert.deepEqual((await values('.overview-metrics strong')).map(Number), [10, 6, 4]);
                await page.locator('.recent-item').filter({ hasText: saved.title }).click();
                await page.waitForFunction(() => document.querySelector('.library-detail-panel .mobile-panel-back')?.textContent === '← Áttekintés');
                await page.locator('.sheet-open').click();
                await page.locator('[aria-controls="sheet-actions"]').click();
                await page.locator('#sheet-actions button').click(); await page.locator('.library-detail-panel').waitFor({ state: 'hidden' });
                assert.equal((await apiCall('/api/items')).some(item => item.id === saved.id), false);
                await navigate('home'); assert.deepEqual((await values('.overview-metrics strong')).map(Number), [9, 6, 3]);
            });
            await check('delayed overview entry cannot open over another route', async () => {
                await navigate('home'); let arrived, release;
                const arrival = new Promise(resolve => arrived = resolve); const gate = new Promise(resolve => release = resolve);
                const delayed = async route => { const response = await route.fetch(); arrived(); await gate; await route.fulfill({ response }).catch(() => {}); };
                await page.route(api + '/api/items', delayed);
                try {
                    await page.getByRole('button', { name: '+ Felvitel', exact: true }).click(); await arrival;
                    await navigate('settings'); release(); await page.unroute(api + '/api/items', delayed);
                    await page.waitForFunction(() => catalogClient.requests.size === 0); await settle();
                    assert.equal(await page.evaluate(() => app.currentPage), 'settings'); assert.equal(await page.locator('#book-form-container').count(), 0);
                } finally { release(); await page.unroute(api + '/api/items', delayed); }
            });
            await check('competing real metadata replies preserve the latest item and route', async () => {
                await navigate('home'); await page.locator('.overview-metrics button').first().click(); await countIs(9);
                let arrived, release;
                const arrival = new Promise(resolve => arrived = resolve); const gate = new Promise(resolve => release = resolve);
                const delayed = async route => { const response = await route.fetch(); arrived(); await gate; await route.fulfill({ response }).catch(() => {}); };
                await page.route(`${api}/api/items/${records[0].id}/metadata`, delayed);
                try {
                    await page.locator('.book-card').filter({ hasText: records[0].title }).click(); await arrival;
                    await page.locator('.book-card').filter({ hasText: records[2].title }).click();
                    await page.waitForFunction(id => app.selectedBook?.id === id, records[2].id); release();
                    await page.unroute(`${api}/api/items/${records[0].id}/metadata`, delayed);
                    await page.waitForFunction(() => catalogClient.requests.size === 0); await settle();
                    assert.equal(await page.evaluate(() => app.selectedBook.id), records[2].id);
                    assert.equal(await page.locator('.detail-panel-title').textContent(), records[2].title);
                    await page.evaluate(() => mediaCatalogHandleBack()); await navigate('people');
                    assert.equal(await page.locator('.library-detail-panel').count(), 0);
                } finally { release(); await page.unroute(`${api}/api/items/${records[0].id}/metadata`, delayed); }
            });
            await check('settings original controls preserved, versions and appearance across pages', async () => {
                await navigate('settings'); await page.evaluate(() => { window.originalConnectionControls = ['connection-toolbar', 'connection-settings', 'connection-logout', 'connection-remember', 'connection-forget'].map(id => document.getElementById(id)); });
                assert.equal(await page.locator('#client-version').textContent(), version); assert.equal(await page.locator('#server-version').textContent(), version);
                const palette = {};
                for (const skin of skins) {
                    await page.locator('#layout-selector').selectOption(skin); await page.waitForFunction(() => !!document.getElementById('layout-stylesheet').sheet);
                    for (const mode of ['light', 'dark']) {
                        await page.locator('#appearance-selector').selectOption(mode); await navigate('home');
                        const color = await page.evaluate(() => { const style = getComputedStyle(document.body); return ['--catalog-bg', '--catalog-surface', '--catalog-primary', '--catalog-text'].map(name => style.getPropertyValue(name).trim()); });
                        palette[`${skin}-${mode}`] = color;
                        assert.equal(await page.locator('.whole-card').first().evaluate(element => getComputedStyle(element).color), await page.evaluate(() => getComputedStyle(document.body).color));
                        if (mode === 'dark') for (const destination of Object.keys(pages)) {
                            await navigate(destination); await visibleContent(destination);
                            await page.screenshot({ path: path.join(output, `${skin}-${destination}-dark-390x844.png`), fullPage: true });
                        }
                        await navigate('settings'); assert.equal(await page.locator('#appearance-selector').inputValue(), mode);
                    }
                    if (skin === 'timeline-v1') assert.deepEqual(palette[skin + '-light'], palette[skin + '-dark']);
                    else assert.notDeepEqual(palette[skin + '-light'], palette[skin + '-dark']);
                }
                assert.equal(await page.evaluate(() => originalConnectionControls.every(element => element === document.getElementById(element.id))), true);
                await page.locator('#layout-selector').selectOption('comfortable-v1');
                await page.locator('#appearance-selector').selectOption('system'); await page.emulateMedia({ colorScheme: 'dark' });
                const systemDark = await page.evaluate(() => getComputedStyle(document.body).getPropertyValue('--catalog-bg').trim());
                assert.equal(systemDark, palette['comfortable-v1-dark'][0]);
                await page.emulateMedia({ colorScheme: 'light' });
                assert.equal(await page.evaluate(() => getComputedStyle(document.body).getPropertyValue('--catalog-bg').trim()), palette['comfortable-v1-light'][0]);
                await page.locator('#appearance-selector').selectOption('dark'); await navigate('home'); await page.reload();
                await page.waitForFunction(() => window.catalogClient?.state === 'authentication'); await signIn(api); await navigate('settings');
                assert.equal(await page.locator('#appearance-selector').inputValue(), 'dark'); assert.ok(systemDark);
            });
            await check('route refresh and unknown route recover to valid home', async () => {
                for (const destination of Object.keys(pages)) {
                    await navigate(destination); await page.reload(); await page.waitForFunction(() => window.catalogClient?.state === 'authentication'); await signIn(api);
                    await page.waitForFunction(target => app.currentPage === target, destination); assert.equal(await page.locator('#shell-page-title').textContent(), pages[destination]);
                }
                await page.evaluate(() => location.hash = '#does-not-exist'); await page.waitForFunction(() => app.currentPage === 'home');
                assert.equal(await page.locator('#shell-page-title').textContent(), 'Áttekintés');
            });
            await check('real network outage recovery reuses same settings controls', async () => {
                await navigate('settings'); await page.evaluate(() => { window.recoveryToolbar = document.getElementById('connection-toolbar'); });
                await context.setOffline(true);
                await page.evaluate(async () => { try { await catalogClient.fetch('/api/items'); } catch (_) {} });
                await page.waitForFunction(() => window.catalogClient?.state === 'unavailable');
                assert.equal(await page.locator('#app').isVisible(), false); assert.equal(await page.locator('#settings-panel').isVisible(), false);
                assert.equal(await page.locator('#connection-recovery-slot #connection-toolbar').isVisible(), false);
                assert.equal(await page.locator('#connection-retry').isVisible(), true);
                assert.equal(await page.locator('#entry-cancel').isVisible(), true);
                assert.equal(await page.evaluate(() => recoveryToolbar === document.getElementById('connection-toolbar')), true);
                // Android's real online handler automatically resumes the existing session.
                await context.setOffline(false); await page.waitForFunction(() => window.catalogClient?.state === 'ready');
                await navigate('settings'); assert.equal(await page.evaluate(() => recoveryToolbar === document.getElementById('connection-toolbar')), true);
                if (!(await page.locator('#settings-category-catalog').isVisible())) await page.locator('#settings-categories-back').click();
                await page.locator('#settings-category-catalog').click();
                assert.equal(await page.locator('#settings-connection-slot #connection-toolbar').isVisible(), true);
            });
            await check('real confirmed POST uncertain receipt survives native server switch and reload', async () => {
                await navigate('import'); const actualXml = bookXml([{ index: 79901, title: 'Kitalált megszakadt visszaigazolás' }]);
                await preview(actualXml); const targetApi = await startFixture(); const start = writes.length;
                let arrived, release; const arrival = new Promise(resolve => arrived = resolve); const gate = new Promise(resolve => release = resolve);
                const delayed = async route => { const response = await route.fetch(); arrived(); await gate; await route.fulfill({ response }).catch(() => {}); };
                const switchServer = async address => {
                    await navigate('settings');
                    await page.locator('#catalog-menu-toggle').click();
                    await Promise.all([page.waitForEvent('load'), page.locator('#catalog-close').click()]);
                    await page.waitForFunction(() => window.catalogClient?.state === 'disconnected' && !document.getElementById('catalog-launcher').hidden);
                    await signIn(address);
                };
                await page.route(api + '/api/import-clz', delayed);
                try {
                    await page.locator('#import-confirm').click(); await arrival;
                    assert.equal((await apiCall('/api/items')).filter(item => item.title === 'Kitalált megszakadt visszaigazolás').length, 1);
                    const pending=await page.evaluate(() => JSON.parse(CatalogIdentity.storage().getItem('media-catalog.pending-import.v1')));
                    assert.deepEqual(Object.keys(pending).sort(),['catalog','id','server']);
                    assert.equal(pending.catalog,api);assert.equal(pending.server,api);
                    assert.match(pending.id,/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
                    await switchServer(targetApi); release(); await page.unroute(api + '/api/import-clz', delayed);
                    await navigate('import'); assert.match(await page.locator('#import-status').textContent(), /bizonytalan|megváltozott/);
                    assert.equal(await page.locator('#import-preview-button').isDisabled(), true); assert.equal(await page.locator('#import-confirm').count(), 0);
                    assert.equal(await page.locator('#import-file').isDisabled(), true);
                    await page.reload(); await page.waitForFunction(() => window.catalogClient?.state === 'authentication'); await signIn(targetApi);
                    await navigate('import'); assert.match(await page.locator('#import-status').textContent(), /bizonytalan/);
                    assert.ok((await page.locator('#import-status').textContent()).includes(api));
                    assert.equal(await page.locator('#import-preview-button').isDisabled(), true); assert.equal((await apiCall('/api/items')).length, 0);
                    assert.equal(writes.slice(start).filter(write => write.path === '/api/import-clz').length, 1);
                    await switchServer(api); await navigate('home');
                    assert.ok((await values('.recent-item strong')).includes('Kitalált megszakadt visszaigazolás'));
                    await navigate('import'); await page.getByRole('button', { name: 'Ellenőriztem, új fájl', exact: true }).click();
                    assert.equal(await page.evaluate(() => CatalogIdentity.storage().getItem('media-catalog.pending-import.v1')), null);
                    assert.equal(await page.locator('#import-file').isDisabled(), false);
                    const repeated = await preview(actualXml); assert.deepEqual([repeated.new_count, repeated.skipped_count], [0, 1]);
                    await page.getByRole('button', { name: 'Előnézet elvetése', exact: true }).click();
                } finally {
                    release(); await page.unroute(api + '/api/import-clz', delayed);
                    // Restore this disposable test context after any preserved failure.
                    await page.evaluate(async address => {
                        if (!window.catalogClient) return;
                        if (catalogClient.state === 'ready' && CatalogIdentity.storage().getItem('media-catalog.pending-import.v1')) await app.cancelImportPreview();
                        if (catalogClient.base !== address) { catalogClient.setServer(address); await catalogClient.connect('e2e-test-password'); }
                    }, api).catch(() => {});
                }
            });
            await check('server generation discards old response and preview with real second API', async () => {
                await navigate('import'); await preview(xml); const secondApi = await startFixture();
                // Delay an unchanged response from the first real API; no fabricated API content.
                let arrived; const arrival = new Promise(resolve => arrived = resolve); let release;
                const gate = new Promise(resolve => release = resolve);
                const delayed = async route => { const response = await route.fetch(); arrived(); await gate; await route.fulfill({ response }).catch(() => {}); };
                await page.route(api + '/api/items', delayed);
                await page.evaluate(() => { app.render('home'); }); await arrival;
                await page.evaluate(async address => { catalogClient.setServer(address); await catalogClient.connect('e2e-test-password'); }, secondApi);
                release(); await page.unroute(api + '/api/items', delayed);
                await page.waitForFunction(() => window.catalogClient?.state === 'ready'); await navigate('home');
                assert.deepEqual((await values('.overview-metrics strong')).map(Number), [0, 0, 0]);
                assert.equal(await page.evaluate(() => app.books.length), 0);
                await navigate('import'); assert.equal(await page.locator('#import-confirm').count(), 0);
                assert.equal(await page.evaluate(() => app.clz?.preview || null), null);
                assert.equal((await apiCall('/api/items')).length, 0);
            });
        }
        await check('zero browser page errors', async () => assert.deepEqual(errors, []));
    } catch (error) { results.push({ name: 'fixture/setup', passed: false, message: error.stack }); console.error(error.stack); }
    finally {
        await fs.writeFile(path.join(output, 'fixture-diagnostics.txt'), fixtureDiagnostics.join(''));
        await fs.writeFile(path.join(output, 'results.json'), JSON.stringify({ generated_at: new Date().toISOString(), real_authenticated_api: true,
            owner_data_accessed: false, matrix_cases: results.filter(result => result.name.startsWith('matrix ')).length,
            passed: results.filter(result => result.passed).length, failed: results.filter(result => !result.passed).length, page_errors: errors, results }, null, 2));
        // Stop disposable providers before closing the browser so an aborted
        // route.fetch cannot hold cleanup open waiting for its HTTP connection.
        for (const child of fixtures) child.kill();
        try {
            console.log('Cleanup: detach routes');
            await page?.unrouteAll({ behavior: 'ignoreErrors' });
            // Browser shutdown disposes its contexts and their request clients.
            // Disposing context.request first can wait on a cancelled route.fetch.
            console.log('Cleanup: close browser');
            // This harness owns the server and its browser process. A cancelled
            // route.fetch can otherwise hold graceful context shutdown open.
            const ownedBrowser=browserServer?.process();
            const closing=Promise.allSettled([browserServer?.kill(),browser?.close()]);
            await Promise.race([closing,new Promise(resolve=>setTimeout(resolve,3000))]);
            if(ownedBrowser && ownedBrowser.exitCode===null && ownedBrowser.signalCode===null) {
                if(process.platform==='win32')spawnSync('taskkill.exe',['/PID',String(ownedBrowser.pid),'/T','/F'],{windowsHide:true,stdio:'ignore',timeout:10000});
                else ownedBrowser.kill('SIGKILL');
                for(let count=0;count<20 && ownedBrowser.exitCode===null && ownedBrowser.signalCode===null;count++)await new Promise(resolve=>setTimeout(resolve,100));
                assert.ok(ownedBrowser.exitCode!==null || ownedBrowser.signalCode!==null,'Owned headless browser must stop');
            }
            console.log('Cleanup: close asset server');
            await new Promise(resolve => {
                if (!assets) return resolve();
                assets.close(resolve);
                assets.closeAllConnections?.();
            });
        } finally {
            for (const child of fixtures) child.kill();
        }
    }
    const summary={passed:results.filter(result=>result.passed).length,failed:results.filter(result=>!result.passed).length,evidence:path.join(output,'results.json')};
    // All checks and owned process shutdown are complete. Dispose the test-only
    // protocol server even if a cancelled Playwright request retained a promise.
    process.stdout.write(JSON.stringify(summary)+'\n',()=>process.exit(summary.failed?1:0));
})();
