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
        const movie = await api('/api/items','POST',{media_type:'movie',title:'Kék ég',publication_year:2003,format:'Blu-ray',language:'magyar'});
        await api('/api/items/'+movie.id+'/metadata','PUT',{runtime:95});
        await api('/api/items','POST',{media_type:'movie',title:'Második film',format:'DVD'});
        await api('/api/items','POST',{media_type:'book',title:'Egy könyv',series:'Külön sorozat'});
        browser = await chromium.launch({headless:true,executablePath:process.env.CHROME_PATH});
        const page = await browser.newPage({viewport:{width:1280,height:840}});
        page.setDefaultTimeout(7500);
        const errors = [];
        page.on('pageerror', e => { errors.push(e.message); console.error(e.message); });
        page.on('response', r => {if(r.url().includes('/api/shelf') && r.status() >= 400) console.error(r.status(),r.url());});
        const dialog = page.locator('.shelf-dialog');
        const click = selector => dialog.locator(selector).click();
        const count = n=>page.waitForFunction(value=>document.querySelector('#library-item-count')?.textContent === String(value),n);
        const card = page.locator('.book-card').filter({hasText:'Kék ég'});
        const open = async selector=>{
            if (!await page.locator(selector).isVisible()) {
                await page.locator('#library-sidebar-toggle:visible,#library-mobile-filter:visible').first().click();
            }
            await page.locator(selector).click();
        };
        try {
            await page.goto(base);
            await page.fill('#owner-password','e2e-test-password');
            await page.click('#connection-submit');
            await page.waitForFunction(()=>window.catalogClient?.state==='ready');
            await page.evaluate(()=>app.render('library'));
            await count(3);
            await card.hover();
            await card.locator('.shelf-more').click();
            await click('[data-lists]');
            await dialog.locator('[data-name]').fill('Közös filmek');
            await click('[data-save]');
            await page.waitForFunction(()=>document.querySelector('#shelf-list')?.options.length===2);
            await card.click({button:'right'});
            await click('[data-private]');
            await count(2);
            assert.equal(await card.count(),0);
            assert.equal((await api('/api/items')).length,3);
            await page.locator('.shelf-toast button').click();
            await count(3);
            await card.click();
            await page.click('.detail-panel-actions .shelf-item');
            await click('[data-private]');
            await count(2);
            await open('#shelf-mode');
            await page.selectOption('#shelf-mode','private');
            await count(1);
            await card.waitFor();
            await page.reload();
            await count(2);
            assert.equal(await card.count(),0);
            await page.setViewportSize({width:360,height:740});
            await open('#shelf-mode');
            await page.selectOption('#shelf-mode','all');
            await count(3);
            await open('#shelf-advanced');
            await dialog.locator('[name=mediaType]').selectOption('movie');
            await dialog.locator('[name=runtimeMax]').fill('100');
            await dialog.locator('[name=listId]').selectOption({label:'Közös filmek'});
            if (process.env.SHELF_EVIDENCE) await page.screenshot({path:'.build/shelf-filters.png'});
            assert.equal(await dialog.evaluate(el=>el.scrollWidth<=el.clientWidth+1),true);
            assert.match(await dialog.locator('[data-save]').innerText(),/1 találat/);
            await click('[data-store]');
            await dialog.locator('[data-name]').fill('Rövid filmek');
            await click('[data-save]');
            await count(1);
            const saved = (await api('/api/shelf')).groups[0];
            assert.equal(saved.rules.runtimeMax,100);
            assert.equal(saved.rules.mediaType,'movie');
            assert.ok(saved.rules.listId);
            assert.equal(Object.hasOwn(saved.rules,'visibility'),false);
            await page.locator('.shelf-chip').filter({hasText:'Normál nézet'}).click();
            await count(0);
            await page.locator('.shelf-chip').filter({hasText:'Rövid filmek'}).click();
            await count(2);
            await open('#shelf-mode');
            await page.selectOption('#shelf-mode','all');
            await count(3);
            await open('#shelf-groups');
            if (process.env.SHELF_EVIDENCE) await page.screenshot({path:'.build/shelf-groups.png'});
            await click('.shelf-group-open');
            await count(1);
            await card.click();
            await page.click('.detail-panel-actions .shelf-item');
            await click('[data-private]');
            await count(1);
            await page.waitForFunction(()=>!document.querySelector('.shelf-dialog'));
            await api('/api/items/'+movie.id+'/metadata','PUT',{runtime:130});
            await page.evaluate(()=>app.loadBooks());
            await count(0);
            await open('#shelf-groups');
            await click('[data-edit]');
            await dialog.locator('[name=runtimeMax]').fill('135');
            await click('[data-store]');
            await click('[data-save]');
            await count(1);
            await open('#shelf-groups');
            await click('[data-delete]');
            await click('[data-save]');
            await count(3);
            await click('header [data-close]');
            assert.equal((await api('/api/shelf')).groups.length,0);
            assert.equal((await api('/api/items')).length,3);
            assert.deepEqual(errors,[]);
            console.log('PASS: visibility, undo, memberships, mobile filters, group lifecycle, refresh and API access');
        } catch (error) {
            console.error(await page.evaluate(()=>[document.querySelector('#library-item-count')?.textContent,
                document.querySelector('#library-load-status')?.textContent,document.querySelector('.shelf-error')?.textContent,
                document.querySelector('.shelf-dialog h2')?.textContent]));
            throw error;
        }
    } finally {
        if (backend) backend.kill();
        await browser?.close();
    }
})().catch(error=>{console.error(error);process.exitCode=1;});
