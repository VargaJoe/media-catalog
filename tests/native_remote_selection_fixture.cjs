// Test-only native remote-selection persistence. Catalog HTTP/auth and every
// local-engine operation stay real or unsupported; this is no production fallback.
const assert = require('node:assert/strict');

function operationMarkersFixture() {
    const markers={},processed={};
    return (method,options={}) => {
        if(method==='loadOperationMarkers')return {markers:{...markers}};
        if(method==='migrateOperationMarker') {
            const {key,value}=options;
            if(processed[key]!==undefined)assert.equal(processed[key],value);
            else {assert.ok(!markers[key]||markers[key]===value);markers[key]=value;processed[key]=value;}
            return {markers:{...markers}};
        }
        if(method!=='saveOperationMarker')return null;
        const {key,value,expected}=options,actual=markers[key]??null;
        assert.ok(['media-catalog.photo-save.v1','media-catalog.pending-import.v1'].includes(key));
        if(!(actual===value && actual===expected)) {
            assert.equal(actual,expected);
            assert.ok(actual===null || value===null,'Resolve the previous operation before replacement');
            if(value===null)delete markers[key];else markers[key]=value;
        }
        return {markers:{...markers}};
    };
}

async function installRemoteSelectionNative(context) {
    const state = { version: 1, active: null, history: [], resume_on_start: false,
        preferences: { layout: 'comfortable-v1', appearance: 'system' } };
    const snapshot = () => structuredClone({ ...state, connection: null });
    const operations=operationMarkersFixture();
    await context.exposeBinding('__remoteSelectionNative', (_, method, options = {}) => {
        const metadata=operations(method,options);if(metadata)return metadata;
        if (method === 'loadSession') return snapshot();
        if (method === 'openCatalog') {
            assert.equal(state.active, null, 'Close the selected catalog before switching');
            assert.equal(options.value.mode, 'remote', 'Browser fixtures never substitute a native local engine');
            const url = new URL(options.value.url);
            assert.ok(url.protocol === 'https:' || (url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)));
            assert.ok(!url.username && !url.password && !url.search && !url.hash);
            state.active = { mode: 'remote', url: options.value.url, page: options.value.page || 'home' };
            state.history = [structuredClone(state.active), ...state.history.filter(item => item.url !== state.active.url)].slice(0, 10);
            return snapshot();
        }
        if (method === 'closeCatalog') { state.active = null; return snapshot(); }
        if (method === 'setResume') { state.resume_on_start = options.enabled === true; return snapshot(); }
        if (method === 'savePage') {
            assert.ok(['home', 'library', 'people', 'import', 'settings'].includes(options.page));
            if (state.active) {
                state.active.page = options.page;
                state.history = [structuredClone(state.active), ...state.history.filter(item => item.url !== state.active.url)].slice(0, 10);
            }
            return snapshot();
        }
        if (method === 'savePreferences') { Object.assign(state.preferences, options.value); return snapshot(); }
        throw new Error('Unsupported test native operation: ' + method);
    });
    // Explicit Plugins compose with the photo fixture's existing nativePromise
    // regardless of init-script order. No credential is synthesized or stored.
    await context.addInitScript(() => {
        const cap = window.Capacitor || {};
        const methods = ['loadSession', 'openCatalog', 'closeCatalog', 'setResume', 'savePage', 'savePreferences', 'loadOperationMarkers', 'saveOperationMarker', 'migrateOperationMarker'];
        cap.Plugins = { ...cap.Plugins,
            CatalogRuntime: Object.fromEntries(methods.map(method => [method, options => window.__remoteSelectionNative(method, options)])),
            RememberedLogin: cap.Plugins?.RememberedLogin || {
                load: async () => ({ remembered: false, password: null }),
                forget: async () => ({ forgotten: true }),
                store: async () => { throw new Error('Credential opt-in belongs to remembered_login.e2e.cjs'); }
            }
        };
        window.Capacitor = cap;
    });
    return { snapshot };
}

module.exports = { installRemoteSelectionNative, operationMarkersFixture };
