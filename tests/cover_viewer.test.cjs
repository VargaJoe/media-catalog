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

const {Manager, permissions, imageType} = require('../static/cover-manager.js');

test('cover picker checks signature independently of extension and service permissions',()=>{
    assert.equal(imageType(Uint8Array.of(255,216,255)),'image/jpeg');
    assert.equal(imageType(Uint8Array.of(137,80,78,71,13,10,26,10)),'image/png');
    assert.equal(imageType(Buffer.from('RIFFxxxxWEBP')),'image/webp');
    assert.equal(imageType(Buffer.from('GIF89a')),'');
    assert.equal(permissions({caller:{type:'agent'}},'movie','update'),false);
    const client={caller:{type:'agent',permissions:{movie:['read','update'],book:['read','delete']}}};
    assert.equal(permissions(client,'movie','update'),true);
    assert.equal(permissions(client,'movie','delete'),false);
    assert.equal(permissions(client,'book','update'),false);
    assert.equal(permissions(client,'book','delete'),true);
});

test('a late cover upload acknowledgement cannot issue reads or mutate another catalog',async()=>{
    let reply;
    const calls=[];
    const client={generation:1,state:'ready',catalogIdentity:'first',info:{scoped_covers:1,cover_actions:1},
        fetch:path=>{calls.push(path);return new Promise(resolve=>{reply=resolve;});}};
    const host={isConnected:true,dataset:{},addEventListener(){},setAttribute(){},querySelector(){return null;}};
    let changes=0;
    const manager=new Manager(client,host,'book',5,()=>changes++,'a'.repeat(32));
    manager.pending={key:'fixture',action:'upload',upload:true,options:'{}',file:new Blob(['fixture'])};
    const sent=manager.send();
    client.generation++;
    client.catalogIdentity='other';
    reply({ok:true,status:201,json:async()=>({request_id:'fixture',item_id:5,asset_id:'asset'})});
    await sent;
    await manager.send();
    assert.deepEqual(calls,['/api/items/5/covers/upload']);
    assert.equal(changes,0);
    assert.equal(manager.pending.receipt,undefined);
});
