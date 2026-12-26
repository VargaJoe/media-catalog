const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

function fixture(client) {
    const context = {window: {}, catalogClient: client, console, Map, Set};
    vm.createContext(context);
    vm.runInContext(fs.readFileSync(path.join(__dirname, '../static/app.js'), 'utf8') +
        '\nglobalThis.app = Object.create(App.prototype);', context);
    const app = context.app;
    app.books = [{id: 1, media_type: 'game'}];
    app.renderRevision = 1;
    app.currentPage = 'library';
    app.syncGameLibraryFilters = () => {};
    app.displayBooks = () => {};
    return app;
}

test('one bulk summary attaches cards without per-item reads', async () => {
    const calls = [];
    const client = {generation: 1, info: {game_library_ui: 1}, fetch: async path => {
        calls.push(path);
        return {ok: true, json: async () => ({items:[{item_id:1,is_dlc:false,base_game_id:null,ownerships:[]}]})};
    }};
    const app = fixture(client);
    assert.equal(await app.refreshGameLibrary(), true);
    assert.deepEqual(calls, ['/api/game-library/summary']);
    assert.equal(app.books[0].game_summary.item_id, 1);
    assert.equal(app.gameLibrarySummaryState, 'ready');
});

test('catalog switch and a newer load ignore stale bulk responses', async () => {
    let resolve;
    const client = {generation: 1, info: {game_library_ui: 1}, fetch: () => new Promise(done => {resolve=done;})};
    const app = fixture(client);
    const pending = app.refreshGameLibrary();
    client.generation++;
    app.books = [{id: 1, media_type: 'game', title: 'Different catalog'}];
    resolve({ok: true, json: async () => ({items:[{item_id:1,is_dlc:true,ownerships:[]}]})});
    assert.equal(await pending, false);
    assert.equal(app.books[0].game_summary, undefined);
    assert.equal(app.books[0].title, 'Different catalog');
});

test('summary failures and older servers remain explicit and do not invent empty ownerships', async () => {
    const client = {generation: 1, info: {game_library_ui: 1}, fetch: async () => ({ok:false,status:503})};
    const app = fixture(client);
    app.books[0].game_summary = {ownerships:[{store:'Stale'}]};
    assert.equal(await app.refreshGameLibrary(), false);
    assert.equal(app.gameLibrarySummaryState, 'error');
    assert.equal(app.books[0].game_summary, undefined);
    client.info = {game_library:1};
    assert.equal(await app.refreshGameLibrary(), false);
    assert.equal(app.gameLibrarySummaryState, 'unsupported');
});
