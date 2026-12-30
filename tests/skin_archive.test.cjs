const test = require('node:test');
const assert = require('node:assert/strict');
const {deflateRawSync} = require('node:zlib');
const archive = require('../static/skin-archive.js');
const {read, write} = archive;
const text = value => new TextEncoder().encode(value);
const MiB = 1024 * 1024;
const manifest = 'manifest.json';
const data = 30 + manifest.length;

function stored() {
    return Buffer.from(write(new Map([[manifest, text('123456789')]])));
}

function directory(bytes) {
    return bytes.readUInt32LE(bytes.length - 6);
}

test('exports a synchronous stored ZIP, checksummed and readable from a view or ArrayBuffer', async () => {
    assert.equal(globalThis.SkinArchive, archive);
    const files = new Map([
        [manifest, text('{"name":"Könyvtár"}')], ['theme.css', text('')],
        ['layouts/library.json', text('{}')], ['layouts/quickview.json', text('[]')],
        ['layouts/details.json', text('{}')], ['preview.png', Uint8Array.of(0, 255)],
        ['assets/background.png', Uint8Array.of(1, 2, 3)]
    ]);
    const zip = write(files);
    assert.ok(zip instanceof Uint8Array);
    assert.deepEqual(await read(zip.buffer), files);
    const view = Buffer.concat([Buffer.alloc(7), zip]).subarray(7);
    assert.deepEqual(await read(view), files);
    const sample = stored();
    assert.equal(sample.readUInt16LE(6), 0x800);
    assert.equal(sample.readUInt16LE(8), 0);
    assert.equal(sample.readUInt32LE(14), 0xcbf43926);
    assert.equal(sample.readUInt32LE(directory(sample) + 16), 0xcbf43926);
});

test('reads Python zipfile ZIP_DEFLATED output with a comment and an empty directory', async () => {
    const zip = Buffer.from(
        'UEsDBBQAAAAIAIm4nV1an3C+EgAAABAAAAANAAAAbWFuaWZlc3QuanNvbqtWykvMTVWyUlAKyM9JVqoFAFBLAwQUAAAACACJ' +
        'uJ1dAAAAAAIAAAAAAAAACAAAAGxheW91dHMvAwBQSwMEFAAAAAgAibidXemzbf0JAAAABwAAABQAAABsYXlvdXRzL2xpYnJh' +
        'cnkuanNvbos21DHSMY4FAFBLAQIUABQAAAAIAIm4nV1an3C+EgAAABAAAAANAAAAAAAAAAAAAACAAQAAAABtYW5pZmVzdC5q' +
        'c29uUEsBAhQAFAAAAAgAibidXQAAAAACAAAAAAAAAAgAAAAAAAAAAAAQAP1BPQAAAGxheW91dHMvUEsBAhQAFAAAAAgAibid' +
        'Xemzbf0JAAAABwAAABQAAAAAAAAAAAAAAIABZQAAAGxheW91dHMvbGlicmFyeS5qc29uUEsFBgAAAAADAAMAswAAAKAAAAAI' +
        'AGV4dGVybmFs', 'base64');
    assert.deepEqual(await read(zip), new Map([
        [manifest, text('{"name": "Polc"}')], ['layouts/library.json', text('[1,2,3]')]
    ]));
});

// Model a streaming writer: unknown sizes in the local header, then a data descriptor.
function streamed(payload, signature) {
    const original = stored();
    const header = original.subarray(0, data);
    const tail = original.subarray(directory(original));
    const packed = deflateRawSync(payload);
    header.writeUInt16LE(8, 6);
    header.writeUInt16LE(8, 8);
    header.fill(0, 14, 26);
    tail.writeUInt16LE(8, 8);
    tail.writeUInt16LE(8, 10);
    tail.writeUInt32LE(packed.length, 20);
    const descriptor = tail.subarray(16, 28);
    const mark = signature ? Buffer.from([80, 75, 7, 8]) : Buffer.alloc(0);
    tail.writeUInt32LE(data + packed.length + mark.length + descriptor.length, tail.length - 6);
    return Buffer.concat([header, packed, mark, descriptor, tail]);
}

test('checks both forms of ZIP data descriptor and fails on damaged streams', async () => {
    for (const signature of [true, false]) {
        const zip = streamed('123456789', signature);
        assert.deepEqual((await read(zip)).get(manifest), text('123456789'));
        zip[directory(zip) - 1] ^= 1;
        await assert.rejects(read(zip), /Sérült/);
    }
    const broken = streamed('123456789', true);
    broken[data] = 255;
    await assert.rejects(read(broken), /Sérült/);
    await assert.rejects(read(streamed('1234', false)), /Sérült/);
    await assert.rejects(read(streamed(Buffer.alloc(4 * MiB), true)), /méretkorlát/);
});

test('enforces the complete path allowlist, including local names and duplicates', async () => {
    for (const name of ['../theme1.css', 'src/script.js', 'MANIFEST.JSON', '/manifest.json', 'layouts\\library.json']) {
        assert.throws(() => write(new Map([[name, text('')]])), /fájlnevet/);
    }
    const zip = stored();
    zip.write('../theme1.css', 30);
    await assert.rejects(read(zip), /Sérült/);
    zip.write('../theme1.css', directory(zip) + 46);
    await assert.rejects(read(zip), /fájlnevet/);
    const duplicate = Buffer.from(write(new Map([
        ['layouts/library.json', text('{}')], ['layouts/details.json', text('{}')]
    ])));
    duplicate.write('layouts/library.json', duplicate.lastIndexOf('layouts/details.json'));
    await assert.rejects(read(duplicate), /többször/);
    assert.throws(() => write(new Map([['assets/', text('')]])));
});

test('rejects truncation, corrupt checksums, encryption, unsupported methods and inconsistent headers', async () => {
    const original = stored();
    for (const length of [0, 1, 21, 22, original.length - 1]) {
        await assert.rejects(read(original.subarray(0, length)), /Sérült/);
    }
    for (const [offset, message] of [
        [data, /CRC/], [0, /Sérült/], [6, /Sérült/], [14, /Sérült/], [18, /Sérült/], [28, /Sérült/],
        [directory(original) + 8, /Titkosított/], [directory(original) + 10, /tömörítési/],
        [directory(original) + 42, /Sérült/], [original.length - 18, /Többrészes/]
    ]) {
        const zip = Buffer.from(original);
        zip[offset] ^= 1;
        await assert.rejects(read(zip), message);
    }
});

test('enforces archive, per-file and cumulative decoded sizes before extracting', async () => {
    const files = new Map([[manifest, new Uint8Array(65536)], ['preview.png', new Uint8Array(MiB)]]);
    assert.deepEqual(await read(write(files)), files);
    files.set('assets/background.png', new Uint8Array(MiB));
    assert.throws(() => write(files), /méretkorlát/);
    await assert.rejects(read(new Uint8Array(2 * MiB + 1)), /méretkorlát/);
    for (const [name, size] of [[manifest, 65537], ['preview.png', MiB + 1]]) {
        assert.throws(() => write(new Map([[name, new Uint8Array(size)]])), /méretkorlát/);
        const zip = Buffer.from(write(new Map([[name, text('')]])));
        zip.writeUInt32LE(size, directory(zip) + 24);
        await assert.rejects(read(zip), /méretkorlát/);
    }
    const zip = Buffer.from(write(new Map([...files.keys()].map(name => [name, text('')]))));
    let pos = directory(zip);
    for (const [name, value] of files) {
        zip.writeUInt16LE(8, pos + 10);
        zip.writeUInt32LE(value.length, pos + 24);
        pos += 46 + name.length;
    }
    await assert.rejects(read(zip), /méretkorlát/);
});
