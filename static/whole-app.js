/* Page controllers share the authenticated client; catalog editing stays in App. */
(function (root) {
    'use strict';
    const types = [['book','Könyv'],['comic','Képregény'],['movie','Film'],['music','Zene'],['game','Játék'],['board_game','Társasjáték']];
    const roles = {author:'Szerző',director:'Rendező',actor:'Színész',artist:'Előadó',composer:'Zeneszerző',translator:'Fordító',illustrator:'Illusztrátor',developer:'Fejlesztő',designer:'Tervező',editor:'Szerkesztő'};
    const e = value => String(value ?? '').replace(/[&<>"']/g, ch => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[ch]));
    const identity = root.CatalogIdentity;
    // Persist only operation ownership, never a file, row or credential.
    const pendingImportKey='media-catalog.pending-import.v1';
    const pendingImportRaw=new WeakMap();
    function pendingImport() { try {const serialized=identity.storage().getItem(pendingImportKey),value=JSON.parse(serialized);if(identity.valid(value,['id'])){pendingImportRaw.set(value,serialized);return value;}return null;}catch{return null;} }
    function importNotice() {
        const notice=document.getElementById('import-recovery-notice');if(!notice)return;
        const pending=pendingImport(), app=root.app;
        notice.hidden=!pending || root.catalogClient?.state!=='ready' || app?.currentPage==='import';
        const running=app?.clz?.busy && app.clz.pendingSerialized===pendingImportRaw.get(pending);
        notice.dataset.state=running?'running':'uncertain';
        notice.innerHTML=pending?(running?`<p>Importálás folyamatban.</p><button class="btn" onclick="app.render('import')">Folyamat megnyitása</button>`:`<p>Az import eredménye ellenőrzésre vár ebben a katalógusban: <strong>${e(pending.server)}</strong>.</p><button class="btn" onclick="app.render('import')">Import állapotának ellenőrzése</button>`):'';
    }
    function shelfModeAction() {
        const mode = root.catalogClient.info?.shelf_tools===1 ? root.ShelfTools?.mode() : 'normal';
        if (!mode || mode==='normal') return '';
        return `<span>${mode==='private'?'Privát tételek':'Minden tétel, a privát is'}</span><button class="btn" type="button" onclick="app.normalShelfMode()">Normál nézet</button>`;
    }
    const heading = (title, description, actions='') => `<header class="whole-heading"><div><p class="whole-eyebrow">MEDIA CATALOG</p><h2 tabindex="-1">${title}</h2><p>${description}</p></div><div class="whole-actions">${shelfModeAction()}${actions}</div></header>`;
    const message = (text, retry='') => `<div class="whole-message" role="status"><p>${e(text)}</p>${retry ? `<button class="btn" onclick="${retry}">Újrapróbálás</button>` : ''}</div>`;
    const methods = {
        shelfModeAction,
        async visiblePageItems() {
            const items = await this.readPage('items');
            if (root.catalogClient.info?.shelf_tools!==1) return items;
            if (!root.ShelfTools) throw new Error('A láthatósági beállítások nem tölthetők be.');
            return root.ShelfTools.visibleItems(items);
        },
        pageToken() { return {revision:this.renderRevision, generation:root.catalogClient.generation}; },
        pageCurrent(token) { return token.revision === this.renderRevision && token.generation === root.catalogClient.generation && root.catalogClient.state === 'ready'; },
        async readPage(path, options) {
            const response = await root.catalogClient.fetch('/api/' + path, options);
            if (!response.ok) throw new Error(`Az adatok nem tölthetők be (HTTP ${response.status}).`);
            return response.json();
        },
        renderHome() {
            return `<section class="whole-page overview-page">${heading('Áttekintés','A gyűjteményed egy helyen.', '<button class="btn btn-primary" onclick="app.showLibraryEntryMenu()">+ Felvitel</button>')}<div id="overview-content" aria-live="polite">${message('Áttekintés betöltése…')}</div></section>`;
        },
        async loadOverview() {
            const token = this.pageToken();
            try {
                const items = await this.visiblePageItems();
                if (!this.pageCurrent(token)) return;
                this.books = items;
                const owned = items.filter(item => item.collection_status !== false).length;
                const recent = root.CatalogView.select(items, {sort:'recent'}).slice(0,6);
                document.getElementById('overview-content').innerHTML = `<div class="overview-metrics">${[['all','Összes tétel',items.length],['owned','Saját példány',owned],['missing','Nincs meg',items.length-owned]].map(([filter,label,count])=>`<button class="whole-card metric" onclick="app.openCatalogFilter('all','${filter}')"><span>${label}</span><strong>${count}</strong><span>Megnyitás a katalógusban →</span></button>`).join('')}</div><div class="overview-columns"><section class="whole-card"><div class="whole-card-title"><h3>Médiatípusok</h3></div><div class="type-summary">${types.map(([type,label])=>`<button onclick="app.openCatalogFilter('${type}','all')"><span>${label}</span><strong>${items.filter(item=>item.media_type===type).length}</strong><span aria-hidden="true">→</span></button>`).join('')}</div></section><section class="whole-card"><div class="whole-card-title"><h3>Legutóbb hozzáadva</h3><button class="btn" onclick="app.render('library')">Katalógus →</button></div>${recent.length ? `<div class="recent-items">${recent.map(item=>`<button class="recent-item" onclick="app.openCatalogItem(${Number(item.id)},'home')"><span class="recent-cover">${this.renderBookCoverSmall(item)}</span><span><strong>${e(item.title || 'Cím nélkül')}</strong><small>${e(this.getMediaTypeLabel(item.media_type))}${item.authors ? ' · '+e(item.authors) : ''}</small></span><span aria-hidden="true">→</span></button>`).join('')}</div>` : message('A katalógus még üres. A Felvitel gombbal kezdheted el a gyűjteményedet.')}<div class="whole-actions quick-actions"><button class="btn" onclick="app.showPhotoBookIntakeFromHome()">Könyv fotóról</button><button class="btn" onclick="app.render('import')">CLZ importálás</button></div></section></div>`;
            } catch (error) {
                if (this.pageCurrent(token)) document.getElementById('overview-content').innerHTML = message(error.message, "app.loadOverview()");
            }
        },
        async showPhotoBookIntakeFromHome() { const revision=(this.renderRevision||0)+1; const generation=root.catalogClient.generation; await this.render('library'); if (root.catalogClient.state === 'ready' && this.currentPage==='library' && this.renderRevision===revision && generation===root.catalogClient.generation) this.showPhotoBookIntake(); },
        async openCatalogFilter(type, ownership) {
            root.ShelfTools?.clearFilters();
            this.libraryQuery=''; this.libraryLetter='all'; this.currentMediaTypeFilter=type;
            this.libraryOwnership=ownership; this.libraryOwnedOnly=ownership==='owned'; this.selectedBook=null;
            await this.render('library');
        },
        async openCatalogItem(id, origin) {
            root.ShelfTools?.clearFilters();
            const person = this.selectedPersonId;
            const revision=(this.renderRevision||0)+1; const generation=root.catalogClient.generation;
            await this.render('library');
            if (this.currentPage!=='library' || revision!==this.renderRevision || generation!==root.catalogClient.generation || !this.books.some(item=>item.id===id) || root.catalogClient.state !== 'ready') return;
            this.catalogReturn = {page:origin,person};
            await this.viewBook(id);
            if(this.currentPage!=='library' || revision!==this.renderRevision || generation!==root.catalogClient.generation) return;
            const back = document.querySelector('.library-detail-panel .mobile-panel-back');
            if (back) back.textContent = origin==='home' ? '← Áttekintés' : '← Személyek';
        },
        setLibraryOwnership(value) { this.libraryOwnership=value; this.libraryOwnedOnly=value==='owned'; this.displayBooks(); },
        renderPeople() {
            return `<section class="whole-page people-page">${heading('Személyek','Alkotók és közreműködők a gyűjteményedben.', '<button class="btn btn-primary" onclick="app.showAddPersonForm()">+ Új személy</button>')}<div id="people-notice" aria-live="polite"></div><div class="people-workspace"><section class="whole-card people-master"><label for="people-search">Név keresése</label><input id="people-search" type="search" value="${e(this.peopleQuery || '')}" placeholder="Keresés név szerint" oninput="app.peopleQuery=this.value;app.displayPeople()"><p id="people-count" class="whole-muted"></p><div id="people-list">${message('Személyek betöltése…')}</div></section><section id="person-detail" class="whole-card person-detail" aria-label="Személy adatai">${message('Válassz egy személyt a kapcsolódó tételek megtekintéséhez.')}</section></div><div id="person-form-container" class="person-form-modal" hidden></div></section>`;
        },
        async loadPeople() {
            const token = this.pageToken();
            try {
                const people = await this.readPage('people');
                if (!this.pageCurrent(token)) return;
                this.people = people; if(document.getElementById('person-form-container')?.hidden) this.personUncertain=false; this.displayPeople();
                if (this.selectedPersonId && people.some(person=>person.id===this.selectedPersonId)) await this.selectPerson(this.selectedPersonId);
            } catch (error) { if (this.pageCurrent(token)) document.getElementById('people-list').innerHTML=message(error.message,'app.loadPeople()'); }
        },
        async loadPeopleOnly(options) {
            const token=this.pageToken();
            try { const people=await this.readPage('people',options); if(this.pageCurrent(token)) this.people=people; }
            catch { if(this.pageCurrent(token)) this.people=[]; }
        },
        displayPeople() {
            const list=document.getElementById('people-list'); if(!list) return;
            const fold=value=>String(value).normalize('NFD').replace(/\p{M}/gu,'').toLocaleLowerCase('hu');
            const people=this.people.filter(person=>fold(person.name).includes(fold(this.peopleQuery || ''))).sort((a,b)=>a.name.localeCompare(b.name,'hu') || a.id-b.id);
            const count=document.getElementById('people-count'); if(count) count.textContent=`${people.length} / ${this.people.length} személy`;
            list.innerHTML=people.length ? people.map(person=>`<button class="person-choice ${person.id===this.selectedPersonId?'selected':''}" onclick="app.selectPerson(${Number(person.id)})" aria-pressed="${person.id===this.selectedPersonId}"><span class="person-avatar" aria-hidden="true">${e(person.name.trim().slice(0,1).toLocaleUpperCase('hu'))}</span><span>${e(person.name)}</span><span aria-hidden="true">→</span></button>`).join('') : message(this.people.length ? 'Nincs találat. Módosítsd a keresést.' : 'Még nincs személy. Az Új személy gombbal vehetsz fel alkotót.');
        },
        async selectPerson(id) {
            const person=this.people.find(person=>person.id===id); if(!person) return;
            this.selectedPersonId=id; this.displayPeople();
            const token=this.pageToken(); const selection=this.personSelection=(this.personSelection || 0)+1;
            const detail=document.getElementById('person-detail'); if(!detail) return;
            const top=`<button class="btn people-back" onclick="app.closePersonDetail()">← Személyek</button><div class="person-profile"><span class="person-avatar" aria-hidden="true">${e(person.name.trim().slice(0,1).toLocaleUpperCase('hu'))}</span><h3 tabindex="-1">${e(person.name)}</h3></div><div class="whole-actions"><button class="btn" onclick="app.showEditPersonForm(${id})">Szerkesztés</button><button class="btn btn-danger" onclick="app.deletePerson(${id})">Törlés</button></div><h4>Kapcsolódó tételek</h4>`;
            detail.innerHTML=top+`<div id="person-items">${message('Kapcsolatok betöltése…')}</div>`;
            document.querySelector('.people-workspace')?.classList.add('has-selection');
            if(root.matchMedia('(max-width:960px)').matches) detail.querySelector('h3')?.focus({preventScroll:true});
            try {
                const [relations,items]=await Promise.all([this.readPage(`people/${id}/items`),this.visiblePageItems()]);
                if(!this.pageCurrent(token) || selection!==this.personSelection) return;
                this.books=items;
                const visible = new Map(items.map(item=>[item.id,item]));
                const links = root.catalogClient.info?.shelf_tools===1 ? relations.filter(link=>visible.has(link.item_id)) : relations;
                document.getElementById('person-items').innerHTML=links.length ? links.map(link=>{const item=visible.get(link.item_id);return `<button class="person-linked-item" ${item?'':'disabled'} onclick="app.openCatalogItem(${Number(link.item_id)},'people')"><strong>${e(item?.title || 'Nem elérhető tétel')}</strong><small>${e(roles[link.role_type] || link.role_type || 'Közreműködő')}${link.character_name?' · '+e(link.character_name):''}</small></button>`;}).join('') : message('Ehhez a személyhez még nem kapcsolódik tétel. A tétel szerkesztőjében adhatsz meg közreműködőket.');
            } catch(error) { if(this.pageCurrent(token) && selection===this.personSelection) document.getElementById('person-items').innerHTML=message(error.message,`app.selectPerson(${id})`); }
        },
        closePersonDetail() { this.selectedPersonId=null; this.personSelection=(this.personSelection||0)+1; document.querySelector('.people-workspace')?.classList.remove('has-selection'); this.displayPeople(); document.getElementById('people-search')?.focus(); },
        showAddPersonForm() { this.showPersonForm(null); },
        showEditPersonForm(id) { this.showPersonForm(this.people.find(person=>person.id===id)); },
        showPersonForm(person) {
            if(this.personBusy) return;
            this.personOriginal=person?.name || ''; this.personTarget=person?.id ?? null;
            const modal=document.getElementById('person-form-container'); if(!modal) return;
            modal.hidden=false; modal.classList.add('active');
            modal.innerHTML=`<div class="whole-card" role="dialog" aria-modal="true" aria-labelledby="person-form-title"><h3 id="person-form-title">${person?'Személy szerkesztése':'Új személy'}</h3><form id="person-form" onsubmit="event.preventDefault();app.savePerson(this)"><label for="person-name">Teljes név</label><input id="person-name" name="name" maxlength="200" required value="${e(person?.name || '')}" autocomplete="off"><div id="person-form-error" role="status"></div><div class="whole-actions"><button class="btn btn-primary" type="submit">Mentés</button><button class="btn" type="button" onclick="app.hidePersonForm()">Mégse</button></div></form></div>`;
            this.guardModalFocus(modal); document.getElementById('person-name')?.focus();
        },
        hidePersonForm(force=false) {
            const modal=document.getElementById('person-form-container'); if(!modal || modal.hidden) return true;
            if(this.personBusy && !force) return false;
            if(!force && document.getElementById('person-name')?.value!==this.personOriginal && !root.confirm('Elveted a személy módosításait?')) return false;
            modal.hidden=true; modal.classList.remove('active'); modal.innerHTML=''; this.releaseModalFocus(); return true;
        },
        async savePerson(form) {
            if(this.personBusy || this.personUncertain || root.catalogClient.state!=='ready') return;
            const name=form.elements.name.value.trim(); if(!name) {form.elements.name.setCustomValidity('Adj meg egy nevet.');form.elements.name.addEventListener('input',()=>form.elements.name.setCustomValidity(''),{once:true});form.elements.name.reportValidity();return;}
            form.elements.name.setCustomValidity('');
            const token=this.pageToken(); const id=this.personTarget; this.personBusy=true;
            form.querySelectorAll('button,input').forEach(element=>element.disabled=true);
            let settled=false;
            try {
                const response=await root.catalogClient.fetch('/api/people'+(id===null?'':`/${id}`),{method:id===null?'POST':'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({name})});
                if(!response.ok) {settled=response.status<500;throw new Error(`A mentés sikertelen (HTTP ${response.status}).`);}
                const person=await response.json();
                if(!Number.isInteger(person.id)) throw new Error('A mentés válasza nem igazolható.');
                settled=true;
                if(!this.pageCurrent(token)) return;
                this.personBusy=false; this.hidePersonForm(true); this.selectedPersonId=person.id; await this.loadPeople();
            } catch(error) {
                if(!settled) this.personUncertain=true;
                if(this.pageCurrent(token)) document.getElementById('person-form-error').innerHTML=message(settled?error.message:'A mentés eredménye bizonytalan. Zárd be az űrlapot, majd ellenőrizd a személyek listáját.');
            } finally {
                this.personBusy=false;
                if(this.pageCurrent(token)) form.querySelectorAll('button,input').forEach(element=>element.disabled=this.personUncertain && element.type==='submit');
            }
        },
        updatePerson(id,form) { this.personTarget=id; return this.savePerson(form); },
        async deletePerson(id) {
            if(this.personBusy || root.catalogClient.state!=='ready' || !root.confirm('Törlöd ezt a személyt és a tételekhez fűződő kapcsolatait? A tételek megmaradnak.')) return;
            const token=this.pageToken(); this.personBusy=true;
            try {
                const response=await root.catalogClient.fetch(`/api/people/${id}`,{method:'DELETE'});
                if(!response.ok) throw new Error(`A törlés sikertelen (HTTP ${response.status}).`);
                if(!this.pageCurrent(token)) return;
                this.closePersonDetail(); document.getElementById('person-detail').innerHTML=message('A személy törölve. A katalógus tételei megmaradtak.'); await this.loadPeople();
            } catch(error) { if(this.pageCurrent(token)) document.getElementById('people-notice').innerHTML=message(error.message+' Ellenőrizd a listát az újrapróbálás előtt.','app.loadPeople()'); }
            finally {this.personBusy=false;}
        },
        importModel() {
            if(!this.clz) {
                const pending=pendingImport();
                this.clz={stage:pending?'uncertain':'file',pendingSerialized:pending?pendingImportRaw.get(pending):null,file:null,covers:[],coverMode:'server',preview:null,result:null,busy:false,generation:root.catalogClient.generation,error:pending?`Egy korábbi import eredménye bizonytalan a következő katalógusban: ${pending.server}. Ellenőrizd ott a katalógust, majd válaszd az „Ellenőriztem, új fájl” gombot.`:null};
            }
            return this.clz;
        },
        renderImport() {
            const state=this.importModel();
            return `<section class="whole-page import-page">${heading('Importálás','CLZ XML fájlból, ellenőrzött előnézettel.')}<div id="import-status" aria-live="polite">${this.importStatusMarkup()}</div><ol class="import-steps" aria-label="Import lépései">${['Fájl kiválasztása','Előnézet ellenőrzése','Eredmény'].map((label,index)=>`<li ${index===(state.result?2:state.preview?1:0)?'aria-current="step"':''}><span>${index+1}</span>${label}</li>`).join('')}</ol><div class="import-grid"><section class="whole-card"><h3>CLZ export</h3><p>Könyv, képregény, film, zene vagy játék CLZ XML exportját választhatod ki. Legfeljebb 10 MiB.</p><label for="import-file">XML fájl</label><input type="file" id="import-file" accept=".xml,text/xml,application/xml" onchange="app.chooseImportFile(this.files[0])" ${state.busy || state.stage==='uncertain'?'disabled':''}><p id="import-filename" class="whole-muted">${e(state.file?.name || 'Nincs kiválasztott fájl.')}</p>${this.importCoverControls()}<div class="whole-actions"><button id="import-preview-button" class="btn btn-primary" onclick="app.startImportPreview()" ${!state.file || state.busy || state.stage==='uncertain'?'disabled':''}>Előnézet készítése</button><button id="import-cancel" class="btn" onclick="app.cancelImportPreview()" ${state.busy?'disabled':''}>${state.stage==='uncertain'?'Ellenőriztem, új fájl':'Mégse'}</button></div></section><aside class="whole-card"><h3>Az import menete</h3><p>Az előnézet nem ír a katalógusba. A mentés csak a jóváhagyás után indul.</p><p>A már meglévő tételeket a CLZ azonosító, a cím és a médiatípus alapján kihagyjuk. A meglévő adatokat nem írjuk felül.</p><p>A helyi borítók és kapcsolódó személyek feldolgozásának figyelmeztetéseit az eredménynél láthatod.</p></aside></div></section>`;
        },
        chooseImportFile(file) {
            const state=this.importModel(); if(state.busy || state.stage==='uncertain') return;
            root.CatalogCoverUpload?.release(root.catalogClient,state.stagedUpload);
            this.clz={stage:'file',file:file || null,covers:state.covers || [],coverMode:state.coverMode || 'server',preview:null,result:null,busy:false,generation:root.catalogClient.generation};
            this.refreshImport();
        },
        importCoverControls() {
            const state=this.importModel(), disabled=state.busy || state.stage==='uncertain';
            const directory=!root.catalogLifecycle?.bridge?.android && typeof document.createElement==='function' && 'webkitdirectory' in document.createElement('input');
            return `<label for="import-cover-mode">Borítók forrása</label><select id="import-cover-mode" onchange="app.chooseImportCoverMode(this.value)" ${disabled?'disabled':''}><option value="server" ${(state.coverMode || 'server')==='server'?'selected':''}>Az XML útvonalai a katalógust futtató eszközön</option><option value="selected" ${state.coverMode==='selected'?'selected':''}>Kiválasztott képek erről az eszközről</option></select><label for="import-covers">Kapcsolódó borítóképek</label><input type="file" id="import-covers" accept=".jpg,.jpeg,.png,.gif,.bmp,.webp,image/*" multiple onchange="app.chooseImportCovers(this.files)" ${disabled?'disabled':''}>${directory?`<label for="import-cover-folder">Vagy képmappa kiválasztása</label><input type="file" id="import-cover-folder" webkitdirectory multiple onchange="app.chooseImportCovers(this.files,true)" ${disabled?'disabled':''}>`:''}<p id="import-cover-count" class="whole-muted">${Number(state.covers?.length || 0)} kiválasztott kép</p><p class="whole-muted">A képeket kis adagokban adjuk át; képenként legfeljebb 10 MiB. Képválasztáskor az XML régi, például Windows útvonalai helyett ezeket használjuk. A mappanév segít az azonos nevű képek megkülönböztetésében. A következő választás lecseréli a képlistát.</p>`;
        },
        chooseImportCoverMode(mode) {
            const state=this.importModel(); if(state.busy || state.stage==='uncertain') return;
            root.CatalogCoverUpload?.release(root.catalogClient,state.stagedUpload);state.stagedUpload=null;
            state.coverMode=mode==='selected'?'selected':'server';state.preview=null;state.result=null;state.error=null;state.stage='file';
            this.refreshImport();
        },
        chooseImportCovers(files, directory=false) {
            const state=this.importModel(); if(state.busy || state.stage==='uncertain') return;
            root.CatalogCoverUpload?.release(root.catalogClient,state.stagedUpload);state.stagedUpload=null;
            const selected=Array.from(files || []);
            state.covers=directory?selected.filter(file=>/\.(jpe?g|png|gif|bmp|webp)$/i.test(file.name)):selected;
            state.coverMode='selected';state.preview=null;state.result=null;state.error=null;state.stage='file';
            this.refreshImport();
        },
        refreshImport() {
            if(this.currentPage!=='import' || root.catalogClient.state!=='ready') return;
            const state=this.importModel();
            document.getElementById('import-status').innerHTML=this.importStatusMarkup();
            document.getElementById('import-filename').textContent=state.file?.name || 'Nincs kiválasztott fájl.';
            document.getElementById('import-file').disabled=state.busy || state.stage==='uncertain';
            for(const id of ['import-covers','import-cover-folder','import-cover-mode']) {const input=document.getElementById(id);if(input)input.disabled=state.busy || state.stage==='uncertain';}
            const mode=document.getElementById('import-cover-mode');if(mode)mode.value=state.coverMode || 'server';
            const coverCount=document.getElementById('import-cover-count');if(coverCount)coverCount.textContent=`${Number(state.covers?.length || 0)} kiválasztott kép${state.coverMode==='server' && state.covers?.length?' (az XML útvonalai lesznek használva)':''}`;
            document.getElementById('import-preview-button').disabled=!state.file || state.busy || state.stage==='uncertain';
            document.querySelectorAll('.import-grid button').forEach(button=>{if(button.id!=='import-preview-button')button.disabled=state.busy;});
            document.getElementById('import-cancel').textContent=state.stage==='uncertain'?'Ellenőriztem, új fájl':'Mégse';
            document.querySelectorAll('.import-steps li').forEach((step,index)=>{if(index===(state.result?2:state.preview?1:0))step.setAttribute('aria-current','step');else step.removeAttribute('aria-current');});
            importNotice();
        },
        importStatusMarkup() {
            const state=this.importModel();
            if(state.busy) return `<section class="whole-card"><h3>${state.stage==='saving'?'Importálás folyamatban':'Előnézet készül'}</h3><p>${e(state.progress || 'A szerver feldolgozza a fájlt…')}</p><progress ${state.uploadPercent!==undefined?`value="${state.uploadPercent}" max="100"`:''} aria-label="Fájl feltöltése és feldolgozása"></progress></section>`;
            if(state.error) return message(state.error);
            const data=state.result || state.preview; if(!data) return '';
            const actual=Boolean(state.result);
            const counts=actual ? [['Mentett tétel',data.imported_count],['Kihagyva',data.skipped_count],['Sikertelen',data.failed_count],['Részleges / ellenőrizendő',data.partial_count]] : [['Összes tétel',data.total_count],['Új tétel',data.new_count],['Már megvan',data.skipped_count],['Érvénytelen',data.invalid_count]];
            const labels={new:'Új',skipped:'Kihagyva',invalid:'Érvénytelen',imported:'Mentve',failed:'Sikertelen',partial:'Részben / figyelmeztetéssel'};
            return `<section class="whole-card import-review"><h3>${actual?'Import eredménye':'Előnézet — még nem történt mentés'}</h3><div class="import-counts">${counts.map(([label,count])=>`<div><strong>${Number(count || 0)}</strong><span>${label}</span></div>`).join('')}</div>${actual&&data.partial_count?'<p>A figyelmeztetéssel mentett tételek a mentett darabszámban is szerepelhetnek. A sorok mutatják a pontos eredményt.</p>':''}${data.cover_selection?`<p>Választott képek: ${Number(data.cover_selection.selected_count || 0)}; illeszkedő borítóhivatkozás: ${Number(data.cover_selection.matched_count || 0)}; hiányzó: ${Number(data.cover_selection.missing_count || 0)}; többértelmű: ${Number(data.cover_selection.ambiguous_count || 0)}; fel nem használt kép: ${Number(data.cover_selection.unused_count || 0)}.</p>`:''}${data.warnings?.length?`<details><summary>${data.warnings.length} figyelmeztetés</summary><ul>${data.warnings.map(warning=>`<li>${e(warning)}</li>`).join('')}</ul></details>`:''}<div class="import-rows" role="list">${(data.rows || []).map(row=>`<div class="import-row" role="listitem"><strong>${e(row.title || 'Cím nélkül')}</strong><span class="status-badge">${e(labels[row.status] || row.status)}</span><small>${e(row.message)}</small></div>`).join('')}</div>${data.truncated?`<p>Az első 200 sor látható; a darabszámok a teljes, ${Number(data.total_count)} tételes fájlra vonatkoznak.</p>`:''}<div class="whole-actions">${actual?'<button class="btn btn-primary" onclick="app.openCatalogFilter(\'all\',\'all\')">Katalógus megnyitása</button><button class="btn" onclick="app.cancelImportPreview()">Új import</button>':`<button id="import-confirm" class="btn btn-primary" onclick="app.startImport()" ${data.new_count?'':'disabled'}>Import jóváhagyása (${Number(data.new_count || 0)})</button><button class="btn" onclick="app.cancelImportPreview()">Előnézet elvetése</button>`}</div></section>`;
        },
        async cancelImportPreview() {
            const state=this.importModel(); if(state.busy) return false;
            const generation=root.catalogClient.generation;
            const current=()=>this.clz===state && generation===root.catalogClient.generation;
            if(state.stage==='uncertain') {
                const pending=state.pendingSerialized?JSON.parse(state.pendingSerialized):null;
                if(pending && !identity.matches(pending,root.catalogClient) && !root.confirm?.('Ez a jelző másik vagy korábban nem azonosított katalógushoz tartozik: '+pending.server+'. Ellenőrizted ott az import eredményét, és lezárod a bizonytalan műveletet?')) return false;
            }
            // Own this state until both durable-marker and temporary-file cleanup
            // settle. Late cleanup must never erase a newer catalogue or selection.
            state.busy=true;this.refreshImport();
            try {
                if(state.stage==='uncertain') {
                    try{await identity.removeMarker(identity.storage(),pendingImportKey,state.pendingSerialized);}
                    catch{state.error='A korábbi import jelzője nem törölhető. Ellenőrizd a katalógust, majd indítsd újra az alkalmazást.';return false;}
                    if(!current())return false;
                    importNotice();
                }
                await root.CatalogCoverUpload?.release(root.catalogClient,state.stagedUpload);
                if(!current())return false;
                this.clz=null; for(const id of ['import-file','import-covers','import-cover-folder']) {const file=document.getElementById(id);if(file)file.value='';} this.refreshImport(); return true;
            } finally {state.busy=false;if(current())this.refreshImport();}
        },
        async startImportPreview() { return this.sendImport(false); },
        async startImport() { return this.sendImport(true); },
        async sendImport(actual) {
            const state=this.importModel();
            if(state.busy || state.stage==='uncertain' || !state.file || state.generation!==root.catalogClient.generation || root.catalogClient.state!=='ready' || (actual && !state.preview)) return;
            if(!/\.xml$/i.test(state.file.name) || state.file.size>10*1024*1024) {state.error='Válassz egy legfeljebb 10 MiB méretű XML fájlt.';this.refreshImport();return;}
            const covers=state.coverMode==='selected'?(state.covers || []):[];
            if(covers.some(file=>!file.size || file.size>10*1024*1024 || !/\.(jpe?g|png|gif|bmp|webp)$/i.test(file.name))) {state.error='JPG, PNG, GIF, BMP vagy WebP képet válassz, képenként legfeljebb 10 MiB méretben. Üres képfájl nem használható.';this.refreshImport();return;}
            // Reserve the operation before awaiting durable metadata. A second
            // click must not race the first native write and send another POST.
            state.busy=true;this.importInProgress=true;this.refreshImport();
            if(state.coverMode==='selected' && covers.length && root.CatalogCoverUpload) {
                const controller=new AbortController();this.clzUpload=controller;
                state.stage='staging';state.progress='Borítóképek átadása…';state.uploadPercent=0;this.refreshImport();
                try {
                    state.stagedUpload=await root.CatalogCoverUpload.prepare(root.catalogClient,covers,{signal:controller.signal,existing:state.stagedUpload,
                        onProgress:(done,total)=>{state.uploadPercent=Math.round(done/total*100);state.progress=`Borítóképek átadása · ${done} / ${total}`;this.refreshImport();}});
                } catch(error) {
                    state.busy=false;this.importInProgress=false;this.clzUpload=null;state.stage='file';state.preview=null;
                    state.error=error.name==='AbortError'?'A képfeltöltés megszakadt. Nem indult el a katalógus importja.':error.message;
                    if(this.clz===state && state.generation===root.catalogClient.generation)this.refreshImport();return;
                }
                if(this.clz!==state || state.generation!==root.catalogClient.generation || root.catalogClient.state!=='ready'){
                    root.CatalogCoverUpload.release(root.catalogClient,state.stagedUpload);state.busy=false;return;
                }
            }
            if(actual) {try{state.pendingSerialized=JSON.stringify({...identity.marker(root.catalogClient),id:identity.uuid()});await identity.storage().setItem(pendingImportKey,state.pendingSerialized);}catch{state.busy=false;this.importInProgress=false;state.error='Az import helyreállítási állapota nem tárolható ezen az eszközön. A mentés nem indult el.';this.refreshImport();return;}importNotice();}
            if(state.generation!==root.catalogClient.generation || root.catalogClient.state!=='ready' || this.clz!==state) {state.busy=false;this.importInProgress=false;return;}
            state.busy=true;state.stage=actual?'saving':'previewing';state.error=null;state.progress='Fájl feltöltése…';state.uploadPercent=0;
            this.importInProgress=true;this.refreshImport();
            const file=state.file; const generation=root.catalogClient.generation;
            const pendingSerialized=state.pendingSerialized;
            const form=new FormData(); form.append('file',file);
            if(state.coverMode==='selected') {
                if(state.stagedUpload)form.append('cover_upload_id',state.stagedUpload.id);
                else {form.append('cover_paths',JSON.stringify(covers.map(cover=>cover.webkitRelativePath || cover.name)));for(const cover of covers)form.append('covers',cover);}
            }
            const path=actual?'/api/import-clz':'/api/import-clz/preview';
            const valid=()=>this.clz===state && generation===root.catalogClient.generation;
            const finish=()=>{state.busy=false;if(valid()){this.importInProgress=false;this.clzUpload=null;}};
            const uncertain=()=>{finish();state.stage=actual?'uncertain':'file';state.preview=null;state.error=actual?'A kapcsolat megszakadt. Néhány tétel már mentve lehet. Ellenőrizd a katalógust, mielőtt új importot indítasz.':'Az előnézet nem készült el. Nem történt mentés.';if(valid())this.refreshImport();};
            const clearMarker=async()=>{try{await identity.removeMarker(identity.storage(),pendingImportKey,pendingSerialized);importNotice();return true;}catch{state.error='Az import eredménye megérkezett, de a nyugta jelzője nem törölhető. Ellenőrizd a katalógust új import előtt.';return false;}};
            const received=async(status,responseText)=>{
                finish(); if(!valid())return;
                const staged=Boolean(state.stagedUpload);
                if(state.stagedUpload && (actual || status===404 || status===409))state.stagedUpload=null;
                let data;try{data=JSON.parse(responseText);}catch{state.stage=actual?'uncertain':'file';state.error=actual?'A mentés eredménye nem olvasható. Ellenőrizd a katalógust az újrapróbálás előtt.':'A szerver válasza nem olvasható.';this.refreshImport();return;}
                if(status>=200 && status<300 && state.coverMode==='selected' && data.cover_selection?.selected_count!==covers.length) {
                    state.stage=actual?'uncertain':'file';state.preview=null;
                    state.error=actual?'A szerver nem igazolta a kiválasztott képek feldolgozását. Az import már menthetett adatokat; ellenőrizd a katalógust újrapróbálás előtt.':'Ez a szerver még nem támogatja a kiválasztott képek ellenőrzött importját. Frissítsd a szervert, vagy válaszd az XML útvonalait a szerveren.';
                    this.refreshImport();return;
                }
                if(status>=200 && status<300 && (!Array.isArray(data.rows) || !Number.isInteger(data[actual?'imported_count':'new_count']))) {state.stage=actual?'uncertain':'file';state.preview=null;state.error='A szerver eredménye nem igazolható. Ellenőrizd a katalógust az újrapróbálás előtt.';this.refreshImport();return;}
                if(status>=200 && status<300) {state.stage=actual?'result':'preview';state[actual?'result':'preview']=data;state.error=null;if(actual){state.stagedUpload=null;this.books=[];await clearMarker();}}
                else {state.preview=null;state.stage=actual && status>=500?'uncertain':'file';state.error=status===404&&staged?'Az átadott borítóképek már nem érhetők el. Készíts új előnézetet: a képeket ismét átadjuk a katalógusnak.':status===404&&!actual?'Ez a szerver még nem támogatja az import előnézetét. A szervert 0.4.0 vagy újabb verzióra kell frissíteni.':`HTTP ${status}: ${typeof data.detail==='string'?data.detail:'A fájl nem dolgozható fel.'}${actual&&status>=500?' A katalógusban már lehetnek mentett tételek; ellenőrizd újrapróbálás előtt.':''}`;}
                if(actual && status>=400 && status<500) await clearMarker();
                if(!valid())return;
                this.refreshImport();
            };
            if(root.catalogLifecycle?.bridge?.android && root.catalogClient.mode==='local') {
                // Local Android uses the private process transport, including
                // native multipart transfers and its private authentication.
                const controller=new AbortController();this.clzUpload=controller;
                state.uploadPercent=undefined;state.progress='A fájlok átadása a helyi katalógusnak…';this.refreshImport();
                try {const response=await root.catalogClient.fetch(path,{method:'POST',body:form,timeout:300000,signal:controller.signal});await received(response.status,await response.text());}
                catch {uncertain();}
                return;
            }
            const xhr=new XMLHttpRequest();this.clzUpload=xhr;root.catalogClient.prepareUpload(xhr,path);xhr.timeout=300000;
            xhr.upload.addEventListener('progress',event=>{if(!valid())return; if(event.lengthComputable) state.uploadPercent=Math.round(event.loaded/event.total*100); if(state.uploadPercent===100) {state.uploadPercent=undefined;state.progress='A szerver feldolgozza a fájlt…';}this.refreshImport();});
            xhr.addEventListener('load',()=>received(xhr.status,xhr.responseText));
            for(const event of ['error','abort','timeout']) xhr.addEventListener(event,uncertain);
            try{xhr.send(form);}catch{uncertain();}
        }
    };
    Object.assign(App.prototype, methods);
    const originalRender=App.prototype.render;
    App.prototype.render=async function(page) {
        if(root.catalogClient.state!=='ready')return;
        if(!this.hidePersonForm()) {root.history.replaceState(null,'',`#${this.currentPage}`);return;}
        return originalRender.call(this,page);
    };
    const originalBack=App.prototype.handleBackNavigation;
    App.prototype.handleBackNavigation=function() {
        const modal=document.getElementById('person-form-container');
        if(modal && !modal.hidden){this.hidePersonForm();return true;}
        if(this.currentPage==='people' && this.selectedPersonId && root.matchMedia('(max-width:960px)').matches){this.closePersonDetail();return true;}
        if(document.getElementById('book-form-container')?.classList.contains('active'))return originalBack.call(this);
        if(this.currentPage==='library' && this.catalogReturn){this.backToLibrary();return true;}
        return originalBack.call(this);
    };
    const originalClose=App.prototype.backToLibrary;
    App.prototype.backToLibrary=function() {
        const destination=this.catalogReturn; const closed=originalClose.call(this); if(closed===false)return false;
        if(destination && this.editingBookId===null){this.catalogReturn=null;this.selectedPersonId=destination.person;this.render(destination.page);}
    };
    const originalVisibility=App.prototype.setCatalogVisible;
    App.prototype.setCatalogVisible=function(visible) {
        const restoring=visible && this.catalogVisible===false;
        this.catalogVisible=visible;
        if(!visible){
            this.gameLibrary?.reset();this.gameSummaryRequest=(this.gameSummaryRequest||0)+1;this.gameLibrarySummaryState='idle';
            this.gameStoreFilter='';this.gamePlatformFilter='';this.gameKindFilter='all';
            this.renderRevision=(this.renderRevision||0)+1;this.people=[];this.books=[];this.selectedBook=null;this.selectedPersonId=null;this.personSelection=(this.personSelection||0)+1;this.hidePersonForm(true);
            for(const id of ['overview-content','people-list','person-detail','books-list']) {const element=document.getElementById(id);if(element)element.innerHTML=message('Kapcsolódás után az adatok újratöltődnek…');}
            const count=document.getElementById('library-item-count');if(count)count.textContent='…';
        }
        if(this.clz && this.clz.generation!==root.catalogClient.generation){
            if(this.clz.stage==='saving' || this.clz.stage==='uncertain') {this.clzUpload?.abort();this.clz.busy=false;this.clz.stage='uncertain';this.clz.error='A szerverkapcsolat megváltozott. Az előző szerveren már lehetnek mentett tételek. Ellenőrizd az előző katalógust, mielőtt új fájlt választasz.';this.clz.preview=null;}
            else this.clz=null;
        }
        originalVisibility.call(this,visible);
        if(restoring && this.currentPage==='library' && document.getElementById('book-form-container')?.classList.contains('active')) {
            if (document.getElementById('edit-item-form')) {
                // Never leave an old-generation preview behind a recovered draft.
                const panel = document.querySelector('.library-detail-panel');
                panel?.classList.remove('open');
                panel?.replaceChildren();
                this.loadPeopleOnly();
            }
            this.loadBooks();
        }
        if(visible && this.currentPage==='import') this.refreshImport();
        importNotice();
    };
    function appearance(value) {
        if(!['system','light','dark'].includes(value))value='system';
        if(value==='system') delete document.body.dataset.theme; else document.body.dataset.theme=value;
        root.localStorage.setItem('catalogAppearance',value);
    }
    document.addEventListener('DOMContentLoaded',()=>{
        const select=document.getElementById('appearance-selector');const value=root.localStorage.getItem('catalogAppearance') || 'system';
        appearance(value);select.value=['system','light','dark'].includes(value)?value:'system';select.addEventListener('change',()=>appearance(select.value));
        document.getElementById('client-version').textContent=root.MEDIA_CATALOG_CLIENT.version || '–';
        root.catalogClient.addEventListener('statechange',()=>{const label=document.getElementById('server-version');label.textContent=root.catalogClient.info?.app_version || 'A szerver nem közli a verzióját.';});
    });
})(window);
