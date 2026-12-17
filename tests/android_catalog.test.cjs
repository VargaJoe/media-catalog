const { test } = require('node:test');
const assert = require('node:assert/strict');
const { create } = require('../static/android-catalog.js');

function fixture(onRequest, reply = Buffer.from('{"ok":true}'), overrides = {}) {
    const jobs = new Map(); let sequence = 0, released = 0, network = 0;
    const connection = { mode: 'local', base: 'http://127.0.0.1:12345', token: 'generation', generation: 'generation' };
    const plugin = {
        loadSession: async () => ({ connection }),
        transferBegin: async value => { const id = String(++sequence); jobs.set(id, { ...value, bytes: [] }); return { id }; },
        transferWrite: async ({ id, base64 }) => {
            const bytes = Buffer.from(base64, 'base64'); assert.ok(bytes.length <= 196608); jobs.get(id).bytes.push(bytes);
        },
        transferFinish: async ({ id }) => {
            const job = jobs.get(id); await onRequest?.(job, Buffer.concat(job.bytes));
            return { status: 200, headers: { 'Content-Type': 'application/json' }, size: reply.length };
        },
        transferRead: async ({ offset }) => ({ base64: reply.subarray(offset, offset + 196608).toString('base64') }),
        transferRelease: async ({ id }) => { released++; jobs.delete(id); }
    };
    Object.assign(plugin, overrides);
    const client = { mode: 'local', transport: async () => { network++; return new Response('remote'); } };
    const bridge = create(client, plugin);
    return { client, bridge, plugin, jobs, released: () => released, network: () => network };
}

test('native chunks preserve full multipart XML, Unicode names and binary covers without network fetch', async () => {
    const image = new Uint8Array(410000).map((_, i) => i % 253);
    const form = new FormData();
    form.append('file', new Blob(['<catalog>Árvíztűrő</catalog>'], { type: 'text/xml' }), 'katalógus.xml');
    form.append('covers', new Blob([image], { type: 'image/png' }), 'borító.png');
    form.append('cover_paths', '["képek/borító.png"]');
    const f = fixture(async (job, bytes) => {
        assert.equal(job.generation, 'generation'); assert.equal(job.path, '/api/import-clz/preview');
        assert.equal(job.method, 'POST'); assert.equal(job.headers.Authorization, undefined);
        const data = await new Response(bytes, { headers: job.headers }).formData();
        assert.equal(await data.get('file').text(), '<catalog>Árvíztűrő</catalog>');
        assert.deepEqual(Buffer.from(await data.get('covers').arrayBuffer()), Buffer.from(image));
        assert.equal(data.get('cover_paths'), '["képek/borító.png"]');
    });
    await f.bridge.load_catalog_session();
    const response = await f.client.transport('http://127.0.0.1:12345/api/import-clz/preview', { method: 'POST', body: form });
    assert.deepEqual(await response.json(), { ok: true }); assert.equal(f.network(), 0); assert.equal(f.released(), 1);
});

test('large native binary replies are chunked and released; remote mode keeps ordinary HTTPS fetch', async () => {
    const bytes = Buffer.alloc(600000, 133); const f = fixture(null, bytes);
    await f.bridge.load_catalog_session();
    assert.deepEqual(Buffer.from(await (await f.client.transport('http://127.0.0.1:12345/media/covers/test.png', {})).arrayBuffer()), bytes);
    assert.equal(f.released(), 1); f.client.mode = 'remote';
    assert.equal(await (await f.client.transport('https://catalog.example.test/api/items', {})).text(), 'remote');
    assert.equal(f.network(), 1);
});

test('abort and a changed/foreign native endpoint cannot send a catalog request', async () => {
    const f = fixture(); await f.bridge.load_catalog_session();
    const abort = new AbortController(); abort.abort();
    await assert.rejects(f.client.transport('http://127.0.0.1:12345/api/items', { signal: abort.signal }), { name: 'AbortError' });
    await assert.rejects(f.client.transport('http://127.0.0.1:12346/api/items', {}));
    await assert.rejects(f.client.transport('http://127.0.0.1:12345/static/index.html', {}));
    assert.equal(f.jobs.size, 0); assert.equal(f.network(), 0);
});

test('native request rejection releases staged bytes and is never automatically retried', async () => {
    const f = fixture(); let sends = 0;
    f.plugin.transferFinish = async () => { sends++; throw new Error('Connection interrupted: inspect before repeating'); };
    await f.bridge.load_catalog_session();
    await assert.rejects(f.client.transport('http://127.0.0.1:12345/api/items', { method: 'POST', body: '{"title":"Őrzött"}' }));
    assert.equal(sends, 1); assert.equal(f.released(), 1); assert.equal(f.jobs.size, 0);
});

test('a rejected storage preflight becomes a visible conflict without sending or retrying the API write', async () => {
    const f = fixture(); let sends = 0;
    f.plugin.transferFinish = async () => { sends++; throw Object.assign(new Error('The external catalog changed; both copies are preserved.'), { code: 'CATALOG_STORAGE' }); };
    await f.bridge.load_catalog_session();
    const response = await f.client.transport('http://127.0.0.1:12345/api/items', { method: 'POST', body: '{}' });
    assert.equal(response.status, 409); assert.match((await response.json()).detail, /both copies are preserved/);
    assert.equal(sends, 1); assert.equal(f.released(), 1);
});

test('named native creation passes the entered name once and activates its returned transport', async () => {
    let creations = 0;
    const connection = { mode: 'local', base: 'http://127.0.0.1:12346', token: 'named', generation: 'named' };
    const f = fixture(job => {
        assert.equal(job.generation, 'named');
        assert.equal(job.path, '/api/items');
    }, undefined, {
        createNamedCatalog: async options => {
            creations++;
            assert.deepEqual(options, { name: 'Árvíztűrő könyvtár' });
            return { active: { mode: 'local', name: options.name }, connection };
        },
        chooseCatalog: async () => { assert.fail('Named creation must not request another native name dialog'); }
    });
    await f.bridge.load_catalog_session();
    const session = await f.bridge.create_named_catalog('Árvíztűrő könyvtár');
    assert.equal(session.active.name, 'Árvíztűrő könyvtár');
    await f.client.transport(connection.base + '/api/items', {});
    assert.equal(creations, 1); assert.equal(f.network(), 0); assert.equal(f.released(), 1);
});

test('legacy native bridges leave named creation unavailable for the explicit picker fallback', () => {
    assert.equal(fixture().bridge.create_named_catalog, undefined);
});

test('nativePromise-only Capacitor supports named creation without opening a legacy dialog', async () => {
    const previous = globalThis.Capacitor, calls = [];
    const result = { active: { mode: 'local', name: 'Saját könyvtár' }, connection: null };
    globalThis.Capacitor = { nativePromise: async (plugin, method, options) => {
        calls.push({ plugin, method, options });
        assert.equal(method, 'createNamedCatalog');
        return result;
    } };
    try {
        const bridge = create({ mode: 'remote', transport: async () => assert.fail('Creation must stay native') });
        assert.equal(await bridge.create_named_catalog('Saját könyvtár'), result);
        assert.deepEqual(calls, [{ plugin: 'CatalogRuntime', method: 'createNamedCatalog', options: { name: 'Saját könyvtár' } }]);
    } finally {
        if (previous === undefined) delete globalThis.Capacitor;
        else globalThis.Capacitor = previous;
    }
});

test('selected-cover staging and cleanup preserve native endpoint, method and multipart mapping', async () => {
    const paths = [], uploadId = 'f7f97fd2-ea87-42e6-9c5c-4fdb549b492d';
    const f = fixture(async (job, bytes) => {
        paths.push([job.method, job.path]);
        assert.equal(job.headers.Authorization, undefined);
        if (job.method === 'POST') {
            const data = await new Response(bytes, { headers: job.headers }).formData();
            assert.equal(data.get('cover_paths'), '["képek/borító.png"]');
            assert.equal(data.get('upload_id'), uploadId);
            assert.deepEqual(Buffer.from(await data.get('covers').arrayBuffer()), Buffer.from([1, 2, 3]));
        } else assert.equal(bytes.length, 0);
    });
    await f.bridge.load_catalog_session();
    const form = new FormData();
    form.append('cover_paths', '["képek/borító.png"]'); form.append('upload_id', uploadId);
    form.append('covers', new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' }), 'borító.png');
    await f.client.transport('http://127.0.0.1:12345/api/import-clz/assets', { method: 'POST', body: form });
    await f.client.transport('http://127.0.0.1:12345/api/import-clz/assets/' + uploadId, { method: 'DELETE' });
    assert.deepEqual(paths, [['POST', '/api/import-clz/assets'], ['DELETE', '/api/import-clz/assets/' + uploadId]]);
    assert.equal(f.network(), 0); assert.equal(f.released(), 2); assert.equal(f.jobs.size, 0);
});
