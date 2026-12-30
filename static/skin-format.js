// VMCS 1. Only trusted application templates and strictly parsed values reach the DOM.
(function (root) {
    'use strict';
    const builtinIds = ['dense-v1','comfortable-v1','detailed-v1','timeline-v1'];
    const templates = {grid:'dense-v1', list:'comfortable-v1', expanded:'detailed-v1', collection:'timeline-v1'};
    const groups = [
        ['Alapadatok','publisher publication_year isbn genre language country format pages collection_status location quantity'],
        ['Kiadás és megjelenés','series issue_no edition printed_by width height width_mm height_mm thickness_mm weight_g original_title original_subtitle original_publisher original_publish_date original_country original_language extras'],
        'type',
        ['Saját példány','owner acquisition_date acquisition_source condition signed_by acquisition_price current_value read_it reading_dates tags subjects rare'],
        ['Tartalom és jegyzetek','rating plot notes'],
        'characters','links',['Katalógus','date_added last_modified']
    ];
    const fields = new Set(groups.flatMap(g => typeof g === 'string' ? [] : g[1].split(' ')));
    const colors = ['bg','surface','text','muted','soft','primary','on-primary','border'];
    const cardFields = ['badge','game','title','subtitle','creator','year','extra'];
    const encoder = new TextEncoder();
    const decoder = new TextDecoder('utf-8',{fatal:true});

    function check(condition, message) {
        if (!condition) throw new Error(message);
    }
    function record(value, allowed, where) {
        check(value && typeof value === 'object' && !Array.isArray(value) &&
            Object.keys(value).every(key => allowed.includes(key)), 'Hibás vagy ismeretlen beállítás itt: ' + where);
    }
    function text(value, limit, name) {
        check(typeof value === 'string' && value.trim() && value.length <= limit &&
            !/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/.test(value), 'Hibás szöveg: ' + name);
    }
    function integer(value, min, max, name) {
        check(Number.isInteger(value) && value >= min && value <= max, 'Érvénytelen méret: ' + name);
    }
    function theme(source) {
        // This is a token file. Never attach the supplied CSS to the document.
        const match = /^\s*:root\s*\{([^{}]*)\}\s*(?:\[data-theme="dark"\]\s*\{([^{}]*)\})?\s*$/.exec(source);
        check(match,'A theme.css csak színváltozókat tartalmazhat.');
        function parse(block) {
            const result = {};
            for (const token of block.split(';')) {
                if (!token.trim()) continue;
                const parts = /^\s*--catalog-([a-z-]+)\s*:\s*(#[0-9a-fA-F]{6})\s*$/.exec(token);
                check(parts && colors.includes(parts[1]) && !Object.hasOwn(result,parts[1]),'Ismeretlen vagy ismételt szín a theme.css fájlban.');
                result[parts[1]] = parts[2];
            }
            check(colors.every(key => Object.hasOwn(result,key)), 'A színpaletta hiányos.');
            return result;
        }
        const light = parse(match[1]);
        return {light,dark:match[2] == null ? light : parse(match[2])};
    }
    function quickView(config) {
        record(config,['sections','customizable'],'quickview.json');
        check(typeof config.customizable === 'boolean' && Array.isArray(config.sections) &&
            config.sections.length <= 32,'Érvénytelen gyorsnézet.');
        const ids = new Set(), used = new Set();
        return config.sections.map(section => {
            if (typeof section === 'string') {
                check(groups.includes(section) && !ids.has(section),'Ismeretlen vagy ismételt speciális csoport.');
                ids.add(section);
                return section;
            }
            record(section,['id','title','fields'],'quickview.json');
            text(section.title,56,'Csoportnév');
            text(section.id,48,'Csoportazonosító');
            check(/^[a-z][a-z0-9_]*$/.test(section.id) && !ids.has(section.id) &&
                !groups.includes(section.id) && Array.isArray(section.fields) && section.fields.length,
                'Hiányos vagy ismételt gyorsnézeti csoport.');
            ids.add(section.id);
            for (const key of section.fields) {
                check(fields.has(key) && !used.has(key),'Ismeretlen vagy ismételt gyorsnézeti mező.');
                used.add(key);
            }
            const block = [section.title,section.fields.join(' ')];
            if (section.id !== section.fields[0]) block.push(section.id);
            return block;
        });
    }
    function image(bytes) {
        if (!bytes) return null;
        const header = [137,80,78,71,13,10,26,10,0,0,0,13,73,72,68,82];
        check(bytes.length >= 45 && header.every((value,i) => bytes[i] === value),'Hibás PNG-kép.');
        const view = new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
        for (const offset of [16,20]) integer(view.getUint32(offset),1,2048,'PNG');
        let pos = 8;
        while (pos + 12 <= bytes.length) {
            const type = view.getUint32(pos+4);
            check(type !== 0x6163544c,'A skinhez állókép szükséges.');
            pos += 12 + view.getUint32(pos);
            if (type === 0x49454e44 && pos === bytes.length) return bytes;
        }
        throw new Error('Sérült PNG-kép.');
    }
    function compile(files, builtin = false) {
        function read(path) {
            check(files.has(path),'Hiányzó fájl: ' + path);
            try { return decoder.decode(files.get(path)); }
            catch { throw new Error('UTF-8 kódolás szükséges: ' + path); }
        }
        function json(path) {
            const value = read(path);
            try { return JSON.parse(value); }
            catch { throw new Error('Hibás JSON: ' + path); }
        }
        const manifest = json('manifest.json');
        record(manifest,['format','id','name','version','author','description'],'manifest.json');
        check(manifest.format === 1,'Ez a skinformátum még nem támogatott.');
        text(manifest.id,53,'Azonosító');
        check(builtin ? builtinIds.includes(manifest.id) : /^vmcs-[a-z][a-z0-9-]{2,47}$/.test(manifest.id),
            'Közösségi skinhez egyedi, vmcs- kezdetű azonosító kell. A gyári nézetek védettek.');
        text(manifest.name,56,'Név');
        text(manifest.author,80,'Készítő');
        text(manifest.description,280,'Leírás');
        text(manifest.version,32,'Verzió');
        check(/^\d+\.\d+\.\d+$/.test(manifest.version),'A verzió három számból álljon, például 1.0.0.');
        const library = json('layouts/library.json');
        record(library,['template','card','gap','radius','minCardWidth'],'library.json');
        check(typeof library.template === 'string' && Object.hasOwn(templates,library.template),'Ismeretlen polcsablon.');
        check(Array.isArray(library.card) && library.card.includes('title') &&
            new Set(library.card).size === library.card.length && library.card.every(k => cardFields.includes(k)),
            'A kártyához cím és érvényes mezők szükségesek.');
        for (const [key,min,max] of [['gap',4,32],['radius',0,32],['minCardWidth',132,640]]) {
            if (Object.hasOwn(library,key)) integer(library[key],min,max,key);
        }
        const details = json('layouts/details.json');
        record(details,['template'],'details.json');
        check(['cover','rows','columns','cards'].includes(details.template),'Ismeretlen adatlapsablon.');
        const quick = json('layouts/quickview.json');
        const palette = theme(read('theme.css'));
        const base = templates[library.template];
        return {...manifest, builtin, base, file:base+'.css', library, details, palette,
            quickView:quickView(quick), customizable:quick.customizable,
            preview:image(files.get('preview.png')), background:image(files.get('assets/background.png'))};
    }

    function files({manifest,library,quickview,details,theme,preview,background}) {
        const out = new Map();
        for (const [name,value] of Object.entries({manifest,library,quickview,details})) {
            out.set((name === 'manifest' ? '' : 'layouts/')+name+'.json',encoder.encode(JSON.stringify(value,null,2)+'\n'));
        }
        out.set('theme.css',encoder.encode(theme));
        if (preview) out.set('preview.png',preview);
        if (background) out.set('assets/background.png',background);
        return out;
    }
    const api = {compile,files,groups,builtinIds,cardFields};
    if (typeof module !== 'undefined') module.exports = api;
    else root.SkinFormat = api;
})(globalThis);
