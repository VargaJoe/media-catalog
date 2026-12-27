const {test} = require('node:test');
const assert = require('node:assert/strict');
const viewer = require('../static/cover-viewer.js');

test('ordered gallery accepts both JSON and legacy path entries without changing the source', () => {
    const raw = Object.freeze(['covers/első kép.jpg', {path: 'covers/set/back.png'}, {path: 'covers/első kép.jpg'}]);
    const expected = ['covers/első kép.jpg', 'covers/set/back.png'];
    assert.deepEqual(viewer.paths(raw), expected);
    assert.deepEqual(viewer.paths(JSON.stringify(raw)), expected);
    assert.equal(raw.length, 3);
    const html = viewer.cover({title: 'Próba', covers: raw});
    assert.match(html, /aria-label="Borító megnyitása, 2 kép"/);
    assert.match(html, /class="book-cover" data-catalog-media="covers\/első kép.jpg"/);
    assert.equal(html.match(/<img /g).length, 1);
    assert.doesNotMatch(html, /\bsrc=|onclick=/);
});

test('malformed catalogs and empty cover lists render a noninteractive placeholder', () => {
    for (const raw of [null, undefined, {}, '', 'not json', '{}', '[""]', [null, {}, 2, {path: []}]]) {
        assert.deepEqual(viewer.paths(raw), []);
        const html = viewer.cover({covers: raw});
        assert.match(html, /book-cover-placeholder/);
        assert.doesNotMatch(html, /button|data-catalog-media/);
    }
    assert.equal(viewer.isOpen(), false);
    assert.equal(viewer.close(), false);
});

test('only relative media references survive, even when the first record is invalid', () => {
    const raw = ['../private', 'covers/./a', 'covers/../a', 'covers//a', 'covers/', '/media/a',
        '\\\\host\\a', {path: 'D:/data/image.jpg'}, 'covers\\a', 'https://example.test/a', 'javascript:alert(1)',
        'data:image/png;base64,abc', 'covers/x\ny', 'covers/name\u0000.png', ' ', 'covers/good.jpg'];
    assert.deepEqual(viewer.paths(raw), ['covers/good.jpg']);
    assert.match(viewer.cover({covers: raw}), /data-catalog-media="covers\/good.jpg"/);
});

test('path and title text cannot create elements or escape attributes', () => {
    const payload = '" autofocus onfocus="alert(1)"><script>&';
    const html = viewer.cover({title: payload, covers: ['covers/' + payload + '.png', {path: payload}]});
    assert.doesNotMatch(html, /<script>|" autofocus|onfocus="/);
    assert.match(html, /&quot; autofocus onfocus=&quot;alert\(1\)&quot;&gt;&lt;script&gt;&amp;/);
    assert.match(html, /data-cover-paths="\[&quot;covers\//);
});
