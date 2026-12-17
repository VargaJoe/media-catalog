// Real browser/API acceptance with fictional, temporary catalogs only.
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs/promises');
const { randomUUID } = require('node:crypto');
const { chromium } = require('playwright');
const root = path.resolve(__dirname, '..');
const out = path.join(root, '.build', 'collections-ui');
let child, browserServer, browser, page;
const results = [], errors = [];

(async () => {
    await fs.mkdir(path.join(root, '.build', 'tmp'), { recursive: true });
    await fs.mkdir(out, { recursive: true });
    child = spawn(path.join(root, '.venv', 'Scripts', 'python.exe'), ['-u', 'tests/serve_remote_fixture.py'], {
        cwd: root, env: { ...process.env, TEMP: path.join(root, '.build', 'tmp'), TMP: path.join(root, '.build', 'tmp') },
        stdio: ['ignore', 'pipe', 'pipe']
    });
    let diagnostics = '';
    child.stderr.on('data', data => { diagnostics += data; });
    const port = await new Promise((resolve, reject) => {
        let output = '';
        const timer = setTimeout(() => reject(new Error('Fixture timeout: ' + diagnostics)), 30000);
        child.once('error', reject);
        child.stdout.on('data', data => {
            output += data;
            const match = output.match(/FIXTURE_PORT=(\d+)/);
            if (match) { clearTimeout(timer); resolve(match[1]); }
        });
    });
    const base = 'http://127.0.0.1:' + port;
    for (let attempt = 0; attempt < 50; attempt++) {
        try { if ((await fetch(base + '/api/server-info')).ok) break; } catch {}
        await new Promise(resolve => setTimeout(resolve, 100));
    }
    browserServer = await chromium.launchServer({ channel: 'msedge', headless: true });
    browser = await chromium.connect(browserServer.wsEndpoint());
    page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, timezoneId: 'Europe/Budapest' });
    page.on('pageerror', error => errors.push(String(error)));
    await page.goto(base);
    await page.locator('#owner-password').fill('e2e-test-password');
    await page.locator('#connection-submit').click();
    await page.waitForFunction(() => window.catalogClient?.state === 'ready' && window.app);
    const api = (endpoint, method = 'GET', body) => page.evaluate(async ({ endpoint, method, body }) => {
        const response = await catalogClient.fetch(endpoint, { method, headers: { 'Content-Type': 'application/json' },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
        const value = await response.json();
        if (!response.ok) throw new Error(endpoint + ': ' + JSON.stringify(value));
        return value;
    }, { endpoint, method, body });
    const info = await api('/api/tracking/info');
    const command = (operation, payload) => api('/api/tracking/commands', 'POST', {
        request_id: randomUUID(), catalog_id: info.catalog_id, operation, payload
    }).then(value => value.result);
    const add = (title, series, issue_no, media_type = 'book') => api('/api/items', 'POST', { title, series, issue_no, media_type });
    const seriesName = 'Fiktív sorozat <img src=x onerror=alert(1)>';
    const book2 = await add('Fiktív második kötet', seriesName, '2');
    const book10 = await add('Fiktív tizedik kötet', seriesName, '10');
    await add('Fiktív képregény', seriesName, '1', 'comic');
    const matching = await add('Névütközéses kötet', 'Már meglévő sorozat', '1');
    const existing = await command('create_group', { name: 'Már meglévő sorozat', kind: 'series', state: 'ongoing', known_complete: false });
    const target2 = (await api('/api/tracking/items/' + book2.id)).target;
    const personal = await command('create_list', { name: 'Nyári saját lista', kind: 'goal', description: 'Közös nézetben is saját összeállítás' });
    await command('set_list_members', { id: personal.id, expected_revision: personal.revision,
        members: [{ target_id: target2.id, component_id: null, note: 'Megőrzött saját jegyzet' }] });
    const oldFields = await Promise.all([book2, book10, matching].map(item => api('/api/items/' + item.id)));
    const loaded = () => page.waitForFunction(() => document.getElementById('personal-content') &&
        !document.getElementById('personal-content').textContent.includes('Betöltés…'));
    const top = () => page.locator('.personal-dialog').last();
    const closeAll = async () => {
        while (await page.locator('.personal-dialog').count()) {
            const id = await top().getAttribute('id');
            await page.locator('#' + id + ' [data-personal=close]').first().click();
            await page.waitForFunction(id => !document.getElementById(id), id);
        }
    };
    const openCandidate = async (name, family = 'book') => {
        const preview = await api('/api/tracking/series-preview?q=' + encodeURIComponent(name));
        const candidate = preview.items.find(item => item.series === name && item.media_family === family && (!item.source_field || item.source_field === 'series'));
        assert.ok(candidate, 'Candidate exists');
        await page.locator('[data-personal=legacy-series]').click();
        const search = top().locator('[name=q]');
        if (await search.count()) { await search.fill(name); await search.press('Enter'); }
        await top().locator('[data-personal=series-candidate][data-id="' + candidate.candidate_id + '"]').click();
        await top().locator('.personal-series-form').waitFor();
        return candidate;
    };
    const applyCandidate = async (groupId = '') => {
        const form = top().locator('.personal-series-form');
        await form.locator('[name=group_id]').selectOption(groupId);
        await form.locator('[name=confirmed]').check();
        const reply = page.waitForResponse(response => response.url().endsWith('/api/tracking/commands') &&
            response.request().postDataJSON()?.operation === 'link_legacy_series');
        await form.locator('[data-personal=link-series]').click();
        const response = await reply;
        assert.ok(response.ok(), await response.text());
        await page.locator('.personal-dialog h2').getByText('Sorozat összekötve', { exact: true }).waitFor();
    };

    await page.evaluate(() => app.render('collections')); await loaded();
    await page.locator('.whole-heading h2').getByText('Gyűjtemények', { exact: true }).waitFor();
    assert.equal(await page.locator('[data-owner-kind=list]').count(), 1);
    assert.equal(await page.locator('[data-owner-kind=group]').count(), 1);
    await page.locator('#personal-filters [name=kind]').selectOption('group');
    await page.locator('#personal-filters button[type=submit]').click(); await loaded();
    assert.equal(await page.locator('[data-owner-kind=list]').count(), 0);
    await page.locator('#personal-filters [name=kind]').selectOption('list');
    await page.locator('#personal-filters button[type=submit]').click(); await loaded();
    assert.equal(await page.locator('[data-owner-kind=group]').count(), 0);
    await page.evaluate(() => app.render('lists')); await loaded();
    assert.equal(await page.evaluate(() => app.currentPage), 'collections');
    results.push('Unified collections, kind filtering and old lists route compatibility');

    const candidate = await openCandidate(seriesName);
    assert.ok((await top().innerText()).includes('Fiktív második kötet'));
    assert.ok((await top().innerText()).indexOf('Fiktív második kötet') < (await top().innerText()).indexOf('Fiktív tizedik kötet'));
    assert.equal(await top().locator('img[src=x]').count(), 0);
    await page.screenshot({ path: path.join(out, 'desktop-series-preview.png'), fullPage: true });
    await applyCandidate();
    await top().getByText(/összeköt|Összeköt|hozzáad|Hozzáad/).first().waitFor();
    let refreshed = await api('/api/tracking/series-preview/' + candidate.candidate_id);
    assert.ok(refreshed.linked_group);
    const groupId = refreshed.linked_group.id;
    let linked = await api('/api/tracking/groups/' + groupId);
    assert.equal(linked.total, 2);
    assert.deepEqual(linked.members.map(member => member.target.item_id), [book2.id, book10.id]);
    await closeAll(); await openCandidate(seriesName); await applyCandidate(groupId);
    await top().getByText(/összeköt|Összeköt|hozzáad|Hozzáad/).first().waitFor();
    assert.equal((await api('/api/tracking/groups/' + groupId)).total, 2);
    assert.deepEqual(await Promise.all([book2, book10, matching].map(item => api('/api/items/' + item.id))), oldFields);
    results.push('Reviewed linking, numeric issue order, XSS escaping, exact metadata preservation and idempotent repeat');

    await closeAll(); await openCandidate('Már meglévő sorozat');
    await applyCandidate(existing.id);
    await top().getByText(/összeköt|Összeköt|hozzáad|Hozzáad/).first().waitFor();
    assert.equal((await api('/api/tracking/groups/' + existing.id)).total, 1);
    await closeAll();
    const listAfter = await api('/api/tracking/lists/' + personal.id);
    assert.equal(listAfter.members[0].note, 'Megőrzött saját jegyzet');
    assert.equal(listAfter.members[0].target_id, target2.id);
    results.push('Explicit existing-group selection; personal membership and note remain independent');

    linked = await api('/api/tracking/groups/' + groupId);
    await command('update_group_member', { id: groupId, expected_revision: linked.revision, position: 0, note: 'Kézi sorozatjegyzet' });
    linked = await api('/api/tracking/groups/' + groupId);
    await command('remove_group_member', { id: groupId, expected_revision: linked.revision, position: 1 });
    await openCandidate(seriesName); await applyCandidate(groupId);
    await top().getByText(/összeköt|Összeköt|hozzáad|Hozzáad/).first().waitFor();
    linked = await api('/api/tracking/groups/' + groupId);
    assert.equal(linked.total, 1); assert.equal(linked.members[0].note, 'Kézi sorozatjegyzet');
    await closeAll();
    results.push('Repeated linking respects manual removals and notes');

    const staleItem = await add('Elavult előnézet tesztje', 'Változó sorozat', '1');
    await openCandidate('Változó sorozat');
    await api('/api/items/' + staleItem.id, 'PUT', { title: 'Közben javított cím', series: 'Változó sorozat', issue_no: '1' });
    const groupsBeforeConflict = (await api('/api/tracking/groups')).total;
    await top().locator('[name=confirmed]').check();
    const rejectedReply = page.waitForResponse(response => response.url().endsWith('/api/tracking/commands') &&
        response.request().postDataJSON()?.operation === 'link_legacy_series');
    await top().locator('[data-personal=link-series]').click();
    assert.equal((await rejectedReply).status(), 409);
    await top().locator('.personal-form-error').filter({ hasText: /változ|újra|ellenőriz/ }).waitFor();
    assert.equal((await api('/api/tracking/groups')).total, groupsBeforeConflict);
    await closeAll();
    results.push('Source edited after visible preview rejects stale save without a partial group');

    const primary = await add('Elsődleges kiadás', 'Eltérő médiatípusú kiadások', '1');
    const secondary = await add('Másodlagos kiadás', 'Eltérő médiatípusú kiadások', '1');
    const primaryTarget = (await api('/api/tracking/items/' + primary.id)).target;
    const secondaryTarget = (await api('/api/tracking/items/' + secondary.id)).target;
    await command('link_targets', { id: primaryTarget.id, expected_revision: primaryTarget.revision,
        other_id: secondaryTarget.id, other_expected_revision: secondaryTarget.revision });
    await api('/api/items/' + primary.id, 'PUT', { title: primary.title, media_type: 'comic', series: primary.series, issue_no: primary.issue_no });
    await openCandidate('Eltérő médiatípusú kiadások');
    assert.equal(await top().locator('[data-personal=link-series]').isDisabled(), true);
    assert.ok((await top().innerText()).includes('médiatípusa eltér'));
    await closeAll();
    results.push('Inconsistent linked-edition media families are visible and cannot be confirmed');

    for (let index = 1; index <= 53; index++) await add('Lapozható kötet ' + index, 'Lapozható hosszú sorozat', String(index));
    await openCandidate('Lapozható hosszú sorozat');
    await top().locator('[data-personal=series-member-next]').click();
    await top().getByText('Lapozható kötet 53', { exact: true }).waitFor();
    await applyCandidate(); await closeAll();
    const longCandidate = (await api('/api/tracking/series-preview?q=' + encodeURIComponent('Lapozható hosszú sorozat'))).items[0];
    assert.equal((await api('/api/tracking/groups/' + longCandidate.linked_group.id)).total, 53);
    for (let index = 0; index < 23; index++) await add('További sorozat kötete ' + index, 'ZZ lapozási sorozat ' + String(index).padStart(2, '0'), '1');
    await page.locator('[data-personal=legacy-series]').click();
    await top().locator('[name=q]').fill('ZZ lapozási'); await top().locator('[name=q]').press('Enter');
    await top().locator('[data-personal=series-next]').click();
    await top().getByText('ZZ lapozási sorozat 22', { exact: true }).waitFor();
    await closeAll();
    results.push('Paged source members and paged candidate search preserve all 53 selected targets');

    linked = await api('/api/tracking/groups/' + groupId);
    await command('update_group', { id: groupId, expected_revision: linked.revision, name: 'Fiktív könyvsorozat' });
    await page.locator('#personal-filters [name=kind]').selectOption('all');
    await page.locator('#personal-filters button[type=submit]').click(); await loaded();

    for (const skin of ['dense-v1', 'comfortable-v1', 'detailed-v1', 'timeline-v1']) {
        for (const width of [320, 1440]) for (const theme of ['light', 'dark']) {
            await page.setViewportSize({ width, height: 900 });
            await page.evaluate(({ skin, theme }) => { layoutManager.loadLayout(skin); document.body.dataset.theme = theme; }, { skin, theme });
            await page.waitForFunction(() => document.getElementById('layout-stylesheet').sheet !== null);
            await page.evaluate(() => app.render('collections')); await loaded();
            assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, skin + '/' + width + '/' + theme);
            if (skin === 'comfortable-v1') await page.screenshot({ path: path.join(out, (width === 320 ? 'mobile-' : 'desktop-') + theme + '-collections.png'), fullPage: true });
            await openCandidate(seriesName);
            assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, 'Preview ' + skin + '/' + width + '/' + theme);
            if (width === 320 && skin === 'comfortable-v1') await page.screenshot({ path: path.join(out, 'mobile-' + theme + '-series-preview.png'), fullPage: true });
            await closeAll();
        }
    }
    results.push('All four skins, light/dark, desktop/320px mobile collection and source-preview layouts');
    assert.deepEqual(errors, []);
    await fs.writeFile(path.join(out, 'results.json'), JSON.stringify({ results, errors }, null, 2));
    console.log(JSON.stringify({ results, errors }, null, 2));
})().catch(async error => {
    console.error(error);
    if (page) await page.screenshot({ path: path.join(out, 'failure.png'), fullPage: true }).catch(() => {});
    process.exitCode = 1;
}).finally(async () => {
    if (child) { child.kill(); child.stdout.destroy(); child.stderr.destroy(); child.unref(); }
    if (browser) await Promise.race([browser.close(), new Promise(resolve => setTimeout(resolve, 3000))]);
    if (browserServer) {
        const owned = browserServer.process();
        if (owned.exitCode === null && owned.pid) {
            if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(owned.pid), '/T', '/F'], { stdio: 'ignore', timeout: 5000 });
            else owned.kill('SIGKILL');
        }
        await Promise.race([browserServer.kill().catch(() => {}), new Promise(resolve => setTimeout(resolve, 1000))]);
    }
    process.exit(process.exitCode || 0);
});
