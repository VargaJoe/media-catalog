const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');
const { CatalogClient } = require('../static/catalog-client.js');

const source = fs.readFileSync(path.join(__dirname, '../static/app.js'), 'utf8');
const payload = '\"><img src=x onerror="globalThis.injected=true"><textarea>unsafe & text';

function fixture() {
    const elements = new Map();
    const element = id => {
        if (!elements.has(id)) elements.set(id, { innerHTML: '', textContent: '', hidden: true, dataset: {}, focus() {}, classList: { add() {}, remove() {}, contains() { return false; } } });
        return elements.get(id);
    };
    const catalogClient = { state: 'ready', generation: 1, prepareUpload() {}, mediaPath: CatalogClient.prototype.mediaPath };
    const storage = new Map();
    const context = vm.createContext({
        URL, TextEncoder, console, catalogClient, AbortController, crypto: require('node:crypto').webcrypto,
        window: { ItemRows: require('../static/item-rows.js'), ItemDetails: require('../static/item-details.js'), CoverViewer: require('../static/cover-viewer.js'), crypto: require('node:crypto').webcrypto, catalogClient, localStorage: {getItem(key) {return storage.get(key) || null;},setItem(key,value) {storage.set(key,value);},removeItem(key) {storage.delete(key);}}, CatalogView: require('../static/catalog-view.js'), location: { hash: '#home', origin: 'http://fixture.test' }, history: { pushState() {} } },
        document: { body: {classList: {remove() {}}}, addEventListener() {}, removeEventListener() {}, getElementById: element, querySelectorAll: () => [], querySelector: () => null },
        layoutManager: { getCurrentLayout: () => 'detailed-v1', getAvailableLayouts: () => ({'detailed-v1':{quickView:[['Alapadatok','publisher'],'type','links']}}) },
        FormData: class { constructor() {this.entries=[];} append(name,value) {this.entries.push([name,value]);} },
        XMLHttpRequest: class {
            constructor() {
                context.lastUpload = this;
                this.handlers = {};
                this.upload = { addEventListener() {} };
            }
            addEventListener(name, callback) { this.handlers[name] = callback; }
            send(form) {this.form=form;}
        },
    });
    vm.runInContext(`${fs.readFileSync(path.join(__dirname, '../static/catalog-identity.js'),'utf8')}\n${source}\n${fs.readFileSync(path.join(__dirname, '../static/whole-app.js'),'utf8')}\nglobalThis.app = Object.create(App.prototype);`, context);
    Object.assign(context.app, { currentPage: 'import', books: [], people: [], currentMediaTypeFilter: 'all', pendingAuthors: [], pendingAuthorsForEdit: [] });
    return { app: context.app, context, element, catalogClient };
}

function assertEscaped(html) {
    assert.ok(!html.includes(payload), 'untrusted markup must not survive rendering');
    assert.ok(!html.includes('<img src=x'), 'injected image must not become an HTML element');
    assert.ok(html.includes('&lt;img src=x'), 'untrusted content is still displayed as text');
}

test('imported book text is escaped in lists, details, and edit forms', () => {
    const { app, element } = fixture();
    const book = Object.fromEntries([...source.matchAll(/\b(?:book|itemData)\.(\w+)/g)].map(match => [match[1], payload]));
    Object.assign(book, { id: 7, media_type: 'book', covers: '[]', type_metadata: {} });
    app.books = [book];
    app.displayBooks();
    assertEscaped(element('books-list').innerHTML);
    for (const method of ['renderBookDetail', 'renderDetailPanel', 'renderEditBookFormPanel', 'renderEditBookForm']) {
        assertEscaped(app[method](book));
    }
    for (const method of ['getDetailsTabContent', 'getSeriesInfoTabContent', 'getProductionTabContent', 'getGameDetailsTabContent', 'getMusicDetailsTabContent', 'getBoardGameDetailsTabContent', 'getPersonalTabContent', 'getPlotNotesTabContent']) {
        assertEscaped(app[method](book));
    }
    assertEscaped(app.getMainTabContent('book', book));
});

test('people names and contributor dropdowns preserve text without creating markup', () => {
    const { app, element } = fixture();
    app.people = [{ id: 5, name: payload }];
    app.displayPeople();
    assertEscaped(element('people-list').innerHTML);
    app.showEditPersonForm(5);
    assertEscaped(element('person-form-container').innerHTML);
    app.displayBookAuthorsForNewBook();
    assertEscaped(element('add-book-authors-section').innerHTML);
    app.pendingAuthorsForEdit = [5];
    app.displayBookAuthorsEditable(7, []);
    assertEscaped(element('edit-book-authors-section').innerHTML);
});

test('physical volumes show friendly part, set ISBN and safe source covers without raw evidence', () => {
    const { app } = fixture();
    const privatePath = 'C:\\private-fixture\\catalog-evidence.json';
    const physicalVolume = {
        part_number: 1, part_count: 2, set_isbn: '978-0-00-000000-2',
        source_set_isbn: 'unused fallback', source_origin_id: 'fixture-origin-never-shown',
        source_cover_paths: ['covers/source-set.jpg', 'covers/source-set.jpg', 'covers/second cover.png',
            '../private-fixture', 'covers/../private-fixture', 'covers\\private-fixture',
            privatePath, '/media/covers/absolute.jpg', 'https://example.test/private.jpg',
            'javascript:alert(1)', 'covers/line\nbreak.png'],
        machine_evidence: { path: privatePath }, http_evidence: { path: '/private-fixture/source.html' },
        source_notes: 'PRIVATE-EVIDENCE-NOTES'
    };
    const book = { id: 7, title: 'Synthetic volume', media_type: 'book', covers: '[]',
        type_metadata: {physical_volume: JSON.stringify(physicalVolume), edition: 'Synthetic edition'} };
    const html = app.renderDetailPanel(book);
    assert.match(html, /Fizikai kötet:<\/strong> 1\/2/);
    assert.match(html, /Készlet ISBN:<\/strong> 978-0-00-000000-2/);
    assert.match(html, /Kiadás:<\/strong> Synthetic edition/);
    assert.equal((html.match(/data-catalog-media="covers\/source-set.jpg"/g) || []).length, 1);
    assert.match(html, /data-catalog-media="covers\/second cover.png"/);
    assert.match(html, /Az eredeti készlet borítói/);
    for (const hidden of ['physical_volume', 'source_origin_id', 'fixture-origin-never-shown',
        'machine_evidence', 'http_evidence', 'private-fixture', 'PRIVATE-EVIDENCE-NOTES',
        'https://example.test', 'javascript:', 'unused fallback']) assert.ok(!html.includes(hidden), hidden);
    assert.ok(!html.includes(JSON.stringify(physicalVolume)));
});

test('physical-volume allowlisted text and catalog cover attributes are escaped', () => {
    const { app } = fixture();
    const cover = `covers/${payload}.png`;
    const volume = {part_number: 2, part_count: 2, source_set_isbn: payload,
        source_cover_paths: [cover], machine_evidence: {path: 'private-never-shown'}};
    const html = app.renderTypeMetadataDetails('book', {physical_volume: JSON.stringify(volume)});
    assert.match(html, /Fizikai kötet:<\/strong> 2\/2/);
    assert.match(html, /Készlet ISBN:/);
    assertEscaped(html);
    assert.ok(html.includes(`data-catalog-media="${app.escapeHtml(cover)}"`));
    assert.ok(!html.includes('private-never-shown'));
    assert.ok(!html.includes('src="javascript:'));
});

test('malformed physical-volume metadata never falls back to a raw JSON or evidence dump', () => {
    const { app } = fixture();
    for (const value of ['private-evidence-path invalid JSON', '{"part_number":',
        {part_number: payload, part_count: 2}, {part_number: 3, part_count: 2},
        {part_number: 0, part_count: 2}, {part_number: 1, part_count: 1},
        {part_number: 1, part_count: '2'}, [], null]) {
        assert.equal(app.renderTypeMetadataDetails('book', {physical_volume: value}), '');
    }
});

test('external covers and links accept only HTTP(S) and escape URL attributes', () => {
    const { app } = fixture();
    for (const url of ['javascript:alert(1)', 'data:image/svg+xml,<svg/>', '//example.test/cover', 'file:///C:/cover', 'https://', 'https://user:secret@example.test/']) {
        assert.equal(app.safeExternalUrl(url), '');
        assert.ok(!app.renderBookSearchResults([{ title: 'Book', cover_url: url }]).includes('<img'));
        assert.equal(app.renderLinksDetails([url]), '');
    }
    const url = 'https://example.test/cover?caption=" onerror="alert(1)&x=1';
    const html = app.renderBookSearchResults([{ title: payload, publication_year: payload, cover_url: url }]);
    assertEscaped(html);
    assert.ok(!html.includes('src="https://example.test/cover?caption="'));
    assert.ok(html.includes('referrerpolicy="no-referrer"'));
    assert.match(app.renderLinksDetails([url]), /target="_blank" rel="noopener noreferrer"/);
    const modal = { innerHTML: '' };
    app.openModalContainer = () => modal;
    app.editSearchSnapshot = {};
    app.showEditBookApplyDialog({ title: payload, cover_url: 'javascript:alert(1)' });
    assertEscaped(modal.innerHTML);
    assert.ok(!modal.innerHTML.includes('src="javascript:'));
});

test('catalog cover attributes and inline numeric IDs cannot inject handlers', () => {
    const { app, element } = fixture();
    const cover = `media/covers/${payload}.png`;
    const book = { id: '1);globalThis.injected=true;//', title: payload, covers: JSON.stringify([cover]) };
    app.books = [book];
    app.displayBooks();
    const html = element('books-list').innerHTML;
    assertEscaped(html);
    assert.ok(!html.includes('1);globalThis.injected=true;'));
    assert.ok(html.includes('onclick="app.viewBook(NaN)"'));
    assertEscaped(app.renderCurrentCovers(book));
});

test('HTTP LAN import uses cryptographic UUID fallback when randomUUID is unavailable', async () => {
    const {app,context}=fixture();let calls=0;
    context.window.crypto={getRandomValues(bytes){calls++;return require('node:crypto').webcrypto.getRandomValues(bytes);}};
    app.clz={file:{name:'fixture.xml',size:1},generation:1,preview:{new_count:1},stage:'preview'};
    await app.startImport();
    assert.ok(context.lastUpload,'HTTP import still reaches the existing upload path');
    const pending=JSON.parse(context.window.localStorage.getItem('media-catalog.pending-import.v1'));
    assert.equal(calls,1);
    assert.match(pending.id,/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
});

test('missing cryptographic entropy blocks import before storage or upload', async () => {
    const {app,context}=fixture();context.window.crypto={};
    app.clz={file:{name:'fixture.xml',size:1},generation:1,preview:{new_count:1},stage:'preview'};
    await app.startImport();
    assert.equal(context.lastUpload,undefined);
    assert.equal(context.window.localStorage.getItem('media-catalog.pending-import.v1'),null);
    assert.equal(app.clz.busy,false);
});

test('import response rows, warnings and errors are escaped before insertion', async () => {
    for (const response of [{ imported_count: 1, rows: [{title:payload,status:'partial',message:payload}], warnings: [payload] }, { detail: payload }]) {
        const { app, context, element } = fixture();
        app.clz = { file: {name:'fixture.xml', size:1}, generation:1, preview:{new_count:1},stage:'preview' };
        app.loadBooks = () => {};
        await app.startImport();
        context.lastUpload.status = response.detail ? 400 : 200;
        context.lastUpload.responseText = JSON.stringify(response);
        await context.lastUpload.handlers.load();
        assertEscaped(element('import-status').innerHTML);
        assertEscaped(app.renderImport());
    }
});

test('cancelled write preserves uncertainty after reconnect and prevents a blind repeat', async () => {
    const { app, context, element, catalogClient } = fixture();
    app.clz = { file: {name:'fixture.xml',size:1}, generation:1, preview:{new_count:1},stage:'preview' };
    await app.startImport();
    assert.equal(app.importInProgress, true);
    catalogClient.state = 'connecting';
    context.lastUpload.handlers.abort();
    catalogClient.state = 'ready';
    app.refreshImport();
    assert.equal(app.importInProgress, false);
    assert.equal(app.clz.stage, 'uncertain');
    assert.match(app.renderImport(), /Néhány tétel már mentve lehet/);
    assert.match(app.renderImport(), /disabled/);
    assert.match(element('import-status').innerHTML, /Ellenőrizd a katalógust/);
    const upload = context.lastUpload;
    await app.startImport();
    assert.equal(context.lastUpload, upload, 'uncertain result must not repeat the write');
});

test('CLZ pending ownership survives a new local port and cannot be silently cleared from another catalog', async () => {
    const {app,context,catalogClient}=fixture();
    const first='local:windows:'+'a'.repeat(64),other='local:windows:'+'b'.repeat(64);
    Object.assign(catalogClient,{mode:'local',base:'http://127.0.0.1:42111',catalogIdentity:first,catalogLabel:'First catalog'});
    app.chooseImportFile({name:'fixture.xml',size:20});app.clz.stage='preview';app.clz.preview={new_count:1,rows:[]};
    await app.startImport();const upload=context.lastUpload;upload.handlers.timeout();
    const key='media-catalog.pending-import.v1';
    const saved=context.window.localStorage.getItem(key);
    const marker=JSON.parse(saved);
    assert.equal(marker.catalog,first);assert.equal(marker.server,'First catalog');
    assert.match(marker.id,/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    catalogClient.base='http://127.0.0.1:43112';catalogClient.generation++;app.clz=null;
    assert.equal(app.importModel().stage,'uncertain');
    await app.startImport();assert.equal(context.lastUpload,upload,'a restart cannot replay confirmation');
    catalogClient.catalogIdentity=other;app.clz=null;app.importModel();context.window.confirm=()=>false;
    assert.equal(await app.cancelImportPreview(),false);
    assert.equal(context.window.localStorage.getItem(key),saved);
    catalogClient.catalogIdentity=first;app.clz=null;app.importModel();
    assert.equal(await app.cancelImportPreview(),true);
    assert.equal(context.window.localStorage.getItem(key),null);
});

test('CLZ confirmation reserves its busy state while durable metadata is pending', async () => {
    const {app,context}=fixture();
    let release,entered,uploads=0;
    const gate=new Promise(resolve=>{release=resolve;}),writing=new Promise(resolve=>{entered=resolve;});
    const persist=context.window.localStorage.setItem;
    context.window.localStorage.setItem=async(key,value)=>{entered();await gate;persist(key,value);};
    const Base=context.XMLHttpRequest;
    context.XMLHttpRequest=class extends Base {constructor(){super();uploads++;}};
    app.chooseImportFile({name:'fixture.xml',size:20});app.clz.stage='preview';app.clz.preview={new_count:1,rows:[]};
    const first=app.startImport();await writing;
    assert.equal(app.clz.busy,true);assert.equal(uploads,0);
    await app.startImport();release();await first;
    assert.equal(uploads,1);
});

test('CLZ acknowledgement retains its exact legacy marker when another-key native response refreshes a newer import', async () => {
    const {app,context}=fixture(),identity=context.window.CatalogIdentity;
    const imported='media-catalog.pending-import.v1',photo='media-catalog.photo-save.v1';
    const raw=' {"server":"https://catalog.test"} \n';
    const newer=JSON.stringify({server:'https://catalog.test',id:'22345678-1234-4234-8234-123456789012'});
    let disk={[imported]:raw};const calls=[];
    await identity.configureStorage({load_operation_markers:async()=>({...disk}),save_operation_marker:async(key,value,expected)=>{
        calls.push({key,value,expected});assert.equal(disk[key]||null,expected);
        if(value===null)delete disk[key];else disk[key]=value;return {...disk};
    }});
    const state=app.importModel();assert.equal(state.stage,'uncertain');assert.equal(state.pendingSerialized,raw);
    disk[imported]=newer;
    await identity.storage().setItem(photo,JSON.stringify({server:'https://catalog.test',id:'12345678-1234-4234-8234-123456789012'}));
    context.window.confirm=()=>true;
    assert.equal(await app.cancelImportPreview(),false);
    assert.equal(app.clz,state);assert.equal(state.stage,'uncertain');assert.equal(state.pendingSerialized,raw);
    assert.equal(disk[imported],newer);assert.match(state.error,/nem törölhető/);
    assert.deepEqual(calls.map(call=>call.key),[photo]);
});

test('a delayed CLZ success cannot clear a newer import learned through a photo metadata response', async () => {
    const {app,context}=fixture(),identity=context.window.CatalogIdentity;
    const imported='media-catalog.pending-import.v1',photo='media-catalog.photo-save.v1';
    let disk={};const calls=[];
    await identity.configureStorage({load_operation_markers:async()=>({...disk}),save_operation_marker:async(key,value,expected)=>{
        calls.push({key,value,expected});assert.equal(disk[key]||null,expected);
        if(value===null)delete disk[key];else disk[key]=value;return {...disk};
    }});
    app.chooseImportFile({name:'first.xml',size:20});app.clz.stage='preview';app.clz.preview={new_count:1,rows:[]};
    await app.startImport();const response=context.lastUpload,state=app.clz,first=state.pendingSerialized;
    const newer=JSON.stringify({...JSON.parse(first),id:'22345678-1234-4234-8234-123456789012'});
    disk[imported]=newer;
    await identity.storage().setItem(photo,JSON.stringify({server:'https://catalog.test',id:'12345678-1234-4234-8234-123456789012'}));
    response.status=200;response.responseText=JSON.stringify({imported_count:1,rows:[]});await response.handlers.load();
    assert.equal(disk[imported],newer);assert.equal(identity.storage().getItem(imported),newer);
    assert.equal(state.pendingSerialized,first);assert.match(state.error,/nem törölhető/);
    assert.deepEqual(calls.map(call=>call.key),[imported,photo]);
});

test('CLZ browser acknowledgement removes the exact captured whitespace-preserving legacy value', async () => {
    const {app,context}=fixture(),key='media-catalog.pending-import.v1',raw=' {"server":"http://fixture.test"} \n';
    context.window.localStorage.setItem(key,raw);const state=app.importModel();
    assert.equal(state.pendingSerialized,raw);assert.equal(await app.cancelImportPreview(),true);
    assert.equal(context.window.localStorage.getItem(key),null);
});

test('acknowledging a retained uncertain CLZ flow after a server change releases its old state', async () => {
    const {app,context,catalogClient}=fixture(),key='media-catalog.pending-import.v1';
    app.chooseImportFile({name:'first.xml',size:20});app.clz.stage='preview';app.clz.preview={new_count:1,rows:[]};
    await app.startImport();context.lastUpload.handlers.timeout();const old=app.clz;
    catalogClient.generation++;catalogClient.base='https://other.test';context.window.confirm=()=>true;
    assert.equal(await app.cancelImportPreview(),true);
    assert.equal(context.window.localStorage.getItem(key),null);assert.notEqual(app.clz,old);
    assert.equal(app.importModel().stage,'file');assert.equal(app.clz.generation,catalogClient.generation);
});

test('an old CLZ response cannot clear the upload handle of a newly acknowledged operation', async () => {
    const {app,context,catalogClient}=fixture();
    app.chooseImportFile({name:'first.xml',size:20});app.clz.stage='preview';app.clz.preview={new_count:1,rows:[]};
    await app.startImport();const old=context.lastUpload;
    const firstId=JSON.parse(context.window.localStorage.getItem('media-catalog.pending-import.v1')).id;
    catalogClient.generation++;catalogClient.base='https://other.test';app.clz=null;app.importModel();context.window.confirm=()=>true;
    await app.cancelImportPreview();
    app.chooseImportFile({name:'second.xml',size:20});app.clz.stage='preview';app.clz.preview={new_count:1,rows:[]};
    await app.startImport();const current=context.lastUpload;
    assert.notEqual(JSON.parse(context.window.localStorage.getItem('media-catalog.pending-import.v1')).id,firstId);
    old.status=200;old.responseText=JSON.stringify({imported_count:1,rows:[]});await old.handlers.load();
    assert.equal(app.clzUpload,current);assert.equal(app.importInProgress,true);assert.equal(app.clz.busy,true);
});

test('hash navigation while disconnected does not render controls or load catalog data', async () => {
    const { app, element, catalogClient } = fixture();
    let loads = 0;
    app.loadBooks = app.loadPeopleOnly = app.loadPeople = async () => { loads++; };
    element('app').innerHTML = 'Connection screen';
    for (const state of ['disconnected', 'offline', 'connecting', 'unauthorized']) {
        catalogClient.state = state;
        for (const page of ['home', 'library', 'people', 'import']) await app.render(page);
    }
    assert.equal(loads, 0);
    assert.equal(element('app').innerHTML, 'Connection screen');
    catalogClient.state = 'ready';
    app.loadBooks = async () => { catalogClient.state = 'offline'; };
    app.selectedBook = { id: 1 };
    app.renderLibrary = () => '';
    app.loadBookAuthors = async () => { loads++; };
    await app.render('library');
    assert.equal(loads, 0, 'a disconnect during the shelf request stops the next catalog request');
});

test('portable CLZ selection sends identical attachments for preview and confirmed import', async () => {
    const { app, context } = fixture();
    const xml={name:'export.xml',size:20}, cover={name:'cover.png',size:3,webkitRelativePath:'export/covers/cover.png'};
    app.chooseImportFile(xml);
    app.chooseImportCovers([cover]);
    assert.equal(app.clz.coverMode,'selected');
    assert.equal(app.clz.file,xml);
    await app.startImportPreview();
    assert.deepEqual(Array.from(context.lastUpload.form.entries, ([name,value]) => [name,value]), [
        ['file',xml],['cover_paths','["export/covers/cover.png"]'],['covers',cover]
    ]);
    context.lastUpload.status=200;
    context.lastUpload.responseText=JSON.stringify({new_count:1,rows:[],cover_selection:{selected_count:1,matched_count:1}});
    context.lastUpload.handlers.load();
    assert.ok(app.clz.preview);
    await app.startImport();
    assert.deepEqual(Array.from(context.lastUpload.form.entries, ([name,value]) => [name,value]), [
        ['file',xml],['cover_paths','["export/covers/cover.png"]'],['covers',cover]
    ]);
});

test('changing selected covers invalidates preview and cancelling releases selected files', async () => {
    const { app, context, element } = fixture();
    app.chooseImportFile({name:'fixture.xml',size:20});
    app.clz.preview={new_count:1,rows:[]};app.clz.stage='preview';
    app.chooseImportCovers([{name:'cover.png',size:1}]);
    assert.equal(app.clz.preview,null);
    await app.startImport();
    assert.equal(context.lastUpload,undefined);
    await app.cancelImportPreview();
    assert.equal(app.clz.file,null);
    assert.equal(app.clz.covers.length,0);
    assert.equal(element('import-covers').value,'');
    assert.equal(element('import-cover-folder').value,'');
});

test('CLZ supports Android multiple-file basenames and explicit empty selection', async () => {
    const { app, context } = fixture();
    app.chooseImportFile({name:'fixture.xml',size:20});
    app.chooseImportCovers([{name:'front.png',size:1},{name:'back.jpg',size:2}]);
    await app.startImportPreview();
    assert.equal(context.lastUpload.form.entries[1][1],'["front.png","back.jpg"]');
    app.clz.busy=false;
    app.chooseImportCovers([]);
    await app.startImportPreview();
    assert.deepEqual(Array.from(context.lastUpload.form.entries, entry=>entry[0]),['file','cover_paths']);
    assert.equal(context.lastUpload.form.entries[1][1],'[]');
});

test('cancelling staged preview reserves its selection and ignores a newer catalogue', async () => {
    const { app, context, element, catalogClient } = fixture();
    const first={name:'first.xml',size:20};
    app.chooseImportFile(first);
    const state=app.clz;
    state.preview={new_count:1,rows:[]};state.stage='preview';state.stagedUpload={id:'generated-ticket'};
    let release;
    context.window.CatalogCoverUpload={release:()=>new Promise(resolve=>release=resolve)};
    const cancelling=app.cancelImportPreview();
    assert.equal(state.busy,true);
    app.chooseImportFile({name:'blocked.xml',size:20});
    await app.startImport();
    assert.equal(app.clz,state);assert.equal(app.clz.file,first);assert.equal(context.lastUpload,undefined);
    catalogClient.generation++;
    const newer={file:{name:'newer.xml',size:20},generation:catalogClient.generation,busy:false};
    app.clz=newer;element('import-file').value='newer.xml';
    release();assert.equal(await cancelling,false);
    assert.equal(app.clz,newer);assert.equal(element('import-file').value,'newer.xml');
    assert.equal(state.busy,false);
});

test('CLZ legacy server-path mode and client upload limits remain available', async () => {
    const { app, context } = fixture();
    app.chooseImportFile({name:'fixture.xml',size:20});
    await app.startImportPreview();
    assert.deepEqual(Array.from(context.lastUpload.form.entries, entry=>entry[0]),['file']);
    app.clz.busy=false;
    app.chooseImportCovers([{name:'huge.png',size:10*1024*1024+1}]);
    context.lastUpload=undefined;
    await app.startImportPreview();
    assert.equal(context.lastUpload,undefined);
    assert.match(app.clz.error,/10 MiB/);
});

test('Android local CLZ preview and confirmation use private catalog fetch with selected images', async () => {
    const {app,context,catalogClient}=fixture();
    context.window.catalogLifecycle={bridge:{android:true}};catalogClient.mode='local';catalogClient.catalogIdentity='local:android:12345678-1234-4234-8234-123456789012';
    catalogClient.prepareUpload=()=>{throw new Error('Direct network upload must not run');};
    const calls=[];
    catalogClient.fetch=async(path,options)=>{
        calls.push({path,options});
        return {status:200,text:async()=>JSON.stringify(path.endsWith('/preview')?{new_count:1,rows:[],cover_selection:{selected_count:1}}:{imported_count:1,rows:[],cover_selection:{selected_count:1}})};
    };
    app.chooseImportFile({name:'fixture.xml',size:20});
    const cover={name:'front.png',size:3};app.chooseImportCovers([cover]);
    await app.startImportPreview();
    assert.equal(context.lastUpload,undefined);
    assert.equal(app.clz.stage,'preview');
    assert.equal(app.clz.preview.new_count,1);
    await app.startImport();
    assert.deepEqual(calls.map(call=>call.path),['/api/import-clz/preview','/api/import-clz']);
    for(const {options} of calls){
        assert.equal(options.method,'POST');assert.equal(options.timeout,300000);assert.ok(options.signal instanceof AbortSignal);
        assert.equal(options.body.entries[1][1],'["front.png"]');assert.equal(options.body.entries[2][1],cover);
    }
    assert.equal(app.clz.stage,'result');assert.equal(app.clz.result.imported_count,1);
    assert.equal(app.importInProgress,false);
});

test('interrupted Android local confirmation retains uncertainty and prevents a repeat', async () => {
    const {app,context,catalogClient}=fixture();
    context.window.catalogLifecycle={bridge:{android:true}};catalogClient.mode='local';catalogClient.catalogIdentity='local:android:12345678-1234-4234-8234-123456789012';
    app.chooseImportFile({name:'fixture.xml',size:20});app.clz.stage='preview';app.clz.preview={new_count:1,rows:[]};
    let calls=0;
    catalogClient.fetch=async(path,options)=>{calls++;return new Promise((resolve,reject)=>options.signal.addEventListener('abort',()=>reject(new DOMException('Aborted','AbortError'))));};
    const saving=app.startImport();
    await Promise.resolve();
    assert.equal(app.clz.stage,'saving');assert.equal(app.importInProgress,true);
    app.clzUpload.abort();await saving;
    assert.equal(app.clz.stage,'uncertain');assert.equal(app.importInProgress,false);
    assert.match(app.clz.error,/Néhány tétel már mentve lehet/);
    await app.startImport();assert.equal(calls,1);
    assert.equal(app.clz.preview,null);
});

test('an older remote server cannot silently ignore selected covers or enable confirmation', async () => {
    const { app, context } = fixture();
    app.chooseImportFile({ name:'fixture.xml', size:20 }); app.chooseImportCovers([{ name:'front.png', size:1 }]);
    await app.startImportPreview();
    context.lastUpload.status=200;context.lastUpload.responseText=JSON.stringify({new_count:1,rows:[]});context.lastUpload.handlers.load();
    assert.equal(app.clz.preview,null);assert.equal(app.clz.stage,'file');assert.match(app.clz.error,/Frissítsd a szervert/);
    const previous=context.lastUpload;await app.startImport();assert.equal(context.lastUpload,previous);
});

test('unconfirmed selected-cover processing after a server change remains uncertain after a possible write', async () => {
    const { app, context } = fixture();
    app.chooseImportFile({ name:'fixture.xml', size:20 });app.chooseImportCovers([{ name:'front.png', size:1 }]);
    await app.startImportPreview();context.lastUpload.status=200;context.lastUpload.responseText=JSON.stringify({new_count:1,rows:[],cover_selection:{selected_count:1}});context.lastUpload.handlers.load();
    await app.startImport();context.lastUpload.status=200;context.lastUpload.responseText=JSON.stringify({imported_count:1,rows:[]});context.lastUpload.handlers.load();
    assert.equal(app.clz.stage,'uncertain');assert.equal(app.clz.preview,null);assert.match(app.clz.error,/már menthetett/);
    const previous=context.lastUpload;await app.startImport();assert.equal(context.lastUpload,previous);
});

test('catalog ordering is isolated by durable identity and stale feedback cannot replace a later choice',async()=>{
    const {app,context,catalogClient}=fixture();
    const first='local:android:12345678-1234-4234-8234-123456789012';
    app.displayBooks=()=>{};
    catalogClient.catalogIdentity=first;
    app.restoreLibraryOrder();
    await app.setLibrarySort('title:desc');
    catalogClient.catalogIdentity='https://catalog.example.test';
    app.restoreLibraryOrder();
    assert.equal(app.libraryOrder.value,'recent:desc');
    await app.setLibrarySort('author:asc');
    catalogClient.catalogIdentity=first;
    app.restoreLibraryOrder();
    assert.equal(app.libraryOrder.value,'title:desc');
    let reject;
    const pending=new Promise((_,fail)=>{reject=fail;});
    let saves=0;
    context.window.catalogLifecycle={ordering:{save:()=>++saves===1?pending:Promise.resolve()}};
    const stale=app.setLibrarySort('year:asc');
    await app.setLibrarySort('year:desc');
    await app.setLibrarySort('year:asc');
    reject(new Error('Delayed failure'));
    await stale;
    assert.equal(app.orderSaveFailed,false);
    context.window.catalogLifecycle.ordering.save=async()=>{throw new Error('Storage unavailable');};
    await app.setLibrarySort('acquired:asc');
    assert.equal(app.orderSaveFailed,true);
    assert.equal(app.libraryOrder.value,'acquired:asc');
});
