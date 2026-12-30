(function (root) {
    'use strict';
    const $ = id => document.getElementById('skin-'+id);
    const templates = {flow:'Összeállított polc',grid:'Borítórács',list:'Lista',expanded:'Bővített lista',collection:'Kártyák'};
    const sheets = {cover:'borítós',rows:'soros',columns:'oszlopos',cards:'kártyás'};
    const describe = skin => skin.author+' · '+skin.version+' · '+skin.id;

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
            $('swatches').replaceChildren();
            for (const token of ['primary','soft','text','surface']) {
                const swatch = document.createElement('span');
                swatch.style.backgroundColor = skin.palette.light[token];
                $('swatches').append(swatch);
            }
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
