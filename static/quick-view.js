// A skin chooses the starting order and fields. Preferences contain only known
// identifiers, never captions, catalog rows or executable markup.
(function (root) {
    'use strict';
    const specials = {type:'Típusspecifikus adatok', characters:'Szereplők és közreműködők', links:'Linkek'};
    const storageKey = skin => 'catalog.quickView.v1.' + skin;

    function describe(block) {
        if (typeof block === 'string') return {id:block, title:specials[block], keys:[block], special:true};
        const [title, fields] = block;
        const keys = fields.split(' ');
        return {id:block[2] || keys[0], title, keys};
    }

    function model(catalog, defaults, saved) {
        const groups = defaults.map(describe);
        const initial = new Set(groups.flatMap(group => group.keys));
        // Some skins combine fields from several groups in a single short list.
        for (const group of catalog.map(describe)) {
            const extra = group.keys.filter(key => !initial.has(key));
            if (!extra.length) continue;
            const target = groups.find(entry => entry.id === group.id);
            if (target) target.keys.push(...extra);
            else groups.push({...group, keys:extra});
        }
        const byId = new Map(groups.map(group => [group.id,group]));
        const valid = Array.isArray(saved?.order) && Array.isArray(saved?.fields);
        const order = new Set([...(valid ? saved.order : []), ...byId.keys()]);
        const keys = new Set(groups.flatMap(group => group.keys));
        const selected = valid ? new Set(saved.fields.filter(key => keys.has(key))) : initial;
        return {groups:[...order].filter(id => byId.has(id)).map(id => byId.get(id)), selected};
    }

    function blocks({groups, selected}, keepIds = false) {
        const result = [];
        for (const group of groups) {
            const fields = group.keys.filter(key => selected.has(key));
            if (fields.length) result.push(group.special ? group.id : [group.title, fields.join(' '), ...(keepIds ? [group.id] : [])]);
        }
        return result;
    }

    // Give every selectable field a value without reading the user's catalog.
    const example = {
        publisher:'Vega Műhely', publication_year:2024, isbn:'5990000000014', genre:'Stratégia',
        language:'magyar', country:'Magyarország', format:'Dobozos', pages:48,
        collection_status:true, location:'Játékkönyvtár', quantity:1,
        series:'Csillagközi kalandok', issue_no:2, edition:'Gyűjtői kiadás', printed_by:'Holdfény Nyomda',
        width:'14 cm', height:'19 cm', width_mm:140, height_mm:190, thickness_mm:32, weight_g:420,
        original_title:'Star Trail', original_subtitle:'The Outpost', original_publisher:'Orbit Studio',
        original_publish_date:'2023-10-12', original_country:'Kanada', original_language:'angol',
        extras:'Csillagtérkép és kézikönyv',
        owner:'Minta Anna', acquisition_date:'2025-11-08', acquisition_source:'Mintabolt',
        condition:'Újszerű', signed_by:'Minta Réka', acquisition_price:'8 990 Ft', current_value:'12 000 Ft',
        read_it:false, reading_dates:'2025-11-09, 2025-11-16', tags:'Világűr, kooperatív',
        subjects:'Űrkutatás', rare:false, rating:9,
        plot:'Építsetek közös kutatóállomást a távoli csillag körül.', notes:'Közös játék estére.',
        date_added:'2026-12-28', last_modified:'2026-12-29',
        type:'PC · 2–4 játékos · PEGI 7', characters:'Minta Réka – zene', links:'example.test'
    };
    if (typeof module !== 'undefined') {
        module.exports = {model, blocks, example};
        return;
    }
    const host = document.getElementById('quick-view-settings');
    let skin, state;
    root.QuickView = {blocks: () => state && blocks(state,layoutManager.active?.format === 2)};
    if (!host) return;

    function element(parent, tag, text) {
        const node = document.createElement(tag);
        if (text) node.textContent = text;
        parent.append(node);
        return node;
    }
    function check(parent, title) {
        const label = element(parent,'label');
        const input = element(label,'input');
        input.type = 'checkbox';
        element(label,'span',title);
        return input;
    }

    function preview(revealKey) {
        const list = host.querySelector('.quick-example');
        list.replaceChildren();
        let target;
        for (const block of blocks(state,true)) {
            if (typeof block === 'string') {
                const heading = element(list,'h5',specials[block]);
                element(list,'p',example[block]);
                if (block === revealKey) target = heading;
            } else {
                const [title, keys] = block;
                const fields = keys.split(' ');
                const entries = fields.map(key => [key,example[key]]);
                const section = element(list,'section');
                const html = root.ItemDetails.previewFields(entries,title,'game');
                section.innerHTML = root.SkinFlow.section(layoutManager.active,block,html);
                const index = fields.indexOf(revealKey);
                if (index >= 0) target = section.querySelectorAll('.preview-row')[index];
            }
        }
        if (!list.childElementCount) element(list,'p','Ehhez a mintához csak a fejléc látszik.');
        // Keep the checkbox under the pointer. Only move the preview's own scrollbar.
        const panel = list.parentElement;
        if (target && panel.scrollHeight > panel.clientHeight) {
            const bounds = panel.getBoundingClientRect();
            const row = target.getBoundingClientRect();
            if (row.top < bounds.top + 12 || row.bottom > bounds.bottom - 12) {
                panel.scrollTop += row.top - bounds.top - panel.clientHeight / 2;
            }
        }
    }

    let revision = 0;
    async function save({reset = false, revealKey} = {}) {
        const message = host.querySelector('[role=status]');
        const change = ++revision;
        const id = skin;
        const value = {order:state.groups.map(group => group.id), fields:[...state.selected]};
        preview(revealKey);
        root.dispatchEvent(new CustomEvent('quick-view-change'));
        try {
            const library = layoutManager.library;
            if (layoutManager.active.format === 2) await library.saveQuick(id,reset ? null : value);
            else if (library.native) {
                await library.change(data => {
                    if (reset) delete data.preferences[id];
                    else data.preferences[id] = value;
                });
            } else if (reset) localStorage.removeItem(storageKey(id));
            else localStorage.setItem(storageKey(id), JSON.stringify(value));
            if (revision !== change) return;
            message.textContent = reset ? 'A nézet alapértékei visszaálltak.' : 'Mentve ezen az eszközön.';
        } catch {
            if (revision === change) message.textContent = 'A beállítást nem sikerült menteni. Csak az aktuális nézetben érvényes.';
        }
    }

    function renderGroups() {
        const options = host.querySelector('.quick-options');
        options.replaceChildren();
        const {groups, selected} = state;
        for (const group of groups) {
            const row = element(options,'div');
            row.className = 'quick-group';
            row.dataset.group = group.id;
            const tools = element(row,'div');
            tools.className = 'quick-tools';
            const all = check(tools,group.title);
            const fields = [];
            let summary;
            for (const direction of [-1,1]) {
                const button = element(tools,'button',direction < 0 ? '↑' : '↓');
                button.type = 'button';
                button.setAttribute('aria-label', group.title + (direction < 0 ? ' feljebb' : ' lejjebb'));
                button.onclick = () => {
                    const index = groups.indexOf(group);
                    const next = index + direction;
                    if (!groups[next]) return;
                    groups.splice(index,1);
                    groups.splice(next,0,group);
                    if (direction < 0) row.previousElementSibling.before(row);
                    else row.nextElementSibling.after(row);
                    updateArrows();
                    (button.disabled ? tools.querySelector('button:enabled') : button).focus();
                    save({revealKey:group.keys.find(key => selected.has(key))});
                };
            }
            if (!group.special) {
                const details = element(row,'details');
                summary = element(details,'summary');
                for (const key of group.keys) {
                    const input = check(details,root.ItemDetails.fieldCaption(key,'book'));
                    input.value = key;
                    input.checked = selected.has(key);
                    input.onchange = () => {
                        if (input.checked) selected.add(key);
                        else selected.delete(key);
                        sync();
                        save({revealKey:input.checked ? key : undefined});
                    };
                    fields.push(input);
                }
            }
            function sync() {
                const count = group.keys.filter(key => selected.has(key)).length;
                all.checked = count === group.keys.length;
                all.indeterminate = count > 0 && !all.checked;
                if (summary) summary.textContent = 'Mezők · ' + count + ' / ' + group.keys.length;
            }
            all.onchange = () => {
                for (const key of group.keys) {
                    if (all.checked) selected.add(key);
                    else selected.delete(key);
                }
                fields.forEach(input => { input.checked = all.checked; });
                sync();
                save({revealKey:all.checked ? group.keys[0] : undefined});
            };
            sync();
        }
        function updateArrows() {
            for (const row of options.children) {
                const [up,down] = row.querySelectorAll('button');
                up.disabled = !row.previousElementSibling;
                down.disabled = !row.nextElementSibling;
            }
        }
        updateArrows();
    }

    function load() {
        skin = layoutManager.getCurrentLayout();
        const layout = layoutManager.getAvailableLayouts()[skin];
        if (!layoutManager.quickViewGroups || !root.ItemDetails?.fieldCaption) return;
        let saved;
        try {
            saved = layout.format === 2 ? layoutManager.library.quick(skin)
                : layoutManager.library?.native ? layoutManager.library.data.preferences[skin]
                : JSON.parse(localStorage.getItem(storageKey(skin)));
        } catch { /* Use skin defaults. */ }
        if (layout.customizable === false) {
            state = null;
            host.replaceChildren();
            element(host,'h4','Gyorsnézet · ' + layout.name).id = 'quick-view-title';
            element(host,'p','A készítő rögzítette a gyorsnézet elrendezését. A teljes adatlap minden mezője elérhető.').className = 'settings-help';
            return;
        }
        state = model(layoutManager.quickViewGroups, layout.quickView, saved);
        host.innerHTML = `
            <h4 id="quick-view-title"></h4>
            <p class="settings-help">Válaszd ki és rendezd sorba a polcon megjelenő adatokat. A beállítás ezen az eszközön automatikusan mentődik. A teljes adatlap változatlan marad.</p>
            <div class="quick-actions"><button type="button" class="btn" data-quick-reset>Alapértékek visszaállítása</button><span role="status"></span></div>
            <label class="flow-search">Mező keresése <input type="search" data-find-field placeholder="Például kiadás"></label>
            <div class="quick-grid">
                <div class="quick-options"></div>
                <aside aria-label="Gyorsnézet mintája">
                    <small>Minta · Játék</small><h5>Csillagösvény</h5>Keringő Stúdió
                    <p class="settings-help">Itt minden kiválasztott mezőhöz látszik egy példa. A polcon az üres mezők kimaradnak.</p>
                    <div class="quick-example"></div>
                </aside>
            </div>`;
        const search = host.querySelector('[data-find-field]');
        search.oninput = () => {
            const term = search.value.trim().toLocaleLowerCase('hu');
            for (const row of host.querySelectorAll('.quick-group')) {
                const details = row.querySelector('details');
                row.hidden = !row.textContent.toLocaleLowerCase('hu').includes(term);
                if (!details) continue;
                details.open = !!term && !row.hidden;
                for (const label of details.querySelectorAll('label')) {
                    label.hidden = !label.textContent.toLocaleLowerCase('hu').includes(term);
                }
            }
        };
        host.querySelector('h4').textContent = 'Gyorsnézet · ' + layout.name;
        host.querySelector('[data-quick-reset]').onclick = () => {
            state = model(layoutManager.quickViewGroups,layout.quickView);
            search.value = '';
            renderGroups();
            save({reset:true});
        };
        renderGroups();
        preview();
    }
    root.addEventListener('catalog-layout-change',load);
})(globalThis);
