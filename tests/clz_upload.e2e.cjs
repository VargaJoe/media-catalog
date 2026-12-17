// Real browser + authenticated disposable API. No owner catalogue, media or profile.
// The fixture's idle timeout is shortened to exercise actual server expiry.
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs/promises');
const http = require('node:http');
const path = require('node:path');
const { chromium } = require('playwright');
const { installRemoteSelectionNative } = require('./native_remote_selection_fixture.cjs');

const root = path.resolve(__dirname, '..');
const output = path.join(root, 'artifacts', 'clz-upload-e2e');
const scratch = path.join(root, '.build', 'tmp');
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const xml = (prefix, count = 1) => '<bookinfo><booklist>' + Array.from({ length: count }, (_, index) =>
    `<book><index>${index + 1}</index><mainsection><title>${prefix} ${index}</title><bpid>synthetic</bpid></mainsection><coverfront>C:\\fictional\\covers\\${index}.png</coverfront></book>`).join('') + '</booklist></bookinfo>';

(async () => {
    let child, assets, browserServer, browser, context, page;
    const checks = [], requests = [], receipts = [], errors = [];
    let diagnostics = '';
    async function check(name, action) {
        const started = Date.now();
        try { await action(); checks.push({ name, passed: true, elapsed_ms: Date.now() - started }); console.log('PASS ' + name); }
        catch (error) { checks.push({ name, passed: false, elapsed_ms: Date.now() - started, error: error.stack }); throw error; }
    }
    const snapshot = () => page.evaluate(async () => {
        const [items, people] = await Promise.all(['/api/items', '/api/people'].map(async endpoint => {
            const response = await catalogClient.fetch(endpoint); if (!response.ok) throw new Error(`Snapshot ${response.status}`); return response.json();
        }));
        return { items, people };
    });
    const lastTicket = () => page.evaluate(() => app.clz?.stagedUpload?.id || null);
    const choose = async (prefix, count = 1, large = false) => {
        await page.evaluate(async ({ prefix, count, large, contents }) => {
            if (app.clz) await app.cancelImportPreview();
            const xmlFile = new File([contents], prefix + '.xml', { type: 'application/xml' });
            const png = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='), c => c.charCodeAt(0));
            const bytes = new Uint8Array(large ? 192 * 1024 : png.length); bytes.set(png);
            const selected = Array.from({ length: count }, (_, index) => new File([bytes], index + '.png', { type: 'image/png' }));
            app.chooseImportFile(xmlFile); app.chooseImportCovers(selected);
        }, { prefix, count, large, contents: xml(prefix, count) });
    };
    const preview = async () => {
        await page.locator('#import-preview-button').click();
        await page.waitForFunction(() => !app.clz?.busy && Boolean(app.clz?.preview || app.clz?.error), null, { timeout: 180000 });
        return page.evaluate(() => ({ preview: app.clz.preview, error: app.clz.error || null, ticket: app.clz.stagedUpload?.id || null }));
    };
    const rawPreview = uploadId => page.evaluate(async uploadId => {
        const form = new FormData(); form.append('file', new File(['<bookinfo><booklist/></bookinfo>'], 'synthetic.xml', { type: 'application/xml' }));
        form.append('cover_upload_id', uploadId);
        const response = await catalogClient.fetch('/api/import-clz/preview', { method: 'POST', body: form });
        return { status: response.status, data: await response.json() };
    }, uploadId);
    try {
        await fs.mkdir(output, { recursive: true }); await fs.mkdir(scratch, { recursive: true });
        const python = process.env.MEDIA_CATALOG_TEST_PYTHON || path.join(root, '.venv', 'Scripts', 'python.exe');
        const script = "import sys; sys.path.insert(0,sys.argv[1]); sys.path.insert(0,sys.argv[2]); import api.clz_uploads as uploads; uploads.SESSION_IDLE_SECONDS=5; from serve_remote_fixture import main; main(login_limit=100)";
        child = spawn(python, ['-u', '-c', script, path.join(root, 'src'), __dirname],
            { cwd: root, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, TEMP: scratch, TMP: scratch } });
        child.stderr.on('data', chunk => { diagnostics += chunk; });
        let stdout = '';
        const port = await new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('Disposable API startup timeout: ' + diagnostics)), 30000);
            child.once('error', error => { clearTimeout(timer); reject(error); });
            child.once('exit', code => { clearTimeout(timer); reject(new Error(`Disposable API exited ${code}: ${diagnostics}`)); });
            child.stdout.on('data', chunk => { stdout += chunk; const match = stdout.match(/FIXTURE_PORT=(\d+)/); if (match) { clearTimeout(timer); resolve(Number(match[1])); } });
        });
        const api = `http://127.0.0.1:${port}`;
        for (let attempt = 0; attempt < 100; attempt++) {
            try { if ((await fetch(api + '/api/server-info')).ok) break; } catch (_) {}
            await pause(100);
        }
        const version = (await fs.readFile(path.join(root, 'VERSION'), 'utf8')).trim();
        assets = http.createServer(async (request, response) => {
            try {
                const pathname = new URL(request.url, 'http://localhost').pathname;
                if (pathname === '/static/client-config.js') {
                    response.setHeader('Content-Type', 'text/javascript');
                    return response.end('window.MEDIA_CATALOG_CLIENT=' + JSON.stringify({ native: true, platform: 'android', version }) + ';');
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
        browserServer = await chromium.launchServer({ headless: true, executablePath: process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe', args: ['--disable-gpu'] });
        browser = await chromium.connect(browserServer.wsEndpoint());
        context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
        await installRemoteSelectionNative(context);
        await context.exposeBinding('__recordCLZUpload', (_, receipt) => { receipts.push(Promise.resolve(receipt)); });
        page = await context.newPage(); page.setDefaultTimeout(15000);
        page.on('pageerror', error => errors.push(error.message));
        page.on('dialog', dialog => dialog.accept());
        page.on('request', request => {
            const url = new URL(request.url());
            if (url.origin === api && url.pathname.startsWith('/api/import-clz')) requests.push({ path: url.pathname, method: request.method() });
        });
        await page.goto(ui);
        await page.waitForFunction(() => window.catalogClient?.state === 'disconnected' && !document.getElementById('connection-submit').disabled);
        await page.locator('#entry-remote').click(); await page.locator('#server-url').fill(api); await page.locator('#connection-submit').click();
        await page.waitForFunction(() => catalogClient.state === 'authentication' && !document.getElementById('connection-submit').disabled);
        await page.locator('#owner-password').fill('e2e-test-password'); await page.locator('#connection-submit').click();
        await page.waitForFunction(() => catalogClient.state === 'ready' && window.app instanceof App);
        await page.evaluate(() => {
            // Observe the real buffered transport response. Chromium may evict
            // earlier network bodies while transferring this 102-MiB fixture.
            const transport = catalogClient.fetch.bind(catalogClient);
            catalogClient.fetch = async (endpoint, options) => {
                const response = await transport(endpoint, options);
                if (endpoint === '/api/import-clz/assets' && options?.method === 'POST' && response.ok) {
                    await window.__recordCLZUpload(await response.clone().json());
                }
                return response;
            };
        });
        await page.evaluate(async () => { await app.render('import'); });
        await page.locator('#import-preview-button').waitFor();
        assert.equal(await page.evaluate(() => catalogClient.info.clz_staged_covers), true);

        await check('544 images / 102 MiB: real staged preview, repeat preview and confirmed 544-item import reuse one upload', async () => {
            const before = await snapshot(), start = requests.length, firstReceipt = receipts.length;
            await choose('Synthetic large CLZ', 544, true);
            const first = await preview(); assert.equal(first.error, null); assert.equal(first.preview.new_count, 544);
            assert.equal(first.preview.cover_selection.selected_count, 544); assert.equal(first.preview.cover_selection.matched_count, 544);
            assert.deepEqual(await snapshot(), before);
            const ticket = first.ticket; assert.ok(ticket);
            let batches = requests.slice(start).filter(request => request.path === '/api/import-clz/assets' && request.method === 'POST');
            assert.equal(batches.length, 17);
            const uploadReceipts = await Promise.all(receipts.slice(firstReceipt));
            assert.equal(uploadReceipts.at(-1).received_files, 544);
            assert.equal(uploadReceipts.at(-1).received_bytes, 102 * 1024 * 1024);
            assert.equal(new Set(uploadReceipts.map(receipt => receipt.upload_id)).size, 1);
            const repeated = await preview(); assert.equal(repeated.ticket, ticket); assert.equal(repeated.preview.new_count, 544);
            assert.equal(requests.slice(start).filter(request => request.path === '/api/import-clz/assets' && request.method === 'POST').length, 17);
            await page.locator('#import-confirm').click();
            await page.waitForFunction(() => app.clz?.result && !app.clz.busy, null, { timeout: 180000 });
            const result = await page.evaluate(() => app.clz.result);
            assert.deepEqual([result.imported_count, result.failed_count, result.partial_count], [544, 0, 0]);
            assert.equal(result.cover_selection.selected_count, 544);
            assert.equal(requests.slice(start).filter(request => request.path === '/api/import-clz/assets' && request.method === 'POST').length, 17);
            assert.equal(requests.slice(start).filter(request => request.path === '/api/import-clz' && request.method === 'POST').length, 1);
            const saved = await snapshot(); assert.equal(saved.items.length, 544); assert.equal(saved.people.length, 0);
            assert.ok(saved.items.every(item => JSON.parse(item.covers).length === 1));
            for (const index of [0, 271, 543]) {
                const item = saved.items.find(item => item.title === 'Synthetic large CLZ ' + index); assert.ok(item);
                const cover = JSON.parse(item.covers)[0];
                const response = await page.evaluate(async cover => {
                    const response = await catalogClient.fetch('/media/' + cover); const bytes = new Uint8Array(await response.arrayBuffer());
                    return { status: response.status, length: bytes.length, prefix: [...bytes.slice(0, 8)], tailNonzero: bytes.slice(68).some(byte => byte !== 0) };
                }, cover);
                assert.equal(response.status, 200); assert.equal(response.length, 192 * 1024);
                assert.deepEqual(response.prefix, [137, 80, 78, 71, 13, 10, 26, 10]); assert.equal(response.tailNonzero, false);
            }
            assert.equal((await rawPreview(ticket)).status, 404);
            assert.equal(await page.evaluate(() => CatalogIdentity.storage().getItem('media-catalog.pending-import.v1')), null);
        });

        await check('preview cancellation deletes staged images and leaves every catalogue item unchanged', async () => {
            await choose('Synthetic cancelled CLZ'); const before = await snapshot();
            const result = await preview(); assert.equal(result.preview.new_count, 1); const ticket = result.ticket;
            const response = page.waitForResponse(response => response.url().endsWith('/api/import-clz/assets/' + ticket) && response.request().method() === 'DELETE');
            await page.getByRole('button', { name: 'Előnézet elvetése', exact: true }).click(); assert.equal((await response).status(), 200);
            assert.equal((await rawPreview(ticket)).status, 404); assert.deepEqual(await snapshot(), before);
        });

        await check('expired staged preview reports image expiry and restages on the next preview without a server-upgrade claim', async () => {
            await choose('Synthetic expired CLZ'); const before = await snapshot(); const first = await preview(); assert.ok(first.ticket);
            await pause(6500);
            const expired = await preview(); assert.equal(expired.preview, null); assert.equal(expired.ticket, null);
            assert.match(expired.error, /lejárt|lejártak|nem érhetők|elérhetetlen|nem elérhető/i);
            assert.doesNotMatch(expired.error, /0\.4\.0|frissít/i);
            const recovered = await preview(); assert.equal(recovered.error, null); assert.notEqual(recovered.ticket, first.ticket); assert.equal(recovered.preview.new_count, 1);
            assert.deepEqual(await snapshot(), before);
        });

        await check('consumed staged ID cannot replay and a fresh preview reuploads the selected bytes', async () => {
            await choose('Synthetic consumed CLZ'); const before = await snapshot(); const first = await preview(); assert.ok(first.ticket);
            const consumed = await page.evaluate(async uploadId => {
                const form = new FormData(); form.append('file', new File(['<bookinfo><booklist/></bookinfo>'], 'empty.xml', { type: 'application/xml' })); form.append('cover_upload_id', uploadId);
                const response = await catalogClient.fetch('/api/import-clz', { method: 'POST', body: form }); return { status: response.status, data: await response.json() };
            }, first.ticket);
            assert.equal(consumed.status, 200); assert.equal(consumed.data.imported_count, 0);
            assert.equal((await rawPreview(first.ticket)).status, 404);
            const unavailable = await preview(); assert.equal(unavailable.ticket, null); assert.equal(unavailable.preview, null);
            assert.doesNotMatch(unavailable.error, /0\.4\.0|frissít/i);
            const recovered = await preview(); assert.equal(recovered.preview.new_count, 1); assert.notEqual(recovered.ticket, first.ticket);
            assert.deepEqual(await snapshot(), before);
        });

        await check('real upload cancellation and generation changes stop after the acknowledged first batch', async () => {
            await page.evaluate(async () => { await app.cancelImportPreview(); });
            const start = requests.length, before = await snapshot();
            const outcome = await page.evaluate(async () => {
                const selected = Array.from({ length: 65 }, (_, index) => new File(['synthetic'], index + '.png', { type: 'image/png' }));
                const controller = new AbortController();
                try { await CatalogCoverUpload.prepare(catalogClient, selected, { signal: controller.signal, onProgress: () => controller.abort() }); return 'unexpected success'; }
                catch (error) { return error.name; }
            });
            assert.equal(outcome, 'AbortError');
            assert.deepEqual(requests.slice(start).filter(request => request.method !== 'OPTIONS').map(request => request.method), ['POST', 'DELETE']);
            const nextStart = requests.length, receiptStart = receipts.length;
            const changed = await page.evaluate(async () => {
                const selected = Array.from({ length: 65 }, (_, index) => new File(['synthetic'], index + '.png', { type: 'image/png' }));
                try { await CatalogCoverUpload.prepare(catalogClient, selected, { onProgress: () => { catalogClient.generation++; } }); return 'unexpected success'; }
                catch (error) { return error.name; }
            });
            assert.equal(changed, 'AbortError');
            assert.deepEqual(requests.slice(nextStart).filter(request => request.method !== 'OPTIONS').map(request => request.method), ['POST']);
            // Explicit test teardown of the old selection, after verifying no automatic DELETE crossed generations.
            const old = (await Promise.all(receipts.slice(receiptStart)))[0];
            await page.evaluate(async id => { await catalogClient.fetch('/api/import-clz/assets/' + id, { method: 'DELETE' }); }, old.upload_id);
            assert.deepEqual(await snapshot(), before);
        });

        await check('capability-absent small selection uses real legacy multipart preview/import; large selection asks for a server upgrade before requests', async () => {
            await page.evaluate(() => { catalogClient.info.clz_staged_covers = false; });
            await choose('Synthetic legacy CLZ'); const before = await snapshot(), start = requests.length;
            const result = await preview(); assert.equal(result.preview.new_count, 1); assert.equal(result.ticket, null);
            assert.equal(result.preview.cover_selection.selected_count, 1); assert.deepEqual(await snapshot(), before);
            await page.locator('#import-confirm').click(); await page.waitForFunction(() => app.clz?.result && !app.clz.busy);
            assert.equal(await page.evaluate(() => app.clz.result.imported_count), 1);
            assert.equal(requests.slice(start).filter(request => request.path === '/api/import-clz/assets').length, 0);
            assert.equal((await snapshot()).items.length, 545);
            await choose('Synthetic legacy rejected', 501); const blockedStart = requests.length;
            const blocked = await preview(); assert.equal(blocked.preview, null); assert.match(blocked.error, /frissíteni.*szerver/i);
            assert.equal(requests.length, blockedStart);
            await page.evaluate(() => { catalogClient.info.clz_staged_covers = true; });
        });
        assert.deepEqual(errors, []);
        console.log('PASS real browser CLZ staging: ' + checks.length + ' checks; owner data untouched');
    } catch (error) {
        console.error(error.stack);
        if (page) await page.screenshot({ path: path.join(output, 'failure.png'), fullPage: true }).catch(() => {});
        process.exitCode = 1;
    } finally {
        await fs.writeFile(path.join(output, 'results.json'), JSON.stringify({ real_authenticated_api: true, owner_data_accessed: false,
            fixture_idle_seconds: 5, checks, browser_errors: errors, requests, diagnostics }, null, 2)).catch(() => {});
        if (context) await context.close().catch(() => {});
        if (browser) await browser.close().catch(() => {});
        if (browserServer) await browserServer.close().catch(() => {});
        if (assets) { assets.closeAllConnections?.(); await new Promise(resolve => assets.close(resolve)); }
        if (child && child.exitCode === null) { child.kill(); await pause(500); }
    }
})();
