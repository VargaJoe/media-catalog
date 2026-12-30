const test = require('node:test');
const assert = require('node:assert/strict');
const archive = require('../static/skin-archive.js');
const format = require('../static/skin-format.js');
const presets = require('../static/skin-presets.js');
const {example, pulsar, pulsarNext, folio, readFolder} = require('../scripts/build_skins.cjs');
const quick = require('../static/quick-view.js');
const bytes = value => new TextEncoder().encode(value);

function library(storage) {
    const context = {
        SkinArchive:archive, SkinFormat:format, SkinPresets:presets, localStorage:storage,
        Uint8Array, btoa, atob, Image: class { async decode() {} }
    };
    const source = require('node:fs').readFileSync(require.resolve('../static/skin-library.js'),'utf8');
    require('node:vm').runInNewContext(source,context);
    return new context.SkinLibrary();
}

async function amber(client) {
    const data = archive.write(readFolder(example));
    return client.inspect({name:'amber.vmcs',size:data.length,arrayBuffer:async () => data.buffer});
}

function storage() {
    const data = new Map();
    return {
        getItem:key => data.get(key) ?? null,
        setItem(key,text) {
            if (this.fail === key) throw new Error('Quota exceeded');
            data.set(key,text);
        },
        removeItem:key => data.delete(key)
    };
}

async function inspect(client, folder, patch = {}) {
    const files = readFolder(folder);
    for (const [file,change] of Object.entries(patch)) {
        const data = JSON.parse(new TextDecoder().decode(files.get(file)));
        change(data);
        files.set(file,bytes(JSON.stringify(data)));
    }
    const data = archive.write(files);
    return client.inspect({name:'sample.vmcs',size:data.length,arrayBuffer:async () => data.buffer});
}

test('v2 installation, restarts, resets and removal preserve the last v1 profile', async () => {
    const store = storage();
    const web = library(store);
    await web.restore();
    await web.install(await amber(web));
    const original = store.getItem('catalog.vmcs.v1');
    const candidate = await inspect(web,pulsarNext);
    const id = candidate.skin.id;
    const overrides = {'cover.width':136,'rating.visible':false,'card.opacity':95};
    const impact = web.impact(candidate,overrides);
    assert.equal(impact.count,2);
    assert.equal(store.getItem('catalog.vmcs.v2'),null);
    await web.install(candidate,overrides);
    assert.equal(impact.bytes,original.length + store.getItem('catalog.vmcs.v2').length);
    await web.saveQuick(id,{order:['story','tonight'],fields:['rating']});
    const restarted = library(store);
    assert.equal(await restarted.restore(),'');
    assert.equal(restarted.selected,id);
    assert.deepEqual({...restarted.display(id)},overrides);
    assert.deepEqual([...restarted.quick(id).fields],['rating']);
    await restarted.saveDisplay(id,{});
    assert.equal(restarted.quick(id).fields[0],'rating');
    assert.deepEqual({...restarted.display(id)},{});
    await restarted.saveDisplay(id,{'cover.width':144});
    await restarted.saveQuick(id,null);
    assert.equal(restarted.quick(id),null);
    assert.equal(restarted.display(id)['cover.width'],144);
    await Promise.all([restarted.select('vmcs-amber'),restarted.select(id)]);
    assert.equal(restarted.selected,id);
    await restarted.select('vmcs-amber');
    const afterSwitch = library(store);
    assert.equal(await afterSwitch.restore(),'');
    assert.equal(afterSwitch.selected,'');
    await afterSwitch.select(id);
    assert.equal(afterSwitch.selected,id);
    await afterSwitch.remove(id);
    assert.equal(afterSwitch.selected,'');
    assert.equal(afterSwitch.layouts[id],undefined);
    assert.deepEqual({...afterSwitch.display(id)},{});
    assert.equal(store.getItem('catalog.vmcs.v1'),original);
});

test('replacement retains valid settings, moves fields and uses defaults for newly declared fields', async () => {
    const store = storage(), web = library(store);
    await web.restore();
    const candidate = await inspect(web,pulsarNext);
    const id = candidate.skin.id;
    await web.install(candidate,{'cover.width':156,'rating.visible':false,'card.opacity':94});
    await web.saveQuick(id,{order:['story','tonight','access','links','type'],fields:['notes','rating','location']});
    const updated = await inspect(web,pulsarNext,{
        'manifest.json':manifest => { manifest.version = '1.0.0'; },
        'appearance.json':appearance => { appearance.customizable = ['cover.width','card.opacity']; },
        'layouts/library.json':library => { library.card.layout.row[0].cover.control.max = 144; },
        'layouts/quickview.json':quick => { quick.sections = [
            {id:'tonight',title:'Today',fields:['notes','genre']},
            {id:'more',title:'More',fields:['quantity']},
            {id:'story',title:'Story',fields:['location','plot']},'type','links'
        ]; }
    });
    const impact = web.impact(updated);
    assert.deepEqual({...impact.display},{'card.opacity':94});
    assert.deepEqual([...impact.quick.order],['story','tonight','links','type','more']);
    assert.deepEqual([...impact.quick.fields],['notes','location','quantity']);
    const original = store.getItem('catalog.vmcs.v2');
    store.fail = 'catalog.vmcs.v2';
    await assert.rejects(web.install(updated),/menteni/);
    assert.equal(web.layouts[id],candidate.skin);
    assert.equal(web.display(id)['cover.width'],156);
    assert.equal(store.getItem('catalog.vmcs.v2'),original);
    store.fail = null;
    await web.install(updated);
    assert.deepEqual(web.quick(id),impact.quick);
    assert.deepEqual(web.display(id),impact.display);
    for (const invalid of [{'cover.width':89},{'cover.width':148},{'card.opacity':101},{'rating.visible':true}]) {
        await assert.rejects(web.saveDisplay(id,invalid),/Érvénytelen/);
    }
    const fixed = await inspect(web,pulsarNext,{'layouts/quickview.json':quick => {quick.customizable = false;}});
    await web.install(fixed);
    assert.equal(web.quick(id),null);
    await assert.rejects(web.saveQuick(id,{fields:[],order:[]}),/nem állítható/);
});

test('v1 installation rolls back on interruption between stores and a stale tab cannot replace either store', async () => {
    const store = storage(), web = library(store), stale = library(store);
    await web.restore();
    await stale.restore();
    const candidate = await inspect(web,folio);
    await web.install(candidate);
    const old = store.getItem('catalog.vmcs.v2');
    const v1 = await amber(web);
    await assert.rejects(stale.install(v1),/másik lapon/);
    store.fail = 'catalog.vmcs.v2';
    await assert.rejects(web.install(v1),/menteni/);
    assert.equal(web.selected,candidate.skin.id);
    assert.equal(web.layouts[v1.skin.id],undefined);
    assert.equal(store.getItem('catalog.vmcs.v1'),null);
    assert.equal(store.getItem('catalog.vmcs.v2'),old);
    store.fail = null;
    await web.install(v1);
    assert.equal(web.selected,'');
    const conflict = await inspect(web,folio,{'manifest.json':data => {data.id = v1.skin.id;}});
    await assert.rejects(web.install(conflict),/más formátumú/);
    const intact = store.getItem('catalog.vmcs.v1');
    store.setItem('catalog.vmcs.v2','{');
    const damaged = library(store);
    assert.match(await damaged.restore(),/nem olvasható/);
    assert.equal(damaged.layouts[v1.skin.id].name,'Borostyán');
    await assert.rejects(damaged.install(candidate),/nem írható/);
    assert.equal(store.getItem('catalog.vmcs.v1'),intact);
    assert.equal(store.getItem('catalog.vmcs.v2'),'{');
});

test('the native v2 profile exports the original archive and a v1-only bridge remains usable', async () => {
    let v1 = '', v2 = '', exported;
    const bridge = {
        read_skin_library:async () => v1,
        save_skin_library:async text => {v1 = text; return true;}
    };
    const old = library();
    await old.restore(bridge);
    await old.install(await amber(old));
    const candidate = await inspect(old,folio);
    await assert.rejects(old.install(candidate),/frissítsd/);
    assert.equal(v2,'');
    const original = v1;
    Object.assign(bridge,{
        read_skin_library_v2:async () => v2,
        save_skin_library_v2:async text => {v2 = text; return true;},
        export_skin_package:async (id,value) => {exported = {id,value}; return true;}
    });
    const native = library();
    await native.restore(bridge);
    await native.install(candidate,{'cover.width':144});
    const started = library();
    assert.equal(await started.restore(bridge),'');
    assert.equal(started.selected,candidate.skin.id);
    assert.equal(started.display(started.selected)['cover.width'],144);
    await started.export(started.selected);
    assert.deepEqual(exported,{id:candidate.skin.id,value:candidate.value});
    assert.equal(v1,original);
});

test('both formats share one package count and byte budget, including new display choices', async () => {
    const store = storage(), web = library(store);
    await web.restore();
    const v2 = await inspect(web,folio);
    await web.install(v2);
    for (let i=0; i<23; ++i) {
        await web.install(await inspect(web,example,{'manifest.json':manifest => {manifest.id = 'vmcs-test-'+i;}}));
    }
    const v1 = await amber(web);
    assert.equal(web.impact(v1).count,25);
    await assert.rejects(web.install(v1),/Megtelt/);
    const key = 'catalog.vmcs.v1';
    const old = store.getItem('catalog.vmcs.v2');
    store.setItem(key,store.getItem(key).padEnd(4*1024*1024-old.length));
    const full = library(store);
    assert.equal(await full.restore(),'');
    assert.equal(full.impact(await inspect(full,folio)).count,24);
    await assert.rejects(full.saveDisplay(v2.skin.id,{'cover.width':144}),/Megtelt/);
    assert.equal(store.getItem('catalog.vmcs.v2'),old);
});

test('a stale tab or failed write cannot replace another tab’s installed skin', async () => {
    let raw = null, full = false;
    const storage = {
        getItem:key => key === 'catalog.vmcs.v1' ? raw : null,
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
    const storage = {getItem:key => key === 'catalog.vmcs.v1' ? raw : null, setItem:(_,text) => {raw = text;}};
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
