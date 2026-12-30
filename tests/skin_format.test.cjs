const test = require('node:test');
const assert = require('node:assert/strict');
const archive = require('../static/skin-archive.js');
const format = require('../static/skin-format.js');
const presets = require('../static/skin-presets.js');
const {example, pulsar, readFolder} = require('../scripts/build_skins.cjs');
const quick = require('../static/quick-view.js');
const bytes = value => new TextEncoder().encode(value);

function library(storage) {
    const context = {
        SkinArchive:archive, SkinFormat:format, SkinPresets:presets, localStorage:storage,
        Uint8Array, btoa, atob
    };
    const source = require('node:fs').readFileSync(require.resolve('../static/skin-library.js'),'utf8');
    require('node:vm').runInNewContext(source,context);
    return new context.SkinLibrary();
}

async function amber(client) {
    const data = archive.write(readFolder(example));
    return client.inspect({name:'amber.vmcs',size:data.length,arrayBuffer:async () => data.buffer});
}

test('a stale tab or failed write cannot replace another tab’s installed skin', async () => {
    let raw = null, full = false;
    const storage = {
        getItem:() => raw,
        setItem:(_,text) => {
            if (full) throw new Error('Quota exceeded');
            raw = text;
        }
    };
    const first = library(storage), second = library(storage);
    await first.restore();
    await second.restore();
    const candidate = await amber(first);
    await first.install(candidate);
    const original = raw;
    await assert.rejects(second.install(candidate),/másik lapon/);
    assert.equal(Object.keys(second.layouts).length,4);
    full = true;
    await assert.rejects(first.remove('vmcs-amber'),/menteni/);
    assert.equal(raw,original);
    assert.equal(first.layouts['vmcs-amber'].name,'Borostyán');
    full = false;
    await first.remove('vmcs-amber');
    assert.equal(Object.keys(first.layouts).length,4);
});

test('a damaged library is preserved, and an unreadable package leaves other skins available', async () => {
    let raw = '{';
    const storage = {getItem:() => raw, setItem:(_,text) => {raw = text;}};
    const broken = library(storage);
    assert.match(await broken.restore(),/nem olvasható/);
    const candidate = await amber(broken);
    await assert.rejects(broken.install(candidate),/nem írható/);
    assert.equal(raw,'{');
    raw = JSON.stringify({packages:{'vmcs-bad':'AAAA','vmcs-amber':candidate.value},preferences:{}});
    const recovered = library(storage);
    assert.match(await recovered.restore(),/hibás csomag/);
    assert.equal(recovered.layouts['vmcs-amber'].name,'Borostyán');
    assert.equal(Object.keys(recovered.layouts).length,5);
    await assert.rejects(recovered.remove('dense-v1'),/importált/);
});

test('a new Windows origin restores packages and overrides from its bridge in write order', async () => {
    let raw = '';
    const bridge = {
        read_skin_library:async () => raw,
        save_skin_library:async value => {raw = value; return true;}
    };
    const first = library();
    await first.restore(bridge);
    const candidate = await amber(first);
    await first.install(candidate);
    const id = candidate.skin.id;
    const prefs = {order:['impressions'],fields:['notes']};
    await Promise.all([
        first.change(data => {data.preferences[id] = prefs;}),
        first.change(data => {data.preferences['dense-v1'] = prefs;})
    ]);
    const other = library();
    assert.equal(await other.restore(bridge),'');
    assert.equal(other.layouts[id].name,'Borostyán');
    assert.equal(other.data.preferences[id].fields[0],'notes');
    await other.remove(id);
    assert.deepEqual(JSON.parse(raw),{packages:{},preferences:{'dense-v1':prefs}});
});

test('all bundled skins survive a real archive roundtrip with existing identities', async () => {
    assert.deepEqual(presets.map(s=>s.manifest.id),format.builtinIds);
    for (const source of presets) {
        const files = format.files(source);
        const parsed = await archive.read(archive.write(files));
        assert.deepEqual(format.compile(parsed,true),format.compile(files,true));
        assert.throws(()=>format.compile(parsed),/gyári/);
        assert.equal(format.compile(parsed,true).base,source.manifest.id);
    }
});

test('a package composes independent templates, preserves chosen fields and has no duplicates', async () => {
    const skin = format.compile(await archive.read(archive.write(readFolder(example))));
    assert.equal(skin.base,'dense-v1');
    assert.equal(skin.details.template,'rows');
    assert.equal(skin.palette.dark.primary,'#ffba68');
    const state = quick.model(format.groups,skin.quickView);
    const keys = state.groups.flatMap(group=>group.keys);
    assert.equal(new Set(keys).size,keys.length);
    assert.equal(state.groups[0].id,'impressions');
    assert.deepEqual(quick.blocks(state)[0],['Benyomások','rating notes tags']);
    assert.equal(state.selected.has('publisher'),true);
});

test('the illustrated sample retains both images, a fixed palette and its custom sections', async () => {
    const files = readFolder(pulsar);
    const skin = format.compile(await archive.read(archive.write(files)));
    assert.equal(skin.id, 'vmcs-pulsar');
    assert.equal(skin.palette.light, skin.palette.dark);
    assert.equal(skin.library.template, 'expanded');
    assert.equal(skin.details.template, 'columns');
    assert.equal(skin.quickView[0][2], 'tonight');
    assert.ok(skin.preview.length && skin.background.length);
    assert.deepEqual(skin.preview, files.get('preview.png'));
    assert.deepEqual(skin.background, files.get('assets/background.png'));
});

test('only allowlisted declarations, colors and image data reach the renderer', () => {
    const files = readFolder(example);
    const invalid = (file, value) => {
        const copy = new Map(files);
        copy.set(file,bytes(value));
        assert.throws(()=>format.compile(copy));
    };
    for (const [file,patch] of [
        ['manifest.json',{format:2}],['manifest.json',{id:'dense-v1'}],
        ['manifest.json',{id:'vmcs-A/../bad'}],['manifest.json',{script:'index.js'}],
        ['layouts/library.json',{template:'constructor'}],['layouts/library.json',{minCardWidth:0}],
        ['layouts/library.json',{card:['creator']}],['layouts/library.json',{card:['title','title']}],
        ['layouts/details.json',{template:'../other'}],
        ['layouts/quickview.json',{sections:['links','links']}],
        ['layouts/quickview.json',{sections:[{title:'x',id:'x',fields:['constructor']}]}],
        ['layouts/quickview.json',{sections:[{title:'x',id:'x',fields:['notes','notes']}]}]
    ]) invalid(file,JSON.stringify({...JSON.parse(new TextDecoder().decode(files.get(file))),...patch}));
    const css = new TextDecoder().decode(files.get('theme.css'));
    invalid('theme.css',css + ' body {display:none}');
    invalid('theme.css',css.replace('#f5eee2','url(https://example.test/)'));
    invalid('theme.css',css.replace('#f5eee2','#f5eee2;--catalog-bg:#102030'));
    invalid('assets/background.png','<svg/>');
    files.delete('manifest.json');
    assert.throws(()=>format.compile(files),/manifest/);
});
