const test = require('node:test');
const assert = require('node:assert/strict');
const { model, blocks, example } = require('../static/quick-view.js');
const { previewFields } = require('../static/item-details.js');
const format = require('../static/skin-format.js');
const catalog = format.groups;
const layouts = Object.fromEntries(require('../static/skin-presets.js').map(source =>
    [source.manifest.id,format.compile(format.files(source),true)]));

test('every selectable field has a visible example, including publication fields', () => {
    for (const block of catalog) {
        if (typeof block === 'string') {
            assert.ok(example[block]?.trim(),block);
            continue;
        }
        const [title,keys] = block;
        for (const key of keys.split(' ')) {
            const html = previewFields([[key,example[key]]],title,'game');
            assert.ok(html.includes('class="preview-row"'),key);
            assert.equal(previewFields([[key,null]],title,'game'),'');
        }
    }
});

for (const [skin, layout] of Object.entries(layouts)) {
    test(skin + ' preserves its defaults and offers every field exactly once', () => {
        const state = model(catalog, layout.quickView);
        assert.deepEqual(blocks(state), layout.quickView);
        const keys = state.groups.flatMap(group => group.keys);
        assert.equal(new Set(keys).size,keys.length);
        assert.deepEqual(new Set(keys),new Set(catalog.flatMap(g => typeof g === 'string' ? [g] : g[1].split(' '))));
        state.selected.clear();
        assert.deepEqual(blocks(state),[]);
        assert.deepEqual(blocks(model(catalog, layout.quickView)),layout.quickView);
    });
}

test('preferences accept only known fields and groups, without duplicating sections', () => {
    const defaults = layouts['comfortable-v1'].quickView;
    const saved = {order:['type','type','<div>','publisher'],fields:['type','genre','<script>','__proto__']};
    assert.deepEqual(blocks(model(catalog,defaults,saved)),['type',['Alapadatok','genre']]);
    assert.deepEqual(blocks(model(catalog,defaults,{order:'bad',fields:[]})),defaults);
});
