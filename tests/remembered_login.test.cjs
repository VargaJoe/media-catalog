const { test } = require('node:test');
const assert = require('node:assert/strict');
const { CatalogClient } = require('../static/catalog-client.js');
const { nativePlugin, nativeError, RememberedLoginController } = require('../static/remembered-login.js');
const json = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });
const info = { product: 'media-catalog', api_version: 1, auth_required: true, remote_enabled: true };
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };

function fixture(options = {}) {
    const calls = [], storage = [], values = new Map();
    const client = new CatalogClient({ native: true, fetch: async (url, init) => {
        calls.push({ url, password: init.body ? JSON.parse(init.body).password : null });
        if (url.endsWith('/server-info')) return json(options.info || info);
        if (url.endsWith('/login')) {
            if (options.network) throw new Error('Fixture network unavailable');
            return JSON.parse(init.body).password === 'fixture-password' ? json({ token: 'fixture-token' }) : json({}, options.loginStatus || 401);
        }
        return json({}, options.sessionStatus || (client.token ? 200 : 401));
    } });
    client.setServer('https://catalog.example.test/prefix');
    const plugin = {
        load: async ({ server }) => { storage.push(['load', server]); return { password: values.get(server) || null, remembered: values.has(server) }; },
        store: async ({ server, password }) => { storage.push(['store', server]); values.set(server, password); return { saved: true }; },
        forget: async ({ server }) => { storage.push(['forget', server]); values.delete(server); return { forgotten: true }; }
    };
    const controller = new RememberedLoginController(client, { plugin, timeout: 200 });
    return { client, controller, plugin, calls, storage, values };
}

test('native bridge supports Java nativePromise, legacy plugin and registered proxy, Android only', async () => {
    const calls = [];
    const android = { native: true, platform: 'android' };
    const java = nativePlugin(android, { nativePromise: async (...args) => { calls.push(args); return { saved: true }; } });
    await java.store({ server: 'https://example.test/prefix', password: 'fixture-password' });
    assert.equal(calls[0][0], 'RememberedLogin');
    assert.equal(calls[0][1], 'store');
    const plugin = { load() {}, store() {}, forget() {} };
    assert.equal(nativePlugin(android, { Plugins: { RememberedLogin: plugin } }), plugin);
    assert.equal(nativePlugin(android, { registerPlugin: name => name === 'RememberedLogin' ? plugin : null }), plugin);
    assert.equal(nativePlugin({ native: true, platform: 'windows' }, { nativePromise() {} }), null);
    assert.equal(nativePlugin({ native: false, platform: 'web' }, { nativePromise() {} }), null);
});

test('native typed recovery messages never expose native exception text', () => {
    for (const code of ['REMEMBER_INVALID_SERVER', 'REMEMBER_INVALID_PASSWORD', 'REMEMBER_STORED_LOGIN_INVALID', 'REMEMBER_STORAGE_UNAVAILABLE', 'REMEMBER_INTERRUPTED']) {
        assert.ok(nativeError({ code, message: 'private secret' }).length > 20);
        assert.ok(!nativeError({ code, message: 'private secret' }).includes('private secret'));
    }
});

test('Windows protected bridge uses its exact endpoint and requires acknowledged storage', async () => {
    const calls=[];
    const desktop={
        async load_remembered_login(server){calls.push(['load',server]);return {remembered:true,password:'fixture-password'};},
        async store_remembered_login(server,password){calls.push(['store',server,password]);return {remembered:true};},
        async forget_remembered_login(server){calls.push(['forget',server]);return {forgotten:true};}
    };
    const native=nativePlugin({native:true,platform:'windows'},null,desktop);
    const server='https://example.test/catalog-prefix';
    assert.deepEqual(await native.load({server}),{remembered:true,password:'fixture-password'});
    assert.deepEqual(await native.store({server,password:'fixture-password'}),{saved:true});
    assert.deepEqual(await native.forget({server}),{forgotten:true});
    assert.deepEqual(calls,[['load',server],['store',server,'fixture-password'],['forget',server]]);
    desktop.store_remembered_login=async()=>({});
    assert.deepEqual(await native.store({server,password:'fixture-password'}),{saved:false});
    assert.equal(nativePlugin({native:false,platform:'windows'},null,desktop),null);
});

test('Windows bridge failures expose only stable recovery codes', async () => {
    const desktop={load_remembered_login(){throw new Error('private/path fixture-password REMEMBER_STORED_LOGIN_INVALID');},
        store_remembered_login(){throw new Error('private/path fixture-password');},forget_remembered_login(){}};
    const native=nativePlugin({native:true,platform:'windows'},null,desktop);
    await assert.rejects(native.load({server:'https://example.test'}),error=>{
        assert.deepEqual(error,{code:'REMEMBER_STORED_LOGIN_INVALID'});return true;
    });
    await assert.rejects(native.store({server:'https://example.test',password:'fixture-password'}),error=>{
        assert.deepEqual(error,{code:'REMEMBER_STORAGE_UNAVAILABLE'});return true;
    });
});

test('manual password is saved only after verified success and explicit opt-in', async () => {
    const f = fixture();
    assert.equal(await f.controller.connect('fixture-password', false), true);
    assert.deepEqual(f.storage, []);
    assert.equal(await f.controller.connect('wrong-password', true), false);
    assert.deepEqual(f.storage, []);
    assert.equal(f.client.token, null);
    assert.equal(await f.controller.connect('fixture-password', true), true);
    assert.deepEqual(f.storage, [['store', f.client.base]]);
    assert.equal(f.controller.remembered, true);
    assert.ok(!Object.values(f.controller).includes('fixture-password'));
});

test('cold-start saved login is discovered before load and is bound to exact reverse-proxy base', async () => {
    const f = fixture();
    f.values.set(f.client.base, 'fixture-password');
    assert.equal(await f.controller.connect(), true);
    assert.equal(f.calls[0].url, 'https://catalog.example.test/prefix/api/server-info');
    assert.deepEqual(f.storage, [['load', 'https://catalog.example.test/prefix']]);
    assert.equal(f.calls.filter(call => call.password).length, 1);
    f.client.setServer('https://catalog.example.test/other-prefix');
    f.controller.remembered = false;
    assert.equal(await f.controller.connect(), false);
    assert.equal(f.calls.filter(call => call.password).length, 1);
    assert.equal(f.storage.at(-1)[1], 'https://catalog.example.test/other-prefix');
});

test('incompatible discovery never loads a saved credential', async () => {
    const f = fixture({ info: { ...info, api_version: 2 } });
    assert.equal(await f.controller.connect(), false);
    assert.deepEqual(f.storage, []);
});

test('a compatible server without password authentication cannot cause an entered password to be stored', async () => {
    const f = fixture({ info: { ...info, auth_required: false } });
    assert.equal(await f.controller.connect('fixture-password', true), true);
    assert.equal(f.client.passwordAuthenticated, false);
    assert.equal(f.calls.some(call => call.password), false);
    assert.deepEqual(f.storage, []);
    assert.equal(f.values.size, 0);
    assert.match(f.controller.issue, /nem igazolta/);
});

test('in-memory session reconnect avoids native password load and another login', async () => {
    const f = fixture();
    await f.controller.connect('fixture-password', true);
    f.storage.length = 0;
    f.calls.length = 0;
    assert.equal(await f.controller.connect(), true);
    assert.deepEqual(f.storage, []);
    assert.equal(f.calls.some(call => call.password), false);
});

test('saved password 401 is forgotten once and future automatic requests are blocked', async () => {
    const f = fixture();
    f.values.set(f.client.base, 'obsolete-password');
    assert.equal(await f.controller.connect(), false);
    assert.equal(f.client.authStatus, 401);
    assert.equal(f.values.size, 0);
    assert.equal(f.controller.blocked, true);
    assert.match(f.controller.issue, /már nem érvényes/);
    await f.controller.connect();
    assert.equal(f.calls.filter(call => call.password).length, 1);
    assert.deepEqual(f.storage.map(call => call[0]), ['load', 'forget']);
});

test('rate limit, server failure and network loss retain the encrypted credential', async () => {
    for (const options of [{ loginStatus: 429 }, { loginStatus: 503 }, { network: true }]) {
        const f = fixture(options);
        f.values.set(f.client.base, 'obsolete-password');
        assert.equal(await f.controller.connect(), false);
        assert.equal(f.values.size, 1);
        assert.equal(f.controller.remembered, true);
        assert.equal(f.storage.some(call => call[0] === 'forget'), false);
        assert.notEqual(f.client.authStatus, 401);
    }
});

test('accepted saved password followed by session 401 retains the credential', async () => {
    const f = fixture({ sessionStatus: 401 });
    f.values.set(f.client.base, 'fixture-password');
    assert.equal(await f.controller.connect(), false);
    assert.equal(f.client.loginStatus, 200);
    assert.equal(f.client.sessionStatus, 401);
    assert.equal(f.client.authStatus, 401);
    assert.equal(f.client.passwordAuthenticated, false);
    assert.equal(f.values.get(f.client.base), 'fixture-password');
    assert.equal(f.storage.some(call => call[0] === 'forget'), false);
});

test('another login cancels late native load without sending its password', async () => {
    const f = fixture(), pending = deferred(), entered = deferred();
    f.plugin.load = () => { entered.resolve(); return pending.promise; };
    const operation = f.controller.connect();
    await entered.promise;
    f.controller.cancel();
    pending.resolve({ password: 'fixture-password', remembered: true });
    assert.equal(await operation, false);
    assert.equal(f.client.token, null);
    assert.equal(f.calls.some(call => call.password), false);
    assert.equal(f.controller.pending, false);
});

test('server change rejects late native load and never forwards a password to another server', async () => {
    const f = fixture(), pending = deferred(), entered = deferred();
    f.plugin.load = () => { entered.resolve(); return pending.promise; };
    const operation = f.controller.connect();
    await entered.promise;
    f.client.setServer('https://other.example.test/prefix');
    pending.resolve({ password: 'fixture-password', remembered: true });
    assert.equal(await operation, false);
    assert.equal(f.calls.some(call => call.password), false);
});

test('changed transport generation rejects late login and prevents store', async () => {
    const f = fixture(), pending = deferred(), entered = deferred();
    const transport = f.client.transport;
    f.client.transport = async (url, init) => {
        if (url.endsWith('/login')) { entered.resolve(); await pending.promise; }
        return transport(url, init);
    };
    const operation = f.controller.connect('fixture-password', true);
    await entered.promise;
    f.controller.cancel();
    pending.resolve();
    assert.equal(await operation, false);
    assert.equal(f.storage.some(call => call[0] === 'store'), false);
});

test('forget follows an in-flight store and wins even after cancellation', async () => {
    const f = fixture(), pending = deferred(), entered = deferred();
    const store = f.plugin.store;
    f.plugin.store = async options => { entered.resolve(); await pending.promise; return store(options); };
    const login = f.controller.connect('fixture-password', true);
    await entered.promise;
    const forgotten = f.controller.forget();
    pending.resolve();
    assert.equal(await login, false);
    assert.equal(await forgotten, true);
    assert.deepEqual(f.storage.map(call => call[0]), ['store', 'forget']);
    assert.equal(f.values.size, 0);
});

test('store timeout keeps successful login but blocks auto and cleans a late native store', async () => {
    const f = fixture(), pending = deferred(), entered = deferred();
    f.controller.timeout = 20;
    const store = f.plugin.store;
    f.plugin.store = async options => { entered.resolve(); await pending.promise; return store(options); };
    const login = f.controller.connect('fixture-password', true);
    await entered.promise;
    assert.equal(await login, true);
    assert.equal(f.client.state, 'ready');
    assert.equal(f.controller.blocked, true);
    assert.match(f.controller.issue, /Sikeres belépés/);
    pending.resolve();
    await f.controller.mutations;
    assert.equal(f.values.size, 0);
});

test('forget failure remains actionable and never claims credentials were removed', async () => {
    const f = fixture();
    f.controller.remembered = true;
    f.plugin.forget = async () => { throw Object.assign(new Error('private secret'), { code: 'REMEMBER_STORAGE_UNAVAILABLE' }); };
    assert.equal(await f.controller.forget(), false);
    assert.equal(f.controller.remembered, true);
    assert.equal(f.controller.blocked, true);
    assert.match(f.controller.issue, /törlése nem sikerült/);
    assert.ok(!f.controller.issue.includes('private secret'));
});
