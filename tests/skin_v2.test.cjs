const test = require('node:test');
const assert = require('node:assert/strict');
const archive = require('../static/skin-archive.js');
const format = require('../static/skin-format.js');
const {example,pulsar,pulsarNext,folio,readFolder} = require('../scripts/build_skins.cjs');
const design = require('../docs/plans/pulsar-v2.design.json');
const encoder = new TextEncoder(), decoder = new TextDecoder();
const manifest = 'manifest.json', appearance = 'appearance.json', library = 'layouts/library.json';
const quick = 'layouts/quickview.json', details = 'layouts/details.json', background = 'assets/background.png';
const source = readFolder(pulsarNext);
const json = (files,name) => JSON.parse(decoder.decode(files.get(name)));

function patch(name, update, files = source) {
    const data = json(files,name);
    update(data);
    return new Map(files).set(name,encoder.encode(JSON.stringify(data)));
}

function invalid(name, updates, files) {
    for (const update of updates) {
        assert.throws(() => format.compile(patch(name,update,files)),error => error.message.includes(name),String(update));
    }
}

test('Pulzár II round-trips the proposed descriptors without writing compiled values into the archive', async () => {
    const files = await archive.read(archive.write(source));
    for (const [name,data] of Object.entries(design)) assert.deepEqual(json(files,name),data);
    const skin = format.compile(files);
    assert.equal(skin.format,2);
    assert.equal(skin.id,'vmcs-pulsar-next');
    assert.equal(skin.file,'detailed-v1.css');
    assert.equal(skin.base,'detailed-v1');
    assert.deepEqual(skin.appearance,design[appearance]);
    assert.deepEqual(skin.details,design[details]);
    assert.deepEqual(skin.library,{...design[library],template:'flow'});
    assert.deepEqual(skin.cover,skin.library.card.layout.row[0].cover);
    assert.deepEqual(skin.quickConfig,design[quick]);
    assert.deepEqual(skin.quickView[0],['Ma estére','genre rating tags language','tonight']);
    assert.deepEqual(skin.background,readFolder(pulsar).get(background));
    assert.equal(skin.palette.light,skin.palette.dark);
    assert.deepEqual(format.compile(format.files({
        manifest:design[manifest],appearance:design[appearance],library:design[library],
        details:design[details],quickview:design[quick],theme:decoder.decode(files.get('theme.css')),
        background:files.get(background)
    })),skin);
});

test('a poster-first package changes hierarchy, palette, fields and quick order using data alone', async () => {
    const skin = format.compile(await archive.read(archive.write(readFolder(folio))));
    assert.equal(skin.id,'vmcs-folio');
    assert.equal(skin.library.card.layout.stack[0].cover.width,208);
    assert.equal(skin.library.card.layout.stack[1].field,'title');
    assert.deepEqual(skin.appearance.customizable,['cover.width']);
    assert.doesNotMatch(JSON.stringify(skin.library),/rating|byType/);
    assert.notEqual(skin.palette.light.primary,skin.palette.dark.primary);
    assert.equal(skin.background,null);
    assert.deepEqual(skin.quickView[0],['Hol találom?','location format quantity','access']);
});

test('version dispatch keeps v1 strict and reports unsupported requirements before layout errors', async () => {
    for (const folder of [example,pulsar]) {
        const files = readFolder(folder);
        assert.deepEqual(format.compile(await archive.read(archive.write(files))),format.compile(files));
        invalid(manifest,[m => m.requires = []],files);
        invalid(quick,[q => q.header = design[quick].header],files);
        invalid(details,[d => d.tabs = 'pills'],files);
        files.set(appearance,source.get(appearance));
        assert.throws(() => format.compile(files),/appearance.json/);
    }
    const missing = new Map(source);
    missing.delete(appearance);
    assert.throws(() => format.compile(missing),/appearance.json/);
    const required = patch(manifest,m => m.requires.push('animation/2'),missing);
    assert.throws(() => format.compile(required),/manifest.json.requires.*animation\/2/);
    assert.deepEqual(format.compile(patch(manifest,m => m.optional.push('future.effect/3'))).omissions,['future.effect/3']);
    invalid(manifest,[
        m => m.format = '2', m => m.id = 'detailed-v1', m => m.version = '1.0',
        m => m.requires.shift(), m => m.requires.pop(), m => m.requires.push('quick.sections/1'),
        m => m.optional.push('card.flow/1'), m => m.optional.push('summary.byType'),
        m => m.optional.push('sheet.style/1'), m => m.optional = null,
        m => m.optional.pop(), m => m.optional.shift(), m => m.requires.splice(1,1)
    ]);
});

test('appearance validates color blocks, asset references, dimensions, fonts and controls', () => {
    invalid(appearance,[
        a => a.palette = 'system', a => a.background.scope = 'body', a => a.background.asset = '/file',
        a => a.background.shade = 91, a => a.background.anchor = 'left', a => a.background.fit = 'none',
        a => delete a.background, a => a.card.opacity = 87, a => a.card.opacity = '90', a => a.card.padding = 25,
        a => a.card.radius = -1, a => a.card.border = 'red', a => a.card.surface = 'text',
        a => a.text.body.weight = 300, a => a.text.eyebrow.size = 17, a => a.text.title.family = 'url(x)',
        a => a.customizable = ['unknown'], a => a.customizable.push('card.opacity'), a => a.unsafe = {}
    ]);
    assert.throws(() => format.compile(patch(appearance,a => a.card.opacity = 101)),
        /appearance.json.card.opacity.*88.*100.*101/);
    const poster = readFolder(folio);
    invalid(appearance,[a => a.customizable.push('rating.visible'),a => a.palette = 'fixed'],poster);
    const missing = new Map(source);
    missing.delete(background);
    assert.throws(() => format.compile(missing),/assets\/background.png/);
    const extra = new Map(source).set('script.js',new Uint8Array());
    assert.throws(() => format.compile(extra),/script.js/);
    assert.throws(() => archive.write(extra),/fájlnevet/);
    const oversized = new Map(source).set(appearance,new Uint8Array(65537));
    assert.throws(() => archive.write(oversized),/méretkorlát/);
    assert.throws(() => format.compile(oversized),/méretkorlát/);
    for (const [offset,value] of [[16,2049],[20,0],[37,0x6163544c]]) {
        const png = source.get(background).slice();
        new DataView(png.buffer).setUint32(offset,value);
        assert.throws(() => format.compile(new Map(source).set(background,png)),/assets\/background.png/);
    }
});

test('grid boundaries, cover steps and compact sizes are bounded and internally consistent', () => {
    const cover = data => data.card.layout.row[0].cover;
    invalid(library,[
        d => d.grid.gap = 40.1, d => d.grid.columns = [], d => d.grid.columns[0].count = 2,
        d => d.grid.columns[0].from = 1, d => d.grid.columns[1].from = 0, d => d.grid.columns[3].count = 3,
        d => d.grid.columns[3].count = 7, d => d.card.compact.below = 481, d => d.card.compact.coverWidth = 121,
        d => d.card.compact.titleSize = 23, d => cover(d).width = 95, d => cover(d).control.max = 161,
        d => cover(d).control.step = 0, d => cover(d).control.min = 132, d => cover(d).fit = 'fill',
        d => cover(d).radius = 25, d => {cover(d).width = 92;}
    ]);
    const edge = patch(library,d => {
        d.grid.gap = 40;
        d.grid.columns = Array.from({length:6},(_,i) => ({from:i*300,count:i+1}));
        d.card.compact = {below:280,coverWidth:120,titleSize:22};
    });
    assert.equal(format.compile(edge).library.grid.columns.length,6);
});

test('the card grammar enforces operation-specific modifiers, unique slots and type-safe fallbacks', () => {
    const stack = d => d.card.layout.row[1].stack;
    const fact = d => stack(d)[4];
    invalid(library,[
        d => d.template = 'flow', d => d.card.layout.stack = [], d => d.card.layout.row = [],
        d => d.card.layout.row.push(d.card.layout.row[0]), d => d.card.layout.row.shift(),
        d => stack(d).splice(1,1), d => stack(d).push({field:'title'}), d => stack(d).push({field:'format'}),
        d => stack(d).push({marker:'owned'}), d => stack(d).push({badge:'mediaType'}),
        d => stack(d).push({field:'constructor'}), d => stack(d).push({field:'platform'}),
        d => stack(d)[1].lines = 4, d => stack(d)[2].style = 'score', d => stack(d)[3].separator = ':',
        d => stack(d)[0].row[0].style = 'body', d => stack(d)[0].row[1].marker = 'signed',
        d => stack(d)[0].row[0] = {stack:[{badge:'mediaType'}]}, d => stack(d).push(fact(d)),
        d => fact(d).byType.game = 'runtime', d => fact(d).byType = {}, d => fact(d).byType.book = 'notes',
        d => delete fact(d).fallback, d => fact(d).fallback = 'title', d => fact(d).style = 'title',
        d => stack(d).push({row:[{stack:[{row:[]}]}]}), d => stack(d).push(...Array(3).fill({field:'publisher'})),
        d => stack(d).push(...Array.from({length:6},() => ({stack:[{row:[{field:'title'}]}]})))
    ]);
    const poster = readFolder(folio);
    // Eight groups of three nodes plus the root exceed the 24-node budget by one.
    const crowded = patch(library,d => {
        d.card.layout = {stack:format.cardScalars.slice(0,8).map(field => ({row:[{stack:[{field}]}]}))};
    },poster);
    assert.throws(() => format.compile(crowded),/24 elem/);
});

test('quick groups and the sheet accept only bounded presentation options', () => {
    invalid(quick,[
        q => q.header.coverWidth = 63, q => q.header.fields = ['creator'], q => q.header.fields.push('title'),
        q => q.header.fields.push('format'), q => q.sections[0].style = 'html', q => q.sections[1].id = 'type',
        q => q.sections[1].fields.push('genre'), q => q.sections.push('links'), q => q.sections[0].action = 'edit'
    ]);
    invalid(details,[
        d => d.tabs = 'custom', d => d.template = 'flow', d => d.heroCoverWidth = 201, d => d.heroCoverWidth = 79,
        d => d.fieldStyle = 'html', d => d.fields = []
    ]);
    const simple = patch(quick,q => {delete q.header; q.sections = []; q.customizable = false;});
    assert.deepEqual(format.compile(simple).quickView,[]);
});
