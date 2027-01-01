/* A single field catalogue drives the compact preview and the read-only sheet. */
(function (root) {
    'use strict';
    const labels = {
        publisher:'Kiadó', publication_year:'Megjelenés éve', isbn:'ISBN', genre:'Műfaj', language:'Nyelv',
        country:'Ország', format:'Formátum', pages:'Oldalszám', series:'Sorozat', issue_no:'Sorszám',
        edition:'Kiadás', printed_by:'Nyomda', width:'Szélesség', height:'Magasság', width_mm:'Szélesség (mm)',
        height_mm:'Magasság (mm)', thickness_mm:'Vastagság (mm)', weight_g:'Tömeg (g)', extras:'Extrák',
        original_title:'Eredeti cím', original_subtitle:'Eredeti alcím', original_publisher:'Eredeti kiadó',
        original_publish_date:'Első megjelenés', original_publish_year:'Első megjelenés éve',
        original_country:'Eredeti ország', original_language:'Eredeti nyelv', owner:'Tulajdonos',
        collection_status:'Saját példány', location:'Hely', quantity:'Darabszám', condition:'Állapot',
        acquisition_date:'Beszerzés dátuma', acquisition_source:'Beszerzés helye', acquisition_price:'Vételár',
        signed_by:'Dedikálta', current_value:'Becsült érték', rare:'Gyűjtői ritkaság', rating:'Értékelés',
        read_it:'Befejezve', reading_dates:'Használat dátumai', tags:'Címkék', subjects:'Témák',
        plot:'Tartalom', notes:'Jegyzetek', characters:'Szereplők és közreműködők',
        date_added:'Felvitel dátuma', last_modified:'Utolsó módosítás', legacy_index:'Eredeti sorszám',
        clz_source_id:'Forrásazonosító', clz_book_id:'Könyvazonosító', id:'Tételazonosító',
        is_audiobook:'Hangoskönyv', abridged:'Rövidített', audio_files:'Hangfájlok', duration_seconds:'Hossz',
        barcode:'Vonalkód', series_group:'Sorozatcsoport', release_year:'Megjelenés éve', tpb:'Gyűjteményes kiadás',
        wraparound_cover:'Körbefutó borító', is_key_comic:'Kiemelt szám', key_category:'Kiemelés oka',
        grade:'Minősítés', slabbed:'Tokozott', imdb_url:'IMDb', imdb_rating:'IMDb értékelés', imdb_votes:'Szavazatok',
        tmdb_id:'TMDB azonosító', runtime:'Játékidő (perc)', dvd_release_year:'DVD megjelenés',
        audience_rating:'Korhatár', screen_ratio:'Képarány', color:'Szín', hdr:'HDR', nr_discs:'Lemezek',
        is_tv_series:'Tévésorozat', episode_count:'Epizódok', studio:'Stúdió', platform:'Platform',
        clz_platform_id:'Platformazonosító', developer:'Fejlesztő', review_rating:'Kritikai értékelés',
        nr_disks:'Lemezek', multiplayer:'Többjátékos mód', region:'Régió', is_hardware:'Hardver',
        upc:'UPC', description:'Leírás', media_kind:'Kategória', hardware_category:'Hardvertípus',
        album_artist:'Előadó', label:'Lemezkiadó', catalog_number:'Katalógusszám', packaging:'Csomagolás',
        length_seconds:'Hossz', disc_count:'Lemezek', track_count:'Számok', original_release_year:'Eredeti megjelenés',
        recording_year:'Felvétel éve', live:'Élő felvétel', sound:'Hangzás', spar_code:'SPARS kód',
        vinyl_color:'Lemezszín', vinyl_weight:'Lemeztömeg', rpm:'Fordulatszám', tracks_json:'Számlista',
        min_players:'Min. játékosszám', max_players:'Max. játékosszám', min_play_time:'Min. játékidő (perc)',
        max_play_time:'Max. játékidő (perc)', minimum_age:'Ajánlott életkor', complexity:'Összetettség',
        mechanics:'Mechanikák', categories:'Kategóriák', is_expansion:'Kiegészítő', base_game:'Alapjáték',
        store:'Bolt', external_id:'Termékazonosító', url:'Hivatkozás', acquired_on:'Beszerzés', price:'Ár',
        acquisition_status:'Beszerzési állapot', source_reference:'Forráshivatkozás', is_dlc:'DLC',
        disc:'Lemez', track:'Sorszám', title:'Cím', artist:'Előadó', duration:'Hossz'
    };
    const types = {
        book:['Könyv és hangoskönyv','is_audiobook abridged duration_seconds audio_files'],
        comic:['Képregény és manga','series_group barcode release_year tpb wraparound_cover is_key_comic key_category grade slabbed'],
        movie:['Film és sorozat','studio runtime release_year is_tv_series episode_count audience_rating dvd_release_year screen_ratio color hdr nr_discs imdb_url imdb_rating imdb_votes tmdb_id'],
        game:['Játék és platform','developer platform media_kind description audience_rating multiplayer region review_rating nr_disks upc is_hardware hardware_category clz_platform_id'],
        music:['Album és felvétel','album_artist label recording_year original_release_year length_seconds disc_count track_count catalog_number packaging live sound spar_code vinyl_color vinyl_weight rpm upc tracks_json'],
        board_game:['Társas- és kártyajáték','min_players max_players min_play_time max_play_time minimum_age complexity mechanics categories is_expansion base_game']
    };
    const groups = [
        ['Kiadás','publisher publication_year isbn series edition genre format language country pages'],
        ['Kiadás részletei','issue_no printed_by extras'],
        ['Eredeti megjelenés','original_title original_subtitle original_publisher original_publish_date original_publish_year original_country original_language'],
        ['Fizikai adatok','width height width_mm height_mm thickness_mm weight_g'],
        ['Saját példány és beszerzés','collection_status location quantity owner condition acquisition_date acquisition_source acquisition_price current_value signed_by rare'],
        ['Használat és értékelés','rating read_it reading_dates tags subjects'],
        ['Tartalom és jegyzetek','plot description notes'],
        ['Katalógus','date_added last_modified id legacy_index clz_source_id clz_book_id']
    ];
    const internal = new Set(['physical_volume','photo_save_receipt']);
    const present = value => value != null && String(value).trim() !== '';
    const escape = value => String(value ?? '').replace(/[&<>"']/g, c =>
        ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c]);
    const label = key => Object.hasOwn(labels,key) ? labels[key] : key.replaceAll('_',' ');
    function parse(value) {
        if (typeof value !== 'string') return value;
        try { return JSON.parse(value); } catch { return value; }
    }
    function external(value) {
        if (typeof value !== 'string' || !/^https?:\/\//i.test(value)) return '';
        try {
            const url = new URL(value);
            return url.username || url.password ? '' : url.href;
        } catch { return ''; }
    }
    function anchor(value) {
        const url = external(value);
        return url ? `<a href="${escape(url)}" target="_blank" rel="noopener noreferrer">${escape(value)}</a>` : '';
    }
    function format(key, value, depth = 0) {
        if (!depth && typeof value === 'string' && /^\s*[\[{]/.test(value)) value = parse(value);
        if (typeof value === 'object' && value !== null) {
            if (depth >= 5) return escape(JSON.stringify(value));
            if (Array.isArray(value)) return '<ol class="sheet-list">' +
                value.map(row => `<li>${format('',row,depth+1)}</li>`).join('') + '</ol>';
            return Object.entries(value).map(([field,entry]) =>
                `<span class="sheet-pair"><b>${escape(label(field))}</b> ${format(field,entry,depth+1)}</span>`).join(' ');
        }
        if (value === true || value === 'true') return 'Igen';
        if (value === false || value === 'false') return 'Nem';
        if (key === 'rating') return escape(value) + '/10';
        if (['duration_seconds','length_seconds'].includes(key) && /^\d+$/.test(value)) {
            return [Math.floor(value/3600), Math.floor(value/60)%60, value%60].map(n => String(n).padStart(2,'0')).join(':');
        }
        if (['url','imdb_url','source_reference'].includes(key)) return anchor(value) || escape(value);
        return escape(value);
    }
    function field(key,value,name = label(key)) {
        if (!present(value)) return '';
        const wide = String(value).length > 65 || ['tracks_json','notes','plot','description','reading_dates'].includes(key);
        return `<div class="sheet-field${wide ? ' sheet-wide' : ''}"><dt>${escape(name)}</dt><dd>${format(key,value)}</dd></div>`;
    }
    function section(name,content) {
        return content ? `<section class="sheet-block"><h3>${escape(name)}</h3>${content}</section>` : '';
    }
    function fields(content) {
        return content ? `<dl class="sheet-fields">${content}</dl>` : '';
    }
    function fieldCaption(key, mediaType) {
        return key === 'isbn' && !['book','comic'].includes(mediaType) ? 'Vonalkód' : label(key);
    }
    function sections(item, byTab = false) {
        const meta = item.type_metadata || {};
        const remaining = new Set(Object.keys(meta).filter(key => !internal.has(key)));
        const used = new Set();
        const blocks = [...groups];
        if (Object.hasOwn(types,item.media_type)) blocks.push(types[item.media_type]);
        const output = blocks.map(([name, keys]) => section(name, fields(keys.split(' ').map(key => {
            if (used.has(key)) return '';
            used.add(key);
            remaining.delete(key);
            const caption = fieldCaption(key,item.media_type);
            let result = field(key,item[key],caption);
            if (present(meta[key]) && String(item[key] ?? '') !== String(meta[key])) {
                result += field(key,meta[key],caption + (result ? ' (típusadat)' : ''));
            }
            return result;
        }).join(''))));
        const extra = section('További adatok', fields([...remaining].map(key => field(key,meta[key])).join('')));
        if (!byTab) return output.join('') + extra;
        const [main, edition, original, size, acquisition, usage, notes, catalog, specific = ''] = output;
        return {main, details:specific + edition + original + size + extra, personal:acquisition + usage, notes, catalog};
    }
    function gameData(game, owners, books) {
        const base = books.find(book => book.id === game?.base_game_id);
        const info = field('is_dlc',game?.is_dlc) + field('base_game',base?.title || game?.base_game_id);
        const rows = owners.map((row,i) => `<h4>${i+1}. példány</h4>` +
            fields(['store','platform','external_id','url','acquired_on','price','acquisition_status','source_reference']
                .map(key => field(key,row[key])).join('') || '<span>Nincs megadott adat</span>')).join('');
        return section('Játékkönyvtár',fields(info) + rows);
    }
    function sheet(app, item) {
        const id = Number(item.id);
        const meta = item.type_metadata || {};
        const tabs = app.getTabsForMediaType(item.media_type);
        const blocks = sections(item, true);
        const empty = '<p class="sheet-empty">Itt még nincs megadott adat.</p>';
        const cover = () => `<div class="book-cover-section">${app.renderBookCover(item)}</div>`;
        const panels = {
            main: `<div class="sheet-hero">${cover()}<div>
                <span class="sheet-kind">${escape(app.getMediaTypeLabel(item.media_type))}</span>
                <h2>${escape(item.title)}</h2>
                ${item.subtitle ? `<p>${escape(item.subtitle)}</p>` : ''}
                ${item.authors ? `<p class="sheet-author">${escape(item.authors)}</p>` : ''}
              </div></div>` + blocks.main + blocks.catalog,
            personal: blocks.personal + `<button class="sheet-tool sheet-history" type="button" onclick="app.personalItem(${id})">Előzmények, haladás és listák →</button>`,
            credits: '<div data-sheet-credits role="status">Közreműködők betöltése…</div>' +
                section('További szereplők és közreműködők',root.ItemRows.list('characters',item.characters)),
            'plot-notes': blocks.notes,
            covers: `<div class="sheet-covers">${cover()}</div>`,
            links: root.ItemRows.list('links',item.links)
        };
        const secondary = tabs.find(tab => !Object.hasOwn(panels,tab.id))?.id || 'main';
        panels[secondary] = (panels[secondary] || '') + blocks.details + app.renderPhysicalVolumeDetails(meta.physical_volume);
        if (item.media_type === 'game') {
            panels[secondary] += '<div data-sheet-game></div>';
            if (app.gameLibrary) panels[secondary] += `<button class="sheet-tool sheet-game-edit" type="button" onclick="app.editGameLibrary(${id})">Birtoklás és DLC szerkesztése</button>`;
        }
        return `<article class="item-sheet" role="dialog" aria-modal="true" aria-labelledby="sheet-title">
          <header class="sheet-bar">
            <button type="button" class="sheet-tool" data-sheet-close aria-label="Adatlap bezárása" onclick="app.hideForm()">←</button>
            <strong id="sheet-title">${escape(item.title)}</strong>
            <button type="button" class="sheet-tool sheet-edit" onclick="app.startEditItem(${id})">Szerkesztés</button>
            <button type="button" class="sheet-tool" aria-label="További műveletek" aria-expanded="false" aria-controls="sheet-actions" onclick="app.toggleItemActions(this)">⋯</button>
            <div id="sheet-actions" hidden>${globalThis.ShelfTools?.actions(item) || ''}<button type="button" onclick="app.deleteBook(${id})">Tétel törlése…</button></div>
          </header>
          <div class="sheet-tabs" role="tablist" aria-label="Részletek">
            ${tabs.map(({id:key,label},i)=>`<button type="button" role="tab" id="sheet-tab-${key}" aria-controls="sheet-panel-${key}" data-sheet-tab="${key}" aria-selected="${i===0}" tabindex="${i===0?0:-1}">${escape(label)}</button>`).join('')}
          </div>
          <div data-sheet-warning role="status"></div>
          <div class="sheet-scroll">
            ${tabs.map(({id:key},i)=>`<section role="tabpanel" tabindex="0" id="sheet-panel-${key}" aria-labelledby="sheet-tab-${key}" ${i?'hidden':''}>${panels[key] || empty}</section>`).join('')}
          </div>
        </article>`;
    }
    // Both navigation modes control the same panels. Keep the picker outside
    // the form so changing sections never adds a value to the saved metadata.
    function bindSectionPicker(row, tabs, active, select) {
        let label = row.previousElementSibling;
        if (!label?.classList.contains('section-picker')) {
            label = document.createElement('label');
            label.className = 'section-picker';
            label.textContent = 'Adatlap';
            label.append(document.createElement('select'));
            row.before(label);
        }
        const picker = label.querySelector('select');
        picker.replaceChildren(...tabs.map(tab => new Option(tab.label,tab.id)));
        picker.value = active;
        picker.onchange = () => select(picker.value);
        return picker;
    }

    function bindTabs(sheet) {
        const tabs = [...sheet.querySelectorAll('[data-sheet-tab]')];
        const picker = bindSectionPicker(sheet.querySelector('.sheet-tabs'),
            tabs.map(tab => ({id:tab.dataset.sheetTab,label:tab.textContent})),
            tabs[0].dataset.sheetTab, id => select(tabs.find(tab => tab.dataset.sheetTab === id),false));
        function select(tab, focus = true) {
            for (const other of tabs) {
                const active = other === tab;
                other.tabIndex = active ? 0 : -1;
                other.setAttribute('aria-selected', String(active));
                sheet.querySelector('#'+other.getAttribute('aria-controls')).hidden = !active;
            }
            sheet.querySelector('.sheet-scroll').scrollTop = 0;
            picker.value = tab.dataset.sheetTab;
            if (focus) tab.focus({preventScroll:true});
        }
        tabs.forEach((tab,i)=>{
            tab.onclick = () => select(tab);
            tab.onkeydown = event => {
                const targets = {ArrowLeft:(i+tabs.length-1)%tabs.length,ArrowRight:(i+1)%tabs.length,Home:0,End:tabs.length-1};
                if (!Object.hasOwn(targets,event.key)) return;
                event.preventDefault();
                select(tabs[targets[event.key]]);
            };
        });
    }
    function previewFields(entries, heading, mediaType) {
        const content = entries.filter(([,value]) => present(value)).map(([key,value]) =>
            `<div class="preview-row"><strong>${escape(fieldCaption(key,mediaType))}:</strong> ${format(key,value)}</div>`
        ).join('');
        return content ? `<h3>${escape(heading)}</h3>${content}` : '';
    }
    const api = {previewFields, fieldCaption, sections, sheet, bindTabs, bindSectionPicker, gameData, section, external, anchor};
    if (typeof module !== 'undefined') module.exports = api;
    else root.ItemDetails = api;
})(globalThis);
