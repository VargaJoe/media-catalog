// Real same-origin browser file intake: bundled Tesseract/ZXing consume pixels.
// The disposable authenticated API fixes bibliography search to two disclosed
// public editions; ORB comparison, persistence, receipts and duplicates are real.
// PHOTO_E2E_OFFLINE_COVERS=1 substitutes only the public-cover download boundary.
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs/promises');
const path = require('node:path');
const { chromium } = require('playwright');

const root = path.resolve(__dirname, '..');
const photoDir = path.join(root, 'artifacts/photo-fixtures/android');
const artifacts = path.join(root, 'artifacts/browser-photo-e2e');
const engine = 'tesseract7-hun-eng+zxing3.1.5-local';
const isbn = '9789634157939';
const author = 'Antoine de Saint-Exupéry';

(async () => {
    let backend, browser, page, nextSearchAllowed = 0;
    const saves = [], searches = [], requests = [], errors = [];
    const results = {
        recognition: 'Actual Chrome file input and bundled Tesseract 7 hun+eng / ZXing 3.1.5; no native bridge or injected OCR result',
        metadata_lookup: 'Explicit fixed public-edition fixture records, not a live provider query',
        cover_download: process.env.PHOTO_E2E_OFFLINE_COVERS === '1' ? 'Supplied public fixture pixels at HTTPS cover-download boundary' : 'Real public HTTPS cover downloads',
        fixtures: ['synthetic-isbn-2019.jpg: generated barcode card, not a physical book photo', 'synthetic-hungarian-text.jpg: generated accented text card, not a physical book photo', 'mora-2019.jpg and mora-2016.jpg: supplied actual public front-cover pixels, not camera acquisition'],
        checks: [], photos: [],
    };
    const mark = value => { results.checks.push(value); console.log('PASS: ' + value); };
    try {
        await fs.mkdir(artifacts, { recursive: true });
        await fs.access(path.join(root, 'static/photo-ocr/manifest.json'));
        results.asset_manifest = JSON.parse(await fs.readFile(path.join(root, 'static/photo-ocr/manifest.json'), 'utf8'));
        results.fixture_sources = JSON.parse(await fs.readFile(path.join(photoDir, 'sources.json'), 'utf8'));
        backend = spawn(process.env.MEDIA_CATALOG_TEST_PYTHON || path.join(root, '.venv/Scripts/python.exe'),
            ['-B', '-u', path.join(__dirname, 'serve_photo_fixture.py')], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
        let diagnostics = '';
        backend.stderr.on('data', data => { diagnostics = (diagnostics + data).slice(-6000); });
        const port = await new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('Disposable API startup timeout: ' + diagnostics)), 30000);
            backend.once('error', error => { clearTimeout(timer); reject(error); });
            backend.once('exit', code => { clearTimeout(timer); reject(new Error(`Disposable API exited ${code}: ${diagnostics}`)); });
            backend.stdout.on('data', data => { const match = String(data).match(/FIXTURE_PORT=(\d+)/); if (match) { clearTimeout(timer); resolve(Number(match[1])); } });
        });
        const api = `http://127.0.0.1:${port}`;
        let started = false;
        for (let n = 0; n < 100; n++) {
            try { started = (await fetch(api + '/api/server-info')).ok; } catch (_) {}
            if (started) break;
            await new Promise(resolve => setTimeout(resolve, 100));
        }
        assert.ok(started, 'Disposable API becomes ready');
        const login = await fetch(api + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'e2e-photo-password', client: 'native' }) });
        assert.ok(login.ok);
        const token = (await login.json()).token;
        async function read(route) {
            const response = await fetch(api + route, { headers: { Authorization: `Bearer ${token}` } });
            assert.ok(response.ok, `Authenticated read ${route}: ${response.status}`);
            return response.json();
        }
        browser = await chromium.launch({ headless: true, executablePath: process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe' });
        const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
        context.on('response', response => {
            if (response.url().startsWith(api + '/api/book-search?')) nextSearchAllowed = Date.now() + 1100;
        });
        page = await context.newPage();
        page.setDefaultTimeout(20000);
        page.on('pageerror', error => errors.push(error.message));
        page.on('dialog', dialog => dialog.accept());
        context.on('request', request => {
            const url = request.url();
            requests.push({ url, method: request.method(), type: request.resourceType(), bytes: request.postDataBuffer()?.length || 0 });
            if (url.startsWith(api + '/api/book-search?')) searches.push(new URL(url));
        });
        await context.route(api + '/api/book-photo/save', async route => {
            const request = route.request();
            // Chromium can omit file-bearing multipart bytes from its request
            // event. Read the frozen outgoing JSON without altering the flow,
            // then verify it against the real persisted server receipt.
            const bytes = request.postDataBuffer();
            const encoded = bytes?.toString('utf8').match(/name="payload"\r\n\r\n([^\r]+)\r\n/);
            const payload = encoded ? JSON.parse(encoded[1]) : JSON.parse(await page.evaluate(() => app.photoIntake.snapshot.json));
            saves.push({ id: request.headers()['idempotency-key'], payload, capture: encoded ? 'multipart JSON' : 'frozen UI multipart JSON verified by receipt' });
            await route.continue();
        });
        await page.goto(api);
        assert.equal(await page.evaluate(() => MEDIA_CATALOG_CLIENT.native), false);
        assert.equal(await page.evaluate(() => Boolean(window.Capacitor)), false);
        await page.locator('#owner-password').waitFor({ state: 'visible' });
        await page.locator('#owner-password').fill('e2e-photo-password');
        await page.locator('#connection-submit').click();
        await page.waitForFunction(() => catalogClient.state === 'ready');
        assert.equal(await page.evaluate(() => catalogClient.native), false);
        await page.evaluate(() => app.render('library'));
        assert.equal((await read('/api/items')).length, 0);

        async function open(waitForSources = true) {
            await page.evaluate(() => app.backToLibrary());
            await page.getByRole('button', { name: 'Felvitel', exact: true }).click();
            await page.getByRole('button', { name: 'Fotóval felvitel', exact: true }).click();
            if (waitForSources) await page.waitForFunction(() => app.photoIntake.source === 'openlibrary');
        }
        async function upload(file, { settled = true } = {}) {
            // Honor the real provider cooldown even with fast raw-model loads.
            const cooldown = nextSearchAllowed - Date.now();
            if (cooldown > 0) await page.waitForTimeout(cooldown);
            const name = typeof file === 'string' ? file : file.name;
            const start = Date.now();
            const before = searches.length;
            await page.locator('.photo-file').setInputFiles(typeof file === 'string' ? path.join(photoDir, file) : file);
            if (settled) {
                await page.waitForFunction(() => !app.photoIntake.busy && (app.photoIntake.recognition.engine !== 'manual' || /nem olvasható|nem sikerült|nincs igazolt/.test(app.photoIntake.status)), null, { timeout: 70000 });
                // acceptPhoto completes OCR before beginning its automatic query.
                await page.waitForFunction(() => !app.photoIntake.busy, null, { timeout: 70000 });
                const state = await page.evaluate(() => ({ recognition: app.photoIntake.recognition, draft: app.photoIntake.draft, results: app.photoIntake.results.length, selected: app.photoIntake.selected?.isbn || null, status: app.photoIntake.status }));
                results.photos.push({ name, ms: Date.now() - start, searches: searches.length - before, ...state });
            }
        }
        async function waitResult(count, selected = false) {
            await page.waitForFunction(({ count, selected }) => !app.photoIntake.busy && app.photoIntake.results.length === count && (!selected || app.photoIntake.selected), { count, selected }, { timeout: 70000 });
        }
        async function observedRequest(promise, message) {
            let timer;
            try {
                await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), 20000); })]);
            } finally { clearTimeout(timer); }
        }
        async function cancel() {
            await page.locator('[data-action="cancel"]').first().click();
            await page.waitForFunction(() => !app.photoIntake.active);
            assert.equal(await page.evaluate(() => app.photoIntake.urls.size), 0);
            assert.equal(await page.evaluate(() => app.photoIntake.analysisPhoto), null);
        }
        async function review(choice) {
            await page.locator('[name="edition_status"][value="unverified"]').check();
            await page.locator(`[name="cover_choice"][value="${choice}"]`).check();
            await page.locator('[name="reviewed"]').check();
        }
        async function save(choice) {
            const before = saves.length;
            await review(choice);
            await page.locator('[data-action="save"]').click();
            await page.waitForFunction(() => !app.photoIntake.active || (!app.photoIntake.busy && app.photoIntake.duplicates.length), null, { timeout: 70000 });
            if (await page.evaluate(() => app.photoIntake.active)) {
                assert.equal(saves.length, before, 'Duplicate preflight does not write');
                await page.locator('[data-action="allow-duplicate"]').click();
                await page.locator('[name="reviewed"]').check();
                await page.locator('[data-action="save"]').click();
                await page.waitForFunction(() => !app.photoIntake.active, null, { timeout: 70000 });
            }
            assert.equal(saves.length, before + 1, 'Exactly one atomic POST after explicit review');
            const submitted = saves.at(-1);
            const receipt = await read('/api/book-photo/saves/' + submitted.id);
            const item = await read('/api/items/' + receipt.item_id);
            assert.deepEqual(receipt.provenance, submitted.payload.provenance);
            assert.equal(receipt.provenance.recognition.engine, engine);
            for (const field of ['title', 'isbn', 'publisher', 'publication_year', 'pages']) assert.equal(item[field], submitted.payload.item[field]);
            const people = await read('/api/items/' + receipt.item_id + '/people');
            assert.equal(people.length, 1);
            assert.equal(people[0].role_type, 'author');
            assert.equal((await read('/api/people/' + people[0].person_id)).name, author);
            assert.equal((await fetch(api + '/api/book-photo/saves/' + submitted.id)).status, 401, 'Receipt is protected');
            if (choice === 'photo') {
                const covers = JSON.parse(item.covers);
                assert.equal(covers.length, 1);
                const response = await fetch(api + '/media/' + covers[0], { headers: { Authorization: `Bearer ${token}` } });
                assert.ok(response.ok); assert.ok((await response.arrayBuffer()).byteLength > 1000);
            }
            return receipt;
        }

        await open();
        await upload('synthetic-isbn-2019.jpg');
        await waitResult(1, true);
        assert.equal(await page.locator('[name="isbn"]').inputValue(), isbn);
        for (const [field, value] of Object.entries({ title: 'A kis herceg', authors: author, publisher: 'Móra', publication_year: '2019', pages: '96' })) assert.equal(await page.locator(`[name="${field}"]`).inputValue(), value);
        assert.ok(searches.some(url => url.searchParams.get('isbn') === isbn), 'Recognized ISBN automatically initiates lookup');
        assert.equal(await page.locator('[name="reviewed"]').isChecked(), false);
        await page.locator('[data-action="save"]').click();
        assert.equal(saves.length, 0, 'Automatic recognition and source prefill never autosave');
        assert.equal((await read('/api/items')).length, 0);
        await page.screenshot({ path: path.join(artifacts, 'isbn-auto-prefill.png'), fullPage: true });
        const isbnReceipt = await save('none');
        assert.deepEqual(isbnReceipt.provenance.recognition.isbns, [isbn]);
        mark('Actual browser barcode → automatic ISBN search → complete sole-result prefill → explicit review → one protected atomic save, receipt and author readback');

        for (const [file, candidate, expectedISBN, expectedYear] of [['mora-2019.jpg', 0, isbn, '2019'], ['mora-2016.jpg', 1, '9789634152828', '2016']]) {
            const before = saves.length;
            await open(); await upload(file); await waitResult(2);
            const observed = await page.evaluate(() => ({ recognition: app.photoIntake.recognition, matches: [...app.photoIntake.matches.values()], selected: app.photoIntake.selected, mode: app.photoIntake.mode }));
            assert.equal(observed.recognition.engine, engine);
            assert.match(observed.recognition.raw_text, /A KIS HERCEG/i);
            assert.equal(await page.locator('[name="isbn"]').inputValue(), '', 'Front-cover OCR does not invent ISBN');
            assert.equal(observed.mode, 'cover');
            assert.equal(observed.selected, null, 'Two edition candidates require user selection');
            assert.equal(observed.matches.length, 2);
            assert.ok(observed.matches.every(match => match.method === 'orb-ransac-appearance-v1'));
            assert.ok(observed.matches.some(match => ['strong', 'possible', 'different'].includes(match.state)), 'At least one actual cover comparison is available');
            const sameCover = observed.matches.find(match => match.candidate_id === String(candidate));
            assert.equal(sameCover.state, 'strong', 'The supplied photographed edition matches its actual public cover');
            assert.ok(sameCover.inliers > 100 && sameCover.coverage > 0, 'Matching cover has real feature-point evidence');
            results.photos.at(-1).visual_matches = observed.matches;
            assert.equal(saves.length, before, 'Cover recognition/comparison never autosave');
            await page.locator(`.photo-results [data-candidate="${candidate}"]`).click();
            assert.equal(await page.locator('[name="isbn"]').inputValue(), expectedISBN);
            assert.equal(await page.locator('[name="publication_year"]').inputValue(), expectedYear);
            await page.screenshot({ path: path.join(artifacts, file.replace('.jpg', '-comparison.png')), fullPage: true });
            if (candidate === 0) await cancel();
            else {
                const receipt = await save('photo');
                assert.equal(receipt.provenance.source_result.isbn, expectedISBN);
                assert.equal(receipt.provenance.edition_status, 'unverified');
                assert.ok(receipt.provenance.visual_match);
            }
        }
        mark('Both actual public cover images → automatic text search and two real ORB edition comparisons → manual edition choice; cancel discards one, explicit separate-copy review saves the other photo');

        await page.setViewportSize({ width: 390, height: 844 });
        await open(); await upload('synthetic-hungarian-text.jpg'); await waitResult(1, true);
        assert.match(await page.evaluate(() => app.photoIntake.recognition.raw_text), /Árvíztűrő tükörfúrógép/);
        assert.equal(await page.locator('[name="isbn"]').inputValue(), isbn);
        const corrected = 'A kis herceg — kézzel javítva';
        await page.locator('[name="title"]').fill(corrected);
        await page.locator('[name="publisher"]').fill('Móra — könyvön ellenőrizve');
        await page.locator('[name="mode"]').selectOption('text');
        await page.waitForTimeout(1100); // Product provider throttle remains enabled.
        await page.locator('[data-action="search"]').click(); await waitResult(2);
        await page.locator('.photo-results [data-candidate="0"]').click();
        assert.equal(await page.locator('[name="title"]').inputValue(), corrected);
        assert.equal(await page.locator('[name="publisher"]').inputValue(), 'Móra — könyvön ellenőrizve');
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
        await page.screenshot({ path: path.join(artifacts, 'hungarian-corrected-mobile-review.png'), fullPage: true });
        const correctedReceipt = await save('none');
        assert.equal(correctedReceipt.provenance.source_result.title, 'A kis herceg');
        assert.equal(correctedReceipt.item.title, corrected);
        assert.match(correctedReceipt.provenance.recognition.raw_text, /Árvíztűrő tükörfúrógép/);
        mark('Actual accented Hungarian OCR and automatic lookup; editable corrections survive another source choice, mobile review and persisted source/OCR/saved-field separation');

        // Reopen while the real source response is held, then upload before
        // discovery completes. Network timing is controlled; OCR/results are real.
        const sourceRoute = api + '/api/book-search/sources';
        let releaseSources, sourceSeen;
        const sourcesSeen = new Promise(resolve => { sourceSeen = resolve; });
        const sourceGate = new Promise(resolve => { releaseSources = resolve; });
        await context.route(sourceRoute, async route => {
            sourceSeen();
            await sourceGate;
            await route.continue().catch(() => {}); // Upload can abort the first discovery request.
        });
        const beforeDelayedSearch = searches.length;
        const beforeDelayedSave = saves.length;
        await open(false);
        await observedRequest(sourcesSeen, 'Reopened intake did not request real source discovery');
        assert.equal(await page.evaluate(() => app.photoIntake.source), '', 'The source response is still pending');
        await upload('synthetic-isbn-2019.jpg', { settled: false });
        await page.waitForFunction(() => app.photoIntake.recognition.engine !== 'manual', null, { timeout: 70000 });
        releaseSources();
        await waitResult(1, true);
        assert.equal(searches.length, beforeDelayedSearch + 1, 'An immediate photo automatically searches after delayed source discovery');
        assert.equal(await page.locator('[name="isbn"]').inputValue(), isbn);
        assert.equal(await page.locator('[name="publisher"]').inputValue(), 'Móra');
        assert.equal(saves.length, beforeDelayedSave);
        await context.unroute(sourceRoute); await cancel();
        mark('Reopened intake with delayed real source discovery accepts an immediate real photo and performs automatic lookup/prefill after discovery completes');

        // Seed an actual sole result, return to the manual option through UI,
        // then fail a new automatic lookup without replacing recognition output.
        await open(); await upload('synthetic-isbn-2019.jpg'); await waitResult(1, true);
        await page.locator('[data-action="manual"]').click();
        assert.equal(await page.evaluate(() => app.photoIntake.selected), null);
        assert.equal(await page.evaluate(() => app.photoIntake.results.length), 1, 'A real previous sole candidate exists before the new photo');
        const before429Save = saves.length;
        let failSeen;
        const failedSearchSeen = new Promise(resolve => { failSeen = resolve; });
        const searchRoute = api + '/api/book-search?**';
        await context.route(searchRoute, async route => {
            failSeen();
            await route.fulfill({ status: 429, contentType: 'application/json', body: JSON.stringify({ detail: 'Deliberate automatic provider capacity fault' }) });
        });
        await upload('synthetic-isbn-2019.jpg', { settled: false });
        await observedRequest(failedSearchSeen, 'A new actual photo did not initiate its automatic lookup');
        await page.waitForFunction(() => !app.photoIntake.busy, null, { timeout: 70000 });
        assert.match(await page.locator('.photo-status').innerText(), /429/);
        assert.equal(await page.evaluate(() => app.photoIntake.selected), null, 'Failed automatic lookup cannot reselect the previous sole result');
        assert.equal(await page.evaluate(() => app.photoIntake.results.length), 0, 'Previous candidates are cleared before the new automatic lookup');
        assert.equal(await page.locator('.photo-results [data-candidate]').count(), 0);
        assert.match(await page.locator('.photo-selected').innerText(), /nincs kiválasztott bibliográfiai forrás/);
        assert.equal(await page.locator('[name="reviewed"]').isChecked(), false);
        assert.equal(saves.length, before429Save);
        await context.unroute(searchRoute); await cancel();
        mark('An automatic lookup 429 after a real previous sole candidate leaves a visible retry error, no stale candidate/prefill/source selection and no book save');

        // A model download delay is a network fault, never substituted OCR output.
        await open();
        let releaseModel, modelSeen;
        const seenModel = new Promise(resolve => { modelSeen = resolve; });
        const modelGate = new Promise(resolve => { releaseModel = resolve; });
        const modelRoute = api + '/static/photo-ocr/lang/hun.traineddata';
        await context.route(modelRoute, async route => { modelSeen(); await modelGate; await route.continue(); });
        await upload('synthetic-hungarian-text.jpg', { settled: false });
        await observedRequest(seenModel, 'Real model request was not observed');
        assert.equal(await page.evaluate(() => app.photoIntake.recognition.engine), 'manual');
        await page.locator('[name="title"]').fill('Javítás a valódi OCR elkészülte előtt');
        releaseModel(); await waitResult(1, true);
        assert.equal(await page.locator('[name="title"]').inputValue(), 'Javítás a valódi OCR elkészülte előtt');
        await context.unroute(modelRoute); await cancel();
        mark('User correction made during a delayed real model load survives OCR completion and automatic source prefill');

        const itemCount = (await read('/api/items')).length;
        const beforeEdgeSaves = saves.length;
        await open();
        const blank = await page.evaluate(() => { const canvas = document.createElement('canvas'); canvas.width = 400; canvas.height = 600; const c = canvas.getContext('2d'); c.fillStyle = '#fff'; c.fillRect(0, 0, 400, 600); return canvas.toDataURL('image/png').split(',')[1]; });
        const beforeBlankSearch = searches.length;
        await upload({ name: 'synthetic-blank.png', mimeType: 'image/png', buffer: Buffer.from(blank, 'base64') });
        assert.equal(await page.locator('[name="isbn"]').inputValue(), '');
        assert.equal(await page.locator('[name="title"]').inputValue(), '');
        assert.equal(searches.length, beforeBlankSearch, 'Blank pixels do not initiate a baseless lookup');
        assert.match(await page.locator('.photo-status').innerText(), /Nem találtam szöveget/);
        await cancel();
        await open();
        await upload({ name: 'broken.jpg', mimeType: 'image/jpeg', buffer: Buffer.from('deliberately invalid image bytes') });
        assert.match(await page.locator('.photo-status').innerText(), /nem sikerült|nem olvasható/);
        await cancel();
        await open();
        const coverBase64 = (await fs.readFile(path.join(photoDir, 'mora-2019.jpg'))).toString('base64');
        const rotated = await page.evaluate(async base64 => { const image = new Image(); image.src = 'data:image/jpeg;base64,' + base64; await image.decode(); const canvas = document.createElement('canvas'); canvas.width = image.height; canvas.height = image.width; const c = canvas.getContext('2d'); c.translate(canvas.width, 0); c.rotate(Math.PI / 2); c.drawImage(image, 0, 0); return canvas.toDataURL('image/png').split(',')[1]; }, coverBase64);
        await upload({ name: 'mora-2019-rotated-90.png', mimeType: 'image/png', buffer: Buffer.from(rotated, 'base64') });
        assert.equal(saves.length, beforeEdgeSaves, 'Rotated image recognition never autosaves');
        results.rotated_90_text = await page.evaluate(() => app.photoIntake.recognition.raw_text);
        await cancel();
        mark('Actual blank pixels, malformed JPEG and a 90-degree rotated public cover remain reviewable/cancellable and create no book');

        await open();
        let releaseCancel, seenCancel;
        const cancellationSeen = new Promise(resolve => { seenCancel = resolve; });
        const cancellationGate = new Promise(resolve => { releaseCancel = resolve; });
        await context.route(modelRoute, async route => { seenCancel(); await cancellationGate; await route.continue().catch(() => {}); });
        await upload('synthetic-hungarian-text.jpg', { settled: false });
        await observedRequest(cancellationSeen, 'Cancellation model request not observed');
        const searchBeforeCancel = searches.length;
        await cancel(); releaseCancel(); await context.unroute(modelRoute);
        await page.waitForTimeout(750);
        assert.equal(searches.length, searchBeforeCancel, 'Closed recognition cannot initiate a late lookup');
        await open(); await upload('synthetic-isbn-2019.jpg'); await waitResult(1, true); await cancel();
        assert.equal(saves.length, beforeEdgeSaves);
        assert.equal((await read('/api/items')).length, itemCount);
        mark('Cancel during an actual pending OCR model request releases photo state, ignores late results and permits a fresh actual recognition session');

        const storage = await page.evaluate(() => ({ local: Object.fromEntries(Object.entries(localStorage)), session: Object.fromEntries(Object.entries(sessionStorage)) }));
        const stored = JSON.stringify(storage);
        assert.ok(!/data:image|base64|Árvíztűrő|kézzel javítva|9789634157939/.test(stored), 'Photos, OCR and editable metadata never enter web storage');
        const external = requests.filter(request => !request.url.startsWith(api + '/') && !/^(?:data|blob):/.test(request.url));
        const publicCovers = new Set(results.fixture_sources.map(source => source.url));
        assert.ok(external.every(request => publicCovers.has(request.url) && request.method === 'GET' && request.type === 'image' && request.bytes === 0), 'Only disclosed public-cover image GETs may leave the origin; no external recognition or photo POST');
        const recognitionAssets = requests.filter(request => /\/static\/photo-(?:ocr|.*worker)/.test(request.url));
        assert.ok(recognitionAssets.some(request => /hun\.traineddata$/.test(request.url)));
        assert.ok(recognitionAssets.some(request => /eng\.traineddata$/.test(request.url)));
        assert.ok(recognitionAssets.some(request => /zxing_reader\.wasm/.test(request.url)));
        assert.deepEqual(errors, []);
        results.recognition_asset_requests = [...new Set(recognitionAssets.map(request => request.url.replace(api, 'SAME_ORIGIN')))];
        results.external_requests = external;
        results.atomic_posts = saves.length;
        results.save_payload_captures = saves.map(save => save.capture);
        results.item_count = (await read('/api/items')).length;
        results.status = 'passed';
        mark('Recognition engines/models/WASM are same-origin; no recognition service request, outbound photo body, or photo/OCR/metadata web-storage leakage');
        await fs.writeFile(path.join(artifacts, 'results.json'), JSON.stringify(results, null, 2) + '\n');
        console.log('PASS: browser photo E2E; ' + results.cover_download + '; fixed metadata provider boundary');
    } catch (error) {
        results.status = 'failed'; results.failure = error.message;
        await fs.writeFile(path.join(artifacts, 'results.json'), JSON.stringify(results, null, 2) + '\n');
        if (page) await page.screenshot({ path: path.join(artifacts, 'failure.png'), fullPage: true }).catch(() => {});
        throw error;
    } finally {
        if (browser) await browser.close();
        if (backend) backend.kill();
        await fs.writeFile(path.join(artifacts, 'test.log'), [...results.checks.map(check => 'PASS: ' + check), ...(results.failure ? ['FAIL: ' + results.failure] : []), 'STATUS: ' + results.status].join('\n') + '\n');
    }
})().catch(error => { console.error(error.stack || error.message); process.exitCode = 1; });
