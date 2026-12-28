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

        const types = {
            book:{edition:'Próbakiadás'},comic:{grade:'Near mint'},movie:{episode_count:24},
            music:{tracks_json:'[{"disc":1,"title":"Mintafelvétel"}]'},
            board_game:{min_players:2}, game:{developer:'Mintastúdió'}
        };
        const items = [];
        const covers = JSON.stringify([{path:'covers/fixture.png'},'covers/absent.png']);
        const links = 'https://example.test/one\nOld text';
        for (const [media_type,meta] of Object.entries(types)) {
            const item = await api('/api/items','POST',{media_type,title:'Minta ' + media_type,
                subtitle:'Első kiadás', authors:'Teszt Elek', publisher:'Mintakiadó', publication_year:2024,
                location:'A polc', rating:0, quantity:0, covers, links, notes:'Megjegyzés', reading_dates:'["2026-03-01"]'});
            await api('/api/items/'+item.id+'/metadata','PUT',meta);
            items.push(item);
        }
        const itemUrl = '/api/items/'+items[0].id;
        await api('/api/items/'+items[5].id+'/ownerships','POST',{key:'test-store', store:'SampleShop',platform:'PC'});
        browser = await chromium.launch({headless:true,executablePath:process.env.CHROME_PATH});
        const page = await browser.newPage();
        page.setDefaultTimeout(8000);
        const errors = [], writes = [], alerts = [];
        page.on('pageerror', e => errors.push(e.message));
        page.on('dialog', async d => { alerts.push(d.message()); await d.accept(); });
        await page.goto(base);
        await page.fill('#owner-password','e2e-test-password');
        await page.click('#connection-submit');
        await page.waitForFunction(() => catalogClient.state === 'ready');
        await page.click('#catalog-menu-toggle');
        await page.click('#catalog-drawer a[data-page="library"]');
        await page.waitForFunction(() => app.books.length === 6);
        page.on('request', r => {if (['PUT','POST','DELETE'].includes(r.method())) writes.push(r.url());});
        const card = i => page.locator('.book-card').filter({hasText:items[i].title}).first();
        const click = selector => page.locator(selector).click();
        const sheet = page.locator('.item-sheet');
        const open = async i => {
            await card(i).click();
            await page.waitForFunction(id => app.selectedBook?.id === id,items[i].id);
            assert.equal(await page.locator('.library-detail-panel [onclick*="deleteBook"]').count(),0);
            await click('.sheet-open');
            await sheet.waitFor();
        };
        const back = async () => assert.equal(await page.evaluate(() => mediaCatalogHandleBack()),true);
        const edit = async () => {
            await click('.sheet-edit');
            await page.locator('[data-edit-save]:enabled').waitFor();
        };
        for (const width of [1440,390,320]) {
            await page.setViewportSize({width,height:800});
            for (const [i,item] of items.entries()) {
                await open(i);
                if (i===5) await sheet.getByText('SampleShop').waitFor();
                const text = await sheet.innerText();
                for (const value of ['Teszt Elek','0/10','2026-03-01','Old text','Utolsó módosítás',
                    ['Próbakiadás','Near mint','Epizódok','Mintafelvétel','Min. játékosszám','Mintastúdió'][i]]) {
                    assert.ok(text.includes(value),item.media_type+' '+value);
                }
                assert.equal(await sheet.locator('a').count(),1);
                assert.equal(await sheet.locator('input,textarea,select').count(),0);
                assert.equal(await sheet.locator('#sheet-actions button').isVisible(),false);
                assert.equal(await sheet.evaluate(el => [el,...el.querySelectorAll('.sheet-scroll,.sheet-bar')].every(x=>x.scrollWidth<=x.clientWidth+1)),true);
                if (!i) {
                    await click('[aria-controls="sheet-actions"]');
                    await back();
                    await click('.item-sheet .cover-trigger');
                    await page.locator('#cover-viewer img[data-media-ready]').waitFor();
                    await page.keyboard.press('+');
                    assert.equal(await page.textContent('[data-cover-action=reset]'),'150%');
                    await page.keyboard.press('ArrowRight');
                    await page.getByText('Ez a kép nem érhető el.').waitFor();
                    await back();
                    assert.ok(await sheet.isVisible());
                    assert.ok(await page.locator('.item-sheet .cover-trigger:focus').count());
                    if (process.env.DETAILS_EVIDENCE) await page.screenshot({path:path.join(process.env.DETAILS_EVIDENCE,'sheet-'+width+'.png')});
                }
                await page.keyboard.press('Escape');
                assert.ok(await page.locator('.sheet-open:focus').count());
                await back();
            }
        }
        assert.deepEqual(writes,[]);
        await page.setViewportSize({width:1280,height:840});
        // A pending preview must not replace the item that owns the open sheet.
        await card(0).click();
        await page.waitForFunction(id => app.selectedBook?.id === id,items[0].id);
        const delayPath = '**/api/items/'+items[1].id+'/metadata';
        let resume;
        const gate = new Promise(resolve => { resume = resolve; });
        await page.route(delayPath, async route => { await gate; await route.continue(); });
        const pending = page.waitForRequest(delayPath);
        await card(1).click();
        await pending;
        await click('.sheet-open');
        await sheet.waitFor();
        resume();
        await page.waitForLoadState('networkidle');
        await page.unroute(delayPath);
        assert.equal(await page.evaluate(() => app.selectedBook.id),items[0].id);
        await back();
        await back();
        await open(0);
        await edit();
        const editor = page.locator('#edit-item-form');
        assert.equal(await editor.locator('input[type=number][name=rating]').inputValue(),'0');
        await page.getByRole('button',{name:'Linkek',exact:true}).click();
        await page.fill('#item-links',links+'\njavascript:bad');
        await click('[data-edit-save]');
        assert.deepEqual(writes,[]);
        await page.fill('#item-links',links+'\nhttps://example.test/added');
        await click('[data-edit-save]');
        await editor.waitFor({state:'detached'});
        await page.waitForFunction(() => !document.querySelector('#book-form-container.active') && app.books.length === 6);
        const saved = await api(itemUrl);
        assert.equal(saved.rating,0);
        assert.equal(saved.covers,covers);
        assert.deepEqual(JSON.parse(saved.links),['https://example.test/one','Old text','https://example.test/added']);
        await click('.sheet-open');
        await edit();
        await page.locator('.tab-button[onclick*="covers"]').click();
        const unlink = '[data-cover-command="unlink"][data-position="0"]';
        await page.locator(unlink).waitFor();
        const updated = JSON.stringify([...JSON.parse(covers),'covers/later.png']);
        await api(itemUrl,'PUT',{covers:updated});
        await click(unlink);
        await page.locator('[data-cover-state="conflict"]').waitFor();
        assert.equal((await api(itemUrl)).covers,updated);
        await back();
        await click('.sheet-open');
        await edit();
        await page.locator('.tab-button[onclick*="covers"]').click();
        await click(unlink);
        await page.locator('[data-cover-state="success"]').waitFor();
        await click('[data-edit-save]');
        await editor.waitFor({state:'detached'});
        assert.deepEqual(JSON.parse((await api(itemUrl)).covers),['covers/absent.png','covers/later.png']);
        await click('.sheet-open');
        await edit();
        await editor.locator('input[name=title]').fill('Unsent draft');
        await page.evaluate(() => catalogClient.setState('unavailable','Fixture offline'));
        await page.click('#connection-retry');
        await page.waitForFunction(() => catalogClient.state === 'ready');
        assert.equal(await editor.locator('input[name=title]').inputValue(),'Unsent draft');
        await page.getByRole('button',{name:'Cancel',exact:true}).click();
        await open(0);
        await edit();
        assert.equal(await editor.locator('input[name=title]').inputValue(),items[0].title);
        await page.evaluate(() => catalogClient.clear());
        await editor.waitFor({state:'detached'});
        assert.deepEqual(errors,[]);
        console.log('PASS: six families, three sizes, read-only navigation, gallery, links, concurrent and individual cover changes');
    } finally {
        if (backend) backend.kill();
        await browser?.close();
    }
})().catch(error=>{console.error(error);process.exitCode=1;});
