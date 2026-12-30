// Run: node tests/skins.e2e.cjs (Playwright, Chrome and the backend venv required).
// Add --review-only for focused modal/recovery/navigation regressions.
// Add --scroll-sort-only for the long-list viewport and direction-control checks.
// Every record and media file belongs to the disposable real API fixture.
// Only Android remote-selection persistence is injected; HTTP/auth stays real.
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');
const { chromium } = require('playwright');
const { installRemoteSelectionNative } = require('./native_remote_selection_fixture.cjs');

const root = path.resolve(__dirname, '..');
const artifacts = process.env.SKINS_EVIDENCE || path.join(root, 'artifacts', 'skins-e2e');
const reviewOnly = process.argv.includes('--review-only');
const scrollSortOnly = process.argv.includes('--scroll-sort-only');
const skins = [
    ['dense-v1', 'Borítópolc'], ['comfortable-v1', 'Lista'],
    ['detailed-v1', 'Részletes'], ['timeline-v1', 'Gyűjtemény'],
];
const viewports = [
    { width: 320, height: 700 }, { width: 390, height: 844 },
    { width: 844, height: 390 }, { width: 1440, height: 900 },
];
const samples = [
    { title: 'Árvíztűrő tükörfúrógép', authors: 'Őri Éva', isbn: '978-0-14-032872-1',
        publisher: 'Ismert Kiadó', series:'Erdei utak', pages: 368, publication_year: 2019, date_added: '2024-01-01', covers: '["covers/fixture.png"]',
        notes: 'Hosszú részletes ismertető a görgethető adatterület ellenőrzéséhez. '.repeat(180) },
    { title: 'Álom és emlékezet', authors: 'Bálint Anna', isbn: '9789631234567',
        publication_year: 2022, date_added: '2024-01-02', collection_status: false, covers: '["covers/missing.png"]' },
    { title: 'Alma a kertben', authors: 'Zalai Zoltán', publication_year: 1988, date_added: '2024-01-03' },
    { title: 'Éjjeli olvasmány — ' + 'Hosszú cím ékezettel és részletes alcímmel '.repeat(9),
        authors: 'Cserna Ágnes', publisher: 'Hosszúcím Kiadó', pages: 742, publication_year: 2001, date_added: '2024-01-04' },
    { title: 'Zöld könyv', authors: 'Aczél Dóra', publication_year: 2024, date_added: '2024-01-05' },
    { title: 'Őszi képregény', authors: 'Kovács Réka', media_type: 'comic', collection_status: false,
        publication_year: 2023, date_added: '2024-01-06' },
    { title: 'Téli film', authors: 'Film Alkotó', media_type: 'movie', publication_year: 1999, date_added: '2024-01-07' },
    { title: 'Űrutazás játék', authors: 'Játék Stúdió', media_type: 'game', publication_year: 2020, date_added: '2024-01-08' },
    ...Array.from({ length: 72 }, (_, index) => ({
        title: `Hosszú polc ${String(index + 1).padStart(2, '0')}`,
        authors: `Teszt Szerző ${index % 9}`, publication_year: 1990 + index % 30,
        date_added: `2025-01-${String(index % 28 + 1).padStart(2, '0')}`,
    })),
];

(async () => {
    let backend, assets, browserServer, browser, page;
    const failures = [];
    const pageErrors = [];
    const results = [];
    const protectedResponses = [];
    let api, ui, records;
    const check = async (name, action) => {
        try { await action(); results.push({ name, passed: true }); }
        catch (error) {
            failures.push({ name, message: error.message });
            results.push({ name, passed: false, message: error.message });
            console.error(`FAIL ${name}: ${error.message}`);
            if (page) await page.screenshot({ path: path.join(artifacts, `failure-${failures.length}.png`), fullPage: true }).catch(() => {});
        }
    };
    const settle = () => page.evaluate(async () => {
        await Promise.all(document.getAnimations().filter(animation =>
            Number.isFinite(animation.effect?.getComputedTiming().endTime)).map(animation => animation.finished.catch(() => {})));
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    });
    const countIs = async expected => {
        await page.waitForFunction(n => document.querySelectorAll('.book-card').length === n &&
            document.getElementById('library-item-count')?.textContent === String(n), expected);
    };
    const navigate = async destination => {
        await page.locator('#catalog-menu-toggle').click();
        await page.locator(`#catalog-drawer a.nav-link[data-page="${destination}"]`).click();
        await page.waitForFunction(target => app.currentPage === target, destination);
        if (destination === 'library') await page.locator('#books-list .book-card, #books-list .empty-state').first().waitFor();
        if (destination === 'settings') {
            if (!(await page.locator('#settings-category-appearance').isVisible())) await page.locator('#settings-categories-back').click();
            await page.locator('#settings-category-appearance').click();
        }
        await settle();
    };
    const login = async () => {
        await page.waitForFunction(() => ['disconnected', 'authentication'].includes(window.catalogClient?.state) &&
            !document.getElementById('connection-submit').disabled);
        if (await page.evaluate(() => catalogClient.state === 'disconnected')) {
            if (!(await page.locator('#server-url').isVisible())) await page.locator('#entry-remote').click();
            await page.locator('#server-url').fill(api);
            await page.locator('#connection-submit').click();
        }
        await page.waitForFunction(() => window.catalogClient?.state === 'authentication' && !document.getElementById('connection-submit').disabled);
        await page.locator('#owner-password').waitFor({ state: 'visible' });
        await page.locator('#owner-password').fill('e2e-test-password');
        await page.locator('#connection-submit').click();
        try { await page.waitForFunction(() => window.catalogClient?.state === 'ready' && window.app instanceof App); }
        catch (error) {
            console.error('Sign-in diagnostics:', await page.evaluate(() => ({ state: catalogClient.state,
                page: window.app?.currentPage, message: document.getElementById('connection-message')?.textContent,
                passwordVisible: !!document.getElementById('owner-password')?.getBoundingClientRect().height })));
            throw error;
        }
    };
    const isMobile = viewport => viewport.width <= 960;
    const openFilters = async viewport => {
        if (!(await page.locator('#library-sidebar').isVisible())) {
            await page.locator(isMobile(viewport) ? '#library-mobile-filter' : '#library-sidebar-toggle').click();
        }
        await page.locator('#library-sidebar.open').waitFor();
        await settle();
    };
    const closeFilters = async viewport => {
        if (isMobile(viewport) && await page.locator('#library-sidebar').isVisible()) {
            assert.equal(await page.evaluate(() => mediaCatalogHandleBack()), true);
        }
    };
    const reset = async viewport => {
        await openFilters(viewport);
        await page.locator('#library-sidebar').getByRole('button', { name: 'Szűrők törlése', exact: true }).click();
        await countIs(samples.length);
        await closeFilters(viewport);
        await page.evaluate(() => { document.querySelector('.library-content')?.scrollTo(0, 0); scrollTo(0, 0); });
    };
    const bounds = selector => page.locator(selector).evaluate(element => {
        const r = element.getBoundingClientRect();
        return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
    });
    const fullViewport = async selector => {
        const r = await bounds(selector);
        const v = page.viewportSize();
        assert.ok(Math.abs(r.left) <= 1 && Math.abs(r.top) <= 1 && Math.abs(r.width - v.width) <= 1 &&
            Math.abs(r.height - v.height) <= 1, `${selector} must cover the viewport; got ${JSON.stringify(r)}`);
    };
    const controls44 = async selector => {
        const small = await page.locator(selector).evaluateAll(elements => elements.filter(element => {
            const r = element.getBoundingClientRect();
            return r.width > 0 && r.height > 0 && (r.width < 43.5 || r.height < 43.5);
        }).map(element => ({ label: element.textContent.trim().slice(0, 50),
            width: element.getBoundingClientRect().width, height: element.getBoundingClientRect().height })));
        assert.deepEqual(small, [], `Action targets below 44px: ${JSON.stringify(small)}`);
    };
    const readableContrast = async selector => {
        const controls = page.locator(selector);
        assert.ok(await controls.count() > 0, 'Contrast check must cover at least one control');
        const failures = await controls.evaluateAll(elements => {
            const luminance = color => {
                const channels = color.match(/[\d.]+/g).slice(0, 3).map(value => {
                    const channel = Number(value) / 255;
                    return channel <= .04045 ? channel / 12.92 : ((channel + .055) / 1.055) ** 2.4;
                });
                return channels[0] * .2126 + channels[1] * .7152 + channels[2] * .0722;
            };
            return elements.map(element => {
                const style = getComputedStyle(element);
                const foreground = luminance(style.color), background = luminance(style.backgroundColor);
                return { label: element.textContent.trim(), ratio: (Math.max(foreground, background) + .05) / (Math.min(foreground, background) + .05) };
            }).filter(element => element.ratio < 4.5);
        });
        assert.deepEqual(failures, [], 'Action labels must have readable contrast');
    };
    const cardTitles = () => page.locator('.book-card .book-title').allTextContents();
    const recordCard = title => page.locator('.book-card').filter({ has: page.locator('.book-title', { hasText: title }) }).first();
    const backDetail = async viewport => {
        if (isMobile(viewport)) assert.equal(await page.evaluate(() => mediaCatalogHandleBack()), true);
        else await page.locator('.library-detail-panel .btn-close-panel').click();
        await page.locator('.library-detail-panel').waitFor({ state: 'hidden' });
    };
    const recover = async () => {
        await page.evaluate(async () => {
            app.hideForm(); app.backToLibrary();
            if (app.isLibrarySidebarOpen && app.isMobileTimeline()) app.toggleLibrarySidebar();
            app.libraryQuery = ''; app.libraryLetter = 'all'; app.libraryOwnedOnly = false;
            app.currentMediaTypeFilter = 'all'; app.librarySearchOpen = false;
            await app.render('library');
        });
        await countIs(samples.length);
        await page.evaluate(() => { document.querySelector('.library-content')?.scrollTo(0, 0); scrollTo(0, 0); });
    };
    try {
        await fs.mkdir(path.join(artifacts, 'scratch'), { recursive: true });
        const scratch = path.join(artifacts, 'scratch');
        backend = spawn(process.env.MEDIA_CATALOG_TEST_PYTHON || path.join(root, '.venv', 'Scripts', 'python.exe'),
            ['-u', path.join(__dirname, 'serve_remote_fixture.py')], {
                cwd: root, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, TEMP: scratch, TMP: scratch },
            });
        let diagnostics = '';
        backend.stderr.on('data', chunk => { diagnostics += chunk; });
        const port = await new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('API fixture timeout: ' + diagnostics)), 120000);
            backend.once('error', reject);
            backend.once('exit', code => reject(new Error(`API fixture exited ${code}: ${diagnostics}`)));
            backend.stdout.on('data', chunk => {
                const match = String(chunk).match(/FIXTURE_PORT=(\d+)/);
                if (match) { clearTimeout(timer); resolve(Number(match[1])); }
            });
        });
        api = `http://127.0.0.1:${port}`;
        for (let n = 0; n < 100; n++) {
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
                res.setHeader('Content-Type', file.endsWith('.js') ? 'text/javascript' : file.endsWith('.css') ? 'text/css'
                    : file.endsWith('.svg') ? 'image/svg+xml' : file.endsWith('.png') ? 'image/png' : 'text/html');
                res.end(await fs.readFile(file));
            } catch (_) { res.statusCode = 404; res.end(); }
        });
        await new Promise(resolve => assets.listen(0, '127.0.0.1', resolve));
        ui = `http://127.0.0.1:${assets.address().port}`;
        browserServer = await chromium.launchServer({ headless: true, args: ['--disable-gpu'],
            executablePath: process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe' });
        browser = await chromium.connect(browserServer.wsEndpoint());
        const context = await browser.newContext({ viewport: viewports[1], colorScheme: 'light' });
        await installRemoteSelectionNative(context);
        page = await context.newPage();
        page.setDefaultTimeout(10000);
        page.on('pageerror', error => pageErrors.push(error.message));
        page.on('dialog', dialog => dialog.accept());
        page.on('response', response => { if (response.url().startsWith(api + '/media/'))
            protectedResponses.push({ path: new URL(response.url()).pathname, status: response.status() }); });
        await page.goto(ui);
        await login();
        records = await page.evaluate(async entries => {
            const items = [];
            for (const entry of entries) {
                const response = await catalogClient.fetch('/api/items', { method: 'POST', headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ media_type: 'book', ...entry }) });
                if (!response.ok) throw new Error(`Fixture item rejected: ${response.status} ${await response.text()}`);
                items.push(await response.json());
            }
            return items;
        }, samples);
        await navigate('settings');
        assert.deepEqual(await page.locator('#layout-selector option').evaluateAll(options =>
            options.map(option => [option.value, option.textContent])), skins);
        assert.equal(await page.locator('#connection-toolbar').count(), 1);
        if (!(await page.locator('#settings-category-catalog').isVisible())) await page.locator('#settings-categories-back').click();
        await page.locator('#settings-category-catalog').click();
        assert.equal(await page.locator('#connection-toolbar').isVisible(), true);

        await check('quick-view/customize-persist-reset', async () => {
            await page.setViewportSize({width:1440,height:900});
            await page.locator('#settings-category-appearance').click();
            const layout = page.locator('#layout-selector');
            const options = page.locator('#quick-view-settings');
            const main = options.locator('[data-group=publisher]');
            const first = options.locator('.quick-group').first();
            await layout.selectOption('comfortable-v1');
            await main.locator('summary').click();
            await main.locator('input[value=publisher]').uncheck();
            await main.locator('input[value=genre]').check();
            assert.doesNotMatch(await options.locator('.quick-example').innerText(),/Vega Műhely/);
            assert.match(await options.locator('.quick-example').innerText(),/Stratégia/);
            const publication = options.locator('[data-group=series]');
            await publication.locator('summary').click();
            await publication.locator('input[value=edition]').check();
            const preview = options.locator('.quick-example');
            assert.match(await preview.innerText(),/Kiadás és megjelenés/);
            assert.match(await preview.innerText(),/Gyűjtői kiadás/);
            await publication.locator('input[value=edition]').uncheck();
            assert.doesNotMatch(await preview.innerText(),/Kiadás és megjelenés/);
            await publication.locator('summary').click();
            await main.getByRole('button',{name:/lejjebb/}).click();
            await first.locator('.quick-tools input').check();
            await publication.locator('summary').click();
            const extras = publication.locator('input[value=extras]');
            await extras.uncheck();
            await extras.check();
            assert.ok(await preview.getByText(/Csillagtérkép és kézikönyv/).evaluate(el => {
                const panel = el.closest('aside').getBoundingClientRect();
                const row = el.getBoundingClientRect();
                return row.top >= panel.top && row.bottom <= panel.bottom;
            }));
            const moved = await first.getAttribute('data-group');
            assert.notEqual(moved,'publisher');
            await layout.selectOption('dense-v1');
            assert.equal(await main.locator('input[value=publisher]').isChecked(),true);
            await layout.selectOption('comfortable-v1');
            assert.equal(await first.getAttribute('data-group'),moved);
            await page.reload();
            await login();
            await navigate('library');
            await page.locator('.book-card').filter({hasText:samples[0].title}).first().click();
            await page.locator('.sheet-open').waitFor();
            assert.doesNotMatch(await page.locator('.book-detail-fields').innerText(),/Ismert Kiadó/);
            assert.match(await page.locator('.book-detail-fields').innerText(),/Erdei utak/);
            assert.doesNotMatch(await page.locator('.book-detail-fields').innerText(),/Csillagtérkép|Gyűjtői kiadás/);
            await page.locator('.sheet-open').click();
            await page.locator('.item-sheet').getByText('Ismert Kiadó',{exact:true}).waitFor();
            await page.locator('[data-sheet-close]').click();
            await navigate('settings');
            assert.equal(await first.getAttribute('data-group'),moved);
            await options.locator('[data-quick-reset]').click();
            assert.equal(await first.getAttribute('data-group'),'publisher');
            assert.equal(await main.locator('input[value=publisher]').isChecked(),true);
            assert.equal(await main.locator('input[value=genre]').isChecked(),false);
            await layout.selectOption('dense-v1');
        });

        for (const [skin] of reviewOnly ? [] : skins) {
            await navigate('settings');
            await page.locator('#layout-selector').selectOption(skin);
            await page.waitForFunction(layout => document.body.dataset.layout === layout &&
                document.getElementById('layout-stylesheet').sheet !== null, skin);
            // Verify the legacy persistence key through a real reload and fresh authentication.
            await page.reload();
            await login();
            await check(`${skin}/legacy-persistence`, async () => {
                assert.equal(await page.evaluate(() => localStorage.getItem('libraryLayout')), skin);
                assert.equal(await page.locator('body').getAttribute('data-layout'), skin);
            });
            for (const viewport of viewports) {
                const key = `${skin}/${viewport.width}x${viewport.height}`;
                console.log(`Checking ${key}`);
                await page.setViewportSize(viewport);
                await recover();
                await navigate('library');
                await check(`${key}/library-geometry-and-fields`, async () => {
                    assert.equal(await page.locator('#connection-toolbar').isVisible(), false);
                    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
                    assert.equal(await page.locator('.book-card').evaluateAll(cards => cards.every(card => card.tagName === 'BUTTON')), true);
                    assert.equal(await page.locator('.book-card .collection-marker').count(), samples.length);
                    assert.equal(await page.locator('.not-in-collection').count(), 2);
                    assert.equal(await page.locator('.book-extra-fields').first().isVisible(), skin === 'detailed-v1');
                    if (skin === 'detailed-v1') {
                        const fields = await recordCard(samples[0].title).locator('.book-extra-fields').innerText();
                        for (const value of ['Ismert Kiadó', '978-0-14-032872-1', '368']) assert.ok(fields.includes(value));
                    }
                    if (isMobile(viewport)) {
                        assert.equal(await page.locator('.library-mobile-actions').isVisible(), true);
                        assert.ok((await bounds('.book-card:first-child')).top < 200, 'Compact chrome must put a real item above 200px');
                        await controls44('.library-mobile-actions button, #catalog-menu-toggle, #library-sort, .book-card');
                        await page.locator('.library-content').evaluate(element => { element.scrollTop = element.scrollHeight; });
                        const last = await bounds('.book-card:last-child');
                        const footer = await bounds('.library-mobile-actions');
                        assert.ok(last.bottom <= footer.top + 1, `Last card ${last.bottom} is obscured by footer ${footer.top}`);
                        await page.locator('.library-content').evaluate(element => { element.scrollTop = 0; });
                    } else assert.equal(await page.locator('.library-mobile-actions').isVisible(), false);
                });
                await check(`${key}/long-list-detail-and-sort-direction`, async () => {
                    const header = await bounds('.library-header-banner');
                    const shell = await bounds('#catalog-header');
                    assert.ok(header.top >= shell.bottom - 1 && header.bottom < viewport.height);
                    const scroll = await page.locator('.library-content').evaluate(element => {
                        element.scrollTop = (element.scrollHeight - element.clientHeight) / 2;
                        return { top: element.scrollTop, height: element.scrollHeight, viewport: element.clientHeight };
                    });
                    assert.ok(scroll.top > 0 && scroll.height > scroll.viewport * 1.5, 'Real fixture list must scroll well beyond the viewport');
                    await settle();
                    assert.deepEqual(await bounds('.library-header-banner'), header, 'Sort/action header must stay in place while list scrolls');
                    assert.equal(await page.evaluate(() => scrollY), 0, 'Only the list content should scroll');
                    assert.equal(await page.locator('#catalog-menu-toggle').isVisible(), true);
                    if (isMobile(viewport)) {
                        const footer = await bounds('.library-mobile-actions');
                        assert.ok(footer.top > header.bottom && footer.bottom <= viewport.height + 1);
                    }
                    await page.screenshot({ path: path.join(artifacts, `${skin}-${viewport.width}x${viewport.height}-list-middle.png`) });
                    const titleCompare = (a, b) => a.title.localeCompare(b.title, 'hu', { numeric: true }) || a.id - b.id;
                    const expected = {
                        recent: [...records].sort((a, b) => String(b.date_added).localeCompare(String(a.date_added)) || b.id - a.id),
                        title: [...records].sort(titleCompare),
                        author: [...records].sort((a, b) => String(a.authors || '').localeCompare(String(b.authors || ''), 'hu') || titleCompare(a, b)),
                        year: [...records].sort((a, b) => (b.publication_year || 0) - (a.publication_year || 0) || titleCompare(a, b)),
                    };
                    const control = page.getByRole('combobox', {name:'Rendezés', exact:true});
                    await controls44('#library-sort');
                    const sortControlsFit = async () => {
                        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
                        const box = await bounds('#library-sort');
                        assert.ok(box.left >= 0 && box.right <= viewport.width + 1 && box.top >= 0 && box.bottom <= viewport.height);
                        const label = await control.locator('option:checked').textContent();
                        assert.match(label, /.+ · (A–Z|Z–A|újabb elöl|régebbi elöl|növekvő|csökkenő)$/);
                    };
                    const originalOrder = await page.evaluate(() => app.books.map(item => item.id));
                    for (const sort of ['recent', 'title', 'author', 'year']) {
                        const first = ['title', 'author'].includes(sort) ? 'asc' : 'desc';
                        await control.selectOption(sort + ':' + first);
                        assert.deepEqual(await cardTitles(), expected[sort].map(item => item.title), sort + ' default order');
                        await sortControlsFit();
                        await control.focus();
                        await page.keyboard.press('ArrowDown');
                        assert.equal(await control.inputValue(), sort + (first === 'asc' ? ':desc' : ':asc'));
                        assert.deepEqual(await cardTitles(), [...expected[sort]].reverse().map(item => item.title), sort + ' reversed order with ties');
                        await sortControlsFit();
                        await page.keyboard.press('ArrowUp');
                        assert.deepEqual(await cardTitles(), expected[sort].map(item => item.title), sort + ' restored order');
                    }
                    assert.deepEqual(await page.evaluate(() => app.books.map(item => item.id)), originalOrder, 'Sorting must preserve loaded API order');
                    await control.selectOption('recent:desc');
                    await recordCard(samples[0].title).click();
                    await page.locator('.library-detail-panel.open').waitFor();
                    const detailScroll = await page.locator('.detail-panel-scroll').evaluate(element => {
                        element.scrollTop = (element.scrollHeight - element.clientHeight) / 2;
                        return { top: element.scrollTop, height: element.scrollHeight, viewport: element.clientHeight };
                    });
                    assert.ok(detailScroll.top > 0 && detailScroll.height > detailScroll.viewport * 1.5, 'Real item detail must have long scrollable content');
                    await settle();
                    const actions = await bounds('.detail-panel-actions');
                    assert.ok(actions.top >= 0 && actions.bottom <= viewport.height + 1, 'Quick view footer must stay fully visible while details scroll');
                    assert.equal(await page.locator('.library-detail-panel').getByRole('button', { name: 'Részletek', exact: true }).isVisible(), true);
                    assert.equal(await page.locator('.detail-panel-actions button').count(),1);
                    assert.ok((await bounds('.sheet-open')).width < actions.width * .75);
                    assert.equal(await page.locator('.library-detail-panel [onclick*="deleteBook"], .library-detail-panel [onclick*="startEdit"]').count(),0);
                    const quick = await page.locator('.book-detail-fields').innerText();
                    assert.equal(quick.includes('Oldalszám'),['dense-v1','detailed-v1'].includes(skin));
                    assert.equal(quick.includes('Felvitel dátuma'),['timeline-v1','detailed-v1'].includes(skin));
                    assert.equal(quick.includes('Gyűjtői ritkaság'),skin !== 'comfortable-v1');
                    if (isMobile(viewport)) await fullViewport('.library-detail-panel');
                    else {
                        assert.deepEqual(await bounds('.library-header-banner'), header, 'Desktop header and detail actions must remain visible together');
                        assert.ok((await bounds('.library-detail-panel')).top >= header.bottom - 1);
                    }
                    await page.screenshot({ path: path.join(artifacts, `${skin}-${viewport.width}x${viewport.height}-detail-middle.png`) });
                    await backDetail(viewport);
                });
                await recover();
                if (scrollSortOnly) continue;
                await check(`${key}/filters-and-counts`, async () => {
                    await openFilters(viewport);
                    const panel = await bounds('#catalog-drawer');
                    if (isMobile(viewport)) assert.ok(panel.width < viewport.width - 20, 'Sheet leaves catalog visible');
                    else assert.ok(panel.width >= 279, 'Desktop shared filter column must remain visible');
                    await page.locator('#library-ownership').selectOption('owned');
                    await countIs(samples.length - 2);
                    await page.locator('#library-ownership').selectOption('all');
                    await countIs(samples.length);
                    await page.locator('.alpha-button').getByText('Á', { exact: true }).click();
                    await countIs(2);
                    assert.deepEqual((await cardTitles()).sort(), [samples[0].title, samples[1].title].sort());
                    await openFilters(viewport);
                    await page.locator('.alpha-button').getByText('Összes', { exact: true }).click();
                    await countIs(samples.length);
                    await openFilters(viewport);
                    await page.locator('.media-filter-button[onclick="app.filterByMediaType(\'game\')"]').click();
                    await countIs(1);
                    assert.deepEqual(await cardTitles(), [samples[7].title]);
                    await reset(viewport);
                    await openFilters(viewport);
                    await controls44('#library-sidebar button, .library-owned-filter');
                    await closeFilters(viewport);
                });
                await recover();
                await check(`${key}/search-sort-and-live-switch`, async () => {
                    const searchButton = page.locator(isMobile(viewport) ? '.library-mobile-actions' : '.library-header-actions')
                        .getByRole('button', { name: 'Keresés', exact: true });
                    await searchButton.click();
                    assert.equal(await page.locator('#library-search').evaluate(input => input === document.activeElement), true);
                    await page.locator('#library-search').fill('arvizturo ori');
                    await countIs(1);
                    assert.deepEqual(await cardTitles(), [samples[0].title]);
                    await page.locator('#library-search').fill('arvizturo missingword');
                    await countIs(0);
                    assert.equal(await page.getByRole('heading', { name: 'Nincs találat' }).isVisible(), true);
                    await page.locator('#library-search').fill('978 0 14 032872 1');
                    await countIs(1);
                    await navigate('settings');
                    const nextSkin = skins[(skins.findIndex(([id]) => id === skin) + 1) % skins.length][0];
                    await page.locator('#layout-selector').selectOption(nextSkin);
                    await navigate('library');
                    await countIs(1);
                    assert.equal(await page.locator('#library-search').inputValue(), '978 0 14 032872 1');
                    await navigate('settings');
                    await page.locator('#layout-selector').selectOption(skin);
                    await navigate('library');
                    await page.locator('#library-search').fill('');
                    await countIs(samples.length);
                });
                await recover();
                await check(`${key}/keyboard-detail-and-protected-covers`, async () => {
                    const card = recordCard(samples[0].title);
                    await card.scrollIntoViewIfNeeded();
                    await page.waitForFunction(title => [...document.querySelectorAll('.book-card')].find(card =>
                        card.querySelector('.book-title')?.textContent === title)?.querySelector('img[data-catalog-media]')?.dataset.mediaReady === 'true', samples[0].title);
                    await card.focus();
                    await page.keyboard.press('Enter');
                    await page.locator('.library-detail-panel.open').waitFor();
                    if (isMobile(viewport)) await fullViewport('.library-detail-panel');
                    else {
                        const r = await bounds('.library-detail-panel');
                        assert.ok(r.width > 0 && r.width < viewport.width && r.right <= viewport.width + 1);
                        assert.equal(await page.locator('.library-detail-panel').evaluate(el => getComputedStyle(el).position), 'relative');
                    }
                    await page.waitForFunction(() => document.querySelector('.library-detail-panel.open img[data-catalog-media]')?.dataset.mediaReady === 'true');
                    await controls44('.library-detail-panel button');
                    await backDetail(viewport);
                    await recordCard(samples[1].title).scrollIntoViewIfNeeded();
                    await page.waitForFunction(title => [...document.querySelectorAll('.book-card')].find(card =>
                        card.querySelector('.book-title')?.textContent === title)?.querySelector('img')?.alt === 'Cover unavailable', samples[1].title);
                    assert.equal(await page.evaluate(() => catalogClient.state), 'ready');
                    assert.equal(await page.evaluate(() => catalogClient.fetch('/api/auth/session').then(response => response.status)), 200);
                });
                await recover();
                await check(`${key}/entry-and-edit-back`, async () => {
                    const add = page.locator(isMobile(viewport) ? '.library-mobile-actions' : '.library-header-actions')
                        .getByRole('button', { name: 'Felvitel', exact: true });
                    await add.click();
                    await page.getByRole('dialog', { name: 'Új elem felvitele' }).waitFor();
                    await controls44('.library-entry-sheet button');
                    await page.getByRole('button', { name: /Fotóval felvitel/ }).click();
                    await page.locator('.photo-intake').waitFor();
                    assert.equal(await page.evaluate(() => app.photoIntake.active), true);
                    assert.equal(await page.evaluate(() => mediaCatalogHandleBack()), true);
                    assert.equal(await page.locator('#book-form-container').isVisible(), false);
                    await add.click();
                    await page.getByRole('button', { name: /Kézi felvitel/ }).click();
                    await page.locator('.media-type-options').waitFor();
                    await controls44('#book-form-container button');
                    assert.equal(await page.evaluate(() => mediaCatalogHandleBack()), true);
                    await recordCard(samples[0].title).click();
                    await page.locator('.library-detail-panel.open').waitFor();
                    await page.locator('.sheet-open').click();
                    await page.locator('.sheet-edit').click();
                    await page.locator('#edit-item-form').waitFor();
                    if (isMobile(viewport)) await fullViewport('#book-form-container');
                    await page.locator('#edit-item-form input[name="title"]').fill('Unsaved fixture change');
                    await controls44('#book-form-container button:not([disabled]), #book-form-container input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"]):not([disabled]), #book-form-container select:not([disabled]), #book-form-container textarea:not([disabled])');
                    if (viewport.height === 390) {
                        const actions = await bounds('#book-form-container .form-actions');
                        assert.ok(actions.top >= 0 && actions.bottom <= viewport.height + 1, 'Short landscape must retain save/cancel controls');
                        await page.screenshot({ path: path.join(artifacts, `${skin}-landscape-edit.png`) });
                    }
                    assert.equal(await page.evaluate(() => {
                        const original = window.confirm; window.confirm = () => false;
                        try { return mediaCatalogHandleBack() && document.getElementById('book-form-container').classList.contains('active'); }
                        finally { window.confirm = original; }
                    }), true);
                    assert.equal(await page.evaluate(() => mediaCatalogHandleBack()), true);
                    assert.equal(await page.locator('#book-form-container').isVisible(), false);
                    const persisted = await page.evaluate(id => catalogClient.fetch(`/api/items/${id}`).then(response => response.json()), records[0].id);
                    assert.equal(persisted.title, samples[0].title, 'Discard must not write the unsaved title');
                    await backDetail(viewport);
                });
                await recover();
                await page.emulateMedia({ colorScheme: 'light' });
                await settle();
                await page.screenshot({ path: path.join(artifacts, `${skin}-${viewport.width}x${viewport.height}-light.png`) });
                if (viewport.width === 390 || viewport.width === 1440) {
                    await page.emulateMedia({ colorScheme: 'dark' });
                    await settle();
                    await page.screenshot({ path: path.join(artifacts, `${skin}-${viewport.width}x${viewport.height}-dark.png`) });
                    await page.emulateMedia({ colorScheme: 'light' });
                }
            }
        }
        // Review regressions use the real connection UI and API. State changes
        // below exercise outage presentation without requiring a physical phone;
        // retry still performs the actual server/session reconnect.
        await page.setViewportSize(viewports[1]);
        await recover();
        for (const [skin] of scrollSortOnly ? [] : skins) {
            console.log(`Checking review regressions for ${skin}`);
            await navigate('settings');
            await page.locator('#layout-selector').selectOption(skin);
            await navigate('library');
            await recover();
            const add = page.locator('.library-mobile-actions').getByRole('button', { name: 'Felvitel', exact: true });
            const cleanModalState = async () => {
                assert.equal(await page.locator('.modal-overlay').count(), 0, 'No orphan backdrop may intercept the library');
                assert.equal(await page.locator('#book-form-container').isVisible(), false);
                assert.equal(await page.locator('#catalog-header').evaluate(element => element.inert), false);
                assert.equal(await page.locator('#connection-panel').evaluate(element => element.inert), false);
                assert.equal(await page.locator('.library-content').evaluate(element => element.inert), false);
            };
            await check(`${skin}/modal-tab-isolation-and-same-page-cleanup`, async () => {
                await add.click();
                const dialog = page.getByRole('dialog', { name: 'Új elem felvitele' });
                await dialog.getByRole('button', { name: 'Bezárás', exact: true }).focus();
                await page.keyboard.press('Shift+Tab');
                assert.equal(await dialog.getByRole('button', { name: 'Kézi felvitel', exact: true })
                    .evaluate(element => element === document.activeElement), true);
                await page.keyboard.press('Tab');
                assert.equal(await dialog.getByRole('button', { name: 'Bezárás', exact: true })
                    .evaluate(element => element === document.activeElement), true);
                assert.equal(await page.locator('.library-content').evaluate(element => element.inert), true);
                await page.evaluate(() => app.render('library'));
                await countIs(samples.length);
                await cleanModalState();
                await navigate('settings');
                await navigate('library');
            });
            await recover();
            await check(`${skin}/manual-draft-same-page-confirmation`, async () => {
                await add.click();
                await page.getByRole('button', { name: 'Kézi felvitel', exact: true }).click();
                await page.locator('[onclick="app.selectMediaType(\'game\')"]').click();
                await page.locator('#item-form input[name="title"]').fill('Unsaved regression draft');
                await page.evaluate(async () => {
                    const original = window.confirm; window.confirm = () => false;
                    try { await app.render('library'); } finally { window.confirm = original; }
                });
                assert.equal(await page.locator('#item-form input[name="title"]').inputValue(), 'Unsaved regression draft');
                assert.equal(await page.locator('.modal-overlay').count(), 1);
                await page.evaluate(async () => {
                    const original = window.confirm; window.confirm = () => true;
                    try { await app.render('library'); } finally { window.confirm = original; }
                });
                await countIs(samples.length);
                await cleanModalState();
            });
            await recover();
            await check(`${skin}/dark-book-search-controls`, async () => {
                try {
                    await add.click();
                    await page.getByRole('button', { name: 'Kézi felvitel', exact: true }).click();
                    await page.locator('[onclick="app.selectMediaType(\'book\')"]').click();
                    await page.locator('.book-search-container').waitFor();
                    await page.emulateMedia({ colorScheme: 'dark' });
                    await settle();
                    await readableContrast('.book-search-container .accordion-toggle, .book-search-container .btn-primary:not([disabled])');
                } finally {
                    await page.emulateMedia({ colorScheme: 'light' });
                    await page.evaluate(() => app.hideForm());
                }
                await cleanModalState();
            });
            await recover();
            await check(`${skin}/entry-outage-recovery-and-real-retry`, async () => {
                await add.click();
                await page.evaluate(() => catalogClient.setState('unavailable', 'Fixture connection outage'));
                await page.locator('#connection-panel').waitFor({ state: 'visible' });
                assert.equal(await page.locator('#connection-panel').evaluate(element => element.inert), false);
                assert.equal(await page.locator('#connection-retry').evaluate(element => Boolean(element.closest('[inert]'))), false);
                assert.equal(await page.locator('.modal-overlay').isVisible(), false);
                await page.locator('#owner-password').fill('Recovery input remains interactive');
                assert.equal(await page.locator('#owner-password').inputValue(), 'Recovery input remains interactive');
                await page.locator('#connection-retry').click();
                await page.waitForFunction(() => window.catalogClient?.state === 'ready' && !document.getElementById('connection-submit').disabled);
                await countIs(samples.length);
                await cleanModalState();
                await navigate('settings');
                await navigate('library');
            });
            await recover();
            await check(`${skin}/photo-outage-resume-and-real-retry`, async () => {
                await add.click();
                await page.getByRole('button', { name: 'Fotóval felvitel', exact: true }).click();
                await page.locator('.photo-intake input[name="title"]').fill('Preserved photo draft');
                await page.evaluate(() => catalogClient.setState('unavailable', 'Fixture photo outage'));
                await page.locator('#connection-panel').waitFor({ state: 'visible' });
                assert.equal(await page.evaluate(() => app.photoIntake.active), true);
                assert.equal(await page.locator('#connection-panel').evaluate(element => element.inert), false);
                assert.equal(await page.locator('.modal-overlay').isVisible(), false);
                // The same connection epoch can resume without discarding a
                // pending photo draft or the modal's keyboard isolation.
                await page.evaluate(() => { catalogClient.setState('ready', 'Fixture connection resumed'); app.handleRouteChange(); });
                await page.locator('.photo-intake').waitFor({ state: 'visible' });
                assert.equal(await page.locator('.photo-intake input[name="title"]').inputValue(), 'Preserved photo draft');
                assert.equal(await page.locator('.library-content').evaluate(element => element.inert), true);
                assert.equal(await page.locator('.modal-overlay').isVisible(), true);
                try {
                    await page.emulateMedia({ colorScheme: 'dark' });
                    const fading = await page.locator('.photo-intake .btn-primary:not([disabled])').evaluateAll(
                        buttons => buttons.some(button => getComputedStyle(button).transitionProperty
                            .split(',').some(property => ['all', 'color', 'background', 'background-color'].includes(property.trim())))
                    );
                    assert.equal(fading, false, 'Palette changes must keep action text and background in sync');
                    await readableContrast('.photo-intake .btn-primary:not([disabled])');
                } finally { await page.emulateMedia({ colorScheme: 'light' }); }
                await page.locator('.photo-intake .modal-header-actions button').focus();
                for (let n = 0; n < 8; n++) {
                    await page.keyboard.press(n % 2 ? 'Tab' : 'Shift+Tab');
                    assert.equal(await page.evaluate(() => Boolean(document.activeElement.closest('#book-form-container'))), true);
                }
                // An actual retry supersedes the old generation. Its normal
                // photo cancellation must also release every guard/backdrop.
                await page.evaluate(() => catalogClient.setState('unavailable', 'Fixture photo reconnect'));
                await page.locator('#connection-retry').click();
                await page.waitForFunction(() => window.catalogClient?.state === 'ready' && !document.getElementById('connection-submit').disabled);
                await countIs(samples.length);
                await cleanModalState();
            });
            await recover();
            await check(`${skin}/stale-library-load-keeps-settings-interactive`, async () => {
                let release;
                const gate = new Promise(resolve => { release = resolve; });
                const started = page.waitForRequest(api + '/api/items');
                const routeHandler = async route => { await gate; await route.continue(); };
                await page.route(api + '/api/items', routeHandler);
                try {
                    await page.evaluate(() => {
                        app.isLibrarySidebarOpen = true;
                        window.__delayedSkinRender = app.render('library');
                    });
                    await started;
                    await page.evaluate(() => app.render('settings'));
                    release();
                    await page.evaluate(() => window.__delayedSkinRender);
                    assert.equal(await page.evaluate(() => app.currentPage), 'settings');
                    assert.equal(await page.evaluate(() => document.body.classList.contains('catalog-panel-open')), false);
                    assert.equal(await page.locator('#catalog-header').evaluate(element => element.inert), false);
                    assert.equal(await page.locator('#catalog-header').isVisible(), true);
                    assert.equal(await page.locator('#settings-panel').isVisible(), true);
                    await navigate('library');
                } finally {
                    release();
                    await page.unroute(api + '/api/items', routeHandler);
                    await page.evaluate(() => { delete window.__delayedSkinRender; app.isLibrarySidebarOpen = false; app.syncLibraryPanels(); });
                }
            });
            await recover();
        }
        if (reviewOnly) {
            // Focused review skips the matrix's scrolling/search cases. Bring
            // the two old fixture rows into view so their real protected media
            // requests are exercised instead of depending on an earlier matrix.
            for (const cover of ['fixture.png', 'missing.png']) {
                const pathname = '/media/covers/' + cover;
                if (protectedResponses.some(response => response.path === pathname)) continue;
                const received = page.waitForResponse(response => new URL(response.url()).pathname === pathname);
                const image = page.locator(`[data-catalog-media="covers/${cover}"]`).first();
                await image.scrollIntoViewIfNeeded();
                await image.evaluate(element => catalogClient.loadImage(element, true));
                await received;
            }
        }
        await check('real-protected-media-status', async () => {
            assert.ok(protectedResponses.some(response => response.path === '/media/covers/fixture.png' && response.status === 200));
            assert.ok(protectedResponses.some(response => response.path === '/media/covers/missing.png' && response.status === 404));
        });
        await check('uncaught-browser-errors', async () => assert.deepEqual(pageErrors, []));
        const resultFile = reviewOnly ? 'review-results.json' : scrollSortOnly ? 'scroll-sort-results.json' : 'results.json';
        await fs.writeFile(path.join(artifacts, resultFile), JSON.stringify({ cases: reviewOnly ? 4 : 16, results, failures, protectedResponses, pageErrors }, null, 2));
        if (failures.length) throw new Error(`${failures.length} skin regression checks failed; see artifacts/skins-e2e/${resultFile}`);
        console.log(`PASS: ${reviewOnly ? '4 review skin' : '16 viewport/skin'} cases, ${results.length} integrated checks; ${scrollSortOnly ? 'real API, long-list/detail scrolling, both sort directions, protected covers and geometry' : 'real API, filters/search/sorting, persistence, entry/edit/back, protected covers and geometry'}.`);
    } finally {
        if (backend) backend.kill();
        await page?.unrouteAll({ behavior: 'ignoreErrors' });
        // This harness owns the server and its browser process. A cancelled
        // route.fetch can otherwise hold graceful context shutdown open.
        const ownedBrowser=browserServer?.process();
        const closing=Promise.allSettled([browserServer?.kill(),browser?.close()]);
        await Promise.race([closing,new Promise(resolve=>setTimeout(resolve,3000))]);
        if(ownedBrowser && ownedBrowser.exitCode===null && ownedBrowser.signalCode===null) {
            if(process.platform==='win32')spawnSync('taskkill.exe',['/PID',String(ownedBrowser.pid),'/T','/F'],{windowsHide:true,stdio:'ignore',timeout:10000});
            else ownedBrowser.kill('SIGKILL');
            for(let count=0;count<150 && ownedBrowser.exitCode===null && ownedBrowser.signalCode===null;count++)await new Promise(resolve=>setTimeout(resolve,100));
            assert.ok(ownedBrowser.exitCode!==null || ownedBrowser.signalCode!==null,'Owned headless browser must stop');
        }
        if (assets) { assets.closeAllConnections(); await new Promise(resolve => assets.close(resolve)); }
    }
})().then(() => {
    // Owned browser, backend and HTTP server have been closed above. Dispose
    // retained Playwright protocol handles after flushing the completed result.
    process.stdout.write('', () => process.exit(0));
}).catch(error => {
    console.error(error);
    process.stderr.write('', () => process.exit(1));
});
