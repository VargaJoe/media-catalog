/* Shared catalogue presentation: no API calls, writes or persisted credentials. */
(function (root) {
    'use strict';
    const fold = value => String(value ?? '').normalize('NFD').replace(/\p{M}/gu, '').toLocaleLowerCase('hu');
    const defaultDirection = sort => ['title', 'author'].includes(sort) ? 'asc' : 'desc';
    function directionLabel(sort, direction) {
        const descending = direction === 'desc';
        if (sort === 'recent') return descending ? 'Újak elöl' : 'Régiek elöl';
        if (sort === 'year') return descending ? 'Csökkenő' : 'Növekvő';
        return descending ? 'Z–A' : 'A–Z';
    }
    function select(items, state = {}) {
        const words = fold(state.query).trim().split(/\s+/).filter(Boolean);
        const compactQuery = String(state.query ?? '').replace(/[\s-]/g, '').toUpperCase();
        const isbnQuery = /^[\dX]{9,13}$/.test(compactQuery);
        const letter = String(state.letter || '').normalize('NFC').toLocaleLowerCase('hu');
        const result = items.filter(item => {
            if (state.mediaType && state.mediaType !== 'all' && item.media_type !== state.mediaType) return false;
            if ((state.owned || state.ownership === 'owned') && item.collection_status === false) return false;
            if (state.ownership === 'missing' && item.collection_status !== false) return false;
            if (!matchesGame(item, state)) return false;
            if (letter && letter !== 'all' && !String(item.title ?? '').normalize('NFC').toLocaleLowerCase('hu').startsWith(letter)) return false;
            const gameWords = item.media_type === 'game' ? [item.game_summary?.base_game_title,
                ...(item.game_summary?.ownerships || []).flatMap(row => [row.store, row.platform])] : [];
            const searchable = fold([item.title, item.subtitle, item.authors, item.isbn, ...gameWords].filter(Boolean).join(' '));
            if (isbnQuery && String(item.isbn ?? '').replace(/[\s-]/g, '').toUpperCase().includes(compactQuery)) return true;
            return words.every(word => searchable.includes(word));
        });
        const titleCompare = (a, b) => String(a.title ?? '').localeCompare(String(b.title ?? ''), 'hu', {numeric: true}) || Number(a.id) - Number(b.id);
        let compare;
        if (state.sort === 'title') compare = titleCompare;
        else if (state.sort === 'author') compare = (a, b) => String(a.authors ?? '').localeCompare(String(b.authors ?? ''), 'hu') || titleCompare(a, b);
        else if (state.sort === 'year') compare = (a, b) => Number(b.publication_year || 0) - Number(a.publication_year || 0) || titleCompare(a, b);
        else compare = (a, b) => String(b.date_added || '').localeCompare(String(a.date_added || '')) || Number(b.id) - Number(a.id);
        const direction = ['asc', 'desc'].includes(state.direction) ? state.direction : defaultDirection(state.sort);
        // Reverse the complete comparator, including its stable tie breaks.
        // The default order remains compatible with existing sort identifiers.
        const factor = direction === defaultDirection(state.sort) ? 1 : -1;
        result.sort((a, b) => factor * compare(a, b));
        return result;
    }
    function matchesGame(item, state) {
        const kind = state.gameKind || 'all';
        if (!state.gameStore && !state.gamePlatform && kind === 'all') return true;
        const game = item.game_summary;
        if (item.media_type !== 'game' || !game) return false;
        if (kind === 'base' && game.is_dlc) return false;
        if (kind === 'dlc' && !game.is_dlc) return false;
        if (kind === 'linked' && (!game.is_dlc || game.base_game_id == null)) return false;
        if (kind === 'unlinked' && (!game.is_dlc || game.base_game_id != null)) return false;
        // A store/platform pair must describe the same ownership, not two rows.
        return (!state.gameStore && !state.gamePlatform) || (game.ownerships || []).some(row =>
            (!state.gameStore || fold(row.store) === fold(state.gameStore)) &&
            (!state.gamePlatform || fold(row.platform) === fold(state.gamePlatform)));
    }
    function gameFilterOptions(items) {
        const values = field => {
            const unique = new Map();
            for (const item of items) {
                if (item.media_type !== 'game') continue;
                for (const row of item.game_summary?.ownerships || []) {
                    if (typeof row[field] === 'string' && row[field].trim()) unique.set(fold(row[field]), row[field]);
                }
            }
            return [...unique.values()].sort((a, b) => a.localeCompare(b, 'hu', {numeric: true}));
        };
        return {stores: values('store'), platforms: values('platform')};
    }
    function fields(item) {
        const values = [['Kiadó', item.publisher]];
        if (['book', 'comic'].includes(item.media_type || 'book')) values.push(['ISBN', item.isbn], ['Oldalszám', item.pages]);
        values.push(['Formátum', item.format], ['Műfaj', item.genre]);
        return values.filter(([,value]) => value !== null && value !== undefined && String(value).trim() !== '').slice(0, 4);
    }
    const paths = {
        search: '<circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 4 4"/>',
        plus: '<path d="M12 5v14M5 12h14"/>',
        filter: '<path d="M4 7h5m4 0h7M4 17h9m4 0h3M9 4v6m4 4v6"/>',
        sort: '<path d="M8 4v16m-4-4 4 4 4-4M16 20V4m-4 4 4-4 4 4"/>',
        ascending: '<path d="M12 20V4m-6 6 6-6 6 6"/>',
        descending: '<path d="M12 4v16m-6-6 6 6 6-6"/>',
        camera: '<path d="M4 7h4l2-3h4l2 3h4v13H4Z"/><circle cx="12" cy="13" r="4"/>',
        edit: '<path d="m14 5 5 5M4 20l5-1L20 8l-5-5L4 14Z"/>',
        back: '<path d="m10 5-7 7 7 7M3 12h18"/>',
        close: '<path d="m6 6 12 12M18 6 6 18"/>'
    };
    function icon(name) {
        return `<svg class="catalog-icon" viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths[name] || ''}</svg>`;
    }
    const view = Object.freeze({select, fields, icon, defaultDirection, directionLabel, gameFilterOptions});
    root.CatalogView = view;
    if (typeof module !== 'undefined' && module.exports) module.exports = view;
})(typeof window !== 'undefined' ? window : globalThis);
