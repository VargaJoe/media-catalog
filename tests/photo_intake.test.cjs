const { test } = require('node:test');
const assert = require('node:assert/strict');
const { normalizeISBN, textISBNs, recognitionISBNs, textObservations, readPending, receiptHTML, CatalogPhotoIntake, CatalogPhotoReceipt } = require('../static/photo-intake.js');
const identity = require('../static/catalog-identity.js');
const { CatalogClient } = require('../static/catalog-client.js');

test('photo privacy copy follows actual native local, remote and same-origin web client modes', () => {
    const client = new CatalogClient({ native: true });
    const help = activeClient => {
        const container = {
            innerHTML: '', classList: { remove() {} },
            querySelector: () => ({ addEventListener() {} }),
            addEventListener() {}, removeEventListener() {}
        };
        const flow = new CatalogPhotoIntake({ openModalContainer: () => container }, activeClient);
        for (const method of ['renderSources', 'renderResults', 'renderSelected', 'renderDuplicates', 'drawStatus', 'drawRecovery', 'lockControls', 'loadSources']) flow[method] = () => {};
        activeClient.setState('ready');
        flow.open();
        const text = container.innerHTML.match(/<p class="photo-help">([^<]+)<\/p>/)[1];
        flow.close();
        return text;
    };
    client.setLocalConnection({ mode: 'local', base: 'http://127.0.0.1:42123', token: 'fixture-only', catalog_id: 'local:android:12345678-1234-4234-8234-123456789012' });
    assert.equal(client.mode, 'local');
    const local = help(client);
    assert.match(local, /borító-összehasonlítás ezen az eszközön történik/);
    assert.match(local, /helyi katalógus csak a mentéskor választott borítót őrzi meg/);
    assert.match(local, /Külső keresőforrásnak nem küldünk fotót/);
    assert.doesNotMatch(local, /szerver/);
    client.setServer('https://catalog.test');
    assert.equal(client.mode, 'remote');
    const remote = help(client);
    assert.match(remote, /felismerés ezen az eszközön történik/);
    assert.match(remote, /Borító-összehasonlításkor a kép a kiválasztott katalógusszerverre kerül/);
    assert.match(remote, /külső keresőforrásnak nem küldünk fotót/);
    assert.match(remote, /szerver csak a mentéskor választott borítót őrzi meg/);
    const web = new CatalogClient({ origin: 'https://catalog.test' });
    assert.equal(web.mode, 'web');
    assert.equal(help(web), remote, 'same-origin hosted web uses server wording too');
});

test('book ISBN checksums reject invalid and nonbook EAN; ISBN10 normalizes to ISBN13', () => {
    assert.equal(normalizeISBN('ISBN-10: 0-306-40615-2'), '9780306406157');
    assert.equal(normalizeISBN('0-8044-2957-X'), '9780804429573');
    assert.equal(normalizeISBN('978 963 15 0515 3'), '9789631505153');
    assert.equal(normalizeISBN('9791090636071'), '9791090636071');
    for (const invalid of ['4006381333931', '9780306406158', '0306406153', 'X306406152', '9780306406157extra', 'https://x.test/9780306406157', '978O306406157']) {
        assert.equal(normalizeISBN(invalid), null, invalid);
    }
});

test('text ISBN extraction preserves multiple candidates and avoids digit joins across lines', () => {
    assert.deepEqual(textISBNs('ISBN-13: 978-0-306-40615-7\nISBN: 0-8044-2957-X\nÁra: 2000 Ft'), ['9780306406157', '9780804429573']);
    assert.deepEqual(textISBNs('ISBN: 9780306406158\n9780306406157\nISBN: 0-306-40615-2'), ['9780306406157']);
    assert.deepEqual(textISBNs('978030\n6406157\n4006381333931'), []);
});

test('carrier formats do not turn retail EAN, UPC and arbitrary QR into book identifiers', () => {
    assert.deepEqual(recognitionISBNs({ text: 'ISBN: 0-306-40615-2', barcodes: [
        { raw_value: '9780804429573', format: 'EAN_13' }, { raw_value: '4006381333931', format: 'EAN_13' },
        { raw_value: '9780306406157', format: 'UPC_A' }, { raw_value: 'https://isbn.test/9780306406157', format: 'QR_CODE' },
        { raw_value: '9780306406158', format: 'CODE_128' }, { raw_value: '0-306-40615-2', format: 'ISBN_10' }
    ] }), ['9780306406157', '9780804429573']);
});

test('Hungarian OCR labels retain accents and keep year/edition observations separate', () => {
    const observed = textObservations({ text: 'Szerző: Szabó Magda\nCím: Az őz\nKiadó: Magvető\nKiadási év: 1959\nKiadás: Harmadik kiadás\nISBN: 978-0-306-40615-7' });
    assert.deepEqual(observed.draft, { title: 'Az őz', authors: 'Szabó Magda', publisher: 'Magvető', publication_year: '1959', edition: 'Harmadik kiadás' });
    assert.deepEqual(observed.isbns, ['9780306406157']);
    assert.equal(observed.lines[0], 'Szerző: Szabó Magda');
    assert.equal(textObservations({ text: 'Budapest, 1984\n24 cm' }).draft.publication_year, undefined);
});

test('unlabeled title and nearby name are editable observations from visible lines, not invented metadata', () => {
    const observed = textObservations({ text: 'SZABÓ MAGDA\nAZ AJTÓ', lines: [
        { text: 'SZABÓ MAGDA', bounds: { height: 20 } }, { text: 'AZ AJTÓ', bounds: { height: 50 } }
    ] });
    assert.equal(observed.draft.title, 'AZ AJTÓ');
    assert.equal(observed.draft.authors, 'SZABÓ MAGDA');
    assert.equal(textObservations({lines:[{text:'AZ AJTÓ',bounds:{height:50}},{text:'MAGVETŐ KIADÓ',bounds:{height:20}}]}).draft.authors,undefined);
    assert.equal(textObservations({lines:[{text:'AZ AJTÓ',bounds:{height:50}}]}).draft.authors,undefined);
});

test('pending cold-start metadata accepts only a UUID and server, never a photo or credentials', () => {
    const pending = { id: '12345678-1234-4234-8234-123456789012', server: 'https://catalog.test' };
    const storage = value => ({ getItem: () => JSON.stringify(value) });
    assert.deepEqual(readPending(storage(pending)), pending);
    assert.deepEqual(readPending(storage({...pending,catalog:'local:windows:'+'a'.repeat(64)})),{...pending,catalog:'local:windows:'+'a'.repeat(64)});
    assert.equal(readPending(storage({ ...pending, photo: 'private' })), null);
    assert.equal(readPending(storage({ ...pending, id: '../another' })), null);
    assert.equal(readPending({ getItem: () => '{bad' }), null);
});

test('photo receipt reconciles after native restart without replaying its lost-response write', async () => {
    const id='12345678-1234-4234-8234-123456789012';
    const catalog='local:android:12345678-1234-4234-8234-123456789012';
    const stored={id,catalog,server:'Android test catalog'};
    const calls=[];
    const {flow,client,events}=harness(async(path,options={})=>{calls.push([path,options.method||'GET']);return json({item_id:42});});
    Object.assign(client,{mode:'local',base:'http://127.0.0.1:43112',catalogIdentity:catalog});
    flow.server=client.base;
    pendingState(flow,stored);
    assert.equal(await flow.reconcile(),true);
    assert.deepEqual(calls,[[`/api/book-photo/saves/${id}`,'GET']]);
    assert.equal(flow.pending,null);
    assert.ok(events.some(event=>Array.isArray(event)&&event[0]==='view'&&event[1]===42));
    assert.equal(flow.receiptBusy,false,'closing a reconciled flow must release its receipt-check state');
});

test('another native catalog and legacy loopback receipt retain their marker without network access', async () => {
    const {flow,client}=harness(async()=>assert.fail('No receipt may be queried in another catalog'));
    Object.assign(client,{mode:'local',catalogIdentity:'local:windows:'+'b'.repeat(64)});
    for(const pending of [{id:'12345678-1234-4234-8234-123456789012',server:client.base,catalog:'local:windows:'+'a'.repeat(64)},
        {id:'12345678-1234-4234-8234-123456789012',server:client.base}]) {
        flow.pending=pending;
        assert.equal(await flow.reconcile(),false);
        assert.equal(flow.pending,pending);
    }
    flow.close();
});

test('an abandoned receipt response cannot close or clear a subsequent operation', async () => {
    let release;
    const {flow,events}=harness(()=>new Promise(resolve=>{release=resolve;}));
    flow.pending={id:'12345678-1234-4234-8234-123456789012',server:flow.server};
    const checking=flow.reconcile();
    const next={id:'22345678-1234-4234-8234-123456789012',server:flow.server};
    flow.pending=next;release(json({item_id:42}));
    assert.equal(await checking,false);
    assert.equal(flow.pending,next);assert.deepEqual(events,[]);
    flow.close();
});

test('delayed native marker deletion cannot clear or close a newly opened photo flow', async () => {
    let release;
    const {flow,client,events}=harness(async()=>json({}));
    pendingState(flow,{id:'12345678-1234-4234-8234-123456789012',server:flow.server});
    let raw=flow.storage.getItem('media-catalog.photo-save.v1');
    flow.storage={getItem:()=>raw,removeItem:()=>new Promise(resolve=>{release=()=>{raw=null;resolve();};})};
    const saved=flow.saved({item_id:42});
    flow.close();client.base='https://other.test';client.generation++;
    const next={id:'22345678-1234-4234-8234-123456789012',server:client.base};
    Object.assign(flow,{active:true,epoch:client.generation,server:client.base,pending:next,draft:{title:'New reviewed draft'}});
    release();assert.equal(await saved,false);
    assert.equal(flow.pending,next);assert.equal(flow.draft.title,'New reviewed draft');assert.equal(flow.active,true);
    assert.deepEqual(events,[]);flow.close();
});

function harness(fetch) {
    class Client extends EventTarget {
        state = 'ready'; generation = 1; base = 'https://catalog.test';
        fetch = fetch;
    }
    const client = new Client();
    const events = [];
    let flow;
    const app = { hideForm: () => { events.push('close'); flow.close(); }, loadBooks: async () => events.push('load'), viewBook: async id => events.push(['view', id]) };
    flow = new CatalogPhotoIntake(app, client);
    Object.assign(flow, { active: true, epoch: client.generation, server: client.base, busy: false, saving: false, draft: { title: '', authors: '', isbn: '' }, dirty: new Set(), recognition: { engine: 'manual', raw_text: '', isbns: [] }, matches: new Map() });
    for (const method of ['drawStatus', 'drawRecovery', 'lockControls', 'renderSafely']) flow[method] = () => {};
    return { flow, client, events };
}
const json = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });

function pendingState(flow,marker,serialized=JSON.stringify(marker)) {
    const values=new Map([['media-catalog.photo-save.v1',serialized]]);
    flow.storage={getItem:key=>values.get(key)||null,setItem:(key,value)=>values.set(key,value),removeItem:key=>values.delete(key)};
    flow.pending=readPending(flow.storage);
    return flow.pending;
}

test('an old photo receipt cannot delete a newer marker refreshed by a CLZ native response', async () => {
    const photo='media-catalog.photo-save.v1',imported='media-catalog.pending-import.v1';
    const raw=' {"id":"12345678-1234-4234-8234-123456789012","server":"https://catalog.test"} \n';
    const newer=JSON.stringify({id:'22345678-1234-4234-8234-123456789012',server:'https://catalog.test'});
    let disk={[photo]:raw},release;
    const calls=[];
    let flow;
    try {
        await identity.configureStorage({load_operation_markers:async()=>({...disk}),save_operation_marker:async(key,value,expected)=>{
            calls.push({key,value,expected});assert.equal(disk[key]||null,expected);
            if(value===null)delete disk[key];else disk[key]=value;
            return {...disk};
        }});
        const fixture=harness(()=>new Promise(resolve=>{release=resolve;}));flow=fixture.flow;
        flow.pending=readPending(flow.storage);const pending=flow.pending;
        const receipt=flow.reconcile();
        disk[photo]=newer;
        await identity.storage().setItem(imported,JSON.stringify({server:'https://catalog.test'}));
        release(json({item_id:42}));assert.equal(await receipt,false);
        assert.equal(flow.pending,pending);assert.equal(flow.active,true);assert.deepEqual(fixture.events,[]);
        assert.equal(disk[photo],newer);assert.equal(identity.storage().getItem(photo),newer);
        assert.deepEqual(calls.map(call=>call.key),[imported]);
    }finally{flow?.close();await identity.configureStorage({});}
});

test('photo receipt acknowledgement passes the exact whitespace-preserving legacy marker to native CAS', async () => {
    const key='media-catalog.photo-save.v1';
    const raw=' {"server":"https://catalog.test", "id":"12345678-1234-4234-8234-123456789012"} \n';
    let disk={[key]:raw},deletes=0,flow;
    try {
        await identity.configureStorage({load_operation_markers:async()=>({...disk}),save_operation_marker:async(k,value,expected)=>{
            assert.equal(expected,raw);assert.equal(value,null);deletes++;delete disk[k];return {...disk};
        }});
        flow=harness(async()=>json({item_id:42})).flow;
        assert.equal(await flow.reconcile(),true);assert.equal(deletes,1);assert.equal(disk[key],undefined);
    }finally{flow?.close();await identity.configureStorage({});}
});

function reviewedFlow(flow) {
    flow.draft.title='Reviewed native storage fixture';flow.editionStatus='unverified';flow.coverChoice='none';
    flow.container={querySelector:()=>({checked:true}),removeEventListener(){},classList:{remove(){}},innerHTML:''};
}

test('photo POST waits for durable native recovery metadata acknowledgement', {timeout:5000}, async () => {
    let posts=0,release,entered;
    const gate=new Promise(resolve=>{release=resolve;}),writing=new Promise(resolve=>{entered=resolve;});
    const {flow}=harness(async(path,options={})=>{if(options.method==='POST'){posts++;return json({item_id:42});}return json({matches:[]});});
    reviewedFlow(flow);
    const data=new Map();
    flow.storage={getItem:key=>data.get(key)||null,setItem:async(key,value)=>{entered();await gate;data.set(key,value);},removeItem:key=>data.delete(key)};
    const save=flow.save();await writing;
    assert.equal(posts,0);
    release();await save;
    assert.equal(posts,1);assert.equal(data.size,0);
});

test('unwritable recovery metadata prevents a photo write and retains the reviewed draft', async () => {
    let posts=0;
    const {flow}=harness(async(path,options={})=>{if(options.method==='POST')posts++;return json({matches:[]});});
    reviewedFlow(flow);
    flow.storage={getItem:()=>null,setItem:async()=>{throw Error('Native file read-only');}};
    await flow.save();
    assert.equal(posts,0);assert.equal(flow.snapshot,null);assert.equal(flow.draft.title,'Reviewed native storage fixture');
    assert.match(flow.status,/Könyvmentés nem indult/);
    flow.close();
});

test('automatic lookup reloads a missing selected source and never prefills stale results after 429', async () => {
    const calls = [];
    const { flow } = harness(async path => {
        calls.push(path);
        return path === '/api/book-search/sources' ? json([{ id: 'oszk', available: true }]) : json({ detail: 'Busy' }, 429);
    });
    const photo = flow.analysisPhoto = {};
    flow.sources = [{ id: 'oszk', available: true }]; flow.source = '';
    flow.mode = 'isbn'; flow.draft.isbn = '9789634157939';
    flow.results = [{ title: 'Previous book' }];
    flow.selectResult = () => assert.fail('A failed lookup cannot select a previous result');
    await flow.lookupRecognizedPhoto(photo);
    assert.equal(flow.source, 'oszk');
    assert.equal(calls.length, 2);
    assert.match(calls[1], /isbn=9789634157939/);
    assert.deepEqual(flow.results, []);
    assert.equal(flow.selected, undefined);
    assert.match(flow.status, /429/);
    flow.close();
});

test('server generation change aborts an owned request and rejects its late result', async () => {
    let finish, signal;
    const { flow, client, events } = harness((_path, options) => { signal = options.signal; return new Promise(resolve => { finish = resolve; }); });
    const request = flow.request('/api/book-search?title=old');
    client.generation++; client.base = 'https://other.test'; client.dispatchEvent(new Event('statechange'));
    assert.equal(signal.aborted, true);
    finish(json([{ title: 'Late old result' }]));
    await assert.rejects(request, { name: 'AbortError' });
    assert.equal(flow.active, false);
    assert.deepEqual(events, ['close']);
});

test('late native recognition preserves typed corrections and cannot resurrect a closed photo', async () => {
    let finish;
    const { flow } = harness(async () => json({}));
    const plugin = { recognize: () => new Promise(resolve => { finish = resolve; }) };
    const first = flow.acceptPhoto(new Blob(['photo'], { type: 'image/jpeg' }), plugin, 'cGhvdG8=');
    flow.draft.title = 'Kézzel javított cím'; flow.dirty.add('title');
    finish({ engine: 'mlkit-latin-bundled', text: 'Cím: Késői OCR\nSzerző: Szabó Magda', barcodes: [] });
    await first;
    assert.equal(flow.draft.title, 'Kézzel javított cím');
    assert.equal(flow.draft.authors, 'Szabó Magda');
    const second = flow.acceptPhoto(new Blob(['new'], { type: 'image/jpeg' }), plugin, 'bmV3');
    flow.close(); finish({ text: 'Cím: Elkésett', barcodes: [] });
    await second;
    assert.equal(flow.recognition, null);
    assert.equal(flow.analysisPhoto, null);
    assert.equal(flow.urls.size, 0);
});

test('uncertain save has no automatic replay; manual retry checks receipt and reuses immutable UUID and body', async () => {
    const calls = [];
    let saves = 0;
    const { flow, events } = harness(async (path, options) => {
        calls.push({ path, options });
        if (path.endsWith('/save')) { saves++; if (saves === 1) throw new TypeError('network'); return json({ item_id: 42, item: { title: 'Reviewed' }, replayed: true }); }
        return json({ detail: 'No receipt' }, 404);
    });
    const id = '12345678-1234-4234-8234-123456789012';
    flow.snapshot = { id, server: flow.server, json: '{"item":{"title":"Reviewed"}}', file: null };
    pendingState(flow,{ id, server: flow.server });
    await flow.sendSnapshot();
    assert.equal(saves, 1);
    assert.equal(flow.retryAllowed, true);
    assert.deepEqual(calls.map(call => call.path), ['/api/book-photo/save', '/api/book-photo/saves/' + id]);
    await flow.retrySave();
    assert.deepEqual(calls.map(call => call.path), ['/api/book-photo/save', '/api/book-photo/saves/' + id, '/api/book-photo/saves/' + id, '/api/book-photo/save']);
    const posts = calls.filter(call => call.path.endsWith('/save'));
    assert.equal(posts[0].options.headers['Idempotency-Key'], id);
    assert.equal(posts[1].options.headers['Idempotency-Key'], id);
    assert.equal(posts[0].options.body.get('payload'), posts[1].options.body.get('payload'));
    assert.deepEqual(events, ['close', 'load', ['view', 42]]);
});

test('a successful receipt after a timed-out POST opens the saved book and never retries POST', async () => {
    let posts = 0;
    const { flow, events } = harness(async path => {
        if (path.endsWith('/save')) { posts++; throw new TypeError('timeout'); }
        return json({ item_id: 7 });
    });
    const id = '12345678-1234-4234-8234-123456789012';
    flow.snapshot = { id, server: flow.server, json: '{}', file: null }; pendingState(flow,{ id, server: flow.server });
    await flow.sendSnapshot();
    assert.equal(posts, 1);
    assert.equal(flow.pending, null);
    assert.deepEqual(events, ['close', 'load', ['view', 7]]);
});

test('a deleted receipt never permits retry or resurrects a book', async () => {
    const { flow } = harness(async () => json({ detail: { code: 'item_deleted' } }, 410));
    flow.snapshot = { id: '12345678-1234-4234-8234-123456789012', server: flow.server, json: '{}', file: null };
    pendingState(flow,{ id: flow.snapshot.id, server: flow.server });
    await flow.reconcile();
    assert.equal(flow.retryAllowed, false);
    assert.equal(flow.pending, null);
    assert.equal(flow.snapshot, null);
});

test('idempotency conflict never treats another reviewed snapshot as a successful save', async () => {
    let calls = 0;
    const { flow, events } = harness(async path => {
        calls++;
        return path.endsWith('/save') ? json({ detail: { code: 'idempotency_conflict', message: 'Different body' } }, 409) : json({ item_id: 99 });
    });
    const id = '12345678-1234-4234-8234-123456789012';
    flow.snapshot = { id, server: flow.server, json: '{}', file: null }; flow.pending = { id, server: flow.server };
    await flow.sendSnapshot();
    assert.equal(calls, 1);
    assert.equal(flow.retryAllowed, false);
    await flow.reconcile();
    assert.equal(flow.retryAllowed, false);
    assert.deepEqual(events, []);
});

test('Android Java nativePromise bridge works without an npm plugin proxy', async t => {
    const previousConfig = globalThis.MEDIA_CATALOG_CLIENT;
    const previousCapacitor = globalThis.Capacitor;
    t.after(() => { globalThis.MEDIA_CATALOG_CLIENT = previousConfig; globalThis.Capacitor = previousCapacitor; });
    const calls = [];
    globalThis.MEDIA_CATALOG_CLIENT = { platform: 'android' };
    globalThis.Capacitor = {
        nativePromise: async (plugin, method, options) => {
            calls.push({ plugin, method, options });
            return method === 'getPhoto' ? { base64: 'cGhvdG8=', format: 'jpeg', width: 20, height: 30 }
                : { engine: 'mlkit-latin-bundled', text: 'Cím: Az őz\nSzerző: Szabó Magda', barcodes: [] };
        }
    };
    const { flow } = harness(async () => json({}));
    await flow.takePhoto('camera');
    assert.deepEqual(calls, [
        { plugin: 'PhotoInput', method: 'getPhoto', options: { source: 'camera' } },
        { plugin: 'PhotoInput', method: 'recognize', options: { base64: 'cGhvdG8=' } }
    ]);
    assert.equal(flow.draft.title, 'Az őz');
    assert.equal(flow.draft.authors, 'Szabó Magda');
    flow.close();
});

test('every native PhotoInput error has a specific Hungarian recovery message', () => {
    const { flow } = harness(async () => json({}));
    const codes = {
        INVALID_SOURCE: /Kamera/, INVALID_IMAGE: /nem olvasható/, IMAGE_TOO_LARGE: /túl nagy/,
        PHOTO_BUSY: /még dolgozik/, PHOTO_INTERRUPTED: /megszakadt/, PHOTO_CANCELLED: /megszakítottad/,
        PHOTO_PERMISSION_DENIED: /engedély/, PHOTO_UNAVAILABLE: /Nem található/, PHOTO_ERROR: /nem készíthető elő/,
        RECOGNITION_TIMEOUT: /időkorlátja/, RECOGNITION_FAILED: /felismerés nem sikerült/
    };
    for (const [code, expected] of Object.entries(codes)) assert.match(flow.photoError({ code }), expected, code);
    assert.equal(flow.photoError({ code: 'PHOTO_CANCELLED' }), flow.photoError({ code: 'cancelled' }));
});

test('choosing a different cover releases the original photo and invalidates prior visual evidence', async () => {
    const { flow } = harness(async () => json({}));
    await flow.acceptPhoto(new Blob(['original'], { type: 'image/jpeg' }), null);
    const original = flow.coverPhoto;
    await flow.acceptPhoto(new Blob(['new'], { type: 'image/jpeg' }), null);
    const changed = flow.analysisPhoto;
    assert.equal(flow.coverPhoto, original, 'additional photo must not replace the cover automatically');
    const reviewed = { checked: true };
    flow.container = { querySelector: () => reviewed };
    flow.matches = new Map([[0, { state: 'strong', method: 'orb-ransac-appearance-v1' }]]);
    flow.selectedMatch = flow.matches.get(0);
    await flow.action('use-cover');
    assert.equal(flow.coverPhoto, changed);
    assert.equal(flow.matches.size, 0);
    assert.equal(flow.selectedMatch, null);
    assert.equal(flow.urls.has(original.url), false);
    assert.equal(flow.urls.has(changed.url), true);
    assert.equal(reviewed.checked, false);
    flow.container = null;
    flow.close();
});

const receiptId = '12345678-1234-4234-8234-123456789012';
const receiptBook = { id: 7, type_metadata: { photo_save_receipt: receiptId } };

function receiptHarness(fetch) {
    class Client extends EventTarget {
        state = 'ready'; generation = 1; base = 'https://catalog.test';
        fetch = fetch;
    }
    const client = new Client();
    const content = { innerHTML: '' };
    const container = { innerHTML: '', querySelector: () => content, classList: { remove() {} } };
    let pane;
    const app = { hideForm: () => { pane.close(); container.innerHTML = ''; content.innerHTML = ''; }, openModalContainer: () => container };
    pane = new CatalogPhotoReceipt(app, client);
    return { pane, app, client, container, content };
}

test('persisted photo receipt separates reviewed fields, observations, source and edition decision, and escapes all content', () => {
    const attack = '<img src=x onerror="alert(1)">';
    const html = receiptHTML({ item: { title: 'Javított cím', isbn: '9789634157939', publisher: attack }, provenance: {
        recognition: { engine: 'mlkit-latin-bundled', raw_text: 'Árvíztűrő tükörfúrógép\n' + attack, isbns: [attack] },
        source_result: { title: 'Forrás címe', authors: [attack], source: attack, source_id: attack, publication_year: 2019,
            source_urls: ['javascript:alert(1)', 'https://source.test/?caption=" onerror="alert(1)'] },
        visual_match: { state: 'possible', note: attack }, edition_status: 'unverified'
    } });
    for (const label of ['Mentéskor jóváhagyott könyvadatok', 'Fotóról felismert megfigyelések', 'Kiválasztott forrástalálat', 'Borító és kiadás ellenőrzése', 'Javított cím', 'Forrás címe', 'Árvíztűrő tükörfúrógép', 'Lehetséges borítóhasonlóság', 'pontos kiadás a mentéskor ellenőrizetlen']) assert.ok(html.includes(label), label);
    assert.ok(!html.includes(attack));
    assert.ok(!html.includes('<img'));
    assert.ok(html.includes('&lt;img'));
    assert.ok(!html.includes('href="javascript:'));
    assert.ok(html.includes('rel="noopener noreferrer"'));
    assert.ok(html.includes('caption=%22'));
    assert.match(receiptHTML({ provenance: { edition_status: 'user_confirmed', recognition: { engine: 'manual' } } }), /felhasználó.*külön ellenőrzöttnek/);
});

test('stored photo receipt ID is hidden from book metadata and only the human provenance control is shown', () => {
    const fs = require('node:fs');
    const vm = require('node:vm');
    const context = vm.createContext({ window: {ItemDetails: require('../static/item-details.js')},
        layoutManager: {getCurrentLayout: () => 'detailed-v1'}, URL });
    vm.runInContext(fs.readFileSync(require('node:path').join(__dirname, '../static/app.js'), 'utf8') + '\nglobalThis.app = Object.create(App.prototype);', context);
    const html = context.app.renderTypeMetadataDetails('book', { photo_save_receipt: receiptId, custom_note: 'Visible note' }) + context.app.renderPhotoReceiptControl(receiptBook);
    assert.ok(!html.includes(receiptId));
    assert.ok(!html.includes('Photo Save Receipt'));
    assert.ok(html.includes('Visible note'));
    assert.ok(html.includes('Fotós felvitel eredete'));
    assert.ok(html.includes('app.showPhotoSaveReceipt(7)'));
    assert.equal(context.app.renderPhotoReceiptControl({ id: 7, type_metadata: { photo_save_receipt: '../untrusted' } }), '');
});

test('provenance pane reads the persisted receipt through authenticated selected-server transport and checks the target book', async () => {
    const calls = [];
    const { pane, content } = receiptHarness(async (path, options) => {
        calls.push({ path, options });
        return json({ item_id: 7, item: { title: 'Mentett cím' }, provenance: { recognition: { raw_text: 'Megfigyelés' } } });
    });
    await pane.open(receiptBook);
    assert.equal(calls[0].path, '/api/book-photo/saves/' + receiptId);
    assert.equal(calls[0].options.background, true);
    assert.equal(calls[0].options.timeout, 15000);
    assert.ok(content.innerHTML.includes('Megfigyelés'));
    const mismatch = receiptHarness(async () => json({ item_id: 8, item: { title: 'Another book' }, provenance: {} }));
    await mismatch.pane.open(receiptBook);
    assert.match(mismatch.content.innerHTML, /nem tölthető be/);
    assert.ok(!mismatch.content.innerHTML.includes('Another book'));
});

test('receipt failures distinguish forbidden, missing, deleted and interrupted requests', async () => {
    for (const [status, expected] of [[403, /Nincs jogosultságod/], [404, /nem található ezen a szerveren/], [410, /könyvet törölték/], [500, /nem tölthető be/]]) {
        const { pane, content } = receiptHarness(async () => json({}, status));
        await pane.open(receiptBook);
        assert.match(content.innerHTML, expected);
    }
    const { pane, content } = receiptHarness(async () => { throw new TypeError('transport failure'); });
    await pane.open(receiptBook);
    assert.match(content.innerHTML, /nem tölthető be/);
    assert.doesNotMatch(content.innerHTML, /nem található/);
});

test('closing a provenance pane or changing selected-server generation aborts the request and discards late private data', async () => {
    for (const changeServer of [false, true]) {
        let finish, signal;
        const { pane, client, content, container } = receiptHarness((_path, options) => {
            signal = options.signal;
            return new Promise(resolve => { finish = resolve; });
        });
        const request = pane.open(receiptBook);
        if (changeServer) {
            client.generation++; client.base = 'https://other.test'; client.dispatchEvent(new Event('statechange'));
        } else pane.close();
        assert.equal(signal.aborted, true);
        assert.equal(container.innerHTML, '');
        finish(json({ item_id: 7, item: { title: 'Private old book' }, provenance: { recognition: { raw_text: 'Private old observations' } } }));
        await request;
        assert.equal(pane.active, false);
        assert.equal(content.innerHTML, '');
    }
});
