const {test} = require('node:test');
const assert = require('node:assert/strict');
const {match, chips, describe, compatible} = require('../static/shelf-filters.js');
const {select} = require('../static/catalog-view.js');

const book = {
    media_type: 'book', title: 'Az erdő', subtitle: 'Ősz', authors: 'Júlia', creator: 'Bálint',
    isbn: '978-963-415-793-9', publisher: 'Éj Kiadó', genre: 'Krimi, Dráma', tags: 'kedvenc; kék, könyvtár',
    series: 'Évszakok', issue_no: '03', publication_year: 2020, language: 'Magyar', country: 'HU',
    pages: 164, rating: 0, format: 'Kötött',
    shelf: {list_ids: ['trip'], meta: {original_title: 'Forest', is_audiobook: 'false'}}
};
const game = {
    media_type: 'game', title: 'Liget', game_summary: {is_dlc: true, base_game_id: 7, base_game_title: 'Völgy',
        ownerships: [{store: 'Bolt', platform: 'Linux'}, {store: 'Steam', platform: 'PC'}]},
    shelf: {meta: {platform: 'DOS', developer: 'Páfrány'}}
};
const media = (media_type, meta) => ({media_type, shelf: {meta}});

test('all query words can span the shared and type-specific metadata, including original titles and game ownership', () => {
    for (const query of ['erdo o\u030bsz julia balint', 'forest evszakok 03 ej kotott krimi kek hu magyar',
        '9789634157939', '978 963 415 793 9', '   ']) assert.ok(match(book, {query}), query);
    assert.ok(!match(book, {query: 'erdő liget'}));
    assert.ok(match(game, {query: 'volgy steam dos pc pafrany'}));
    assert.ok(match(media('comic', {barcode: '123', series_group: 'Űr'}), {query: '123 ur'}));
    assert.ok(match(media('movie', {studio: 'Víz'}), {query: 'viz'}));
    assert.ok(match(media('music', {upc: '0012', album_artist: 'Zsófi', label: 'Kék'}), {query: '0012 zsofi kek'}));
});

test('ownership matches catalog conventions and list references are exact', () => {
    for (const collection_status of [true, false, undefined]) {
        const item = {...book, collection_status};
        for (const ownership of ['owned', 'missing']) {
            assert.equal(match(item, {ownership}), select([item], {ownership}).length === 1);
        }
    }
    assert.ok(match(book, {mediaType: 'book', listId: 'trip'}));
    assert.ok(!match(book, {mediaType: 'comic', listId: 'trip'}));
    assert.ok(!match(book, {listId: 'Trip'}));
    assert.ok(!match({}, {listId: 'trip'}));
});

test('facets combine normalized exact alternatives with AND across fields', () => {
    assert.ok(!match(book, {format: [''], genre: ['drama']}));
    assert.ok(match(book, {format: ['PDF', 'kotott'], genre: [' drama '], publisher: ['ej kiado'], language: ['magyar'],
        country: ['HU'], series: ['evszakok'], issue_no: ['03'], tags: ['kek']}));
    assert.ok(!match(book, {format: ['köt'], tags: ['kedvenc']}));
    assert.ok(!match(book, {issue_no: ['3']}));
    assert.ok(!match(book, {tags: ['könyv']}));
    assert.ok(match({...book, tags: ' ;, ', genre: null}, {tags: [''], genre: ['sci-fi', '']}));
    assert.ok(match(media('comic', {series_group: 'Duna', tpb: 1}), {series_group: ['duna'], tpb: true}));
    assert.ok(match(media('music', {album_artist: 'Hajnal', label: 'A, B'}), {album_artist: ['hajnal'], label: ['A, B']}));
});

test('integer intervals include endpoints and distinguish zero from missing data', () => {
    assert.ok(match(book, {yearMin: 2020, yearMax: 2020, pagesMin: 164, ratingMax: 0, is_audiobook: false}));
    assert.ok(!match(book, {yearMin: 2021}));
    assert.ok(!match(book, {pagesMax: 163}));
    assert.ok(!match(book, {missing: ['rating']}));
    assert.ok(!match(book, {missing: ['is_audiobook']}));
    assert.ok(!match({}, {ratingMax: 0}));
    assert.ok(!match({}, {is_audiobook: false}));
    assert.ok(match({}, {missing: ['year', 'pages', 'rating', 'is_audiobook']}));
    assert.ok(match(media('movie', {runtime: '90', is_tv_series: 'True'}), {runtimeMin: 90, runtimeMax: 90, is_tv_series: true}));
    assert.ok(match(media('movie', {runtime: ' ', is_tv_series: 'unknown'}), {missing: ['runtime', 'is_tv_series']}));
    assert.ok(match(media('music', {track_count: '15'}), {trackCountMin: 15}));
    assert.ok(!match(media('music', {track_count: '15x'}), {trackCountMin: 10}));
});

test('player count requires both bounds and the full game must fit the time limit', () => {
    const board = media('board_game', {min_players: '2', max_players: '4', max_play_time: '45', is_expansion: '0'});
    assert.ok(match(board, {players: 2, maxMinutes: 45, is_expansion: false}));
    assert.ok(match(board, {players: 4}));
    assert.ok(!match(board, {players: 1}));
    assert.ok(!match(board, {players: 5}));
    assert.ok(!match(board, {maxMinutes: 44}));
    const partial = media('board_game', {min_players: '2', max_play_time: null});
    assert.ok(!match(partial, {players: 2}));
    assert.ok(!match(partial, {maxMinutes: 60}));
    assert.ok(match(partial, {missing: ['players', 'maxMinutes', 'is_expansion']}));
});

test('DLC state and paired ownership match the existing game search, legacy platform works only without a store', () => {
    const items = [book, game, {...game, game_summary: {is_dlc: false}}, {...game, game_summary: {is_dlc: true}}];
    for (const gameKind of ['base', 'dlc', 'linked', 'unlinked', 'all']) {
        for (const item of items) {
            assert.equal(match(item, {gameKind}), select([item], {gameKind}).length === 1);
        }
    }
    assert.ok(match(game, {gameKind: 'linked', gamePlatform: 'pc', gameStore: 'steam'}));
    assert.ok(!match(game, {gameStore: 'Bolt', gamePlatform: 'PC'}));
    assert.ok(!match(game, {gameStore: 'Bolt', gamePlatform: 'DOS'}));
    assert.ok(match(game, {gamePlatform: 'dos'}));
    assert.ok(match(media('game', {platform: 'DOS'}), {gamePlatform: 'DOS'}));
    assert.ok(!match(media('game', {platform: 'DOS'}), {gameKind: 'base'}));
});

test('switching media type retains common rules and compatible fields without mutating the source', () => {
    const original = {mediaType: 'book', query: 'x', pagesMin: 1, missing: ['year', 'is_audiobook'], ratingMin: 0, tags: ['']};
    assert.deepEqual(compatible(original, 'comic'), {mediaType: 'comic', query: 'x', pagesMin: 1, missing: ['year'], ratingMin: 0, tags: ['']});
    assert.deepEqual(compatible(original, 'all'), {query: 'x', missing: ['year'], ratingMin: 0, tags: ['']});
    assert.deepEqual(compatible({ownership: 'all', gameKind: 'all', listId: '', missing: ['tpb']}, 'game'), {mediaType: 'game'});
    assert.deepEqual(compatible({is_expansion: false, players: 2}, 'board_game'), {mediaType: 'board_game', is_expansion: false, players: 2});
    assert.deepEqual(original.missing, ['year', 'is_audiobook']);
});

test('chip keys map to independent removable criteria and labels never expose list IDs', () => {
    const rules = {query: 'erdő', listId: 'trip', tags: ['kék', ''], yearMin: 1980, yearMax: 2020, missing: ['rating'], is_audiobook: false};
    const lists = [{id: 'trip', name: 'Nyaralás'}];
    const result = chips(rules, lists);
    assert.deepEqual(result.map(c => c.key).sort(), ['is_audiobook', 'listId', 'missing:rating', 'query', 'tags', 'yearMax', 'yearMin']);
    assert.deepEqual(describe(rules, lists), result.map(c => c.label));
    assert.match(describe(rules, lists).join(' '), /Nyaralás.*kék vagy Nincs megadva.*nem.*1980.*2020.*nincs megadva/);
    assert.doesNotMatch(describe(rules).join(' '), /trip/);
    assert.deepEqual(describe({}), []);
});
