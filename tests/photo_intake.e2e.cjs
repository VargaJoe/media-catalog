// Disposable real authenticated backend. External metadata lookup is explicitly
// fixed; actual photo pixels, visual algorithm, atomic save, receipts and reads
// are real. Native acquisition and remote-catalog selection are browser boundaries:
// recognize returns required exported Android ML Kit output, never browser OCR.
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');
const { chromium } = require('playwright');
const { installRemoteSelectionNative } = require('./native_remote_selection_fixture.cjs');
const { recognitionISBNs } = require('../static/photo-intake.js');
const root = path.resolve(__dirname, '..');
const artifacts = path.join(root, 'artifacts/photo-e2e');
const photoDir = path.join(root, 'artifacts/photo-fixtures/android');
const outputFile = path.join(artifacts, 'results.json');
const nativeFiles = ['mora-2019.jpg', 'mora-2016.jpg', 'mora-2016-back.jpg', 'synthetic-isbn-2019.jpg', 'synthetic-hungarian-text.jpg'];

async function nativeExports() {
    try {
        const data = JSON.parse(await fs.readFile(path.join(root, 'artifacts/photo-fixtures/native-recognition.json'), 'utf8'));
        const entries = new Map();
        function visit(node, hint = '') {
            if (!node || typeof node !== 'object') return;
            const name = String(node.fixture || node.file || node.filename || node.name || hint);
            if (typeof node.text === 'string' && (node.engine || node.lines || node.barcodes)) {
                const file = nativeFiles.find(file => name.includes(file) || hint.includes(file));
                if (file) entries.set(file, node);
            }
            for (const [key, value] of Object.entries(node)) if (value && typeof value === 'object') visit(value, name.includes('.jpg') ? name : key);
        }
        visit(data);
        for (const file of nativeFiles) if (!entries.has(file)) throw new Error('Native recognition export is missing fixture ' + file);
        return entries;
    } catch (error) {
        if (error.code === 'ENOENT') throw new Error('Export Android ML Kit fixture recognition before this photo E2E; no OCR payload is substituted.');
        throw error;
    }
}

(async () => {
    let backend, assets, browser, browserServer, page, touch;
    const errors = [], results = { metadata_lookup: 'explicit fixed public-edition fixtures', cover_download: process.env.PHOTO_E2E_OFFLINE_COVERS === '1' ? 'fixture pixels at HTTPS download boundary' : 'real public HTTPS', checks: [] };
    const mark = value => { results.checks.push(value); console.log('PASS: ' + value); };
    try {
        await fs.mkdir(artifacts, { recursive: true });
        const recognition = await nativeExports();
        results.native_recognition = `actual exported ML Kit output for ${recognition.size} photos; browser acquisition boundary injected`;
        results.synthetic_fixtures = ['synthetic-isbn-2019.jpg: generated test barcode, actual Android EAN_13 recognition; not a physical book photo', 'synthetic-hungarian-text.jpg: generated Hungarian text card, actual Android OCR; not a physical book photo'];
        const fixturePhotos = {};
        for (const file of nativeFiles) fixturePhotos[file] = {
            base64: (await fs.readFile(path.join(photoDir, file))).toString('base64'),
            recognition: recognition.get(file)
        };
        backend = spawn(process.env.MEDIA_CATALOG_TEST_PYTHON || path.join(root, '.venv/Scripts/python.exe'),
            ['-B', '-u', path.join(__dirname, 'serve_photo_fixture.py')], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
        let diagnostics = '';
        backend.stderr.on('data', data => { diagnostics = (diagnostics + data).slice(-6000); });
        const port = await new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('Photo API startup timeout: ' + diagnostics)), 30000);
            backend.once('error', error => { clearTimeout(timer); reject(error); });
            backend.once('exit', code => { clearTimeout(timer); reject(new Error(`Photo API exited ${code}: ${diagnostics}`)); });
            backend.stdout.on('data', data => { const match = String(data).match(/FIXTURE_PORT=(\d+)/); if (match) { clearTimeout(timer); resolve(Number(match[1])); } });
        });
        const api = `http://127.0.0.1:${port}`;
        for (let n = 0; n < 50; n++) { try { if ((await fetch(api + '/api/server-info')).ok) break; } catch (_) {} await new Promise(resolve => setTimeout(resolve, 100)); }
        const login = await fetch(api + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'e2e-photo-password', client: 'native' }) });
        assert.ok(login.ok);
        const token = (await login.json()).token;
        async function read(route) {
            const response = await fetch(api + route, { headers: { Authorization: `Bearer ${token}` } });
            assert.ok(response.ok, `Read ${route}: ${response.status}`);
            return response.json();
        }
        assets = http.createServer(async (request, response) => {
            try {
                const pathname = new URL(request.url, 'http://localhost').pathname;
                if (pathname === '/static/client-config.js') { response.setHeader('Content-Type', 'text/javascript'); return response.end('window.MEDIA_CATALOG_CLIENT={native:true,platform:"android"};'); }
                const relative = pathname === '/' ? 'static/index.html' : pathname.startsWith('/layouts/') ? 'static' + pathname : pathname.slice(1);
                const file = path.resolve(root, relative);
                if (!file.startsWith(path.join(root, 'static') + path.sep)) { response.statusCode = 404; return response.end(); }
                response.setHeader('Content-Type', file.endsWith('.js') ? 'text/javascript' : file.endsWith('.css') ? 'text/css' : file.endsWith('.svg') ? 'image/svg+xml' : file.endsWith('.png') ? 'image/png' : file.endsWith('.ico') ? 'image/x-icon' : 'text/html');
                response.end(await fs.readFile(file));
            } catch (_) { response.statusCode = 404; response.end(); }
        });
        await new Promise(resolve => assets.listen(0, '127.0.0.1', resolve));
        const ui = `http://127.0.0.1:${assets.address().port}`;
        browserServer = await chromium.launchServer({ headless: true, executablePath: process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe' });
        browser = await chromium.connect(browserServer.wsEndpoint());
        const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, hasTouch: true, isMobile: true });
        await context.addInitScript(({ fixturePhotos }) => {
            window.__photoCase = { file: 'mora-2019.jpg' };
            window.Capacitor = {
                ...window.Capacitor,
                nativePromise: async (plugin, method, options) => {
                    if (plugin !== 'PhotoInput') throw new Error('Unexpected native plugin');
                    const choice = { ...window.__photoCase };
                    if (method === 'getPhoto') {
                        if (choice.photoDelay) await new Promise(resolve => setTimeout(resolve, choice.photoDelay));
                        if (choice.error) throw Object.assign(new Error('Injected native acquisition fault'), { code: choice.error });
                        const capture = fixturePhotos[choice.file];
                        return { base64: capture.base64, format: 'jpeg', width: capture.recognition.width || 1000, height: capture.recognition.height || 1500 };
                    }
                    if (method === 'recognize') {
                        if (choice.recognitionDelay) await new Promise(resolve => setTimeout(resolve, choice.recognitionDelay));
                        return fixturePhotos[choice.file].recognition;
                    }
                    throw new Error('Unexpected native method');
                }
            };
        }, { fixturePhotos });
        await installRemoteSelectionNative(context);
        page = await context.newPage();
        page.setDefaultTimeout(20000);
        page.on('pageerror', error => errors.push(error.message));
        page.on('dialog', dialog => dialog.accept());
        const saves = [];
        let loss = '', blockReceipts = false, insertRace = false, racedExisting = null;
        await page.route(api + '/api/book-photo/save', async route => {
            const request = route.request();
            const body = request.postDataBuffer().toString('utf8');
            const payload = body.match(/name="payload"\r\n\r\n([^\r]+)\r\n/);
            assert.ok(payload, 'Multipart save contains a JSON payload');
            saves.push({ id: request.headers()['idempotency-key'], payload: JSON.parse(payload[1]) });
            if (insertRace) {
                insertRace = false;
                const raced = await fetch(api + '/api/items', { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(saves.at(-1).payload.item) });
                assert.ok(raced.ok);
                racedExisting = await raced.json();
            }
            const response = await route.fetch();
            if (loss) { if (loss === 'restart') blockReceipts = true; loss = ''; await route.abort('failed'); }
            else await route.fulfill({ response });
        });
        await page.route(api + '/api/book-photo/saves/**', route => blockReceipts ? route.abort('connectionrefused') : route.continue());
        async function ready() {
            await page.waitForFunction(() => ['disconnected','authentication','ready'].includes(window.catalogClient?.state) && !document.getElementById('connection-submit').disabled);
            if (await page.locator('#server-url').isVisible() && await page.locator('#server-url').isEnabled()) await page.locator('#server-url').fill(api);
            if ((await page.evaluate(() => catalogClient.state)) !== 'ready') {
                if (!(await page.locator('#owner-password').isVisible())) await page.locator('#connection-submit').click();
                await page.locator('#owner-password').waitFor({ state: 'visible' });
                await page.locator('#owner-password').fill('e2e-photo-password');
                await page.locator('#connection-submit').click();
                await page.waitForFunction(() => window.catalogClient?.state === 'ready');
            }
            // The empty library container exists before its catalog reads finish.
            // Await the real render promise so a cold-reload viewBook cannot race loadBooks.
            await page.evaluate(() => app.render('library'));
        }
        async function openPhoto(file = 'mora-2019.jpg', extra = {}) {
            await page.evaluate(value => { window.__photoCase = value; app.backToLibrary(); }, { file, ...extra });
            await page.getByRole('button', { name: 'Felvitel', exact: true }).click();
            await page.getByRole('button', { name: 'Fotóval felvitel', exact: true }).click();
            await page.waitForFunction(() => app.photoIntake.source === 'openlibrary');
            await page.locator('[data-action="camera"]').click();
            if (!extra.photoDelay && !extra.recognitionDelay) await page.waitForFunction(() => !app.photoIntake.busy);
        }
        async function fillCore(isbn = '', title = 'A kis herceg') {
            await page.locator('.photo-review-form [name="title"]').fill(title);
            await page.locator('.photo-review-form [name="authors"]').fill('Antoine de Saint-Exupéry');
            await page.locator('.photo-review-form [name="isbn"]').fill(isbn);
        }
        async function search(mode, index) {
            await page.locator('[name="mode"]').selectOption(mode);
            // Real provider throttling is retained, even for the fixed lookup.
            await page.waitForTimeout(1100);
            await page.locator('[data-action="search"]').click();
            await page.waitForFunction(() => !app.photoIntake.busy && app.photoIntake.results.length > 0, null, { timeout: 70000 });
            await page.locator(`.photo-results [data-candidate="${index}"]`).click();
        }
        async function review(coverChoice = 'none') {
            await page.locator('[name="edition_status"][value="unverified"]').check();
            await page.locator(`[name="cover_choice"][value="${coverChoice}"]`).check();
            await page.locator('[name="reviewed"]').check();
        }
        async function submit({ allow = true, double = false } = {}) {
            const before = saves.length;
            await page.evaluate(double => { const flow = app.photoIntake; flow.save(); if (double) flow.save(); }, double);
            await page.waitForFunction(() => !app.photoIntake.active || (!app.photoIntake.busy && app.photoIntake.duplicates.length > 0) || (!app.photoIntake.busy && app.photoIntake.pending), null, { timeout: 70000 });
            if ((await page.evaluate(() => app.photoIntake.active && app.photoIntake.duplicates.length > 0)) && allow) {
                await page.locator('[data-action="allow-duplicate"]').click();
                await page.locator('[name="reviewed"]').check();
                await page.evaluate(() => app.photoIntake.save());
                await page.waitForFunction(() => !app.photoIntake.active || (!app.photoIntake.busy && app.photoIntake.pending), null, { timeout: 70000 });
            }
            return saves.slice(before);
        }
        async function assertSave(saved, coverChoice, nativeFile = null) {
            assert.equal(saved.length, 1, 'Exactly one atomic POST');
            const receipt = await read('/api/book-photo/saves/' + saved[0].id);
            const item = await read('/api/items/' + receipt.item_id);
            assert.equal(item.title, saved[0].payload.item.title);
            assert.equal(item.isbn, saved[0].payload.item.isbn);
            assert.equal(item.publisher, saved[0].payload.item.publisher);
            assert.equal(item.publication_year, saved[0].payload.item.publication_year);
            assert.equal(item.pages, saved[0].payload.item.pages);
            assert.deepEqual(receipt.provenance, saved[0].payload.provenance);
            if (nativeFile && recognition.has(nativeFile)) {
                const originalCapture = recognition.get(nativeFile);
                assert.equal(receipt.provenance.recognition.engine, originalCapture.engine || 'mlkit-latin-bundled');
                assert.equal(receipt.provenance.recognition.raw_text, String(originalCapture.text || '').slice(0, 20000));
                assert.deepEqual(receipt.provenance.recognition.isbns, recognitionISBNs(originalCapture).slice(0, 16));
            }
            const people = await read('/api/items/' + receipt.item_id + '/people');
            assert.equal(people.length, 1);
            assert.equal(people[0].role_type, 'author');
            assert.equal((await read('/api/people/' + people[0].person_id)).name, 'Antoine de Saint-Exupéry');
            for (const field of ['owner', 'condition', 'acquisition_date', 'acquisition_source', 'acquisition_price', 'rating', 'location', 'width_mm', 'height_mm', 'thickness_mm', 'weight_g']) assert.ok(item[field] == null, `Protected/unobserved ${field} stays unset`);
            if (coverChoice === 'none') assert.ok(!item.covers);
            else {
                const covers = JSON.parse(item.covers); assert.equal(covers.length, 1);
                const response = await fetch(api + '/media/' + covers[0], { headers: { Authorization: `Bearer ${token}` } });
                assert.ok(response.ok); assert.ok((await response.arrayBuffer()).byteLength > 1000);
            }
            return receipt;
        }
        await page.goto(ui);
        await page.screenshot({ path: path.join(artifacts, 'connection-logo.png'), fullPage: true });
        await ready();
        await page.screenshot({ path: path.join(artifacts, 'desktop-navbar.png'), fullPage: true });

        // Native touch input must move the actual modal. Locator actions can
        // scroll invisible controls into view and conceal a broken touch scroller.
        touch = await context.newCDPSession(page);
        async function touchReveal(selector) {
            for (let attempt=0;attempt<16;attempt++) {
                const bounds=await page.locator(selector).boundingBox();
                const area=await page.locator('.photo-scroll').boundingBox();
                const top=Math.max(area.y,0)+12,bottom=Math.min(area.y+area.height,page.viewportSize().height)-12;
                if(bounds && bounds.y>=top && bounds.y+bounds.height<=bottom) return bounds;
                const x=Math.min(area.x+area.width-12,page.viewportSize().width-12);
                const from=bounds?.y<top?top+42:bottom-24,to=bounds?.y<top?bottom-24:top+42;
                await touch.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x,y:from,id:1}]});
                for(let step=1;step<=12;step++) {
                    const progress=1-Math.pow(1-step/12,3);
                    await touch.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{x,y:from+(to-from)*progress,id:1}]});
                    await page.waitForTimeout(25);
                }
                await page.waitForTimeout(120); // finger rests before release; no kinetic overshoot
                await touch.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
                await page.waitForTimeout(180);
            }
            const diagnostic=await page.evaluate(()=>[...document.querySelectorAll('#book-form-container,.photo-intake,.photo-scroll,.photo-review-form')].map(el=>({class:el.className,height:el.clientHeight,content:el.scrollHeight,scroll:el.scrollTop,overflow:getComputedStyle(el).overflowY})));
            throw Error('Real touch swipes could not reveal '+selector+': '+JSON.stringify(diagnostic));
        }
        async function touchControl(selector) {
            const box=selector.startsWith('.modal-header-actions')?await page.locator(selector).boundingBox():await touchReveal(selector);
            assert.ok(box && box.y>=0 && box.y+box.height<=page.viewportSize().height,'Touch control is inside the visible viewport');
            assert.ok(await page.locator(selector).evaluate((el,p)=>el.contains(document.elementFromPoint(p.x,p.y)),{x:box.x+box.width/2,y:box.y+box.height/2}),'Touch hits the visible control: '+selector);
            await page.touchscreen.tap(box.x+box.width/2,box.y+box.height/2);
        }
        await page.setViewportSize({width:390,height:844});
        const touchSaveStart=saves.length;
        for(const layout of ['dense-v1','comfortable-v1','detailed-v1','timeline-v1']) {
            await page.evaluate(value=>layoutManager.loadLayout(value),layout);
            await page.waitForFunction(value=>document.body.dataset.layout===value && !!document.querySelector('#layout-stylesheet').sheet,layout, {timeout:10000});
            await openPhoto('synthetic-hungarian-text.jpg');
            await touchControl('.photo-review-form [name="title"]');
            assert.equal(await page.locator('.photo-review-form [name="title"]').evaluate(el=>document.activeElement===el),true);
            await page.keyboard.press('ControlOrMeta+A');await page.keyboard.insertText('Touch scroll fixture — '+layout);
            assert.equal(await page.locator('.photo-review-form [name="title"]').inputValue(),'Touch scroll fixture — '+layout);
            await touchControl('.photo-review-form [name="authors"]');
            await page.keyboard.press('ControlOrMeta+A');await page.keyboard.insertText('Generated touch tester');
            await touchControl('.photo-review-form [name="isbn"]');
            await page.keyboard.press('ControlOrMeta+A');await page.keyboard.press('Backspace');
            await touchControl('[data-action="manual"]');
            await touchControl('[name="edition_status"][value="unverified"]');
            await touchControl('[name="cover_choice"][value="none"]');
            await touchControl('[name="reviewed"]');
            const saveBox=await touchReveal('[data-action="save"]');
            assert.ok(await page.locator('[name="reviewed"]').isChecked());
            assert.equal(await page.evaluate(()=>app.photoIntake.editionStatus),'unverified');
            assert.equal(await page.evaluate(()=>app.photoIntake.coverChoice),'none');
            if(layout==='timeline-v1') {
                await page.screenshot({path:path.join(artifacts,'mobile-touch-review-save.png'),fullPage:false});
                await page.touchscreen.tap(saveBox.x+saveBox.width/2,saveBox.y+saveBox.height/2);
                await page.waitForFunction(()=>!app.photoIntake.active);
            } else await touchControl('.modal-header-actions [data-action="cancel"]');
        }
        assert.equal(saves.length,touchSaveStart+1,'Touch review submits exactly one real save');
        const touchReceipt=await read('/api/book-photo/saves/'+saves.at(-1).id);
        assert.equal((await read('/api/items/'+touchReceipt.item_id)).title,'Touch scroll fixture — timeline-v1');
        mark('Real mobile touch swipes reach manual/review/save controls in all four skins; touchscreen submission persists one reviewed book');
        await page.setViewportSize({width:1280,height:900});
        await page.evaluate(()=>layoutManager.loadLayout('dense-v1'));

        console.log('Checking ISBN intake and atomic save…');
        await openPhoto('synthetic-isbn-2019.jpg');
        const observedISBN = await page.locator('[name="isbn"]').inputValue();
        results.synthetic_barcode_native_isbn = observedISBN || 'native export unavailable; manual correction used';
        if (recognition.size) assert.equal(observedISBN, '9789634157939', 'Actual exported Android EAN_13 populates ISBN without manual correction');
        await fillCore(observedISBN || '9789634157939');
        await search('isbn', 0);
        await review('none');
        const isbnReceipt = await assertSave(await submit({ double: true }), 'none', 'synthetic-isbn-2019.jpg');
        mark('ISBN route: explicitly synthetic barcode with actual Android EAN_13 output; fixed edition lookup, explicit review, one atomic POST, receipt/readback/authors/protected fields');

        console.log('Checking real cover comparison and photo choice…');
        await openPhoto('mora-2019.jpg');
        assert.equal(await page.locator('[name="isbn"]').inputValue(), '', 'Real 2019 cover OCR must not invent an ISBN');
        if (recognition.size) {
            assert.equal(await page.evaluate(() => app.photoIntake.recognition.raw_text), recognition.get('mora-2019.jpg').text);
            assert.equal(await page.locator('[name="title"]').inputValue(), 'A KIS HERCEG');
            const visibleAuthor=recognition.get('mora-2019.jpg').text.split(/\r?\n/).find(line=>line.startsWith('Antoine'));
            assert.equal(await page.locator('[name="authors"]').inputValue(), visibleAuthor, 'Author suggestion must come from an actual visible OCR line');
        }
        await fillCore(''); await search('cover', 0);
        const visual = await page.evaluate(() => [...app.photoIntake.matches.values()]);
        results.visual_matches = visual;
        assert.equal(visual.length, 2);
        assert.ok(visual.every(match => match.method === 'orb-ransac-appearance-v1'));
        if (!visual.some(match => ['strong', 'possible', 'different'].includes(match.state))) throw new Error('Public HTTPS cover comparison unavailable; rerun with PHOTO_E2E_OFFLINE_COVERS=1 and label the network boundary.');
        await page.screenshot({ path: path.join(artifacts, 'source-comparison-review.png'), fullPage: true });
        await review('photo');
        const coverReceipt = await assertSave(await submit(), 'photo', 'mora-2019.jpg');
        assert.ok(coverReceipt.provenance.visual_match);
        assert.equal(coverReceipt.provenance.edition_status, 'unverified');
        mark('Cover route: actual uploaded pixels versus candidate images, real ORB/RANSAC, uncertain edition, selected photo saved');

        // Load provenance through the persisted item's metadata after a cold page reload.
        await page.reload(); await ready();
        await page.evaluate(id => app.viewBook(id), coverReceipt.item_id);
        assert.ok(!(await page.locator('.library-detail-panel').innerText()).includes('Photo Save Receipt'));
        assert.ok(!(await page.locator('.library-detail-panel').innerText()).includes(saves.at(-1).id));
        await page.getByRole('button', { name: 'Fotós felvitel eredete', exact: true }).click();
        await page.locator('.photo-receipt h3').first().waitFor();
        const origin = await page.locator('.photo-receipt-content').innerText();
        assert.match(origin, /Fotóról felismert megfigyelések/);
        assert.match(origin, /Kiválasztott forrástalálat/);
        assert.match(origin, /pontos kiadás a mentéskor ellenőrizetlen/);
        if (recognition.size) assert.ok(origin.includes(recognition.get('mora-2019.jpg').text));
        await page.screenshot({ path: path.join(artifacts, 'durable-photo-provenance.png'), fullPage: false });
        await page.locator('.photo-receipt').getByRole('button', { name: 'Bezárás', exact: true }).click();
        mark('Persisted photo origin opens after reload: raw UUID hidden, OCR observations/source/saved corrections/visual uncertainty and edition decision separated');
        const durableReceiptURL = api + '/api/book-photo/saves/' + saves.at(-1).id;
        await page.route(durableReceiptURL, route => route.fulfill({ status: 403, contentType: 'application/json', body: JSON.stringify({ detail: 'Injected receipt access refusal' }) }));
        await page.getByRole('button', { name: 'Fotós felvitel eredete', exact: true }).click();
        await page.getByText('Nincs jogosultságod a fotós mentési eredet megtekintéséhez.', { exact: true }).waitFor();
        await page.locator('.photo-receipt').getByRole('button', { name: 'Bezárás', exact: true }).click();
        await page.unroute(durableReceiptURL);
        mark('Persisted provenance permission failure is visible and never presented as a missing receipt');
        await page.getByRole('button', { name: 'Fotós felvitel eredete', exact: true }).click();
        await page.locator('.photo-receipt h3').first().waitFor();
        await page.evaluate(() => { window.location.hash = '#home'; });
        await page.waitForFunction(() => app.currentPage === 'home' && !app.photoReceipt.active);
        assert.equal(await page.locator('.photo-receipt').count(), 0);
        assert.equal(await page.locator('.modal-overlay').count(), 0);
        await ready();
        mark('Hash navigation closes persisted provenance and removes its owned modal overlay');

        await page.setViewportSize({ width: 390, height: 844 });
        await openPhoto('synthetic-hungarian-text.jpg');
        if (recognition.size) {
            assert.ok((await page.evaluate(() => app.photoIntake.recognition.raw_text)).includes('Árvíztűrő tükörfúrógép'));
            assert.equal(await page.locator('[name="title"]').inputValue(), 'A kis herceg');
            assert.equal(await page.locator('[name="isbn"]').inputValue(), '9789634157939');
        }
        await fillCore('9789634157939', 'A kis herceg — kézzel javítva'); await search('text', 0);
        assert.equal(await page.locator('[name="title"]').inputValue(), 'A kis herceg — kézzel javítva');
        await review('source');
        await page.screenshot({ path: path.join(artifacts, 'mobile-photo-review.png'), fullPage: true });
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
        const textReceipt = await assertSave(await submit(), 'source', 'synthetic-hungarian-text.jpg');
        assert.equal(textReceipt.provenance.source_result.title, 'A kis herceg');
        assert.equal(textReceipt.item.title, 'A kis herceg — kézzel javítva');
        mark('OCR/text route: explicitly synthetic Hungarian text card with actual Android accented OCR, preserved corrections, fixed metadata lookup, chosen source cover, mobile layout');

        for (const file of ['mora-2016.jpg', 'mora-2016-back.jpg']) {
            await openPhoto(file);
            assert.equal(await page.locator('[name="isbn"]').inputValue(), '');
            if (recognition.size) assert.equal(await page.evaluate(() => app.photoIntake.recognition.raw_text), recognition.get(file).text);
            await page.locator('[data-action="cancel"]').first().click();
        }
        mark('Actual 2016 front/back OCR payloads remain observations and do not invent a missing ISBN');

        const originals = await read('/api/items');
        await openPhoto('synthetic-isbn-2019.jpg'); await fillCore('9789634157939'); await review('none');
        const duplicatePosts = await submit({ allow: false }); assert.equal(duplicatePosts.length, 0);
        await page.locator(`[data-existing="${isbnReceipt.item_id}"]`).click();
        await page.waitForFunction(id => app.selectedBook?.id === id, isbnReceipt.item_id);
        assert.deepEqual(await read('/api/items'), originals);
        mark('Duplicate preflight: open existing only; existing values unchanged');
        await page.evaluate(() => app.backToLibrary());
        await openPhoto('synthetic-isbn-2019.jpg'); await fillCore('9789634157939'); await review('none');
        await assertSave(await submit(), 'none');
        assert.equal((await read('/api/items')).length, originals.length + 1);
        for (const original of originals) assert.deepEqual(await read('/api/items/' + original.id), original);
        mark('Explicit separate-copy decision creates exactly one new book and preserves previous items');

        await openPhoto(); await fillCore('', 'Duplikátum a preflight után'); await review('none');
        insertRace = true;
        const racedPosts = await submit({ allow: false });
        assert.equal(racedPosts.length, 1);
        assert.match(await page.locator('.photo-status').innerText(), /Közben meglévő könyv/);
        assert.equal(await page.evaluate(() => app.photoIntake.snapshot), null);
        await page.locator('[data-action="allow-duplicate"]').click();
        await page.locator('[name="reviewed"]').check();
        const separated = await submit();
        await assertSave(separated, 'none');
        assert.notEqual(separated[0].id, racedPosts[0].id);
        assert.deepEqual(await read('/api/items/' + racedExisting.id), racedExisting);
        mark('Actual save-time duplicate 409 is reviewable and only explicit separate-copy choice creates a new book');

        await openPhoto(); await fillCore('');
        await page.locator('[name="mode"]').selectOption('isbn'); await page.locator('[data-action="search"]').click();
        assert.match(await page.locator('.photo-status').innerText(), /érvényes ISBN/);
        // Deliberate ambiguity-state fault injection, not an OCR accuracy claim.
        await page.evaluate(() => { const flow = app.photoIntake; flow.recognition.isbns = ['9789634152828', '9789634157939']; flow.draft.isbn = ''; flow.renderSafely(); });
        assert.equal(await page.locator('[data-isbn]').count(), 2);
        if (!(await page.locator('.photo-ocr').evaluate(details => details.open))) await page.locator('.photo-ocr > summary').click();
        await page.locator('[data-isbn="9789634157939"]').click();
        assert.equal(await page.locator('[name="isbn"]').inputValue(), '9789634157939');
        await page.locator('[data-action="cancel"]').first().click();
        assert.equal(await page.evaluate(() => app.photoIntake.urls.size), 0);
        mark('Missing ISBN blocks ISBN search; explicit multi-ISBN selection; cancellation releases photos');

        await openPhoto(); await fillCore('', 'Javított cím a túlterhelt kereséshez');
        await page.locator('[name="mode"]').selectOption('text');
        await page.route(api + '/api/book-search?**', route => route.fulfill({ status: 429, contentType: 'application/json', body: JSON.stringify({ detail: 'Injected provider capacity limit' }) }));
        await page.locator('[data-action="search"]').click();
        await page.waitForFunction(() => !app.photoIntake.busy);
        assert.match(await page.locator('.photo-status').innerText(), /429/);
        assert.equal(await page.locator('[name="title"]').inputValue(), 'Javított cím a túlterhelt kereséshez');
        await page.unroute(api + '/api/book-search?**');
        await page.locator('[data-action="cancel"]').first().click();
        mark('Injected provider 429 preserves corrected fields and offers manual retry without a blind request replay');

        for (const [code, pattern] of [['PHOTO_CANCELLED', /megszakítottad/], ['PHOTO_PERMISSION_DENIED', /engedély/], ['INVALID_IMAGE', /nem olvasható/], ['IMAGE_TOO_LARGE', /túl nagy/], ['PHOTO_BUSY', /még dolgozik/], ['RECOGNITION_TIMEOUT', /időkorlátja/]]) {
            await openPhoto('mora-2019.jpg', { error: code });
            assert.match(await page.locator('.photo-status').innerText(), pattern);
            assert.equal(await page.evaluate(() => app.photoIntake.analysisPhoto), null);
            await page.locator('[data-action="cancel"]').first().click();
        }
        mark('Injected typed native cancellation/permission/malformed/large/busy/timeout states are actionable without saved photos');

        await openPhoto('mora-2019.jpg', { recognitionDelay: 800 });
        await page.locator('[name="title"]').fill('Késői OCR előtt javított cím');
        await page.waitForFunction(() => !app.photoIntake.busy);
        assert.equal(await page.locator('[name="title"]').inputValue(), 'Késői OCR előtt javított cím');
        await page.locator('[data-action="cancel"]').first().click();
        mark('Late native recognition leaves user correction intact');

        await openPhoto(); await fillCore('', 'Mentési válasz elveszett'); await review('none');
        loss = 'once';
        const lostPosts = await submit();
        await assertSave(lostPosts, 'none');
        assert.equal(lostPosts.length, 1);
        assert.equal(await page.evaluate(() => app.photoIntake.pending), null);
        mark('Real saved POST with lost browser response reconciles via receipt without an automatic POST replay');

        await openPhoto(); await fillCore('', 'Újraindítás után nyugtából'); await review('none');
        loss = 'restart';
        const restartPosts = await submit();
        assert.equal(restartPosts.length, 1);
        const persisted = await page.evaluate(() => JSON.parse(CatalogIdentity.storage().getItem('media-catalog.photo-save.v1')));
        assert.deepEqual(Object.keys(persisted).sort(), ['catalog', 'id', 'server']);
        assert.equal(persisted.catalog,await page.evaluate(()=>catalogClient.base));
        assert.equal(persisted.id, restartPosts[0].id);
        assert.equal(persisted.server, api);
        assert.equal(await page.evaluate(() => Object.values(localStorage).every(value => !value.includes('Újraindítás után') && !value.includes('base64') && !value.includes(catalogClient.token))), true);
        assert.equal(await page.evaluate(async () => Object.values(await catalogLifecycle.bridge.load_operation_markers()).every(value => !value.includes('Újraindítás után') && !value.includes('base64') && !value.includes(catalogClient.token))),true);
        blockReceipts = false;
        await page.reload(); await ready();
        const beforeRecover = saves.length;
        await page.getByRole('button', { name: 'Felvitel', exact: true }).click();
            await page.getByRole('button', { name: 'Fotóval felvitel', exact: true }).click();
        await page.waitForFunction(() => !app.photoIntake.active);
        assert.equal(saves.length, beforeRecover);
        assert.equal(await page.evaluate(() => CatalogIdentity.storage().getItem('media-catalog.photo-save.v1')), null);
        await assertSave(restartPosts, 'none');
        mark('Cold page restart retains UUID/server only and reads durable save receipt without recreating a book');

        await openPhoto('mora-2019.jpg', { photoDelay: 800 });
        await page.evaluate(() => catalogClient.setServer('http://127.0.0.1:1'));
        await page.waitForTimeout(1100);
        assert.equal(await page.evaluate(() => app.photoIntake.active), false);
        assert.equal(await page.evaluate(() => app.photoIntake.urls.size), 0);
        assert.equal(await page.evaluate(() => app.photoIntake.analysisPhoto), null);
        assert.equal(await page.locator('.photo-intake').count(), 0);
        mark('Server generation change ignores a late native acquisition callback and releases owned state');
        assert.deepEqual(errors, []);
        results.item_count = (await read('/api/items')).length;
        results.atomic_posts = saves.length;
        results.status = 'passed';
        await fs.writeFile(outputFile, JSON.stringify(results, null, 2));
        console.log('PASS: photo UI E2E; ' + results.native_recognition + '; ' + results.cover_download);
    } catch (error) {
        results.status = 'failed'; results.failure = error.message;
        await fs.writeFile(outputFile, JSON.stringify(results, null, 2));
        if (page) await page.screenshot({ path: path.join(artifacts, 'failure.png'), fullPage: true }).catch(() => {});
        throw error;
    } finally {
        if (backend) backend.kill();
        await page?.unrouteAll({ behavior: 'ignoreErrors' });
        const ownedBrowser=browserServer?.process();
        await Promise.race([Promise.allSettled([touch?.detach(),browserServer?.kill(),browser?.close()]),new Promise(resolve=>setTimeout(resolve,3000))]);
        if(ownedBrowser && ownedBrowser.exitCode===null && ownedBrowser.signalCode===null) {
            if(process.platform==='win32')spawnSync('taskkill.exe',['/PID',String(ownedBrowser.pid),'/T','/F'],{windowsHide:true,stdio:'ignore',timeout:10000});
            else ownedBrowser.kill('SIGKILL');
            for(let count=0;count<20 && ownedBrowser.exitCode===null && ownedBrowser.signalCode===null;count++)await new Promise(resolve=>setTimeout(resolve,100));
            assert.ok(ownedBrowser.exitCode!==null || ownedBrowser.signalCode!==null,'Owned photo-test browser must stop');
        }
        if (assets) { assets.closeAllConnections(); await new Promise(resolve => assets.close(resolve)); }
    }
})().then(()=>process.stdout.write('',()=>process.exit(0))).catch(error => { process.stderr.write(error.stack+'\n',()=>process.exit(1)); });
