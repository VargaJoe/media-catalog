const {test} = require('node:test');
const assert = require('node:assert/strict');
const {editor, list, collect} = require('../static/item-rows.js');

const link = (index, url, label = '') => ({index, values:{url, label}});
const person = (index, name, note = '') => ({index, values:{name, note}});

test('only the hidden field is named, and the visible controls cannot block tab changes', () => {
    for (const [kind, field, optional] of [['links','url','label'], ['characters','name','note']]) {
        const html = editor(kind, JSON.stringify([{[field]:'"<script>', [optional]:'</textarea><img src=x>'}]));
        assert.equal((html.match(/ name=/g) || []).length, 1);
        assert.ok(html.includes(`type="hidden" name="${kind}"`));
        for (const key of [field, optional]) assert.ok(html.includes(`data-row-field="${key}"`));
        assert.ok(html.includes(`data-row-add="${kind}"`));
        assert.match(html, /data-row-remove/);
        assert.doesNotMatch(html, /<script|<img| required|type="url"/);
    }
});

test('full lists keep old text and safely format optional metadata while quick links skip invalid URLs', () => {
    const links = JSON.stringify([
        {url:'https://example.test/a,b?x=1&y=2', label:'<Source>', details:{source_name:'<Library>'}},
        'javascript:alert(1)', 'https://name:password@example.test', 'Old text', null
    ]);
    const full = list('links', links);
    const quick = list('links', links, true);
    for (const result of [full, quick]) {
        assert.equal((result.match(/<a /g) || []).length, 1);
        assert.match(result, /href="https:\/\/example.test\/a,b\?x=1&amp;y=2" target="_blank" rel="noopener noreferrer"/);
        assert.match(result, /&lt;Source&gt;/);
        assert.match(result, /&lt;Library&gt;/);
        assert.doesNotMatch(result, /\[object Object\]|&quot;url&quot;|<Source>|<Library>/);
    }
    assert.match(full, /Old text/);
    assert.doesNotMatch(quick, /Old text|javascript|password/);
    assert.equal(list('links', 'Bad link', true), '');
    assert.equal(list('characters', null), '');
    const people = list('characters', [{name:'Panni', note:'<guest>'}, 'Ádám']);
    assert.match(people, /Panni.*&lt;guest&gt;.*Ádám/);
    assert.match(list('characters', 'A, B és C\nD'), /A, B és C.*D/);
});

test('no change retains exact formatting, including malformed legacy data', () => {
    const original = '  https://example.test/a,b \r\n\r\nBroken URL\r\n';
    const edits = [link(0, 'https://example.test/a,b'), link(1, 'Broken URL')];
    assert.deepEqual(collect('links', original, edits), {value:original, invalid:-1});
    assert.ok(editor('links', original).includes('&#13;&#10;'));
    const json = ' [ "a", {"name":"Mira", "note":"one\\r\\ntwo"} ] ';
    assert.deepEqual(collect('characters', json, [person(0,'a'),person(1,'Mira','one\ntwo')]), {value:json, invalid:-1});
    assert.equal(collect('characters', '[bad', [person(0, '[bad')]).value, '[bad');
    assert.equal(collect('links', '[]', []).value, '[]');
});

test('duplicate removal, editing a label, and adding URLs preserve order, unrecognized rows and metadata', () => {
    const src = ['Old', {url:'https://host.test', label:'Old', id:5},
        {url:'https://host.test', label:'Old', id:7, extra:{key:[0,false]}}, {url:['opaque']}, null];
    const edits = [link(0,'Old'),link(2,'https://host.test','New'),{index:3},{index:4},
        link(null,' https://test.example '), link(null,'https://abc.test',' Site ')];
    const saved = collect('links', JSON.stringify(src), edits);
    assert.equal(saved.invalid, -1);
    assert.deepEqual(JSON.parse(saved.value), ['Old', {...src[2],label:'New'}, src[3], null,
        'https://test.example', {url:'https://abc.test', label:'Site'}]);
    assert.equal(collect('links', 'Old', []).value, '');
    assert.deepEqual(JSON.parse(collect('links', 'https://test\nOld', [link(1,'Old')]).value), ['Old']);
    const labeled = JSON.stringify([{url:'https://test', label:'Old'}, {url:'https://test', label:'Old', id:9}]);
    const removed = collect('links', labeled, [link(0,'https://test'),link(1,'https://test')]);
    assert.deepEqual(JSON.parse(removed.value), ['https://test', {url:'https://test',label:'',id:9}]);
});

test('only new or changed rows require valid HTTP(S) addresses or nonempty names', () => {
    const original = '["old","https://site.test"]';
    for (const address of ['', '   ', 'javascript:bad', 'https://', 'https://name@site.test', 'file:///path']) {
        assert.equal(collect('links', original, [link(0,'old'),link(1,address)]).invalid, 1);
        assert.equal(collect('links', '', [link(null,address)]).invalid, 0);
    }
    assert.equal(collect('links', original, [link(null,'old')]).invalid, 0);
    assert.equal(collect('links', original, [link(0,'old','Edited')]).invalid, 0);
    assert.equal(collect('characters', '', [person(null, '   ', 'note')]).invalid, 0);
    assert.equal(collect('characters', 'A', [person(0, '')]).invalid, 0);
});

test('legacy character names keep their shape until adding a note, new characters are objects', () => {
    const src = ['Mira', 'Áron', {name:'Charlie', note:'X', role:'other', id:3}, {id:25, source:['ref']}];
    const saved = collect('characters', JSON.stringify(src), [
        person(0,'Mira 2'), person(1,'Áron','Guest'), person(2,'Charles',''), person(3,''), person(null,'Dani')
    ]);
    assert.equal(saved.invalid,-1);
    assert.deepEqual(JSON.parse(saved.value), ['Mira 2', {name:'Áron', note:'Guest'},
        {...src[2],name:'Charles',note:''}, src[3], {name:'Dani',note:''}]);
});
