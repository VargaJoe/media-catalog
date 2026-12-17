/* Bounded selected-cover transfer. Staging writes temporary files, never catalogue rows. */
(function (root) {
    'use strict';
    const BATCH_FILES = 32, BATCH_BYTES = 16 * 1024 * 1024, IMAGE_BYTES = 10 * 1024 * 1024;
    const LEGACY_FILES = 500, LEGACY_BYTES = 100 * 1024 * 1024;
    function batches(files) {
        const result = []; let batch = [], bytes = 0;
        for (const file of files) {
            if (!file.size || file.size > IMAGE_BYTES || !/\.(jpe?g|png|gif|bmp|webp)$/i.test(file.name)) {
                throw new Error('JPG, PNG, GIF, BMP vagy WebP képet válassz, képenként legfeljebb 10 MiB méretben.');
            }
            if (batch.length && (batch.length >= BATCH_FILES || bytes + file.size > BATCH_BYTES)) {
                result.push(batch); batch = []; bytes = 0;
            }
            batch.push(file); bytes += file.size;
        }
        if (batch.length) result.push(batch);
        return result;
    }
    async function release(client, ticket) {
        if (!ticket || ticket.base !== client.base || ticket.generation !== client.generation) return;
        try { await client.fetch('/api/import-clz/assets/' + ticket.id, { method: 'DELETE', timeout: 10000 }); }
        catch (_) { /* A failed cleanup expires server-side; it never retries a catalogue write. */ }
    }
    async function prepare(client, files, { signal, existing, onProgress = () => {} } = {}) {
        if (signal?.aborted) throw new DOMException('A képfeltöltés megszakadt.', 'AbortError');
        const groups = batches(files);
        if (!files.length) return null;
        if (!client.info?.clz_staged_covers) {
            if (files.length > LEGACY_FILES || files.reduce((n, f) => n + f.size, 0) > LEGACY_BYTES) {
                throw new Error('Ehhez a nagy képes importhoz frissíteni kell a távoli katalógus szerverét. A jelenlegi szerver csak az egyszeri képfeltöltést támogatja.');
            }
            return null;
        }
        if (existing && existing.base === client.base && existing.generation === client.generation &&
            existing.files.length === files.length && existing.files.every((file, i) => file === files[i])) return existing;
        const base = client.base, generation = client.generation;
        const current = () => !signal?.aborted && client.base === base && client.generation === generation;
        let ticket = null, done = 0, totalBytes = 0;
        try {
            for (const group of groups) {
                if (!current()) throw new DOMException('A képfeltöltés megszakadt.', 'AbortError');
                const form = new FormData();
                form.append('cover_paths', JSON.stringify(group.map(file => file.webkitRelativePath || file.name)));
                for (const file of group) form.append('covers', file);
                if (ticket) form.append('upload_id', ticket.id);
                const response = await client.fetch('/api/import-clz/assets', { method: 'POST', body: form, signal, timeout: 300000 });
                const data = await response.json();
                if (!response.ok) throw new Error(typeof data.detail === 'string' ? data.detail : 'A borítóképek átadása nem sikerült.');
                if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(data.upload_id || '') ||
                    (ticket && data.upload_id !== ticket.id)) throw new Error('A szerver nem igazolta a képfeltöltést.');
                if (!ticket) ticket = { id: data.upload_id, base, generation, files: files.slice() };
                done += group.length; totalBytes += group.reduce((n, f) => n + f.size, 0);
                if (data.received_files !== done || data.received_bytes !== totalBytes) throw new Error('Hiányos képfeltöltési visszaigazolás.');
                if (!current()) throw new DOMException('A képfeltöltés megszakadt.', 'AbortError');
                onProgress(done, files.length);
            }
            return ticket;
        } catch (error) { await release(client, ticket); throw error; }
    }
    root.CatalogCoverUpload = { batches, prepare, release, BATCH_FILES, BATCH_BYTES, IMAGE_BYTES };
    if (typeof module !== 'undefined' && module.exports) module.exports = root.CatalogCoverUpload;
})(typeof window !== 'undefined' ? window : globalThis);
