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
            board_game:{min_players:2}, game:{developer:'Mintastúdió',platform:'PC',multiplayer:'2–4 játékos'}
        };
        const titles = {book:'A szél térképe', comic:'Holdjárók', movie:'Távoli partok',
            music:'Hajnali fény', board_game:'A folyó városai', game:'Csillagösvény'};
        const items = [];
        const covers = JSON.stringify([{path:'covers/fixture.png'},'covers/absent.png']);
        const links = 'https://example.test/one\nOld text';
        for (const [media_type,meta] of Object.entries(types)) {
            const extra = media_type === 'book' ? {
                series:'Északi utak', issue_no:'2', genre:'Kalandregény', language:'magyar', pages:312,
                format:'Keménytáblás', original_title:'The Wind Atlas', original_language:'angol',
                printed_by:'Mintanyomda', characters:'Mira és Áron'
            } : media_type === 'game' ? {
                genre:'Stratégia', language:'magyar', format:'Digitális', acquisition_source:'SampleShop',
                acquisition_date:'2025-11-08', tags:'Űrkutatás', condition:'Új'
            } : {};
            const item = await api('/api/items','POST',{media_type,title:titles[media_type],
                ...extra,
                subtitle:'Első kiadás', authors:'Teszt Elek', publisher:'Mintakiadó', publication_year:2024,
                location:'A polc', rating:0, quantity:0, covers, links, notes:'Megjegyzés', reading_dates:'["2026-03-01"]'});
            await api('/api/items/'+item.id+'/metadata','PUT',meta);
            items.push(item);
        }
        const itemUrl = '/api/items/'+items[0].id;
        const person = await api('/api/people','POST',{name:'Minta Réka'});
        await api('/api/items/'+items[5].id+'/ownerships','POST',{key:'test-store', store:'SampleShop',platform:'PC'});
        browser = await chromium.launch({headless:true,executablePath:process.env.CHROME_PATH});
        const page = await browser.newPage();
        page.setDefaultTimeout(8000);
        const errors = [], writes = [], alerts = [];
        page.on('pageerror', e => errors.push(e.message));
        page.on('dialog', async d => { alerts.push(d.message()); await d.accept(); });
        for (const resource of ['/', '/static/index.html', '/static/app.js', '/static/item-rows.css']) {
            const response = await fetch(base + resource);
            assert.equal(response.status, 200);
            assert.match(response.headers.get('cache-control') || '', /no-cache/, resource);
        }
        // Simulate a pre-update page loading the new app without its row helpers.
        await page.route(base+'/', async route => {
            const response = await route.fetch();
            const body = (await response.text()).replace(/<script src="\/static\/item-rows\.js[^"]*"><\/script>/, '');
            await route.fulfill({response,body});
        }, {times:1});
        await page.goto(base+'/#home', {waitUntil:'commit'});
        await page.waitForURL(base+'/?refreshClient=1#home');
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
        const evidence = async name => {
            if (process.env.DETAILS_EVIDENCE && page.viewportSize().width === 1440)
                await page.screenshot({path:path.join(process.env.DETAILS_EVIDENCE,name+'.png')});
        };
        const open = async i => {
            await card(i).click();
            await page.waitForFunction(id => app.selectedBook?.id === id,items[i].id);
            const preview = page.locator('.library-detail-panel');
            assert.equal(await preview.locator('form,input,textarea,select,.sheet-edit,[onclick*="deleteBook"],[onclick*="startEdit"]').count(),0);
            await preview.locator('#book-authors-section-panel .book-authors').waitFor();
            assert.equal(await preview.locator('.detail-panel-actions button').count(),2);
            assert.ok(await preview.locator('.detail-panel-actions .shelf-item').isVisible());
            assert.ok(await preview.locator('.sheet-open').evaluate(el => el.offsetWidth < el.parentElement.offsetWidth * .75));
            assert.ok(await preview.getByRole('button',{name:'Részletek',exact:true}).isVisible());
            const quickText = await preview.innerText();
            for (const value of ['Alapadatok','A polc','0/10','Darabszám:','2026-03-01','Megjegyzés',
                ['Próbakiadás','Near mint','Epizódok','Mintafelvétel','Min. játékosszám','Mintastúdió'][i]]) {
                assert.ok(quickText.includes(value), 'Missing preview field: '+value);
            }
            if (i===0) {
                for (const value of ['Északi utak','Mintanyomda','The Wind Atlas'])
                    assert.ok(quickText.includes(value),value);
                await evidence('book-quick');
            }
            if (i===5) {
                await evidence('game-quick');
                if (process.env.DETAILS_EVIDENCE && page.viewportSize().width === 1440) {
                    await preview.locator('.detail-panel-scroll').evaluate(el => { el.scrollTop = el.scrollHeight; });
                    await evidence('game-quick-bottom');
                }
            }
            await click('.sheet-open');
            await sheet.waitFor();
        };
        const back = async () => assert.equal(await page.evaluate(() => mediaCatalogHandleBack()),true);
        const edit = async () => {
            await click('.sheet-edit');
            await page.locator('[data-edit-save]:enabled').waitFor();
        };
        // A burst of selections must leave the last item visible.
        await page.locator('.book-card').nth(items.length - 1).waitFor();
        const lastTitle = await page.locator('.book-card').nth(1).locator('h3').innerText();
        await page.locator('.book-card').evaluateAll(cards => {
            for (let i=0; i<14; i++) cards[i % cards.length].click();
        });
        await page.locator('.library-detail-panel.open').getByRole('heading', {name:lastTitle, exact:true}).waitFor();
        await click('.library-detail-panel .btn-close-panel');
        for (const width of [1440,390,320]) {
            await page.setViewportSize({width,height:800});
            for (const [i,item] of items.entries()) {
                await open(i);
                const ids = await page.evaluate(()=>app.getTabsForMediaType(app.selectedBook.media_type).map(tab=>tab.id));
                const picker = sheet.locator('.section-picker select');
                const narrow = width < 856;
                assert.equal(await picker.isVisible(),narrow);
                assert.equal(await sheet.getByRole('tablist').isVisible(),!narrow);
                assert.deepEqual(await picker.locator('option').evaluateAll(nodes=>nodes.map(x=>x.value)),ids);
                assert.deepEqual(await sheet.locator('[data-sheet-tab]').evaluateAll(nodes=>nodes.map(x=>x.dataset.sheetTab)),ids);
                const choose = id => narrow ? picker.selectOption(id) : sheet.locator('[data-sheet-tab="'+id+'"]').click();
                let text = '';
                for (const id of ids) {
                    await choose(id);
                    assert.equal(await picker.inputValue(),id);
                    assert.ok(await sheet.evaluate(el => [...el.querySelectorAll('.sheet-tabs,.section-picker,.sheet-scroll')]
                        .every(x=>x.scrollWidth<=x.clientWidth+1)),item.media_type+' '+id+' '+width);
                    if (id==='game-details') {
                        await sheet.getByRole('tabpanel').getByText('SampleShop').waitFor();
                        await evidence('game-details');
                    }
                    const visible = sheet.getByRole('tabpanel');
                    assert.equal(await visible.count(),1);
                    assert.equal(await visible.getAttribute('id'),'sheet-panel-'+id);
                    text += await visible.innerText();
                }
                await choose('main');
                for (const value of ['Teszt Elek','0/10','2026-03-01','Old text','Utolsó módosítás',
                    ['Próbakiadás','Near mint','Epizódok','Mintafelvétel','Min. játékosszám','Mintastúdió'][i]]) {
                    assert.ok(text.includes(value),item.media_type+' '+value);
                }
                assert.equal(await sheet.locator('a').count(),1);
                assert.equal(await sheet.locator('input,textarea,select:not(.section-picker select)').count(),0);
                assert.equal(await sheet.locator('#sheet-actions button:visible').count(),0);
                assert.equal(await sheet.locator('#sheet-actions .shelf-item').count(),1);
                assert.equal(await sheet.evaluate(el => [el,...el.querySelectorAll('.sheet-scroll,.sheet-bar')].every(x=>x.scrollWidth<=x.clientWidth+1)),true);
                if (!i) {
                    await click('[aria-controls="sheet-actions"]');
                    await back();
                    await click('.item-sheet [role=tabpanel]:visible .cover-trigger');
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
        await page.setViewportSize({width:1440,height:800});
        await open(5);
        await sheet.getByRole('tab',{selected:true}).press('ArrowRight');
        assert.equal(await sheet.getByRole('tab',{selected:true}).innerText(),'Játékadatok');
        await edit();
        assert.equal(await page.locator('.tab-button.active').innerText(),'Játékadatok');
        assert.ok(await page.locator('#game-details-tab').isVisible());
        assert.equal(await page.locator('#item-media-type').isVisible(),false);
        assert.equal(await page.locator('select[name=media_type]').count(),1);
        await evidence('game-editor');
        await back();
        await back();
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
        await click('[data-row-add=links]');
        const newLink = editor.locator('[data-row-field=url]').last();
        await newLink.fill('javascript:bad');
        await click('.tab-button[onclick*="main"]');
        await click('[data-edit-save]');
        assert.deepEqual(writes,[]);
        assert.ok(await newLink.isVisible());
        assert.equal(await newLink.getAttribute('aria-invalid'),'true');
        await newLink.fill('https://example.test/added');
        await editor.locator('[data-row-field=label]').last().fill('Kiadó');
        await evidence('links-editor');
        await click('.tab-button[onclick*="credits"]');
        await editor.getByLabel('Személy hozzáadása').selectOption(String(person.id));
        await editor.locator('.contributor-item select').selectOption('illustrator');
        await editor.locator('.contributor-item input').fill('Borító');
        assert.equal(await editor.locator('[data-row-field=name]').inputValue(),'Mira és Áron');
        await click('[data-row-add=characters]');
        await editor.locator('[data-row-field=name]').last().fill('Anna');
        await editor.locator('[data-row-field=note]').last().fill('Fordító');
        await evidence('credits-editor');
        await click('[data-edit-save]');
        await editor.waitFor({state:'detached'});
        await page.waitForFunction(() => !document.querySelector('#book-form-container.active') && app.books.length === 6);
        const saved = await api(itemUrl);
        assert.equal(saved.rating,0);
        assert.equal(saved.covers,covers);
        assert.deepEqual(JSON.parse(saved.links),['https://example.test/one','Old text',{url:'https://example.test/added',label:'Kiadó'}]);
        assert.deepEqual(JSON.parse(saved.characters),['Mira és Áron',{name:'Anna',note:'Fordító'}]);
        assert.equal((await api(itemUrl+'/people'))[0].role_type,'illustrator');
        await click('.sheet-open');
        await click('[data-sheet-tab="credits"]');
        const credits = sheet.getByRole('tabpanel');
        assert.match(await credits.innerText(),/Mira és Áron[\s\S]*Anna[\s\S]*Fordító/);
        await click('[data-sheet-tab="links"]');
        assert.equal(await sheet.locator('a').count(),2);
        assert.match(await sheet.getByRole('tabpanel').innerText(),/Kiadó/);
        await click('[data-sheet-tab="covers"]');
        await edit();
        assert.ok(await page.locator('#covers-tab').isVisible());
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
        const changeType = type => editor.locator('#item-media-type').selectOption(type);
        const beforeSwitch = writes.length;
        await editor.locator('input[name=title]').fill('Közös cím');
        for (const type of ['comic','music','board_game','game','book','movie']) {
            await changeType(type);
            assert.equal(await editor.locator('input[name=title]').inputValue(),'Közös cím');
            const labels = await page.evaluate(type=>app.getTabsForMediaType(type).map(t=>t.label), type);
            assert.deepEqual(await page.locator('.tabs .tab-button').allTextContents(),labels);
        }
        await click('.tab-button[onclick*="production"]');
        await editor.locator('input[name=meta_runtime]').fill('121');
        await click('.tab-button[onclick*="credits"]');
        assert.equal(await editor.locator('textarea[name=characters]').count(),0);
        assert.equal(await editor.locator('.contributor-item select').inputValue(),'illustrator');
        await editor.locator('.contributor-item select').selectOption('actor');
        await editor.locator('.contributor-item input').fill('Mira');
        await editor.locator('[data-row-field=note]').last().fill('Rendező');
        await editor.locator('[data-item-rows=characters] [data-row-remove]').first().click();
        await click('.tab-button[onclick*="links"]');
        await editor.locator('[data-item-rows=links] [data-row-remove]').nth(1).click();
        await editor.locator('[data-row-field=label]').last().fill('Stúdió');
        assert.equal(writes.length,beforeSwitch);
        await click('[data-edit-save]');
        await editor.waitFor({state:'detached'});
        const changed = await api(itemUrl);
        assert.equal(changed.media_type,'movie');
        assert.equal(changed.title,'Közös cím');
        assert.equal((await api(itemUrl+'/people'))[0].character_name,'Mira');
        assert.deepEqual(JSON.parse(changed.characters),[{name:'Anna',note:'Rendező'}]);
        assert.deepEqual(JSON.parse(changed.links),['https://example.test/one',{url:'https://example.test/added',label:'Stúdió'}]);
        const meta = await api(itemUrl+'/metadata');
        assert.equal(meta.edition,'Próbakiadás');
        assert.equal(String(meta.runtime),'121');
        await click('.sheet-open');
        await click('[data-sheet-tab=production]');
        assert.match(await sheet.getByRole('tabpanel').innerText(),/121/);
        await click('[data-sheet-tab=credits]');
        await edit();
        await editor.locator('.contributor-item button').click();
        await page.setViewportSize({width:320,height:740});
        const editorPicker = page.locator('#book-form-container .section-picker select');
        assert.equal(await editorPicker.inputValue(),'credits');
        for (const id of ['credits','links']) {
            await editorPicker.selectOption(id);
            assert.ok(await editor.locator('#'+id+'-tab').isVisible());
            assert.ok(await editor.evaluate(el=>el.scrollWidth <= el.clientWidth+1));
        }
        await click('[data-edit-save]');
        await editor.waitFor({state:'detached'});
        assert.deepEqual(await api(itemUrl+'/people'),[]);
        assert.equal((await api(itemUrl)).links,changed.links);
        await page.setViewportSize({width:1280,height:840});
        await back();
        await open(5);
        await edit();
        await changeType('book');
        await click('[data-edit-save]');
        await editor.locator('[data-type-notice]').filter({hasText:'nem módosítható'}).waitFor();
        assert.equal((await api('/api/items/'+items[5].id)).media_type,'game');
        await back();
        await back();
        await page.evaluate(()=>app.showAddItemForm('comic'));
        const create = page.locator('#item-form');
        await create.locator('[name=title]').fill('Új film');
        await create.locator('#item-media-type').selectOption('movie');
        await click('.tab-button[onclick*="production"]');
        await create.locator('[name=meta_runtime]').fill('82');
        await click('.tab-button[onclick*="credits"]');
        await click('[data-row-add=characters]');
        await create.locator('[data-row-field=name]').fill('Lili');
        await click('.tab-button[onclick*="links"]');
        await click('[data-row-add=links]');
        await create.locator('[data-row-field=url]').fill('https://example.test/film');
        await create.locator('[type=submit]').click();
        await create.waitFor({state:'detached'});
        const added = (await api('/api/items')).find(item=>item.title==='Új film');
        assert.equal(added.media_type,'movie');
        assert.equal(JSON.parse(added.characters)[0].name,'Lili');
        assert.deepEqual(JSON.parse(added.links),['https://example.test/film']);
        assert.equal(String((await api('/api/items/'+added.id+'/metadata')).runtime),'82');
        await card(5).click();
        await click('.sheet-open');
        await edit();
        await page.evaluate(() => catalogClient.clear());
        await editor.waitFor({state:'detached'});
        assert.deepEqual(errors,[]);
        console.log('PASS: six families, three sizes, read-only navigation, gallery, editable links and credits, type changes, cover changes');
    } finally {
        if (backend) backend.kill();
        await browser?.close();
    }
})().catch(error=>{console.error(error);process.exitCode=1;});
