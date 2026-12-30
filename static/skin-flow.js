// Trusted renderer shared by the library and the package inspector.
(function flow(root) {
    'use strict';
    const escape = value => String(value).replace(/[&<>"']/g, c =>
        ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c]);
    const present = value => value != null && String(value).trim() !== '';
    const types = {game:'Játék',book:'Könyv',movie:'Film',comic:'Képregény',music:'Zene',board_game:'Társasjáték'};
    const families = {sans:'system-ui,sans-serif',serif:'Georgia,serif',mono:'Consolas,monospace'};

    function findNode(node, key) {
        if (Object.hasOwn(node,key)) return node;
        for (const child of node.row || node.stack || []) {
            const found = findNode(child,key);
            if (found) return found;
        }
    }

    function fact(node, item, summary) {
        const key = node.byType[item.media_type];
        const value = ['pages','issue_no'].includes(key) ? item[key] : summary?.[key];
        if (key === 'players') {
            const min = summary?.min_players, max = summary?.max_players;
            if (present(min) && present(max)) {
                if (min <= max) return (min === max ? min : min+'–'+max)+' játékos';
            } else if (present(min)) return 'Legalább '+min+' játékos';
            else if (present(max)) return 'Legfeljebb '+max+' játékos';
        } else if (key && present(value)) {
            if (key === 'issue_no') return /^\d+$/.test(value) ? value+'. szám' : value;
            return String(value)+({pages:' oldal',runtime:' perc',track_count:' szám',platform:''}[key] || '');
        }
        return node.fallback ? scalar(node.fallback,item) : '';
    }

    function scalar(key, item) {
        if (key === 'title' && !present(item.title)) return 'Cím nélkül';
        if (key === 'creator') return item.creator || item.authors;
        if (key === 'rating' && present(item.rating)) return item.rating+' / 10';
        return item[key];
    }

    // Cache only within one successful list load. A page is capped at 100 items.
    class Summaries {
        constructor(enabled, request) {
            this.enabled = enabled;
            this.request = request;
            this.records = new Map();
        }

        async fill(items, choice, grid, current) {
            if (!this.enabled || !choice) return;
            const pending = items.filter(item => {
                const key = choice.byType[item.media_type];
                return key && key !== 'pages' && key !== 'issue_no' && !this.records.has(item.id);
            });
            if (pending.length) {
                const ids = new Map(pending.map(item => [item.id,item.media_type]));
                const batch = this.request([...ids.keys()]).then(rows => {
                    if (!Array.isArray(rows)) return;
                    for (const row of rows) {
                        if (row && ids.has(row.id) && ids.get(row.id) === row.media_type) {
                            this.records.get(row.id).value = row;
                        }
                    }
                }).catch(() => { /* Preserve the declared fallback until the next list refresh. */ });
                for (const id of ids.keys()) this.records.set(id,{batch});
            }
            await Promise.all(new Set(items.map(item => this.records.get(item.id)?.batch)));
            if (!current() || !grid.isConnected) return;
            for (const [i,item] of items.entries()) {
                const row = this.records.get(item.id)?.value;
                if (!row || row.media_type !== item.media_type) continue;
                const cell = grid.children[i]?.querySelector('[data-fact]');
                if (cell) cell.textContent = fact(choice,item,row) ?? '';
            }
        }
    }

    function card(skin,item,cover,display={},summary) {
        function render(node) {
            if (node.row || node.stack) {
                const children = node.row || node.stack;
                const classes = [node.row ? 'flow-row' : 'flow-stack'];
                if (node.row && children.some(c=>c.cover)) classes.push('flow-side');
                if (node.separator) classes.push('flow-dot');
                return `<span class="${classes.join(' ')}">${children.map(render).join('')}</span>`;
            }
            if (node.cover) return `<span class="flow-cover">${cover}</span>`;
            if (node.badge) return `<span class="flow-type">${escape(types[item.media_type] || 'Média')}</span>`;
            if (node.marker) return item.collection_status === false
                ? '<span class="flow-owned" aria-label="Nincs meg">−</span>'
                : '<span class="flow-owned" aria-label="Saját példány">✓</span>';
            if (node.field === 'rating' && display['rating.visible'] === false) return '';
            const value = node.byType ? fact(node,item,summary) : scalar(node.field,item);
            if (!node.byType && !present(value)) return '';
            const style = node.style || (node.field === 'title' ? 'title' : 'body');
            return `<span class="flow-value flow-${style}" ${node.byType ? 'data-fact' : ''}
                style="--lines:${node.lines || 2}">${escape(value ?? '')}</span>`;
        }
        return `<button type="button" class="book-card flow-card" data-flow-id="${Number(item.id)}"
            >${render(skin.library.card.layout)}</button>`;
    }

    function columns(grid,width) {
        const gap = width < 900 ? Math.min(16,grid.gap) : grid.gap;
        const max = Math.max(1,Math.floor((width+gap)/(280+gap)));
        const desired = grid.columns.filter(rule=>rule.from <= width).at(-1).count;
        return {count:Math.min(max,desired),gap};
    }

    function rgb(hex) {
        return hex.slice(1).match(/../g).map(pair=>parseInt(pair,16));
    }
    function luminance(channels) {
        const [r,g,b] = channels.map(n => n/255 <= 0.04045 ? n/3294.6 : ((n/255+0.055)/1.055)**2.4);
        return .2126*r+.7152*g+.0722*b;
    }
    function contrast(a,b) { return (Math.max(a,b)+.05)/(Math.min(a,b)+.05); }

    function readable(palette) {
        const colors = {...palette};
        const surfaces = ['surface','soft','bg'].map(key=>luminance(rgb(colors[key])));
        for (const key of ['text','muted','primary']) {
            if (surfaces.every(y=>contrast(y,luminance(rgb(colors[key]))) >= 4.5)) continue;
            const safe = ['#ffffff','#000000'].find(hex=>surfaces.every(y=>contrast(y,luminance(rgb(hex))) >= 4.5));
            if (!safe) return {bg:'#101426',surface:'#14192e',soft:'#252944',text:'#ffffff',muted:'#d0d5f1',
                primary:'#74ffe5','on-primary':'#081420',border:'#909bc1'};
            colors[key] = safe;
        }
        const accent = luminance(rgb(colors.primary));
        if (contrast(accent,luminance(rgb(colors['on-primary']))) < 4.5) {
            colors['on-primary'] = accent > .179 ? '#000000' : '#ffffff';
        }
        return colors;
    }

    function variables(skin, palette, display) {
        const {card,text} = skin.appearance;
        const {layout,compact} = skin.library.card;
        const cover = findNode(layout,'cover')?.cover;
        const width = display['cover.width'] ?? cover?.width ?? 0;
        const fill = rgb(palette[card.surface]);
        const opacity = (display['card.opacity'] ?? card.opacity)/100;
        // Test the entire possible luminance interval under translucent cards.
        const low = luminance(fill.map(n=>n*opacity));
        const high = luminance(fill.map(n=>n*opacity+255*(1-opacity)));
        const safe = ['text','muted','primary'].every(key=>{
            const y = luminance(rgb(palette[key]));
            return contrast(y,Math.min(high,Math.max(low,y))) >= 4.5;
        });
        const vars = {
            fill:`rgba(${fill.join(',')},${safe ? opacity : 1})`,solid:palette[card.surface],
            stroke:palette[card.border],radius:card.radius+'px',pad:card.padding+'px',
            width:width+'px',small:Math.min(width,compact?.coverWidth ?? width)+'px',
            fit:cover?.fit || 'contain',round:(cover?.radius ?? 0)+'px',
            compact:(compact?.titleSize ?? text.title.size)/16+'rem'
        };
        for (const [role,config] of Object.entries(text)) {
            vars[role] = `${config.weight} ${config.size/16}rem/1.35 ${families[config.family]}`;
        }
        return vars;
    }

    function mount(host, grid, skin, display, select) {
        const {background} = skin.appearance;
        const box = background?.scope === 'shelf' ? host : grid;
        const dark = root.matchMedia('(prefers-color-scheme: dark)');
        function paint() {
            const mode = document.body.dataset.theme || (dark.matches ? 'dark' : 'light');
            const palette = readable(skin.palette[mode] || skin.palette.light);
            for (const [key,value] of Object.entries(palette)) host.style.setProperty('--catalog-'+key,value);
            for (const [key,value] of Object.entries(variables(skin,palette,display))) host.style.setProperty('--flow-'+key,value);
            if (background && skin.background) {
                const tint = `rgba(${rgb(palette.bg).join(',')},${background.shade/100})`;
                box.style.background = `linear-gradient(${tint},${tint}),url("${skin.background}") ${background.anchor}/${background.fit} no-repeat,${palette.bg}`;
            }
        }
        paint();
        const compact = skin.library.card.compact;
        function resize(width) {
            const {count,gap} = columns(skin.library.grid,width);
            grid.style.gridTemplateColumns = `repeat(${count},minmax(0,1fr))`;
            grid.style.gap = gap+'px';
            grid.classList.toggle('flow-compact',!!compact && (width-gap*(count-1))/count < compact.below);
        }
        let lastWidth = -1;
        const observer = new ResizeObserver(entries=>{
            const width = entries[0].contentRect.width;
            if (width !== lastWidth) { lastWidth = width; resize(width); }
        });
        observer.observe(grid);
        resize(grid.clientWidth);
        grid.onclick = event => {
            const button = event.target.closest('[data-flow-id]');
            if (button) select(Number(button.dataset.flowId));
        };
        return paint;
    }

    function section(skin,block,html) {
        if (!html || skin?.format !== 2) return html;
        const group = skin.quickConfig.sections.find(g=>g.id === (block[2] || block[1].split(' ')[0]));
        return `<section class="flow-section flow-${group?.style || 'rows'}">${html}</section>`;
    }

    const api = {card,columns,fact,findNode,mount,readable,section,Summaries,types};
    if (typeof module !== 'undefined') module.exports = api;
    else root.SkinFlow = api;
})(globalThis);
