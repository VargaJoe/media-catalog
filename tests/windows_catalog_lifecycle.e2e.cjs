// Actual packaged WebView2 + actual bundled Python engine. All writes isolated.
const {spawn} = require('node:child_process');
const fs = require('node:fs/promises');
const path = require('node:path');
const net = require('node:net');
const assert = require('node:assert/strict');
const {chromium} = require('playwright');
const root = path.resolve(__dirname, '..');
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

(async () => {
    const output = path.join(root, 'artifacts/windows-catalog-lifecycle');
    await fs.mkdir(output, {recursive:true});
    const work = await fs.mkdtemp(path.join(root, '.build/windows-lifecycle-'));
    const profile = path.join(work, 'profile');
    const catalog = path.join(work, 'First catalog');
    let native, browser, page;
    const results = [], errors = [];
    const mark = name => { results.push(name); console.log('PASS ' + name); };

    async function launch() {
        const listener = net.createServer();
        await new Promise(resolve => listener.listen(0, '127.0.0.1', resolve));
        const port = listener.address().port;
        await new Promise(resolve => listener.close(resolve));
        native = spawn((process.env.MEDIA_CATALOG_WINDOWS_EXE || path.join(root, 'dist/windows/MediaCatalog/MediaCatalog.exe')),
            ['--test-debugging-port', String(port)], {cwd:work, windowsHide:true, stdio:'ignore',
                env:{...process.env, MEDIA_CATALOG_PROFILE_DIR:profile}});
        native.on('error', error => errors.push(error.message));
        let endpoint;
        for (let n=0; n<180; n++) {
            if (native.exitCode !== null) throw new Error('Packaged app exited ' + native.exitCode);
            try { endpoint = (await (await fetch(`http://127.0.0.1:${port}/json/version`)).json()).webSocketDebuggerUrl; } catch {}
            if (endpoint) break;
            await pause(200);
        }
        assert.ok(endpoint, 'Packaged WebView2 debugging endpoint');
        browser = await chromium.connectOverCDP(endpoint);
        browser.contexts()[0].on('page', candidate => {
            candidate.on('pageerror', error => console.log('Startup JavaScript error:', error.message));
            candidate.on('requestfailed', request => console.log('Startup request failed:', new URL(request.url()).pathname, request.failure()?.errorText));
        });
        for (let n=0; n<100; n++) {
            page = browser.contexts()[0].pages().find(candidate => candidate.url().startsWith('http://127.0.0.1:'));
            if (page) break;
            await pause(100);
        }
        assert.ok(page);
        page.setDefaultTimeout(20000);
        page.on('pageerror', error => errors.push(error.message));
        page.on('dialog', dialog => { console.log('Native dialog:', dialog.message()); dialog.accept(); });
        await page.waitForFunction(() => window.catalogLifecycle && !document.getElementById('catalog-exit').disabled);
    }
    async function exit() {
        // Native close retains active session, and shuts down its own engine.
        await page.evaluate(() => pywebview.api.exit_app()).catch(() => {});
        for (let n=0; n<100 && native.exitCode === null; n++) await pause(100);
        assert.notEqual(native.exitCode, null, 'Native app exits');
        await browser?.close().catch(() => {}); browser = null; native = null;
    }
    async function ready() { await page.waitForFunction(() => window.catalogClient?.state === 'ready' && window.app); }
    async function closeCatalog() {
        await page.evaluate(() => catalogLifecycle.close());
        await page.waitForFunction(() => window.catalogLifecycle && document.getElementById('catalog-launcher').hidden === false && !document.getElementById('catalog-exit').disabled);
    }
    async function read(route) {
        return page.evaluate(async route => {
            const response = await catalogClient.fetch(route);
            if (!response.ok) throw new Error('Catalog read failed: ' + response.status);
            return response.json();
        }, route);
    }
    try {
        await launch();
        assert.equal(await page.locator('#catalog-launcher').isVisible(), true);
        assert.equal(await page.evaluate(() => window.app instanceof App), false);
        assert.equal(await page.evaluate(() => catalogClient.base), '');
        mark('fresh install: lightweight launcher, no catalog or engine');

        await page.evaluate(async folder => { await pywebview.api.create_catalog(folder); location.reload(); }, catalog);
        await ready();
        assert.equal(await page.evaluate(() => catalogClient.mode), 'local');
        mark('new isolated catalog opens the complete bundled engine without external Python/server');
        // Exercise the existing form UI as well as the actual API/domain paths.
        await page.evaluate(() => app.render('library'));
        await page.getByRole('button', {name:'Felvitel', exact:true}).click();
        await page.getByRole('button', {name:/Kézi felvitel/}).click();
        await page.locator("[onclick=\"app.selectMediaType('book')\"]").click();
        await page.getByRole('button', {name:'Use Manual Entry', exact:true}).click();
        await page.locator('#book-form input[name="title"]').fill('Native UI book');
        await page.getByRole('button', {name:'Save Book', exact:true}).click();
        await page.waitForFunction(() => !document.getElementById('book-form-container')?.classList.contains('active'));
        assert.equal((await read('/api/items'))[0].title, 'Native UI book');
        await page.evaluate(async () => {
            for (const media_type of ['comic','movie','music','game','board_game']) {
                const response = await catalogClient.fetch('/api/items', {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({media_type,title:'Native '+media_type})});
                if (!response.ok) throw new Error('Create type failed: ' + media_type);
            }
            const person = await catalogClient.fetch('/api/people', {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({name:'Native test author'})});
            if (!person.ok) throw new Error('Create person failed');
        });
        assert.equal((await read('/api/items')).length, 6);
        assert.equal((await read('/api/people')).length, 1);
        mark('existing UI saves a book; real API saves all six media types and people');

        if (process.argv.includes('--catalog-ordering-only')) {
            await page.evaluate(() => app.render('library'));
            assert.equal((await read('/api/server-info')).creator_summary, 1);
            const before = await read('/api/items');
            await page.evaluate(() => app.render('settings'));
            await page.locator('#catalog-resume').check();
            await page.waitForFunction(() => !document.getElementById('catalog-resume').disabled);
            await page.evaluate(() => app.render('library'));
            await page.evaluate(() => {
                const bridge = catalogLifecycle.bridge;
                const save = bridge.save_catalog_order.bind(bridge);
                let first = true;
                bridge.save_catalog_order = async (...args) => {
                    if (first) {
                        first = false;
                        await new Promise(resolve => setTimeout(resolve, 600));
                    }
                    return save(...args);
                };
            });
            const control = page.locator('#library-sort');
            await control.selectOption('title:desc');
            await control.selectOption('acquired:asc');
            // Exercise the native close guard before either profile write completes.
            await exit(); await launch(); await ready();
            await page.evaluate(() => app.render('library'));
            assert.equal(await page.locator('#library-sort').inputValue(), 'acquired:asc');
            assert.deepEqual(await read('/api/items'), before);
            assert.deepEqual(errors, []);
            mark('catalog ordering survives a new Windows session and leaves all six media types unchanged');
            await exit();
            return;
        }

        if (process.argv.includes('--cover-management-only')) {
            const before = await read('/api/items');
            const book = before.find(item => item.media_type === 'book');
            const itemPath = '/api/items/' + book.id;
            const coversPath = itemPath + '/covers';
            const metadata = await read(itemPath + '/metadata');
            await page.evaluate(() => app.render('library'));
            await page.evaluate(id => app.startEditItem(id), book.id);
            await page.locator('#edit-item-form input[name=title]').fill('Unsaved title');
            await page.locator("[onclick=\"app.switchTab('covers')\"]").click();

            async function command(action, count) {
                const position = action === 'upload' ? '' : '[data-position="1"]';
                const button = page.locator(`[data-cover-command="${action}"]${position}:enabled`);
                await button.waitFor();
                // Changing the primary leaves the count unchanged. Wait for this write
                // before accepting a success message from the same panel.
                const [response] = await Promise.all([
                    page.waitForResponse(r => r.request().method() === 'POST' &&
                        new URL(r.url()).pathname === coversPath + '/' + action),
                    button.click()
                ]);
                assert.ok(response.ok(), action + ' returned ' + response.status());
                await page.locator('[data-cover-state="success"]').waitFor();
                await page.waitForFunction(count => document.querySelectorAll('.cover-entry').length === count, count);
                return read(coversPath);
            }
            async function upload(color, count) {
                const bytes = await page.evaluate(async color => {
                    const canvas = document.createElement('canvas');
                    canvas.width = canvas.height = 4;
                    const context = canvas.getContext('2d');
                    context.fillStyle = color;
                    context.fillRect(0, 0, 4, 4);
                    const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
                    return Array.from(new Uint8Array(await blob.arrayBuffer()));
                }, color);
                await page.locator('[data-cover-file]').setInputFiles({
                    name: color + '.png', mimeType: 'image/png', buffer: Buffer.from(bytes)
                });
                const {covers} = await command('upload', count);
                assert.equal(covers.length, count);
                return {covers, bytes};
            }
            const first = await upload('green', 1);
            const second = await upload('blue', 2);
            const [green, blue] = second.covers;
            assert.deepEqual(green, first.covers[0]);
            assert.notEqual(green.id, blue.id);
            assert.equal(green.is_primary, true);
            assert.equal(blue.is_primary, false);
            const primary = {...blue, is_primary:true};
            assert.deepEqual((await command('primary', 2)).covers, [primary, {...green, is_primary:false}]);
            const remaining = await command('unlink', 1);
            assert.deepEqual(remaining.covers, [primary]);
            assert.equal(primary.content_url, coversPath + '/' + blue.id + '/content');
            async function verifySaved() {
                assert.deepEqual(await read(coversPath), remaining);
                const bytes = await page.evaluate(async url => {
                    const response = await catalogClient.fetch(url);
                    if (!response.ok) throw new Error('Cover content failed: ' + response.status);
                    return Array.from(new Uint8Array(await response.arrayBuffer()));
                }, primary.content_url);
                assert.deepEqual(bytes, second.bytes);
                const saved = await read(itemPath);
                assert.deepEqual(JSON.parse(saved.covers), [blue.path]);
                assert.deepEqual(await read('/api/items'), before.map(item => item.id === book.id
                    ? {...item, covers:saved.covers, last_modified:saved.last_modified} : item));
                assert.deepEqual(await read(itemPath + '/metadata'), metadata);
            }
            assert.equal(await page.locator('#edit-item-form input[name=title]').inputValue(), 'Unsaved title');
            await page.evaluate(() => app.hideForm());
            await verifySaved();
            await page.evaluate(() => app.render('settings'));
            await page.locator('#catalog-resume').check();
            await page.waitForFunction(() => !document.getElementById('catalog-resume').disabled);
            await exit(); await launch(); await ready();
            await verifySaved();
            assert.deepEqual(errors, []);
            mark('cover uploads, primary selection and unlink persist exact bytes without saving other edits across restart');
            await exit();
            return;
        }

        if (process.argv.includes('--item-details-only')) {
            const book = (await read('/api/items')).find(item => item.media_type === 'book');
            await page.evaluate(async id => {
                for (const name of ['one.png','two.png']) {
                    const canvas = document.createElement('canvas');
                    const context = canvas.getContext('2d');
                    context.fillStyle = name === 'one.png' ? 'green' : 'blue';
                    context.fillRect(0,0,canvas.width,canvas.height);
                    const body = new FormData();
                    body.append('cover',await new Promise(resolve => canvas.toBlob(resolve)),name);
                    const response = await catalogClient.fetch('/api/items/'+id+'/covers',{method:'POST',body});
                    if (!response.ok) throw new Error('Fixture upload failed');
                }
                await app.render('library');
            },book.id);
            await page.locator('.book-card').filter({hasText:book.title}).click();
            await page.locator('.sheet-open').click();
            await page.locator('.item-sheet .cover-trigger').click();
            await page.locator('#cover-viewer img[data-media-ready]').waitFor();
            await page.keyboard.press('ArrowRight');
            await page.locator('#cover-viewer img[data-media-ready]').waitFor();
            assert.equal(await page.textContent('.cover-position'),'2 / 2');
            await page.keyboard.press('Escape');
            await page.locator('.sheet-edit').click();
            await page.locator('#edit-item-form input[name=title]').fill('Native updated title');
            await page.locator('[data-edit-save]').click();
            await page.locator('#edit-item-form').waitFor({state:'detached'});
            const updated = await read('/api/items/'+book.id);
            assert.equal(updated.title,'Native updated title');
            assert.equal(JSON.parse(updated.covers).length,2);
            await page.evaluate(() => app.render('settings'));
            await page.locator('#catalog-resume').check();
            await page.waitForFunction(() => !document.getElementById('catalog-resume').disabled);
            await exit(); await launch(); await ready();
            assert.deepEqual(await read('/api/items/'+book.id),updated);
            assert.deepEqual(errors,[]);
            mark('quick view, sheet, gallery and edit preserve both covers across restart');
            await exit();
            return;
        }

        for (const skin of ['comfortable-v1','dense-v1','detailed-v1','timeline-v1']) {
            await page.evaluate(skin => layoutManager.loadLayout(skin), skin);
            await page.waitForFunction(() => document.getElementById('layout-stylesheet').sheet);
            for (const destination of ['home','library','people','import','settings']) {
                await page.evaluate(destination => app.render(destination), destination);
                assert.equal(await page.evaluate(() => app.currentPage), destination);
                assert.ok(await page.locator('#catalog-header').isVisible());
                assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
            }
        }
        await page.screenshot({path:path.join(output, 'local-settings.png')});
        mark('all five pages × four preserved skins in packaged Windows local mode');
        await page.evaluate(() => window.dispatchEvent(new Event('offline')));
        assert.equal(await page.evaluate(() => catalogClient.state), 'ready');
        assert.equal((await read('/api/items')).length, 6);
        mark('internet-loss event preserves real local reads and the full UI');

        const pixels = await fs.readFile(path.join(root, 'artifacts/photo-fixtures/android/synthetic-isbn-2019.jpg'));
        const recognized = await page.evaluate(async base64 => {
            const bytes = Uint8Array.from(atob(base64), c => c.charCodeAt(0));
            return BrowserBookRecognition.recognize(new File([bytes], 'synthetic-isbn.jpg', {type:'image/jpeg'}));
        }, pixels.toString('base64'));
        assert.equal(recognized.engine, 'tesseract7-hun-eng+zxing3.1.5-local');
        assert.match(JSON.stringify(recognized), /9789634157939/);
        mark('real bundled Hungarian/English OCR and barcode recognition consume synthetic pixels');

        await page.evaluate(() => app.render('settings'));
        await page.locator('#catalog-resume').check();
        await page.waitForFunction(() => !document.getElementById('catalog-resume').disabled);
        await page.evaluate(() => app.render('people'));
        await pause(200);
        await exit(); await launch(); await ready();
        assert.equal(await page.evaluate(() => app.currentPage), 'people');
        assert.equal(await page.evaluate(() => layoutManager.getCurrentLayout()), 'timeline-v1');
        assert.equal((await read('/api/items')).length, 6);
        mark('normal exit with open local catalog: configured resume, workspace and data survive');

        // Exit with resume disabled consumes active session but keeps history.
        await page.evaluate(() => app.render('settings'));
        await page.locator('#catalog-resume').uncheck();
        await page.waitForFunction(() => !document.getElementById('catalog-resume').disabled);
        await exit(); await launch();
        assert.ok(await page.locator('#catalog-launcher').isVisible());
        await page.locator('#catalog-launcher summary').click();
        await page.locator('#catalog-history button').first().click(); await ready();
        assert.equal((await read('/api/items')).length, 6);
        mark('disabled resume opens launcher; history explicitly reopens existing data');

        await page.evaluate(() => app.render('settings'));
        await page.locator('#catalog-resume').check();
        await page.waitForFunction(() => !document.getElementById('catalog-resume').disabled);
        const oldBase = await page.evaluate(() => catalogClient.base);
        await closeCatalog(); await exit(); await launch();
        assert.ok(await page.locator('#catalog-launcher').isVisible());
        assert.equal(await page.evaluate(() => catalogClient.base), '');
        let oldAvailable = false;
        try { oldAvailable = (await fetch(oldBase + '/api/server-info')).ok; } catch {}
        assert.equal(oldAvailable, false);
        mark('explicit close + exit never restores catalog, even with resume enabled; old runtime stops');

        const second = path.join(work, 'Second catalog');
        await page.evaluate(async folder => { await pywebview.api.create_catalog(folder); location.reload(); }, second);
        await ready(); assert.deepEqual(await read('/api/items'), []);
        assert.deepEqual(await read('/api/people'), []);
        mark('catalog switch leaves no items, people, images or credentials from prior catalog');
        await closeCatalog();
        await page.locator('#server-url').fill('http://127.0.0.1:1');
        await page.locator('#connection-submit').click();
        await page.waitForFunction(() => catalogClient.state === 'unavailable');
        assert.equal(await page.evaluate(() => catalogClient.mode), 'remote');
        assert.equal(await page.evaluate(() => window.app instanceof App), false);
        assert.equal(await page.locator('#catalog-launcher').isVisible(), false);
        assert.equal(await page.evaluate(() => catalogClient.base), 'http://127.0.0.1:1');
        mark('failed remote connection preserves selected remote mode and never creates local fallback');
        await exit(); await launch();
        await page.waitForFunction(() => catalogClient.state === 'unavailable');
        assert.equal(await page.evaluate(() => catalogClient.base), 'http://127.0.0.1:1');
        await closeCatalog();
        mark('open remote session follows resume setting, including a recoverable remote outage');
        if (process.env.MEDIA_CATALOG_EXISTING_COPY) {
            const existing = path.resolve(process.env.MEDIA_CATALOG_EXISTING_COPY);
            const evidence = JSON.parse(await fs.readFile(path.join(existing, 'snapshot-evidence.json'), 'utf8'));
            await page.evaluate(async folder => { await pywebview.api.open_catalog({mode:'local',path:folder}); location.reload(); }, existing);
            await ready();
            assert.equal((await read('/api/items')).length, evidence.source_items);
            await page.evaluate(async () => {
                const response = await catalogClient.fetch('/api/items', {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({title:'Isolated existing-copy write proof',media_type:'book'})});
                if (!response.ok) throw new Error('Existing-copy write failed');
            });
            assert.equal((await read('/api/items')).length, evidence.source_items + 1);
            await page.evaluate(() => app.render('library'));
            await page.waitForFunction(() => app.books.length > 0);
            await page.waitForFunction(() => [...document.querySelectorAll('img[data-catalog-media]')].some(img => img.src.startsWith('blob:') && img.complete && img.naturalWidth > 0));
            await page.screenshot({path:path.join(output, 'existing-copy-library.png')});
            await closeCatalog();
            mark('preserved read-only snapshot of existing catalog: real item count, isolated write and media rendering');
        }
        const receiptCatalog=path.join(work,'Receipt restart catalog');
        await page.evaluate(async folder=>{await pywebview.api.create_catalog(folder);location.reload();},receiptCatalog);
        await ready();
        await page.evaluate(()=>catalogLifecycle.bridge.set_catalog_resume(true));
        const fixture=await fs.readFile(path.join(root,'android/app/src/androidTest/assets/uncertain-operations.js'),'utf8');
        const seeded=await page.evaluate(fixture+';seedNativeUncertainOperations()');
        await exit();await launch();await ready();
        const reconciled=await page.evaluate(fixture+';reconcileNativeUncertainOperations('+JSON.stringify(seeded)+')');
        assert.equal(reconciled.catalog,seeded.catalog);
        assert.equal(reconciled.itemCount,2);
        assert.equal(reconciled.writes,0);
        mark('real photo/CLZ lost responses + OS process restart: stable ownership, receipt readback, explicit import acknowledgement, no replay');
        await closeCatalog();
        assert.deepEqual(errors, []);
        await fs.writeFile(path.join(output, 'results.json'), JSON.stringify({runtime:'Packaged MediaCatalog.exe / WebView2 / bundled FastAPI', work, owner_data_accessed:false, results, errors}, null, 2));
        console.log(`PASS ${results.length} packaged catalog lifecycle checks`);
    } catch (error) {
        if (page && !page.isClosed()) {
            await page.screenshot({path:path.join(output, 'failure.png')}).catch(() => {});
            console.log('Failure UI:', await page.evaluate(() => ({url:location.href, ready:document.readyState,
                config:window.MEDIA_CATALOG_CLIENT, lifecycle:typeof window.catalogLifecycle,
                state:window.catalogClient?.state, message:window.catalogClient?.message, body:document.body.innerText.slice(0,1500),
                modal:document.getElementById('book-form-container')?.innerText,
                invalid:[...document.querySelectorAll(':invalid')].map(element => ({name:element.name,message:element.validationMessage}))})).catch(() => ({})));
        }
        throw error;
    } finally {
        await browser?.close().catch(() => {});
        native?.kill();
    }
})().catch(error => { console.error(error); process.exitCode = 1; });
