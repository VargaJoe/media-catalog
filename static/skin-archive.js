// VMCS uses ordinary ZIP files. Only read the known skin paths, entirely in memory.
(function (root) {
    'use strict';
    const MiB = 1024 * 1024;
    const limit = 2 * MiB;
    const paths = new Set([
        'manifest.json', 'appearance.json', 'theme.css', 'layouts/library.json', 'layouts/quickview.json',
        'layouts/details.json', 'preview.png', 'assets/background.png', 'layouts/', 'assets/'
    ]);
    const local = 0x04034b50, central = 0x02014b50, end = 0x06054b50;
    const invalid = 'Sérült vagy hiányos skincsomag.';
    const tooLarge = 'A skincsomag vagy egyik fájlja túllépi a méretkorlátot.';

    function check(ok, message = invalid) {
        if (!ok) throw new Error(message);
    }

    function checkEntry(name, size, total) {
        check(paths.has(name), 'A skincsomag nem engedélyezett fájlnevet tartalmaz.');
        const maximum = name.endsWith('/') ? 0 : name.endsWith('.png') ? MiB : 65536;
        check(size <= maximum && total <= limit, tooLarge);
    }

    const table = Uint32Array.from({length:256}, (_, value) => {
        for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0);
        return value;
    });

    function crc32(bytes) {
        let value = 0xffffffff;
        for (const byte of bytes) value = table[(value ^ byte) & 255] ^ (value >>> 8);
        return ~value >>> 0;
    }

    async function inflate(bytes, size) {
        let decoder;
        try {
            decoder = new DecompressionStream('deflate-raw');
        } catch {
            throw new Error('Ez a böngésző nem támogatja a tömörített skincsomagok olvasását.');
        }
        // Limit input chunks as well: a single compressed chunk can expand over 1000x.
        let offset = 0;
        const source = new ReadableStream({
            pull(controller) {
                if (offset >= bytes.length) return controller.close();
                controller.enqueue(bytes.subarray(offset, offset + 1024));
                offset += 1024;
            }
        });
        const reader = source.pipeThrough(decoder).getReader();
        const output = new Uint8Array(size);
        let length = 0;
        while (true) {
            const {done, value} = await reader.read().catch(() => { throw new Error(invalid); });
            if (done) break;
            if (length + value.length > size) {
                await reader.cancel().catch(() => {});
                throw new Error(tooLarge);
            }
            output.set(value, length);
            length += value.length;
        }
        check(length === size);
        return output;
    }

    async function read(input) {
        check(input instanceof Uint8Array || input instanceof ArrayBuffer);
        check(input.byteLength <= limit, tooLarge);
        const bytes = input instanceof Uint8Array ? new Uint8Array(input) : new Uint8Array(input.slice(0));
        const view = new DataView(bytes.buffer);
        const u16 = at => view.getUint16(at, true);
        const u32 = at => view.getUint32(at, true);
        // All allowed paths are ASCII, identical in both supported filename encodings.
        function nameAt(at, length) {
            check(length <= 32);
            return String.fromCharCode(...bytes.subarray(at, at + length));
        }

        let footer = bytes.length - 22;
        const first = Math.max(0, footer - 65535);
        while (footer >= first && (u32(footer) !== end || footer + 22 + u16(footer + 20) !== bytes.length)) footer--;
        check(footer >= first);
        const count = u16(footer + 10);
        check(u32(footer + 4) === 0 && u16(footer + 8) === count, 'Többrészes skincsomag nem támogatott.');
        const directory = u32(footer + 16);
        check(count > 0 && count <= paths.size && directory + u32(footer + 12) === footer);
        const entries = [];
        const seen = new Set();
        let total = 0, pos = directory;
        for (let i = 0; i < count; i++) {
            check(pos + 46 <= footer && u32(pos) === central && u16(pos + 34) === 0);
            const flags = u16(pos + 8), method = u16(pos + 10);
            check(!(flags & 1), 'Titkosított skincsomag nem támogatott.');
            check((method === 0 || method === 8) && !(flags & ~(method === 8 ? 0x80e : 0x808)),
                'A skincsomag tömörítési módja nem támogatott.');
            const crc = u32(pos + 16), packed = u32(pos + 20), size = u32(pos + 24);
            const length = u16(pos + 28);
            const name = nameAt(pos + 46, length);
            total += size;
            checkEntry(name, size, total);
            check(!seen.has(name), 'A skincsomagban egy fájl többször szerepel.');
            seen.add(name);
            check(method !== 0 || packed === size);
            entries.push({name, flags, method, crc, packed, size, start:u32(pos + 42)});
            pos += 46 + length + u16(pos + 30) + u16(pos + 32);
        }
        check(pos === footer);

        // Require contiguous local records. The central directory may use a different order.
        entries.sort((a, b) => a.start - b.start);
        check(entries[0].start === 0);
        const files = new Map();
        for (const [i, {name, flags, method, crc, packed, size, start}] of entries.entries()) {
            const next = entries[i + 1]?.start ?? directory;
            check(start + 30 <= next && next <= directory && u32(start) === local);
            check(u16(start + 6) === flags && u16(start + 8) === method);
            const length = u16(start + 26);
            const data = start + 30 + length + u16(start + 28);
            const after = data + packed;
            check(after <= next && nameAt(start + 30, length) === name);
            const metadata = [crc, packed, size];
            for (const [j, value] of metadata.entries()) {
                const field = u32(start + 14 + j * 4);
                check(field === value || ((flags & 8) && field === 0));
            }
            if (flags & 8) {
                // Streamed ZIP writers append the sizes and CRC, optionally with a signature.
                check(after + 12 === next || (after + 16 === next && u32(after) === 0x08074b50));
                check(metadata.every((value, j) => value === u32(next - 12 + j * 4)));
            } else check(after === next);
            const chunk = bytes.subarray(data, after);
            const content = method === 8 ? await inflate(chunk, size) : chunk.slice();
            check(crc32(content) === crc, 'Sérült fájl a skincsomagban (CRC).');
            if (!name.endsWith('/')) files.set(name, content);
        }
        check(files.size);
        return files;
    }

    // Store entries without compression so export is synchronous on every client.
    function write(files) {
        check(files instanceof Map && files.size <= paths.size);
        const encoder = new TextEncoder();
        let directory = 0, length = 22, hasFile = false;
        for (const [name, content] of files) {
            check(typeof name === 'string' && content instanceof Uint8Array);
            length += 76 + 2 * name.length + content.length;
            checkEntry(name, content.length, length);
            if (!name.endsWith('/')) hasFile = true;
            directory += 30 + name.length + content.length;
        }
        check(hasFile);
        const bytes = new Uint8Array(length);
        const view = new DataView(bytes.buffer);
        const u16 = (at, value) => view.setUint16(at, value, true);
        const u32 = (at, value) => view.setUint32(at, value, true);
        let pos = 0, record = directory;
        for (const [name, content] of files) {
            const filename = encoder.encode(name);
            u32(pos, local);
            u16(pos + 4, 20);
            u16(pos + 6, 0x800);
            u16(pos + 12, 33); // 1980-01-01, the earliest valid DOS date
            u32(pos + 14, crc32(content));
            u32(pos + 18, content.length);
            u32(pos + 22, content.length);
            u16(pos + 26, filename.length);
            bytes.set(filename, pos + 30);
            bytes.set(content, pos + 30 + filename.length);
            u32(record, central);
            u16(record + 4, 20);
            bytes.set(bytes.subarray(pos + 4, pos + 30), record + 6);
            u32(record + 42, pos);
            bytes.set(filename, record + 46);
            pos += 30 + filename.length + content.length;
            record += 46 + filename.length;
        }
        u32(record, end);
        u16(record + 8, files.size);
        u16(record + 10, files.size);
        u32(record + 12, record - directory);
        u32(record + 16, directory);
        return bytes;
    }

    root.SkinArchive = {read, write};
    if (typeof module !== 'undefined' && module.exports) module.exports = root.SkinArchive;
})(globalThis);
