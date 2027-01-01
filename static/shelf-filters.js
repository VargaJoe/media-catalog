/* Local catalogue filtering shared by the library, lists and saved searches. */
(function (root) {
    'use strict';
    const types = {
        book: 'Könyv', comic: 'Képregény', movie: 'Film / DVD', game: 'Videójáték',
        music: 'Zene', board_game: 'Társasjáték'
    };
    const ownership = {owned: 'Megvan', missing: 'Nincs meg'};
    const gameKinds = {base: 'Alapjáték', dlc: 'Minden DLC', linked: 'Alapjátékhoz kapcsolt DLC', unlinked: 'Még nem kapcsolt DLC'};
    const labels = {
        query: 'Keresés', mediaType: 'Médiatípus', ownership: 'Saját példány', listId: 'Lista',
        format: 'Formátum', genre: 'Műfaj', publisher: 'Kiadó', language: 'Nyelv', country: 'Ország',
        series: 'Sorozat', issue_no: 'Sorszám', tags: 'Címke', year: 'Megjelenés éve', rating: 'Értékelés (0–10)',
        pages: 'Oldalszám', is_audiobook: 'Hangoskönyv', series_group: 'Sorozatcsoport', tpb: 'Gyűjteményes kiadás',
        runtime: 'Játékidő (perc)', is_tv_series: 'Tévésorozat', gameKind: 'Játék / DLC',
        gameStore: 'Áruház', gamePlatform: 'Platform', album_artist: 'Előadó', label: 'Lemezkiadó',
        trackCount: 'Zeneszámok száma', players: 'Játékosok száma', maxMinutes: 'Legfeljebb ennyi perc',
        is_expansion: 'Kiegészítő'
    };
    const common = ['format', 'genre', 'publisher', 'language', 'country', 'series', 'issue_no', 'tags'];
    const specific = {
        book: ['pages', 'is_audiobook'], comic: ['pages', 'series_group', 'tpb'],
        movie: ['runtime', 'is_tv_series'], game: ['gameStore', 'gamePlatform', 'gameKind'],
        music: ['album_artist', 'label', 'trackCount'], board_game: ['players', 'maxMinutes', 'is_expansion']
    };
    const facets = [...common, 'series_group', 'album_artist', 'label'];
    const ranges = ['year', 'rating', 'pages', 'runtime', 'trackCount'];
    const flags = ['is_audiobook', 'tpb', 'is_tv_series', 'is_expansion'];
    const unknown = 'Nincs megadva';
    const clean = value => String(value ?? '').trim();
    const fold = value => clean(value).normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
    const compact = value => clean(value).replace(/[\s-]/g, '').toUpperCase();
    const compare = new Intl.Collator('hu', {numeric: true}).compare;
    const metaOf = item => item.shelf?.meta || {};

    function values(item, key) {
        const raw = common.includes(key) ? item[key] : metaOf(item)[key];
        const parts = Array.isArray(raw) ? raw : ['tags', 'genre'].includes(key) ? clean(raw).split(/[,;]+/) : [raw];
        const result = parts.map(clean).filter(Boolean);
        return result.length ? result : [''];
    }

    function number(raw) {
        return /^\d+$/.test(clean(raw)) && Number.isSafeInteger(Number(raw)) ? Number(raw) : null;
    }

    function flag(raw) {
        const text = fold(raw);
        if (text === 'true' || text === '1') return true;
        if (text === 'false' || text === '0') return false;
        return null;
    }

    function numericValue(item, key) {
        const meta = metaOf(item);
        switch (key) {
            case 'year': return number(item.publication_year);
            case 'rating': return number(item.rating);
            case 'pages': return number(item.pages);
            case 'runtime': return number(meta.runtime);
            case 'trackCount': return number(meta.track_count);
            case 'maxMinutes': return number(meta.max_play_time) || null;
            case 'players': {
                const min = number(meta.min_players), max = number(meta.max_players);
                return min && max && min <= max ? {min, max} : null;
            }
        }
    }

    function matchesText(item, query) {
        const meta = metaOf(item);
        if (item.isbn && query.length >= 9) {
            const code = compact(query);
            if (/^[\dX]{9,13}$/.test(code) && compact(item.isbn).includes(code)) return true;
        }
        const game = item.media_type === 'game' ? item.game_summary : null;
        const text = fold([
            item.title, item.subtitle, item.authors, item.creator, item.isbn, item.original_title,
            item.format, item.genre, item.publisher, item.language, item.country, item.series, item.issue_no, item.tags,
            meta.original_title, meta.barcode, meta.upc, meta.series_group,
            meta.studio, meta.platform, meta.developer, meta.album_artist, meta.label, game?.base_game_title,
            ...(game?.ownerships || []).flatMap(row => [row.store, row.platform])
        ].join(' '));
        return fold(query).split(/\s+/).every(word => text.includes(word));
    }

    function matchesGame(item, rules) {
        if (item.media_type !== 'game') return false;
        const game = item.game_summary;
        const kind = rules.gameKind;
        if (kind && kind !== 'all') {
            if (!game || (kind === 'base' ? game.is_dlc : !game.is_dlc)) return false;
            if (kind === 'linked' && game.base_game_id == null) return false;
            if (kind === 'unlinked' && game.base_game_id != null) return false;
        }
        const store = fold(rules.gameStore), platform = fold(rules.gamePlatform);
        if (!store && !platform) return true;
        // A legacy platform cannot establish which store supplied the game.
        if (!store && platform === fold(metaOf(item).platform)) return true;
        return (game?.ownerships || []).some(row =>
            (!store || fold(row.store) === store) && (!platform || fold(row.platform) === platform));
    }

    function match(item, rules = {}) {
        if (!Object.keys(rules).length) return true;
        const type = item.media_type;
        if (rules.mediaType && rules.mediaType !== 'all' && type !== rules.mediaType) return false;
        if (rules.ownership === 'owned' && item.collection_status === false) return false;
        if (rules.ownership === 'missing' && item.collection_status !== false) return false;
        if (rules.listId && !item.shelf?.list_ids?.includes(rules.listId)) return false;
        if ((rules.gameStore || rules.gamePlatform || (rules.gameKind && rules.gameKind !== 'all')) &&
            !matchesGame(item, rules)) return false;
        for (const key of facets) {
            if (!rules[key]?.length) continue;
            const actual = values(item, key).map(fold);
            if (!rules[key].some(value => actual.includes(fold(value)))) return false;
        }
        for (const key of ranges) {
            const low = rules[key + 'Min'], high = rules[key + 'Max'];
            if (low == null && high == null) continue;
            const value = numericValue(item, key);
            if (value == null || (low != null && value < low) || (high != null && value > high)) return false;
        }
        for (const key of flags) {
            if (rules[key] != null && flag(metaOf(item)[key]) !== rules[key]) return false;
        }
        if (rules.players != null) {
            const bounds = numericValue(item, 'players');
            if (!bounds || rules.players < bounds.min || rules.players > bounds.max) return false;
        }
        if (rules.maxMinutes != null) {
            const minutes = numericValue(item, 'maxMinutes');
            if (minutes == null || minutes > rules.maxMinutes) return false;
        }
        for (const key of rules.missing || []) {
            const value = flags.includes(key) ? flag(metaOf(item)[key]) : numericValue(item, key);
            if (value != null) return false;
        }
        return !rules.query || matchesText(item, rules.query);
    }

    function chips(rules = {}, lists = []) {
        const result = [];
        const add = (key, label) => result.push({key, label});
        if (rules.query) add('query', '„' + rules.query + '”');
        if (types[rules.mediaType]) add('mediaType', types[rules.mediaType]);
        if (ownership[rules.ownership]) add('ownership', ownership[rules.ownership]);
        if (rules.listId) add('listId', 'Lista · ' + (lists.find(list => list.id === rules.listId)?.name || 'Nem elérhető'));
        if (gameKinds[rules.gameKind]) add('gameKind', gameKinds[rules.gameKind]);
        for (const key of ['gameStore', 'gamePlatform', 'players', 'maxMinutes']) {
            if (rules[key] != null && rules[key] !== '') add(key, labels[key] + ' · ' + rules[key]);
        }
        for (const key of facets) {
            if (rules[key]?.length) add(key, labels[key] + ' · ' + rules[key].map(value => value || unknown).join(' vagy '));
        }
        for (const key of flags) {
            if (rules[key] != null) add(key, labels[key] + (rules[key] ? ' · igen' : ' · nem'));
        }
        for (const key of ranges) {
            for (const suffix of ['Min', 'Max']) {
                const name = key + suffix;
                if (rules[name] != null) add(name, labels[key] + (suffix === 'Min' ? ' ≥ ' : ' ≤ ') + rules[name]);
            }
        }
        for (const key of rules.missing || []) add('missing:' + key, labels[key] + ' · nincs megadva');
        return result;
    }

    function describe(rules, lists) {
        return chips(rules, lists).map(chip => chip.label);
    }

    function compatible(rules, mediaType) {
        const out = {};
        const fields = ['query', 'ownership', 'listId', ...common, 'year', 'rating', ...(specific[mediaType] || [])];
        if (Object.hasOwn(types, mediaType)) out.mediaType = mediaType;
        for (const field of fields) {
            const names = ranges.includes(field) ? [field + 'Min', field + 'Max'] : [field];
            for (const name of names) {
                const value = rules[name];
                if (value == null || value === '' || (['ownership', 'gameKind'].includes(name) && value === 'all')) continue;
                if (Array.isArray(value)) {
                    if (value.length) out[name] = [...value];
                } else out[name] = value;
            }
        }
        const missing = rules.missing?.filter(key => fields.includes(key));
        if (missing?.length) out.missing = missing;
        return out;
    }

    function element(tag, className = '', text = '') {
        const node = document.createElement(tag);
        node.className = className;
        node.textContent = text;
        return node;
    }

    function field(key, control) {
        const label = element('label', 'sf-field', labels[key]);
        label.append(control);
        return label;
    }

    function select(key, options, value, onChange) {
        const control = element('select');
        control.name = key;
        for (const [id, label] of [['', 'Összes'], ...options]) {
            const option = element('option', '', label);
            option.value = id;
            control.append(option);
        }
        control.value = value ?? '';
        control.addEventListener('change', () => onChange());
        return control;
    }

    function checkbox(key, value, checked, onChange) {
        const label = element('label', 'sf-check');
        const control = element('input');
        control.type = 'checkbox';
        control.name = key;
        control.value = value;
        control.checked = checked;
        control.addEventListener('change', () => onChange(control.checked));
        label.append(control, element('span', '', key === 'missing' ? unknown : value || unknown));
        return label;
    }

    function gameOptions(items, key, initial) {
        const choices = new Map();
        function add(value) {
            if (clean(value)) choices.set(fold(value), clean(value));
        }
        for (const item of items) {
            if (item.media_type !== 'game') continue;
            if (key === 'gamePlatform') add(metaOf(item).platform);
            for (const row of item.game_summary?.ownerships || []) {
                add(key === 'gamePlatform' ? row.platform : row.store);
            }
        }
        add(initial);
        return [...choices.values()].sort(compare).map(value => [value, value]);
    }

    // Enumerate a facet only when opened. Keep selections even if their last
    // matching item has gone away since the search was saved.
    function facet(key, items, mediaType, initial, onChange) {
        const details = element('details', 'sf-facet');
        details.dataset.field = key;
        const summary = element('summary', '', labels[key]);
        const selection = element('span');
        summary.append(selection);
        const selected = new Map((initial || []).map(value => [fold(value), value]));
        const search = element('input');
        search.type = 'search';
        search.placeholder = 'Keresés az értékek között';
        search.setAttribute('aria-label', labels[key] + ' keresése');
        const choices = element('div', 'sf-choices');
        details.append(summary, search, choices);
        function update() {
            selection.textContent = [...selected.values()].map(value => value || unknown).join(', ');
            details.classList.toggle('sf-active', !!selected.size);
        }
        update();
        let options;
        function show() {
            const needle = fold(search.value);
            const matching = options.filter(([id, value]) => (id || fold(unknown)).includes(needle));
            choices.replaceChildren();
            if (!matching.length) choices.append(element('p', 'sf-help', 'Nincs találat.'));
            let shown = 0;
            const more = element('button', '', 'További értékek');
            more.type = 'button';
            function appendBatch() {
                const batch = matching.slice(shown, shown + 80);
                for (const [id, value] of batch) {
                    const row = checkbox(key, value, selected.has(id), checked => {
                        if (checked) selected.set(id, value);
                        else selected.delete(id);
                        update();
                        onChange();
                    });
                    choices.insertBefore(row, more.parentNode ? more : null);
                }
                shown += batch.length;
                if (shown < matching.length) choices.append(more);
                else more.remove();
            }
            more.addEventListener('click', () => {
                const first = shown;
                appendBatch();
                choices.children[first].querySelector('input').focus();
            });
            appendBatch();
        }
        details.addEventListener('toggle', () => {
            if (!details.open) return;
            const unique = new Map([['', ''], ...selected]);
            for (const item of items) {
                if (mediaType.value && mediaType.value !== item.media_type) continue;
                for (const value of values(item, key)) {
                    const id = fold(value);
                    if (!unique.has(id)) unique.set(id, value);
                }
            }
            options = [...unique].sort(([a, x], [b, y]) =>
                Number(selected.has(b)) - Number(selected.has(a)) || compare(x, y));
            search.value = '';
            show();
        });
        search.addEventListener('input', show);
        return {node: details, read(out) {
            const list = [...selected.values()];
            if (list.length > 500 || list.some(value => value.length > 1000)) {
                throw new Error(labels[key] + ' · Legfeljebb 500 érték választható, egyenként legfeljebb 1000 karakterrel.');
            }
            if (list.length) out[key] = list;
        }};
    }

    function numeric(key, initial, onChange) {
        const node = element('fieldset', 'sf-number');
        const inputs = element('div', 'sf-inputs');
        const range = ranges.includes(key);
        const low = range ? 0 : 1, high = key === 'rating' ? 10 : 2147483647;
        const controls = (range ? ['Min', 'Max'] : ['']).map(suffix => {
            const input = element('input');
            input.name = key + suffix;
            input.type = 'number';
            input.inputMode = 'numeric';
            input.min = low;
            input.max = high;
            input.placeholder = suffix === 'Min' ? 'Minimum' : suffix === 'Max' ? 'Maximum' : 'Mindegy';
            input.setAttribute('aria-label', labels[key] + (suffix ? ' · ' + input.placeholder : ''));
            input.value = initial[input.name] ?? '';
            input.addEventListener('input', () => onChange());
            inputs.append(input);
            return input;
        });
        let missing = !!initial.missing?.includes(key);
        function disable() {
            for (const control of controls) control.disabled = missing;
        }
        disable();
        node.append(element('legend', '', labels[key]), inputs, checkbox('missing', key, missing, checked => {
            missing = checked;
            disable();
            onChange();
        }));
        return {node, read(out) {
            if (missing) {
                (out.missing ||= []).push(key);
                return;
            }
            for (const input of controls) {
                if (input.value === '' && !input.validity.badInput) continue;
                const value = number(input.value);
                if (value === null || value < low || value > high) {
                    throw new Error(labels[key] + ' · Adj meg egy egész számot ' + low + ' és ' + high + ' között.');
                }
                out[input.name] = value;
            }
            if (range && out[key + 'Min'] > out[key + 'Max']) {
                throw new Error(labels[key] + ' · A minimum nem lehet nagyobb a maximumnál.');
            }
        }};
    }

    function mount(container, {items = [], lists = [], rules = {}, onChange = () => {}} = {}) {
        container.classList.add('shelf-filters');
        const controls = new Map();
        function read() {
            const out = {};
            for (const control of controls.values()) control.read(out);
            return out;
        }
        function render(initial) {
            controls.clear();
            const search = element('input');
            search.type = 'search';
            search.name = 'query';
            search.maxLength = 500;
            search.value = initial.query || '';
            search.placeholder = 'Cím, alkotó, ISBN, kiadó, címke…';
            search.addEventListener('input', () => onChange());
            controls.set('query', {read(out) {
                if (search.value.trim().length > 500) throw new Error('A keresés legfeljebb 500 karakter lehet.');
                if (search.value.trim()) out.query = search.value.trim();
            }});
            const basic = element('div', 'sf-grid');
            const extra = element('div', 'sf-grid sf-extra');
            const filters = element('div', 'sf-grid');
            const help = element('p', 'sf-help', 'Egy mezőben több érték közül bármelyik megfelel. A különböző mezők feltételei együtt érvényesek.');
            const mediaType = select('mediaType', Object.entries(types), initial.mediaType, () => {
                for (const open of filters.querySelectorAll('details[open]')) open.open = false;
                showType({});
                onChange();
            });
            controls.set('mediaType', {read(out) {
                if (mediaType.value) out.mediaType = mediaType.value;
            }});
            basic.append(field('mediaType', mediaType));
            function add(group, key, control) {
                controls.set(key, control);
                group.append(control.node);
            }
            function single(key, options, state) {
                const isFlag = flags.includes(key);
                const value = isFlag && state.missing?.includes(key) ? 'missing' : state[key];
                const input = select(key, options, value, onChange);
                return {node: field(key, input), read(out) {
                    if (!input.value) return;
                    if (input.value.length > 500) throw new Error(labels[key] + ' · Az érték legfeljebb 500 karakter lehet.');
                    if (isFlag && input.value === 'missing') (out.missing ||= []).push(key);
                    else out[key] = isFlag ? input.value === 'true' : input.value;
                }};
            }
            function showType(state) {
                // The toolbar can already filter games in the all-media view.
                // Keep active type-specific criteria visible until the user switches type.
                const allKeys = [...new Set(Object.values(specific).flat())];
                const keys = specific[mediaType.value] || allKeys.filter(key => state[key] != null ||
                    state[key + 'Min'] != null || state[key + 'Max'] != null || state.missing?.includes(key));
                for (const key of allKeys) {
                    if (!keys.includes(key)) controls.delete(key);
                }
                extra.replaceChildren();
                for (const key of keys) {
                    if (controls.has(key)) extra.append(controls.get(key).node);
                    else if (facets.includes(key)) add(extra, key, facet(key, items, mediaType, state[key], onChange));
                    else if (flags.includes(key)) add(extra, key, single(key, [['true', 'Igen'], ['false', 'Nem'], ['missing', unknown]], state));
                    else if (key === 'gameKind') add(extra, key, single(key, Object.entries(gameKinds), state));
                    else if (key === 'gameStore' || key === 'gamePlatform') add(extra, key, single(key, gameOptions(items, key, state[key]), state));
                    else add(extra, key, numeric(key, state, onChange));
                }
            }
            add(basic, 'ownership', single('ownership', Object.entries(ownership), initial));
            const options = lists.map(list => [list.id, list.name]);
            if (initial.listId && !lists.some(list => list.id === initial.listId)) options.push([initial.listId, 'Nem elérhető lista']);
            if (options.length) add(basic, 'listId', single('listId', options, initial));
            showType(initial);
            for (const key of ['year', 'rating']) add(filters, key, numeric(key, initial, onChange));
            filters.append(help);
            for (const key of common) add(filters, key, facet(key, items, mediaType, initial[key], onChange));
            container.replaceChildren(field('query', search), basic, extra, filters);
        }
        render(rules);
        return {read, reset() { render({}); onChange(); }};
    }

    const api = Object.freeze({match, describe, chips, compatible, mount});
    root.ShelfFilters = api;
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
