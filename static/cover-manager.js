/* One editor session owns its preview, revision and retryable command. */
(function (root) {
    'use strict';
    const limit = 5 * 1024 * 1024;
    const escape = value => String(value ?? '').replace(/[&<>"']/g, c =>
        ({'&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;'})[c]);
    const permissions = (client, type, action) => {
        const caller = client.caller;
        if (!caller?.permissions) return caller?.type !== 'agent';
        return Array.isArray(caller.permissions[type]) && caller.permissions[type].includes(action);
    };

    function imageType(bytes) {
        const starts = (...signature) => signature.every((v, i) => bytes[i] === v);
        if (starts(255,216,255)) return 'image/jpeg';
        if (starts(137,80,78,71,13,10,26,10)) return 'image/png';
        if (starts(82,73,70,70) && String.fromCharCode(...bytes.slice(8,12)) === 'WEBP') return 'image/webp';
        return '';
    }

    async function preview(file) {
        if (!file?.size || file.size > limit) throw new Error('Válassz nem üres, legfeljebb 5 MiB méretű képet.');
        const type = imageType(new Uint8Array(await file.slice(0,12).arrayBuffer()));
        if (!type) throw new Error('JPEG, PNG vagy WebP formátumú állóképet válassz.');
        const url = URL.createObjectURL(file.slice(0, file.size, type));
        try {
            const image = new Image();
            image.src = url;
            try { await image.decode(); }
            catch { throw new Error('A kép nem olvasható. Válassz másik fájlt.'); }
            if (image.naturalWidth * image.naturalHeight > 25000000) throw new Error('A kép legfeljebb 25 megapixeles lehet.');
            return {file, url, width:image.naturalWidth, height:image.naturalHeight};
        } catch (error) {
            URL.revokeObjectURL(url);
            throw error;
        }
    }

    const messages = {
        401:'Jelentkezz be újra a képek kezeléséhez.',
        403:'Ehhez a képművelethez nincs jogosultságod.',
        404:'A tétel vagy a kép már nem érhető el.',
        409:'A képlista megváltozott, vagy a művelet ütközött. Frissítsd a listát, majd ellenőrizd a képeket.',
        410:'A tétel vagy a képkapcsolat már nem érvényes. Nyisd meg újra a katalógusból.',
        413:'A fájl túl nagy. Legfeljebb 5 MiB méretű képet válassz.',
        415:'Csak JPEG, PNG vagy WebP állókép tölthető fel.',
        422:'A kép vagy a kérés érvénytelen. Ellenőrizd a formátumot, a méretet és azt, hogy állóképet választottál-e.'
    };
    const commandButton = (action, label, position, style = '') =>
        `<button type="button" class="cover-button ${style}" data-cover-command="${action}"${position == null ? '' : ` data-position="${position}" aria-label="${label} · ${position + 1}. kép"`}>${label}</button>`;

    class Manager {
        constructor(client, host, mediaType, itemId, onChange, instance) {
            this.client = client;
            this.host = host;
            this.type = mediaType;
            this.itemId = itemId;
            this.instance = instance;
            this.onChange = onChange;
            this.identity = client.catalogIdentity;
            this.generation = client.generation;
            this.state = 'idle';
            this.onFile = event => {
                if (event.target.matches('[data-cover-file]') && event.target.files[0]) this.choose(event.target.files[0]);
            };
            this.onClick = event => {
                const button = event.target.closest('[data-cover-command]');
                if (button) this.handle(button.dataset.coverCommand, Number(button.dataset.position));
            };
            host.addEventListener('change', this.onFile);
            host.addEventListener('click', this.onClick);
            this.render();
        }

        active() {
            return !this.closed && this.host.isConnected && this.identity === this.client.catalogIdentity &&
                this.generation === this.client.generation && this.client.state === 'ready';
        }

        get busy() { return ['checking','loading','sending','verifying'].includes(this.state); }
        get supported() { return this.client.info?.scoped_covers === 1 && this.client.info?.cover_actions === 1; }
        get writable() { return this.supported && permissions(this.client, this.type, 'update'); }
        get path() { return '/api/items/' + this.itemId; }

        release() {
            if (this.selection) URL.revokeObjectURL(this.selection.url);
            this.selection = null;
        }

        close() {
            this.closed = true;
            this.release();
            this.host.removeEventListener('click', this.onClick);
            this.host.removeEventListener('change', this.onFile);
        }

        set(state, message, focus = false) {
            if (!this.active()) return;
            this.state = state;
            this.message = message;
            this.render();
            if (focus) this.host.querySelector('[data-cover-status]')?.focus();
        }

        render() {
            const newItem = !this.itemId;
            const covers = this.list?.covers || [];
            const blocked = this.busy || !!this.pending || this.state === 'conflict';
            const selected = this.selection;
            const status = this.message || (newItem ? 'A kép a tétel mentésekor kerül a katalógusba.' : '');
            this.host.dataset.coverState = this.state;
            this.host.setAttribute('aria-busy', String(this.busy));
            if (!this.supported) {
                this.host.innerHTML = '<p role="status">A biztonságos képkezeléshez frissítsd a katalógus szerverét. A többi adat továbbra is szerkeszthető.</p>';
                return;
            }
            const picker = this.writable && (newItem || this.list) && !blocked;
            const row = (cover, i) => `<li class="cover-entry">
                <img data-catalog-media="${escape(cover.path)}" data-cover-content="${escape(cover.content_url)}" alt="${i + 1}. kép">
                <div><strong>${cover.is_primary ? 'Főborító' : `${i+1}. kép`}</strong>
                    ${cover.width && cover.height ? `<small>${Number(cover.width)} × ${Number(cover.height)} px</small>` : ''}
                    <div class="cover-actions">
                    ${!blocked && !selected && !cover.is_primary && this.writable ? commandButton('primary','Legyen főborító',i) : ''}
                    ${!blocked && !selected && permissions(this.client,this.type,'delete') ? commandButton('unlink','Leválasztás…',i,'cover-unlink') : ''}
                    </div>
                </div></li>`;
            this.host.innerHTML = `
                <div class="cover-heading"><h3>Borítók${this.list ? ` (${covers.length})` : ''}</h3>
                ${this.itemId && !this.busy && !this.pending ? commandButton('refresh','Frissítés') : ''}</div>
                ${this.itemId ? '<p>A képműveletek azonnal mentődnek. Az adatlap többi mezőjét külön mentheted.</p>' : ''}
                ${!this.writable ? '<p>Nincs jogosultságod új kép feltöltéséhez.</p>' : ''}
                <div data-cover-status role="status" tabindex="-1">${escape(status)}</div>
                ${this.state === 'invalid' ? commandButton('clear','Kiválasztás törlése') : ''}
                ${this.busy ? '<progress aria-label="Képművelet folyamatban"></progress>' : ''}
                ${this.pending && !this.busy ? `<div class="cover-actions">${commandButton('retry',this.pending.receipt ? 'Ellenőrzés újra' : 'Újrapróbálás',null,'cover-main')}${commandButton('reconcile','Aktuális állapot lekérése')}</div>` : ''}
                ${picker ? `<label class="cover-choose">Képfájl kiválasztása
                    <input type="file" data-cover-file accept="image/jpeg,image/png,image/webp,.jpeg,.jpg,.png,.webp">
                    <small>JPEG, PNG vagy WebP állókép · legfeljebb 5 MiB és 25 megapixel</small>
                </label>` : ''}
                ${selected ? `<div class="cover-preview-row"><img src="${escape(selected.url)}" alt="A kiválasztott kép előnézete">
                    <div><strong>${escape(selected.file.name)}</strong>
                    <small>${selected.width} × ${selected.height} px · ${Math.ceil(selected.file.size/1024)} KiB</small>
                    ${!blocked ? commandButton('clear','Kiválasztás törlése') : ''}</div></div>` : ''}
                ${picker && selected && !newItem ? `<div class="cover-actions">
                    ${commandButton('upload',covers.length ? 'Hozzáadás' : 'Főborító mentése',null,'cover-main')}
                    ${covers.length ? commandButton('replace','Főborító cseréje…') : ''}
                </div>` : ''}
                ${this.list && !covers.length ? '<p>Még nincs borító.</p>' : ''}
                ${covers.length ? `<ol class="cover-list">${covers.map(row).join('')}</ol>` : ''}`;
        }

        async choose(file) {
            if (this.busy || this.pending || !this.writable || !this.active()) return;
            this.release();
            this.set('checking','A kép ellenőrzése…');
            try {
                const selection = await preview(file);
                if (!this.active()) { URL.revokeObjectURL(selection.url); return; }
                this.selection = selection;
                this.set('selected',this.itemId ? 'Válaszd ki, hogyan szeretnéd menteni a képet.' : 'A kiválasztott kép a tétellel együtt lesz mentve.',true);
            } catch (error) {
                this.set('invalid',error.message,true);
            }
        }

        async handle(action, position) {
            if (!this.active() || this.busy) return;
            if (action === 'retry') return this.send();
            if (action === 'reconcile') {
                if (!root.confirm('Lekéred az aktuális képlistát és befejezed az újrapróbálást? A korábban elküldött kérés még teljesülhet.')) return;
                this.set('verifying','Az aktuális állapot lekérése…');
                try {
                    const record = await this.readRecord();
                    if (!this.active()) return;
                    this.onChange(record);
                    this.pending = null;
                    this.release();
                    this.set('ready','Az aktuális képlista betöltve. Ellenőrizd a képeket.',true);
                } catch {
                    this.set('uncertain','A képlistát nem sikerült ellenőrizni. Próbáld újra.',true);
                }
                return;
            }
            if (this.pending) return;
            if (action === 'refresh') return this.load(true);
            if (action === 'clear') {
                this.release();
                return this.set('ready','A kiválasztást törölted.',true);
            }
            if (action === 'replace' && !root.confirm('Az új kép legyen a főborító? A korábbi kép is megmarad.')) return;
            if (action === 'unlink' && !root.confirm(`Leválasztod a(z) ${position+1}. képet a tételről? A fájl megmarad.${position === 0 && this.list.covers.length > 1 ? ' A következő kép lesz a főborító.' : ''}`)) return;
            return this.begin(action,position);
        }

        async load(refresh = false) {
            if (!this.supported || !this.itemId || this.busy || !this.active()) return false;
            this.set('loading','Képlista betöltése…');
            try {
                if (refresh) {
                    const record = await this.readRecord();
                    if (this.active()) this.onChange(record);
                } else await this.readList();
                if (!this.active()) return false;
                this.set(this.selection ? 'selected' : 'ready','');
                return true;
            } catch (error) {
                this.list = null;
                this.set('error',messages[error.status] || 'A képlista nem érhető el. Próbáld újra a frissítést.');
                return false;
            }
        }

        checkInstance(record) {
            if (!/^[a-f0-9]{32}$/.test(this.instance) || record.item_instance !== this.instance) {
                const form = this.host.closest('form');
                if (form) form.dataset.itemReplaced = 'true';
                throw Object.assign(new Error('Item identity changed'),{status:410});
            }
        }

        async readList() {
            const response = await this.client.fetch(this.path + '/covers',{quiet:true});
            if (!response.ok) throw response;
            const list = await response.json();
            if (list.item_id !== this.itemId || !/^[a-f0-9]{64}$/.test(list.revision) || !Array.isArray(list.covers) ||
                list.covers.some((cover, i) => !cover.id || typeof cover.path !== 'string' || cover.is_primary !== (i === 0))) {
                throw new Error('Invalid cover list');
            }
            if (!this.active()) return;
            this.checkInstance(list);
            this.list = list;
            return list;
        }

        async begin(action, position) {
            if (!this.active() || !this.supported || !this.list || this.pending || this.busy || !this.itemId) return;
            const upload = action === 'upload' || action === 'replace';
            if (!permissions(this.client,this.type,action === 'unlink' ? 'delete' : 'update')) return;
            const options = {expected_revision:this.list.revision};
            if (upload) {
                if (!this.selection) return;
                options.replace_primary = action === 'replace';
            } else {
                if (!['primary','unlink'].includes(action) || !this.list.covers[position] || this.client.info?.cover_actions !== 1) return;
                options.position = position;
                options.cover_id = this.list.covers[position].id;
            }
            let key;
            try { key = root.CatalogIdentity.uuid(); }
            catch { return this.set('error','Nem sikerült műveletazonosítót létrehozni. A mentés nem indult el.',true); }
            this.pending = {key, action, upload, options:JSON.stringify(options), file:this.selection?.file};
            return this.send();
        }

        async readRecord() {
            const list = await this.readList();
            if (!this.active()) return;
            const current = await this.client.fetch(this.path,{quiet:true});
            if (!current.ok) throw current;
            const record = await current.json();
            if (!this.active()) return;
            this.checkInstance(record);
            const entries = JSON.parse(record.covers || '[]');
            if (record.id !== this.itemId || !Array.isArray(entries) || entries.length !== list.covers.length ||
                entries.some((row,i) => (row?.path ?? row) !== list.covers[i].path)) throw new Error('Cover list changed');
            return record;
        }

        async send() {
            const operation = this.pending;
            if (!operation || this.busy || !this.active() || !this.supported) return;
            if (!permissions(this.client,this.type,operation.action === 'unlink' ? 'delete' : 'update')) {
                return this.set('error',messages[403],true);
            }
            this.set('sending',operation.receipt ? 'Eredmény ellenőrzése…' : 'Képművelet mentése…');
            try {
                if (!operation.receipt) {
                    const headers = {'Idempotency-Key':operation.key};
                    let body = operation.options;
                    if (operation.upload) {
                        body = new FormData();
                        body.append('options',operation.options);
                        body.append('file',operation.file,'cover');
                    } else headers['Content-Type'] = 'application/json';
                    const route = this.path + '/covers/' + (operation.upload ? 'upload' : operation.action);
                    const response = await this.client.fetch(route,{method:'POST',headers,body,quiet:true,timeout:60000});
                    if (!this.active()) return;
                    if (response.status >= 400 && response.status < 500 && ![408,429].includes(response.status)) {
                        this.pending = null;
                        const conflict = [409,410].includes(response.status);
                        this.set(conflict ? 'conflict' : 'error',messages[response.status] || 'A szerver elutasította a képműveletet.',true);
                        return;
                    }
                    if (!response.ok) throw response;
                    const receipt = await response.json();
                    if (receipt.item_id !== this.itemId || receipt.request_id !== operation.key ||
                        (operation.upload ? !receipt.asset_id : receipt.action !== operation.action || !receipt.revision)) {
                        throw new Error('Mismatched receipt');
                    }
                    operation.receipt = receipt;
                }
                if (!this.active()) return;
                this.set('verifying','A mentett képlista visszaolvasása…');
                const record = await this.readRecord();
                if (!this.active()) return;
                const list = this.list;
                const receipt = operation.receipt;
                const matches = operation.upload
                    ? list.covers.some(row => row.id === receipt.asset_id && row.path === receipt.path &&
                        (operation.action !== 'replace' || row.is_primary))
                    : receipt.revision === list.revision;
                this.pending = null;
                this.release();
                this.onChange(record);
                const result = {upload:'A kép hozzáadva.',replace:'A főborító lecserélve.',primary:'Az új főborító beállítva.',unlink:'A kép leválasztva. A fájl megmaradt.'};
                this.set(matches ? 'success' : 'changed',matches ? result[operation.action] :
                    'A művelet sikerült, de azóta a képlista megváltozott. Ellenőrizd az aktuális állapotot.',true);
            } catch (_) {
                this.set('uncertain',operation.receipt
                    ? 'A szerver igazolta a mentést, de a képlistát nem sikerült ellenőrizni. Csak az ellenőrzést ismételjük meg.'
                    : 'A mentés eredménye bizonytalan. Az újrapróbálás ugyanazt a műveletazonosítót használja.',true);
            }
        }
    }

    root.CoverManager = Manager;
    if (typeof module !== 'undefined' && module.exports) module.exports = {Manager, permissions, imageType};
})(typeof window !== 'undefined' ? window : globalThis);
