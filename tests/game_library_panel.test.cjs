const { test } = require('node:test');
const assert = require('node:assert/strict');
const { GameLibraryUI, ownershipDraft, ownershipPayload, newOwnershipKey, requestMatches, valueText } = require('../static/game-library.js');

const game = { id: 7, media_type: 'game', title: 'Synthetic game' };
const details = { is_dlc: false, base_game_id: null };
const json = (body, status = 200) => new Response(JSON.stringify(body), { status });

function fixture(fetch) {
    const host = { innerHTML: '', isConnected: true, attrs: {}, addEventListener() {}, removeEventListener() {},
        setAttribute(name, value) { this.attrs[name] = value; }, querySelector() { return null; }, contains() { return true; } };
    global.document = { getElementById: () => host };
    const notifications = [];
    const app = { books: [game], selectedBook: game, refreshes: 0,
        async refreshGameLibrary() { this.refreshes++; }, showNotification(...args) { notifications.push(args); }, viewBook() {} };
    const client = { generation: 1, info: { game_library: 1 }, fetch };
    return { ui: new GameLibraryUI(app, client), app, client, host, notifications };
}

test('ownership edits preserve source evidence, unknowns, empty strings and original marker codes', () => {
    const original = { key: 'source:42', store: '', platform: null, price: '0', acquisition_status: 'x',
        external_id: '00042', source_reference: 'sheet!A42', source_payload: { Bought: 'x', nested: ['f', 'a', 0] } };
    const draft = ownershipDraft(original);
    assert.deepEqual(ownershipPayload(draft, original), {});
    draft.price = '';
    assert.deepEqual(ownershipPayload(draft, original), { price: null });
    draft.price = '0'; draft.acquisition_status = 'a';
    assert.deepEqual(ownershipPayload(draft, original), { acquisition_status: 'a' });
    for (const code of ['0', 'x', 'f', 'a', 'unknown', '  a  ']) {
        assert.equal(ownershipPayload({ ...ownershipDraft(), price: code }).price, code);
    }
    assert.equal(valueText(null), 'Ismeretlen'); assert.equal(valueText(''), 'Üres érték');
    assert.equal(valueText(0), '0');
    assert.deepEqual(original.source_payload, { Bought: 'x', nested: ['f', 'a', 0] });
    assert.equal('key' in ownershipPayload(draft, original), false);
    assert.equal('source_payload' in ownershipPayload(draft, original), false);
});

test('new ownership identifiers require secure randomness and stay within the API key alphabet', () => {
    assert.equal(newOwnershipKey({ randomUUID: () => 'fixed-uuid' }), 'fixed-uuid');
    const key = newOwnershipKey({ getRandomValues: bytes => { bytes.fill(255); return bytes; } });
    assert.match(key, /^ui:[a-f0-9]{48}$/);
    assert.throws(() => newOwnershipKey({}), /Secure random/);
});

test('details and cards escape every raw field and show source codes without payment inference', async () => {
    const owner = { key: 'key-"<', store: '<img src=x onerror=alert(1)>', platform: 'PC & "X"', price: '0',
        acquisition_status: 'f', external_id: '00042', acquired_on: null, url: 'javascript:alert(1)',
        source_reference: '<script>source</script>', source_payload: { private: 'never-render-raw-source' } };
    const { ui, host } = fixture(async path => json(path.endsWith('/game') ? details : [owner]));
    await ui.open(game);
    assert.match(host.innerHTML, /&lt;img src=x onerror=alert\(1\)&gt;/);
    assert.match(host.innerHTML, /PC &amp; &quot;X&quot;/);
    assert.match(host.innerHTML, /data-owner-key="key-&quot;&lt;"/);
    assert.match(host.innerHTML, /<dd>0<\/dd>/); assert.match(host.innerHTML, /<dd>f<\/dd>/);
    assert.match(host.innerHTML, /<dd>Ismeretlen<\/dd>/);
    assert.doesNotMatch(host.innerHTML, /<img|<script|never-render-raw-source|href="javascript/);
    const card = ui.card({ ...game, game_summary: { is_dlc: true, ownerships: [owner] } });
    assert.match(card, /DLC/); assert.match(card, /&lt;img/); assert.doesNotMatch(card, /<img/);
    assert.equal(ui.panel({ media_type: 'book' }), '');
});

test('old servers and failed reads display explicit errors rather than an empty ownership list', async () => {
    let calls = 0;
    const { ui, client, host } = fixture(async () => { calls++; return json({}, 403); });
    client.info = {};
    await ui.open(game);
    assert.equal(calls, 0); assert.match(host.innerHTML, /Frissítsd a Media Catalog szervert/);
    client.info = { game_library: 1 };
    await ui.open(game);
    assert.match(host.innerHTML, /nincs játékjogosultságod/);
    assert.doesNotMatch(host.innerHTML, /Még nincs rögzített/);
});

test('base picker excludes DLC, self and unknown summaries and bounds a large catalog to 20 results', async () => {
    const { ui, app } = fixture(async path => json(path.endsWith('/game') ? details : []));
    app.books = [game, { id: 8, media_type: 'game', title: 'Synthetic DLC', game_summary: { is_dlc: true } },
        { id: 9, media_type: 'game', title: 'Synthetic unknown' },
        ...Array.from({ length: 2636 }, (_, index) => ({ id: index + 10, title: 'Sýnthetic base ' + index,
            edition: index === 0 ? 'Special Edition' : null, media_type: 'game', game_summary: { is_dlc: false } }))];
    await ui.open(game);
    ui.context.query = 'synthetic';
    assert.equal(ui.baseCandidates(ui.context).length, 20);
    assert.ok(ui.baseCandidates(ui.context).every(item => item.id >= 10));
    ui.context.query = 'special 10';
    assert.deepEqual(ui.baseCandidates(ui.context).map(item => item.id), [10]);
    assert.match(ui.baseResults(ui.context), /Special Edition \(#10\)/);
});

test('query blur preserves the rendered base candidate until its following click selects it', async () => {
    const { ui, app, host } = fixture(async path => json(path.endsWith('/game') ? details : []));
    const base = { id: 8, media_type: 'game', title: 'Synthetic orbital game', edition: 'Original', game_summary: { is_dlc: false } };
    app.books.push(base);
    await ui.open(game);
    ui.context.gameDraft.is_dlc = true;
    let resultGeneration = 0;
    const results = { set innerHTML(value) { this.html = value; resultGeneration++; } };
    host.querySelector = selector => selector === '.game-base-results' ? results : null;
    const query = { name: 'base_query', value: 'Synthetic orbital game' };
    ui.handle(ui.context, { type: 'input', target: query });
    assert.match(results.html, /data-item-id="8"/);
    const candidate = { dataset: { gameAction: 'choose-base', itemId: '8' }, disabled: false, generation: resultGeneration };
    host.contains = node => node === candidate && node.generation === resultGeneration;
    // Browsers dispatch this blur/change between pointer-down and the candidate's click.
    ui.handle(ui.context, { type: 'change', target: query });
    assert.equal(resultGeneration, candidate.generation, 'blur must not detach the pending click target');
    ui.handle(ui.context, { type: 'click', target: { closest: () => candidate } });
    assert.equal(ui.context.gameDraft.base_game_id, base.id);
    assert.equal(ui.context.query, '');
});

test('mutation receipt is followed by fresh reads and sends only changed human fields', async () => {
    let owner = { key: 'steam:pc', store: 'Steam', platform: 'PC', price: 'x', source_reference: 'sheet!42', source_payload: { Bought: 'x' } };
    const writes = [];
    const { ui, app } = fixture(async (path, options = {}) => {
        if (options.method) {
            writes.push({ path, ...options }); owner = { ...owner, ...JSON.parse(options.body) };
            return json({ key: owner.key });
        }
        return json(path.endsWith('/game') ? details : [owner]);
    });
    await ui.open(game);
    await ui.mutate(ui.context, { kind: 'update', key: owner.key, payload: { price: null } });
    assert.equal(writes.length, 1);
    assert.equal(writes[0].path, '/api/items/7/ownerships/steam%3Apc');
    assert.deepEqual(JSON.parse(writes[0].body), { price: null });
    assert.equal(ui.context.ownerships[0].price, null);
    assert.deepEqual(ui.context.ownerships[0].source_payload, { Bought: 'x' });
    assert.equal(app.refreshes, 1); assert.equal(ui.context.pending, null);
});

test('saving either game details or ownership preserves the other unsaved form', async () => {
    let remoteDetails = { ...details }, owners = [];
    const { ui } = fixture(async (path, options = {}) => {
        if (options.method && path.endsWith('/game')) { remoteDetails = JSON.parse(options.body); return json(remoteDetails); }
        if (options.method) { const owner = JSON.parse(options.body); owners = [owner]; return json({ key: owner.key }); }
        return json(path.endsWith('/game') ? remoteDetails : owners);
    });
    await ui.open(game);
    const editor = { key: 'ui:other-form', original: null, draft: { ...ownershipDraft(), store: 'Unsubmitted store' } };
    ui.context.editor = editor;
    await ui.mutate(ui.context, { kind: 'game', payload: { is_dlc: true, base_game_id: null } });
    assert.equal(ui.context.editor, editor);
    assert.equal(ui.drafts.get(game.id).editor.draft.store, 'Unsubmitted store');
    ui.context.gameDraft = { is_dlc: false, base_game_id: null };
    await ui.mutate(ui.context, { kind: 'create', key: editor.key,
        payload: { key: editor.key, ...ownershipPayload(editor.draft) } });
    assert.equal(ui.context.editor, null);
    assert.deepEqual(ui.context.gameDraft, { is_dlc: false, base_game_id: null });
    assert.equal(ui.context.details.is_dlc, true);
    assert.equal(ui.hasDraft(), true);
});

test('lost create response reconciles the exact stable key without a duplicate POST', async () => {
    let owners = [], writes = 0;
    const payload = { key: 'ui:stable-request', ...ownershipPayload({ ...ownershipDraft(), store: 'GOG', price: '0' }) };
    const { ui, app } = fixture(async (path, options = {}) => {
        if (options.method) {
            writes++; owners = [{ ...JSON.parse(options.body), source_payload: {} }];
            throw new Error('Connection interrupted after commit');
        }
        return json(path.endsWith('/game') ? details : owners);
    });
    await ui.open(game);
    const ctx = ui.context;
    ctx.editor = { key: payload.key, original: null, draft: ownershipDraft(payload) };
    await ui.mutate(ctx, { kind: 'create', key: payload.key, payload });
    assert.equal(ctx.pending.payload, payload); assert.equal(ctx.editor.key, payload.key);
    assert.equal(ui.drafts.get(game.id).pending.key, payload.key);
    assert.match(ctx.host.innerHTML, /visszaellenőrzésre vár/);
    await ui.reconcile(ctx);
    assert.equal(writes, 1); assert.equal(ctx.pending, null); assert.equal(ctx.editor, null);
    assert.equal(app.refreshes, 1);
});

test('closing a detail panel retains an uncertain draft for the same catalog without exposing it in another item', async () => {
    let owners = [];
    const payload = { key: 'ui:retained', store: 'GOG' };
    const { ui, app } = fixture(async (path, options = {}) => {
        if (options.method) { owners = [{ ...payload, source_payload: {} }]; throw new Error('lost response'); }
        return json(path.endsWith('/game') ? details : owners);
    });
    await ui.open(game);
    await ui.mutate(ui.context, { kind: 'create', key: payload.key, payload });
    ui.close();
    assert.equal(ui.context, null); assert.equal(ui.drafts.get(game.id).pending.key, payload.key);
    const another = { ...game, id: 8 }; app.selectedBook = another;
    await ui.open(another);
    assert.equal(ui.context.pending, null);
    app.selectedBook = game;
    await ui.open(game);
    assert.equal(ui.context.pending.key, payload.key);
    await ui.reconcile(ui.context);
    assert.equal(ui.drafts.has(game.id), false);
});

test('uncommitted uncertain create retries the identical request while conflicting readback blocks a retry', async () => {
    let writes = [], owners = [], fail = true;
    const payload = { key: 'ui:unchanged', store: 'Steam', price: 'a' };
    const { ui } = fixture(async (path, options = {}) => {
        if (options.method) {
            writes.push(options.body);
            if (fail) { fail = false; throw new Error('offline'); }
            owners = [{ ...payload, source_payload: {} }]; return json({ key: payload.key });
        }
        return json(path.endsWith('/game') ? details : owners);
    });
    await ui.open(game);
    await ui.mutate(ui.context, { kind: 'create', key: payload.key, payload });
    await ui.reconcile(ui.context);
    assert.deepEqual(writes, [JSON.stringify(payload), JSON.stringify(payload)]);
    ui.context.pending = { kind: 'create', key: payload.key, payload: { ...payload, store: 'Changed' } };
    await ui.reconcile(ui.context);
    assert.equal(writes.length, 2);
    assert.match(ui.context.error, /eltérő adatok/);
    assert.ok(ui.context.pending);
});

test('catalog switches and closed panels discard late reads and prevent any new mutation', async () => {
    let resolveReads;
    const ready = new Promise(resolve => { resolveReads = resolve; });
    let calls = 0;
    const { ui, client, host } = fixture(async path => { calls++; await ready; return json(path.endsWith('/game') ? details : []); });
    const opening = ui.open(game);
    const ctx = ui.context;
    const initial = host.innerHTML;
    client.generation++;
    resolveReads(); await opening;
    assert.equal(host.innerHTML, initial);
    await ui.mutate(ctx, { kind: 'game', payload: { is_dlc: true, base_game_id: null } });
    assert.equal(calls, 2);
    ui.reset(); assert.equal(ui.drafts.size, 0); assert.equal(ui.context, null);
    client.fetch = async path => json(path.endsWith('/game') ? details : []);
    await ui.open(game);
    host.isConnected = false;
    await ui.mutate(ui.context, { kind: 'delete', key: 'closed' });
    assert.equal(ui.context.pending, null);
});

test('double submit is suppressed and unknown response receipts preserve a pending reconciliation', async () => {
    let resolveWrite;
    let writes = 0;
    const { ui } = fixture(async (path, options = {}) => {
        if (options.method) { writes++; return new Promise(resolve => { resolveWrite = resolve; }); }
        return json(path.endsWith('/game') ? details : []);
    });
    await ui.open(game);
    const pending = { kind: 'create', key: 'ui:one', payload: { key: 'ui:one', store: 'Steam' } };
    const saving = ui.mutate(ui.context, pending);
    await ui.mutate(ui.context, pending);
    assert.equal(writes, 1); assert.equal(ui.confirmLeave(), false);
    resolveWrite(json({ key: 'unexpected' })); await saving;
    assert.equal(ui.context.pending.key, pending.key);
    assert.match(ui.context.error, /bizonytalan/);
});

test('missing app notification helpers never break busy navigation or confirmed saves', async () => {
    let saved = false;
    const { ui, app } = fixture(async (path, options = {}) => {
        if (options.method) { saved = true; return json({ is_dlc: true, base_game_id: null }); }
        return json(path.endsWith('/game') ? { is_dlc: saved, base_game_id: null } : []);
    });
    delete app.showNotification;
    await ui.open(game);
    ui.context.busy = true;
    assert.equal(ui.confirmLeave(), false);
    assert.match(ui.context.error, /Várd meg/);
    ui.context.busy = false;
    await ui.mutate(ui.context, { kind: 'game', payload: { is_dlc: true, base_game_id: null } });
    assert.equal(ui.context.pending, null);
    assert.match(ui.context.notice, /Mentve és visszaellenőrizve/);
});

test('fresh readback failure remains pending, while a list refresh failure does not repeat a confirmed write', async () => {
    let phase = 'initial', writes = 0;
    const { ui, app } = fixture(async (path, options = {}) => {
        if (options.method) { writes++; phase = 'failed-read'; return json({ is_dlc: true, base_game_id: null }); }
        if (phase === 'failed-read') return json({}, 502);
        return json(path.endsWith('/game') ? { is_dlc: phase === 'committed', base_game_id: null } : []);
    });
    await ui.open(game);
    await ui.mutate(ui.context, { kind: 'game', payload: { is_dlc: true, base_game_id: null } });
    assert.ok(ui.context.pending);
    phase = 'committed'; app.refreshGameLibrary = async () => { throw new Error('summary unavailable'); };
    await ui.reconcile(ui.context);
    assert.equal(writes, 1); assert.equal(ui.context.pending, null);
    assert.match(ui.context.notice, /lista frissítése nem sikerült/);
});

test('accepted ownership writes retain their exact key when readback returns 403 or 404', async () => {
    for (const status of [403, 404]) {
        const payload = { key: 'ui:accepted-' + status, ...ownershipPayload({ ...ownershipDraft(), store: 'Steam' }) };
        let owners = [], rejectReads = false, writes = 0;
        const { ui } = fixture(async (path, options = {}) => {
            if (options.method) {
                writes++; owners = [{ ...JSON.parse(options.body), source_payload: {} }]; rejectReads = true;
                return json({ key: payload.key });
            }
            if (rejectReads) return json({}, status);
            return json(path.endsWith('/game') ? details : owners);
        });
        await ui.open(game);
        ui.context.editor = { key: payload.key, original: null, draft: ownershipDraft(payload) };
        await ui.mutate(ui.context, { kind: 'create', key: payload.key, payload });
        assert.equal(ui.context.pending.key, payload.key, 'accepted write keeps the pending key after ' + status);
        assert.equal(ui.drafts.get(game.id).pending.payload, payload);
        assert.equal(ui.context.editor.key, payload.key);
        assert.match(ui.context.host.innerHTML, /visszaellenőrzésre vár/);
        await ui.mutate(ui.context, { kind: 'create', key: 'ui:duplicate', payload: { key: 'ui:duplicate' } });
        assert.equal(writes, 1, 'pending accepted write blocks a second create');
        rejectReads = false;
        await ui.reconcile(ui.context);
        assert.equal(writes, 1, 'known exact record reconciles without another POST');
        assert.equal(ui.context.pending, null);
        assert.equal(ui.context.ownerships[0].key, payload.key);
    }
});

test('the actual session caller controls read-only UI and agents without permissions fail closed', async () => {
    const { ui, client, host } = fixture(async path => json(path.endsWith('/game') ? details : [{ key: 'own', store: 'Steam' }]));
    client.caller = { type: 'agent', id: 'readonly-client', permissions: { game: ['read'] } };
    client.session = { permissions: { game: ['read', 'create', 'update', 'delete'] } };
    await ui.open(game);
    assert.doesNotMatch(host.innerHTML, /data-game-action="(?:add|edit|delete)"|DLC-adatok mentése/);
    assert.match(host.innerHTML, /olvasási jogosultságod van/);
    assert.equal(ui.allowed('read'), true);
    client.caller = { type: 'agent', id: 'missing-permissions' };
    assert.equal(ui.allowed('create'), false); assert.equal(ui.allowed('update'), false); assert.equal(ui.allowed('delete'), false);
    client.caller = { type: 'agent', permissions: { game: 'create' } };
    assert.equal(ui.allowed('create'), false);
    client.caller = { type: 'agent', permissions: { game: ['read', 'create'] } };
    await ui.open(game);
    assert.match(host.innerHTML, /data-game-action="add"/);
    assert.doesNotMatch(host.innerHTML, /data-game-action="(?:edit|delete)"|DLC-adatok mentése/);
});

test('known independent permissions control editing while failed writes stay actionable', async () => {
    const { ui, client, host } = fixture(async (path, options = {}) => options.method ? json({}, 403) : json(path.endsWith('/game') ? details : [{ key: 'own', store: 'Steam' }]));
    client.session = { permissions: { game: ['read', 'create'] } };
    await ui.open(game);
    assert.match(host.innerHTML, /data-game-action="add"/);
    assert.doesNotMatch(host.innerHTML, /data-game-action="edit"|data-game-action="delete"|DLC-adatok mentése/);
    await ui.mutate(ui.context, { kind: 'create', key: 'ui:forbidden', payload: { key: 'ui:forbidden' } });
    assert.equal(ui.context.pending, null);
    assert.match(ui.context.error, /nincs játékjogosultságod/);
});

test('reconciliation compares only the exact known mutation and never treats a different record as success', () => {
    assert.equal(requestMatches({ kind: 'game', payload: { is_dlc: true, base_game_id: null } }, details, []), false);
    assert.equal(requestMatches({ kind: 'delete', key: 'gone' }, details, []), true);
    assert.equal(requestMatches({ kind: 'update', key: 'owned', payload: { price: null } }, details,
        [{ key: 'owned', price: null, source_payload: { retained: true } }]), true);
    assert.equal(requestMatches({ kind: 'create', key: 'owned', payload: { key: 'owned', price: '0' } }, details,
        [{ key: 'owned', price: 0 }]), false);
});
