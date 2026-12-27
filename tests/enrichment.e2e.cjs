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
        const first = await api('/api/items', 'POST', {title: 'Original book', media_type: 'book', isbn: '9780140328721'});
        const second = await api('/api/items', 'POST', {title: 'Other book', media_type: 'book'});
        const draftEditor = await api('/api/people', 'POST', {name: 'Unrelated draft editor'});
        const evidence = {url: 'https://publisher.example/edition', title: '<img src=x onerror=alert(1)>',
            excerpt: 'Exact edition; height 215 mm', accessed_at: '2026-09-27T10:00:00Z'};
        const makeProposal = values => ({source: 'External agent', edition_note: 'ISBN matched to the publisher edition.',
            changes: Object.fromEntries(Object.entries(values).map(([key, value]) => [key, {value, kind: 'source', evidence: [evidence]}]))});
        const proposed = await api(`/api/items/${first.id}/enrichment`, 'POST', makeProposal({title: 'Found title', height_mm: 215, pages: 333}));
        const legacyRaw = '=001 legacy-source\n=300 $a444 p.';
        const legacy = await api(`/api/items/${first.id}/enrichment`, 'POST', {...makeProposal({pages: 444,
            extras: JSON.stringify({record_id: 'legacy-source', source_database: 'Old OSZK', dimensions_raw: ['25 cm'], marc_evidence: [legacyRaw]})}), source: 'oszk'});
        browser = await chromium.launch({headless: true, args: ['--disable-gpu'], ...(process.env.CHROME_PATH ? {executablePath: process.env.CHROME_PATH} : {})});
        const page = await browser.newPage();
        page.setDefaultTimeout(15000);
        const errors = [];
        page.on('pageerror', error => errors.push(error.message));
        await page.goto(base);
        await page.locator('#owner-password').waitFor({state: 'visible'});
        await page.locator('#owner-password').fill('e2e-test-password');
        await page.locator('#connection-submit').click();
        await page.waitForFunction(() => catalogClient.state === 'ready');
        await page.locator('#catalog-menu-toggle').click();
        await page.locator('#catalog-drawer a[data-page="library"]').click();
        await page.waitForFunction(() => app.books.length === 2);
        await page.evaluate(id => app.viewBook(id), first.id);
        assert.equal(await page.getByRole('button', {name: 'Find / review metadata', exact: true}).count(), 0);
        await page.locator('.sheet-open').click();
        await page.locator('.sheet-edit').click();
        await page.locator('[data-edit-save]:enabled').waitFor();
        await page.locator('#edit-item-form input[name="title"]').fill('Unsaved draft title');
        await page.evaluate(id => app.pendingContributorsForEdit.push({person_id: id, role_type: 'editor', character_name: 'Unsaved note'}), draftEditor.id);
        await page.getByRole('button', {name: 'Search metadata', exact: true}).click();
        assert.equal(await page.locator('#book-search-form').count(), 0, 'Existing-book search must use reviewed proposals');
        assert.equal(await page.getByRole('dialog', {name: 'Search and review metadata'}).count(), 1);
        await page.locator('#enrichment-source').selectOption('oszk');
        await page.locator('[data-action="search"]').click();
        await page.locator('[data-action="result"]').waitFor();
        assert.match(await page.locator('#enrichment-results').innerText(), /2019/);
        assert.match(await page.locator('#enrichment-results .enrichment-source-notes').innerText(), /Catalog dimensions/);
        assert.equal(await page.locator('#enrichment-results img').count(), 0);
        assert.equal(await page.locator('#enrichment-results .enrichment-raw-record').evaluate(node => node.open), false);
        await page.locator('[data-action="result"]').click();
        await page.locator('input[name="choice_pages"]').first().waitFor();
        assert.match(await page.locator('#enrichment-review').innerText(), /368/);
        const heightRow = page.locator('tr').filter({has: page.locator('input[name="choice_height"]')});
        assert.match(await heightRow.innerText(), /Height \(catalog description\)/);
        assert.match(await heightRow.innerText(), /25 cm/);
        assert.match(await heightRow.innerText(), /300 \$c25 cm/);
        assert.equal(await page.locator('input[name="choice_height_mm"]').count(), 0);
        assert.equal((await api(`/api/items/${first.id}`)).pages, null);
        assert.equal(await page.locator('input[name="choice_extras"]').count(), 0);
        assert.equal(await page.locator('input[name="choice_source_details"]').count(), 0);
        assert.equal(await page.locator('input[name="choice_translators"]').count(), 2);
        assert.equal(await page.locator('input[name="choice_illustrators"]').count(), 2);
        assert.equal(await page.locator('input[name="choice_series"]').count(), 2);
        const sourceProposal = await page.evaluate(() => catalogEnrichment.current.proposal);
        assert.match(sourceProposal.source_details.raw_record, /fixture-2019/);
        assert.equal(sourceProposal.rows.find(row => row.field === 'pages').evidence[0].excerpt, '300 $a368 p.');
        assert.ok(sourceProposal.rows.every(row => !row.evidence.some(entry => entry.excerpt.includes('unknown_role') || entry.excerpt.includes('raw_record'))));
        assert.equal(await page.locator('#enrichment-review img').count(), 0);
        assert.equal(await page.locator('#enrichment-results .enrichment-source-details').evaluate(node => node.open), false);
        for (const width of [1280, 390]) {
            await page.setViewportSize({width, height: 900});
            await page.locator('#enrichment-review .enrichment-source-details').evaluate(node => node.scrollIntoView({block: 'start'}));
            await page.screenshot({path: path.join(root, 'artifacts', `enrichment-source-details-${width}.png`)});
        }
        await page.setViewportSize({width: 1280, height: 900});
        await page.evaluate(id => catalogEnrichment.current.action({dataset: {action: 'review', id}}), sourceProposal.id);
        assert.equal((await api(`/api/enrichment/${sourceProposal.id}`)).source_details.raw_record, sourceProposal.source_details.raw_record);
        await page.locator('[data-action="apply"]').click();
        await page.waitForFunction(() => document.querySelector('.enrichment-status').textContent === 'Choices saved.');
        assert.equal((await api(`/api/items/${first.id}`)).height, '25 cm');
        assert.equal((await api(`/api/items/${first.id}`)).height_mm, null);
        assert.ok((await page.locator('#edit-item-form input[name="height"], #edit-item-form input[name="meta_height"]').evaluateAll(nodes => nodes.map(node => node.value))).includes('25 cm'));
        const draftRoles = await page.evaluate(() => app.pendingContributorsForEdit.map(person => person.role_type).sort());
        assert.deepEqual(draftRoles, ['editor', 'illustrator', 'translator']);
        assert.equal((await api(`/api/enrichment/${sourceProposal.id}`)).source_details.raw_record, sourceProposal.source_details.raw_record);
        await page.locator('[data-action="undo"]').click();
        await page.waitForFunction(() => document.querySelector('.enrichment-status').textContent === 'Update undone.');
        assert.equal((await api(`/api/items/${first.id}`)).height, null);
        assert.ok((await page.locator('#edit-item-form input[name="height"], #edit-item-form input[name="meta_height"]').evaluateAll(nodes => nodes.map(node => node.value))).every(value => value === ''));
        assert.deepEqual(await page.evaluate(() => app.pendingContributorsForEdit.map(person => person.role_type)), ['editor']);
        assert.equal((await api(`/api/enrichment/${sourceProposal.id}`)).source_details.raw_record, sourceProposal.source_details.raw_record);
        await page.locator(`[data-action="review"][data-id="${legacy.id}"]`).click();
        await page.waitForFunction(id => catalogEnrichment.current.proposal?.id === id, legacy.id);
        assert.equal(await page.locator('input[name="choice_extras"]').count(), 0);
        assert.match(await page.locator('#enrichment-review .enrichment-source-details').innerText(), /25 cm/);
        assert.equal(await page.locator('#enrichment-review .enrichment-raw-record pre').textContent(), legacyRaw);
        assert.doesNotMatch(await page.locator('#enrichment-review table').textContent(), /source_database|marc_evidence/);
        await page.locator('[data-action="apply"]').click();
        await page.waitForFunction(() => document.querySelector('.enrichment-status').textContent === 'Choices saved.');
        assert.equal((await api(`/api/items/${first.id}`)).extras, null);
        await page.locator('[data-action="undo"]').click();
        await page.waitForFunction(() => document.querySelector('.enrichment-status').textContent === 'Update undone.');
        await page.locator(`[data-action="review"][data-id="${proposed.id}"]`).click();
        await page.waitForFunction(id => catalogEnrichment.current.proposal?.id === id, proposed.id);
        assert.equal(await page.locator('input[name="choice_title"][value="current"]').isChecked(), true);
        assert.equal(await page.locator('input[name="choice_height_mm"][value="proposed"]').isChecked(), true);
        assert.equal(await page.locator('#enrichment-review img').count(), 0);
        // Once a mutation reaches the server, close/Escape cannot leave a stale editor behind.
        let finishApply, applyReached;
        const applyHeld = new Promise(resolve => { finishApply = resolve; });
        const applyRequested = new Promise(resolve => { applyReached = resolve; });
        await page.route(`**/api/enrichment/${proposed.id}/apply`, async route => {
            const response = await route.fetch();
            applyReached();
            await applyHeld;
            await route.fulfill({response});
        });
        await page.locator('[data-action="apply"]').click();
        await applyRequested;
        await page.keyboard.press('Escape');
        assert.equal(await page.locator('#enrichment-dialog').evaluate(node => node.open), true);
        assert.equal(await page.locator('[data-action="close"]').isDisabled(), true);
        assert.equal(await page.locator('[data-action="dismiss"]').isDisabled(), true);
        finishApply();
        await page.waitForFunction(() => document.querySelector('.enrichment-status').textContent === 'Choices saved.');
        assert.equal((await api(`/api/items/${first.id}`)).title, 'Original book');
        assert.equal((await api(`/api/items/${first.id}`)).height_mm, 215);
        assert.equal(await page.locator('#edit-item-form input[name="title"]').inputValue(), 'Unsaved draft title');
        assert.deepEqual(await page.locator('#edit-item-form input[name="pages"]').evaluateAll(nodes => nodes.map(node => node.value)), ['333', '333']);
        assert.equal(await page.evaluate(() => app.editingBookId), first.id);
        await page.locator('[data-action="undo"]').click();
        await page.waitForFunction(() => document.querySelector('.enrichment-status').textContent === 'Update undone.');
        assert.equal((await api(`/api/items/${first.id}`)).height_mm, null);
        assert.ok((await page.locator('#edit-item-form input[name="pages"]').evaluateAll(nodes => nodes.map(node => node.value))).every(value => value === ''));

        const stale = await api(`/api/items/${first.id}/enrichment`, 'POST', makeProposal({height_mm: 220}));
        await page.locator('[data-action="refresh"]').click();
        await page.locator(`[data-action="review"][data-id="${stale.id}"]`).click();
        await page.waitForFunction(id => catalogEnrichment.current.proposal?.id === id, stale.id);
        await page.locator('[data-action="apply"]').waitFor();
        await api(`/api/items/${first.id}`, 'PUT', {height_mm: 221});
        await page.locator('[data-action="apply"]').click();
        await page.waitForFunction(() => document.querySelector('.enrichment-status').textContent.includes('Fresh values are shown'));
        assert.equal(await page.locator('input[name="choice_height_mm"][value="current"]').isChecked(), true);
        assert.equal((await api(`/api/items/${first.id}`)).height_mm, 221);
        assert.equal(await page.locator('[data-edit-save]').isDisabled(), true);

        // Real layout styles, including timeline's dark detail palette, with a populated comparison.
        for (const layout of ['dense-v1', 'comfortable-v1', 'detailed-v1', 'timeline-v1']) {
            await page.evaluate(layout => new Promise(resolve => {
                layoutManager.loadLayout(layout);
                document.getElementById('layout-stylesheet').addEventListener('load', resolve, {once: true});
            }), layout);
            for (const width of [1280, 390]) {
                await page.setViewportSize({width, height: 844});
                const styles = await page.locator('#enrichment-dialog').evaluate(dialog => {
                    const select = dialog.querySelector('select');
                    const header = dialog.querySelector('header').getBoundingClientRect();
                    const footer = dialog.querySelector('footer').getBoundingClientRect();
                    const bounds = dialog.getBoundingClientRect();
                    return {background: getComputedStyle(dialog).backgroundColor, text: getComputedStyle(dialog).color,
                        selectText: getComputedStyle(select).color, selectBackground: getComputedStyle(select).backgroundColor,
                        fits: bounds.left >= 0 && bounds.right <= innerWidth + 1 && bounds.bottom <= innerHeight + 1,
                        noOverflow: dialog.scrollWidth <= dialog.clientWidth + 1,
                        headerVisible: header.top >= 0, footerVisible: footer.bottom <= innerHeight + 1};
                });
                assert.equal(styles.background, layout === 'timeline-v1' ? 'rgb(42, 42, 42)' : 'rgb(255, 255, 255)');
                assert.equal(styles.selectText, styles.text);
                if (layout === 'timeline-v1') assert.equal(styles.selectBackground, 'rgb(34, 34, 34)');
                assert.ok(styles.fits && styles.noOverflow && styles.headerVisible && styles.footerVisible, `${layout}/${width}: ${JSON.stringify(styles)}`);
                await page.locator('.enrichment-scroll').evaluate(node => { node.scrollTop = node.scrollHeight; });
                assert.ok(await page.locator('[data-action="apply"]').isVisible());
                if (['dense-v1', 'timeline-v1'].includes(layout)) {
                    await page.screenshot({path: path.join(root, 'artifacts', `enrichment-${layout}-${width}.png`)});
                }
            }
        }
        await page.locator('[data-action="dismiss"]').click();
        assert.equal(await page.locator('#edit-item-form input[name="title"]').inputValue(), 'Unsaved draft title');
        await page.evaluate(id => app.showEditBookSearch(id), first.id);

        // A late result from a closed book must never appear in another book's review.
        let release;
        const held = new Promise(resolve => { release = resolve; });
        let reached;
        const requested = new Promise(resolve => { reached = resolve; });
        await page.route(`**/api/items/${first.id}/metadata-search*`, async route => {
            reached();
            await held;
            await route.fulfill({status: 200, contentType: 'application/json', body: JSON.stringify([{title: 'Wrong book late result'}])});
        });
        await page.locator('[data-action="search"]').click();
        await requested;
        await page.locator('[data-action="close"]').click();
        await page.evaluate(id => catalogEnrichment.open(id), second.id);
        release();
        await page.waitForFunction(() => !catalogEnrichment.current.busy);
        assert.equal(await page.locator('#enrichment-results').textContent(), '');
        assert.equal(await page.locator('.enrichment-body h3').first().textContent(), 'Other book');
        await page.setViewportSize({width: 390, height: 844});
        assert.ok(await page.locator('#enrichment-dialog').evaluate(node => node.getBoundingClientRect().width <= innerWidth));

        // An uncertain server error after commit blocks the underlying draft's Save.
        await page.locator('[data-action="close"]').click();
        await page.evaluate(async id => { app.hideForm(); await app.viewBook(id); await app.startEditItem(id); await app.showEditBookSearch(id); }, second.id);
        const uncertain = await api(`/api/items/${second.id}/enrichment`, 'POST', makeProposal({height_mm: 188}));
        await page.locator('[data-action="refresh"]').click();
        await page.locator(`[data-action="review"][data-id="${uncertain.id}"]`).click();
        await page.waitForFunction(id => catalogEnrichment.current.proposal?.id === id, uncertain.id);
        await page.route(`**/api/enrichment/${uncertain.id}/apply`, async route => {
            await route.fetch();
            await route.fulfill({status: 500, contentType: 'application/json', body: JSON.stringify({detail: 'Update response could not be completed'})});
        });
        await page.locator('[data-action="apply"]').click();
        await page.waitForFunction(() => document.querySelector('#edit-item-form').dataset.enrichmentStale === 'true');
        assert.equal((await api(`/api/items/${second.id}`)).height_mm, 188);
        await page.locator('[data-action="close"]').click();
        assert.equal(await page.locator('[data-edit-save]').isDisabled(), true);
        assert.match(await page.locator('.enrichment-edit-warning').textContent(), /cancel and reopen/);

        // The same person can have two roles; saving the editor must preserve both exact links.
        async function saveEditor() {
            const container = await page.locator('#book-form-container').elementHandle();
            await page.locator('[data-edit-save]').click();
            // updateBook first closes the form, then reloads and rerenders the library.
            // Wait for that render, so the next editor is not replaced by the previous save.
            await page.waitForFunction(previous => !previous.isConnected, container);
            await container.dispose();
        }
        await page.locator('#connection-retry').click();
        await page.waitForFunction(() => catalogClient.state === 'ready');
        await page.waitForFunction(() => app.books.length === 2);
        await page.setViewportSize({width: 1280, height: 900});
        await page.evaluate(() => new Promise(resolve => {
            layoutManager.loadLayout('dense-v1');
            document.getElementById('layout-stylesheet').addEventListener('load', resolve, {once: true});
        }));
        await page.evaluate(async id => { app.hideForm(); await app.startEditItem(id); await app.showEditBookSearch(id); }, second.id);
        const multiRole = await api(`/api/items/${second.id}/enrichment`, 'POST', makeProposal({translators: 'Fixture Multi', illustrators: 'Fixture Multi'}));
        await page.locator('[data-action="refresh"]').click();
        await page.locator(`[data-action="review"][data-id="${multiRole.id}"]`).click();
        await page.waitForFunction(id => catalogEnrichment.current.proposal?.id === id, multiRole.id);
        await page.locator('[data-action="apply"]').click();
        await page.waitForFunction(() => document.querySelector('.enrichment-status').textContent === 'Choices saved.');
        const linksBeforeSave = await api(`/api/items/${second.id}/people`);
        assert.equal(linksBeforeSave.length, 2);
        assert.equal(linksBeforeSave[0].person_id, linksBeforeSave[1].person_id);
        await page.locator('[data-action="dismiss"]').click();
        await saveEditor();
        assert.deepEqual(await api(`/api/items/${second.id}/people`), linksBeforeSave);
        await page.evaluate(id => app.startEditItem(id), second.id);
        const translatorLink = linksBeforeSave.find(link => link.role_type === 'translator');
        const illustratorLink = linksBeforeSave.find(link => link.role_type === 'illustrator');
        await page.evaluate(linkId => {
            app.pendingContributorsForEdit.find(link => link.id === linkId).character_name = 'Verified translator credit';
        }, translatorLink.id);
        await saveEditor();
        const changedLinks = await api(`/api/items/${second.id}/people`);
        assert.equal(changedLinks.find(link => link.id === translatorLink.id).character_name, 'Verified translator credit');
        assert.deepEqual(changedLinks.find(link => link.id === illustratorLink.id), illustratorLink);
        await page.evaluate(async ({itemId, linkId}) => {
            await app.startEditItem(itemId);
            app.pendingContributorsForEdit = app.pendingContributorsForEdit.filter(link => link.id !== linkId);
        }, {itemId: second.id, linkId: translatorLink.id});
        await saveEditor();
        assert.deepEqual(await api(`/api/items/${second.id}/people`), [illustratorLink]);
        assert.deepEqual(errors, []);
        console.log('PASS enrichment UI: unified Edit search, preserved draft/synced accepted fields, escaped evidence, apply/undo, stale conflict, closed-dialog isolation, four layouts at desktop/mobile sizes');
    } finally {
        if (browser) await browser.close();
        if (backend) backend.kill();
    }
})().catch(error => { console.error(error); process.exitCode = 1; });
