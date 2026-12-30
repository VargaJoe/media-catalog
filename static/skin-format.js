// VMCS 1 and 2. Only trusted application templates and strictly parsed values reach the DOM.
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
    const packageFiles = ['manifest.json','theme.css','layouts/library.json','layouts/details.json',
        'layouts/quickview.json','preview.png','assets/background.png','appearance.json'];
    const cardScalars = ['title','subtitle','creator','publication_year','genre','format','rating','publisher','location'];
    const typeFacts = {book:'pages',comic:'issue_no',movie:'runtime',music:'track_count',game:'platform',board_game:'players'};
    const capabilities = ['card.flow/1','quick.sections/1','background.shelf/1','summary.byType/1','sheet.style/1'];
    const libraryPath = 'layouts/library.json', quickPath = 'layouts/quickview.json', detailsPath = 'layouts/details.json';
    const encoder = new TextEncoder();
    const decoder = new TextDecoder('utf-8',{fatal:true});

    function check(condition, message) {
        if (!condition) throw new Error(message);
    }
    function record(value, allowed, where) {
        check(value && typeof value === 'object' && !Array.isArray(value),where + ' – objektum szükséges.');
        for (const key of Object.keys(value)) {
            check(allowed.includes(key),where + '.' + key.slice(0,64) + ' – ismeretlen beállítás.');
        }
    }
    function text(value, limit, name) {
        check(typeof value === 'string' && value.trim() && value.length <= limit &&
            !/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/.test(value), name + ' – 1–' + limit + ' karakteres szöveg szükséges.');
    }
    function integer(value, min, max, name) {
        check(Number.isInteger(value) && value >= min && value <= max,
            name + ' – egész szám szükséges ' + min + ' és ' + max + ' között. Kapott érték: ' + describe(value));
    }
    function describe(value) {
        return value === undefined ? 'hiányzik' : value && typeof value === 'object' ?
            (Array.isArray(value) ? 'lista' : 'objektum') : JSON.stringify(value).slice(0,64);
    }
    function choice(value, options, path) {
        check(options.includes(value),path + ' – lehetséges értékek: ' + options.join(', ') + '. Kapott érték: ' + describe(value));
    }
    function unique(values, path, options) {
        check(Array.isArray(values),path + ' – lista szükséges.');
        const seen = new Set();
        values.forEach((value,i) => {
            const at = path + '[' + i + ']';
            if (options) choice(value,options,at);
            check(!seen.has(value),at + ' – ismételt érték: ' + describe(value));
            seen.add(value);
        });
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
            check(colors.every(key => Object.hasOwn(result,key)), 'A theme.css színpalettája hiányos.');
            return result;
        }
        const light = parse(match[1]);
        return {light,dark:match[2] == null ? light : parse(match[2])};
    }
    function quickView(config, v2) {
        record(config,v2 ? ['sections','customizable','header'] : ['sections','customizable'],quickPath);
        if (Object.hasOwn(config,'header')) {
            const path = quickPath + '.header';
            record(config.header,['coverWidth','fields'],path);
            integer(config.header.coverWidth,64,144,path+'.coverWidth');
            unique(config.header.fields,path+'.fields',['mediaType','title','creator']);
            check(config.header.fields.includes('title'),path + '.fields – a title mező kötelező.');
        }
        check(typeof config.customizable === 'boolean',quickPath + '.customizable – logikai érték szükséges.');
        check(Array.isArray(config.sections) && config.sections.length <= 32,quickPath + '.sections – legfeljebb 32 csoport adható meg.');
        const ids = new Set(), used = new Set();
        return config.sections.map((section,i) => {
            const path = quickPath + '.sections[' + i + ']';
            if (typeof section === 'string') {
                check(groups.includes(section) && !ids.has(section),path + ' – ismeretlen vagy ismételt speciális csoport.');
                ids.add(section);
                return section;
            }
            record(section,v2 ? ['id','title','fields','style'] : ['id','title','fields'],path);
            if (Object.hasOwn(section,'style')) choice(section.style,['facts','rows','prose'],path+'.style');
            text(section.title,56,path+'.title');
            text(section.id,48,path+'.id');
            check(/^[a-z][a-z0-9_]*$/.test(section.id) && !ids.has(section.id) &&
                !groups.includes(section.id),path + '.id – hibás, foglalt vagy ismételt csoportazonosító.');
            check(Array.isArray(section.fields) && section.fields.length,path + '.fields – nem üres lista szükséges.');
            ids.add(section.id);
            for (const [j,key] of section.fields.entries()) {
                check(fields.has(key) && !used.has(key),path + '.fields[' + j + '] – ismeretlen vagy ismételt mező: ' + describe(key));
                used.add(key);
            }
            const block = [section.title,section.fields.join(' ')];
            if (section.id !== section.fields[0]) block.push(section.id);
            return block;
        });
    }
    function validateCapabilities({requires,optional}) {
        const declared = new Set();
        for (const [key,list] of Object.entries({requires,optional})) {
            const path = 'manifest.json.' + key;
            unique(list,path);
            list.forEach((value,i) => {
                const at = path + '[' + i + ']';
                text(value,80,at);
                check(/^[a-zA-Z][a-zA-Z0-9-]*(?:\.[a-zA-Z][a-zA-Z0-9-]*)*\/[1-9]\d*$/.test(value),
                    at + ' – verziózott képességnév szükséges: ' + value);
                check(!declared.has(value),at + ' – a kötelező és választható képességek között is szerepel: ' + value);
                check(key === 'optional' || capabilities.includes(value),at + ' – nem támogatott kötelező képesség: ' + value);
                declared.add(value);
            });
        }
        for (const name of ['card.flow/1','quick.sections/1']) {
            check(requires.includes(name),'manifest.json.requires – hiányzó kötelező képesség: ' + name);
        }
        return declared;
    }

    function validateAppearance(appearance, palette, hasImage) {
        const path = 'appearance.json';
        record(appearance,['palette','background','card','text','customizable'],path);
        choice(appearance.palette,['fixed','system'],path+'.palette');
        check((appearance.palette === 'fixed') === (palette.light === palette.dark),
            path + '.palette – a theme.css fájlban a fixed egy, a system két színpalettát igényel.');
        const {background,card,text} = appearance;
        if (background !== undefined) {
            const at = path+'.background';
            record(background,['asset','scope','fit','anchor','shade'],at);
            choice(background.asset,['assets/background.png'],at+'.asset');
            choice(background.scope,['shelf','grid'],at+'.scope');
            choice(background.fit,['cover','contain'],at+'.fit');
            choice(background.anchor,['center','top','bottom'],at+'.anchor');
            integer(background.shade,0,90,at+'.shade');
        }
        check(hasImage === (background !== undefined),path + '.background – az assets/background.png fájl és a hivatkozás együtt szükséges.');
        record(card,['surface','opacity','border','radius','padding'],path+'.card');
        choice(card.surface,['surface','soft'],path+'.card.surface');
        choice(card.border,['border','primary'],path+'.card.border');
        integer(card.opacity,88,100,path+'.card.opacity');
        integer(card.radius,0,32,path+'.card.radius');
        integer(card.padding,8,24,path+'.card.padding');
        record(text,['title','body','eyebrow'],path+'.text');
        for (const [name,min,max] of [['title',16,32],['body',14,20],['eyebrow',12,16]]) {
            const style = text[name], at = path+'.text.'+name;
            record(style,['family','size','weight'],at);
            choice(style.family,['sans','serif','mono'],at+'.family');
            integer(style.size,min,max,at+'.size');
            choice(style.weight,[400,500,600,700],at+'.weight');
        }
        unique(appearance.customizable,path+'.customizable',['card.opacity','cover.width','rating.visible']);
    }

    function validateGrid(grid) {
        const path = libraryPath+'.grid';
        record(grid,['gap','columns'],path);
        integer(grid.gap,8,40,path+'.gap');
        check(Array.isArray(grid.columns) && grid.columns.length >= 1 && grid.columns.length <= 6,
            path + '.columns – 1–6 töréspont szükséges.');
        grid.columns.forEach((entry,i) => {
            const at = path+'.columns['+i+']', previous = grid.columns[i-1];
            record(entry,['from','count'],at);
            integer(entry.from,i ? previous.from+1 : 0,i ? Number.MAX_SAFE_INTEGER : 0,at+'.from');
            integer(entry.count,i ? previous.count+1 : 1,i ? 6 : 1,at+'.count');
        });
    }

    function validateCover(cover, path, enabled) {
        record(cover,['width','fit','radius','control'],path);
        integer(cover.width,64,240,path+'.width');
        choice(cover.fit,['contain','cover'],path+'.fit');
        integer(cover.radius,0,24,path+'.radius');
        if (cover.control !== undefined) {
            const at = path+'.control';
            check(enabled,at + ' – engedélyezni kell az appearance.json fájlban a cover.width beállítást.');
            record(cover.control,['min','max','step'],at);
            const {min,max,step} = cover.control;
            integer(min,64,240,at+'.min');
            integer(max,min,240,at+'.max');
            integer(step,1,16,at+'.step');
            integer(cover.width,min,max,path+'.width');
            check((max-min)%step === 0 && (cover.width-min)%step === 0,
                at+'.step – a maximum és az alapérték is legyen elérhető a lépésközzel.');
        }
    }

    const modifiers = {
        row:['separator'], stack:[], cover:[], field:['style','lines'],
        badge:[], marker:[], byType:['fallback','style']
    };
    function validateCard(card, appearance, optionalSummary) {
        const path = libraryPath+'.card';
        record(card,['layout','compact'],path);
        const slots = new Set(), controls = appearance.customizable;
        let count = 0, cover;
        function claim(key, at) {
            check(!slots.has(key),at + ' – ismételt elem: ' + key);
            slots.add(key);
        }
        function visit(node, at, depth) {
            check(++count <= 24 && depth <= 4,at + ' – legfeljebb 24 elem és 4 szint megengedett.');
            const operations = Object.keys(modifiers).filter(key => node && Object.hasOwn(node,key));
            check(operations.length === 1,at + ' – pontosan egy kártyaművelet szükséges.');
            const op = operations[0], value = node[op], key = at+'.'+op;
            record(node,[op,...modifiers[op]],at);
            if (op === 'row' || op === 'stack') {
                check(Array.isArray(value) && value.length >= 1 && value.length <= 8,key + ' – 1–8 elem szükséges.');
                if (node.separator !== undefined) choice(node.separator,['dot'],at+'.separator');
                value.forEach((child,i) => visit(child,key+'['+i+']',depth+1));
                return;
            }
            if (op === 'field') {
                choice(value,cardScalars,key);
                claim(value,key);
                if (node.lines !== undefined) integer(node.lines,1,3,at+'.lines');
                if (node.style !== undefined) {
                    const styles = ['body','muted','accent'];
                    if (value === 'title') styles.push('title');
                    if (value === 'rating') styles.push('score');
                    choice(node.style,styles,at+'.style');
                }
                return;
            }
            claim(op,key);
            if (op === 'cover') {
                validateCover(value,key,controls.includes('cover.width'));
                cover = value;
            } else if (op === 'badge') choice(value,['mediaType'],key);
            else if (op === 'marker') choice(value,['owned'],key);
            else {
                record(value,Object.keys(typeFacts),key);
                check(Object.keys(value).length,key + ' – legalább egy médiatípus szükséges.');
                for (const [type,fact] of Object.entries(value)) choice(fact,[typeFacts[type]],key+'.'+type);
                if (node.style !== undefined) choice(node.style,['body','muted','accent'],at+'.style');
                if (optionalSummary || node.fallback !== undefined) {
                    choice(node.fallback,cardScalars.filter(field => field !== 'title'),at+'.fallback');
                    claim(node.fallback,at+'.fallback');
                }
            }
        }
        visit(card.layout,path+'.layout',1);
        check(slots.has('title'),path + '.layout – a title mező kötelező.');
        if (card.compact !== undefined) {
            const at = path+'.compact', compact = card.compact;
            record(compact,['below','coverWidth','titleSize'],at);
            integer(compact.below,280,480,at+'.below');
            if (compact.coverWidth !== undefined) {
                check(cover,at + '.coverWidth – nincs borító a kártyán.');
                integer(compact.coverWidth,64,Math.min(120,cover.width),at+'.coverWidth');
            }
            if (compact.titleSize !== undefined) integer(compact.titleSize,16,Math.min(24,appearance.text.title.size),at+'.titleSize');
        }
        check(!controls.includes('cover.width') || cover,'appearance.json.customizable – a cover.width borítót igényel.');
        check(!controls.includes('rating.visible') || slots.has('rating'),'appearance.json.customizable – a rating.visible értékelést igényel.');
        return {cover,hasSummary:slots.has('byType')};
    }

    function image(bytes) {
        if (!bytes) return null;
        const header = [137,80,78,71,13,10,26,10,0,0,0,13,73,72,68,82];
        check(bytes.length >= 45 && header.every((value,i) => bytes[i] === value),'Hibás PNG-kép.');
        const view = new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
        for (const offset of [16,20]) integer(view.getUint32(offset),1,2048,'PNG');
        const depths = {0:[1,2,4,8,16],2:[8,16],3:[1,2,4,8],4:[8,16],6:[8,16]};
        check(depths[bytes[25]]?.includes(bytes[24]) && bytes[26] === 0 && bytes[27] === 0 && bytes[28] <= 1,
            'Hibás PNG-fejléc.');
        let pos = 8, pixels = 0;
        while (pos + 12 <= bytes.length) {
            const type = view.getUint32(pos+4), length = view.getUint32(pos);
            check(type !== 0x6163544c && type !== 0x6663544c && type !== 0x66644154,'A skinhez állókép szükséges.');
            check(pos === 8 || type !== 0x49484452,'Ismételt PNG-fejléc.');
            if (type === 0x49444154) pixels += length;
            pos += 12 + length;
            if (type === 0x49454e44) {
                if (!length && pixels && pos === bytes.length) return bytes;
                break;
            }
        }
        throw new Error('Sérült PNG-kép.');
    }
    function compileFlow(manifest, declared, files, json, library, details, quick, palette) {
        const appearance = json('appearance.json');
        validateAppearance(appearance,palette,files.has('assets/background.png'));
        record(library,['grid','card'],libraryPath);
        validateGrid(library.grid);
        const {cover,hasSummary} = validateCard(library.card,appearance,manifest.optional.includes('summary.byType/1'));
        record(details,['template','heroCoverWidth','fieldStyle','tabs'],detailsPath);
        if (details.heroCoverWidth !== undefined) integer(details.heroCoverWidth,80,200,detailsPath+'.heroCoverWidth');
        if (details.fieldStyle !== undefined) choice(details.fieldStyle,['plain','ruled'],detailsPath+'.fieldStyle');
        if (details.tabs !== undefined) choice(details.tabs,['pills','underline'],detailsPath+'.tabs');
        for (const [name,used,path] of [
            ['background.shelf/1',!!appearance.background,'appearance.json.background'],
            ['summary.byType/1',hasSummary,libraryPath+'.card.layout'],
            ['sheet.style/1',Object.keys(details).length > 1,detailsPath]
        ]) {
            check(declared.has(name) === used,path + ' – a beállítás és a manifest.json képességlistája eltér: ' + name);
        }
        return {
            base:'detailed-v1',library:{...library,template:'flow'},cover,appearance,quickConfig:quick,
            omissions:manifest.optional.filter(name => !capabilities.includes(name))
        };
    }

    function compileTemplate(library, details) {
        record(library,['template','card','gap','radius','minCardWidth'],libraryPath);
        check(typeof library.template === 'string' && Object.hasOwn(templates,library.template),'Ismeretlen polcsablon.');
        check(Array.isArray(library.card) && library.card.includes('title') &&
            new Set(library.card).size === library.card.length && library.card.every(k => cardFields.includes(k)),
            'A kártyához cím és érvényes mezők szükségesek.');
        for (const [key,min,max] of [['gap',4,32],['radius',0,32],['minCardWidth',132,640]]) {
            if (Object.hasOwn(library,key)) integer(library[key],min,max,key);
        }
        record(details,['template'],detailsPath);
        return {base:templates[library.template],library};
    }

    function compile(files, builtin = false) {
        let total = 0;
        for (const [name,bytes] of files) {
            check(packageFiles.includes(name),'Ismeretlen fájl: ' + name);
            total += bytes.byteLength;
            check(bytes.byteLength <= (name.endsWith('.png') ? 1048576 : 65536) && total <= 2097152,
                name + ' – a csomag vagy a fájl túllépi a méretkorlátot.');
        }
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
        const v2 = manifest?.format === 2;
        const keys = ['format','id','name','version','author','description'];
        if (v2) keys.push('requires','optional');
        record(manifest,keys,'manifest.json');
        choice(manifest.format,builtin ? [1] : [1,2],'manifest.json.format');
        check(v2 || !files.has('appearance.json'),'Az appearance.json csak a 2. formátumban használható.');
        text(manifest.id,53,'manifest.json.id');
        check(builtin ? builtinIds.includes(manifest.id) : /^vmcs-[a-z][a-z0-9-]{2,47}$/.test(manifest.id),
            'manifest.json.id – közösségi skinhez egyedi, vmcs- kezdetű azonosító kell. A gyári nézetek védettek.');
        text(manifest.name,56,'manifest.json.name');
        text(manifest.author,80,'manifest.json.author');
        text(manifest.description,280,'manifest.json.description');
        text(manifest.version,32,'manifest.json.version');
        check(/^\d+\.\d+\.\d+$/.test(manifest.version),'manifest.json.version – a verzió három számból álljon, például 1.0.0.');
        const declared = v2 && validateCapabilities(manifest);
        const library = json(libraryPath), details = json(detailsPath), quick = json(quickPath);
        const palette = theme(read('theme.css'));
        const layout = v2 ? compileFlow(manifest,declared,files,json,library,details,quick,palette) : compileTemplate(library,details);
        choice(details.template,['cover','rows','columns','cards'],detailsPath+'.template');
        function asset(name) {
            try { return image(files.get(name)); }
            catch (error) { throw new Error(name + ' – ' + error.message); }
        }
        return {...manifest,builtin,...layout,file:layout.base+'.css',details,palette,
            quickView:quickView(quick,v2),customizable:quick.customizable,
            preview:asset('preview.png'),background:asset('assets/background.png')};
    }

    function files({manifest,library,quickview,details,theme,preview,background,appearance}) {
        const out = new Map();
        for (const [name,value] of Object.entries({manifest,library,quickview,details})) {
            out.set((name === 'manifest' ? '' : 'layouts/')+name+'.json',encoder.encode(JSON.stringify(value,null,2)+'\n'));
        }
        out.set('theme.css',encoder.encode(theme));
        if (appearance !== undefined) out.set('appearance.json',encoder.encode(JSON.stringify(appearance,null,2)+'\n'));
        if (preview) out.set('preview.png',preview);
        if (background) out.set('assets/background.png',background);
        return out;
    }
    const api = {compile,files,groups,builtinIds,cardFields,cardScalars,typeFacts,capabilities,packageFiles};
    if (typeof module !== 'undefined') module.exports = api;
    else root.SkinFormat = api;
})(globalThis);
