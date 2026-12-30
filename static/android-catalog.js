/* Full API transport through the app's private bound catalog process.
 * Only the selected local catalog is reachable. Remote HTTPS still uses fetch.
 * Bounded chunks keep files out of Binder and avoid a giant base64 bridge call.
 */
(function (root) {
    'use strict';
    const CHUNK = 196608;
    function nativePlugin(cap = root.Capacitor) {
        if (!cap) throw new Error('Az Android katalóguskezelő nem érhető el.');
        const methods = ['loadSession', 'openCatalog', 'chooseCatalog', 'createNamedCatalog', 'closeCatalog', 'setResume',
            'savePage', 'savePreferences', 'exitApp', 'transferBegin', 'transferWrite',
            'transferFinish', 'transferRead', 'transferRelease', 'probe', 'loadOperationMarkers', 'saveOperationMarker', 'migrateOperationMarker'];
        const plugin = cap.Plugins?.CatalogRuntime || cap.registerPlugin?.('CatalogRuntime');
        if (plugin) return plugin;
        if (cap.nativePromise) return Object.fromEntries(methods.map(method =>
            [method, options => cap.nativePromise('CatalogRuntime', method, options)]));
        throw new Error('Az Android katalóguskezelő nem érhető el.');
    }
    function encode(bytes) {
        let binary = '';
        for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
        return btoa(binary);
    }
    function decode(value) { return Uint8Array.from(atob(value), character => character.charCodeAt(0)); }
    function check(signal) { if (signal?.aborted) throw new DOMException('Request aborted', 'AbortError'); }

    function create(client, plugin = nativePlugin()) {
        const network = client.transport;
        let connection = null;
        const rememberConnection = value => { connection = value?.connection || null; return value; };
        client.transport = async (url, options) => {
            if (client.mode !== 'local') return network(url, options);
            const selected = connection;
            if (!selected || !url.startsWith(selected.base + '/')) throw new Error('A helyi katalóguskapcsolat megváltozott.');
            const target = new URL(url);
            if (target.origin !== selected.base || !/^\/(api|media)\//.test(target.pathname)) throw new Error('Érvénytelen katalóguskérés.');
            check(options.signal);
            const request = new Request(url, options);
            const headers = {};
            for (const key of ['Content-Type', 'Accept', 'Idempotency-Key']) {
                if (request.headers.has(key)) headers[key] = request.headers.get(key);
            }
            const { id } = await plugin.transferBegin({ generation: selected.generation,
                path: target.pathname + target.search, method: request.method, headers });
            let reader;
            try {
                if (request.body) {
                    reader = request.body.getReader();
                    while (true) {
                        check(options.signal);
                        const { done, value } = await reader.read();
                        if (done) break;
                        for (let offset = 0; offset < value.length; offset += CHUNK) {
                            check(options.signal);
                            await plugin.transferWrite({ id, base64: encode(value.subarray(offset, offset + CHUNK)) });
                        }
                    }
                }
                check(options.signal);
                const result = await plugin.transferFinish({ id });
                if (!Number.isSafeInteger(result.size) || result.size < 0 || result.size > 64 * 1024 * 1024) throw new RangeError('A katalógus válasza túllépi a 64 MiB korlátot.');
                const chunks = [];
                for (let offset = 0; offset < result.size;) {
                    check(options.signal);
                    const bytes = decode((await plugin.transferRead({ id, offset })).base64);
                    if (!bytes.length || bytes.length > CHUNK || offset + bytes.length > result.size) throw new Error('Hiányos katalógusválasz.');
                    chunks.push(bytes); offset += bytes.length;
                }
                check(options.signal);
                const responseHeaders = new Headers(result.headers);
                if (responseHeaders.get('X-Catalog-Sync') === 'pending') {
                    let message = 'A módosítás helyben megmaradt; a kiválasztott mappa frissítése még nem igazolt.';
                    try { message = new TextDecoder().decode(decode(responseHeaders.get('X-Catalog-Sync-Message'))); } catch (_) { }
                    root.dispatchEvent(new CustomEvent('catalog-sync-status', { detail: message }));
                } else if (responseHeaders.get('X-Catalog-Sync') === 'synced') root.dispatchEvent(new CustomEvent('catalog-sync-status', { detail: '' }));
                return new Response([101, 204, 205, 304].includes(result.status) ? null : new Blob(chunks),
                    { status: result.status, headers: responseHeaders });
            } catch (error) {
                if (error?.code === 'CATALOG_STORAGE') {
                    // Preflight rejected this write before the API received it.
                    // Keep read-only catalog use available, with an explicit conflict.
                    root.dispatchEvent?.(new CustomEvent('catalog-sync-status', { detail: error.message }));
                    return new Response(JSON.stringify({ detail: error.message }),
                        { status: 409, headers: { 'Content-Type': 'application/json' } });
                }
                throw error;
            } finally {
                if (reader) { reader.cancel().catch(() => {}); reader.releaseLock(); }
                await plugin.transferRelease({ id }).catch(() => {});
            }
        };
        return {
            android: true,
            load_operation_markers: async () => (await plugin.loadOperationMarkers()).markers,
            save_operation_marker: async (key, value, expected) =>
                (await plugin.saveOperationMarker({key, value, expected})).markers,
            migrate_operation_marker: async (key, value) => (await plugin.migrateOperationMarker({key,value})).markers,
            load_catalog_session: async () => rememberConnection(await plugin.loadSession()),
            recover_catalog: async () => rememberConnection(await plugin.loadSession({ recover: true })),
            open_catalog: async value => rememberConnection(await plugin.openCatalog({ value })),
            choose_catalog: async create => {
                const value = await plugin.chooseCatalog({ create });
                return value?.cancelled ? null : rememberConnection(value);
            },
            create_named_catalog: typeof plugin.createNamedCatalog === 'function'
                ? async name => rememberConnection(await plugin.createNamedCatalog({ name })) : undefined,
            close_catalog: async () => rememberConnection(await plugin.closeCatalog()),
            set_catalog_resume: async enabled => plugin.setResume({ enabled }),
            save_catalog_page: async page => plugin.savePage({ page }),
            save_catalog_preferences: async value => plugin.savePreferences({ value }),
            export_skin_package: async (name,base64) => (await plugin.exportSkinPackage({name,base64})).saved,
            exit_app: async () => plugin.exitApp(),
            probe: async () => plugin.probe()
        };
    }
    root.AndroidCatalog = { create, encode, decode };
    if (typeof module !== 'undefined' && module.exports) module.exports = root.AndroidCatalog;
})(typeof window !== 'undefined' ? window : globalThis);
