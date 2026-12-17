const assert=require('node:assert/strict');
const {spawn,spawnSync}=require('node:child_process');
const path=require('node:path');
const fs=require('node:fs/promises');
const {chromium}=require('playwright');
const root=path.resolve(__dirname,'..');
const h=require('../static/personal-tracking.js');
assert.equal(h.escape('<a>"'), '&lt;a&gt;&quot;');
assert.deepEqual(h.moveMember(['a','b','c'],1,-1),['b','a','c']);
assert.deepEqual(h.moveMember(['a'],0,-1),['a']);
assert.deepEqual(h.memberPayload([{target_id:'x',note:'keep',position:2}]),[{target_id:'x',component_id:null,note:'keep'}]);
assert.equal(h.dateLabel(h.usageDate('unknown','2026')),'Ismeretlen dátum');
const previousTZ=process.env.TZ;process.env.TZ='Europe/Budapest';
assert.deepEqual(h.instantUsageDate('2026-11-30T00:30'),{precision:'instant',value:'2026-11-30T00:30:00+01:00',timezone:'Europe/Budapest'});
assert.equal(h.instantUsageDate('2026-06-30T00:30').value,'2026-06-30T00:30:00+02:00');
assert.throws(()=>h.instantUsageDate('2026-03-29T02:30'),/óraátállítás/);if(previousTZ===undefined)delete process.env.TZ;else process.env.TZ=previousTZ;
let child,browserServer,browser,page;
const results=[];
const out=path.join(root,'.build','personal-tracking-ui');
(async()=>{
 await fs.mkdir(path.join(root,'.build','tmp'),{recursive:true});await fs.mkdir(out,{recursive:true});
 child=spawn(path.join(root,'.venv','Scripts','python.exe'),['-u','tests/serve_remote_fixture.py'],{cwd:root,env:{...process.env,TEMP:path.join(root,'.build','tmp'),TMP:path.join(root,'.build','tmp')},stdio:['ignore','pipe','pipe']});
 let stderr='';child.stderr.on('data',data=>{stderr+=data;});
 const port=await new Promise((resolve,reject)=>{let text='';const timer=setTimeout(()=>reject(new Error('Fixture timeout '+stderr)),30000);child.stdout.on('data',data=>{text+=data;const match=text.match(/FIXTURE_PORT=(\d+)/);if(match){clearTimeout(timer);resolve(match[1]);}});child.on('error',reject);});
 const base='http://127.0.0.1:'+port;
 for(let i=0;i<50;i++){try{if((await fetch(base+'/api/server-info')).ok)break;}catch{}await new Promise(r=>setTimeout(r,100));}
 browserServer=await chromium.launchServer({channel:'msedge',headless:true});browser=await chromium.connect(browserServer.wsEndpoint());page=await browser.newPage({viewport:{width:1440,height:1000},timezoneId:'Europe/Budapest'});
 const errors=[];page.on('pageerror',error=>errors.push(String(error)));await page.goto(base);
 await page.locator('#owner-password').fill('e2e-test-password');await page.locator('#connection-submit').click();
 await page.waitForFunction(()=>window.catalogClient?.state==='ready'&&window.app);
 const api=(endpoint,method='GET',body)=>page.evaluate(async({endpoint,method,body})=>{const response=await catalogClient.fetch(endpoint,{method,headers:{'Content-Type':'application/json'},...(body===undefined?{}:{body:JSON.stringify(body)})});const data=await response.json();if(!response.ok)throw new Error(JSON.stringify(data));return data;},{endpoint,method,body});
 const book=await api('/api/items','POST',{title:'Fiktív könyv <safe>',media_type:'book',pages:240});
 const film=await api('/api/items','POST',{title:'Fiktív film',media_type:'movie'});
 await page.evaluate(id=>app.personalItem(id),book.id);await page.locator('.personal-dialog h2').filter({hasText:'Fiktív könyv'}).waitFor();
 const top=()=>page.locator('.personal-dialog').last();
 const save=async()=>{const before=await page.locator('.personal-dialog').count();await top().locator('button[type=submit]').click();await page.waitForFunction(count=>document.querySelectorAll('.personal-dialog').length<count,before);};
 await top().locator('[data-personal=new-cycle]').click();await top().locator('[name=label]').fill('Második olvasás');await top().locator('[name=unit]').selectOption('page');await top().locator('[name=total]').fill('240');await save();
 await top().locator('[data-personal=cycle]').click();await top().locator('[data-personal=checkpoint]').waitFor();await top().locator('[data-personal=checkpoint]').click();await top().locator('[name=amount]').fill('42');await top().locator('[name=occurred_precision]').selectOption('month');await top().locator('[name=occurred_value]').fill('2026-11');await save();
 await top().getByText('42 oldal',{exact:true}).waitFor();results.push('cycle + month-precision checkpoint');
 await top().locator('[data-personal=session]').click();await top().locator('[name=note]').fill('Külön alkalom <img src=x>');await save();results.push('per-cycle session');
 await page.evaluate(()=>app.handleBackNavigation());await top().locator('[data-personal=new-entry]').click();await top().locator('[name=kind]').selectOption('completed');await top().locator('[name=note]').fill('Ismeretlen korábbi olvasás');await save();
 await page.evaluate(()=>app.render('history'));await page.locator('#personal-content .personal-row').first().waitFor();assert.match(await page.locator('#personal-content').innerText(),/Ismeretlen dátum/);
 await page.locator('#personal-content [data-personal=entry]').first().click();await top().locator('[name=note]').fill('Javított megjegyzés');await save();await page.locator('#personal-content').getByText('Javított megjegyzés',{exact:true}).waitFor();results.push('unknown history + correction');
 await page.locator('#personal-content [data-personal=delete-entry]').first().click();await save();await top().locator('[data-personal=undo]').click();await page.locator('#personal-content').getByText('Javított megjegyzés',{exact:true}).waitFor();results.push('logical delete + undo');
 await page.evaluate(()=>app.render('lists'));await page.locator('[data-personal=new-list]').click();await top().locator('[name=name]').fill('Vegyes lista');await top().locator('[name=kind]').selectOption('goal');await save();await page.locator('#personal-content [data-personal=list]').first().click();
 const add=async title=>{await top().locator('[data-personal=add]').click();await top().locator('[name=q]').fill(title);await top().locator('button[type=submit]').click();await top().locator('[data-personal=choose]').first().click();await top().locator('[name=note]').fill('Megőrzött tagságjegyzet');await save();await top().getByText(title,{exact:true}).waitFor();};
 await add(book.title);await add(film.title);await top().locator('[data-personal=up]').nth(1).click();await page.waitForFunction(()=>document.querySelector('.personal-dialog:last-child .personal-ordered li strong')?.textContent==='Fiktív film');results.push('mixed goal list + membership notes + touch/keyboard reorder');
 await top().locator('[data-personal=archive]').click();await save();await top().getByText(/Archivált/).first().waitFor();results.push('archive retains list');await page.evaluate(()=>app.handleBackNavigation());
 const trackingInfo=await api('/api/tracking/info');
 const cmd=(operation,payload)=>api('/api/tracking/commands','POST',{request_id:require('node:crypto').randomUUID(),catalog_id:trackingInfo.catalog_id,operation,payload}).then(data=>data.result);
 const tv=await api('/api/items','POST',{title:'Fiktív sorozat',media_type:'movie',format:'TV series'});
 let tvDetail=await api('/api/tracking/items/'+tv.id);if(tvDetail.target.profile.id!=='tv_series'){await cmd('set_profile',{target_id:tvDetail.target.id,expected_revision:tvDetail.target.revision,profile_id:'tv_series'});}
 await page.evaluate(id=>app.personalItem(id),tv.id);await top().locator('[data-personal=new-component]').waitFor();
 for(let i=1;i<=2;i++){await top().locator('[data-personal=new-component]').click();await top().locator('[name=title]').fill('Epizód '+i);await top().locator('[name=kind]').selectOption('episode');await top().locator('[name=position]').fill(String(i));await save();}
 await top().locator('[data-personal=new-cycle]').click();await top().locator('[name=label]').fill('Újranézés');await top().locator('[name=unit]').selectOption('episode');await top().locator('[name=total]').fill('2');await save();await top().locator('[data-personal=cycle]').click();await top().locator('[name=components]').nth(1).check();await top().locator('#personal-bulk button[type=submit]').click();await save();
 tvDetail=await api('/api/tracking/items/'+tv.id);assert.equal(tvDetail.cycles[0].progress.amount,1);assert.equal(tvDetail.cycles[0].progress.next_component_id,tvDetail.components[0].id);results.push('TV selected-component preview + skipped episode remains next');
 await page.evaluate(()=>app.render('history'));await page.locator('[data-personal=quick]').click();await top().locator('[name=q]').fill('Fiktív könyv');await top().locator('button[type=submit]').click();await top().locator('[data-personal=choose]').first().click();await top().locator('[name=note]').fill('Bizonytalan mentés egyszer');
 const bodies=[];let drop=true;await page.route('**/api/tracking/commands',async route=>{bodies.push(route.request().postData());if(drop){drop=false;await route.fetch();await route.abort('failed');}else await route.continue();});
 await top().locator('button[type=submit]').click();await page.waitForFunction(()=>catalogClient.state==='unavailable');assert.notEqual(await page.evaluate(()=>CatalogIdentity.storage().getItem('media-catalog.personal.pending.v1')),'[]');await page.reload();await page.waitForFunction(()=>['ready','authentication'].includes(catalogClient.state));if(await page.evaluate(()=>catalogClient.state!=='ready')){await page.locator('#owner-password').fill('e2e-test-password');await page.locator('#connection-submit').click();await page.waitForFunction(()=>catalogClient.state==='ready');}await page.evaluate(()=>app.render('history'));await page.locator('#personal-notices [data-personal=retry-pending]').click();await page.waitForFunction(()=>CatalogIdentity.storage().getItem('media-catalog.personal.pending.v1')==='[]');await page.unroute('**/api/tracking/commands');assert.equal(bodies.length,2);assert.equal(bodies[0],bodies[1]);const history=await api('/api/tracking/history?q='+encodeURIComponent(book.title));assert.equal(history.items.filter(e=>e.note==='Bizonytalan mentés egyszer').length,1);results.push('full reload + reconnect exact UUID/body retry + one durable event');
 const bookDetail=await api('/api/tracking/items/'+book.id);const originalDate={precision:'instant',value:'2026-11-30T00:30:45.123456+01:00',timezone:'Europe/Budapest'};
 const originalEntry=await cmd('create_entry',{target_id:bookDetail.target.id,kind:'session',occurred:originalDate,note:'Pontos eredeti idő'});await page.evaluate(()=>app.loadPersonalPage());await page.locator('#personal-content .personal-row').filter({hasText:'Pontos eredeti idő'}).locator('[data-personal=entry]').click();await top().locator('[name=note]').fill('Csak megjegyzés javítása');await save();const corrected=(await api('/api/tracking/history?target_id='+bookDetail.target.id)).items.find(e=>e.id===originalEntry.id);assert.deepEqual(corrected.occurred,originalDate);
 await page.locator('[data-personal=quick]').click();await top().locator('[name=q]').fill('Fiktív könyv');await top().locator('button[type=submit]').click();await top().locator('[data-personal=choose]').first().click();await top().locator('[name=occurred_precision]').selectOption('instant');await top().locator('[name=occurred_value]').fill('2026-12-01T00:30');await top().locator('[name=note]').fill('Helyi éjfél után');await save();const midnight=(await api('/api/tracking/history?target_id='+bookDetail.target.id)).items.find(e=>e.note==='Helyi éjfél után');assert.equal(midnight.occurred.value,'2026-12-01T00:30:00+01:00');results.push('local midnight day + DST offset + note-only precision/timezone/fraction preservation');
 await page.evaluate(()=>app.render('home'));await page.locator('#personal-home-history').getByText('Helyi éjfél után',{exact:true}).waitFor();assert.equal(await page.locator('.overview-metrics').count(),1);assert.equal(await page.getByRole('heading',{name:'Legutóbb hozzáadva',exact:true}).count(),1);await page.locator('#personal-home-history [data-personal=recent-item]').first().click();await page.waitForFunction(()=>app.currentPage==='library'&&app.selectedBook?.title==='Fiktív könyv <safe>');results.push('home recent personal activity + existing cards preserved + item opens');
 await page.evaluate(()=>app.render('lists'));const large=await cmd('create_list',{name:'Lapozható lista',kind:'manual'});const targets=[];
 for(let i=0;i<102;i++){const item=await api('/api/items','POST',{title:'Lapozási tétel '+String(i).padStart(3,'0'),media_type:'book'});targets.push((await api('/api/tracking/items/'+item.id)).target);}
 await cmd('set_list_members',{id:large.id,expected_revision:large.revision,members:targets.map((t,i)=>({target_id:t.id,component_id:null,note:'jegyzet '+i}))});await page.evaluate(()=>app.loadPersonalPage());await page.locator('.personal-grid article').filter({hasText:'Lapozható lista'}).locator('[data-personal=list]').click();await top().locator('[data-personal=note]').first().click();await top().locator('[name=note]').fill('Első jegyzet javítva');await save();await top().locator('[data-personal=member-next]').click();await top().getByText('Lapozási tétel 101',{exact:true}).waitFor();const end=await api('/api/tracking/lists/'+large.id+'?limit=100&offset=100');assert.equal(end.total,102);assert.equal(end.members[1].note,'jegyzet 101');results.push('paged list edit preserves unseen members and notes');await page.evaluate(()=>app.render('history'));
 const lightBackgrounds=new Map();
 for(const skin of ['dense-v1','comfortable-v1','detailed-v1','timeline-v1'])for(const width of [320,1440])for(const theme of ['light','dark']){
  await page.setViewportSize({width,height:900});await page.evaluate(({skin,theme})=>{layoutManager.loadLayout(skin);document.body.dataset.theme=theme;},{skin,theme});
  await page.waitForFunction(()=>document.getElementById('layout-stylesheet').sheet!==null);
  for(const name of ['history','progress','lists']){await page.evaluate(name=>app.render(name),name);await page.waitForFunction(()=>!document.getElementById('personal-content').textContent.includes('Betöltés…'));assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false,skin+' '+width+' '+name);const background=await page.locator('.personal-page').evaluate(el=>getComputedStyle(el).backgroundColor);const backgroundKey=skin+'-'+width+'-'+name;if(theme==='light')lightBackgrounds.set(backgroundKey,background);else{const rgb=value=>value.match(/[\d.]+/g).slice(0,3).map(Number),before=rgb(lightBackgrounds.get(backgroundKey)),after=rgb(background);assert.ok(before.reduce((sum,c,i)=>sum+Math.abs(c-after[i]),0)>150,skin+' dark background must differ materially from light');}const contrasts=await page.evaluate(()=>{const color=s=>s.match(/[\d.]+/g).slice(0,3).map(Number),luminance=rgb=>rgb.map(c=>{c/=255;return c<=.04045?c/12.92:((c+.055)/1.055)**2.4;}).reduce((a,c,i)=>a+c*[.2126,.7152,.0722][i],0),base=luminance(color(getComputedStyle(document.querySelector('.personal-page')).backgroundColor));return ['.whole-heading h2','.whole-heading p','.personal-filters label','#personal-pagination'].map(selector=>{const el=document.querySelector(selector);const fg=luminance(color(getComputedStyle(el).color));return {selector,ratio:(Math.max(fg,base)+.05)/(Math.min(fg,base)+.05)};});});for(const c of contrasts)assert.ok(c.ratio>=4.5,skin+' '+theme+' '+c.selector+' contrast '+c.ratio);await page.screenshot({path:path.join(out,skin+'-'+width+'-'+(theme==='dark'?'dark-':'')+name+'.png'),fullPage:true});}
 }
 results.push('4 skins × light/dark × 2 widths × 3 pages no overflow + text contrast >=4.5');assert.deepEqual(errors,[]);await fs.writeFile(path.join(out,'results.json'),JSON.stringify({results,errors},null,2));console.log(JSON.stringify({results,errors},null,2));
})().catch(async error=>{console.error(error);if(page)await page.screenshot({path:path.join(out,'failure.png'),fullPage:true}).catch(()=>{});process.exitCode=1;}).finally(async()=>{
 if(child){child.kill();child.stdout.destroy();child.stderr.destroy();child.unref();}
 if(browser)await Promise.race([browser.close(),new Promise(resolve=>setTimeout(resolve,3000))]);
 if(browserServer){
  const ownedBrowser=browserServer.process();
  if(ownedBrowser.exitCode===null&&ownedBrowser.pid){
   // Only the process created above and its descendants; never a shared desktop browser.
   if(process.platform==='win32')spawnSync('taskkill',['/pid',String(ownedBrowser.pid),'/T','/F'],{stdio:'ignore',timeout:5000});
   else ownedBrowser.kill('SIGKILL');
  }
  await Promise.race([browserServer.kill().catch(()=>{}),new Promise(resolve=>setTimeout(resolve,1000))]);
 }
 // Edge's Windows pipe handles may outlive termination; all checks/artifacts have settled.
 process.exit(process.exitCode||0);
});
