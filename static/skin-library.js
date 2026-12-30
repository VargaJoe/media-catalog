// Local, per-device package library. No skin data is sent to a catalog server.
(function (root) {
    'use strict';
    const keys = {1:'catalog.vmcs.v1',2:'catalog.vmcs.v2'};
    const maxBytes = 2 * 1024 * 1024;
    const maxLibrary = 4 * 1024 * 1024;
    const maxPackages = 24;
    const record = value => value && typeof value === 'object' && !Array.isArray(value);
    const isId = value => typeof value === 'string' && /^vmcs-[a-z][a-z0-9-]{2,47}$/.test(value);
    const validKeys = list => Array.isArray(list) && list.length <= 256 &&
        list.every(key => typeof key === 'string' && /^[A-Za-z0-9_]{1,64}$/.test(key));
    const inspected = new WeakMap();

    // Both snapshots contain only ASCII identifiers, options and base64 data.
    function validate(data, version) {
        const fields = version === 1 ? ['packages','preferences'] : ['version','packages','preferences','display','selected'];
        if (!record(data) || Object.keys(data).some(key => !fields.includes(key)) ||
            !record(data.packages) || !record(data.preferences) ||
            Object.keys(data.packages).some(id => !isId(id)) ||
            Object.keys(data.packages).length > maxPackages ||
            Object.keys(data.preferences).length > maxPackages + SkinPresets.length) throw new Error('Érvénytelen skintár.');
        for (const [id,prefs] of Object.entries(data.preferences)) {
            if (!(version === 2 ? Object.hasOwn(data.packages,id) : isId(id) || SkinFormat.builtinIds.includes(id)) ||
                !record(prefs) || Object.keys(prefs).length !== 2 || !validKeys(prefs.order) || !validKeys(prefs.fields)) {
                throw new Error('Érvénytelen gyorsnézeti beállítás.');
            }
        }
        if (version === 2 && (data.version !== 2 || !record(data.display) ||
            Object.keys(data.display).some(id => !Object.hasOwn(data.packages,id)) ||
            (data.selected !== '' && !isId(data.selected)))) throw new Error('Érvénytelen megjelenési beállítás.');
    }

    function filterDisplay(skin, options, strict = false) {
        if (!record(options)) throw new Error('Érvénytelen megjelenési beállítás.');
        const result = {};
        const {min,max,step} = skin.cover?.control || {min:64,max:240,step:1};
        for (const [key,value] of Object.entries(options)) {
            if (skin.appearance.customizable.includes(key) && (
                (key === 'card.opacity' && Number.isInteger(value) && value >= 88 && value <= 100) ||
                (key === 'rating.visible' && typeof value === 'boolean') ||
                (key === 'cover.width' && Number.isInteger(value) && value >= min && value <= max && (value-min)%step === 0)
            )) result[key] = value;
            else if (strict) throw new Error('Érvénytelen megjelenési beállítás: '+key);
        }
        return result;
    }

    function quickKeys(blocks) {
        return new Set(blocks.flatMap(group => typeof group === 'string' ? [group] : group[1].split(' ')));
    }

    function replacementQuick(previous, skin, saved) {
        if (!saved || !skin.customizable) return null;
        const oldFields = quickKeys(previous.quickView);
        const defaults = quickKeys(skin.quickView);
        const known = quickKeys(SkinFormat.groups);
        const fields = new Set(saved.fields.filter(id => known.has(id) && (!oldFields.has(id) || defaults.has(id))));
        for (const id of defaults) if (!oldFields.has(id)) fields.add(id);
        const groupId = group => typeof group === 'string' ? group : group[2] || group[1].split(' ')[0];
        const ids = skin.quickView.map(groupId);
        // The quick editor also offers fields outside the author's initial groups.
        const extra = SkinFormat.groups.filter(group => [...quickKeys([group])].some(id => !defaults.has(id))).map(groupId);
        const order = new Set(saved.order.filter(id => ids.includes(id) || extra.includes(id)));
        for (const id of ids) order.add(id);
        return {order:[...order],fields:[...fields]};
    }
    function encode(bytes) {
        let text = '';
        for (let i=0; i<bytes.length; i+=8192) text += String.fromCharCode(...bytes.subarray(i,i+8192));
        return btoa(text);
    }
    const decode = value => Uint8Array.from(atob(value), ch => ch.charCodeAt(0));
    const picture = bytes => 'data:image/png;base64,' + encode(bytes);

    async function parse(bytes) {
        if (bytes.length > maxBytes) throw new Error('A csomag legfeljebb 2 MiB lehet.');
        const skin = SkinFormat.compile(await SkinArchive.read(bytes));
        for (const field of ['background','preview']) {
            if (!skin[field]) continue;
            const image = new Image();
            image.src = picture(skin[field]);
            try { await image.decode(); }
            catch { throw new Error('A csomag egyik képe nem olvasható.'); }
            skin[field] = image.src;
        }
        return skin;
    }

    class SkinLibrary {
        constructor() {
            this.layouts = Object.create(null);
            this.data = {packages:{},preferences:{}};
            this.v2 = {version:2,packages:{},preferences:{},display:{},selected:''};
            this.snapshots = {1:null,2:null};
            this.writes = Promise.resolve();
            for (const preset of SkinPresets) {
                const skin = SkinFormat.compile(SkinFormat.files(preset),true);
                this.layouts[skin.id] = skin;
            }
        }

        get selected() {
            const id = this.v2.selected;
            return this.layouts[id]?.format === 2 ? id : '';
        }

        async restore(bridge) {
            this.bridge = bridge;
            this.native = typeof bridge?.read_skin_library === 'function';
            this.legacy = this.native && (typeof bridge.read_skin_library_v2 !== 'function' ||
                typeof bridge.save_skin_library_v2 !== 'function');
            let skipped = 0;
            for (const version of this.legacy ? [1] : [1,2]) {
                try {
                    const raw = this.native ? await (version === 2 ? bridge.read_skin_library_v2() : bridge.read_skin_library())
                        : localStorage.getItem(keys[version]);
                    this.snapshots[version] = raw;
                    if (raw === null || (this.native && raw === '')) continue;
                    if (typeof raw !== 'string' || raw.length > maxLibrary || /[^\x00-\x7f]/.test(raw)) throw new Error();
                    const data = JSON.parse(raw);
                    validate(data,version);
                    if (version === 2) this.v2 = data;
                    else this.data = data;
                    for (const [id,value] of Object.entries(data.packages)) {
                        try {
                            if (typeof value !== 'string' || value.length > Math.ceil(maxBytes/3)*4 || this.layouts[id]) throw new Error();
                            const skin = await parse(decode(value));
                            if (id !== skin.id || skin.format !== version) throw new Error();
                            if (version === 2 && Object.hasOwn(data.display,id)) filterDisplay(skin,data.display[id],true);
                            this.layouts[id] = skin;
                        } catch { skipped++; }
                    }
                } catch { this.readOnly = true; }
            }
            if (Object.keys(this.data.packages).length + Object.keys(this.v2.packages).length > maxPackages ||
                (this.snapshots[1]?.length || 0) + (this.snapshots[2]?.length || 0) > maxLibrary) this.readOnly = true;
            if (this.readOnly) return 'A helyi skintár nem olvasható. A mentett csomagokat érintetlenül hagytuk.';
            if (skipped) {
                this.readOnly = true;
                return 'Nem sikerült betölteni minden helyi skint. A hibás csomag és a többi mentett adat érintetlen maradt.';
            }
            return '';
        }

        draft(version) {
            const data = version === 2 ? this.v2 : this.data;
            const next = {...data,packages:{...data.packages},preferences:{...data.preferences}};
            if (version === 2) next.display = {...data.display};
            return next;
        }

        size(version, next, text) {
            const other = version === 2 ? 1 : 2;
            const bytes = text.length + (this.snapshots[other]?.length || 0);
            const count = Object.keys(next.packages).length + Object.keys((other === 2 ? this.v2 : this.data).packages).length;
            return {bytes,count};
        }

        async persist(version, text) {
            try {
                if (this.native) {
                    // A first v1 install can roll back to an empty profile.
                    if (!text) text = JSON.stringify(this.data);
                    const ok = version === 2 ? await this.bridge.save_skin_library_v2(text) : await this.bridge.save_skin_library(text);
                    if (!ok) throw new Error();
                } else {
                    if ([1,2].some(v => localStorage.getItem(keys[v]) !== this.snapshots[v])) {
                        throw new Error('A skintár másik lapon változott. Frissítsd az oldalt.');
                    }
                    if (text === null) localStorage.removeItem(keys[version]);
                    else localStorage.setItem(keys[version],text);
                }
            } catch (error) {
                if (error.message?.startsWith('A skintár')) throw error;
                throw new Error('A skin beállításait nem sikerült menteni az eszközön.');
            }
            this.snapshots[version] = text;
        }

        // Serialize writes. Each v2 change, including install + selection, commits to a single store.
        change(update, version = 1, applied, activateV1 = false) {
            const result = this.writes.then(async () => {
                if (this.readOnly) throw new Error('A helyi skintár nem írható.');
                const next = this.draft(version);
                if (update(next) === false) return;
                if (version === 2 && this.legacy) throw new Error('Ehhez a skinhez frissítsd az asztali alkalmazást.');
                const text = JSON.stringify(next);
                const {bytes,count} = this.size(version,next,text);
                if (count > maxPackages || bytes > maxLibrary) {
                    throw new Error('Megtelt a helyi skintár. Távolíts el egy már nem használt skint.');
                }
                validate(next,version);
                const previous = this.snapshots[version];
                await this.persist(version,text);
                if (activateV1 && this.v2.selected) {
                    // Only relinquish the active v2 skin once its replacement is durable.
                    const cleared = {...this.v2,selected:''};
                    try {
                        await this.persist(2,JSON.stringify(cleared));
                    } catch (error) {
                        try { await this.persist(1,previous); }
                        catch {
                            this.readOnly = true;
                            throw new Error('Nem sikerült visszaállítani a skintárat. Nyisd meg újra az alkalmazást.');
                        }
                        throw error;
                    }
                    this.v2 = cleared;
                }
                if (version === 2) this.v2 = next;
                else this.data = next;
                applied?.();
            });
            this.writes = result.catch(() => {});
            return result;
        }

        async inspect(file) {
            if (!/\.vmcs$/i.test(file.name)) throw new Error('Válassz egy .vmcs fájlt.');
            if (file.size > maxBytes) throw new Error('A csomag legfeljebb 2 MiB lehet.');
            const bytes = new Uint8Array(await file.arrayBuffer());
            const skin = await parse(bytes);
            const value = encode(bytes);
            inspected.set(skin,value);
            return {skin,value};
        }

        prepare(next, {skin,value}, overrides) {
            const {id,format} = skin;
            if (!value || inspected.get(skin) !== value) throw new Error('Válaszd ki újra a csomagot.');
            if (Object.hasOwn((format === 2 ? this.data : this.v2).packages,id)) {
                throw new Error('Ezzel az azonosítóval más formátumú skin van telepítve. Használj másik azonosítót.');
            }
            next.packages[id] = value;
            if (format !== 2) return;
            const display = overrides === undefined ? filterDisplay(skin,this.display(id)) : filterDisplay(skin,overrides,true);
            if (Object.keys(display).length) next.display[id] = display;
            else delete next.display[id];
            const quick = replacementQuick(this.layouts[id],skin,next.preferences[id]);
            if (quick) next.preferences[id] = quick;
            else delete next.preferences[id];
            next.selected = id;
        }

        impact(candidate, overrides) {
            const {format,id} = candidate.skin;
            const next = this.draft(format);
            this.prepare(next,candidate,overrides);
            const size = this.size(format,next,JSON.stringify(next));
            if (format === 1 && this.v2.selected) {
                size.bytes = JSON.stringify(next).length + JSON.stringify({...this.v2,selected:''}).length;
            }
            return {...size,display:next.display?.[id] || {},quick:next.preferences[id] || null};
        }

        async install(candidate, overrides) {
            if (inspected.get(candidate.skin) !== candidate.value) {
                const skin = await parse(decode(candidate.value));
                inspected.set(skin,candidate.value);
                candidate = {skin,value:candidate.value};
            }
            const {skin} = candidate;
            await this.change(data => this.prepare(data,candidate,overrides), skin.format, () => {
                this.layouts[skin.id] = skin;
            },skin.format === 1);
        }

        async select(id) {
            if (!this.layouts[id]) throw new Error('A kiválasztott skin nem érhető el.');
            const selected = this.layouts[id].format === 2 ? id : '';
            await this.change(data => {
                if (data.selected === selected) return false;
                if (selected && !Object.hasOwn(data.packages,id)) throw new Error('A kiválasztott skin nem érhető el.');
                data.selected = selected;
            },2);
        }

        display(id) { return {...this.v2.display[id]}; }

        async saveDisplay(id, overrides) {
            await this.change(data => {
                const skin = this.layouts[id];
                if (skin?.format !== 2) throw new Error('Ehhez a skinhez nem tartoznak megjelenési beállítások.');
                const display = filterDisplay(skin,overrides,true);
                if (Object.keys(display).length) data.display[id] = display;
                else delete data.display[id];
            },2);
        }

        quick(id) {
            if (this.layouts[id]?.format === 2) return this.v2.preferences[id] || null;
            if (this.native) return this.data.preferences[id] || null;
            try { return JSON.parse(localStorage.getItem('catalog.quickView.v1.'+id)); }
            catch { return null; }
        }

        async saveQuick(id, value) {
            const skin = this.layouts[id];
            if (!skin?.customizable) throw new Error('A gyorsnézet nem állítható.');
            if (skin.format !== 2 && !this.native) {
                const key = 'catalog.quickView.v1.'+id;
                if (value) localStorage.setItem(key,JSON.stringify(value));
                else localStorage.removeItem(key);
                return;
            }
            await this.change(data => {
                if (value) data.preferences[id] = {order:[...value.order],fields:[...value.fields]};
                else delete data.preferences[id];
            },skin.format);
        }

        async remove(id) {
            const skin = this.layouts[id];
            if (!skin || skin.builtin) throw new Error('Csak importált skin távolítható el.');
            await this.change(data => {
                delete data.packages[id];
                delete data.preferences[id];
                if (skin.format === 2) {
                    delete data.display[id];
                    if (data.selected === id) data.selected = '';
                }
            },skin.format,() => { delete this.layouts[id]; });
        }

        async export(id) {
            let value = this.v2.packages[id] || this.data.packages[id];
            let name = id;
            const source = SkinPresets.find(item => item.manifest.id === id);
            if (source) {
                // A portable fork can be reinstalled beside the original.
                name = 'vmcs-copy-' + id;
                const manifest = {...source.manifest,id:name,name:source.manifest.name+' – másolat'};
                value = encode(SkinArchive.write(SkinFormat.files({...source,manifest})));
            }
            if (this.bridge?.export_skin_package) return this.bridge.export_skin_package(name,value);
            const url = URL.createObjectURL(new Blob([decode(value)],{type:'application/octet-stream'}));
            const link = document.createElement('a');
            link.href = url;
            link.download = name+'.vmcs';
            document.body.append(link);
            link.click();
            link.remove();
            setTimeout(() => URL.revokeObjectURL(url),30000);
            return true;
        }
    }
    root.SkinLibrary = SkinLibrary;
})(globalThis);
