/* Personal usage belongs to the selected catalog. All transport stays in CatalogClient. */
(function (root) {
    'use strict';
    const escape = value => String(value ?? '').replace(/[&<>"']/g, char => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
    const states = {active:'Folyamatban',paused:'Szünetel',abandoned:'Félbehagyva',completed:'Befejezve'};
    const units = {page:'oldal',pages:'oldal',chapter:'fejezet',chapters:'fejezet',volume:'kötet',volumes:'kötet',issue:'füzet',issues:'füzet',episode:'epizód',episodes:'epizód',minute:'perc',minutes:'perc',second:'másodperc',seconds:'másodperc',percent:'%',session:'alkalom',sessions:'alkalom',track:'szám',tracks:'szám',component:'rész',components:'rész',scenario:'forgatókönyv',season:'évad',disc:'lemez'};
    const unitLabel = unit => units[unit] || unit;
    const usageDate = (precision, value) => ({precision, value:precision === 'unknown' ? null : value, timezone:precision === 'instant' ? Intl.DateTimeFormat().resolvedOptions().timeZone : null});
    function instantUsageDate(localValue) {
        const parsed=new Date(localValue);
        if(!Number.isFinite(parsed.getTime())||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/.test(localValue))throw new Error('Adj meg érvényes helyi időpontot.');
        const pad=n=>String(n).padStart(2,'0');
        const normalized=`${parsed.getFullYear()}-${pad(parsed.getMonth()+1)}-${pad(parsed.getDate())}T${pad(parsed.getHours())}:${pad(parsed.getMinutes())}`;
        if(normalized!==localValue.slice(0,16))throw new Error('Ez a helyi időpont az óraátállítás miatt nem létezik. Válassz másik időpontot.');
        const offset=-parsed.getTimezoneOffset(),sign=offset>=0?'+':'-',minutes=Math.abs(offset);
        const value=(localValue.length===16?localValue+':00':localValue)+sign+pad(Math.floor(minutes/60))+':'+pad(minutes%60);
        return usageDate('instant',value);
    }
    const dateLabel = date => !date || date.precision === 'unknown' ? 'Ismeretlen dátum' : date.precision === 'instant' ? String(date.value).replace('T',' ') : String(date.value);
    const memberPayload = members => members.map(member => ({target_id:member.target_id,component_id:member.component_id || null,note:member.note || ''}));
    const moveMember = (members,index,delta) => {const result=members.slice();const to=index+delta;if(index>=0&&to>=0&&index<result.length&&to<result.length)[result[index],result[to]]=[result[to],result[index]];return result;};
    const helpers = {escape,usageDate,instantUsageDate,dateLabel,memberPayload,moveMember,unitLabel};
    if (typeof module !== 'undefined' && module.exports) module.exports=helpers;
    if (!root.document || typeof App === 'undefined') return;
    const stale = Symbol('stale personal view');
    let app, infoCache=null, serial=0, dialogCounter=0;
    const pendingKey='media-catalog.personal.pending.v1';
    let pending=[];
    const pageState={history:{offset:0,q:'',media_type:'',dated:'',date_from:'',date_to:'',target_id:'',target_label:''},progress:{offset:0,q:'',media_type:'',status:'',target_id:'',target_label:''},collections:{offset:0,q:'',kind:'all',archived:'false'}};
    const sameRecord = (first,second) => first.catalog_id===second.catalog_id&&first.body===second.body;
    async function loadPending(valid) {
        const adapter=root.CatalogIdentity.storage();if(!adapter)throw new Error('A helyreállítási kérelmek tartós tárolója nem érhető el.');
        const raw=await adapter.getItem(pendingKey);check(valid);
        let records;try{records=JSON.parse(raw||'[]');}catch {throw new Error('A korábbi mentési kérelem nem olvasható. A jelzőjét megőriztük; ellenőrizd a katalógust.');}
        if(!Array.isArray(records)||records.length>4||records.some(p=>!p||typeof p.body!=='string'||typeof p.catalog_id!=='string'))throw new Error('A korábbi mentési kérelem nem értelmezhető. A jelzőjét megőriztük.');
        pending=records;return {adapter,raw,records};
    }
    async function persistPending(records,ownership) {
        const {adapter,raw}=ownership;
        if(adapter.getItem(pendingKey)!==raw)throw new Error('Közben megváltozott a függő kérelem. A jelzőjét megőriztük; töltsd újra az adatokat.');
        const serialized=JSON.stringify(records.map(p=>({catalog_id:p.catalog_id,body:p.body,...(p.server?{server:p.server}:{})})));
        await adapter.setItem(pendingKey,serialized,raw);
        if(adapter.getItem(pendingKey)!==serialized)throw new Error('A helyreállítási kérelem tartós mentése nem igazolható. A művelet nem indult el.');
        pending=records;
    }
    const token = () => app.pageToken();
    const current = guard => app.pageCurrent(guard);
    const check = valid => {if(!valid())throw stale;};
    const errorText = error => error === stale ? '' : error.message || 'A művelet nem sikerült.';
    const button = (label, action, attrs='') => `<button type="button" class="btn" data-personal="${escape(action)}" ${attrs}>${escape(label)}</button>`;
    const empty = text => `<p class="whole-muted">${escape(text)}</p>`;
    const notice = (text,retry) => `<div class="personal-notice" role="status"><p>${escape(text)}</p>${retry?button('Újrapróbálás',retry):''}</div>`;
    const option = (value,label,selected) => `<option value="${escape(value)}" ${String(value)===String(selected)?'selected':''}>${escape(label)}</option>`;
    const options = (values,selected) => values.map(value=>option(value,unitLabel(value),selected)).join('');
    const input = (name,label,value='',attrs='') => `<label>${escape(label)}<input name="${escape(name)}" value="${escape(value)}" ${attrs}></label>`;
    const select = (name,label,content) => `<label>${escape(label)}<select name="${name}">${content}</select></label>`;
    const textarea = (name,label,value='') => `<label>${escape(label)}<textarea name="${name}" maxlength="4000" rows="3">${escape(value)}</textarea></label>`;
    const checkbox = (name,label,checked) => `<label class="personal-check"><input type="checkbox" name="${name}" ${checked?'checked':''}>${escape(label)}</label>`;
    const dataItems = data => Array.isArray(data) ? data : data?.items || [];
    const targetTitle = target => target?.title || 'Megőrzött tartalom';
    function legacyView(observations) {
        const labels={read_it:'Korábban használt / olvasott',reading_dates:'Korábbi dátumok',series:'Eredeti sorozat',issue_no:'Eredeti sorszám',rating:'Meglévő értékelés (0–10)'};
        return `<summary>Megőrzött korábbi adatok</summary>${observations.filter(o=>o.raw!=null&&o.raw!==''||o.changed).map(o=>`<p><strong>${escape(labels[o.field]||o.field)}:</strong> ${escape(typeof o.raw==='object'?JSON.stringify(o.raw):String(o.raw))}${o.changed?`<br><small>A katalógusmező azóta módosult. Jelenlegi érték: ${escape(typeof o.current_raw==='object'?JSON.stringify(o.current_raw):String(o.current_raw??'üres'))}. Az eredeti megfigyelés és a korábbi történet megmaradt.</small>`:o.status==='review'?'<br><small>A dátum értelmezése bizonytalan; nem készítettünk belőle új eseményt.</small>':o.status==='converted'?'<br><small>Az egyértelmű dátum előzményként is megmaradt.</small>':''}</p>`).join('')}<details><summary>Technikai forrásadatok</summary><pre class="personal-legacy">${escape(JSON.stringify(observations,null,2))}</pre></details>`;
    }
    function bind(container,handlers) {
        container.addEventListener('click',event=>{const el=event.target.closest('[data-personal]');if(!el||!container.contains(el))return;const handler=handlers[el.dataset.personal];if(handler){event.preventDefault();handler(el,event);}});
    }
    const shelfMode = () => root.catalogClient.info?.shelf_tools===1 ? root.ShelfTools?.mode() || 'normal' : null;
    let lastScope;
    function resetPersonalScope() {
        const scope = root.catalogClient.generation+'-'+shelfMode();
        if (scope===lastScope) return;
        lastScope=scope;
        for (const state of Object.values(pageState)) {
            state.q='';state.offset=0;
            if ('target_id' in state) {state.target_id='';state.target_label='';}
        }
    }
    async function read(path,valid) {
        const mode=shelfMode();
        const suffix=mode && path!=='info' ? (path.includes('?')?'&':'?')+'visibility='+mode : '';
        const response=await root.catalogClient.fetch('/api/tracking/'+path+suffix);check(valid);
        const unsupported=path.startsWith('collections')?'Ez a szerver még nem támogatja a gyűjtemények közös nézetét. Frissítsd a katalógusmotort, majd próbáld újra.':path.startsWith('series-preview')?'Ez a szerver még nem támogatja a meglévő sorozatok összekötését. Frissítsd a katalógusmotort, majd próbáld újra.':'Ez a szerver még nem támogatja a személyes követést. Frissítsd a katalógusmotort, majd próbáld újra.';
        if((path==='info'||path.startsWith('collections')||/^series-preview(?:\?|$)/.test(path))&&(response.status===404||response.status===405))throw new Error(unsupported);
        let data;try{data=await response.json();}catch {check(valid);throw new Error('A szerver válasza nem olvasható.');}check(valid);
        if(!response.ok&&path.startsWith('series-preview')&&response.status===409)throw new Error(data.detail==='Edition links changed. Reopen the preview.'?'A kiadások kapcsolatai közben megváltoztak. Zárd be és nyisd meg újra a sorozatok előnézetét.':'A sorozat forrásadatai közben megváltoztak. Zárd be és nyisd meg újra a sorozatok előnézetét.');
        if(!response.ok)throw new Error(path.startsWith('series-preview/')&&response.status===404?'Ez a sorozat már nem található a forrásban. Zárd be az ablakot, és töltsd újra a sorozatok előnézetét.':response.status===404||response.status===405?unsupported:typeof data.detail==='string'?data.detail:`A betöltés nem sikerült (HTTP ${response.status}).`);
        return data;
    }
    async function info(valid) {
        const generation=root.catalogClient.generation;
        if(infoCache?.generation===generation){await loadPending(valid);check(valid);return infoCache.data;}
        const data=await read('info',valid);check(valid);
        if(typeof data.catalog_id!=='string'||![1,2].includes(data.schema_version)||!data.profiles)throw new Error('A szerver követési sémája nem támogatott. Ehhez a szerverhez újabb kompatibilis kliens szükséges.');
        await loadPending(valid);check(valid);
        infoCache={generation,data};return data;
    }
    function pendingNotice(container,catalogId,refresh) {
        const record=pending.find(p=>p.catalog_id===catalogId);if(!record)return;
        const box=document.createElement('div');box.innerHTML=notice('Egy korábbi mentés eredménye bizonytalan. Az újrapróbálás ugyanazzal a kérelemmel ellenőrzi és fejezi be a műveletet.','retry-pending');container.prepend(box);
        bind(box,{'retry-pending':async el=>{el.disabled=true;const guard=token();const valid=()=>current(guard)&&box.isConnected;try{await send(record,valid);check(valid);await refresh();}catch(error){if(valid()&&error!==stale){box.querySelector('p').textContent=errorText(error);el.disabled=false;}}}});
    }
    async function send(record,valid) {
        check(valid);const descriptor=await info(valid);check(valid);
        if(descriptor.catalog_id!==record.catalog_id)throw new Error('A kérelem másik katalógushoz tartozik. Nyisd meg az eredeti katalógust az ellenőrzéshez.');
        const ownership=await loadPending(valid);check(valid);
        if(!ownership.records.some(p=>sameRecord(p,record)))throw new Error('Ez a függő kérelem már megváltozott vagy lezárult. Töltsd újra az adatokat.');
        let response,data;
        try {
            response=await root.catalogClient.fetch('/api/tracking/commands',{method:'POST',headers:{'Content-Type':'application/json'},body:record.body});
            data=await response.json();
        } catch {throw new Error('A mentés eredménye bizonytalan. Az Újrapróbálás ugyanazzal az azonosítóval biztonságosan ellenőrzi.');}
        const confirmed=response.ok&&data.catalog_id===record.catalog_id&&Object.hasOwn(data,'result');
        const rejected=response.status>=400&&response.status<500;
        if(confirmed||rejected)await persistPending(ownership.records.filter(p=>!sameRecord(p,record)),ownership);
        check(valid);
        if(!confirmed){
            let message=rejected?(response.status===409?'Közben megváltozott az adat. Zárd be az űrlapot, töltsd újra az adatokat, majd ellenőrizd a módosítást.':typeof data.detail==='string'?data.detail:'A megadott adatok nem menthetők.'):'A mentés eredménye bizonytalan. Próbáld újra ugyanazt a kérelmet.';
            if(rejected&&JSON.parse(record.body).operation==='link_legacy_series'){
                const linkingErrors={
                    'Inventory changed after the preview. Reload and review it again.':'A katalógus közben megváltozott. Töltsd újra az előnézetet és ellenőrizd újra a tartalmakat.',
                    'Legacy series changed or was removed. Reload the preview.':'A sorozat forrásadata közben megváltozott vagy eltűnt. Töltsd újra az előnézetet.',
                    'This record changed in another client. Reload before editing.':'A kiválasztott sorozatot közben máshol módosították. Töltsd újra az előnézetet.',
                    'This source is already linked. Select its existing group and reload its revision.':'Ezt a forrást közben már összekötötték. Töltsd újra az előnézetet, és ellenőrizd a hozzá kapcsolt sorozatot.',
                    'A group with this name exists. Explicitly select it or choose a distinct name.':'Már létezik ilyen nevű sorozat. Válaszd ki kifejezetten a meglévőt, vagy adj más nevet az új sorozatnak.',
                    'The selected group was deleted. Reload before linking.':'A kiválasztott sorozatot közben törölték. Töltsd újra az előnézetet.',
                    'Select a series group with the same media family':'Válassz ugyanilyen médiájú sorozatot az összekötéshez.',
                    'Edition links changed. Reopen the preview.':'A kiadások kapcsolatai közben megváltoztak. Töltsd újra az előnézetet.',
                    'A collection supports at most 10000 members':'Egy sorozathoz legfeljebb 10 000 tartalom tartozhat. Ellenőrizd az összekötendő tartalmak számát.',
                    'name must be non-empty text, at most 200 characters':'Adj az új sorozatnak 1–200 karakteres nevet.'
                };
                message=response.status===404||response.status===405?'Ez a szerver még nem támogatja a meglévő sorozatok összekötését. Frissítsd a katalógusmotort, majd próbáld újra.':linkingErrors[data.detail]||(response.status===409?'Az előnézet vagy a kiválasztott sorozat közben megváltozott. Töltsd újra az előnézetet, és hagyd jóvá újra a sorozatot.':'Az összekötés nem menthető. Ellenőrizd a sorozat nevét és a kiválasztott meglévő sorozatot.');
            }
            throw new Error(message);
        }
        return data.result;
    }
    async function command(operation,payload,valid) {
        const descriptor=await info(valid);check(valid);
        const ownership=await loadPending(valid);check(valid);
        if(ownership.records.some(p=>p.catalog_id===descriptor.catalog_id))throw new Error('Előbb ellenőrizd a korábbi bizonytalan mentést az Újrapróbálás gombbal.');
        if(ownership.records.length>=4)throw new Error('Négy katalógusban maradt ellenőrizendő mentés. Előbb zárj le egy korábbi kérelmet az eredeti katalógusban.');
        const record={catalog_id:descriptor.catalog_id,server:root.catalogClient.catalogLabel||root.catalogClient.base||'Katalógus',body:JSON.stringify({request_id:root.CatalogIdentity.uuid(),catalog_id:descriptor.catalog_id,operation,payload})};
        await persistPending([...ownership.records,record],ownership);check(valid);
        try{return await send(record,valid);}catch(error){if(error&&typeof error==='object')error.trackingRecord=record;throw error;}
    }
    function dialog(title,content) {
        const el=document.createElement('dialog');el.className='personal-dialog';el.id='personal-dialog-'+(++dialogCounter);
        el.innerHTML=`<div class="personal-dialog-heading"><h2 id="${el.id}-title" tabindex="-1">${escape(title)}</h2><button class="btn" type="button" data-personal="close" aria-label="Bezárás">×</button></div><div class="personal-dialog-body">${content}</div>`;
        el.setAttribute('aria-labelledby',el.id+'-title');document.body.appendChild(el);
        const guard=token();const valid=()=>current(guard)&&el.isConnected&&el.open;
        el.personalValid=valid;el.addEventListener('close',()=>el.remove(),{once:true});
        bind(el,{close:()=>el.close()});el.showModal();el.querySelector('h2').focus();return el;
    }
    function dateFields(name,date) {
        date=date || usageDate('unknown',null);
        let value=date.value || '';
        if(date.precision==='instant'&&value){const parsed=new Date(value);if(Number.isFinite(parsed.getTime()))value=new Date(parsed.getTime()-parsed.getTimezoneOffset()*60000).toISOString().slice(0,19);}
        return `<fieldset class="personal-date" data-date-name="${name}" data-date-original="${escape(JSON.stringify(date))}" data-date-input="${escape(value)}"><legend>${name==='occurred'?'Használat dátuma':name==='started'?'Kezdés':'Befejezés'}</legend>${select(name+'_precision','Pontosság',[['unknown','Ismeretlen'],['year','Év'],['month','Hónap'],['day','Nap'],['instant','Pontos idő']].map(([precision,label])=>option(precision,label,date.precision)).join(''))}${input(name+'_value','Dátum',value, 'data-date-value="'+name+'"')}<small>A pontos idő az eszköz időzónájában adható meg: ${escape(Intl.DateTimeFormat().resolvedOptions().timeZone)}.</small></fieldset>`;
    }
    function setupDates(form) {
        for(const field of form.querySelectorAll('[data-date-value]')){
            const precision=form.elements[field.dataset.dateValue+'_precision'];
            const update=()=>{const p=precision.value;field.disabled=p==='unknown';field.required=p!=='unknown';field.type=p==='day'?'date':p==='month'?'month':p==='instant'?'datetime-local':p==='year'?'number':'text';field.placeholder=p==='year'?'2026':'';if(p==='year'){field.min='1';field.max='9999';field.step='1';}else{field.removeAttribute('min');field.removeAttribute('max');field.step='any';}};
            if(!precision.dataset.personalDateBound){precision.dataset.personalDateBound='true';precision.addEventListener('change',()=>{field.value='';update();});}update();
        }
    }
    function parseDate(form,name) {
        const precision=form.elements[name+'_precision'].value;let value=form.elements[name+'_value'].value;
        const source=form.querySelector(`[data-date-name="${name}"]`);if(source?.dataset.dateOriginal){const original=JSON.parse(source.dataset.dateOriginal);if(precision===original.precision&&(value===source.dataset.dateInput||precision==='instant'&&new Date(value).getTime()===new Date(source.dataset.dateInput).getTime()))return original;}
        if(precision==='year'&&!/^\d{4}$/.test(value))throw new Error('Az év négy számjegyből álljon.');
        if(precision==='instant')return instantUsageDate(value);
        return usageDate(precision,value);
    }
    function formDialog(title,fields,onSave,onDone,saveLabel='Mentés') {
        const el=dialog(title,`<form class="personal-form">${fields}<p class="personal-form-error" role="alert" hidden></p><div class="whole-actions"><button class="btn btn-primary" type="submit">${escape(saveLabel)}</button>${button('Mégse','close')}</div></form>`);
        const form=el.querySelector('form');setupDates(form);let busy=false,uncertainRecord=null;
        form.addEventListener('submit',async event=>{
            event.preventDefault();if(busy||!el.personalValid())return;busy=true;
            const errorBox=form.querySelector('.personal-form-error');errorBox.hidden=true;
            const controls=[...form.querySelectorAll('button,input,select,textarea')];
            try {
                // Read fields before disabling; form values remain stable during uncertain retry.
                const submission=uncertainRecord?()=>send(uncertainRecord,el.personalValid):onSave;
                const resultPromise=submission(form,el.personalValid);
                controls.forEach(control=>control.disabled=true);
                const result=await resultPromise;check(el.personalValid);
                el.close();if(onDone)await onDone(result);
            } catch(error) {
                if(el.personalValid()&&error!==stale){
                    errorBox.hidden=false;errorBox.textContent=errorText(error);
                    const ownedRecord=uncertainRecord||error.trackingRecord;
                    uncertainRecord=ownedRecord&&pending.some(p=>sameRecord(p,ownedRecord))?ownedRecord:null;
                    controls.forEach(control=>control.disabled=!!uncertainRecord&&control.type!=='submit'&&control.dataset.personal!=='close');
                    form.querySelector('[type=submit]').textContent=uncertainRecord?'Azonos kérelem újrapróbálása':saveLabel;
                    if(!uncertainRecord)setupDates(form);
                }
            } finally {busy=false;}
        });
        return el;
    }
    function progressText(cycle) {
        const p=cycle.progress || {};
        const amount=p.amount ?? null,total=p.total ?? cycle.total;
        if(amount===null||amount===undefined)return `${p.session_count || 0} alkalom${p.up_to_date?' · Utolérve':''}`;
        return `${amount}${total!=null?' / '+total:''} ${unitLabel(p.unit||cycle.unit)}${p.percent!=null?' · '+Math.round(p.percent)+'%':''}${p.up_to_date?' · Utolérve':''}`;
    }
    function cycleCard(cycle,target) {
        return `<article class="personal-row"><div><div class="personal-title">${cover(target)}<div><strong>${escape(targetTitle(target))}</strong>${cycle.label?`<small>${escape(cycle.label)}</small>`:''}</div></div><p>${escape(states[cycle.status] || cycle.status)} · ${escape(progressText(cycle))}</p>${cycle.progress?.percent!=null?`<progress max="100" value="${Math.min(100,Number(cycle.progress.percent))}" aria-label="${escape(targetTitle(target))}"></progress>`:''}${cycle.progress?.next_component_id?'<small>A következő rész a részlistában látható.</small>':''}</div><div class="whole-actions">${button('Megnyitás','cycle',`data-id="${escape(cycle.id)}" data-target="${escape(target.id)}"`)}</div></article>`;
    }
    function cover(target) {
        const path=target?.cover_image;
        const symbols={book:'📖',comic:'▤',movie:'▶',game:'◉',music:'♫',board_game:'⚄'};
        const fallback=`<span aria-hidden="true">${symbols[target?.media_type]||'◇'}</span>`;
        if(typeof path!=='string'||!path)return `<span class="personal-cover">${fallback}</span>`;
        try{root.catalogClient.mediaPath(path);}catch{return `<span class="personal-cover">${fallback}</span>`;}
        return `<span class="personal-cover">${fallback}<img data-catalog-media="${escape(path)}" alt="" loading="lazy"></span>`;
    }
    function entryRow(entry,target,includeTarget=true) {
        return `<article class="personal-row"><div><strong>${escape(includeTarget?targetTitle(target):entry.kind==='completed'?'Befejezés':'Alkalom')}</strong><p>${escape(dateLabel(entry.occurred))} · ${entry.kind==='completed'?'Befejezés':'Alkalom'}${entry.duration_seconds!=null?' · '+escape(entry.duration_seconds)+' másodperc':''}${entry.component_id?' · Rész teljesítése':''}</p>${entry.note?`<p class="personal-note">${escape(entry.note)}</p>`:''}</div><div class="whole-actions">${includeTarget?button('Saját történet','target',`data-id="${escape(target.id)}"`):''}${button('Javítás','entry',`data-id="${escape(entry.id)}"`)}${button('Törlés','delete-entry',`data-id="${escape(entry.id)}"`)}</div></article>`;
    }
    const collectionKindLabel = record => record.owner_kind==='list'?(record.kind==='goal'?'Teljesítési cél':'Szabad összeállítás'):({series:'Sorozat',season:'Évad',arc:'Történeti ív',franchise:'Franchise'}[record.kind]||'Sorozati kapcsolat');
    const sourceFieldLabel = field => field==='series_group'?'Sorozatcsoport':'Sorozat';
    const rawLabel = value => value==null?'Nincs megadva':typeof value==='object'?JSON.stringify(value):String(value)===''?'Üres érték':String(value);
    function sourceContext(sources) {
        if(!Array.isArray(sources)||!sources.length)return '';
        return `<div class="personal-source-context">${sources.map(source=>`<small><span class="personal-source-text">${escape(sourceFieldLabel(source.source_field))}: ${escape(rawLabel(source.source_field==='series_group'&&Object.hasOwn(source,'series_group')?source.series_group:source.series))}</span>${Object.hasOwn(source,'issue_no')?`<span class="personal-source-text">Eredeti sorszám: ${escape(rawLabel(source.issue_no))}</span>`:''}</small>`).join('')}</div>`;
    }
    function collectionCard(record) {
        const isList=record.owner_kind==='list';
        return `<article class="whole-card personal-collection-card" data-owner-kind="${isList?'list':'group'}"><span class="personal-collection-badge">${isList?'Saját lista':'Sorozat'}</span><h3>${escape(record.name)}</h3>${record.description?`<p class="personal-note">${escape(record.description)}</p>`:''}<p>${escape(collectionKindLabel(record))}${isList&&record.kind==='goal'?` · ${Number(record.completed||0)} / ${Number(record.total||0)} · Valaha teljesítve`:` · ${Number(record.total||0)} tartalom`}${isList?'':` · ${record.state==='ended'?'Lezárt':'Folyamatban'}${record.known_complete?' · A részlista teljesen ismert':''}`}${record.archived?' · Archivált':''}</p>${sourceContext(record.legacy_series_sources)}${button(isList?'Lista megnyitása':'Sorozat megnyitása',isList?'list':'group',`data-id="${escape(record.id)}"`)}</article>`;
    }
    function filters(page) {
        const state=pageState[page];
        const types=[['','Minden média'],['book','Könyv / hangoskönyv'],['comic','Képregény / manga'],['movie','Film / TV / anime'],['game','Videojáték'],['music','Zene'],['board_game','Társas- / kártyajáték']];
        return `<form id="personal-filters" class="personal-filters">${input('q','Keresés',state.q,'type="search" maxlength="300"')}${page!=='collections'?select('media_type','Média',types.map(([v,l])=>option(v,l,state.media_type)).join('')):select('kind','Típus',[['all','Mind'],['group','Sorozatok'],['list','Saját listák']].map(([v,l])=>option(v,l,state.kind)).join(''))}${page==='history'?select('dated','Dátum',[['','Minden dátum'],['known','Ismert dátum'],['unknown','Ismeretlen dátum']].map(([v,l])=>option(v,l,state.dated)).join(''))+input('date_from','Ettől a naptól',state.date_from,'type="date"')+input('date_to','Eddig a napig',state.date_to,'type="date"'):''}${page==='progress'?select('status','Állapot',option('','Minden állapot',state.status)+Object.entries(states).map(([v,l])=>option(v,l,state.status)).join('')):''}${page==='collections'?select('archived','Saját listák állapota',option('false','Aktív',state.archived)+option('true','Archivált',state.archived)):''}<button class="btn" type="submit">Szűrés</button></form>`;
    }
    const methods={
        renderPersonalPage(page) {
            resetPersonalScope();
            const groups = page==='collections' && root.catalogClient.info?.shelf_tools===1
                ? '<button class="btn" type="button" onclick="app.openDynamicGroups()">Dinamikus csoportok</button>' : '';
            const names={history:['Előzmények','Minden alkalom a saját dátumával, a korábbi folyamatok megőrzésével.'],progress:['Haladás','Folytasd a használatot, vagy indíts külön új folyamatot.'],collections:['Gyűjtemények','Sorozatok és saját listák közös helyen, saját sorrenddel és megjegyzésekkel. A korábbi sorozatmezőket a „Meglévő sorozatok összekötése” gombbal nézheted át és kapcsolhatod össze.']};
            const scope=pageState[page].target_id?`<div class="personal-notice">Tartalom: <strong id="personal-target-label">${shelfMode()?'Kiválasztott tétel':escape(pageState[page].target_label)}</strong> ${button('Összes tartalom','clear-target')}</div>`:'';
            return `<section class="whole-page personal-page"><header class="whole-heading"><div><h2>${names[page][0]}</h2><p>${names[page][1]}</p></div><div class="whole-actions">${this.shelfModeAction?.()||''}${groups}${page==='collections'?button('+ Új lista','new-list')+button('+ Új sorozat','new-group')+button('Meglévő sorozatok összekötése','legacy-series')+button('Sorozatok kezelése','groups'):button('+ Gyors rögzítés','quick')}</div></header>${scope}${filters(page)}<div id="personal-notices" aria-live="polite"></div><div id="personal-content">${empty('Betöltés…')}</div><div id="personal-pagination" class="whole-actions"></div></section>`;
        },
        async loadPersonalPage() {
            app=this;const page=this.currentPage,state=pageState[page];if(!state)return;
            const guard=token(),request=++serial,valid=()=>current(guard)&&request===serial;
            const container=document.getElementById('personal-content');if(!container)return;
            container.innerHTML=empty('Betöltés…');document.getElementById('personal-notices').innerHTML='';
            try {
                const descriptor=await info(valid);check(valid);
                const query=new URLSearchParams({limit:'30',offset:String(state.offset)});for(const [key,value]of Object.entries(state))if(key!=='offset'&&key!=='target_label'&&value)query.set(key,value);
                const data=await read(page+'?'+query,valid);check(valid);
                const rows=dataItems(data);this.personalRows=rows;
                const label=document.getElementById('personal-target-label');
                if(label && rows[0]?.target) label.textContent=targetTitle(rows[0].target);
                if(page==='history')container.innerHTML=rows.length?rows.map(row=>entryRow(row,row.target)).join(''):empty('Nincs a szűrésnek megfelelő előzmény. A Gyors rögzítéssel korábbi vagy ismeretlen dátumú alkalmat is felvehetsz.');
                if(page==='progress')container.innerHTML=rows.length?rows.map(row=>cycleCard(row,row.target)).join(''):empty('Nincs a szűrésnek megfelelő folyamat. Egy tartalom saját történeténél indíthatsz új folyamatot.');
                if(page==='collections')container.innerHTML=rows.length?`<div class="personal-grid">${rows.map(collectionCard).join('')}</div>`:empty('Nincs a szűrésnek megfelelő gyűjtemény. Készíthetsz saját listát vagy sorozatot. A katalógus korábbi sorozatait a „Meglévő sorozatok összekötése” gombbal veheted fel, külön átnézés után.');
                const total=Number(data.total ?? rows.length);document.getElementById('personal-pagination').innerHTML=`${state.offset>0?button('← Előző','previous'):''}<span>${rows.length?state.offset+1:0}–${state.offset+rows.length} / ${total}</span>${state.offset+rows.length<total?button('Továbbiak →','next'):''}`;
                pendingNotice(document.getElementById('personal-notices'),descriptor.catalog_id,()=>this.loadPersonalPage());
            } catch(error){if(valid()&&error!==stale)container.innerHTML=notice(errorText(error),'reload');}
            if(!valid())return;
            const section=document.querySelector('.personal-page');
            if(!section.dataset.bound){section.dataset.bound='true';bind(section,{
                reload:()=>this.loadPersonalPage(),previous:()=>{state.offset=Math.max(0,state.offset-30);this.loadPersonalPage();},next:()=>{state.offset+=30;this.loadPersonalPage();},
                'clear-target':()=>{state.target_id='';state.target_label='';state.offset=0;this.render(page);},
                quick:()=>chooseTarget('Melyik tartalom?',target=>openTarget(target.id,'entry')),
                target:el=>openTarget(el.dataset.id),entry:el=>editEntry(this.personalRows.find(row=>row.id===el.dataset.id),()=>this.loadPersonalPage()),
                'delete-entry':el=>deleteRecord('entry',this.personalRows.find(row=>row.id===el.dataset.id),()=>this.loadPersonalPage()),
                cycle:el=>openTarget(el.dataset.target,'cycle',el.dataset.id),list:el=>openCollection('list',el.dataset.id),group:el=>openCollection('group',el.dataset.id),'new-list':()=>editCollection('list',null,()=>this.loadPersonalPage()),'new-group':()=>editCollection('group',null,()=>this.loadPersonalPage()),groups:()=>openGroups(),'legacy-series':()=>openLegacySeries()
            });section.querySelector('#personal-filters').addEventListener('submit',event=>{event.preventDefault();for(const [key,value]of new FormData(event.currentTarget))state[key]=value;state.offset=0;this.loadPersonalPage();});}
        },
        personalItem(itemId) {app=this;openTarget(itemId,null,null,true);},
        openPersonalTarget(page,target) {resetPersonalScope();pageState[page].target_id=target.id;pageState[page].target_label=targetTitle(target);pageState[page].offset=0;pageState[page].q='';pageState[page].status='';return this.render(page);}
    };
    Object.assign(App.prototype,methods);
    async function chooseTarget(title,onChoose) {
        const el=dialog(title,`<form class="personal-filters">${input('q','Tartalom keresése','','type="search" maxlength="300"')}<button class="btn" type="submit">Keresés</button></form><div class="personal-choices" aria-live="polite"></div>`);
        let searchSerial=0;
        const search=async()=>{const call=++searchSerial;const valid=()=>el.personalValid()&&call===searchSerial;const box=el.querySelector('.personal-choices');box.innerHTML=empty('Keresés…');try{await info(valid);check(valid);const data=await read('targets?limit=30&q='+encodeURIComponent(el.querySelector('input').value),valid);check(valid);const targets=dataItems(data);box.innerHTML=targets.length?targets.map((target,index)=>button(target.title,'choose',`data-index="${index}"`)).join('')+empty(`${targets.length} / ${Number(data.total ?? targets.length)} találat. Szűkítsd a keresést, ha a tartalom nem látszik.`):empty('Nincs találat. Nem birtokolt tartalmat a Katalógusban, „Nincs meg” állapottal vehetsz fel.');box.onclick=event=>{const choice=event.target.closest('[data-index]');if(choice){el.close();onChoose(targets[Number(choice.dataset.index)]);}};}catch(error){if(valid()&&error!==stale)box.innerHTML=notice(errorText(error),'retry-search');}};
        el.querySelector('form').addEventListener('submit',event=>{event.preventDefault();search();});bind(el,{'retry-search':search});search();
    }
    function attachComponentPicker(formDialog,fieldName,targetId,excludedId) {
        const field=formDialog.querySelector(`[name="${fieldName}"]`);if(!field)return;
        const control=document.createElement('button');control.type='button';control.className='btn';control.textContent='Keresés az összes rész között';field.parentElement.appendChild(control);
        control.addEventListener('click',()=>{
            const picker=dialog('Rész keresése',`<form class="personal-filters">${input('q','Rész címe','','type="search" maxlength="300"')}<button class="btn" type="submit">Keresés</button></form><div class="personal-choices"></div>`);let offset=0,revision=0;
            const load=async()=>{const call=++revision,valid=()=>picker.personalValid()&&call===revision;const box=picker.querySelector('.personal-choices');try{const data=await read('targets/'+encodeURIComponent(targetId)+'/components?limit=50&offset='+offset+'&q='+encodeURIComponent(picker.querySelector('input').value),valid);check(valid);const choices=dataItems(data).filter(c=>c.id!==excludedId);box.innerHTML=choices.map((c,i)=>button(c.title,'choose',`data-index="${i}"`)).join('')+`<div class="whole-actions">${offset?button('← Előző','previous'):''}<span>${offset+dataItems(data).length} / ${Number(data.total)}</span>${offset+dataItems(data).length<Number(data.total)?button('További részek →','next'):''}</div>`;box.onclick=event=>{const el=event.target.closest('[data-personal]');if(!el)return;if(el.dataset.personal==='choose'){const c=choices[Number(el.dataset.index)];if(![...field.options].some(o=>o.value===c.id))field.add(new Option(c.title,c.id));field.value=c.id;picker.close();}if(el.dataset.personal==='previous'){offset=Math.max(0,offset-50);load();}if(el.dataset.personal==='next'){offset+=50;load();}};}catch(error){if(valid()&&error!==stale)box.innerHTML=notice(errorText(error),'retry-component-picker');}};
            picker.querySelector('form').addEventListener('submit',event=>{event.preventDefault();offset=0;load();});bind(picker,{'retry-component-picker':load});load();
        });
    }
    async function openTarget(id,action,cycleId,byItem=false) {
        const el=dialog('Saját történet',empty('Betöltés…'));let detail,revision=0,componentOffset=0,componentQuery='';
        const refresh=async()=>{
            const call=++revision,valid=()=>el.personalValid()&&call===revision;const box=el.querySelector('.personal-dialog-body');
            try {
                const descriptor=await info(valid);check(valid);detail=await read((byItem?'items/':'targets/')+encodeURIComponent(id),valid);check(valid);
                let componentTotal=Number(detail.counts?.components??detail.components?.length??0);
                if(componentOffset||componentQuery||componentTotal>200){const parts=await read('targets/'+encodeURIComponent(detail.target.id)+'/components?limit=200&offset='+componentOffset+'&q='+encodeURIComponent(componentQuery),valid);check(valid);detail.components=dataItems(parts);componentTotal=Number(parts.total);}
                const t=detail.target,p=t.profile||{},cycles=detail.cycles||[],entries=detail.entries||[];
                el.querySelector('h2').textContent=targetTitle(t);
                box.innerHTML=`<p class="whole-muted">${escape(p.label || p.id || t.media_type)}${t.item_id==null?' · A katalóguspéldány már nincs meg':''}</p><div class="whole-actions">${p.can_track?button('+ Alkalom / befejezés','new-entry')+button('+ Új folyamat','new-cycle'):empty('Ehhez a tartalomhoz használati követés nincs. Saját listákon szerepelhet.')}${button('Listatagságok','memberships')}${button('Sorozati kapcsolatok','target-groups')}${button('Követési értelmezés','profile')}${button('Másik kiadás kapcsolása','link-edition')}</div>${p.can_track?`<section class="personal-section"><h3>Folyamatok</h3>${cycles.length?cycles.map(cycle=>cycleCard(cycle,t)).join(''):empty('Még nincs folyamat. Egy új folyamat megőrzi a korábbiakat.')}<h3>Előzmények</h3>${entries.length?entries.map(entry=>entryRow(entry,t,false)).join(''):empty('Még nincs rögzített alkalom.')}</section>`:''}${p.component_kinds?.length?`<section class="personal-section"><h3>Részek</h3><p>Csak az itt kézzel megadott részeket számoljuk; nem keletkezik új katalóguspéldány.</p>${button('+ Rész','new-component')}${(detail.components || []).map(component=>`<div class="personal-row"><div><strong>${escape(component.title)}</strong><small>${escape(unitLabel(component.kind))}${!component.required?' · opcionális':''}${!component.available?' · nem elérhető':''}</small></div>${button('Szerkesztés','component',`data-id="${escape(component.id)}"`)}</div>`).join('')}</section>`:''}${detail.legacy?.length?`<details class="personal-section"><summary>Megőrzött korábbi adatok</summary><pre class="personal-legacy">${escape(JSON.stringify(detail.legacy,null,2))}</pre></details>`:''}`;
                pendingNotice(box,descriptor.catalog_id,refresh);
                if(t.profile_metadata_changed){const warning=document.createElement('p');warning.className='personal-notice';warning.textContent='A katalógus médiabeállítása azóta megváltozott. A már rögzített történet és mértékegységei az eredeti követési értelmezéssel maradnak meg.';box.prepend(warning);}
                if(p.can_track){const nav=document.createElement('div');nav.className='personal-notice whole-actions';nav.innerHTML=`${button('Minden előzmény ('+Number(detail.counts?.entries??entries.length)+')','target-history')}${button('Minden folyamat ('+Number(detail.counts?.cycles??cycles.length)+')','target-progress')}<small>Az adatlapon legfeljebb 50 alkalom és 50 folyamat látható; a teljes történet lapozható.</small>`;box.querySelector('.personal-section')?.prepend(nav);}
                const structure=[...box.querySelectorAll('h3')].find(h=>h.textContent==='Részek')?.closest('section');
                if(structure){const tools=document.createElement('div');tools.innerHTML=`<form class="personal-filters">${input('q','Részek keresése',componentQuery,'type="search" maxlength="300"')}<button class="btn" type="submit">Keresés</button></form><div class="whole-actions">${componentOffset?button('← Előző részek','component-previous'):''}<span>${detail.components.length?componentOffset+1:0}–${componentOffset+detail.components.length} / ${componentTotal} rész</span>${componentOffset+detail.components.length<componentTotal?button('További részek →','component-next'):''}</div>`;structure.insertBefore(tools,structure.querySelector('[data-personal=new-component]'));tools.querySelector('form').addEventListener('submit',event=>{event.preventDefault();componentQuery=event.currentTarget.elements.q.value;componentOffset=0;refresh();});}
                const legacy=box.querySelector('.personal-legacy')?.closest('details');if(legacy)legacy.innerHTML=legacyView(detail.legacy);
                box.onclick=event=>{
                    const control=event.target.closest('[data-personal]');if(!control)return;const name=control.dataset.personal;
                    if(name==='new-entry')editEntry(null,refresh,detail);
                    if(name==='new-cycle')editCycle(null,detail,refresh);
                    if(name==='entry')editEntry(entries.find(e=>e.id===control.dataset.id),refresh,detail);
                    if(name==='delete-entry')deleteRecord('entry',entries.find(e=>e.id===control.dataset.id),refresh);
                    if(name==='cycle')openCycle(control.dataset.id,detail,refresh);
                    if(name==='new-component')editComponent(null,detail,refresh);
                    if(name==='component')editComponent((detail.components||[]).find(c=>c.id===control.dataset.id),detail,refresh);
                    if(name==='memberships')memberships('list',detail,refresh);
                    if(name==='target-groups')memberships('group',detail,refresh);
                    if(name==='profile')editProfile(detail,descriptor,refresh);
                    if(name==='link-edition')linkEdition(detail,refresh);
                    if(name==='target-history')app.openPersonalTarget('history',t);
                    if(name==='target-progress')app.openPersonalTarget('progress',t);
                    if(name==='component-previous'){componentOffset=Math.max(0,componentOffset-200);refresh();}
                    if(name==='component-next'){componentOffset+=200;refresh();}
                };
                if(action){const initial=action;action=null;if(initial==='entry')editEntry(null,refresh,detail);else if(initial==='cycle'&&cycleId)openCycle(cycleId,detail,refresh);}
            }catch(error){if(valid()&&error!==stale)box.innerHTML=notice(errorText(error),'retry-target');}
        };
        bind(el,{'retry-target':refresh});refresh();
    }
    function editEntry(entry,refresh,detail) {
        const begin=async()=>{
            if(!detail){const guard=token(),valid=()=>current(guard);try{detail=await read('targets/'+encodeURIComponent(entry.target_id||entry.target?.id),valid);check(valid);}catch(error){if(error!==stale)dialog('Betöltési hiba',notice(errorText(error)));return;}}
            const t=detail.target,profile=t.profile||{},cycles=detail.cycles||[],components=detail.components||[];
            if(entry?.cycle_id&&!cycles.some(c=>c.id===entry.cycle_id))cycles.push({id:entry.cycle_id,label:'Korábban kiválasztott folyamat'});
            if(entry?.component_id&&!components.some(c=>c.id===entry.component_id))components.push({id:entry.component_id,title:'Korábban kiválasztott rész'});
            const fields=select('kind','Bejegyzés',option('session','Használati alkalom',entry?.kind)+((profile.can_complete||components.length)?option('completed','Befejezés / rész teljesítése',entry?.kind):''))+select('cycle_id','Folyamat',option('','Önálló történeti bejegyzés',entry?.cycle_id)+cycles.map(c=>option(c.id,c.label||states[c.status]+' · '+unitLabel(c.unit),entry?.cycle_id)).join(''))+select('component_id','Rész',option('','Teljes tartalom',entry?.component_id)+components.map(c=>option(c.id,c.title,entry?.component_id)).join(''))+dateFields('occurred',entry?.occurred)+input('duration_seconds','Tényleges időtartam (másodperc, opcionális)',entry?.duration_seconds??'','type="number" min="0" step="any"')+textarea('note','Saját megjegyzés',entry?.note);
            const formEl=formDialog(entry?.id?'Bejegyzés javítása':'Alkalom rögzítése',fields,(form,valid)=>{
                const payload={target_id:t.id,cycle_id:form.elements.cycle_id.value||null,component_id:form.elements.component_id.value||null,kind:form.elements.kind.value,occurred:parseDate(form,'occurred'),duration_seconds:form.elements.duration_seconds.value===''?null:Number(form.elements.duration_seconds.value),note:form.elements.note.value};
                if(payload.component_id&&payload.kind!=='completed')throw new Error('Rész teljesítéséhez válaszd a Befejezés bejegyzést.');
                if(payload.kind==='completed'&&!profile.can_complete&&!payload.component_id)throw new Error('Ennél a médiánál alkalmat vagy egy megadott rész teljesítését rögzítheted.');
                if(entry?.id)Object.assign(payload,{id:entry.id,expected_revision:entry.revision});return command(entry?.id?'update_entry':'create_entry',payload,valid);
            },refresh);
            if(Number(detail.counts?.components||0)>200)attachComponentPicker(formEl,'component_id',t.id);
        };begin();
    }
    function editCycle(cycle,detail,refresh) {
        const p=detail.target.profile||{},allowed=p.allowed_units||[];
        if(!allowed.length){dialog('Folyamat',empty('Ez a követési értelmezés nem támogat folyamatot.'));return;}
        const statuses=Object.entries(states).filter(([id])=>id!=='completed'||p.can_complete&&!p.recurring);
        formDialog(cycle?'Folyamat módosítása':'Új, külön folyamat',input('label','Elnevezés (opcionális)',cycle?.label,'maxlength="300"')+select('unit','Elsődleges egység',options(allowed,cycle?.unit||allowed[0]))+select('status','Állapot',statuses.map(([id,label])=>option(id,label,cycle?.status||'active')).join(''))+input('total','Összes mennyiség (üres = ismeretlen)',cycle?.total??'','type="number" min="0" step="any"')+dateFields('started',cycle?.started)+dateFields('ended',cycle?.ended)+empty('Az új folyamat nem írja felül a korábbi haladást és alkalmakat.'),(form,valid)=>{
            const payload={target_id:detail.target.id,label:form.elements.label.value,unit:form.elements.unit.value,status:form.elements.status.value,total:form.elements.total.value===''?null:Number(form.elements.total.value),started:parseDate(form,'started'),ended:parseDate(form,'ended')};if(cycle)Object.assign(payload,{id:cycle.id,expected_revision:cycle.revision});return command(cycle?'update_cycle':'create_cycle',payload,valid);
        },refresh);
    }
    async function openCycle(id,detail,refreshTarget) {
        const el=dialog('Folyamat',empty('Betöltés…'));let version=0,checkpointOffset=0,componentOffset=0;
        const refresh=async()=>{
            const call=++version,valid=()=>el.personalValid()&&call===version;const box=el.querySelector('.personal-dialog-body');
            try {
                const data=await read('cycles/'+encodeURIComponent(id),valid);check(valid);const cycle=data.cycle||data,progress=data.progress||cycle.progress||{};cycle.progress=progress;
                const checkpointPage=await read('cycles/'+encodeURIComponent(id)+'/checkpoints?limit=50&offset='+checkpointOffset,valid);check(valid);const checkpoints=dataItems(checkpointPage),checkpointTotal=Number(checkpointPage.total);
                let components=data.components||detail.components||[],componentTotal=Number(detail.counts?.components??components.length);
                if(componentTotal>200||componentOffset){const partPage=await read('targets/'+encodeURIComponent(detail.target.id)+'/components?limit=200&offset='+componentOffset,valid);check(valid);components=dataItems(partPage);componentTotal=Number(partPage.total);}
                box.innerHTML=`<h3>${escape(cycle.label||'Névtelen folyamat')}</h3><p>${escape(states[cycle.status])} · ${escape(progressText(cycle))}</p>${Object.entries(progress.values||{}).map(([unit,value])=>`<p>${escape(unitLabel(unit))}: <strong>${escape(value.amount)}</strong> · ${escape(dateLabel(value.occurred))}</p>`).join('')}<div class="whole-actions">${button('Állapot és adatok','edit-cycle')}${detail.target.profile.allowed_units.some(unit=>unit!=='session')?button('+ Haladás','checkpoint'):''}${button('+ Alkalom','session')}</div><h3>Haladási pontok</h3><p>A megadott érték az elért állás; a különböző egységeket nem váltjuk át.</p>${checkpoints.map(cp=>`<div class="personal-row"><div><strong>${escape(cp.amount)} ${escape(unitLabel(cp.unit))}</strong><p>${escape(dateLabel(cp.occurred))}</p>${cp.note?`<p>${escape(cp.note)}</p>`:''}</div><div class="whole-actions">${button('Javítás','edit-checkpoint',`data-id="${escape(cp.id)}"`)}${button('Törlés','delete-checkpoint',`data-id="${escape(cp.id)}"`)}</div></div>`).join('')||empty('Még nincs haladási pont.')}${components.length?`<h3>Részek ebben a folyamatban</h3><form id="personal-bulk"><div class="personal-components">${components.filter(c=>c.available).map(c=>`<label class="personal-check"><input type="checkbox" name="components" value="${escape(c.id)}" ${(progress.completed_component_ids||[]).includes(c.id)?'disabled checked':''}><span>${escape(c.title)}${(progress.completed_component_ids||[]).includes(c.id)?' · teljesítve':progress.next_component_id===c.id?' · következő':''}</span></label>`).join('')}</div><button class="btn" type="submit">Kijelölt részek teljesítésének előnézete</button></form>`:''}`;
                const after=async()=>{await refresh();if(el.personalValid())await refreshTarget();};
                const checkpointHeading=[...box.querySelectorAll('h3')].find(h=>h.textContent==='Haladási pontok');checkpointHeading?.insertAdjacentHTML('afterend',`<div class="whole-actions">${checkpointOffset?button('← Előző pontok','checkpoint-previous'):''}<span>${checkpoints.length?checkpointOffset+1:0}–${checkpointOffset+checkpoints.length} / ${checkpointTotal} pont</span>${checkpointOffset+checkpoints.length<checkpointTotal?button('További haladási pontok →','checkpoint-next'):''}</div>`);
                box.querySelector('#personal-bulk')?.insertAdjacentHTML('beforebegin',`<div class="whole-actions">${componentOffset?button('← Előző részek','component-previous'):''}<span>${components.length?componentOffset+1:0}–${componentOffset+components.length} / ${componentTotal} rész</span>${componentOffset+components.length<componentTotal?button('További részek →','component-next'):''}</div>`);
                box.onclick=event=>{const control=event.target.closest('[data-personal]');if(!control)return;const action=control.dataset.personal;if(action==='edit-cycle')editCycle(cycle,detail,after);if(action==='checkpoint')editCheckpoint(null,cycle,detail,after);if(action==='edit-checkpoint')editCheckpoint(checkpoints.find(c=>c.id===control.dataset.id),cycle,detail,after);if(action==='delete-checkpoint')deleteRecord('checkpoint',checkpoints.find(c=>c.id===control.dataset.id),after);if(action==='session')editEntry({target_id:detail.target.id,cycle_id:cycle.id,kind:'session'},after,detail);if(action==='checkpoint-previous'){checkpointOffset=Math.max(0,checkpointOffset-50);refresh();}if(action==='checkpoint-next'){checkpointOffset+=50;refresh();}if(action==='component-previous'){componentOffset=Math.max(0,componentOffset-200);refresh();}if(action==='component-next'){componentOffset+=200;refresh();}};
                box.querySelector('#personal-bulk')?.addEventListener('submit',event=>{event.preventDefault();const ids=new FormData(event.currentTarget).getAll('components');if(!ids.length)return;formDialog('Kijelölt részek teljesítése',`<p>${ids.length} ismert részt jelölsz készre:</p><ul>${components.filter(c=>ids.includes(c.id)).map(c=>`<li>${escape(c.title)}</li>`).join('')}</ul>`+dateFields('occurred')+textarea('note','Megjegyzés'),(form,guard)=>command('bulk_complete',{cycle_id:cycle.id,component_ids:ids,occurred:parseDate(form,'occurred'),note:form.elements.note.value},guard),after);});
            }catch(error){if(valid()&&error!==stale)box.innerHTML=notice(errorText(error),'retry-cycle');}
        };bind(el,{'retry-cycle':refresh});refresh();
    }
    function editCheckpoint(checkpoint,cycle,detail,refresh) {
        formDialog(checkpoint?'Haladási pont javítása':'Haladás rögzítése',select('unit','Egység',options(detail.target.profile.allowed_units.filter(unit=>unit!=='session'||checkpoint?.unit==='session'),checkpoint?.unit||cycle.unit))+input('amount','Elért állás',checkpoint?.amount??'','type="number" min="0" step="any" required')+dateFields('occurred',checkpoint?.occurred)+textarea('note','Megjegyzés',checkpoint?.note),(form,valid)=>{
            const payload={cycle_id:cycle.id,unit:form.elements.unit.value,amount:Number(form.elements.amount.value),occurred:parseDate(form,'occurred'),note:form.elements.note.value};if(checkpoint)Object.assign(payload,{id:checkpoint.id,expected_revision:checkpoint.revision});return command(checkpoint?'update_checkpoint':'create_checkpoint',payload,valid);
        },refresh);
    }
    function deleteRecord(kind,record,refresh) {
        if(!record?.id)return;
        formDialog('Téves rögzítés törlése',`<p>A bejegyzés kikerül a személyes előzményből és a haladásból. A törlés ezen a képernyőn visszavonható.</p>`,(_,valid)=>command('delete_'+kind,{id:record.id,expected_revision:record.revision},valid),async result=>{
            await refresh();
            const revision=result?.revision??result?.[kind]?.revision;
            if(!Number.isInteger(revision))return;
            const el=dialog('Rögzítés törölve',`<p>A törlés megtörtént.</p>${button('Törlés visszavonása','undo')}<p class="personal-form-error" role="alert"></p>`);
            bind(el,{undo:async control=>{control.disabled=true;try{await command('restore_'+kind,{id:record.id,expected_revision:revision},el.personalValid);check(el.personalValid);el.close();await refresh();}catch(error){if(el.personalValid()&&error!==stale){el.querySelector('.personal-form-error').textContent=errorText(error);control.disabled=false;}}}});
        });
    }
    function editComponent(component,detail,refresh) {
        const availableParents=(detail.components||[]).filter(c=>c.id!==component?.id);
        if(component?.parent_id&&!availableParents.some(c=>c.id===component.parent_id))availableParents.push({id:component.parent_id,title:'Korábban kiválasztott szülőrész'});
        const formEl=formDialog(component?'Rész módosítása':'Új rész',input('title','Cím',component?.title,'required maxlength="300"')+select('kind','Rész típusa',options(detail.target.profile.component_kinds,component?.kind))+select('parent_id','Szülőrész',option('','Nincs',component?.parent_id)+availableParents.map(c=>option(c.id,c.title,component?.parent_id)).join(''))+input('position','Sorrend',component?.position??0,'type="number" min="0" step="1" required')+checkbox('required','A teljesítéshez szükséges',component?.required??true)+checkbox('available','Elérhető rész',component?.available??true)+input('duration_seconds','Névleges hossz (másodperc, opcionális)',component?.duration_seconds??'','type="number" min="0" step="any"'),(form,valid)=>{
            const payload={target_id:detail.target.id,title:form.elements.title.value,kind:form.elements.kind.value,parent_id:form.elements.parent_id.value||null,position:Number(form.elements.position.value),required:form.elements.required.checked,available:form.elements.available.checked,duration_seconds:form.elements.duration_seconds.value===''?null:Number(form.elements.duration_seconds.value)};if(component)Object.assign(payload,{id:component.id,expected_revision:component.revision});return command(component?'update_component':'create_component',payload,valid);
        },refresh);
        if(Number(detail.counts?.components||0)>200)attachComponentPicker(formEl,'parent_id',detail.target.id,component?.id);
    }
    function editProfile(detail,descriptor,refresh) {
        const profiles=Array.isArray(descriptor.profiles)?descriptor.profiles:Object.values(descriptor.profiles);
        formDialog('Követési értelmezés',empty('A katalógus médiatípusa, meglévő mezői és értékelése megmarad. A szerver ellenőrzi a választott értelmezés kompatibilitását.')+select('profile_id','Követés',profiles.map(p=>option(p.id,p.label||p.id,detail.target.profile.id)).join('')),(form,valid)=>command('set_profile',{target_id:detail.target.id,expected_revision:detail.target.revision,profile_id:form.elements.profile_id.value},valid),refresh);
    }
    function linkEdition(detail,refresh) {
        chooseTarget('Melyik másik kiadás tartozik ehhez a tartalomhoz?',async target=>{
            if(target.id===detail.target.id){dialog('Kiadások kapcsolása',empty('Ez a tartalom már ugyanahhoz a követési célhoz tartozik.'));return;}
            const guard=token(),valid=()=>current(guard);
            try {
                const other=await read('targets/'+encodeURIComponent(target.id),valid);check(valid);
                formDialog('Kiadások összekapcsolásának előnézete',`<p>Megmaradó követési cél: <strong>${escape(targetTitle(detail.target))}</strong></p><p>Ehhez kapcsolt másik kiadás: <strong>${escape(targetTitle(other.target))}</strong></p><p>A katalóguspéldányok megmaradnak. A szerver csak akkor kapcsolja át a másik kiadást, ha még nincs saját története, része vagy tagsága. Cím vagy ISBN alapján nem kapcsolunk automatikusan.</p>`,(_,guard)=>command('link_targets',{id:detail.target.id,expected_revision:detail.target.revision,other_id:other.target.id,other_expected_revision:other.target.revision},guard),refresh);
            }catch(error){if(valid()&&error!==stale)dialog('Kiadások kapcsolása',notice(errorText(error)));}
        });
    }
    function editCollection(kind,record,refresh) {
        const isList=kind==='list';
        const fields=input('name','Név',record?.name,'required maxlength="300"')+(isList?textarea('description','Leírás',record?.description)+select('kind','Lista fajtája',option('manual','Szabad összeállítás',record?.kind)+option('goal','Teljesítési cél',record?.kind))+empty('A cél a valaha rögzített teljesítést jelzi. A különböző médiákhoz nem készül súlyozott összesítés.'):select('kind','Kapcsolat', [['series','Sorozat'],['season','Évad'],['arc','Történeti ív'],['franchise','Franchise']].map(([v,l])=>option(v,l,record?.kind)).join(''))+select('state','Állapot',option('ongoing','Folyamatban',record?.state)+option('ended','Lezárt',record?.state))+checkbox('known_complete','A részek listája teljesen ismert',record?.known_complete));
        formDialog(record?'Adatok módosítása':isList?'Új saját lista':'Új sorozati kapcsolat',fields,(form,valid)=>{
            const payload={name:form.elements.name.value,kind:form.elements.kind.value};if(isList)payload.description=form.elements.description.value;else Object.assign(payload,{state:form.elements.state.value,known_complete:form.elements.known_complete.checked});if(record)Object.assign(payload,{id:record.id,expected_revision:record.revision});return command((record?'update_':'create_')+kind,payload,valid);
        },refresh);
    }
    async function openCollection(kind,id) {
        const isList=kind==='list',el=dialog(isList?'Saját lista':'Sorozati kapcsolat',empty('Betöltés…'));let version=0,offset=0;
        el.addEventListener('close',()=>root.queueMicrotask(()=>{if(app.currentPage==='collections'&&root.catalogClient.state==='ready')app.loadPersonalPage();}),{once:true});
        const refresh=async()=>{
            const call=++version,valid=()=>el.personalValid()&&call===version;const box=el.querySelector('.personal-dialog-body');
            try {
                const record=await read(kind+'s/'+encodeURIComponent(id)+'?limit=100&offset='+offset,valid);check(valid);const members=record.members||[],total=Number(record.total??members.length);el.querySelector('h2').textContent=record.name;
                box.innerHTML=`<p>${escape(record.description||'')}${record.archived?' · Archivált':''}</p>${sourceContext(record.legacy_series_sources)}${isList&&record.kind==='goal'?`<p>${Number(record.completed||0)} / ${total} · Valaha teljesítve</p>`:''}<div class="whole-actions">${button('Adatok módosítása','edit')}${button('+ Tartalom','add')}${isList?button(record.archived?'Archiválás feloldása':'Archiválás','archive'):''}</div>${record.partial?empty('A sorrend módosításához válaszd az összes tételt megjelenítő nézetet.'):''}<ol class="personal-ordered" start="${offset+1}">${members.map((member,index)=>`<li class="personal-row"><div><strong>${escape(targetTitle(member.target))}</strong>${member.component_id?'<small>Részegység</small>':''}${sourceContext(member.legacy_series_sources)}${member.note?`<p>${escape(member.note)}</p>`:''}${isList&&record.kind==='goal'?`<small>${member.completed?'✓ Valaha teljesítve':'Még nincs teljesítés'}</small>`:''}</div><div class="whole-actions">${button('Megnyitás','target',`data-index="${index}"`)}${button('↑','up',`data-index="${index}" ${record.partial||Number(member.position??offset+index)===0?'disabled':''} aria-label="${escape(targetTitle(member.target))} feljebb"`)}${button('↓','down',`data-index="${index}" ${record.partial||Number(member.position??offset+index)===total-1?'disabled':''} aria-label="${escape(targetTitle(member.target))} lejjebb"`)}${button('Megjegyzés','note',`data-index="${index}"`)}${button('Eltávolítás','remove',`data-index="${index}"`)}</div></li>`).join('')}</ol>${members.length?'':empty('Még nincs tag. Ugyanaz a tartalom több saját összeállításban is szerepelhet.')}<div class="whole-actions">${offset?button('← Előző 100','member-previous'):''}<span>${members.length?offset+1:0}–${offset+members.length} / ${total}</span>${offset+members.length<total?button('További tagok →','member-next'):''}</div><p class="personal-form-error" role="alert"></p>`;
                let busy=false;
                const mutateMember=async(action,payload)=>{if(busy)return;busy=true;box.querySelectorAll('button').forEach(b=>b.disabled=true);try{await command(action+'_'+kind+'_member',{id,expected_revision:record.revision,...payload},valid);check(valid);if(action==='remove'&&members.length===1&&offset)offset=Math.max(0,offset-100);await refresh();}catch(error){if(valid()&&error!==stale){box.querySelector('.personal-form-error').textContent=errorText(error);box.appendChild(document.createElement('div')).innerHTML=button('Adatok újratöltése','reload');}}finally{busy=false;}};
                box.onclick=event=>{const control=event.target.closest('[data-personal]');if(!control)return;const action=control.dataset.personal,index=Number(control.dataset.index),member=members[index];
                    if(action==='edit')editCollection(kind,record,refresh);if(action==='target')openTarget(member.target_id);if(action==='reload')refresh();
                    if(action==='member-previous'){offset=Math.max(0,offset-100);refresh();}if(action==='member-next'){offset+=100;refresh();}
                    if(!record.partial&&(action==='up'||action==='down')){const position=Number(member.position??offset+index);mutateMember('move',{position,to_position:position+(action==='up'?-1:1)});}
                    if(action==='remove')mutateMember('remove',{position:Number(member.position??offset+index)});
                    if(action==='note')formDialog('Tagság megjegyzése',textarea('note','Megjegyzés',member.note),(form,guard)=>command('update_'+kind+'_member',{id,expected_revision:record.revision,position:Number(member.position??offset+index),note:form.elements.note.value},guard),refresh);
                    if(action==='add')chooseTarget('Tartalom hozzáadása',async target=>{
                        if(!valid())return;
                        try {
                            const targetDetail=await read('targets/'+encodeURIComponent(target.id),valid);check(valid);
                            const components=isList?(targetDetail.components||[]):[];
                            const formEl=formDialog('Tagság hozzáadása',`<p>${escape(target.title)}</p>`+(isList?select('component_id','Tartalom vagy részegység',option('','Teljes tartalom','')+components.map(c=>option(c.id,c.title,'')).join('')):'')+textarea('note','Tagság megjegyzése'),form=>{
                                const componentId=isList?(form.elements.component_id.value||null):null;
                                if(members.some(m=>m.target_id===target.id&&(m.component_id||null)===componentId))throw new Error('Ez a tartalom vagy részegység már szerepel a listán.');
                                return {target_id:target.id,component_id:componentId,note:form.elements.note.value};
                            },member=>{if(valid())return mutateMember('insert',{member:isList?member:{target_id:member.target_id,note:member.note}});});
                            if(isList&&Number(targetDetail.counts?.components||0)>200)attachComponentPicker(formEl,'component_id',target.id);
                        }catch(error){if(valid()&&error!==stale)box.querySelector('.personal-form-error').textContent=errorText(error);}
                    });
                    if(action==='archive')formDialog(record.archived?'Archiválás feloldása':'Lista archiválása',empty('A tagság és a sorrend megmarad.'),(_,guard)=>command('update_list',{id,expected_revision:record.revision,archived:!record.archived},guard),refresh);
                };
                const descriptor=await info(valid);check(valid);pendingNotice(box,descriptor.catalog_id,refresh);
            }catch(error){if(valid()&&error!==stale)box.innerHTML=notice(errorText(error),'retry-collection');}
        };bind(el,{'retry-collection':refresh});refresh();
    }
    const seriesWarningLabels={
        partial_visibility:'A teljes sorozat összekötéséhez válaszd az összes tételt megjelenítő nézetet.',
        empty_series_skipped:'Az üres sorozatmezőjű tételek nem szerepelnek az előnézetben.',
        invalid_series_skipped:'Néhány sorozatmező nem értelmezhető szövegként; ezeket külön kell ellenőrizni a katalógusban.',
        missing_issue_no:'Van tartalom megadott eredeti sorszám nélkül.',
        ambiguous_issue_no:'Van nem egyértelműen értelmezhető sorszám. Az eredeti értéket mutatjuk.',
        duplicate_issue_no:'Több tartalomnak azonos az eredeti sorszáma. Ellenőrizd a felsorolt címeket.',
        conflicting_edition_issue_no:'Ugyanannak a tartalomnak több kiadása eltérő eredeti sorszámot hordoz.',
        multiple_editions:'Több katalóguspéldány ugyanahhoz a tartalomhoz tartozik; csak egy tagként kapcsoljuk össze.',
        edition_media_family_mismatch:'Az összekapcsolt kiadások médiatípusa eltér. Az összekötés előtt ellenőrizd a kiadások típusát a katalógusban.',
        matching_groups_truncated:'Sok azonos nevű sorozat van; az első 50 választási lehetőséget mutatjuk. Ellenőrizd őket, vagy adj egyedi nevet az új sorozatnak.',
        changed_legacy_value:'Egy korábban összekötött forrásmező azóta megváltozott. A korábban megőrzött érték is megmarad.',
        manually_removed_member:'Korábban kézzel eltávolított tagot nem adunk vissza automatikusan.',
        name_too_long:'Az eredeti név túl hosszú. Új sorozathoz adj legfeljebb 200 karakteres nevet.',
        linked_group_deleted:'A korábban összekötött sorozatot törölték. Az összekötés folytatásához előbb vissza kell állítani a korábbi sorozatot.'
    };
    function seriesWarnings(warnings) {
        const labels=[...new Set((warnings||[]).map(code=>seriesWarningLabels[code]||'A forrásadat külön ellenőrzést igényel. Nézd át a címeket és az eredeti sorszámokat.'))];
        return labels.length?`<ul class="personal-series-warnings">${labels.map(label=>`<li>${escape(label)}</li>`).join('')}</ul>`:'';
    }
    const mediaFamilyLabel = family => ({book:'Könyv / hangoskönyv',comic:'Képregény / manga',movie:'Film / TV / anime',game:'Videojáték',music:'Zene',board_game:'Társas- / kártyajáték'}[family]||'Tartalom');
    function seriesMember(member,showStatus=true) {
        return `<li class="personal-row personal-series-member"><div><strong>${escape(member.title)}</strong>${showStatus?`<small>${member.linked?'Már a sorozat tagja':member.previously_linked?'Korábban eltávolítva – nem kerül vissza automatikusan':'Összeköthető tartalom'}</small>`:''}${sourceContext(member.legacy)}${seriesWarnings(member.warnings)}</div></li>`;
    }
    function seriesMembersPage(data,offset) {
        const members=data.members||[],total=Number(data.total??data.member_total??members.length);
        return `<ol class="personal-ordered" start="${offset+1}">${members.map(member=>seriesMember(member)).join('')}</ol>${members.length?'':empty('Nincs összeköthető tartalom.')}<div class="whole-actions">${offset?button('← Előző tartalmak','series-member-previous'):''}<span>${members.length?offset+1:0}–${offset+members.length} / ${total} tartalom</span>${offset+members.length<total?button('További tartalmak →','series-member-next'):''}</div>`;
    }
    async function openLegacySeries() {
        const el=dialog('Meglévő sorozatok összekötése',`<p>A katalógus azonos médiacsaládba tartozó, pontosan azonos sorozatneveit mutatjuk együtt. A sorozatcsoport külön forrásként jelenik meg. Az eltérő írásmódokat nem vonjuk össze automatikusan.</p><p>A címek és az eredeti sorszámok átnézése után minden sorozat összekötését külön hagyhatod jóvá. A katalógus eredeti mezői megmaradnak.</p><form class="personal-filters">${input('q','Sorozat keresése','','type="search" maxlength="300"')}<button class="btn" type="submit">Keresés</button></form><div class="personal-series-preview" aria-live="polite">${empty('Betöltés…')}</div>`);
        let offset=0,query='',revision=0;
        const session=token();
        el.addEventListener('close',()=>root.queueMicrotask(()=>{if(current(session)&&app.currentPage==='collections')app.loadPersonalPage();}),{once:true});
        const refresh=async()=>{
            const call=++revision,valid=()=>el.personalValid()&&call===revision,box=el.querySelector('.personal-series-preview');box.innerHTML=empty('Betöltés…');
            try {
                const descriptor=await info(valid);check(valid);
                const data=await read('series-preview?limit=20&offset='+offset+'&q='+encodeURIComponent(query),valid);check(valid);
                if(data.catalog_id!==descriptor.catalog_id)throw new Error('Közben megváltozott a kiválasztott katalógus. Nyisd meg újra az előnézetet.');
                const candidates=dataItems(data),total=Number(data.total??candidates.length);
                box.innerHTML=seriesWarnings(data.warnings)+(candidates.length?`<div class="personal-grid">${candidates.map(candidate=>`<article class="whole-card personal-series-card"><span class="personal-collection-badge">${escape(sourceFieldLabel(candidate.source_field))}</span><h3 class="personal-source-text">${escape(candidate.series)}</h3><p>${escape(mediaFamilyLabel(candidate.media_family))} · ${Number(candidate.member_total)} tartalom · ${Number(candidate.item_total)} katalóguspéldány</p>${candidate.linked_group?`<p>Összekötve: <strong>${escape(candidate.linked_group.name)}</strong>. Az új tartalmakat az eddigi sorrend végére veheted fel.</p>`:''}${seriesWarnings(candidate.warnings)}<details><summary>Néhány tartalom és eredeti sorszám</summary><ol class="personal-ordered">${(candidate.members||[]).map(member=>seriesMember(member,false)).join('')}</ol></details>${button('Áttekintés és összekötés','series-candidate',`data-id="${escape(candidate.candidate_id)}"`)}</article>`).join('')}</div>`:empty('Nincs a keresésnek megfelelő korábbi sorozat. A forrás csak a katalógus meglévő sorozat- és sorozatcsoport-mezőit használja.'))+`<div class="whole-actions personal-series-pagination">${offset?button('← Előző sorozatok','series-previous'):''}<span>${candidates.length?offset+1:0}–${offset+candidates.length} / ${total}</span>${offset+candidates.length<total?button('További sorozatok →','series-next'):''}</div>`;
                pendingNotice(box,descriptor.catalog_id,refresh);
            }catch(error){if(valid()&&error!==stale)box.innerHTML=notice(errorText(error),'retry-series');}
        };
        el.querySelector('form').addEventListener('submit',event=>{event.preventDefault();query=event.currentTarget.elements.q.value;offset=0;refresh();});
        bind(el,{'retry-series':refresh,'series-candidate':control=>openSeriesCandidate(control.dataset.id,refresh),'series-previous':()=>{offset=Math.max(0,offset-20);refresh();},'series-next':()=>{offset+=20;refresh();}});refresh();
    }
    async function openSeriesCandidate(id,refreshPreview) {
        const loading=dialog('Sorozat átnézése',empty('Betöltés…'));
        const load=async()=>{
            const valid=loading.personalValid;
            try {
                const descriptor=await info(valid);check(valid);
                const candidate=await read('series-preview/'+encodeURIComponent(id)+'?limit=50&offset=0',valid);check(valid);
                if(candidate.catalog_id!==descriptor.catalog_id)throw new Error('Közben megváltozott a kiválasztott katalógus. Nyisd meg újra az előnézetet.');
                const groups=candidate.linked_group?[candidate.linked_group]:[...new Map((candidate.matching_groups||[]).map(group=>[group.id,group])).values()];
                const defaultGroup=candidate.linked_group?.id||'';
                const blockedWarning=(candidate.warnings||[]).find(warning=>['linked_group_deleted','edition_media_family_mismatch','partial_visibility'].includes(warning));
                const blocked=Boolean(blockedWarning);
                const fields=`<p><strong class="personal-source-text">${escape(candidate.series)}</strong><br>${escape(sourceFieldLabel(candidate.source_field))} · ${escape(mediaFamilyLabel(candidate.media_family))} · ${Number(candidate.member_total)} tartalom · ${Number(candidate.item_total)} katalóguspéldány</p>${seriesWarnings(candidate.warnings)}<p>A forrás szerinti sorszámokat változatlanul megőrizzük. A már meglévő tagok, megjegyzések és sorrend megmaradnak. Az új tartalmak a sorozat végére kerülnek; a korábban kézzel eltávolított tagok nem kerülnek vissza.</p><section class="personal-series-members" aria-label="Összekötendő tartalmak" aria-live="polite">${seriesMembersPage(candidate,0)}</section>${select('group_id','Hová kapcsoljuk a tartalmakat?',(candidate.linked_group?'':option('','Új sorozat létrehozása',''))+groups.map(group=>option(group.id,group.name+' · '+Number(group.total||0)+' tartalom',defaultGroup)).join(''))}${input('name','Az új sorozat neve',candidate.series,'maxlength="200" required')}<p class="whole-muted">${candidate.linked_group?'Ez a forrás már a kiválasztott sorozathoz kapcsolódik. Az ismételt jóváhagyás csak az új tartalmakat veheti fel.':groups.length?'Van azonos nevű sorozat. Válaszd ki kifejezetten, vagy adj más nevet az új sorozatnak.':'A megerősítés új sorozati kapcsolatot hoz létre; nem készül új katalóguspéldány.'}</p>${checkbox('confirmed','Átnéztem ezt a sorozatot és az eredeti sorszámokat; jóváhagyom az összes felsorolt tartalom összekötését.',false)}${button('Előnézet újratöltése','reload-series-candidate')}`;
                loading.close();
                const session=token();let sourceChanged=false;
                const formEl=formDialog('Sorozat összekötése',fields,(form,guard)=>{
                    if(blocked)throw new Error(seriesWarningLabels[blockedWarning]);
                    if(sourceChanged)throw new Error('A forrásadatok közben megváltoztak. Töltsd újra az előnézetet és ellenőrizd újra a tartalmakat.');
                    if(!form.elements.confirmed.checked)throw new Error('Az összekötéshez külön hagyd jóvá ezt a sorozatot.');
                    const selected=form.elements.group_id.value;
                    const payload={candidate_id:candidate.candidate_id,source_fingerprint:candidate.source_fingerprint,group_id:selected||null};
                    if(selected){const group=groups.find(group=>group.id===selected);if(!group)throw new Error('Válassz az előnézetben szereplő sorozatok közül.');payload.expected_revision=group.revision;}
                    else {if(!form.elements.name.value.trim()||form.elements.name.value.length>200)throw new Error('Adj az új sorozatnak 1–200 karakteres nevet.');payload.name=form.elements.name.value;}
                    return command('link_legacy_series',payload,guard);
                },async result=>{
                    if(!current(session))return;
                    await refreshPreview();if(!current(session))return;
                    const resultEl=dialog('Sorozat összekötve',`<p>${Number(result.added_count)} új tag · ${Number(result.already_linked_count)} már meglévő tag · ${Number(result.previously_removed_count)} korábban eltávolított, kihagyott tag.</p><p>Az eredeti sorszámok megmaradtak. A korábbi tagok sorrendje és megjegyzései nem változtak.</p>${button('Sorozat megnyitása','linked-series')}`);
                    bind(resultEl,{'linked-series':()=>{resultEl.close();openCollection('group',result.group.id);}});
                },'Összekötés jóváhagyása');
                const form=formEl.querySelector('form');form.classList.add('personal-series-form');form.elements.confirmed.required=true;
                const submit=form.querySelector('[type=submit]');submit.dataset.personal='link-series';submit.disabled=blocked;
                if(blocked){form.elements.group_id.closest('label').hidden=true;form.elements.confirmed.closest('label').hidden=true;form.elements.confirmed.required=false;const explanation=form.querySelector('p.whole-muted');explanation.textContent=seriesWarningLabels[blockedWarning];}
                form.querySelector('.personal-series-members').tabIndex=0;
                const updateName=()=>{const creating=!blocked&&!form.elements.group_id.value;form.elements.name.closest('label').hidden=!creating;form.elements.name.required=creating;};
                form.elements.group_id.addEventListener('change',updateName);updateName();
                let offset=0,pageRevision=0;
                const loadMembers=async()=>{
                    const call=++pageRevision,guard=()=>formEl.personalValid()&&call===pageRevision;
                    const box=formEl.querySelector('.personal-series-members');box.innerHTML=empty('Betöltés…');
                    try {
                        const data=await read('series-preview/'+encodeURIComponent(id)+'?limit=50&offset='+offset,guard);check(guard);
                        if(data.catalog_id!==descriptor.catalog_id||data.source_fingerprint!==candidate.source_fingerprint){sourceChanged=true;form.elements.confirmed.checked=false;throw new Error('A forrásadatok közben megváltoztak. Töltsd újra az előnézetet, és ellenőrizd újra a tartalmakat.');}
                        box.innerHTML=seriesMembersPage(data,offset);
                    }catch(error){if(guard()&&error!==stale)box.innerHTML=notice(errorText(error),'retry-series-members');}
                };
                bind(formEl,{'series-member-previous':()=>{offset=Math.max(0,offset-50);loadMembers();},'series-member-next':()=>{offset+=50;loadMembers();},'retry-series-members':loadMembers,'reload-series-candidate':()=>{formEl.close();openSeriesCandidate(id,refreshPreview);}});
            }catch(error){if(valid()&&error!==stale)loading.querySelector('.personal-dialog-body').innerHTML=notice(errorText(error),'retry-series-candidate');}
        };bind(loading,{'retry-series-candidate':load});load();
    }
    async function openGroups() {
        const el=dialog('Sorozati kapcsolatok',`${button('+ Új kapcsolat','new-group')}<div class="personal-groups">${empty('Betöltés…')}</div>`);
        let offset=0,revision=0;
        const refresh=async()=>{
            const call=++revision,valid=()=>el.personalValid()&&call===revision;
            try{const data=await read('groups?limit=30&offset='+offset,valid);check(valid);const groups=dataItems(data);const box=el.querySelector('.personal-groups');box.innerHTML=groups.map(group=>`<div class="personal-row"><div><strong>${escape(group.name)}</strong><small>${escape(collectionKindLabel({...group,owner_kind:'group'}))} · ${group.state==='ended'?'lezárt':'folyamatban'}</small></div>${button('Megnyitás','group',`data-id="${escape(group.id)}"`)}</div>`).join('')||empty('Még nincs sorozati kapcsolat.');box.innerHTML+=`${offset?button('← Előző','previous'):''}${offset+groups.length<Number(data.total??groups.length)?button('Továbbiak →','next'):''}`;}
            catch(error){if(valid()&&error!==stale)el.querySelector('.personal-groups').innerHTML=notice(errorText(error),'retry-groups');}
        };
        bind(el,{'new-group':()=>editCollection('group',null,refresh),group:control=>openCollection('group',control.dataset.id),'retry-groups':refresh,previous:()=>{offset=Math.max(0,offset-30);refresh();},next:()=>{offset+=30;refresh();}});refresh();
    }
    async function memberships(kind,detail,refreshTarget) {
        const isList=kind==='list',el=dialog(isList?'Listatagságok':'Sorozati kapcsolatok',`<div class="whole-actions">${button(isList?'+ Új lista':'+ Új kapcsolat','new')}${isList?button('Archivált / aktív listák váltása','toggle-archived'):''}</div><div class="personal-memberships">${empty('Betöltés…')}</div>`);let offset=0,archived=false,revision=0;
        const refresh=async()=>{
            const call=++revision,valid=()=>el.personalValid()&&call===revision;
            try {
                const data=await read(kind+'s?limit=30&offset='+offset+(isList?'&archived='+archived:''),valid);check(valid);const records=dataItems(data),box=el.querySelector('.personal-memberships');
                const latest=await read('targets/'+encodeURIComponent(detail.target.id),valid);check(valid);
                const targetMemberships=latest[kind+'s']||[];
                const detailed=records.map(record=>{const targetRecord=targetMemberships.find(m=>m.id===record.id);return {...record,targetMembers:targetRecord?.memberships||targetRecord?.members||[]};});
                box.innerHTML=detailed.map((record,index)=>{const contained=record.targetMembers.some(m=>m.target_id===detail.target.id&&!m.component_id);return `<div class="personal-row"><div><strong>${escape(record.name)}</strong><small>${contained?'Tagja az összeállításnak':'Nem tag'}${record.archived?' · archivált':''}</small></div>${button(contained?'Eltávolítás':'Hozzáadás','toggle',`data-index="${index}"`)}</div>`;}).join('')||empty('Még nincs összeállítás.');
                box.innerHTML+=`${offset?button('← Előző','previous'):''}${offset+records.length<Number(data.total??records.length)?button('Továbbiak →','next'):''}<p class="personal-form-error" role="alert"></p>`;
                let busy=false;box.onclick=async event=>{const control=event.target.closest('[data-personal="toggle"]');if(!control||busy)return;busy=true;control.disabled=true;const record=detailed[Number(control.dataset.index)],membership=record.targetMembers.find(m=>m.target_id===detail.target.id&&!m.component_id);const payload=membership?{position:membership.position}:{member:isList?{target_id:detail.target.id,component_id:null,note:''}:{target_id:detail.target.id,note:''}};try{await command((membership?'remove':'insert')+'_'+kind+'_member',{id:record.id,expected_revision:record.revision,...payload},valid);check(valid);await refresh();check(el.personalValid);await refreshTarget();}catch(error){if(valid()&&error!==stale){box.querySelector('.personal-form-error').textContent=errorText(error);control.disabled=false;}}finally{busy=false;}};
            }catch(error){if(valid()&&error!==stale)el.querySelector('.personal-memberships').innerHTML=notice(errorText(error),'retry-memberships');}
        };bind(el,{new:()=>editCollection(kind,null,refresh),'toggle-archived':()=>{archived=!archived;offset=0;refresh();},'retry-memberships':refresh,previous:()=>{offset=Math.max(0,offset-30);refresh();},next:()=>{offset+=30;refresh();}});refresh();
    }
    const originalOverview=App.prototype.loadOverview;
    App.prototype.loadOverview=async function(){
        app=this;const guard=token(),valid=()=>current(guard)&&this.currentPage==='home';await originalOverview.call(this);if(!valid())return;
        const container=document.getElementById('overview-content');if(!container)return;const section=document.createElement('section');section.className='whole-card personal-home';section.innerHTML='<div class="whole-card-title"><h3>Folytatás</h3>'+button('Minden folyamat →','all')+'</div><div class="personal-home-content">'+empty('Betöltés…')+'</div>';container.appendChild(section);
        const load=async()=>{try{await info(valid);check(valid);const data=await read('progress?status=active&limit=5',valid);check(valid);const cycles=dataItems(data);section.querySelector('.personal-home-content').innerHTML=cycles.length?cycles.map(c=>cycleCard(c,c.target)).join(''):empty('Még nincs aktív folyamat. Egy tétel saját történetében indíthatsz olvasást, megtekintést vagy játékot.');}catch(error){if(valid()&&error!==stale)section.querySelector('.personal-home-content').innerHTML=notice(errorText(error),'retry-home');}};
        bind(section,{all:()=>this.render('progress'),cycle:el=>openTarget(el.dataset.target,'cycle',el.dataset.id),'retry-home':load});await load();
        if(!valid())return;
        const recent=document.createElement('section');recent.id='personal-home-history';recent.className='whole-card personal-home';recent.innerHTML='<div class="whole-card-title"><h3>Legutóbbi használat</h3>'+button('Minden előzmény →','all-history')+'</div><div class="personal-home-content">'+empty('Betöltés…')+'</div>';container.appendChild(recent);
        const loadRecent=async()=>{try{await info(valid);check(valid);const data=await read('history?limit=5',valid);check(valid);const entries=dataItems(data);recent.querySelector('.personal-home-content').innerHTML=entries.length?entries.map(entry=>`<article class="personal-row"><div><strong>${escape(targetTitle(entry.target))}</strong><p>${escape(dateLabel(entry.occurred))} · ${entry.kind==='completed'?'Befejezés':'Alkalom'}</p>${entry.note?`<p>${escape(entry.note.slice(0,140))}${entry.note.length>140?'…':''}</p>`:''}</div>${button('Tétel megnyitása','recent-item',`data-id="${escape(entry.target.id)}" data-item="${escape(entry.target.item_id??'')}"`)}</article>`).join(''):empty('Még nincs személyes használati előzmény.');}catch(error){if(valid()&&error!==stale)recent.querySelector('.personal-home-content').innerHTML=notice(errorText(error),'retry-recent');}};
        bind(recent,{'all-history':()=>{Object.assign(pageState.history,{offset:0,q:'',media_type:'',dated:'',date_from:'',date_to:'',target_id:'',target_label:''});this.render('history');},'recent-item':el=>el.dataset.item!==''?this.openCatalogItem(Number(el.dataset.item),'home'):openTarget(el.dataset.id),'retry-recent':loadRecent});await loadRecent();
    };
    const originalRender=App.prototype.render;
    App.prototype.render=function(page){app=this;for(const el of document.querySelectorAll('.personal-dialog'))el.close();return originalRender.call(this,page);};
    const originalBack=App.prototype.handleBackNavigation;
    App.prototype.handleBackNavigation=function(){const dialogs=document.querySelectorAll('.personal-dialog[open]');if(dialogs.length){dialogs[dialogs.length-1].close();return true;}return originalBack.call(this);};
    const originalVisibility=App.prototype.setCatalogVisible;
    App.prototype.setCatalogVisible=function(visible){if(!visible){infoCache=null;serial++;for(const el of document.querySelectorAll('.personal-dialog'))el.close();document.getElementById('personal-content')?.replaceChildren();}return originalVisibility.call(this,visible);};
})(typeof window==='undefined'?globalThis:window);
