// Actual packaged WebView2 + bundled Python, with an owned temporary local catalog.
const assert = require('node:assert/strict');
const {spawn, spawnSync} = require('node:child_process');
const {createHash} = require('node:crypto');
const fs = require('node:fs/promises');
const net = require('node:net');
const path = require('node:path');
const {chromium} = require('playwright');
const root = path.resolve(__dirname, '..');
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

(async () => {
    assert.equal(process.platform, 'win32');
    assert.ok(process.env.MEDIA_CATALOG_WINDOWS_EXE, 'Select an explicit freshly built preview executable');
    const executable = path.resolve(process.env.MEDIA_CATALOG_WINDOWS_EXE);
    await fs.access(executable);
    // The local preview must contain this revision's actual shared assets.
    for (const name of ['game-library.js', 'game-library.css', 'app.js', 'catalog-client.js',
        'skin-flow.js', 'skin-flow.css', 'skin-inspector.js', 'skin-format.js', 'skin-settings.js', 'skin-library.js', 'skin-archive.js', 'quick-view.js']) {
        const bundled = await fs.readFile(path.join(path.dirname(executable), '_internal/client-ui/static', name));
        const source = await fs.readFile(path.join(root, 'static', name));
        assert.equal(createHash('sha256').update(bundled).digest('hex'), createHash('sha256').update(source).digest('hex'));
    }
    const work = await fs.mkdtemp(path.join(root, '.build/windows-game-library-'));
    const profile = path.join(work, 'profile'), catalog = path.join(work, 'Synthetic local catalog');
    const evidence = path.join(work, 'evidence');
    await fs.mkdir(evidence);
    let native, browser, page;
    const errors = [], results = [];

    async function launch() {
        const allocation = net.createServer();
        await new Promise(resolve => allocation.listen(0, '127.0.0.1', resolve));
        const port = allocation.address().port;
        await new Promise(resolve => allocation.close(resolve));
        native = spawn(executable, ['--test-debugging-port', String(port)], {
            cwd:work, windowsHide:true, stdio:'ignore', env:{...process.env,MEDIA_CATALOG_PROFILE_DIR:profile}
        });
        let endpoint;
        for (let attempt=0; attempt<180; attempt++) {
            assert.equal(native.exitCode, null, 'Native preview remains running');
            try { endpoint = (await (await fetch(`http://127.0.0.1:${port}/json/version`)).json()).webSocketDebuggerUrl; } catch {}
            if (endpoint) break;
            await pause(200);
        }
        assert.ok(endpoint, 'Native WebView2 CDP endpoint');
        browser = await chromium.connectOverCDP(endpoint);
        for (let attempt=0; attempt<100; attempt++) {
            page = browser.contexts()[0].pages().find(candidate => candidate.url().startsWith('http://127.0.0.1:'));
            if (page) break;
            await pause(100);
        }
        assert.ok(page);
        page.setDefaultTimeout(60000);
        page.on('pageerror', error => errors.push(error.message));
        page.on('dialog', dialog => dialog.accept());
        await page.waitForFunction(() => window.catalogLifecycle && !document.getElementById('catalog-exit').disabled);
    }
    async function exit() {
        await page.evaluate(() => pywebview.api.exit_app()).catch(() => {});
        for (let attempt=0; attempt<100 && native.exitCode === null; attempt++) await pause(100);
        assert.notEqual(native.exitCode, null);
        await browser.close().catch(() => {});
        native = browser = page = null;
    }
    async function api(endpoint, method='GET', body) {
        return page.evaluate(async ({endpoint,method,body}) => {
            const response = await catalogClient.fetch(endpoint,{method,headers:{'Content-Type':'application/json'},
                ...(body===undefined?{}:{body:JSON.stringify(body)})});
            const result = await response.json();
            if (!response.ok) throw new Error('Synthetic native API failed: '+response.status);
            return result;
        },{endpoint,method,body});
    }
    async function library() {
        await page.evaluate(() => app.render('library'));
        await page.waitForFunction(() => app.currentPage==='library' && app.gameLibrarySummaryState==='ready');
    }
    async function open(id) {
        await page.evaluate(id => app.viewBook(id),id);
        assert.equal(await page.locator('.library-detail-panel form, #game-library-panel').count(),0);
        await page.locator('.sheet-open').click();
        await page.locator('[data-sheet-tab="game-details"]').click();
        await page.locator('.sheet-game-edit').click();
        await page.locator('#game-library-panel .game-ownership-heading').waitFor();
    }
    try {
        await launch();
        assert.ok(await page.locator('#catalog-launcher').isVisible());
        const {example, readFolder} = require('../scripts/build_skins.cjs');
        const bytes = require('../static/skin-archive.js').write(readFolder(example));
        await page.click('#entry-settings');
        await page.click('#settings-category-appearance');
        await page.locator('#skin-file').setInputFiles({
            name:'amber.vmcs',mimeType:'application/octet-stream',buffer:Buffer.from(bytes)
        });
        await page.click('#skin-apply');
        await page.waitForFunction(() => document.body.dataset.skin === 'vmcs-amber');
        const impressions = page.locator('[data-group=impressions]');
        await impressions.locator('summary').click();
        await impressions.locator('input[value=tags]').uncheck();
        await page.waitForFunction(() => layoutManager.library.native &&
            layoutManager.library.data.preferences['vmcs-amber']?.fields.includes('tags') === false);
        await page.waitForFunction(async () => (await pywebview.api.load_catalog_session()).preferences.layout === 'vmcs-amber');
        await page.evaluate(async folder => {await pywebview.api.create_catalog(folder);},catalog);
        await page.reload({waitUntil:'domcontentloaded'});
        await page.waitForFunction(() => window.catalogClient?.state==='ready' && window.app);
        assert.equal(await page.evaluate(() => catalogClient.mode),'local');
        assert.equal((await api('/api/server-info')).game_library_ui,1);
        const book=await api('/api/items','POST',{media_type:'book',title:'Synthetic protected native book'});
        const base=await api('/api/items','POST',{media_type:'game',title:'Synthetic native base',
            source_identity:{namespace:'synthetic:native',key:'base'},ownerships:[
                {key:'steam:pc',store:'Steam',platform:'PC',price:null,source_payload:{Bought:'x',date:null}},
                {key:'gog:xbox',store:'GOG',platform:'XBOX360'}]});
        const dlc=await api('/api/items','POST',{media_type:'game',title:'Synthetic native DLC',game:{is_dlc:true,base_game_id:null}});
        const originalBook=await api('/api/items/'+book.id);
        const origins=await api('/api/items/'+base.id+'/source-identities');
        await library();
        assert.match(await page.locator(`.book-card[onclick="app.viewBook(${base.id})"]`).innerText(),/Steam · PC/);
        await page.locator('#library-sidebar-toggle').click();
        await page.locator('#game-store-filter').selectOption('Steam');
        await page.locator('#game-platform-filter').selectOption('XBOX360');
        assert.equal(await page.locator('.book-card').count(),0,'Store/platform must share one ownership');
        await page.locator('#books-list .empty-state button').click();
        await open(base.id);
        let panel=page.locator('#game-library-panel');
        await panel.locator('[data-game-action="edit"][data-owner-key="steam:pc"]').click();
        await panel.locator('[name=price]').fill('0 EUR');
        await panel.locator('[data-game-form=ownership] button[type=submit]').click();
        await page.waitForFunction(() => app.gameLibrary.context?.notice?.includes('Mentve') && !app.gameLibrary.context.busy);
        const ownership= (await api('/api/items/'+base.id+'/ownerships')).find(value=>value.key==='steam:pc');
        assert.equal(ownership.price,'0 EUR');
        assert.equal(ownership.acquired_on,null);
        assert.deepEqual(ownership.source_payload,{Bought:'x',date:null});
        await page.screenshot({path:path.join(evidence,'native-game-details.png'),fullPage:true});
        await open(dlc.id);
        panel=page.locator('#game-library-panel');
        await panel.locator('[name=base_query]').fill('Synthetic native base');
        await panel.locator(`[data-game-action=choose-base][data-item-id="${base.id}"]`).click();
        await panel.locator('[data-game-form=details] button[type=submit]').click();
        await page.waitForFunction(() => app.gameLibrary.context?.notice?.includes('Mentve') && !app.gameLibrary.context.busy);
        assert.equal((await api('/api/items/'+dlc.id+'/game')).base_game_id,base.id);
        await library();
        await open(dlc.id);
        assert.deepEqual(await api('/api/items/'+book.id),originalBook);
        assert.deepEqual(await api('/api/items/'+base.id+'/source-identities'),origins);
        results.push('actual local WebView2/bundled Python, paired filters, ownership edit/raw preservation, DLC link, library reopen');
        await page.evaluate(() => catalogLifecycle.bridge.set_catalog_resume(true));
        await exit();
        await launch();
        await page.waitForFunction(() => window.catalogClient?.state==='ready' && window.app);
        await page.waitForFunction(() => document.body.dataset.skin === 'vmcs-amber');
        assert.equal(await page.locator('[data-group=impressions] input[value=tags]').isChecked(),false);
        results.push('native profile keeps the selected package and quick view choices across process restarts');
        assert.equal(await page.evaluate(() => catalogClient.mode),'local');
        assert.equal((await api('/api/items/'+dlc.id+'/game')).base_game_id,base.id);
        assert.equal((await api('/api/items/'+base.id+'/ownerships')).find(value=>value.key==='steam:pc').price,'0 EUR');
        await library();await open(base.id);
        await page.screenshot({path:path.join(evidence,'native-restarted-game.png'),fullPage:true});
        results.push('native process restart preserves ownerships, DLC link and source identities');
        await library();
        await page.click('#catalog-menu-toggle');
        await page.click('#catalog-drawer a[data-page=settings]');
        await page.click('#settings-category-appearance');
        const {pulsarNext} = require('../scripts/build_skins.cjs');
        const v2 = require('../static/skin-archive.js').write(readFolder(pulsarNext));
        await page.locator('#skin-file').setInputFiles({
            name:'pulsar.vmcs',mimeType:'application/octet-stream',buffer:Buffer.from(v2)
        });
        await page.click('#skin-apply');
        await page.waitForFunction(()=>document.body.dataset.skin === 'vmcs-pulsar-next');
        await page.locator('#skin-personal [data-control="rating.visible"]').uncheck();
        await page.click('#skin-personal [data-save]');
        await page.waitForFunction(()=>layoutManager.library.display('vmcs-pulsar-next')['rating.visible'] === false);
        await exit();
        await launch();
        await page.waitForFunction(()=>window.catalogClient?.state==='ready' && window.app);
        await page.waitForFunction(()=>document.body.dataset.skin === 'vmcs-pulsar-next');
        assert.equal(await page.evaluate(()=>layoutManager.library.display('vmcs-pulsar-next')['rating.visible']),false);
        assert.equal(await page.evaluate(async ()=>(await pywebview.api.load_catalog_session()).preferences.layout),'vmcs-amber');
        await library();
        await page.locator('#books-list .flow-card').first().waitFor();
        results.push('VMCS v2 selection and controls survive restart while the previous v1 choice stays available');
        assert.deepEqual(errors,[]);
        await fs.writeFile(path.join(evidence,'results.json'),JSON.stringify({passed:true,actual_native_runtime:true,
            owner_data_accessed:false,results,page_errors:errors},null,2));
        console.log(JSON.stringify({passed:true,actual_native_runtime:true,checks:results.length,evidence}));
    } finally {
        if (native) {
            if (page) await page.evaluate(() => pywebview.api.exit_app()).catch(()=>{});
            for(let attempt=0;attempt<30 && native.exitCode===null;attempt++) await pause(100);
            if(native.exitCode===null) spawnSync('taskkill.exe',['/PID',String(native.pid),'/T','/F'],{windowsHide:true,stdio:'ignore'});
        }
        await browser?.close().catch(()=>{});
    }
})().catch(error=>{console.error(error.stack);process.exitCode=1;});
