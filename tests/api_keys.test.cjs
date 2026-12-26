const { test } = require('node:test');
const assert = require('node:assert/strict');
const { defaultExpiry, localDateTime, expiryPayload, keyState, connectionDocument, collectPermissions, ApiKeySettings } = require('../static/api-keys.js');

test('default expiry preserves the date ten calendar years later including leap day clamping', () => {
    assert.equal(defaultExpiry(new Date('2026-12-26T14:10:01Z')), '2036-12-26T14:10:01.000Z');
    assert.equal(defaultExpiry(new Date('2024-02-29T14:10:01Z')), '2034-02-28T14:10:01.000Z');
});

test('each operation remains independent, including create without read, while empty rows are omitted', () => {
    assert.deepEqual(collectPermissions(['game', 'book', 'future-type'], (type, operation) =>
        type === 'game' && ['create', 'delete'].includes(operation)), {
        game: ['create', 'delete']
    });
    assert.deepEqual(collectPermissions(['game'], () => false), {});
});

test('permission-only edits preserve the exact expiry with seconds and milliseconds', () => {
    const key = { expires_at: '2036-12-26T14:10:59.987Z' };
    assert.deepEqual(expiryPayload(key, 'custom', localDateTime(key.expires_at)), {});
    const changed = '2040-01-02T03:04';
    assert.deepEqual(expiryPayload(key, 'custom', changed), { expires_at: new Date(changed).toISOString() });
    assert.throws(() => expiryPayload(null, 'custom', ''));
});

test('revocation takes precedence over expiry and enabled expired keys remain distinct', () => {
    const now = Date.parse('2026-12-26T12:00:00Z');
    assert.equal(keyState({ enabled: false, expires_at: '2036-01-01' }, now).id, 'revoked');
    assert.equal(keyState({ enabled: true, expires_at: '2026-12-26T12:00:00Z' }, now).id, 'expired');
    assert.equal(keyState({ enabled: true, expires_at: '2036-01-01' }, now).id, 'active');
});

test('one-time connection export contains only client fields and rejects embedded server credentials', () => {
    const key = { id: 'reader', catalog_id: 'catalog-identity', permissions: { game: ['read'] },
        expires_at: '2036-12-26T12:00:00Z', enabled: true, token_sha256: 'never-export' };
    assert.deepEqual(JSON.parse(connectionDocument('https://catalog.example/', key, 'synthetic-only')), {
        id: key.id, catalog_id: key.catalog_id, permissions: key.permissions,
        expires_at: key.expires_at, server_url: 'https://catalog.example', token: 'synthetic-only'
    });
    for (const address of ['https://owner:secret@catalog.example', 'https://catalog.example/?token=secret', 'https://catalog.example/#secret'])
        assert.throws(() => connectionDocument(address, key, 'synthetic-only'));
});

test('unsupported and disconnected clients receive no management request', () => {
    for (const client of [{ state: 'disconnected' }, { state: 'ready', info: {} }]) {
        const messages = [];
        const settings = { client, active: false, pane: { closest: () => null },
            message: message => messages.push(message), load: () => assert.fail('Unexpected owner request') };
        ApiKeySettings.prototype.sync.call(settings);
        assert.equal(messages.length, 1);
        assert.match(messages[0], client.state === 'ready' ? /nem támogatja/ : /nyiss meg/);
    }
});

test('agent 403 never renders owner controls or retains credential metadata', async () => {
    const messages = [];
    const settings = { revision: 0, active: true, data: { keys: [{ id: 'previous-owner-key' }] }, clearSecret() {}, setBusy() {},
        message: message => messages.push(message), render: () => assert.fail('Unexpected owner controls'),
        client: { fetch: async endpoint => {
            assert.equal(endpoint, '/api/access/keys'); return new Response('{}', { status: 403 });
        } } };
    await ApiKeySettings.prototype.load.call(settings);
    assert.equal(settings.data, null);
    assert.match(messages.at(-1), /tulajdonosi belépés/);
});

test('an issuance reply after navigation cannot reveal its token or update the previous catalog', async () => {
    let finish;
    const settings = { revision: 1, active: true, setBusy() {},
        client: { fetch: () => new Promise(resolve => { finish = resolve; }) },
        render: () => assert.fail('Stale response rendered'), showSecret: () => assert.fail('Stale token revealed') };
    const save = ApiKeySettings.prototype.save.call(settings, null, { id: 'reader' }, { hidden: false });
    settings.revision++; settings.active = false;
    finish(new Response(JSON.stringify({ key: { id: 'reader' }, token: 'synthetic-only' })));
    await save;
});

test('closing a one-time display clears its textarea, secret references and download URL', () => {
    let removed = false;
    const input = { value: 'synthetic-only' };
    const settings = { secret: input.value, secretKey: { id: 'reader' },
        downloadURL: URL.createObjectURL(new Blob(['synthetic-only'])),
        host: { querySelector: () => ({ querySelector: () => input, remove: () => { removed = true; } }) } };
    ApiKeySettings.prototype.clearSecret.call(settings);
    assert.equal(settings.secret, null); assert.equal(settings.secretKey, null);
    assert.equal(settings.downloadURL, null); assert.equal(input.value, ''); assert.equal(removed, true);
});

test('gateway errors make issuance and edits uncertain and require a list refresh before another write', async () => {
    for (const key of [null, { id: 'existing' }]) {
        let requests = 0, refresh = null;
        const controls = [{ id: 'api-key-save' }, { id: 'api-key-new' }, { id: 'api-keys-refresh' }];
        const settings = { revision: 1, active: true, busy: false, uncertain: false,
            setBusy(value) { this.busy = value; }, host: { querySelectorAll: () => controls },
            client: { fetch: async () => { requests++; return new Response('{}', { status: 502 }); } },
            button: (label, action) => ({ label, action }) };
        const error = { hidden: true, after: button => { refresh = button; } };
        await ApiKeySettings.prototype.save.call(settings, key, {}, error);
        assert.equal(settings.uncertain, true); assert.equal(error.hidden, false);
        assert.equal(controls[0].disabled, true); assert.equal(controls[1].disabled, true);
        assert.equal(controls[2].disabled, false); assert.match(refresh.label, /frissítése/);
        await ApiKeySettings.prototype.save.call(settings, key, {}, error);
        assert.equal(requests, 1, 'An uncertain write must not be replayed');
    }
});
