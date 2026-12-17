// Actual packaged WebView2 and bundled Python; generated private profile/catalog only.
const {spawn, spawnSync} = require('node:child_process');
const {randomUUID, createHash} = require('node:crypto');
const fs = require('node:fs/promises');
const net = require('node:net');
const path = require('node:path');
const assert = require('node:assert/strict');
const {chromium} = require('playwright');
const root = path.resolve(__dirname, '..');
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const pendingKey = 'media-catalog.personal.pending.v1';

(async () => {
    assert.equal(process.platform, 'win32', 'This acceptance test requires packaged Windows WebView2');
    const version = (await fs.readFile(path.join(root, 'VERSION'), 'utf8')).trim();
    const executable = path.resolve(process.env.MEDIA_CATALOG_WINDOWS_EXE ||
        path.join(root, 'dist/windows', version, 'MediaCatalog/MediaCatalog.exe'));
    await fs.access(executable);
    await fs.mkdir(path.join(root, '.build'), {recursive:true});
    const work = await fs.mkdtemp(path.join(root, '.build/windows-personal-tracking-'));
    const profile = path.join(work, 'profile'), catalog = path.join(work, 'Generated personal catalog');
    const evidence = path.join(work, 'evidence');
    await fs.mkdir(evidence);
    const results = [], errors = [], screenshots = [];
    let native, browser, page, retiredPort, catalogId, recovery;
    const mark = name => {results.push(name); console.log('PASS ' + name);};
    const listen = (server, port=0) => new Promise((resolve, reject) => {
        server.once('error', reject); server.listen(port, '127.0.0.1', resolve);
    });
    const closeServer = server => new Promise(resolve => server ? server.close(resolve) : resolve());

    async function launch() {
        const allocation = net.createServer(); await listen(allocation);
        const debugPort = allocation.address().port; await closeServer(allocation);
        native = spawn(executable, ['--test-debugging-port', String(debugPort)], {
            cwd:work, windowsHide:true, stdio:'ignore',
            env:{...process.env, MEDIA_CATALOG_PROFILE_DIR:profile},
        });
        native.on('error', error => errors.push(error.message));
        let endpoint;
        for (let attempt=0; attempt<180; attempt++) {
            if (native.exitCode !== null) throw new Error('Packaged application exited: ' + native.exitCode);
            try {
                const response = await fetch(`http://127.0.0.1:${debugPort}/json/version`);
                endpoint = (await response.json()).webSocketDebuggerUrl;
            } catch {}
            if (endpoint) break;
            await pause(200);
        }
        assert.ok(endpoint, 'Packaged WebView2 exposes its test CDP endpoint');
        browser = await chromium.connectOverCDP(endpoint);
        for (let attempt=0; attempt<100; attempt++) {
            page = browser.contexts()[0].pages().find(candidate => candidate.url().startsWith('http://127.0.0.1:'));
            if (page) break;
            await pause(100);
        }
        assert.ok(page, 'Actual packaged local WebView page');
        page.setDefaultTimeout(20000);
        page.on('pageerror', error => errors.push(error.message));
        page.on('dialog', dialog => dialog.accept());
        await page.waitForFunction(() => window.catalogLifecycle && !document.getElementById('catalog-exit').disabled);
    }
    async function ready() {
        await page.waitForFunction(() => window.catalogClient?.state === 'ready' && window.app);
    }
    async function exit() {
        await page.evaluate(() => pywebview.api.exit_app()).catch(() => {});
        for (let attempt=0; attempt<120 && native.exitCode === null; attempt++) await pause(100);
        assert.notEqual(native.exitCode, null, 'Native exit stops its bundled local runtime');
        await browser.close().catch(() => {}); browser = null; native = null; page = null;
    }
    async function api(endpoint, method='GET', body) {
        return page.evaluate(async ({endpoint, method, body}) => {
            const response = await catalogClient.fetch(endpoint, {method, headers:{'Content-Type':'application/json'},
                ...(body === undefined ? {} : {body:JSON.stringify(body)})});
            const data = await response.json();
            if (!response.ok) throw new Error(`Catalog API ${method} ${endpoint}: ${response.status} ${JSON.stringify(data)}`);
            return data;
        }, {endpoint, method, body});
    }
    async function exactCommand(body) {
        return page.evaluate(async body => {
            const response = await catalogClient.fetch('/api/tracking/commands', {
                method:'POST', headers:{'Content-Type':'application/json'}, body,
            });
            const data = await response.json();
            if (!response.ok) throw new Error('Exact personal command failed: ' + response.status);
            return data;
        }, body);
    }
    const command = async (operation, payload) => (await api('/api/tracking/commands', 'POST', {
        request_id:randomUUID(), catalog_id:catalogId, operation, payload,
    })).result;
    async function show(destination, expected) {
        await page.evaluate(destination => app.render(destination), destination);
        await page.waitForFunction(({destination, expected}) => window.app.currentPage === (destination === 'lists' ? 'collections' : destination) &&
            document.getElementById('personal-content')?.innerText.includes(expected), {destination, expected});
    }

    try {
        await launch();
        assert.ok(await page.locator('#catalog-launcher').isVisible());
        await page.evaluate(async folder => {await pywebview.api.create_catalog(folder); location.reload();}, catalog);
        await ready();
        assert.equal(await page.evaluate(() => catalogClient.mode), 'local');
        catalogId = (await api('/api/tracking/info')).catalog_id;
        assert.match(catalogId, /^[0-9a-f-]{36}$/);
        mark('fresh isolated catalog runs the actual bundled tracking engine');

        const book = await api('/api/items', 'POST', {media_type:'book', title:'Windows isolated book', pages:240});
        const tv = await api('/api/items', 'POST', {media_type:'movie', title:'Windows isolated TV', format:'TV series'});
        const board = await api('/api/items', 'POST', {media_type:'board_game', title:'Windows isolated board game'});
        await api(`/api/items/${tv.id}/metadata`, 'PUT', {is_tv_series:true, episode_count:3});
        await api(`/api/items/${board.id}/metadata`, 'PUT', {min_players:2, max_players:4});
        const bookTarget = (await api('/api/tracking/items/' + book.id)).target;
        const tvTarget = (await api('/api/tracking/items/' + tv.id)).target;
        const boardTarget = (await api('/api/tracking/items/' + board.id)).target;
        assert.equal(tvTarget.profile.id, 'tv_series');
        assert.equal(boardTarget.profile.can_complete, false);

        // A real UI write also exercises pre-POST native journal persistence/ack.
        const unknownNote = 'Windows unknown historical reading';
        await page.evaluate(id => app.personalItem(id), book.id);
        const top = () => page.locator('.personal-dialog').last();
        await top().locator('[data-personal=new-entry]').click();
        await top().locator('[name=kind]').selectOption('completed');
        await top().locator('[name=occurred_precision]').selectOption('unknown');
        await top().locator('[name=note]').fill(unknownNote);
        const dialogs = await page.locator('.personal-dialog').count();
        await top().locator('button[type=submit]').click();
        await page.waitForFunction(count => document.querySelectorAll('.personal-dialog').length < count, dialogs);
        const originalEntry = (await api('/api/tracking/history?target_id=' + bookTarget.id)).items.find(e => e.note === unknownNote);
        assert.ok(originalEntry); assert.equal(originalEntry.occurred.precision, 'unknown');
        assert.equal(originalEntry.occurred.value, null);
        await page.evaluate(() => app.render('history'));
        await command('create_cycle', {target_id:bookTarget.id, label:'First completed reading', unit:'page', total:240, status:'completed'});
        const repeat = await command('create_cycle', {target_id:bookTarget.id, label:'Second reading', unit:'page', total:240});
        await command('create_checkpoint', {cycle_id:repeat.id, unit:'page', amount:80,
            occurred:{precision:'month', value:'2026-11', timezone:'Europe/Budapest'}});
        const repeatDetail = await api('/api/tracking/cycles/' + repeat.id);
        assert.equal(repeatDetail.progress.amount, 80);
        assert.equal((await api('/api/tracking/items/' + book.id)).cycles.length, 2);
        const boardCycle = await command('create_cycle', {target_id:boardTarget.id, label:'Repeated board sessions', unit:'session'});
        await command('create_entry', {target_id:boardTarget.id, cycle_id:boardCycle.id, kind:'session', note:'Generated board session'});
        mark('UI unknown-date history, two reading cycles/page 80 and open-ended board session');

        const episodes = [];
        for (let index=0; index<3; index++) episodes.push(await command('create_component', {
            target_id:tvTarget.id, kind:'episode', title:'Known episode ' + (index + 1), position:index,
        }));
        const tvCycle = await command('create_cycle', {target_id:tvTarget.id, label:'TV rewatch', unit:'episode', total:3});
        await command('bulk_complete', {cycle_id:tvCycle.id, component_ids:[episodes[0].id, episodes[2].id],
            occurred:{precision:'day', value:'2026-11-30', timezone:'Europe/Budapest'}});
        const tvProgress = (await api('/api/tracking/cycles/' + tvCycle.id)).progress;
        assert.equal(tvProgress.amount, 2); assert.equal(tvProgress.next_component_id, episodes[1].id);
        const list = await command('create_list', {name:'Windows mixed personal list', kind:'goal'});
        const members = [tvTarget, boardTarget, bookTarget].map((target, index) => ({
            target_id:target.id, component_id:null, note:'Membership note ' + index,
        }));
        await command('set_list_members', {id:list.id, expected_revision:list.revision, members});
        const savedList = await api('/api/tracking/lists/' + list.id);
        assert.deepEqual(savedList.members.map(m => ({target_id:m.target_id, component_id:m.component_id, note:m.note})), members);
        mark('TV first/third completion leaves second next; mixed list retains order and membership notes');

        const requestId = randomUUID(), pendingNote = 'Windows exact uncertain command';
        const body = ' \n' + JSON.stringify({request_id:requestId, catalog_id:catalogId, operation:'create_entry',
            payload:{target_id:bookTarget.id, kind:'session', occurred:{precision:'unknown', value:null, timezone:null}, note:pendingNote}}, null, 2) + ' \n';
        const rawJournal = ' \n' + JSON.stringify([{catalog_id:catalogId, body, server:'Generated Windows catalog'}]) + ' \n';
        await page.evaluate(async ({key, value}) => {
            const adapter = CatalogIdentity.storage(), expected = await adapter.getItem(key);
            await adapter.setItem(key, value, expected);
            if ((await pywebview.api.load_operation_markers())[key] !== value) throw new Error('Native journal readback differs');
        }, {key:pendingKey, value:rawJournal});
        const committed = await exactCommand(body); // Retain journal to simulate a lost acknowledgement.
        assert.equal(committed.catalog_id, catalogId);
        assert.equal(JSON.parse(await fs.readFile(path.join(profile, 'catalog-operations.json'), 'utf8'))[pendingKey], rawJournal);
        await page.evaluate(() => catalogLifecycle.bridge.set_catalog_resume(true));
        await show('progress', 'Windows isolated book');
        await page.waitForFunction(async () => (await pywebview.api.load_catalog_session()).active?.page === 'progress');
        const oldBase = await page.evaluate(() => catalogClient.base);
        const oldIdentity = await page.evaluate(() => catalogClient.catalogIdentity);
        await exit();
        // Occupy only this test's retired local runtime port to prove address independence.
        retiredPort = net.createServer(socket => socket.destroy());
        await listen(retiredPort, Number(new URL(oldBase).port));
        await launch(); await ready();
        assert.notEqual(await page.evaluate(() => catalogClient.base), oldBase);
        assert.equal(await page.evaluate(() => catalogClient.catalogIdentity), oldIdentity);
        assert.equal((await api('/api/tracking/info')).catalog_id, catalogId);
        assert.equal(await page.evaluate(() => app.currentPage), 'progress');
        const recovered = await page.evaluate(key => CatalogIdentity.storage().getItem(key), pendingKey);
        assert.equal(recovered, rawJournal); assert.equal(JSON.parse(recovered)[0].body, body);
        assert.equal((await api('/api/tracking/cycles/' + repeat.id)).progress.amount, 80);
        assert.deepEqual((await api('/api/tracking/lists/' + list.id)).members.map(m => m.note), members.map(m => m.note));
        await closeServer(retiredPort); retiredPort = null;
        recovery = {request_id:requestId, exact_body_sha256:createHash('sha256').update(body).digest('hex'), changed_runtime_port:true};
        mark('native process restart changes runtime port, preserves catalog UUID/page/data and exact pending body');

        await show('history', pendingNote);
        await page.locator('#personal-notices [data-personal=retry-pending]').click();
        await page.waitForFunction(key => CatalogIdentity.storage().getItem(key) === '[]', pendingKey);
        const replay = await exactCommand(body);
        assert.equal(replay.result.id, committed.result.id);
        const reconciled = (await api('/api/tracking/history?target_id=' + bookTarget.id)).items.filter(e => e.note === pendingNote);
        assert.equal(reconciled.length, 1);
        const deleted = await command('delete_entry', {id:originalEntry.id, expected_revision:originalEntry.revision});
        assert.ok(!(await api('/api/tracking/history?target_id=' + bookTarget.id)).items.some(e => e.id === originalEntry.id));
        await command('restore_entry', {id:originalEntry.id, expected_revision:deleted.revision});
        assert.ok((await api('/api/tracking/history?target_id=' + bookTarget.id)).items.some(e => e.id === originalEntry.id));
        mark('UI reconciliation plus exact UUID replay keeps one entry; history delete/restore preserves original identity');

        for (const width of [1440, 320]) {
            await page.setViewportSize({width, height:1000});
            for (const [destination, expected] of [['history', unknownNote], ['progress', book.title], ['lists', list.name]]) {
                await show(destination, expected);
                assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), true,
                    `${destination} fits ${width}px`);
                const screenshot = `${destination}-${width}.png`; screenshots.push(screenshot);
                await page.screenshot({path:path.join(evidence, screenshot), fullPage:true});
            }
        }
        mark('real packaged History/Progress/Lists render saved records at 1440px and 320px without horizontal overflow');
        assert.deepEqual(errors, []);
        await exit();
    } catch (error) {
        errors.push(error.stack || String(error));
        if (page && !page.isClosed()) await page.screenshot({path:path.join(evidence, 'failure.png'), fullPage:true}).catch(() => {});
        throw error;
    } finally {
        if (native?.exitCode === null && page && !page.isClosed()) await page.evaluate(() => pywebview.api.exit_app()).catch(() => {});
        for (let attempt=0; attempt<40 && native?.exitCode === null; attempt++) await pause(100);
        await browser?.close().catch(() => {});
        if (native?.pid && native.exitCode === null) spawnSync('taskkill.exe', ['/PID', String(native.pid), '/T', '/F'], {windowsHide:true, stdio:'ignore'});
        await closeServer(retiredPort);
        await fs.writeFile(path.join(evidence, 'results.json'), JSON.stringify({
            runtime:'Packaged MediaCatalog.exe / WebView2 / bundled Python', executable, work, profile, catalog,
            catalog_id:catalogId, owner_data_accessed:false, results, errors, screenshots, recovery,
        }, null, 2));
        console.log('Windows personal tracking evidence: ' + evidence);
    }
})().catch(error => {console.error(error); process.exitCode = 1;});
