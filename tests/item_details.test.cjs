const assert = require('node:assert/strict');
const {test} = require('node:test');
const details = require('../static/item-details.js');

test('each family has named fields and a fallback for new metadata', () => {
    for (const [media_type, name, key] of [
        ['book','Hangoskönyv','is_audiobook'],['comic','Minősítés','grade'],
        ['movie','Epizódok','episode_count'],['game','Fejlesztő','developer'],
        ['music','Lemezkiadó','label'],['board_game','Min. játékosszám','min_players'],
        ['future','other key','other_key']
    ]) {
        const html = details.sections({media_type, rating:0, quantity:0, read_it:false,
            type_metadata:{[key]:'example', custom_text:'<img src=x>', physical_volume:'hidden', photo_save_receipt:'hidden'}});
        assert.ok(html.includes(name),media_type);
        for (const text of ['0/10','Darabszám','Nem','example','További adatok','&lt;img src=x&gt;']) assert.ok(html.includes(text),text);
        assert.doesNotMatch(html,/<img|hidden/);
    }
});
test('list values, distinct original titles and dates remain legible', () => {
    const html = details.sections({media_type:'music', original_title:'Catalog',
        date_added:'2026-03-01', last_modified:'2026-05-01', reading_dates:'["2026-02-01"]',
        type_metadata:{original_title:'Edition', tracks_json:'[{"disc":1,"title":"Track","length_seconds":125}]'}});
    for (const text of ['Catalog','Edition','2026-03-01','2026-05-01','2026-02-01','Track','00:02:05']) assert.ok(html.includes(text));
    assert.doesNotMatch(html,/\[\{|&quot;disc|\[object Object\]/);
});
test('URLs are clickable only for HTTP(S), other rows remain visible as text', () => {
    const rows = details.links('["https://example.test/a,b","<script>","javascript:bad","old data"]');
    assert.deepEqual(details.links(rows.join('\n')),rows);
    const html = details.linkList(rows,true);
    assert.equal((html.match(/<a /g)||[]).length,1);
    assert.ok(html.includes('old data'));
    assert.doesNotMatch(html,/<script>|href="javascript/);
    assert.equal(details.external('https://name:pass@example.test'), '');
    assert.match(html,/noopener noreferrer/);
});
test('structured acquisitions and base games display without source payloads', () => {
    const html = details.gameData({is_dlc:true,base_game_id:4},[
        {store:'Shop',platform:'PC',price:'0',source_payload:{internal:'hidden'}},
        {store:'Store',platform:'Console'}], [{id:4,title:'Base Game'}]);
    for (const value of ['Base Game','DLC','Shop','Store','Console','PC','>0<']) assert.ok(html.includes(value));
    assert.doesNotMatch(html,/hidden/);
});
