// Real isolated HTTP API, real cookie/bearer authentication and shared Settings UI.
// Native remote-selection persistence is the only injected native boundary.
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs/promises');
const http = require('node:http');
const path = require('node:path');
const { chromium } = require('playwright');
const { installRemoteSelectionNative } = require('./native_remote_selection_fixture.cjs');
const root = path.resolve(__dirname, '..');
const output = path.join(root, 'artifacts', 'api-keys-e2e');
const scratch = path.join(root, '.build', 'tmp', 'api-keys-e2e');
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

(async () => {
    let backend, assets, browser, browserServer, page;
    const diagnostics = [], errors = [], results = [];
    const profiles = [
        { name: 'web-desktop', native: false, viewport: { width: 1440, height: 1000 } },
        { name: 'web-mobile', native: false, viewport: { width: 390, height: 844 } },
        { name: 'native-remote-mobile', native: true, viewport: { width: 390, height: 844 } }
    ];
    const category = async name => {
        const button = page.locator(`#settings-category-${name}`);
        if (!(await button.isVisible())) await page.locator('#settings-categories-back').click();
        await button.click(); await page.locator(`#settings-pane-${name}`).waitFor({ state: 'visible' });
    };
    const checkbox = (type, operation) => page.locator(`#api-key-editor input[data-media-type="${type}"][data-operation="${operation}"]`);
    try {
        await fs.mkdir(output, { recursive: true }); await fs.mkdir(scratch, { recursive: true });
        const python = process.env.MEDIA_CATALOG_TEST_PYTHON || path.join(root, '.build', 'beta-windows-current-venv', 'Scripts', 'python.exe');
        backend = spawn(python, ['-u', path.join(__dirname, 'serve_api_keys_fixture.py')], {
            cwd: root, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
            env: { ...process.env, TEMP: scratch, TMP: scratch }
        });
        backend.stderr.on('data', chunk => diagnostics.push(String(chunk)));
        let stdout = '';
        const port = await new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('Disposable key API startup timed out')), 30000);
            backend.once('error', error => { clearTimeout(timer); reject(error); });
            backend.once('exit', code => { clearTimeout(timer); reject(new Error(`Disposable key API exited ${code}: ${diagnostics.join('')}`)); });
            backend.stdout.on('data', chunk => {
                stdout += chunk; const match = stdout.match(/FIXTURE_PORT=(\d+)/);
                if (match) { clearTimeout(timer); resolve(Number(match[1])); }
            });
        });
        const api = `http://127.0.0.1:${port}`;
        for (let attempt = 0; attempt < 100; attempt++) {
            try { if ((await fetch(api + '/api/server-info')).ok) break; } catch (_) { }
            await pause(100);
        }
        const info = await (await fetch(api + '/api/server-info')).json();
        assert.equal(info.api_key_management, 1, 'Real backend must advertise key management');
        assets = http.createServer(async (request, response) => {
            try {
                const pathname = new URL(request.url, 'http://localhost').pathname;
                response.setHeader('Cache-Control', 'no-store');
                if (pathname === '/static/client-config.js') {
                    response.setHeader('Content-Type', 'text/javascript');
                    return response.end('window.MEDIA_CATALOG_CLIENT={native:true,platform:"android"};');
                }
                const relative = pathname === '/' ? 'static/index.html' : pathname.startsWith('/layouts/') ? 'static' + pathname : pathname.slice(1);
                const file = path.resolve(root, relative);
                if (!file.startsWith(path.join(root, 'static') + path.sep)) { response.statusCode = 404; return response.end(); }
                response.setHeader('Content-Type', ({ '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png' })[path.extname(file)] || 'text/html');
                response.end(await fs.readFile(file));
            } catch (_) { response.statusCode = 404; response.end(); }
        });
        await new Promise(resolve => assets.listen(0, '127.0.0.1', resolve));
        const ui = `http://127.0.0.1:${assets.address().port}`;
        browserServer = await chromium.launchServer({ headless: true,
            executablePath: process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe', args: ['--disable-gpu'] });
        browser = await chromium.connect(browserServer.wsEndpoint());
        for (const profile of profiles) {
            const context = await browser.newContext({ viewport: profile.viewport, acceptDownloads: true });
            if (profile.native) await installRemoteSelectionNative(context);
            page = await context.newPage(); page.setDefaultTimeout(15000);
            page.on('pageerror', error => errors.push({ profile: profile.name, message: error.message }));
            let writes = 0;
            page.on('request', request => {
                if (request.url().startsWith(api + '/api/access/keys') && request.method() !== 'GET') writes++;
            });
            await page.goto(profile.native ? ui : api);
            if (profile.native) {
                await page.locator('#entry-remote').click(); await page.locator('#server-url').fill(api);
                await page.locator('#connection-submit').click();
            }
            await page.waitForFunction(() => window.catalogClient?.state === 'authentication' && !document.getElementById('connection-submit').disabled);
            await page.locator('#owner-password').fill('e2e-test-password'); await page.locator('#connection-submit').click();
            await page.waitForFunction(() => window.app && catalogClient.state === 'ready');
            await page.locator('#catalog-menu-toggle').click(); await page.locator('#catalog-menu a[data-page="settings"]').click();
            await category('api-keys'); await page.locator('#api-key-new').waitFor({ state: 'visible' });
            await page.locator('#api-key-new').click();
            assert.equal(await page.locator('.api-key-matrix tbody tr').count(), 6);
            assert.deepEqual(await page.locator('.api-key-matrix thead th').allTextContents(), ['Médiatípus', 'Olvasás', 'Hozzáadás', 'Szerkesztés', 'Törlés']);
            const identity = profile.name + '-client';
            await page.locator('#api-key-id').fill(identity); await checkbox('game', 'create').check();
            assert.equal(await checkbox('game', 'read').isChecked(), false);
            assert.equal(await checkbox('game', 'update').isChecked(), false);
            assert.equal(await checkbox('game', 'delete').isChecked(), false);
            assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
            if (profile.viewport.width < 720) {
                await page.setViewportSize({ width: 320, height: 700 });
                assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
                await page.evaluate(() => scrollTo(0, 0));
                await page.screenshot({ path: path.join(output, profile.name + '-matrix-320.png'), fullPage: true });
                await page.setViewportSize(profile.viewport);
            }
            await page.evaluate(() => scrollTo(0, 0));
            await page.screenshot({ path: path.join(output, profile.name + '-matrix.png'), fullPage: true });
            await page.locator('#api-key-save').evaluate(button => { button.click(); button.click(); });
            await page.locator('#api-key-token').waitFor();
            const token = await page.locator('#api-key-token').inputValue();
            assert.ok(token.length > 32);
            assert.equal(writes, 1);
            assert.equal(await page.evaluate(secret => [...Object.values(localStorage), ...Object.values(sessionStorage), location.href]
                .some(value => value.includes(secret)), token), false);
            const downloadEvent = page.waitForEvent('download'); await page.locator('#api-key-download').click();
            const download = await downloadEvent; const stream = await download.createReadStream();
            let encoded = ''; for await (const chunk of stream) encoded += chunk.toString('utf8');
            const connection = JSON.parse(encoded);
            assert.ok(connection.token === token, 'Downloaded token must match the one-time display');
            assert.equal(connection.id, identity); assert.equal(connection.server_url, api);
            assert.deepEqual(connection.permissions.game, ['create']);
            assert.deepEqual(Object.keys(connection.permissions), ['game'], 'Unchecked media rows must be absent from API payloads');
            assert.equal(new Date(connection.expires_at).getUTCFullYear(), new Date().getUTCFullYear() + 10);
            assert.equal('token_sha256' in connection, false);
            await page.evaluate(() => scrollTo(0, 0));
            await page.screenshot({ path: path.join(output, profile.name + '-one-time-save.png'), fullPage: true, mask: [page.locator('#api-key-token')] });
            await category('appearance');
            assert.equal(await page.locator('#api-key-token').count(), 0);
            await category('api-keys'); await page.locator(`[data-key-edit="${identity}"]`).waitFor();
            assert.equal(await page.locator('#api-key-token').count(), 0);
            await page.locator(`[data-key-edit="${identity}"]`).click();
            assert.equal(await page.locator('#api-key-id').getAttribute('readonly'), '');
            assert.equal(await checkbox('game', 'create').isChecked(), true);
            assert.equal(await checkbox('game', 'read').isChecked(), false);
            await checkbox('game', 'update').check();
            await page.locator('#api-key-save').click(); await page.locator('#api-key-editor').waitFor({ state: 'detached' });
            const unchangedExpiry = await page.evaluate(async identity => {
                const data = await (await catalogClient.fetch('/api/access/keys')).json();
                return data.keys.find(key => key.id === identity).expires_at;
            }, identity);
            assert.equal(unchangedExpiry, connection.expires_at, 'Permission-only edits must preserve expiry seconds and milliseconds');
            await page.locator(`[data-key-edit="${identity}"]`).click();
            await checkbox('game', 'create').uncheck(); await checkbox('game', 'read').check();
            await checkbox('game', 'update').check(); await checkbox('game', 'delete').check();
            await page.locator('#api-key-expiry').fill('2040-01-02T03:04');
            await page.locator('#api-key-save').click(); await page.locator('#api-key-editor').waitFor({ state: 'detached' });
            assert.equal(await page.locator('#api-key-token').count(), 0);
            const metadata = await page.evaluate(async () => (await (await catalogClient.fetch('/api/access/keys')).json()));
            const key = metadata.keys.find(value => value.id === identity);
            assert.deepEqual(key.permissions.game, ['read', 'update', 'delete']);
            assert.equal(new Date(key.expires_at).getUTCFullYear(), 2040);
            assert.equal('token' in key, false); assert.equal('token_sha256' in key, false);
            const session = await fetch(api + '/api/auth/session', { headers: { Authorization: 'Bearer ' + token } });
            assert.equal(session.status, 200);
            const beforeCancel = writes;
            page.once('dialog', dialog => dialog.dismiss()); await page.locator(`[data-key-revoke="${identity}"]`).click();
            assert.equal(writes, beforeCancel);
            page.once('dialog', dialog => dialog.accept()); await page.locator(`[data-key-revoke="${identity}"]`).click();
            await page.locator(`.api-key-card[data-key-id="${identity}"] [data-state="revoked"]`).waitFor();
            assert.equal(await page.locator(`[data-key-edit="${identity}"]`).count(), 0);
            assert.equal(await page.locator(`[data-key-revoke="${identity}"]`).count(), 0);
            assert.equal((await fetch(api + '/api/auth/session', { headers: { Authorization: 'Bearer ' + token } })).status, 401);
            await page.evaluate(() => scrollTo(0, 0));
            await page.screenshot({ path: path.join(output, profile.name + '-revoked.png'), fullPage: true });
            if (profile.viewport.width < 720) {
                await page.setViewportSize({ width: 320, height: 700 });
                assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
            }
            results.push({ profile: profile.name, passed: true,
                checks: ['real owner authentication', 'six server media types', 'independent CRUD grants', '10 year default expiry',
                    'one-time token and download', 'no browser credential storage', 'navigation clears token', 'edit expiry and permissions',
                    'permission-only edit preserves exact expiry', 'revoke confirmation', 'revoked token rejected', 'responsive width'] });
            await context.close(); page = null;
        }
        assert.deepEqual(errors, []);
    } catch (error) {
        results.push({ passed: false, message: error.stack });
        await page?.screenshot({ path: path.join(output, 'failure.png'), fullPage: true, mask: [page.locator('#api-key-token')] }).catch(() => {});
        console.error(error.message);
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
        if (assets) await new Promise(resolve => { assets.close(resolve); assets.closeAllConnections?.(); });
        await fs.writeFile(path.join(output, 'fixture-diagnostics.txt'), diagnostics.join(''));
        const report = { generated_at: new Date().toISOString(), real_authenticated_api: true,
            native_selection_fixture: true, owner_data_accessed: false, passed: results.filter(result => result.passed).length,
            failed: results.filter(result => !result.passed).length, page_errors: errors, results };
        await fs.writeFile(path.join(output, 'results.json'), JSON.stringify(report, null, 2));
        process.stdout.write(JSON.stringify({ passed: report.passed, failed: report.failed, output }) + '\n', () => process.exit(report.failed ? 1 : 0));
    }
})();
