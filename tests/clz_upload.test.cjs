const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const helper = require('../static/clz-upload.js');

const MiB = 1024 * 1024;
const image = (name = 'cover.png', contents = 'synthetic', relative = '') => {
    const file = new File([contents], name, { type: 'image/png' });
    if (relative) Object.defineProperty(file, 'webkitRelativePath', { value: relative });
    return file;
};
const files = count => Array.from({ length: count }, (_, index) => image(`${index}.png`));
const reply = (value, status = 200) => new Response(JSON.stringify(value), { status });
function fixture({ staged = true, handle } = {}) {
    const calls = [], id = randomUUID(); let receivedFiles = 0, receivedBytes = 0;
    const client = { base: 'https://synthetic.example.test', generation: 7, info: { clz_staged_covers: staged },
        async fetch(endpoint, options) {
            const call = { endpoint, ...options }; calls.push(call);
            if (handle) { const result = await handle(call, calls, client); if (result) return result; }
            if (options.method === 'DELETE') return reply({ deleted: true });
            assert.equal(endpoint, '/api/import-clz/assets');
            const images = options.body.getAll('covers');
            assert.ok(images.length <= 32);
            assert.ok(images.reduce((sum, file) => sum + file.size, 0) <= 16 * MiB);
            assert.equal(options.body.get('upload_id'), receivedFiles ? id : null);
            receivedFiles += images.length;
            receivedBytes += images.reduce((sum, file) => sum + file.size, 0);
            return reply({ upload_id: id, received_files: receivedFiles, received_bytes: receivedBytes });
        } };
    return { client, calls, id };
}

test('batches obey both 32-image and 16-MiB bounds without a whole-selection count ceiling', () => {
    const selection = Array.from({ length: 544 }, (_, index) => ({ name: `${index}.png`, size: 192 * 1024 }));
    const result = helper.batches(selection);
    assert.equal(result.length, 17);
    assert.equal(result.flat().length, 544);
    assert.equal(result.flat().reduce((sum, file) => sum + file.size, 0), 102 * MiB);
    assert.deepEqual(helper.batches([{ name: 'a.png', size: 10 * MiB }, { name: 'b.png', size: 7 * MiB }]).map(batch => batch.length), [1, 1]);
    assert.deepEqual(helper.batches([{ name: 'a.png', size: 8 * MiB }, { name: 'b.png', size: 8 * MiB }]).map(batch => batch.length), [2]);
});

test('unsupported, empty or oversized individual images reject before any request', async () => {
    const f = fixture();
    for (const file of [{ name: 'x.png', size: 0 }, { name: 'x.png', size: 10 * MiB + 1 }, { name: 'x.txt', size: 1 }]) {
        assert.throws(() => helper.batches([file]), /10 MiB/);
        await assert.rejects(helper.prepare(f.client, [file]), /10 MiB/);
    }
    assert.equal(f.calls.length, 0);
});

test('multipart batches retain relative paths, reuse the ID and verify cumulative receipts', async () => {
    const f = fixture(), selection = files(33), progress = [];
    Object.defineProperty(selection[0], 'webkitRelativePath', { value: 'fictional export/őrzött/0.png' });
    const ticket = await helper.prepare(f.client, selection, { onProgress: (...value) => progress.push(value) });
    assert.equal(ticket.id, f.id);
    assert.equal(ticket.base, f.client.base);
    assert.equal(ticket.generation, f.client.generation);
    assert.deepEqual(ticket.files, selection);
    assert.notEqual(ticket.files, selection);
    assert.equal(f.calls.length, 2);
    assert.equal(JSON.parse(f.calls[0].body.get('cover_paths'))[0], 'fictional export/őrzött/0.png');
    assert.deepEqual(progress, [[32, 33], [33, 33]]);
    for (const call of f.calls) {
        assert.equal(call.timeout, 300000);
        assert.equal(call.method, 'POST');
        assert.equal(call.body.get('file'), null, 'Staging must never send the XML or initiate an import');
    }
});

test('preview-to-confirm preparation reuses the same selected File objects without uploading again', async () => {
    const f = fixture(), selection = files(33);
    const ticket = await helper.prepare(f.client, selection);
    assert.equal(await helper.prepare(f.client, selection.slice(), { existing: ticket }), ticket);
    assert.equal(f.calls.length, 2);
});

test('a fresh selection with identical names and sizes is uploaded rather than reusing stale bytes', async () => {
    const f = fixture(), old = files(1), current = files(1);
    const ticket = { id: f.id, base: f.client.base, generation: f.client.generation, files: old };
    const next = await helper.prepare(f.client, current, { existing: ticket });
    assert.notEqual(next, ticket);
    assert.equal(f.calls.length, 1);
    assert.equal(next.files[0], current[0]);
});

test('legacy servers retain the direct small-selection fallback and give an actionable large-selection error', async () => {
    const f = fixture({ staged: false });
    assert.equal(await helper.prepare(f.client, files(2)), null);
    assert.equal(await helper.prepare(f.client, []), null);
    await assert.rejects(helper.prepare(f.client, files(501)), /frissíteni.*szerver/i);
    const large = Array.from({ length: 11 }, (_, index) => ({ name: `${index}.png`, size: 10 * MiB }));
    await assert.rejects(helper.prepare(f.client, large), /frissíteni.*szerver/i);
    assert.equal(f.calls.length, 0);
});

test('invalid receipt UUID never becomes an upload ticket or authorizes another request', async () => {
    const f = fixture({ handle: () => reply({ upload_id: '../../not-an-id', received_files: 1, received_bytes: 9 }) });
    await assert.rejects(helper.prepare(f.client, [image()]), /nem igazolta/);
    assert.equal(f.calls.length, 1);
});

test('mismatched cumulative receipt cleans the known session and stops further batches', async () => {
    for (const invalid of [{ received_files: 0 }, { received_bytes: 0 }]) {
        const id = randomUUID();
        const f = fixture({ handle: call => call.method === 'POST' ? reply({ upload_id: id, received_files: 32, received_bytes: 32 * 9, ...invalid }) : null });
        await assert.rejects(helper.prepare(f.client, files(65)), /Hiányos/);
        assert.deepEqual(f.calls.map(call => call.method), ['POST', 'DELETE']);
        assert.equal(f.calls[1].endpoint, '/api/import-clz/assets/' + id);
    }
});

test('a changed ID in a later receipt cannot replace the original cleanup ownership', async () => {
    const f = fixture({ handle: (call, calls) => calls.length === 2 && call.method === 'POST'
        ? reply({ upload_id: randomUUID(), received_files: 33, received_bytes: 33 * 9 }) : null });
    await assert.rejects(helper.prepare(f.client, files(33)), /nem igazolta/);
    assert.deepEqual(f.calls.map(call => call.method), ['POST', 'POST', 'DELETE']);
    assert.equal(f.calls.at(-1).endpoint, '/api/import-clz/assets/' + f.id);
});

test('a rejected later batch preserves server detail and releases the partial selection', async () => {
    const f = fixture({ handle: (call, calls) => calls.length === 2 && call.method === 'POST'
        ? reply({ detail: 'Synthetic expired session' }, 404) : null });
    await assert.rejects(helper.prepare(f.client, files(33)), /Synthetic expired session/);
    assert.deepEqual(f.calls.map(call => call.method), ['POST', 'POST', 'DELETE']);
});

test('abort before a first batch sends nothing and abort after a receipt cleans only that upload', async () => {
    let f = fixture(), controller = new AbortController(); controller.abort();
    await assert.rejects(helper.prepare(f.client, [image()], { signal: controller.signal }), { name: 'AbortError' });
    assert.equal(f.calls.length, 0);
    f = fixture(); controller = new AbortController();
    await assert.rejects(helper.prepare(f.client, files(65), { signal: controller.signal, onProgress: () => controller.abort() }), { name: 'AbortError' });
    assert.deepEqual(f.calls.map(call => call.method), ['POST', 'DELETE']);
});

test('an already aborted reused ticket must not authorize preview or confirmation', async () => {
    const f = fixture(), selection = files(1), ticket = await helper.prepare(f.client, selection);
    const controller = new AbortController(); controller.abort();
    await assert.rejects(helper.prepare(f.client, selection, { existing: ticket, signal: controller.signal }), { name: 'AbortError' });
    assert.equal(f.calls.filter(call => call.method === 'POST').length, 1);
});

test('generation changes stop batching without sending cleanup to the replacement catalogue', async () => {
    const f = fixture();
    await assert.rejects(helper.prepare(f.client, files(65), { onProgress: () => { f.client.generation++; f.client.base = 'https://replacement.example.test'; } }), { name: 'AbortError' });
    assert.deepEqual(f.calls.map(call => call.method), ['POST']);
});

test('release is best effort and cannot send a stale ticket to another base or generation', async () => {
    const f = fixture(), ticket = { id: randomUUID(), base: f.client.base, generation: f.client.generation };
    await helper.release(f.client, { ...ticket, base: 'https://other.example.test' });
    await helper.release(f.client, { ...ticket, generation: ticket.generation - 1 });
    assert.equal(f.calls.length, 0);
    const client = { ...f.client, fetch: async () => { throw new Error('Synthetic network loss'); } };
    await helper.release(client, ticket);
    await helper.release(f.client, ticket);
    assert.equal(f.calls.length, 1);
    assert.equal(f.calls[0].method, 'DELETE');
    assert.equal(f.calls[0].timeout, 10000);
});
