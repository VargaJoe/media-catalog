/* Shelf state is scoped to one live catalog session. No persisted visibility overrides. */
(function (root) {
    'use strict';
    const enabled = () => root.catalogClient?.info?.shelf_tools === 1;
    const escape = value => String(value ?? '').replace(/[&<>"']/g, ch =>
        ({'&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;'}[ch]));
    const modes = {normal:'Normál', private:'Csak privát', all:'Mind'};
    const filters = () => root.ShelfFilters;
    let visibility = 'normal', extra = {}, groupId = null, snapshot = null;
    let modal, toast, epoch = 0;
    const mode = () => visibility;
    const key = () => [visibility, extra, groupId];
    const active = () => visibility !== 'normal' || !!groupId || !!Object.keys(extra).length;
    const currentGroup = () => snapshot?.groups.find(row => row.id === groupId);
    const allowed = row => visibility === 'all' || row.private === (visibility === 'private');

    function clearFilters() {
        extra = {};
        groupId = null;
    }
    function reset() {
        const refresh = visibility !== 'normal';
        visibility = 'normal';
        if (refresh) snapshot = null;
        clearFilters();
        return refresh;
    }
    function closeDialog(force = false) {
        if (!modal) return false;
        if (force || !modal.busy) {
            modal.close();
            modal.remove();
            modal = null;
        }
        return true;
    }
    function leavePage() {
        epoch++;
        closeDialog(true);
        toast?.remove();
    }
    function disconnect(app) {
        leavePage();
        reset();
        snapshot = null;
        app.libraryQuery = '';
        app.libraryLetter = 'all';
        app.librarySearchOpen = false;
    }
    function notify(message, undo) {
        toast?.remove();
        const notice = toast = document.createElement('div');
        notice.className = 'shelf-toast';
        notice.setAttribute('role','status');
        notice.textContent = message;
        if (undo) {
            const button = document.createElement('button');
            button.textContent = 'Visszavonás';
            button.onclick = () => { notice.remove(); undo(); };
            notice.append(button);
        }
        document.body.append(notice);
        setTimeout(() => notice.remove(), undo ? 9000 : 5000);
    }
    async function request(path = '', method = 'GET', payload, signal) {
        const session = epoch;
        const response = await catalogClient.fetch('/api/shelf' + path, {
            method, signal, background:true, timeout:method === 'GET' ? 120000 : 30000,
            ...(payload ? {headers:{'Content-Type':'application/json'},
                body:JSON.stringify({...payload,catalog_id:snapshot.catalog_id})} : {})
        });
        if (session !== epoch) throw new Error('A katalógus megváltozott.');
        if (!response.ok) {
            const problem = new Error(response.status === 409
                ? 'Közben változtak az adatok. Frissítsd a katalógust a folytatáshoz.'
                : response.status === 422 ? 'Ellenőrizd a nevet és a feltételeket.' : 'Nem sikerült a művelet. Frissítsd a katalógust.');
            problem.reload = response.status !== 422;
            throw problem;
        }
        const data = await response.json();
        if (session !== epoch || signal?.aborted) throw new Error('A katalógus megváltozott.');
        return data;
    }
    async function project(items, signal, library) {
        if (!enabled()) return items;
        const result = await request('', 'GET', null, signal);
        const byId = new Map(result.items.map(row => [row.id, row]));
        const rows = items.filter(item => {
            const row = byId.get(item.id);
            if (!row || row.item_instance !== item.item_instance || typeof row.private !== 'boolean') {
                throw new Error('A katalógus frissítése szükséges.');
            }
            if (!allowed(row)) return false;
            item.shelf = row;
            return true;
        });
        if (library) snapshot = result;
        return rows;
    }
    function limitGameReferences(books, summaries) {
        if (!enabled() || visibility === 'all') return;
        const ids = new Set(books.map(row => row.id));
        for (const summary of summaries.values()) {
            if (summary.base_game_id != null && !ids.has(summary.base_game_id)) summary.base_game_title = '';
        }
    }

    // One filter vocabulary for immediate browsing and saved groups.
    function rulesFor(app) {
        const rules = {...extra};
        if (app.libraryQuery?.trim()) rules.query = app.libraryQuery.trim();
        if (app.currentMediaTypeFilter !== 'all') rules.mediaType = app.currentMediaTypeFilter;
        if (app.libraryOwnership && app.libraryOwnership !== 'all') rules.ownership = app.libraryOwnership;
        else if (app.libraryOwnedOnly) rules.ownership = 'owned';
        if (!rules.mediaType || rules.mediaType === 'game') {
            if (app.gameStoreFilter) rules.gameStore = app.gameStoreFilter;
            if (app.gamePlatformFilter) rules.gamePlatform = app.gamePlatformFilter;
            if (app.gameKindFilter && app.gameKindFilter !== 'all') rules.gameKind = app.gameKindFilter;
        }
        return rules;
    }
    function setRules(app, rules) {
        const {query='', mediaType='all', ownership='all', gameStore='', gamePlatform='', gameKind='all', ...rest} = rules;
        extra = rest;
        Object.assign(app, {libraryQuery:query, librarySearchOpen:!!query, currentMediaTypeFilter:mediaType,
            libraryOwnership:ownership, libraryOwnedOnly:ownership === 'owned', gameStoreFilter:gameStore,
            gamePlatformFilter:gamePlatform, gameKindFilter:gameKind});
    }
    function changeType(app, type) {
        if (!enabled()) return;
        const rules = filters().compatible(rulesFor(app), type);
        setRules(app, rules);
    }
    function hidePanels(app) {
        if (app.isMobileTimeline()) root.CatalogShell?.closePanel(false);
        app.selectedBook = null;
        app.bookSelection = (app.bookSelection || 0) + 1;
    }
    function changeMode(app, value) {
        if (!Object.hasOwn(modes, value)) return;
        visibility = value;
        // A skin or sort event may repaint before the next request completes.
        snapshot = null;
        app.books = [];
        app.loadedShelf = null;
        hidePanels(app);
        return app.render(app.currentPage);
    }
    function apply(app, rules, group = groupId) {
        groupId = group;
        setRules(app, rules);
        app.libraryLetter = 'all';
        hidePanels(app);
        // Keep the loaded snapshot and rebuild only the view.
        const panel = document.querySelector('.library-detail-panel');
        panel?.classList.remove('open');
        panel?.replaceChildren();
        const query = document.getElementById('library-search');
        if (query) query.value = app.libraryQuery;
        document.getElementById('library-search-row').hidden = !app.librarySearchOpen;
        document.getElementById('library-ownership').value = app.libraryOwnership;
        document.querySelectorAll('.media-filter-button').forEach(button => button.classList.toggle('active',
            button.textContent.trim() === (app.currentMediaTypeFilter === 'all' ? 'Összes' : app.getMediaTypeLabel(app.currentMediaTypeFilter))));
        document.querySelectorAll('.alpha-button').forEach(button => button.classList.toggle('active', button.textContent.trim() === 'Összes'));
        app.syncGameLibraryFilters();
        app.displayBooks();
        app.syncLibraryPanels();
    }
    function unsupported(group) {
        return group.version !== 1 || !group.rules || (group.rules.listId &&
            !snapshot.lists.some(list => list.id === group.rules.listId));
    }
    function select(app, base) {
        if (!snapshot) return [];
        const rules = rulesFor(app);
        const group = currentGroup();
        const invalid = groupId && (!group || unsupported(group));
        const gameUnavailable = app.gameLibrarySummaryState !== 'ready' && app.gameLibrarySummaryState !== 'idle' &&
            [rules,group?.rules].some(row => row?.gameKind || row?.gamePlatform || row?.gameStore);
        renderControls(app, rules, group, invalid, gameUnavailable);
        if (invalid || gameUnavailable) return [];
        const rows = app.books.filter(row => (!group || filters().match(row, group.rules)) && filters().match(row, rules));
        return root.CatalogView.select(rows, {letter:base.letter, sort:base.sort, direction:base.direction});
    }
    function sidebar() {
        if (!enabled()) return '';
        return `<div class="sidebar-section shelf-sidebar">
            <label class="library-owned-filter">Láthatóság<select id="shelf-mode" onchange="ShelfTools.changeMode(app,this.value)">
                ${Object.entries(modes).map(([v,label])=>`<option value="${v}" ${visibility===v?'selected':''}>${label}</option>`).join('')}
            </select></label>
            <label class="library-owned-filter">Saját lista<select id="shelf-list" disabled></select></label>
            <button type="button" class="shelf-btn" id="shelf-advanced" onclick="ShelfTools.advanced(app)" disabled>Összetett szűrés</button>
            <button type="button" class="shelf-btn" id="shelf-groups" onclick="app.openDynamicGroups()" disabled>Dinamikus csoportok</button>
        </div>`;
    }
    function renderControls(app, rules, group, invalid, gameUnavailable) {
        const list = document.getElementById('shelf-list');
        if (!list) return;
        if (list.snapshot !== snapshot) {
            list.snapshot = snapshot;
            list.replaceChildren(new Option('Minden tétel',''), ...snapshot.lists.map(row=>new Option(row.name,row.id)));
            list.disabled = false;
            list.onchange = () => {
                if (list.value) extra.listId = list.value;
                else delete extra.listId;
                app.displayBooks();
                if (app.isMobileTimeline() && app.isLibrarySidebarOpen) app.toggleLibrarySidebar();
            };
            document.getElementById('shelf-advanced').disabled = false;
            document.getElementById('shelf-groups').disabled = false;
        }
        list.value = extra.listId || '';
        const bar = document.getElementById('shelf-chips');
        bar.replaceChildren();
        function chip(label, action, important) {
            const button = document.createElement('button');
            button.type = 'button';
            button.className = important ? 'shelf-chip prominent' : 'shelf-chip';
            button.textContent = label + ' ×';
            button.setAttribute('aria-label', label+' – eltávolítás');
            button.onclick = action;
            bar.append(button);
        }
        if (visibility !== 'normal') chip(modes[visibility]+' · Normál nézet',()=>changeMode(app,'normal'),true);
        if (groupId) chip((invalid?'Javítandó feltétel · ':'')+(group?.name || 'Törölt csoport'),()=>apply(app,rules,null),true);
        if (gameUnavailable) bar.append('A játékszűrő adatai nem érhetők el.');
        for (const {key,label} of filters().chips(rules,snapshot.lists)) {
            chip(label,()=>{
                if (key.startsWith('missing:')) {
                    rules.missing = rules.missing.filter(field=>field !== key.slice(8));
                    if (!rules.missing.length) delete rules.missing;
                } else delete rules[key];
                apply(app, key === 'mediaType' ? filters().compatible(rules,'all') : rules);
            });
        }
        bar.hidden = !bar.childNodes.length;
    }

    function dialog(title, body, footer = '', wide = false) {
        root.CatalogShell?.closePanel(false);
        closeDialog(true);
        const box = modal = document.createElement('dialog');
        box.className = 'shelf-dialog' + (wide ? ' wide' : '');
        box.setAttribute('aria-labelledby','shelf-title');
        box.innerHTML = `<header><h2 id="shelf-title">${escape(title)}</h2>
            <button type="button" class="shelf-btn" data-close aria-label="Bezárás">×</button></header>
            <div class="shelf-body">${body}</div>
            <div class="shelf-error" role="alert" hidden></div>
            ${footer ? '<footer>'+footer+'</footer>' : ''}`;
        box.querySelectorAll('[data-close]').forEach(button=>button.onclick=()=>closeDialog());
        box.oncancel = event => { event.preventDefault(); closeDialog(); };
        box.onclose = () => { box.remove(); if (modal === box) modal = null; };
        document.body.append(box);
        box.showModal();
        return box;
    }
    const cancel = '<button type="button" class="shelf-btn" data-close>Mégse</button>';
    const save = label => `<button type="button" class="shelf-btn primary" data-save>${label}</button>`;
    function problem(box, message) {
        const area = box.querySelector('.shelf-error');
        area.hidden = !message;
        area.textContent = message || '';
    }
    async function submit(box, operation) {
        if (box.busy || box !== modal) return;
        box.busy = true;
        const buttons = [...box.querySelectorAll('button:enabled,input:enabled,textarea:enabled,select:enabled')];
        buttons.forEach(el=>el.disabled = true);
        problem(box,'');
        try {
            await operation();
        } catch (error) {
            if (box !== modal) return;
            if (error.reload === false) {
                problem(box,error.message);
            } else {
                // A failed transport might have committed. Refresh before allowing a second write.
                const failure = dialog('Ellenőrzés szükséges',`<p>${escape(error.reload ? error.message :
                    'A mentés eredménye bizonytalan. Frissítsd a katalógust az ellenőrzéshez.')}</p>`, save('Frissítés'));
                failure.querySelector('[data-save]').onclick = () => app.render('library');
            }
        } finally {
            box.busy = false;
            buttons.forEach(el=>el.disabled = false);
        }
    }
    function actions(book) {
        if (!enabled() || !book.shelf) return '';
        return `<button type="button" class="sheet-tool shelf-item" onclick="ShelfTools.item(${Number(book.id)})" aria-haspopup="dialog">Listák és láthatóság</button>`;
    }
    function decorate(container) {
        for (const card of container.querySelectorAll('.book-card')) {
            const id = Number(card.dataset.itemId || card.dataset.flowId);
            const icon = document.createElement('span');
            icon.className = 'shelf-more';
            icon.title = 'Listák és láthatóság (Shift + F10)';
            icon.setAttribute('aria-hidden','true');
            icon.textContent = '•••';
            const open = event => {
                event.preventDefault();
                event.stopPropagation();
                item(id);
            };
            icon.onclick = open;
            card.append(icon);
            card.setAttribute('aria-keyshortcuts','Shift+F10');
            card.oncontextmenu = open;
            card.onkeydown = event => {
                if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) open(event);
            };
        }
    }
    function item(id) {
        const row = app.books.find(entry=>entry.id === id);
        if (!row?.shelf || !snapshot) return;
        const hidden = row.shelf.private;
        const box = dialog('Listák és láthatóság',`
            <strong>${escape(row.title)}</strong>
            <button class="shelf-btn" data-lists>Saját listák</button>
            <button class="shelf-btn" data-private>${hidden?'Megjelenítés a normál nézetben':'Priváttá teszem'}</button>
            <p>A privát tétel alapesetben rejtve marad. A hozzáférési jogosultságok nem változnak.</p>`);
        box.querySelector('[data-lists]').onclick = () => memberships(row);
        box.querySelector('[data-private]').onclick = () => setPrivate(box,row,!hidden);
    }
    function setPrivate(box,row,value) {
        submit(box, async ()=>{
            await request('/items/'+row.id+'/privacy','PUT',{item_instance:row.item_instance,private:value});
            if (modal !== box) return;
            const generation = catalogClient.generation;
            hidePanels(app);
            await app.render('library');
            if (generation !== catalogClient.generation || app.currentPage !== 'library') return;
            const guard = epoch;
            notify(value ? 'A tétel privát lett.' : 'A tétel újra látható.',()=>{
                if (epoch !== guard) return;
                const undo = dialog('Láthatóság', '<p>Visszaállítás…</p>');
                setPrivate(undo,row,!value);
            });
        });
    }
    function memberships(row) {
        const source = row.shelf;
        const linked = snapshot.items.some(other=>other.id !== row.id && other.target_id === source.target_id);
        const box = dialog('Saját listák',`<strong>${escape(row.title)}</strong>
            ${linked ? '<p>A tagság a tartalom összekapcsolt kiadásaira együtt vonatkozik.</p>' : ''}
            <input type="search" aria-label="Listák keresése" placeholder="Listák keresése" data-search>
            <div class="shelf-members"></div>
            <label>Új lista létrehozása ezzel a tétellel<input type="text" data-name maxlength="200" placeholder="Új lista neve"></label>`,
            cancel+save('Mentés'));
        const host = box.querySelector('.shelf-members');
        if (!snapshot.lists.length) host.textContent = 'Még nincs saját listád.';
        const checks = snapshot.lists.map(list=>{
            const label = document.createElement('label');
            const check = document.createElement('input');
            check.type = 'checkbox';
            check.checked = source.direct_list_ids.includes(list.id);
            label.append(check, list.name);
            if (!check.checked && source.list_ids.includes(list.id)) label.append(' · rész szerepel rajta');
            host.append(label);
            return {list,check,label};
        });
        box.querySelector('[data-search]').oninput = event=>{
            const q = event.target.value.trim().toLocaleLowerCase('hu');
            for (const {list,label} of checks) label.hidden = !list.name.toLocaleLowerCase('hu').includes(q);
        };
        box.querySelector('[data-save]').onclick = ()=>{
            const changes = checks.filter(({list,check})=>check.checked !== source.direct_list_ids.includes(list.id))
                .map(({list,check})=>({id:list.id,revision:list.revision,member:check.checked}));
            const new_name = box.querySelector('[data-name]').value.trim();
            if (!changes.length && !new_name) return closeDialog();
            submit(box,async()=>{
                await request('/items/'+row.id+'/lists','PUT',{changes,new_name:new_name || undefined,
                    target_id:source.target_id,item_instance:row.item_instance});
                if (modal !== box) return;
                hidePanels(app);
                await app.render('library');
                notify('A listatagságok mentve.');
            });
        };
    }

    function advanced(app, group = null, initial = null) {
        if (!snapshot) return;
        const rules = initial || group?.rules || rulesFor(app);
        const box = dialog(group ? 'Szabályok módosítása' : 'Összetett szűrés',
            `<div data-fields></div>`,`<button class="shelf-btn" data-reset>Alaphelyzet</button>
            <button class="shelf-btn" data-store>${group?'Név és mentés':'Mentés csoportként'}</button>
            ${cancel}${save('Mutatás')}`,true);
        const confirm = box.querySelector('[data-save]');
        const store = box.querySelector('[data-store]');
        let form;
        const preview = ()=>{
            if (!form) return;
            try {
                const values = form.read();
                const current = group ? null : currentGroup();
                const count = app.books.filter(row=>(!current || (!unsupported(current) && filters().match(row,current.rules))) &&
                    filters().match(row,values)).length;
                confirm.textContent = group ? 'Próba · '+count+' találat' : count+' találat megjelenítése';
                confirm.disabled = false;
                store.disabled = !Object.keys(values).length;
                problem(box,'');
            } catch (error) {
                confirm.disabled = store.disabled = true;
                problem(box,error.message);
            }
        };
        form = filters().mount(box.querySelector('[data-fields]'),{items:app.books,lists:snapshot.lists,rules,onChange:preview});
        preview();
        box.querySelector('[data-reset]').onclick = ()=>form.reset();
        confirm.onclick = ()=>{
            try {
                const draft = form.read();
                closeDialog();
                apply(app,draft,group ? null : groupId);
            } catch (e) {problem(box,e.message);}
        };
        store.onclick = ()=>{
            try { saveGroup(app,form.read(),group); } catch (e) { problem(box,e.message); }
        };
    }
    function saveGroup(app, rules, group) {
        const count = app.books.filter(row=>filters().match(row,rules)).length;
        const box = dialog(group?'Dinamikus csoport szerkesztése':'Új dinamikus csoport',`
            <label>Név<input type="text" data-name maxlength="200" required autofocus></label>
            <label>Leírás<textarea data-description maxlength="4000" rows="2"></textarea></label>
            <p>${escape(filters().describe(rules,snapshot.lists).join(' · '))}</p>
            <strong>${count} találat a jelenlegi láthatósággal</strong>
            <p>A csoport csak a feltételeket menti. A láthatóság, a rendezés és a lapozás külön beállítás marad.</p>
            ${!group && groupId?'<p>Csak a most beállított szűrők kerülnek az új csoportba, az eredeti csoport szabályai nem.</p>':''}`,
            '<button class="shelf-btn" data-back>Feltételek</button>'+cancel+
            (group?'<button class="shelf-btn" data-copy>Mentés másként</button>':'')+save('Mentés'));
        const name = box.querySelector('[data-name]'), description = box.querySelector('[data-description]');
        name.value = group?.name || '';
        description.value = group?.description || '';
        box.querySelector('[data-back]').onclick = () => advanced(app,group,rules);
        function persist(edit) {
            if (!name.value.trim()) {problem(box,'Adj nevet a csoportnak.'); name.focus(); return;}
            submit(box, async ()=>{
                const saved = await request('/groups'+(edit?'/'+encodeURIComponent(group.id):''),edit?'PUT':'POST',
                    {name:name.value.trim(),description:description.value.trim(),version:1,rules,revision:edit?group.revision:undefined});
                if (modal !== box) return;
                snapshot.groups = snapshot.groups.filter(row=>row.id !== saved.id).concat(saved);
                closeDialog(true);
                apply(app,{},saved.id);
                notify('A dinamikus csoport mentve.');
            });
        }
        box.querySelector('[data-save]').onclick = ()=>persist(!!group);
        if (group) box.querySelector('[data-copy]').onclick = ()=>persist(false);
    }
    async function groups(app) {
        if (app.currentPage !== 'library') {
            await app.render('library');
            if (app.currentPage !== 'library' || app.loadedShelf !== catalogClient.generation) return;
        }
        if (!snapshot) return;
        const box = dialog('Dinamikus csoportok',`
            <p>A találatok automatikusan követik a katalógus változásait.</p>
            <div class="shelf-groups"></div>`,cancel+save('Új csoport'),true);
        box.querySelector('[data-save]').onclick = ()=>advanced(app,null,{});
        const list = box.querySelector('.shelf-groups');
        if (!snapshot.groups.length) list.textContent = 'Még nincs mentett szűrésed.';
        for (const group of snapshot.groups) {
            const row = document.createElement('article');
            const valid = !unsupported(group);
            const count = valid ? app.books.filter(book=>filters().match(book,group.rules)).length : 0;
            row.innerHTML = `<button type="button" class="shelf-group-open" ${valid?'':'disabled'}>
                <strong>${escape(group.name)}</strong><span>${valid ? count+' tétel' : 'Javítandó feltétel'}</span></button>
                ${group.description ? '<p>'+escape(group.description)+'</p>' : ''}
                <p>${valid ? escape(filters().describe(group.rules,snapshot.lists).join(' · ')) :
                    group.version === 1 ? 'A hivatkozott lista már nem érhető el.' : 'Újabb kliens szükséges.'}</p>
                ${group.version === 1 ? '<div><button class="shelf-btn" data-edit>Szerkesztés</button> <button class="shelf-btn" data-delete>Törlés</button></div>' : ''}`;
            list.append(row);
            row.querySelector('.shelf-group-open').onclick = ()=>{ closeDialog(); apply(app,{},group.id); };
            if (group.version !== 1) continue;
            row.querySelector('[data-edit]').onclick = ()=>advanced(app,group);
            row.querySelector('[data-delete]').onclick = ()=>{
                const ask = dialog('Csoport törlése',`<p>Törlöd a(z) „${escape(group.name)}” csoportot? A tételek megmaradnak.</p>`,cancel+save('Törlés'));
                ask.querySelector('[data-save]').onclick = ()=>submit(ask,async()=>{
                    await request('/groups/'+encodeURIComponent(group.id),'DELETE',{revision:group.revision});
                    if (modal !== ask) return;
                    snapshot.groups = snapshot.groups.filter(g=>g.id !== group.id);
                    if (groupId === group.id) groupId = null;
                    closeDialog(true);
                    app.displayBooks();
                    groups(app);
                });
            };
        }
    }
    root.ShelfTools = {enabled, mode, key, active, reset, changeMode, changeType, clearFilters, disconnect, leavePage,
        limitGameReferences, sidebar, actions, decorate, closeDialog, item, advanced, groups, select,
        load:(items,signal)=>project(items,signal,true), visibleItems:items=>project(items,null,false)};
})(window);
