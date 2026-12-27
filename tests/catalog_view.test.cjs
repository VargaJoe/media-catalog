const {test}=require('node:test');
const assert=require('node:assert/strict');
const {select,orders,pageOf,fields,defaultDirection,directionLabel}=require('../static/catalog-view.js');
const items=[
 {id:1,title:'Árvíztűrő tükörfúrógép',authors:'Glen Cook',media_type:'book',isbn:'978-963-415-793-9',publisher:'Kiadó',pages:0,publication_year:2000,collection_status:true,date_added:'2025-01-01'},
 {id:2,title:'Alma',authors:'Más szerző',media_type:'book',publication_year:2021,collection_status:false,date_added:'2026-01-01'},
 {id:3,title:'Film',authors:'Glen Cook',media_type:'movie',publication_year:2010,collection_status:true,date_added:'2026-01-01'}
];
test('missing ownership drilldown excludes owned and unspecified collection states',()=>{
 assert.deepEqual(select([...items,{id:4,title:'Unspecified',media_type:'book'}],{ownership:'missing'}).map(x=>x.id),[2]);
 assert.deepEqual(select(items,{ownership:'owned',mediaType:'movie'}).map(x=>x.id),[3]);
});
test('catalogue search matches Hungarian accents, composed forms and multiple title/author terms',()=>{
 assert.deepEqual(select(items,{query:'arvizturo cook'}).map(x=>x.id),[1]);
 assert.deepEqual(select(items,{query:'A\u0301rvi\u0301ztu\u030bro\u030b'}).map(x=>x.id),[1]);
 assert.deepEqual(select(items,{query:'arvizturo mas'}),[]);
});
test('ISBN search ignores spaces and hyphens',()=>{
 assert.deepEqual(select(items,{query:'9789634157939'}).map(x=>x.id),[1]);
 assert.deepEqual(select(items,{query:'978 963 415 793 9'}).map(x=>x.id),[1]);
});
test('ownership, type and accent-specific title prefix compose',()=>{
 assert.deepEqual(select(items,{mediaType:'book',owned:true}).map(x=>x.id),[1]);
 assert.deepEqual(select(items,{letter:'Á'}).map(x=>x.id),[1]);
 assert.deepEqual(select(items,{letter:'A'}).map(x=>x.id),[2]);
 assert.deepEqual(select(items,{query:'Cook',mediaType:'movie'}).map(x=>x.id),[3]);
});
test('sorting uses added date/id tie break and never mutates the source array',()=>{
 assert.deepEqual(select(items).map(x=>x.id),[3,2,1]);
 assert.deepEqual(select(items,{sort:'title'}).map(x=>x.id),[2,1,3]);
 assert.deepEqual(select(items,{sort:'year'}).map(x=>x.id),[2,3,1]);
 assert.deepEqual(items.map(x=>x.id),[1,2,3]);
});

test('each sort reverses known values deterministically and keeps missing values last',()=>{
 const tied = Object.freeze([...items,
  Object.freeze({id:4,title:'Alma',authors:'Más szerző',publication_year:2021,date_added:'2026-01-01'}),
  Object.freeze({id:5,title:'Alma',authors:'Más szerző',publication_year:2021,date_added:'2026-01-01'}),
  Object.freeze({id:6,title:'Hiányos',authors:null,publication_year:null,date_added:null})
 ].map(item=>Object.freeze({...item})));
 const source = JSON.stringify(tied);
 for (const sort of ['recent','title','author','year']) {
  const direction = defaultDirection(sort);
  const forward = select(tied,{sort,direction}).map(item=>item.id);
  const reverse = select(tied,{sort,direction:direction === 'asc' ? 'desc' : 'asc'}).map(item=>item.id);
  const expected = [...forward];
  if (sort === 'title') expected.reverse();
  else {
   assert.equal(expected.pop(),6);
   expected.reverse().push(6);
  }
  assert.deepEqual(reverse,expected,sort);
  assert.deepEqual(select([...tied].reverse(),{sort,direction}).map(item=>item.id),forward,`${sort} stable ties`);
  assert.deepEqual(select(tied,{sort}).map(item=>item.id),forward,`${sort} legacy default`);
 }
 assert.equal(JSON.stringify(tied),source);
 assert.deepEqual(select(tied,{query:'alma',sort:'year',direction:'asc'}).map(item=>item.id),[5,4,2]);
});

test('sort direction labels describe the current order for each criterion',()=>{
 assert.equal(defaultDirection('recent'),'desc');
 assert.equal(defaultDirection('title'),'asc');
 assert.equal(defaultDirection('author'),'asc');
 assert.equal(defaultDirection('year'),'desc');
 assert.equal(directionLabel('recent','desc'),'újabb elöl');
 assert.equal(directionLabel('recent','asc'),'régebbi elöl');
 assert.equal(directionLabel('title','asc'),'A–Z');
 assert.equal(directionLabel('author','desc'),'Z–A');
 assert.equal(directionLabel('year','asc'),'növekvő');
 assert.equal(directionLabel('year','desc'),'csökkenő');
});
test('detailed fields retain known zero values and never invent absent metadata',()=>{
 assert.deepEqual(fields(items[0]),[['Kiadó','Kiadó'],['ISBN','978-963-415-793-9'],['Oldalszám',0]]);
 assert.deepEqual(fields({media_type:'movie',isbn:'not-a-book-id',format:'Blu-ray',genre:'Drama'}),[['Formátum','Blu-ray'],['Műfaj','Drama']]);
 assert.deepEqual(fields({media_type:'book',publisher:null,isbn:' '}),[]);
});

test('game store and platform filters match one ownership row and combine with DLC state',()=>{
 const fixture = [
  {id:1,title:'A',media_type:'game',game_summary:{is_dlc:false,base_game_id:null,ownerships:[{store:'Steam',platform:'PC'},{store:'GOG',platform:'XBOX360'}]}},
  {id:2,title:'B',media_type:'game',game_summary:{is_dlc:false,base_game_id:null,ownerships:[{store:'Steam',platform:'XBOX360'}]}},
  {id:3,title:'C',media_type:'game',game_summary:{is_dlc:true,base_game_id:1,base_game_title:'A',ownerships:[{store:'Steam',platform:'PC'}]}},
  {id:4,title:'D',media_type:'game',game_summary:{is_dlc:true,base_game_id:null,ownerships:[{store:'GOG',platform:null}]}},
  {id:5,title:'E',media_type:'game',game_summary:{is_dlc:false,base_game_id:null,ownerships:[]}},
  {id:6,title:'F',media_type:'book'},
  {id:7,title:'G',media_type:'game'}
 ];
 const before = JSON.stringify(fixture);
 const ids = filters => select(fixture,{sort:'title',...filters}).map(item=>item.id);
 assert.deepEqual(ids({gameStore:'steam',gamePlatform:'xbox360'}),[2]);
 assert.deepEqual(ids({gameStore:'GOG',gamePlatform:'PC'}),[]);
 assert.deepEqual(ids({gameKind:'base'}),[1,2,5]);
 assert.deepEqual(ids({gameKind:'dlc'}),[3,4]);
 assert.deepEqual(ids({gameKind:'linked'}),[3]);
 assert.deepEqual(ids({gameKind:'unlinked',gameStore:'GOG'}),[4]);
 assert.deepEqual(ids({query:'steam pc'}),[1,3]);
 assert.deepEqual(ids({mediaType:'book',gameKind:'dlc'}),[]);
 assert.deepEqual(ids({}),[1,2,3,4,5,6,7]);
 assert.equal(JSON.stringify(fixture),before);
});

test('game filter options include only active structured summaries and preserve literal store names',()=>{
 const {gameFilterOptions}=require('../static/catalog-view.js');
 const fixture=[{media_type:'game',acquisition_source:'Legacy shop',game_summary:{ownerships:[
  {store:'Steam',platform:'PC'},{store:'steam',platform:'pc'},{store:'T%_',platform:'XBOX360'},
  {store:null,platform:null},{store:'',platform:' '}
 ]}},{media_type:'book',game_summary:{ownerships:[{store:'Other media',platform:'Other'}]}}];
 const choices=gameFilterOptions(fixture);
 assert.equal(choices.stores.length,2);
 assert.ok(choices.stores.includes('T%_'));
 assert.equal(choices.platforms.length,2);
 assert.deepEqual(select(fixture,{gameStore:'T%_'}),[fixture[0]]);
 assert.deepEqual(select(fixture,{gameStore:'T.*'}),[]);
});

test('all seven criteria expose explicit directions, with date precision and malformed values handled',()=>{
 assert.equal(new Set(orders.map(option=>option.value)).size,14);
 for(const [sort,field] of Object.entries({original:'original_publish_date',recent:'date_added',modified:'last_modified',acquired:'acquisition_date'})) {
  const values=['2024-02-29','2023-02-29','1990','2001-02','unknown',null,'2001-01-30'];
  const list=values.map((value,id)=>({id,[field]:value,title:'Same'}));
  for (const direction of ['asc','desc']) {
   const ids=select(list,{sort,direction}).map(row=>row.id);
   assert.deepEqual(ids.slice(0,4),direction==='asc'?[2,6,3,0]:[0,3,6,2]);
   assert.deepEqual(ids.slice(4).sort(),[1,4,5]);
  }
 }
});
test('linked names take precedence while both sources remain searchable',()=>{
 const list=[{id:1,authors:'Zed',creator:'Ágnes'},{id:2,authors:'Bea'},{id:3,authors:'  '}];
 assert.deepEqual(select(list,{sort:'author'}).map(x=>x.id),[1,2,3]);
 assert.deepEqual(select(list,{sort:'author',direction:'desc'}).map(x=>x.id),[2,1,3]);
 assert.deepEqual(select(list,{query:'agnes zed'}).map(x=>x.id),[1]);
});
test('filter and order a large collection before slicing pages, including ties and shrinkage',()=>{
 const list=Array.from({length:10000},(_,i)=>({id:i,title:'Volume '+(i%241),media_type:i%2?'book':'movie',publication_year:1990+i%20}));
 const result=select(list,{mediaType:'book',query:'volume',sort:'title'});
 assert.equal(result.length,5000);
 const pages=Array.from({length:50},(_,i)=>pageOf(result,i+1));
 assert.equal(pages[49].pages,50);
 assert.deepEqual(pages.flatMap(page=>page.items),result);
 assert.equal(new Set(result.map(item=>item.id)).size,5000);
 assert.equal(result.at(-1).title,'Volume 240');
 assert.equal(pageOf(result.slice(0,101),50).current,2);
 assert.equal(pageOf([],50).current,1);
});
