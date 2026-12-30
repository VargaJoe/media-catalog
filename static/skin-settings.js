(function (root) {
    'use strict';
    const $ = id => document.getElementById('skin-'+id);
    const templates = {flow:'Összeállított polc',grid:'Borítórács',list:'Lista',expanded:'Bővített lista',collection:'Kártyák'};
    const sheets = {cover:'borítós',rows:'soros',columns:'oszlopos',cards:'kártyás'};
    const describe = skin => skin.author+' · '+skin.version+' · '+skin.id;

    // A schematic shelf, drawn from trusted geometry and the active theme's CSS tokens.
    // No catalog data, network requests or separate artwork from the skin author.
    function thumbnail(skin) {
        const svg = $('thumbnail');
        const {template,card,grid} = skin.library;
        const flow = template === 'flow';
        const stacked = template === 'grid' || (flow && skin.cover && card.layout.stack);
        // Sample a desktop shelf, limiting columns so the miniature still has room for title lines.
        const columns = flow ? Math.min(stacked ? 3 : 2,SkinFlow.columns(grid,1120).count) : stacked ? 3 : 1;
        const rows = stacked ? 1 : template === 'list' ? 3 : 2;
        const width = (106 / columns) - 4, height = (60 / rows) - 4;
        const surface = skin.appearance?.card.surface || 'surface';
        const background = skin.appearance?.background;
        svg.replaceChildren();
        svg.style.backgroundImage = skin.background ? 'url("'+skin.background+'")' : '';
        svg.style.backgroundPosition = background?.anchor || 'center';
        svg.style.backgroundSize = background?.fit || 'cover';
        function rect(x,y,w,h,fill,rx=1,opacity=1) {
            const node = document.createElementNS(svg.namespaceURI,'rect');
            for (const [key,value] of Object.entries({x,y,width:w,height:h,rx,fill,opacity})) {
                node.setAttribute(key,value);
            }
            svg.append(node);
            return node;
        }
        if (background) rect(0,0,112,80,'var(--catalog-bg)',0,background.shade/100);
        const accent = 'var(--entry-primary)';
        rect(0,0,112,15,'var(--shell-header,var(--shell-surface))',0);
        for (const y of [4,7,10]) rect(6,y,9,1.4,accent);
        rect(21,6,30,3,accent);
        rect(94,5,12,5,accent,2);
        rect(0,15,112,1,'var(--entry-line)',0);
        for (let i=0;i<columns*rows;i++) {
            const x = 5+(i%columns)*(width+4), y = 20+Math.floor(i/columns)*(height+4);
            const tile = rect(x,y,width,height,'var(--catalog-'+surface+')',2.5);
            tile.setAttribute('stroke','var(--catalog-'+(skin.appearance?.card.border || 'border')+')');
            tile.setAttribute('stroke-width','.65');
            const cover = !flow || skin.cover;
            const size = stacked ? 23 : rows === 3 ? 7 : 14;
            if (cover) {
                const left = stacked ? x+(width-size)/2 : x+3;
                const top = y+3;
                const h = stacked ? 34 : height-6;
                rect(left,top,size,h,i%2 ? 'var(--catalog-muted)' : 'var(--catalog-primary)',1.5);
                rect(left+size*.2,top+h*.2,size*.6,Math.max(1,h*.08),'var(--catalog-surface)',1,.85);
            }
            const start = x+(stacked || !cover ? 4 : size+7);
            const line = y+(stacked ? 41 : rows === 3 ? 4 : 6);
            const space = x+width-start-3;
            rect(start,line,space*(i%2 ? .56 : .75),2.5,'var(--catalog-text)');
            rect(start,line+5,space*.45,2,'var(--catalog-muted)',1,.75);
            if (!stacked && rows === 2) {
                rect(start,line+10,space*.65,2,'var(--catalog-muted)',1,.45);
                rect(x+width-7,y+4,4,4,accent,2);
            }
        }
    }

    function init(manager,warning) {
        const library = manager.library;
        const selector = document.getElementById('layout-selector');
        const file = $('file');
        if (library.bridge?.android !== true) file.accept = '.vmcs';
        $('settings').hidden = false;
        let candidate, draft, busy = false;
        const supported = () => !!root.app?.summaries?.enabled;
        const report = text => { $('status').textContent = text; };
        function closeReview() {
            candidate = null;
            draft = undefined;
            $('try').replaceChildren();
            $('try').hidden = true;
            $('personal').hidden = manager.active.format !== 2;
            $('review').hidden = true;
            $('preview').removeAttribute('src');
        }
        function refresh() {
            closeReview();
            const skin = manager.active;
            $('author').textContent = (skin.builtin ? 'Gyári' : 'Telepített') + ' · ' + describe(skin);
            $('description').textContent = skin.description;
            $('remove').hidden = skin.builtin;
            $('personal').replaceChildren();
            if (skin.format === 2) {
                SkinInspector.bind($('personal'),skin,library.display(skin.id),supported(),value=>run(async()=>{
                    if (manager.active !== skin) return;
                    await library.saveDisplay(skin.id,value);
                    manager.loadLayout(skin.id);
                    report('A megjelenés mentve.');
                }));
            }
            $('fixed-palette').hidden = skin.palette.light !== skin.palette.dark;
            thumbnail(skin);
            report('');
        }
        async function run(operation) {
            if (busy) return;
            busy = true;
            const controls = [selector,...$('settings').querySelectorAll('button')];
            controls.forEach(button => {button.disabled = true;});
            report('');
            try { await operation(); }
            catch (error) { report(error.message || 'A művelet nem sikerült.'); }
            finally {
                controls.forEach(button => {button.disabled = false;});
                busy = false;
            }
        }
        function review({skin}) {
            const previous = library.layouts[skin.id];
            $('candidate').textContent = skin.name+' · '+describe(skin);
            $('info').textContent = skin.description;
            $('preview').hidden = !skin.preview;
            if (skin.preview) $('preview').src = skin.preview;
            const sample = $('sample');
            if (skin.requires?.includes('summary.byType/1') && !supported()) {
                throw new Error('Ez a skin típusspecifikus adatokat igényel. Nyiss meg egy ezt támogató katalógust a telepítéshez.');
            }
            const impact = library.impact(candidate);
            sample.hidden = skin.format === 2;
            $('personal').hidden = true;
            if (skin.format === 2) {
                draft = SkinInspector.bind($('try'),skin,impact.display,supported());
            } else previewLegacy(skin,sample);
            const replacement = previous
                ? 'A telepítés lecseréli ezt a skint: '+previous.name+' ('+previous.version+').'
                : 'Új skin telepítése erre az eszközre.';
            const retained = previous && skin.format === 2
                ? ' Megmaradó egyéni beállítások: '+Object.keys(impact.display).length+
                    (impact.quick ? ' és a gyorsnézet.' : '.') : '';
            const missing = [...(skin.omissions || [])];
            if (skin.optional?.includes('summary.byType/1') && !supported()) missing.push('típusspecifikus kártyaadatok');
            $('impact').textContent = 'VMCS '+skin.format+' · '+templates[skin.library.template]+' · '+
                sheets[skin.details.template]+' adatlap · '+(skin.customizable ? 'állítható' : 'rögzített')+
                ' gyorsnézet. '+replacement+retained+' Skintár telepítés után: '+Math.ceil(impact.bytes/1024)+
                ' / 4096 KiB.'+(missing.length ? ' Kihagyott képességek: '+missing.join(', ') : '');
            $('apply').textContent = previous ? 'Csere és használat' : 'Telepítés és használat';
            $('review').hidden = false;
            $('review').scrollIntoView({block:'start'});
        }
        function previewLegacy(skin,sample) {
            const palette = skin.palette.light;
            sample.replaceChildren();
            sample.style.backgroundColor = palette.bg;
            sample.style.backgroundImage = skin.background ? 'url("'+skin.background+'")' : '';
            sample.dataset.template = skin.library.template;
            for (const [title,creator,year] of [['Csillagösvény','Keringő Stúdió',2024],['A szél térképe','Kőris Júlia',2024]]) {
                const card = document.createElement('div');
                card.style.backgroundColor = palette.surface;
                card.style.color = palette.text;
                card.style.borderRadius = (skin.library.radius ?? 10)+'px';
                card.style.borderColor = palette.border;
                const cover = document.createElement('span');
                cover.style.backgroundColor = palette.primary;
                cover.style.color = palette['on-primary'];
                cover.textContent = title[0];
                card.append(cover);
                for (const key of skin.library.card) {
                    if (!['title','creator','year'].includes(key)) continue;
                    const line = document.createElement(key === 'title' ? 'strong' : 'small');
                    line.textContent = {title,creator,year}[key];
                    card.append(line);
                }
                sample.append(card);
            }
        }
        $('import').onclick = () => file.click();
        file.onchange = () => run(async () => {
            const selected = file.files[0];
            file.value = '';
            closeReview();
            if (!selected) return;
            candidate = await library.inspect(selected);
            review(candidate);
        });
        $('cancel').onclick = () => { closeReview(); $('import').focus(); };
        $('apply').onclick = () => run(async () => {
            if (!candidate) return;
            const {skin} = candidate;
            await library.install(candidate,draft);
            manager.updateLayoutDropdown();
            manager.loadLayout(skin.id);
            report('Aktív skin: '+skin.name);
        });
        $('remove').onclick = () => run(async () => {
            const skin = manager.active;
            if (skin.builtin || !confirm('Eltávolítod a(z) '+skin.name+' skint és a saját gyorsnézeti beállításait erről az eszközről?')) return;
            await library.remove(skin.id);
            if (!library.native) {
                try { localStorage.removeItem('catalog.quickView.v1.'+skin.id); } catch { /* Storage is unavailable. */ }
            }
            manager.loadLayout('dense-v1');
            manager.updateLayoutDropdown();
            report('A skin eltávolítva. A Borítópolc aktív.');
        });
        $('export').onclick = () => run(async () => {
            const saved = await library.export(manager.getCurrentLayout());
            report(saved ? 'A skin exportálását elindítottuk.' : 'Az exportálás megszakadt.');
        });
        root.addEventListener('catalog-layout-change',refresh);
        refresh();
        report(warning);
    }
    root.SkinSettings = {init};
})(globalThis);
