/* Durable operation ownership is separate from an ephemeral transport address. */
(function (root) {
    'use strict';
    const legacyKeys = ['media-catalog.photo-save.v1', 'media-catalog.pending-import.v1'];
    const personalKey = 'media-catalog.personal.pending.v1';
    const keys = [...legacyKeys, personalKey];
    const bounded = (key, value) => typeof value === 'string' &&
        new TextEncoder().encode(value).length <= (key === personalKey ? 1100000 : 4096);
    function uuid() {
        const api = root.crypto;
        if (typeof api?.randomUUID === 'function') return api.randomUUID();
        if (typeof api?.getRandomValues !== 'function') throw new Error('Biztonságos műveletazonosító nem képezhető. A mentés nem indult el.');
        // getRandomValues also supports the existing plain-HTTP LAN web app.
        const bytes = api.getRandomValues(new Uint8Array(16));
        bytes[6] = (bytes[6] & 15) | 64;
        bytes[8] = (bytes[8] & 63) | 128;
        const hex = Array.from(bytes, value => value.toString(16).padStart(2, '0')).join('');
        return `${hex.slice(0,8)}-${hex.slice(8,12)}-${hex.slice(12,16)}-${hex.slice(16,20)}-${hex.slice(20)}`;
    }
    let nativeStorage = null;
    function storage() {
        if (nativeStorage) return nativeStorage;
        try { return root.localStorage || null; } catch (_) { return null; }
    }
    async function configureStorage(bridge) {
        nativeStorage = null;
        if (!bridge.load_operation_markers || !bridge.save_operation_marker) return;
        let cache = {}, issue = '', queue = Promise.resolve();
        const checked = value => {
            if (!value || typeof value !== 'object' || Array.isArray(value) ||
                Object.keys(value).some(key => !keys.includes(key) || !bounded(key, value[key]))) {
                throw new Error('Invalid native operation metadata');
            }
            return {...value};
        };
        try {
            cache = checked(await bridge.load_operation_markers());
            // Android's old stable-origin WebView may still contain an unresolved
            // operation. Commit its exact serialized value natively before removing
            // that copy. Never guess ownership or overwrite a conflicting receipt.
            if (bridge.android === true) {
                const legacy = root.localStorage;
                for (const key of legacyKeys) {
                    const value = legacy.getItem(key);
                    if (value === null) continue;
                    // This transaction commits both the legacy value (if new) and
                    // a persistent fingerprint. An unflushed browser deletion can
                    // then never resurrect an already acknowledged operation.
                    cache = checked(await bridge.migrate_operation_marker(key, value));
                    if (legacy.getItem(key) !== value) throw new Error('Legacy operation changed during migration');
                    try { legacy.removeItem(key); } catch (_) { /* Durable fingerprint makes cleanup best effort. */ }
                }
            }
        }
        catch (_) { issue = 'A korábbi műveletek nyugtái nem olvashatók. Indítsd újra az alkalmazást, és ellenőrizd a katalógust új mentés előtt.'; }
        const fail = () => {
            const error = new Error(issue || 'A művelet nyugtaállapota nem menthető. Ellenőrizd a katalógust, majd indítsd újra az alkalmazást.');
            error.operationStorage = true; return error;
        };
        const change = async (key, value, expected) => {
            if (issue || !keys.includes(key)) throw fail();
            if (value !== null && !bounded(key, value)) throw fail();
            if ((expected !== null && typeof expected !== 'string') || (cache[key] || null) !== expected) throw fail();
            // A pending operation must be acknowledged before another replaces it.
            if (key !== personalKey && value !== null && cache[key] && cache[key] !== value) throw fail();
            try { cache = checked(await bridge.save_operation_marker(key, value, expected)); }
            catch (_) { throw fail(); }
        };
        const schedule = (key, value, expected) => {
            const work = queue.then(() => change(key, value, expected));
            queue = work.catch(() => {});
            return work;
        };
        nativeStorage = {
            getItem(key) { if (issue || !keys.includes(key)) throw fail(); return cache[key] || null; },
            setItem: (key, value, expected = cache[key] || null) => schedule(key, value, expected),
            removeItem: (key, expected) => schedule(key, null, expected),
        };
    }
    async function removeMarker(target, key, expected) {
        // Capture ownership when the flow reads/creates the marker, rather than
        // adopting a newer marker returned by an unrelated native operation.
        if (!target || typeof expected !== 'string' || target.getItem(key) !== expected) {
            throw new Error('A függő művelet megváltozott. A jelzőjét megőriztük; ellenőrizd a katalógust.');
        }
        // localStorage ignores the extra argument; its comparison and removal
        // are synchronous. Native storage carries this exact value through CAS.
        await target.removeItem(key, expected);
        if (target.getItem(key) !== null) throw new Error('A művelet jelzőjének törlése nem igazolható.');
    }
    function current(client) {
        if (client.mode === 'local') return client.catalogIdentity || null;
        return client.base || root.location?.origin || null;
    }
    function marker(client) {
        const catalog = current(client);
        if (!catalog) throw new Error('A katalógus tartós azonosítója nem érhető el. A mentés nem indult el.');
        return { catalog, server: client.catalogLabel || client.base || catalog };
    }
    function matches(pending, client) {
        if (!pending) return false;
        if (pending.catalog !== undefined) return pending.catalog === current(client);
        // An old loopback URL cannot identify a catalog after a process restart.
        // Preserve it for explicit review rather than guessing its new owner.
        return client.mode !== 'local' && pending.server === current(client);
    }
    function valid(value, extra = []) {
        return value && typeof value.server === 'string' && value.server.length > 0 && value.server.length <= 2048 &&
            (value.id === undefined || (typeof value.id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value.id))) &&
            (value.catalog === undefined || (typeof value.catalog === 'string' && value.catalog.length > 0 && value.catalog.length <= 2048)) &&
            Object.keys(value).every(key => ['server', 'catalog', ...extra].includes(key));
    }
    root.CatalogIdentity = { uuid, current, marker, matches, valid, storage, configureStorage, removeMarker };
    if (typeof module !== 'undefined') module.exports = root.CatalogIdentity;
})(typeof window !== 'undefined' ? window : globalThis);
