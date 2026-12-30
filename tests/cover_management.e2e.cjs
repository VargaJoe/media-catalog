// Real browser + disposable authenticated API. No owner's catalog or external searches.
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const path = require('node:path');
const { chromium } = require('playwright');
const root = path.resolve(__dirname, '..');

(async () => {
    let backend, browser;
    try {
        backend = spawn(process.env.MEDIA_CATALOG_TEST_PYTHON || path.join(root, '.venv/Scripts/python.exe'),
            ['-u', path.join(__dirname, 'serve_remote_fixture.py')], {cwd: root, stdio: ['ignore', 'pipe', 'pipe']});
        let diagnostics = '';
        backend.stderr.on('data', data => { diagnostics += data; });
        const port = await new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error(diagnostics || 'Fixture startup timeout')), 30000);
            backend.once('error', reject);
            backend.once('exit', code => reject(new Error(`Fixture exited ${code}: ${diagnostics}`)));
            backend.stdout.on('data', data => {
                const match = String(data).match(/FIXTURE_PORT=(\d+)/);
                if (match) { clearTimeout(timer); resolve(Number(match[1])); }
            });
        });
        const base = `http://127.0.0.1:${port}`;
        for (let attempt = 0; attempt < 50; attempt++) {
            try { if ((await fetch(`${base}/api/server-info`)).ok) break; } catch (_) {}
            await new Promise(resolve => setTimeout(resolve, 100));
        }
        const login = await fetch(`${base}/api/auth/login`, {method: 'POST', headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({password: 'e2e-test-password', client: 'native'})});
        const token = (await login.json()).token;
        async function api(route, method = 'GET', body) {
            const response = await fetch(base + route, {method, headers: {Authorization: `Bearer ${token}`, 'Content-Type': 'application/json'},
                ...(body ? {body: JSON.stringify(body)} : {})});
            assert.ok(response.ok, await response.clone().text());
            return response.json();
        }

        const types = ['book','comic','movie','music','board_game','game'];
        const items = [];
        const legacy = [{path:'covers/fixture.png',label:'Original',other:{keep:0}},'covers/missing.png'];
        for (const media_type of types) {
            items.push(await api('/api/items','POST',{media_type,title:'Test '+media_type,
                covers:media_type==='book'?JSON.stringify(legacy):null}));
        }
        browser = await chromium.launch({headless:true,executablePath:process.env.CHROME_PATH});
        const page = await browser.newPage();
        page.setDefaultTimeout(15000);
        const errors = [], keys = [], alerts = [], updates = [];
        let creates = 0, rejectNext = false;
        page.on('pageerror', e => errors.push(e.message));
        page.on('dialog', async d => {
            if (d.type()==='alert') alerts.push(d.message());
            if (rejectNext) { rejectNext=false; await d.dismiss(); } else await d.accept();
        });
        page.on('request', r => {
            if (r.method()==='PUT') updates.push(r.url());
            if (r.method()==='POST' && r.url()===base+'/api/items') creates++;
            if (r.url().endsWith('/covers/upload')) keys.push(r.headers()['idempotency-key']);
        });
        await page.goto(base);
        await page.fill('#owner-password','e2e-test-password');
        await page.click('#connection-submit');
        await page.waitForFunction(() => catalogClient.state === 'ready' && window.app);
        await page.evaluate(() => app.render('library'));
        const manager = page.locator('.cover-manager');
        const click = (action, i) => manager.locator('[data-cover-command="'+action+'"]'+
            (i==null?'':'[data-position="'+i+'"]')).click();
        const state = name => page.locator('[data-cover-state="'+name+'"]').waitFor();
        const file = async color => {
            const bytes = await page.evaluate(async color => {
                const canvas = document.createElement('canvas');
                canvas.width=canvas.height=8;
                const c=canvas.getContext('2d'); c.fillStyle=color; c.fillRect(0,0,8,8);
                return Array.from(new Uint8Array(await (await new Promise(r=>canvas.toBlob(r))).arrayBuffer()));
            },color);
            return {name:'Cover '+color+'.png',mimeType:'image/png',buffer:Buffer.from(bytes)};
        };
        const select = async color => {
            await manager.locator('[data-cover-file]').setInputFiles(await file(color));
            await state('selected');
            assert.ok(await manager.locator('.cover-preview-row img').evaluate(img=>img.complete && img.naturalWidth===8));
        };
        const openCovers = async () => {
            await page.locator('.tab-button[onclick*="covers"]').waitFor({state:'attached'});
            const picker = page.locator('#book-form-container .section-picker select');
            if (await picker.isVisible()) await picker.selectOption('covers');
            else await page.locator('.tab-button[onclick*="covers"]').click();
        };
        const open = async item => {
            await page.evaluate(id=>app.startEditItem(id),item.id);
            await openCovers();
        };
        const close = () => page.evaluate(()=>app.hideForm());
        for (const [index,item] of items.entries()) {
            await page.setViewportSize(index % 2 ? {width:320,height:680} : {width:1280,height:800});
            await open(item);
            await state('ready');
            await select('green');
            const upload = manager.locator('[data-cover-command="upload"]');
            await upload.focus();
            await page.keyboard.press('Enter');
            await state('success');
            const itemPath = '/api/items/'+item.id;
            const uploaded = (await api(itemPath+'/covers')).covers.at(-1);
            assert.equal(uploaded.managed,true);
            assert.equal(await manager.evaluate(el=>el.scrollWidth <= el.clientWidth+1),true,'No overflow');
            if (item.media_type==='book') {
                assert.deepEqual(JSON.parse((await api(itemPath)).covers),[...legacy,uploaded.path]);
                await click('primary',2);
                await state('success');
                assert.deepEqual(JSON.parse((await api(itemPath)).covers),[uploaded.path,...legacy]);
                rejectNext=true;
                await click('unlink',1);
                assert.deepEqual(JSON.parse((await api(itemPath)).covers),[uploaded.path,...legacy]);
                await select('blue');
                await click('replace');
                await state('success');
                const latest = (await api(itemPath+'/covers')).covers[0];
                assert.notEqual(latest.id,uploaded.id);
                assert.deepEqual(JSON.parse((await api(itemPath)).covers),[latest.path,uploaded.path,...legacy]);
                await click('unlink',1);
                await state('success');
                assert.deepEqual(JSON.parse((await api(itemPath)).covers),[latest.path,...legacy]);
            }
            await close();
        }
        console.log('PASS all six types, keyboard, mobile, legacy metadata, promotion, replacement and confirmed unlink');
        // Lose the first response after a real commit. Replaying the same UUID must
        // reconcile that attachment without running the surrounding create again.
        for (const mediaType of ['game','book']) {
            const before=creates;
            await page.evaluate(type=>type==='book'?app.showAddBookForm():app.showAddItemForm(type),mediaType);
            const form = page.locator(mediaType==='book'?'#book-form':'#item-form');
            await form.locator('input[name=title]').first().fill('New '+mediaType);
            await openCovers();
            await manager.locator('[data-cover-file]').setInputFiles({name:'invalid.png',mimeType:'image/png',buffer:Buffer.from('bad')});
            await state('invalid');
            await select('purple');
            await page.route('**/covers/upload', async route=>{
                const response=await route.fetch();
                assert.equal(response.status(),201);
                await route.abort('failed');
            },{times:1});
            await form.evaluate(el=>{el.requestSubmit();el.requestSubmit();});
            await state('uncertain');
            await page.evaluate(() => catalogClient.setState('unavailable','Fixture offline'));
            await page.click('#connection-retry');
            await page.waitForFunction(()=>catalogClient.state==='ready');
            await state('uncertain');
            assert.equal(await form.count(),0);
            assert.equal(creates,before+1);
            const item=(await api('/api/items')).find(item=>item.title==='New '+mediaType);
            const saved=await api('/api/items/'+item.id+'/covers');
            assert.equal(saved.covers.length,1);
            await click('retry');
            await state('success');
            assert.ok(keys.at(-1));
            assert.equal(keys.at(-1),keys.at(-2));
            assert.deepEqual(await api('/api/items/'+item.id+'/covers'),saved);
            assert.equal(creates,before+1);
            await close();
        }
        console.log('PASS create once, invalid format, lost response and replay in both entry forms');
        await page.evaluate(()=>app.showAddItemForm('movie'));
        const newForm = page.locator('#item-form');
        await newForm.locator('input[name=title]').first().fill('Unconfirmed movie');
        await page.route('**/api/items', async route=>{
            if (route.request().method()!=='POST') return route.continue();
            await route.fetch();
            await route.abort('failed');
        },{times:1});
        await newForm.evaluate(el=>el.requestSubmit());
        await page.locator('[data-creation-notice]').waitFor();
        await newForm.evaluate(el=>el.requestSubmit());
        assert.equal(creates,3);
        assert.equal((await api('/api/items')).filter(row=>row.title==='Unconfirmed movie').length,1);
        await close();
        // Losing readback after an acknowledged write only needs another read.
        await open(items[1]);
        await state('ready');
        await select('red');
        await page.route('**/items/*/covers',route=>route.fulfill({status:503,body:'Unavailable'}),{times:1});
        await click('upload');
        await state('uncertain');
        const sent=keys.length;
        await click('retry');
        await state('success');
        assert.equal(keys.length,sent);
        await select('yellow');
        await page.route('**/covers/upload',async route=>{
            await route.fetch();
            await route.abort('failed');
        },{times:1});
        await click('replace');
        await state('uncertain');
        await click('reconcile');
        await state('ready');
        const latest=await api('/api/items/'+items[1].id);
        assert.equal(await page.evaluate(id=>app.books.find(row=>row.id===id).covers,items[1].id),latest.covers);
        await close();
        await page.evaluate(id=>{app.books.find(row=>row.id===id).item_instance='0'.repeat(32);},items[0].id);
        await open(items[0]);
        await state('error');
        assert.equal(await manager.locator('[data-cover-file]').count(),0);
        const beforeUpdates=updates.length;
        await page.evaluate(id=>app.updateBook(id,document.querySelector('#edit-item-form')),items[0].id);
        assert.match(alerts.pop(),/nyisd meg újra/);
        assert.equal(updates.length,beforeUpdates);
        await close();
        await page.evaluate(()=>{catalogClient.info.cover_actions=0;});
        await open(items[0]);
        assert.match(await manager.innerText(),/frissítsd/);
        assert.equal(await manager.locator('input[type=file]').count(),0);
        assert.deepEqual(errors,[]);
        assert.deepEqual(alerts,[]);
        console.log('PASS acknowledged readback recovery and older server notice');
    } finally {
        if (backend) backend.kill();
        await browser?.close();
    }
})().catch(error=>{console.error(error);process.exitCode=1;});
