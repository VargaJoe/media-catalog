// Local, per-device package library. No skin data is sent to a catalog server.
(function (root) {
    'use strict';
    const key = 'catalog.vmcs.v1';
    const maxBytes = 2 * 1024 * 1024;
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
            this.snapshot = null;
            this.writes = Promise.resolve();
            for (const preset of SkinPresets) {
                const skin = SkinFormat.compile(SkinFormat.files(preset),true);
                this.layouts[skin.id] = skin;
            }
        }

        async restore(bridge) {
            this.bridge = bridge;
            this.native = typeof bridge?.read_skin_library === 'function';
            try {
                const raw = this.native ? await bridge.read_skin_library() : localStorage.getItem(key);
                this.snapshot = raw;
                if (!raw) return '';
                if (typeof raw !== 'string' || raw.length > 4194304) throw new Error();
                const {packages,preferences} = JSON.parse(raw);
                if (![packages,preferences].every(item => item && typeof item === 'object' && !Array.isArray(item)) ||
                    Object.keys(packages).length > 24) throw new Error();
                this.data = {packages,preferences};
            } catch {
                this.readOnly = true;
                return 'A helyi skintár nem olvasható. A mentett csomagokat érintetlenül hagytuk.';
            }
            let skipped = 0;
            for (const [id,value] of Object.entries(this.data.packages)) {
                try {
                    if (typeof value !== 'string') throw new Error();
                    const skin = await parse(decode(value));
                    if (id !== skin.id) throw new Error();
                    this.layouts[id] = skin;
                } catch { skipped++; }
            }
            return skipped ? 'Nem sikerült betölteni minden helyi skint. A hibás csomag újra importálható.' : '';
        }

        // Serialize native writes so a slow preference save cannot undo a later import.
        change(update) {
            const result = this.writes.then(async () => {
                if (this.readOnly) throw new Error('A helyi skintár nem írható.');
                const next = {packages:{...this.data.packages},preferences:{...this.data.preferences}};
                update(next);
                const text = JSON.stringify(next);
                if (Object.keys(next.packages).length > 24 || text.length > 4194304) {
                    throw new Error('Megtelt a helyi skintár. Távolíts el egy már nem használt skint.');
                }
                try {
                    if (this.native) {
                        if (!await this.bridge.save_skin_library(text)) throw new Error();
                    } else {
                        const raw = localStorage.getItem(key);
                        if (raw !== this.snapshot) {
                            throw new Error('A skintár másik lapon változott. Frissítsd az oldalt.');
                        }
                        localStorage.setItem(key,text);
                        this.snapshot = text;
                    }
                } catch (error) {
                    if (error.message?.startsWith('A skintár')) throw error;
                    throw new Error('A skin beállításait nem sikerült menteni az eszközön.');
                }
                this.data = next;
            });
            this.writes = result.catch(() => {});
            return result;
        }

        async inspect(file) {
            if (!/\.vmcs$/i.test(file.name)) throw new Error('Válassz egy .vmcs fájlt.');
            if (file.size > maxBytes) throw new Error('A csomag legfeljebb 2 MiB lehet.');
            const bytes = new Uint8Array(await file.arrayBuffer());
            return {skin:await parse(bytes),value:encode(bytes)};
        }

        async install({skin,value}) {
            await this.change(data => { data.packages[skin.id] = value; });
            this.layouts[skin.id] = skin;
        }

        async remove(id) {
            if (!this.layouts[id] || this.layouts[id].builtin) throw new Error('Csak importált skin távolítható el.');
            await this.change(data => {
                delete data.packages[id];
                delete data.preferences[id];
            });
            delete this.layouts[id];
        }

        async export(id) {
            let value = this.data.packages[id];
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
