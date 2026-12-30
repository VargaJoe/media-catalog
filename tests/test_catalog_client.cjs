const { test } = require('node:test');
const assert = require('node:assert/strict');
const { CatalogClient } = require('../static/catalog-client.js');
const identity = require('../static/catalog-identity.js');

test('personal native journal awaits persistence, survives restart, and replaces arrays by exact CAS', async () => {
    const key='media-catalog.personal.pending.v1',catalog='12345678-1234-4234-8234-123456789012';
    const body=' \n'+JSON.stringify({request_id:catalog,catalog_id:catalog,operation:'create_entry',payload:{note:'界'.repeat(2000)}})+' \n';
    const first=' \n'+JSON.stringify([{catalog_id:catalog,body}])+' \n';
    let disk={},release,entered;
    const gate=new Promise(resolve=>{release=resolve;}),started=new Promise(resolve=>{entered=resolve;});
    let wait=true;
    const bridge={load_operation_markers:async()=>({...disk}),save_operation_marker:async(k,v,expected)=>{
        assert.equal(disk[k]??null,expected);
        if(wait){entered();await gate;wait=false;}
        if(v===null)delete disk[k];else disk[k]=v;
        return {...disk};
    }};
    try{
        await identity.configureStorage(bridge);
        const writing=identity.storage().setItem(key,first,null);await started;
        assert.equal(identity.storage().getItem(key),null,'unacknowledged bytes cannot appear committed');
        release();await writing;
        await identity.configureStorage(bridge);
        assert.equal(identity.storage().getItem(key),first);
        assert.equal(JSON.parse(identity.storage().getItem(key))[0].body,body);
        await identity.storage().setItem(key,'[]',first);
        assert.equal(identity.storage().getItem(key),'[]');
        await assert.rejects(identity.storage().setItem(key,first,first));
        assert.equal(disk[key],'[]');
        await identity.storage().removeItem(key,'[]');
        assert.equal(identity.storage().getItem(key),null);
    }finally{release();await identity.configureStorage({});}
});

test('personal journal rejects stale native CAS and preserves concurrent pending catalogs', async () => {
    const key='media-catalog.personal.pending.v1';
    const catalog='22345678-1234-4234-8234-123456789012';
    const first='[]',newer=JSON.stringify([{catalog_id:catalog,body:JSON.stringify({
        request_id:catalog,catalog_id:catalog,operation:'create_entry',payload:{note:'Another catalog'},
    })}]);
    let disk={[key]:first},writes=0;
    try{
        await identity.configureStorage({load_operation_markers:async()=>({...disk}),save_operation_marker:async(k,v,expected)=>{
            writes++;if((disk[k]??null)!==expected)throw Error('Stale native CAS');disk[k]=v;return {...disk};
        }});
        const stale=identity.storage();disk[key]=newer;
        await assert.rejects(stale.setItem(key,'[]',first));
        assert.equal(writes,1);assert.equal(disk[key],newer);
        assert.equal(stale.getItem(key),first,'a failed write cannot pretend to have committed a replacement');
    }finally{await identity.configureStorage({});}
});

test('native journal byte limits are key specific and legacy replacement remains forbidden', async () => {
    const personal='media-catalog.personal.pending.v1',old='media-catalog.pending-import.v1';
    let disk={[old]:'{"server":"Generated"}'},writes=0;
    try{
        await identity.configureStorage({load_operation_markers:async()=>({...disk}),save_operation_marker:async(k,v,expected)=>{
            writes++;assert.equal(disk[k]??null,expected);disk[k]=v;return {...disk};
        }});
        await assert.rejects(identity.storage().setItem(old,'{"server":"Replacement"}',disk[old]));
        await assert.rejects(identity.storage().setItem(old,'界'.repeat(1500),disk[old]));
        await assert.rejects(identity.storage().setItem(personal,'界'.repeat(366667),null));
        assert.equal(writes,0);
        const personalBytes='[]'+' '.repeat(4096);
        await identity.storage().setItem(personal,personalBytes,null);
        assert.equal(disk[personal],personalBytes);
        await assert.rejects(identity.storage().setItem(personal,'[]',null));
        assert.equal(writes,1);
    }finally{await identity.configureStorage({});}
});

test('durable native identity follows the catalog, independently of process port and bearer', () => {
    const client = new CatalogClient({native:true, fetch:async()=>json({})});
    const id='local:windows:'+'a'.repeat(64);
    client.setLocalConnection({mode:'local',base:'http://127.0.0.1:42111',token:'one',catalog_id:id,catalog_label:'First catalog'});
    const pending=identity.marker(client);
    assert.deepEqual(Object.keys(pending).sort(),['catalog','server']);
    client.setLocalConnection({mode:'local',base:'http://127.0.0.1:43112',token:'two',catalog_id:id,catalog_label:'First catalog'});
    assert.equal(identity.matches(pending,client),true);
    client.setLocalConnection({mode:'local',base:'http://127.0.0.1:42111',token:'three',catalog_id:'local:windows:'+'b'.repeat(64)});
    assert.equal(identity.matches(pending,client),false,'reused port cannot inherit another catalog operation');
    client.setServer('https://catalog.example.test');
    assert.equal(identity.matches(pending,client),false);
    assert.equal(client.catalogIdentity,'https://catalog.example.test');
    client.clear();
    assert.equal(client.localCatalogIdentity,null);
});

test('legacy remote ownership remains valid; unidentified local receipts never migrate by port', () => {
    const old={server:'http://127.0.0.1:42111'};
    const client = new CatalogClient({native:true,fetch:async()=>json({})});
    client.setLocalConnection({mode:'local',base:old.server,token:'private'});
    assert.equal(identity.matches(old,client),false);
    assert.throws(()=>identity.marker(client),/azonosítója/);
    client.setServer('https://catalog.example.test');
    assert.equal(identity.matches({server:client.base},client),true);
    assert.equal(identity.matches({server:'https://other.example.test'},client),false);
    assert.equal(identity.valid({...old,token:'private'}),false);
});

test('native operation metadata survives a private WebView restart and preserves failed clear state', async () => {
    const key='media-catalog.photo-save.v1';
    const value=JSON.stringify({id:'12345678-1234-4234-8234-123456789012',catalog:'local:windows:'+'a'.repeat(64),server:'Catalog'});
    let disk={},refuseClear=false;
    const bridge={load_operation_markers:async()=>({...disk}),save_operation_marker:async(k,v,expected)=>{
        assert.equal(disk[k]||null,expected);
        if(v===null){if(refuseClear)throw Error('Disk unavailable');delete disk[k];}else disk[k]=v;
        return {...disk};
    }};
    try {
        await identity.configureStorage(bridge);
        await identity.storage().setItem(key,value);
        await identity.configureStorage(bridge); // fresh UI origin, no localStorage copy
        assert.equal(identity.storage().getItem(key),value);
        refuseClear=true;
        await assert.rejects(identity.storage().removeItem(key,value));
        assert.equal(identity.storage().getItem(key),value);
        assert.equal(disk[key],value);
        refuseClear=false;await identity.storage().removeItem(key,value);
        assert.equal(disk[key],undefined);
    } finally {await identity.configureStorage({});}
});

test('unreadable native recovery file blocks new metadata rather than resetting it', async () => {
    let writes=0;
    try {
        await identity.configureStorage({load_operation_markers:async()=>{throw Error('Corrupt file');},save_operation_marker:async()=>{writes++;}});
        assert.throws(()=>identity.storage().getItem('media-catalog.photo-save.v1'));
        await assert.rejects(identity.storage().setItem('media-catalog.photo-save.v1','{}'));
        assert.equal(writes,0);
    } finally {await identity.configureStorage({});}
});

test('Android migrates exact legacy receipts only after native acknowledgement and preserves conflicts', async () => {
    const key='media-catalog.photo-save.v1';
    const legacy=JSON.stringify({server:'http://127.0.0.1:42001',id:'12345678-1234-4234-8234-123456789012'});
    const previous=global.localStorage;
    let browser=new Map([[key,legacy]]),disk={},ack,processed;
    global.localStorage={getItem:k=>browser.get(k)??null,removeItem:k=>browser.delete(k)};
    const bridge={android:true,load_operation_markers:async()=>({...disk}),save_operation_marker:async()=>{throw Error('Migration must be atomic');},migrate_operation_marker:async(k,v)=>{
        if(processed){if(processed!==v)throw Error('Conflicting legacy evidence');return {...disk};}
        assert.equal(browser.get(k),legacy,'legacy copy remains until the durable reply');
        await new Promise(resolve=>{ack=resolve;});disk[k]=v;processed=v;return {...disk};
    }};
    try {
        const loading=identity.configureStorage(bridge);
        while(!ack)await new Promise(resolve=>setImmediate(resolve));
        assert.equal(browser.get(key),legacy);ack();await loading;
        assert.equal(browser.has(key),false);assert.equal(identity.storage().getItem(key),legacy);
        assert.equal(JSON.parse(disk[key]).catalog,undefined,'migration never guesses local ownership');
        browser.set(key,legacy);disk[key]='different unresolved receipt';
        await identity.configureStorage(bridge);
        assert.equal(identity.storage().getItem(key),'different unresolved receipt','stale acknowledged snapshot cannot conflict with a newer native operation');
        browser.set(key,JSON.stringify({server:'https://unknown.example.test'}));
        await identity.configureStorage(bridge);
        assert.throws(()=>identity.storage().getItem(key));
        assert.equal(browser.has(key),true);assert.equal(disk[key],'different unresolved receipt');
    }finally{global.localStorage=previous;await identity.configureStorage({});}
});

test('Android migration fails closed before commit; unflushed browser deletion cannot resurrect an acknowledged receipt', async () => {
    const key='media-catalog.pending-import.v1',value=JSON.stringify({server:'https://catalog.example.test'});
    const previous=global.localStorage;let disk={},refuseSave=true,writes=0,processed;
    global.localStorage={getItem:k=>k===key?value:null,removeItem:()=>{throw Error('WebView storage unavailable');}};
    const bridge={android:true,load_operation_markers:async()=>({...disk}),save_operation_marker:async(k,v)=>{
        if(v===null)delete disk[k];else disk[k]=v;return {...disk};
    },migrate_operation_marker:async(k,v)=>{
        if(processed===v)return {...disk};
        writes++;if(refuseSave)throw Error('Disk unavailable');disk[k]=v;processed=v;return {...disk};
    }};
    try {
        await identity.configureStorage(bridge);assert.throws(()=>identity.storage().getItem(key));assert.deepEqual(disk,{});
        refuseSave=false;await identity.configureStorage(bridge);
        assert.equal(identity.storage().getItem(key),value);
        await identity.storage().removeItem(key,value);
        await identity.configureStorage(bridge); // exact stale browser snapshot reappears after force-stop
        assert.equal(identity.storage().getItem(key),null);assert.deepEqual(disk,{});assert.equal(writes,2);
        assert.equal(global.localStorage.getItem(key),value);
    }finally{global.localStorage=previous;await identity.configureStorage({});}
});

test('queued native deletion retains the acknowledged raw marker across another-key cache refresh', async () => {
    const photo='media-catalog.photo-save.v1',imported='media-catalog.pending-import.v1';
    const first=' {"id":"12345678-1234-4234-8234-123456789012","server":"https://catalog.test"} \n';
    const newer=JSON.stringify({id:'22345678-1234-4234-8234-123456789012',server:'https://catalog.test'});
    let disk={[photo]:first},release,entered;
    const gate=new Promise(resolve=>{release=resolve;}),started=new Promise(resolve=>{entered=resolve;});
    const calls=[];
    try {
        await identity.configureStorage({load_operation_markers:async()=>({...disk}),save_operation_marker:async(key,value,expected)=>{
            calls.push({key,value,expected});assert.equal(disk[key]||null,expected);
            if(key===imported){entered();await gate;disk[photo]=newer;}
            if(value===null)delete disk[key];else disk[key]=value;
            return {...disk};
        }});
        const storage=identity.storage();
        const other=storage.setItem(imported,JSON.stringify({server:'https://catalog.test'}));await started;
        const removal=identity.removeMarker(storage,photo,first);
        const rejected=assert.rejects(removal);
        release();await other;await rejected;
        assert.equal(storage.getItem(photo),newer);assert.equal(disk[photo],newer);
        assert.deepEqual(calls.map(call=>call.key),[imported],'the stale deletion must never reach native CAS with the newer expected value');
    }finally{await identity.configureStorage({});}
});

test('browser deletion compares exact legacy serialization and preserves a changed operation', async () => {
    const key='media-catalog.photo-save.v1',raw=' {"id":"12345678-1234-4234-8234-123456789012","server":"https://catalog.test"} \n';
    let current=raw,removed=0;
    const browser={getItem:()=>current,removeItem:()=>{removed++;current=null;}};
    await identity.removeMarker(browser,key,raw);assert.equal(removed,1);assert.equal(current,null);
    current='newer pending marker';
    await assert.rejects(identity.removeMarker(browser,key,raw));
    assert.equal(removed,1);assert.equal(current,'newer pending marker');
});

const info = (extra = {}) => ({ product: 'media-catalog', api_version: 1, auth_required: true, remote_enabled: true, ...extra });
const json = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });
function native(fetch) {
    const client = new CatalogClient({ native: true, fetch });
    client.setServer('https://catalog.example.test');
    return client;
}

test('authenticated caller permissions remain in memory and clear on catalog changes', async () => {
    const caller = {type:'agent',id:'synthetic-reader',permissions:{game:['read']}};
    const client = native(async url => json(url.endsWith('/api/server-info') ? info() : {authenticated:true,caller}));
    assert.equal(await client.connect(), true);
    assert.deepEqual(client.caller, caller);
    client.setServer('https://another.example.test');
    assert.equal(client.caller, null);
    client.info = info({auth_required:false});
    client.transport = async () => json(info({auth_required:false}));
    assert.equal(await client.connect(), true);
    assert.equal(client.caller, null);
});

test('explicit private local connection needs no remote owner configuration and survives source errors', async () => {
    const calls = [];
    const client = new CatalogClient({ native: true, fetch: async (url, options) => {
        calls.push(options);
        if (url.endsWith('server-info')) return json(info({auth_required:false, remote_enabled:false}));
        return json({detail:'External source unavailable'}, 503);
    }});
    client.setLocalConnection({mode:'local',base:'http://127.0.0.1:42111',token:'ephemeral'});
    assert.equal(await client.connect(), true);
    assert.equal((await client.fetch('/api/book-search?title=sample')).status, 503);
    assert.equal(client.state, 'ready');
    assert.ok(calls.every(call => call.headers.get('Authorization') === 'Bearer ephemeral'));
    assert.throws(() => client.setLocalConnection({mode:'local',base:'https://remote.example',token:'x'}));
    client.setServer('https://remote.example');
    assert.equal(client.mode, 'remote');
    assert.equal(client.token, null);
});

test('server normalization rejects credential leaks and insecure remote servers', () => {
    for (const value of ['http://catalog.example.test', 'file:///app', 'https://user:secret@example.test', 'https://example.test/?token=secret', 'https://example.test/#fragment']) {
        assert.throws(() => CatalogClient.normalizeServer(value));
    }
    assert.equal(CatalogClient.normalizeServer('https://catalog.example.test/library/api/'), 'https://catalog.example.test/library');
    assert.equal(CatalogClient.normalizeServer('http://127.0.0.1:8123/'), 'http://127.0.0.1:8123');
});

test('native sign-in uses bearer only and never credentialed cross-origin cookies', async () => {
    const calls = [];
    const client = native(async (url, options) => {
        calls.push({ url, options });
        if (url.endsWith('server-info')) return json(info());
        if (url.endsWith('login')) return json({ token: 'test-session' });
        return json({ authenticated: true });
    });
    assert.equal(await client.connect('test-password'), true);
    assert.equal(client.state, 'ready');
    assert.equal(client.passwordAuthenticated, true);
    assert.equal(calls[2].options.headers.get('Authorization'), 'Bearer test-session');
    assert.ok(calls.every(call => call.options.credentials === 'omit'));
    assert.ok(calls.every(call => call.options.redirect === 'error'));
    assert.equal(JSON.parse(calls[1].options.body).client, 'native');
});

test('explicit password is verified even with a valid bearer; authStatus separates rejection from outage', async () => {
    for (const status of [401, 429, 503]) {
        const calls = [];
        const client = native(async url => {
            calls.push(url);
            if (url.endsWith('/server-info')) return json(info());
            if (url.endsWith('/login')) return json({}, status);
            return json({ authenticated: true });
        });
        client.token = 'valid-session';
        assert.equal(await client.connect('incorrect-explicit-password'), false);
        assert.ok(calls.some(url => url.endsWith('/login')));
        assert.ok(!calls.some(url => url.endsWith('/session')));
        assert.equal(client.token, null);
        assert.equal(client.passwordAuthenticated, false);
        assert.equal(client.authStatus, status);
        client.clear();
        assert.equal(client.authStatus, null);
        assert.equal(client.passwordAuthenticated, false);
    }
    const disconnected = native(async url => {
        if (url.endsWith('/server-info')) return json(info());
        throw new Error('Network unavailable');
    });
    assert.equal(await disconnected.connect('fixture-password'), false);
    assert.equal(disconnected.authStatus, null);
});

test('legacy same-origin web works without auth; native requires server auth configuration', async () => {
    const web = new CatalogClient({ origin: 'https://catalog.example.test', fetch: async () => json(info({ auth_required: false, remote_enabled: false })) });
    assert.equal(await web.connect(), true);
    const client = native(async () => json(info({ auth_required: false, remote_enabled: false })));
    assert.equal(await client.connect(), false);
    assert.equal(client.state, 'configuration');
});

test('web login uses same-origin cookie session and does not retain a bearer', async () => {
    const calls = [];
    const web = new CatalogClient({ origin: 'https://catalog.example.test', fetch: async (url, options) => {
        calls.push({ url, options });
        return json(url.endsWith('server-info') ? info() : { authenticated: true });
    } });
    assert.equal(await web.connect('test-password'), true);
    assert.equal(JSON.parse(calls[1].options.body).client, 'web');
    assert.ok(calls.every(call => call.options.credentials === 'same-origin'));
    assert.equal(web.token, null);
});

test('incompatible API and missing session keep the catalog closed', async () => {
    const incompatible = native(async () => json(info({ api_version: 2 })));
    assert.equal(await incompatible.connect(), false);
    assert.equal(incompatible.state, 'incompatible');
    const unauthorized = native(async url => url.endsWith('server-info') ? json(info()) : json({}, 401));
    assert.equal(await unauthorized.connect(), false);
    assert.equal(unauthorized.state, 'authentication');
});

test('expired session is cleared and reported by normal catalog requests', async () => {
    const client = native(async () => json({}, 401));
    client.token = 'expired';
    await client.fetch('/api/items');
    assert.equal(client.token, null);
    assert.equal(client.state, 'authentication');
});

test('a failed mutation is not retried and warns of an uncertain result', async () => {
    let count = 0;
    const client = native(async () => { count++; throw new TypeError('network'); });
    await assert.rejects(client.fetch('/api/items', { method: 'POST', body: '{}' }));
    assert.equal(count, 1);
    assert.equal(client.state, 'unavailable');
    assert.match(client.message, /may have reached/);
});

test('server change clears session and rejects a late response', async () => {
    let finish;
    const client = native(() => new Promise(resolve => { finish = resolve; }));
    client.token = 'old';
    const pending = client.fetch('/api/items');
    client.setServer('https://other.example.test');
    finish(json([{ id: 1 }]));
    await assert.rejects(pending, { name: 'AbortError' });
    assert.equal(client.token, null);
    assert.equal(client.state, 'disconnected');
    assert.equal(client.base, 'https://other.example.test');
});

test('API and media paths preserve reverse-proxy base and cannot choose another host', () => {
    const client = native(async () => json({}));
    client.setServer('https://catalog.example.test/library');
    assert.equal(client.url('/api/items?q=book'), 'https://catalog.example.test/library/api/items?q=book');
    assert.equal(client.url(client.mediaPath('covers/a b.jpg')), 'https://catalog.example.test/library/media/covers/a%20b.jpg');
    assert.throws(() => client.url('https://other.example.test/api/items'));
    assert.throws(() => client.url('/api/../../elsewhere'));
    assert.throws(() => client.mediaPath('../private'));
    assert.throws(() => client.mediaPath('covers\\private'));
});

test('XHR import uses the same bearer and reports loss without retrying', () => {
    class FakeXHR extends EventTarget {
        open(method, url) { this.method = method; this.url = url; }
        setRequestHeader(name, value) { this.header = [name, value]; }
        abort() {}
    }
    const xhr = new FakeXHR();
    const client = native(async () => json({}));
    client.token = 'test-session';
    client.prepareUpload(xhr, '/api/import-clz');
    assert.equal(xhr.url, 'https://catalog.example.test/api/import-clz');
    assert.deepEqual(xhr.header, ['Authorization', 'Bearer test-session']);
    assert.equal(xhr.withCredentials, false);
    xhr.dispatchEvent(new Event('timeout'));
    assert.equal(client.state, 'unavailable');
    assert.match(client.message, /already be saved/);
});

test('logout clears local credentials even if the server is down', async () => {
    const client = native(async () => { throw new TypeError('network'); });
    client.token = 'test-session';
    await assert.rejects(client.logout());
    assert.equal(client.token, null);
    assert.equal(client.state, 'disconnected');
});

test('old server discovery and failed server-side logout have distinct outcomes', async () => {
    const old = native(async () => json({}, 404));
    assert.equal(await old.connect(), false);
    assert.equal(old.state, 'incompatible');
    const client = native(async () => json({}, 500));
    client.token = 'test-session';
    await assert.rejects(client.logout(), /not confirmed/);
    assert.equal(client.token, null);
});

test('a remote list can keep making progress past 30s but stalls and expired sessions are bounded', async t => {
    t.mock.timers.enable({apis:['setTimeout']});
    const turn = () => new Promise(resolve=>setImmediate(resolve));
    const progress = [];
    let body;
    const client = native(async()=>new Response(new ReadableStream({start(stream){body=stream;}})));
    client.state = 'ready';
    const request = () => client.fetch('/api/items',{background:true,onProgress:n=>progress.push(n)});
    const pending = request();
    await turn();
    for (const chunk of ['[','1',']']) {
        t.mock.timers.tick(18000);
        body.enqueue(new TextEncoder().encode(chunk));
        await turn();
    }
    body.close();
    assert.deepEqual(await (await pending).json(), [1]);
    assert.deepEqual(progress,[0,1,2,3]);

    const stalled = request();
    await turn();
    t.mock.timers.tick(30001);
    await assert.rejects(stalled,{name:'AbortError'});
    assert.equal(client.state,'ready');
    const bounded = request();
    await turn();
    for (let i=0;i<5;i++) {
        t.mock.timers.tick(21000);
        body.enqueue(new Uint8Array([32]));
        await turn();
    }
    t.mock.timers.tick(15001);
    await assert.rejects(bounded,{name:'AbortError'});
    client.transport = async()=>json({},401);
    await request();
    assert.equal(client.state,'authentication');
    assert.equal(client.requests.size,0);
});

test('timeout includes a stalled response body and cancels its stream', async () => {
    let cancelled = false;
    const stream = new ReadableStream({
        start(controller) { controller.enqueue(new TextEncoder().encode('{')); },
        cancel() { cancelled = true; },
    });
    const client = native(async () => new Response(stream));
    await assert.rejects(client.fetch('/api/items', { timeout: 20 }), { name: 'AbortError' });
    assert.equal(cancelled, true);
    assert.equal(client.requests.size, 0);
    assert.equal(client.state, 'unavailable');
});

test('buffered responses preserve JSON, image content types and empty status bodies', async () => {
    const client = native(async url => {
        if (url.endsWith('.png')) return new Response(new Uint8Array([1, 2, 3]), { headers: { 'Content-Type': 'image/png' } });
        if (url.endsWith('empty')) return new Response(null, { status: 204 });
        return json({ title: 'A & B' });
    });
    assert.deepEqual(await (await client.fetch('/api/items')).json(), { title: 'A & B' });
    const blob = await (await client.fetch('/media/covers/a.png')).blob();
    assert.equal(blob.type, 'image/png');
    assert.equal(blob.size, 3);
    const empty = await client.fetch('/api/empty');
    assert.equal(empty.status, 204);
    assert.equal(await empty.text(), '');
});

test('oversized streamed responses are rejected and cancelled before buffering unbounded data', async () => {
    let cancelled = false;
    const client = native(async () => new Response(new ReadableStream({
        start(controller) {
            const chunk = new Uint8Array(1024 * 1024);
            for (let i = 0; i < 65; i++) controller.enqueue(chunk);
        },
        cancel() { cancelled = true; },
    })));
    await assert.rejects(client.fetch('/api/items'), /64 MiB/);
    assert.equal(cancelled, true);
    assert.match(client.message, /64 MiB/);
});

test('disconnect cancels an unfinished connection body without restoring ready', async () => {
    let beginBody;
    const started = new Promise(resolve => { beginBody = resolve; });
    let cancelled = false;
    const client = native(async () => new Response(new ReadableStream({
        start() { beginBody(); },
        cancel() { cancelled = true; },
    })));
    const connecting = client.connect();
    await started;
    client.clear();
    assert.equal(await connecting, false);
    assert.equal(client.state, 'disconnected');
    assert.equal(client.info, null);
    assert.equal(client.token, null);
    assert.equal(cancelled, true);
});

test('connect ignores a stale parsed result even after a response has finished transport', async () => {
    let finishJson, beginJson;
    const started = new Promise(resolve => { beginJson = resolve; });
    const client = native(async () => json(info()));
    // Hold the consumer boundary to reproduce a disconnect after fetch completed.
    client.fetch = async () => ({ ok: true, json: () => {
        beginJson();
        return new Promise(resolve => { finishJson = resolve; });
    } });
    const connecting = client.connect();
    await started;
    client.clear();
    finishJson(info({ auth_required: false }));
    assert.equal(await connecting, false);
    assert.equal(client.state, 'disconnected');
    assert.equal(client.info, null);
});

test('failed covers are attempted once until explicit reconnect and never while unavailable', async () => {
    let calls = 0;
    const client = native(async url => {
        if (url.endsWith('server-info')) return json(info({ auth_required: false }));
        calls++;
        return new Response(null, { status: 404 });
    });
    const image = { getAttribute: () => 'covers/missing.png', dataset: {}, isConnected: true };
    await client.loadImage(image);
    assert.equal(calls, 0);
    await client.connect();
    await client.loadImage(image);
    await client.loadImage(image);
    assert.equal(calls, 1);
    client.setState('unavailable', 'Offline');
    await client.loadImage(image);
    assert.equal(calls, 1);
    await client.connect();
    await client.loadImage(image);
    assert.equal(calls, 2);
});

test('state-change DOM scans cannot create a retry storm after cover transport failures', async () => {
    const previousObserver = global.MutationObserver;
    let scan, calls = 0;
    global.MutationObserver = class { constructor(callback) { scan = callback; } observe() {} };
    const images = [1, 2].map(id => ({ getAttribute: () => `covers/${id}.png`, dataset: {}, isConnected: true }));
    const client = native(async () => { calls++; throw new TypeError('offline'); });
    try {
        client.state = 'ready';
        // The real connection UI changes textContent, queuing the body observer.
        client.addEventListener('statechange', () => queueMicrotask(() => scan()));
        client.observeImages({ querySelectorAll: () => images });
        await new Promise(resolve => setTimeout(resolve, 20));
        assert.equal(calls, 2);
        assert.equal(client.state, 'ready');
    } finally {
        global.MutationObserver = previousObserver;
    }
});

test('list covers wait for the viewport while the open detail cover starts immediately', async () => {
    const previousIntersection = global.IntersectionObserver;
    const previousMutation = global.MutationObserver;
    let intersection;
    global.IntersectionObserver = class {
        constructor(callback, options) { this.callback = callback; this.options = options; intersection = this; this.observed = new Set(); }
        observe(img) { this.observed.add(img); }
        unobserve(img) { this.observed.delete(img); }
        enter(img) { this.callback([{ target: img, isIntersecting: true }]); }
    };
    global.MutationObserver = class { observe() {} };
    const image = (name, inList) => ({
        getAttribute: () => `covers/${name}.png`, dataset: {}, isConnected: true,
        closest: selector => selector === '#books-list' && inList ? {} : null,
    });
    const [near, far, detail] = [image('near', true), image('far', true), image('detail', false)];
    const calls = [];
    const client = native(async url => { calls.push(url); return new Response(null, { status: 404 }); });
    client.state = 'ready';
    try {
        client.observeImages({ querySelectorAll: () => [near, far, detail] });
        await new Promise(resolve => setImmediate(resolve));
        assert.deepEqual(calls.map(url => url.split('/').pop()), ['detail.png']);
        assert.equal(intersection.options.rootMargin, '300px 0px');
        assert.equal(intersection.observed.size, 2);
        intersection.enter(near);
        await new Promise(resolve => setImmediate(resolve));
        assert.deepEqual(calls.map(url => url.split('/').pop()), ['detail.png', 'near.png']);
        assert.equal(intersection.observed.has(far), true);
    } finally {
        global.IntersectionObserver = previousIntersection;
        global.MutationObserver = previousMutation;
    }
});

test('a detail cover gets the reserved slot while three list covers are stalled', async () => {
    const calls = [];
    const release = [];
    const client = native(url => {
        calls.push(url);
        return new Promise(resolve => release.push(() => resolve(new Response(null, { status: 404 }))));
    });
    client.state = 'ready';
    const image = name => ({ getAttribute: () => `covers/${name}.png`, dataset: {}, isConnected: true });
    const list = Array.from({ length: 8 }, (_, i) => client.loadImage(image(`list-${i}`)));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(calls.length, 3);
    const detail = client.loadImage(image('detail'), true);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(calls.length, 4);
    assert.ok(calls[3].endsWith('/detail.png'));
    while (release.length || client.imageQueue.length || client.activeImageLoads) {
        release.splice(0).forEach(done => done());
        await new Promise(resolve => setImmediate(resolve));
    }
    await Promise.all([...list, detail]);
    assert.equal(client.activeImageLoads, 0);
});

test('cover errors keep a valid session and catalog visible, but 401 still requests sign-in', async () => {
    for (const status of [0, 404, 500, 401]) {
        const client = native(async () => {
            if (!status) throw new TypeError('cover connection interrupted');
            return json({}, status);
        });
        client.state = 'ready';
        client.token = 'valid-session';
        const img = { getAttribute: () => 'covers/failure.png', dataset: {}, isConnected: true };
        await client.loadImage(img);
        assert.equal(client.state, status === 401 ? 'authentication' : 'ready');
        assert.equal(client.token, status === 401 ? null : 'valid-session');
        assert.equal(img.alt, 'Cover unavailable');
    }
});

test('cover timeout stays local to the image and catalog requests still report timeouts', async () => {
    const client = native(() => new Promise(() => {}));
    client.state = 'ready';
    client.token = 'valid-session';
    await assert.rejects(client.fetch('/media/covers/slow.png', { background: true, timeout: 5 }), { name: 'AbortError' });
    assert.equal(client.state, 'ready');
    assert.equal(client.token, 'valid-session');
    await assert.rejects(client.fetch('/api/items', { timeout: 5 }), { name: 'AbortError' });
    assert.equal(client.state, 'unavailable');
});

test('large cover batches are bounded and never block API requests', async () => {
    let active = 0, peak = 0, calls = 0;
    const release = [];
    const client = native(async url => {
        if (url.includes('/api/')) return json({ ok: true });
        calls++;
        peak = Math.max(peak, ++active);
        await new Promise(resolve => release.push(resolve));
        active--;
        return new Response(null, { status: 404 });
    });
    client.state = 'ready';
    const jobs = Array.from({ length: 30 }, (_, i) => client.loadImage({
        getAttribute: () => `covers/${i}.png`, dataset: {}, isConnected: true,
    }));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(calls, 3);
    assert.equal((await client.fetch('/api/items')).status, 200);
    while (calls < 30 || active) {
        release.splice(0).forEach(resolve => resolve());
        await new Promise(resolve => setImmediate(resolve));
    }
    await Promise.all(jobs);
    assert.equal(peak, 3);
    assert.equal(client.state, 'ready');
});

test('switching servers discards queued and just-reserved cover requests', async () => {
    let calls = 0;
    const client = native(() => { calls++; return new Promise(() => {}); });
    client.state = 'ready';
    const images = Array.from({ length: 12 }, (_, i) => ({
        getAttribute: () => `covers/${i}.png`, dataset: {}, isConnected: true,
    }));
    const jobs = images.map(img => client.loadImage(img));
    client.setServer('https://other.example.test');
    await Promise.all(jobs);
    assert.equal(calls, 0);
    assert.ok(images.every(img => !img.dataset.mediaLoading));
    assert.equal(client.activeImageLoads, 0);
});
