(function inspector(root) {
    'use strict';
    const examples = [
        ['game','Csillagösvény','Keringő Stúdió',2024,'Stratégia','Digitális',{platform:'PC'},'#282155','#82dedf'],
        ['book','A szél térképe','Kőris Júlia',2024,'Kalandregény','Keménytáblás',{pages:312},'#204059','#e2b971'],
        ['board_game','A folyó városai','Hegyi Dénes',2024,'Stratégia','Dobozos',{min_players:2,max_players:5},'#17544d','#d5dd86'],
        ['music','Hajnali fény','Páravonal',2025,'Elektronikus','Hanglemez',{track_count:3},'#9c3e33','#fcd995'],
        ['comic','Holdjárók','Fenyő Lilla',2024,'Képregény','Füzet',{issue_no:'1'},'#51335b','#ffb79b'],
        ['movie','Távoli partok','Völgyi Juli',2022,'Kalandfilm','Blu-ray',{runtime:118},'#114469','#a2e3cd']
    ];

    function sample(index,sparse) {
        const [media_type,title,creator,publication_year,genre,format,metadata] = examples[index];
        const item = {id:index+1,media_type,title};
        if (sparse) return item;
        return {...item,creator,publication_year,genre,format,...metadata,language:'magyar',rating:9-index%3,
            tags:'Kedvencek',location:'Felső polc',publisher:'Vega Műhely',quantity:1,edition:'Első kiadás',
            plot:'Egy távoli part, egy régi térkép és egy váratlan találkozás.',notes:'Közös estére.'};
    }

    // Only the six built-in fictional titles enter this illustration.
    function art(i,sparse) {
        if (sparse) return '📖';
        const [,title,creator,,,,,bg,ink] = examples[i];
        const rings = Array.from({length:15},(_,j)=>`<ellipse cx="240" cy="421" rx="162" ry="${85-i*10}"
            fill="none" stroke="${ink}" stroke-width="2.4" transform="rotate(${j*(12-i)+i*25} 240 421)"/>`).join('');
        return `<svg class="flow-art" viewBox="0 0 480 680" aria-hidden="true">
            <rect width="480" height="680" fill="${bg}"/><g fill="white">
            <text x="38" y="58" font-size="19" letter-spacing="3">POLC / MINTA 0${6-i}</text>
            <text x="36" y="148" font-family="Georgia" font-weight="700" font-size="54" textLength="403" lengthAdjust="spacingAndGlyphs">${title}</text>
            <text x="36" y="638" font-size="16" letter-spacing="3">${creator.toUpperCase()}</text></g>
            ${rings}<circle cx="240" cy="421" r="20" fill="${ink}"/></svg>`;
    }

    function bind(host,skin,initial,supported,apply) {
        const flow = root.SkinFlow;
        const draft = {...initial};
        const choice = flow.findNode(skin.library.card.layout,'byType');
        const cover = skin.cover;
        const controls = {
            'card.opacity':['Kártya fedése',skin.appearance.card.opacity,88,100,1,'%'],
            'cover.width':['Borítószélesség',cover?.width,cover?.control?.min ?? 64,
                cover?.control?.max ?? 240,cover?.control?.step ?? 1,' px'],
            'rating.visible':['Értékelés a kártyán',true]
        };
        host.hidden = false;
        host.innerHTML = `<div class="flow-controls"></div>
            <div class="flow-tools">
                <label>Minta <select data-width><option value="0">Elérhető hely</option>
                    <option value="390">Telefon · 390 px</option><option value="1440">Asztali · 1440 px</option></select></label>
                <label><input type="checkbox" data-sparse> Kevés adat</label>
                <button type="button" class="btn" data-defaults>Alapértékek</button>
            </div>
            <p class="settings-help">Hat kitalált tétel. Kattints egy kártyára a gyorsnézethez.</p>
            <div class="flow-frame"><div class="flow-demo"><div class="flow-grid"></div><aside hidden></aside></div></div>
            <p class="settings-help" data-size></p>
            <div class="skin-actions"></div>`;
        const query = selector=>host.querySelector(selector);
        const frame = query('.flow-frame'), demo = query('.flow-demo'), grid = query('.flow-grid'), panel = query('aside');
        const width = query('[data-width]'), sparse = query('[data-sparse]');
        const enabled = skin.appearance.customizable;
        const inputs = [];
        let selected = -1;
        function populate() {
            for (const [key,input,output] of inputs) {
                const [,fallback,,,,unit] = controls[key];
                if (typeof fallback === 'boolean') input.checked = draft[key] ?? fallback;
                else {
                    input.value = draft[key] ?? fallback;
                    output.value = input.value+unit;
                }
            }
        }
        for (const key of enabled) {
            const [text,value,min,max,step] = controls[key];
            const label = document.createElement('label');
            const input = document.createElement('input'), output = document.createElement('output');
            input.dataset.control = key;
            if (typeof value === 'boolean') input.type = 'checkbox';
            else Object.assign(input,{type:'range',min,max,step});
            label.append(text,input,output);
            query('.flow-controls').append(label);
            inputs.push([key,input,output]);
            input.oninput = () => {
                draft[key] = input.type === 'checkbox' ? input.checked : Number(input.value);
                populate();
                render();
            };
        }
        function reset(values) {
            for (const key of Object.keys(draft)) delete draft[key];
            Object.assign(draft,values);
            populate();
            render();
        }
        query('[data-defaults]').hidden = !enabled.length;
        query('[data-defaults]').onclick = ()=>reset({});
        if (apply && enabled.length) {
            query('.skin-actions').innerHTML = `<button type="button" class="btn" data-save>Megjelenés mentése</button>
                <button type="button" class="btn" data-undo>Mégse</button>`;
            query('[data-save]').onclick = ()=>apply({...draft});
            query('[data-undo]').onclick = ()=>reset(initial);
        }
        function show(index,sheet=false) {
            selected = index;
            panel.hidden = index < 0;
            demo.classList.toggle('has-quick',!panel.hidden);
            if (panel.hidden) return;
            const item = sample(index,sparse.checked);
            const html = (keys,heading)=>root.ItemDetails.previewFields(keys.map(key=>[key,item[key]]),heading,item.media_type);
            const fields = skin.quickConfig.header?.fields || ['mediaType','title','creator'];
            const title = fields.map(key=>({
                mediaType:`<small>${flow.types[item.media_type]}</small>`,title:`<h3>${item.title}</h3>`,
                creator:item.creator || ''
            })[key]).join('');
            const body = skin.quickView.map(block=>{
                if (typeof block !== 'string') return flow.section(skin,block,html(block[1].split(' '),block[0]));
                if (block === 'type' && choice && !sparse.checked) {
                    return `<p>${flow.types[item.media_type]} · ${flow.fact(choice,item,item)}</p>`;
                }
                return '';
            }).join('');
            panel.innerHTML = `<button type="button" data-close>Bezárás ×</button>${title}
                ${sheet ? `<h4>Adatlapminta</h4>${html(['publication_year','genre','format','publisher','rating','location'],'Alapadatok')}` : body}
                <button type="button" data-next>${sheet?'Gyorsnézet':'Részletek'}</button>`;
            query('[data-close]').onclick = ()=>{show(-1);grid.children[index].focus();};
            query('[data-next]').onclick = ()=>{show(index,!sheet);query('[data-next]').focus();};
        }
        function render() {
            resize.disconnect();
            resize.observe(grid);
            grid.innerHTML = examples.map((_,i)=>{
                const item = sample(i,sparse.checked);
                return flow.card(skin,item,art(i,sparse.checked),draft,supported ? item : null);
            }).join('');
            const target = Number(width.value);
            demo.style.setProperty('--demo-pad',Math.max(12,Math.min(36,(target || frame.clientWidth)*.024))+'px');
            demo.style.width = target ? target+'px' : '100%';
            demo.style.zoom = target ? Math.min(1,frame.clientWidth/target) || 1 : 1;
            demo.classList.toggle('narrow',(target || frame.clientWidth)<900);
            show(selected);
            paint();
            if (grid.querySelector('.flow-cover')) resize.observe(grid.querySelector('.flow-cover'));
        }
        const paint = flow.mount(demo,grid,skin,draft,id=>{show(id-1);query('[data-close]').focus();});
        const sizeText = query('[data-size]');
        const resize = new ResizeObserver(()=>{
            const size = grid.querySelector('.flow-cover')?.offsetWidth;
            sizeText.textContent = [
                size ? `Tényleges borító a mintán · ${size} px` : '',
                !supported && choice ? 'A kártya a helyettesítő mezőt használja, amíg a katalógus nem jelzi a típusadatok támogatását.' : ''
            ].filter(Boolean).join(' · ');
        });
        let previous = -1;
        const frameResize = new ResizeObserver(()=>{
            if (frame.clientWidth !== previous) {previous = frame.clientWidth;render();}
        });
        frameResize.observe(frame);
        width.onchange = sparse.onchange = render;
        populate();
        render();
        host.oninput = paint;
        return draft;
    }
    root.SkinInspector = {bind};
})(globalThis);
