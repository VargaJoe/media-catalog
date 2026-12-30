const {test} = require('node:test');
const assert = require('node:assert/strict');
const flow = require('../static/skin-flow.js');
const {compile} = require('../static/skin-format.js');
const {readFolder,pulsarNext,folio} = require('../scripts/build_skins.cjs');
const skin = compile(readFolder(pulsarNext));
const choice = flow.findNode(skin.library.card.layout,'byType');
test('column thresholds use the available width and preserve the minimum card width',()=>{
    for (const [width,n] of [[320,1],[719,1],[720,2],[721,2],[1119,2],[1120,3],[1121,3],[1559,3],[1560,4],[1561,4]]) {
        assert.equal(flow.columns(skin.library.grid,width).count,n);
    }
    assert.equal(flow.columns({columns:[{from:0,count:6}],gap:40},570).count,1);
});
test('type-specific values, absent facts and zero are distinct',()=>{
    const board = {media_type:'board_game',format:'Doboz'};
    assert.equal(flow.fact(choice,board,{min_players:2,max_players:2}),'2 játékos');
    assert.equal(flow.fact(choice,board,{min_players:3,max_players:2}),'Doboz');
    assert.equal(flow.fact(choice,board,{min_players:1}),'Legalább 1 játékos');
    assert.equal(flow.fact(choice,board,{max_players:7}),'Legfeljebb 7 játékos');
    assert.equal(flow.fact(choice,{media_type:'comic',issue_no:'A1'}),'A1');
    assert.equal(flow.fact(choice,{media_type:'game',format:'CD'}),'CD');
    assert.equal(flow.fact(choice,{media_type:'music'},{track_count:0}),'0 szám');
});
test('cards have a single accessible target and encode catalog text',()=>{
    const item = {id:1,title:'<i>" &',media_type:'game',rating:0,collection_status:false};
    const html = flow.card(skin,item,'',{}, {platform:'<img>'});
    assert.match(html,/&lt;i&gt;&quot; &amp;/);
    assert.doesNotMatch(html,/<img>|<i>/);
    assert.match(html,/0 \/ 10/);
    assert.match(html,/Nincs meg/);
    assert.equal(html.match(/<button/g).length,1);
    assert.doesNotMatch(flow.card(skin,item,'',{'rating.visible':false}),/flow-score/);
    assert.match(flow.card(compile(readFolder(folio)),item,''),/flow-stack/);
});
test('summaries skip list fields, coalesce concurrent renders and ignore mismatched types',async()=>{
    const calls = [];
    const summaries = new flow.Summaries(true,async ids=>{
        calls.push(ids);
        return [{id:1,media_type:'game',platform:'PC'},{id:2,media_type:'book',runtime:39}];
    });
    const page = [{id:1,media_type:'game'},{id:2,media_type:'movie'},{id:3,media_type:'comic'}];
    const cell = {};
    const grid = {isConnected:true,children:[{querySelector:()=>cell}]};
    await Promise.all([true,false].map(active=>summaries.fill(page,choice,grid,()=>active)));
    assert.deepEqual(calls,[[1,2]]);
    assert.equal(cell.textContent,'PC');
    assert.equal(summaries.records.get(2).value,undefined);
    cell.textContent = 'new';
    await summaries.fill(page,choice,grid,()=>false);
    assert.equal(cell.textContent,'new');
});
test('one page of 100 items has one bounded request even on failure, none on old servers',async()=>{
    for (const enabled of [false,true]) {
        const calls = [];
        const cache = new flow.Summaries(enabled,async ids=>{calls.push(ids);throw Error('offline');});
        const items = Array.from({length:100},(_,i)=>({id:i+1,media_type:'music'}));
        for (let i=0;i<2;i++) await cache.fill(items,choice,{isConnected:false},()=>true);
        assert.equal(calls.length,Number(enabled));
        if (enabled) assert.equal(calls[0].length,100);
    }
});
test('low-contrast palettes fall back without mutating authored colors',()=>{
    const palette = {...skin.palette.light,text:skin.palette.light.surface};
    assert.notEqual(flow.readable(palette).text,palette.surface);
    assert.equal(palette.text,palette.surface);
});
