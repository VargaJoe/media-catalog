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

        const roles = {book:'author', comic:'writer', movie:'director', music:'album_artist', board_game:'designer', game:'designer'};
        const person = await api('/api/people','POST',{name:'Ágnes'});
        const types = Object.keys(roles);
        for (let n = 205; n >= 1; n--) {
            const media_type = types[n % types.length];
            const item = await api('/api/items','POST',{
                title:'Volume ' + n, authors:'Zoltán', media_type, publication_year:1900 + n % 100,
                acquisition_date:n % 2 ? '2024-01-01' : null,
                original_publish_date:n === 1 ? '1984-01-01' : '2000-12-24'
            });
            if (n <= 6) await api('/api/items/' + item.id + '/people','POST',{person_id:person.id, role_type:roles[media_type]});
        }
        const original = await api('/api/items');
        browser = await chromium.launch({headless:true,executablePath:process.env.CHROME_PATH});
        const page = await browser.newPage({viewport:{width:320,height:640}});
        page.setDefaultTimeout(10000);
        const errors = [], writes = [];
        let summaries = 0;
        page.on('pageerror', e => errors.push(e.message));
        page.on('request', request => {
            if (request.url().endsWith('/api/items/creator-summary')) summaries++;
            if (request.method() !== 'GET' && request.url().includes('/api/items')) writes.push(request.url());
        });
        await page.goto(base);
        await page.fill('#owner-password','e2e-test-password');
        await page.click('#connection-submit');
        await page.waitForFunction(() => catalogClient.state === 'ready');
        await page.click('#catalog-menu-toggle');
        await page.click('#catalog-drawer a[data-page="library"]');
        const cards = page.locator('.book-card');
        const order = page.getByRole('combobox',{name:'Rendezés',exact:true});
        const pager = page.locator('.library-pages').first();
        const titles = () => cards.locator('.book-title').allTextContents();
        await cards.first().waitFor();
        assert.equal(await order.inputValue(), 'recent:desc');
        assert.equal(await cards.count(), 100);
        assert.equal(await page.locator('#library-item-count').textContent(), '205');
        assert.equal(await order.locator('option').count(), 14);
        assert.equal(await page.evaluate(() => {
            const el = document.getElementById('library-sort');
            const ctx = document.createElement('canvas').getContext('2d');
            ctx.font = getComputedStyle(el).font;
            return Array.from(el.options).every(o => ctx.measureText(o.text).width + 26 <= el.clientWidth)
                && document.documentElement.scrollWidth <= innerWidth
                && document.querySelector('.library-content').scrollWidth <= innerWidth;
        }),true,'All sort labels and pagination must fit the narrow viewport');
        await order.selectOption('title:asc');
        const seen = await titles();
        await pager.getByRole('button',{name:'Következő oldal'}).click();
        assert.equal(await cards.first().evaluate(el => document.activeElement === el), true);
        seen.push(...await titles());
        await page.locator('.library-pages').last().locator('select').selectOption('3');
        seen.push(...await titles());
        assert.deepEqual(seen, Array.from({length:205},(_,i) => 'Volume '+(i+1)));
        assert.equal(await pager.getByRole('button',{name:'Következő oldal'}).isDisabled(),true);
        await page.evaluate(() => app.searchLibrary('volume 1'));
        assert.equal(await pager.locator('select').inputValue(), '1');
        assert.equal(await page.locator('#library-item-count').textContent(), '120');
        await pager.locator('select').selectOption('2');
        assert.equal((await titles()).at(-1),'Volume 201');
        await order.selectOption('title:desc');
        assert.equal((await titles())[0],'Volume 201');
        await page.evaluate(() => app.searchLibrary(''));
        await order.selectOption('author:asc');
        assert.deepEqual((await titles()).slice(0,6),types.map((_,i) => 'Volume '+(i+1)));
        await page.evaluate(() => app.searchLibrary('agnes'));
        assert.equal(await cards.count(),6);
        await page.evaluate(() => app.searchLibrary(''));
        await order.selectOption('original:asc');
        assert.equal((await titles())[0],'Volume 1');
        await order.selectOption('acquired:asc');
        assert.ok((await titles()).every(title => Number(title.split(' ')[1]) % 2));
        assert.equal(summaries,1);
        await page.reload();
        await cards.first().waitFor();
        assert.equal(await order.inputValue(),'acquired:asc');
        await page.route('**/api/items/creator-summary',route => route.fulfill({status:503,body:'Unavailable'}));
        await page.evaluate(() => app.loadBooks());
        await order.selectOption('author:asc');
        assert.match(await page.locator('#library-order-notice').innerText(),/szerző mezőt/);
        assert.equal(await cards.count(),100);
        assert.deepEqual(errors,[]);
        assert.deepEqual(writes,[]);
        assert.deepEqual(await api('/api/items'),original);
        console.log('PASS: 205 items, six creator roles, full-result ordering, paging, reload and fallback');
    } finally {
        if (backend) backend.kill();
        await browser?.close();
    }
})().catch(error=>{console.error(error);process.exitCode=1;});
