/* New books only. Photos, OCR and the reviewed save snapshot live in memory. */
(function (root) {
    'use strict';
    const identity = root.CatalogIdentity || (typeof module !== 'undefined' ? require('./catalog-identity.js') : null);
    const MAX_PHOTO = 5 * 1024 * 1024;
    const PENDING_KEY = 'media-catalog.photo-save.v1';
    const pendingRaw = new WeakMap();
    const FIELDS = ['title', 'subtitle', 'authors', 'isbn', 'publisher', 'publication_year', 'edition', 'language', 'format', 'pages', 'country', 'series', 'printed_by'];
    const LABELS = { title: 'Cím', subtitle: 'Alcím', authors: 'Szerzők (soronként egy)', isbn: 'ISBN', publisher: 'Kiadó', publication_year: 'Kiadási év', edition: 'Kiadás / nyomás', language: 'Nyelv', format: 'Formátum', pages: 'Oldalszám', country: 'Kiadási ország', series: 'Sorozat', printed_by: 'Nyomda' };
    const VISUAL_LABELS = { strong: 'Erős borítóhasonlóság', possible: 'Lehetséges borítóhasonlóság', different: 'Eltérő borító', unavailable: 'Nem értékelhető borító' };

    function normalizeISBN(value) {
        const digits = String(value ?? '').trim().replace(/^ISBN(?:[ -]?(?:10|13))?\s*:?\s*/i, '').replace(/[\s\u00a0-]/g, '').toUpperCase();
        if (/^\d{9}[\dX]$/.test(digits)) {
            const sum = [...digits].reduce((total, char, index) => total + (char === 'X' ? 10 : Number(char)) * (10 - index), 0);
            if (sum % 11) return null;
            const prefix = '978' + digits.slice(0, 9);
            const check = (10 - [...prefix].reduce((total, char, index) => total + Number(char) * (index % 2 ? 3 : 1), 0) % 10) % 10;
            return prefix + check;
        }
        if (!/^97[89]\d{10}$/.test(digits)) return null;
        const sum = [...digits].reduce((total, char, index) => total + Number(char) * (index % 2 ? 3 : 1), 0);
        return sum % 10 === 0 ? digits : null;
    }

    function textISBNs(text) {
        const found = new Set();
        // Work one line at a time: two separate ISBN lines must never become one number.
        for (const line of String(text || '').split(/[\r\n]+/)) {
            const cleaned = line.replace(/ISBN(?:[ -]?(?:10|13))?\s*:?/gi, ' ');
            for (const match of cleaned.matchAll(/(?:^|[^\p{L}\d])([\d][\dXx\u00a0 -]*[\dXx])(?=$|[^\p{L}\d])/gu)) {
                const isbn = normalizeISBN(match[1]);
                if (isbn) found.add(isbn);
            }
        }
        return [...found];
    }

    function recognitionISBNs(recognition = {}) {
        const found = new Set(textISBNs(recognition.text));
        for (const barcode of recognition.barcodes || []) {
            const format = String(barcode.format || '').toUpperCase().replace(/-/g, '_');
            if (!['EAN_13', 'CODE_128', 'ISBN_10', 'ISBN_13'].includes(format)) continue;
            const raw = String(barcode.raw_value || '').trim();
            if (format === 'EAN_13' && !/^\d{13}$/.test(raw)) continue;
            const isbn = normalizeISBN(raw);
            if (isbn) found.add(isbn);
        }
        return [...found];
    }

    function textObservations(recognition = {}) {
        const lines = (recognition.lines?.length ? recognition.lines : String(recognition.text || '').split(/[\r\n]+/).map(text => ({ text })))
            .map(line => ({ ...line, text: String(line.text || '').trim() })).filter(line => line.text);
        const draft = {};
        const labeled = { title: /^(?:cím|title)\s*:\s*(.+)$/iu, authors: /^(?:szerző(?:k)?|írta|author(?:s)?)\s*:\s*(.+)$/iu,
            publisher: /^(?:kiadó|publisher)\s*:\s*(.+)$/iu, publication_year: /^(?:kiadási év|megjelenés(?: éve)?|year)\s*:\s*(\d{4})\s*$/iu,
            edition: /^(?:kiadás|edition)\s*:\s*(.+)$/iu };
        for (const [field, pattern] of Object.entries(labeled)) {
            const match = lines.map(line => line.text.match(pattern)).find(Boolean);
            if (match) draft[field] = match[1];
        }
        if (!draft.title) {
            const titleLines = lines.filter(line => !/^ISBN\b/i.test(line.text) && !/^\d[\d\s-]*$/.test(line.text) &&
                !Object.values(labeled).some(pattern => pattern.test(line.text)) && line.text.length >= 3);
            // A suggestion, visibly marked as OCR; the user reviews it before saving.
            const ranked = [...titleLines].sort((a, b) => Number(b.bounds?.height || 0) - Number(a.bounds?.height || 0));
            if (ranked[0]) {
                draft.title = ranked[0].text;
                // A nearby name-shaped line is an editable OCR observation,
                // never a verified bibliographic author or edition claim.
                if (!draft.authors && ranked[0].bounds?.height) {
                    const titleIndex=lines.indexOf(ranked[0]);
                    const neighbours=[lines[titleIndex-1],lines[titleIndex+1]].filter(Boolean);
                    const name=neighbours.find(line=>line.text!==draft.title &&
                        /^(?:\p{Lu}[\p{L}.'’\-]+|[A-ZÁÉÍÓÖŐÚÜŰ]\.)\s+(?:(?:de|van|von|da|del|le)\s+)?\p{Lu}[\p{L}.'’\-]+(?:\s+\p{Lu}[\p{L}.'’\-]+){0,3}$/u.test(line.text) &&
                        !/(?:ISBN|KIAD[ÓÁ]|PUBLISHER|FORD[IÍ]T|KLASSZIKUS|BUDAPEST|\d)/iu.test(line.text));
                    if (name) draft.authors=name.text;
                }
            }
        }
        return { draft, lines: lines.map(line => line.text), isbns: recognitionISBNs(recognition) };
    }

    function escape(value) {
        return String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
    }
    function publicURL(value) {
        try {
            const url = new URL(String(value || ''));
            return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password ? url.href : null;
        } catch (_) { return null; }
    }
    function authorNames(value) {
        return String(value || '').split(/[\n;]+/).map(name => name.trim()).filter(Boolean);
    }
    function readPending(storage) {
        try {
            const serialized = storage?.getItem(PENDING_KEY);
            const value = JSON.parse(serialized || 'null');
            if (value && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value.id) &&
                identity.valid(value, ['id'])) { pendingRaw.set(value, serialized); return value; }
        } catch (_) { /* Storage can be disabled; in-memory reconciliation still works. */ }
        return null;
    }

    class CatalogPhotoIntake {
        constructor(app, client) {
            this.app = app;
            this.client = client;
            this.active = false;
            this.urls = new Set();
            this.controllers = new Set();
            this.session = 0;
            this.storage = identity.storage();
            this.pending = readPending(this.storage);
            this.onConnection = () => {
                if (!this.active) return;
                if (this.epoch !== client.generation || ['disconnected', 'authentication'].includes(client.state)) {
                    this.app.hideForm();
                } else if (client.state !== 'ready') {
                    this.abortRequests();
                    this.status = this.saving || this.snapshot
                        ? 'A kapcsolat megszakadt. A mentés eredménye bizonytalan: visszacsatlakozás után ellenőrizd a mentési nyugtát.'
                        : 'Nincs kapcsolat. Csatlakozz újra a szerverhez, majd indíts új keresést.';
                    this.drawStatus();
                }
            };
            client.addEventListener('statechange', this.onConnection);
            // Settings and sign-out must release photos before their asynchronous logout starts.
            root.document?.getElementById('connection-settings')?.addEventListener('click', () => this.app.hideForm());
            root.document?.getElementById('connection-logout')?.addEventListener('click', () => this.app.hideForm());
            root.addEventListener?.('hashchange', () => { if (this.active) this.app.hideForm(); });
            root.addEventListener?.('pagehide', () => this.close());
        }

        open() {
            if (this.client.state !== 'ready') return;
            this.close();
            this.pending = readPending(this.storage);
            this.active = true;
            this.epoch = this.client.generation;
            this.server = this.client.base;
            this.draft = Object.fromEntries(FIELDS.map(field => [field, '']));
            this.dirty = new Set();
            this.recognition = { engine: 'manual', raw_text: '', isbns: [] };
            this.ocrLines = [];
            this.results = [];
            this.matches = new Map();
            this.selected = null;
            this.selectedMatch = null;
            this.mode = 'isbn';
            this.source = '';
            this.sources = [];
            this.coverChoice = '';
            this.editionStatus = '';
            this.busy = false;
            this.saving = false;
            this.receiptConflict = false;
            this.allowDuplicate = false;
            this.duplicates = [];
            this.status = 'Készíts fotót a borítóról vagy az ISBN-ről. Az impresszum segít a kiadás ellenőrzésében.';
            this.container = this.app.openModalContainer();
            this.render();
            this.loadSources();
            if (identity.matches(this.pending, this.client)) this.reconcile();
        }

        abortRequests() {
            this.recognitionAbort?.abort();
            this.recognitionAbort = null;
            for (const controller of this.controllers) controller.abort();
            this.controllers.clear();
            this.sequence = (this.sequence || 0) + 1;
        }

        close() {
            if (this.container) {
                this.container.removeEventListener('click', this.clickHandler);
                this.container.innerHTML = '';
                this.container.classList.remove('active');
                root.document?.querySelectorAll('.modal-overlay').forEach(overlay => overlay.remove());
                this.app.releaseModalFocus?.();
            }
            this.active = false;
            this.session++;
            this.receiptBusy = false;
            this.abortRequests();
            for (const url of this.urls) URL.revokeObjectURL(url);
            this.urls.clear();
            this.analysisPhoto = null;
            this.coverPhoto = null;
            this.snapshot = null;
            this.recognition = null;
            this.matches = new Map();
            this.selectedMatch = null;
            this.duplicates = [];
            this.results = [];
            this.selected = null;
            this.draft = null;
            this.ocrLines = [];
            this.container = null;
        }

        current(session = this.session) {
            return this.active && session === this.session && this.epoch === this.client.generation && this.server === this.client.base;
        }

        async request(path, options = {}) {
            const session = this.session;
            if (!this.current(session) || this.client.state !== 'ready') throw new DOMException('Nincs aktív kapcsolat', 'AbortError');
            const controller = new AbortController();
            this.controllers.add(controller);
            try {
                const response = await this.client.fetch(path, { ...options, signal: controller.signal, background: true });
                if (!this.current(session)) throw new DOMException('A folyamat lezárult', 'AbortError');
                const data = await response.json();
                if (!response.ok) {
                    const error = new Error(typeof data.detail === 'string' ? data.detail : data.detail?.message || `A kérés nem sikerült (${response.status}).`);
                    error.status = response.status;
                    error.detail = data.detail;
                    throw error;
                }
                return data;
            } finally { this.controllers.delete(controller); }
        }

        async loadSources() {
            const session = this.session;
            try {
                const sources = await this.request('/api/book-search/sources');
                if (!this.current(session)) return;
                this.sources = sources.filter(source => source.available);
                this.source = this.sources[0]?.id || '';
                this.renderSources();
            } catch (_) {
                if (!this.current(session)) return;
                this.status = 'A keresési források nem érhetők el. Ellenőrizd a kapcsolatot; a kézi adatfelvitel továbbra is használható.';
                this.drawStatus();
            }
        }

        renderSources() {
            const select = this.container?.querySelector('[name="source"]');
            if (select) select.innerHTML = (this.sources || []).map(source => `<option value="${escape(source.id)}" ${source.id === this.source ? 'selected' : ''}>${escape(source.label || source.id)}</option>`).join('');
        }

        render() {
            if (!this.current()) return;
            const e = escape;
            const privacy = this.client.mode === 'local'
                ? 'A szöveg- és vonalkódfelismerés, valamint a borító-összehasonlítás ezen az eszközön történik. Külső keresőforrásnak nem küldünk fotót. A helyi katalógus csak a mentéskor választott borítót őrzi meg.'
                : 'A szöveg- és vonalkódfelismerés ezen az eszközön történik. Borító-összehasonlításkor a kép a kiválasztott katalógusszerverre kerül; külső keresőforrásnak nem küldünk fotót. A szerver csak a mentéskor választott borítót őrzi meg.';
            this.container.innerHTML = `<div class="form-container photo-intake" lang="hu">
                <div class="modal-header-actions"><h2>Új könyv fotóval</h2><button type="button" class="btn btn-secondary" data-action="cancel">Bezárás</button></div>
                <div class="photo-scroll">
                    <p class="photo-status" role="status" aria-live="polite"></p>
                    <section class="photo-acquisition" aria-label="Fotó kiválasztása">
                        <div class="photo-actions"><button type="button" class="btn btn-primary" data-action="camera">Kamera</button><button type="button" class="btn btn-secondary" data-action="gallery">Kép kiválasztása</button>${this.analysisPhoto ? '<button type="button" class="btn btn-secondary" data-action="additional">További ISBN / impresszum fotó</button>' : ''}</div>
                        <p class="photo-help">${privacy}</p>
                        <div class="photo-preview">${this.analysisPhoto ? `<img src="${e(this.analysisPhoto.url)}" alt="Az elemzéshez kiválasztott fotó"><div><button type="button" class="btn btn-secondary" data-action="use-cover">Ez legyen a saját borítófotó</button><p>${this.coverPhoto === this.analysisPhoto ? 'Ez a kiválasztott borítófotó.' : 'Az új fotó nem cseréli le automatikusan a korábbi borítófotót.'}</p></div>` : ''}</div>
                        <input class="photo-file" type="file" accept="image/jpeg,image/png,image/webp" hidden>
                    </section>
                    <details class="photo-ocr" ${this.recognition.raw_text ? 'open' : ''}><summary>Felismert szöveg és ISBN-ek</summary>
                        <p>OCR-megfigyelések: ellenőrizd és javítsd a lent látható könyvadatokat. A forrásadatok külön megmaradnak a mentési eredetben.</p>
                        <textarea readonly rows="5" aria-label="Eredeti felismert szöveg">${e(this.recognition.raw_text)}</textarea>
                        <div class="photo-isbns">${this.recognition.isbns.map(isbn => `<button class="btn btn-secondary" type="button" data-isbn="${e(isbn)}">${e(isbn)}</button>`).join('')}</div>
                        ${this.recognition.isbns.length > 1 ? '<p>Több érvényes ISBN látható. Válaszd ki a saját kiadás azonosítóját; nincs automatikus választás.</p>' : ''}
                        <ul class="photo-lines">${this.ocrLines.slice(0, 40).map((line, index) => `<li><span>${e(line)}</span><button class="btn btn-secondary" type="button" data-line="${index}" data-field="title">Címként</button><button class="btn btn-secondary" type="button" data-line="${index}" data-field="authors">Szerzőként</button></li>`).join('')}</ul>
                    </details>
                    <form class="photo-review-form">
                        <h3>1. Ellenőrizd a szöveget, majd keress</h3>
                        <div class="photo-field-grid">${FIELDS.slice(0, 4).filter(field => field !== 'subtitle').map(field => this.fieldHTML(field)).join('')}</div>
                        <div class="photo-search-controls"><label>Keresési út<select name="mode"><option value="isbn" ${this.mode === 'isbn' ? 'selected' : ''}>ISBN / vonalkód</option><option value="cover" ${this.mode === 'cover' ? 'selected' : ''}>Borító összehasonlítása</option><option value="text" ${this.mode === 'text' ? 'selected' : ''}>OCR cím / szerző</option></select></label><label>Forrás<select name="source"></select></label></div>
                        <div class="photo-actions"><button type="button" class="btn btn-primary" data-action="search">Keresés</button><button type="button" class="btn btn-secondary" data-action="manual">Kézi adatokkal folytatom</button></div>
                        <div class="photo-results"></div>
                        <h3>2. Válaszd ki és ellenőrizd a kiadást</h3>
                        <div class="photo-selected"></div>
                        <div class="photo-field-grid">${FIELDS.filter(field => !['title', 'authors', 'isbn'].includes(field)).map(field => this.fieldHTML(field)).join('')}</div>
                        <fieldset><legend>A kiadás állapota (kötelező döntés)</legend>
                            <label><input type="radio" name="edition_status" value="user_confirmed" ${this.editionStatus === 'user_confirmed' ? 'checked' : ''}> Ellenőriztem az ISBN-t, a kiadót, az évet és a kiadást a könyvön.</label>
                            <label><input type="radio" name="edition_status" value="unverified" ${this.editionStatus === 'unverified' ? 'checked' : ''}> A kiadás bizonytalan; így mentem és később ellenőrzöm.</label>
                            <p>Azonos borító több nyomáson is lehet. Készíts további hátlap-, címoldal- vagy impresszumfotót, vagy döntsd el kézzel a kiadást.</p>
                        </fieldset>
                        <h3>3. Melyik borítót mentsem?</h3>
                        <fieldset class="photo-cover-choices"><legend>Válassz kifejezetten egy lehetőséget</legend>
                            <label><input type="radio" name="cover_choice" value="photo" ${this.coverChoice === 'photo' ? 'checked' : ''} ${this.coverPhoto ? '' : 'disabled'}> Saját kiválasztott fotó ${this.coverPhoto ? `<img src="${e(this.coverPhoto.url)}" alt="A mentéshez kiválasztott saját borítófotó">` : ''}</label>
                            <label><input type="radio" name="cover_choice" value="source" ${this.coverChoice === 'source' ? 'checked' : ''} ${publicURL(this.selected?.cover_url) ? '' : 'disabled'}> A kiválasztott forrás borítója</label>
                            <label><input type="radio" name="cover_choice" value="none" ${this.coverChoice === 'none' ? 'checked' : ''}> Borító nélkül</label>
                        </fieldset>
                        <div class="photo-duplicates"></div>
                        <label class="photo-review-confirm"><input type="checkbox" name="reviewed"> Átnéztem a címet, szerzőket és kiadási adatokat. Új könyvet szeretnék menteni.</label>
                        <div class="photo-recovery"></div>
                        <div class="photo-actions"><button type="submit" class="btn btn-primary" data-action="save">Ellenőrzött új könyv mentése</button><button type="button" class="btn btn-secondary" data-action="cancel">Mégse</button></div>
                    </form>
                </div></div>`;
            this.container.querySelector('.photo-review-form').addEventListener('submit', event => { event.preventDefault(); this.save(); });
            this.container.addEventListener('click', this.clickHandler = event => {
                const button = event.target.closest('button');
                if (!button || !this.container.contains(button)) return;
                if (button.dataset.isbn) this.setObservedField('isbn', button.dataset.isbn);
                else if (button.dataset.line !== undefined) this.setObservedField(button.dataset.field, this.ocrLines[Number(button.dataset.line)]);
                else if (button.dataset.candidate !== undefined) this.selectResult(Number(button.dataset.candidate));
                else if (button.dataset.existing) this.openExisting(Number(button.dataset.existing));
                else if (button.dataset.action && button.dataset.action !== 'save') this.action(button.dataset.action);
            });
            this.container.querySelector('.photo-review-form').addEventListener('input', event => this.input(event.target));
            this.container.querySelector('.photo-file').addEventListener('change', event => {
                const file = event.target.files?.[0];
                event.target.value = '';
                if (file) this.acceptPhoto(file, null);
            });
            this.renderSources();
            this.renderResults();
            this.renderSelected();
            this.renderDuplicates();
            this.drawStatus();
            this.drawRecovery();
            this.lockControls();
        }

        fieldHTML(field) {
            return `<label>${escape(LABELS[field])}${field === 'authors' ? `<textarea name="authors" rows="2" maxlength="2000">${escape(this.draft[field])}</textarea>` : `<input name="${field}" ${field === 'title' ? 'required' : ''} ${['publication_year', 'pages'].includes(field) ? 'type="number" min="1" max="9999"' : 'type="text"'} maxlength="500" value="${escape(this.draft[field])}">`}</label>`;
        }

        input(field) {
            if (this.snapshot || this.saving) return;
            if (FIELDS.includes(field.name)) {
                this.draft[field.name] = field.value;
                this.dirty.add(field.name);
                this.allowDuplicate = false;
                this.duplicates = [];
                this.container.querySelector('[name="reviewed"]').checked = false;
                this.renderDuplicates();
            } else if (field.name === 'cover_choice') this.coverChoice = field.value;
            else if (field.name === 'edition_status') this.editionStatus = field.value;
            else if (field.name === 'mode') this.mode = field.value;
            else if (field.name === 'source') this.source = field.value;
        }

        setObservedField(field, value) {
            if (this.snapshot || this.busy) return;
            const input = this.container.querySelector(`[name="${field}"]`);
            if (input) { input.value = value; this.input(input); }
        }

        async action(action) {
            if (action === 'cancel') { this.app.hideForm(); return; }
            if (action === 'receipt') { await this.reconcile(); return; }
            if (action === 'retry-save') { await this.retrySave(); return; }
            if (action === 'abandon') {
                if (root.confirm('A korábbi mentés később is megjelenhet. Ellenőrizted a katalógust, és lezárod ezt a bizonytalan mentést?')) {
                    const session=this.session;
                    if (!await this.clearPending() || !this.current(session)) return;
                    this.snapshot = null; this.drawRecovery(); this.lockControls();
                }
                return;
            }
            if (this.busy || this.snapshot) return;
            if (['camera', 'gallery', 'additional'].includes(action)) await this.takePhoto(action === 'additional' ? 'camera' : action);
            else if (action === 'search') await this.search();
            else if (action === 'manual') { this.selected = null; this.selectedMatch = null; this.coverChoice = ''; this.renderSelected(); this.renderCoverChoices(); }
            else if (action === 'use-cover') {
                this.coverPhoto = this.analysisPhoto;
                this.matches = new Map();
                this.selectedMatch = null;
                this.status = 'Új saját borítófotót választottál. A korábbi vizuális egyezés érvénytelen; indíts új borító-összehasonlítást.';
                this.container.querySelector('[name="reviewed"]').checked = false;
                this.cleanupPhotos();
                this.renderSafely();
            } else if (action === 'allow-duplicate') {
                this.allowDuplicate = true; this.status = 'Külön új példányt hozol létre. A meglévő könyvek adatai nem változnak.'; this.drawStatus(); this.renderDuplicates();
            }
        }

        renderSafely() {
            this.container?.removeEventListener('click', this.clickHandler);
            const reviewed = this.container?.querySelector('[name="reviewed"]')?.checked;
            this.render();
            const checkbox = this.container?.querySelector('[name="reviewed"]');
            if (checkbox) checkbox.checked = Boolean(reviewed);
        }

        nativePlugin() {
            const cap = root.Capacitor;
            if (root.MEDIA_CATALOG_CLIENT?.platform !== 'android' || !cap) return null;
            const plugin = cap.Plugins?.PhotoInput || cap.registerPlugin?.('PhotoInput');
            if (typeof plugin?.getPhoto === 'function' && typeof plugin?.recognize === 'function') return plugin;
            // The Java bridge exposes nativePromise even without the npm registerPlugin runtime.
            if (typeof cap.nativePromise === 'function') return {
                getPhoto: options => cap.nativePromise('PhotoInput', 'getPhoto', options),
                recognize: options => cap.nativePromise('PhotoInput', 'recognize', options),
            };
            return null;
        }

        async takePhoto(source) {
            const plugin = this.nativePlugin();
            if (!plugin) {
                this.status = 'Válassz fotót: a böngésző helyben felismeri a vonalkódot és a magyar szöveget, majd adatokat keres.';
                this.drawStatus();
                const input = this.container.querySelector('.photo-file');
                if (source === 'camera') input.setAttribute('capture', 'environment');
                else input.removeAttribute('capture');
                input.click();
                return;
            }
            const session = this.session;
            this.busy = true;
            this.status = 'Fotó kiválasztása…'; this.drawStatus(); this.lockControls();
            try {
                const result = await plugin.getPhoto({ source });
                if (!this.current(session)) return;
                if (result.format !== 'jpeg' || !result.base64) throw Object.assign(new Error(), { code: 'INVALID_IMAGE' });
                if (result.base64.length > Math.ceil(MAX_PHOTO * 4 / 3) + 4) throw Object.assign(new Error(), { code: 'IMAGE_TOO_LARGE' });
                const bytes = Uint8Array.from(root.atob(result.base64), char => char.charCodeAt(0));
                await this.acceptPhoto(new Blob([bytes], { type: 'image/jpeg' }), plugin, result.base64);
            } catch (error) {
                if (this.current(session)) { this.status = this.photoError(error); this.drawStatus(); }
            } finally { if (this.current(session)) { this.busy = false; this.lockControls(); } }
        }

        async acceptPhoto(file, plugin, base64) {
            if (!this.active || this.snapshot) return;
            if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type) || !file.size || file.size > MAX_PHOTO) {
                this.status = 'Legfeljebb 5 MiB méretű JPEG, PNG vagy WebP képet válassz. Próbálj kisebb, éles és álló fotót.'; this.drawStatus(); return;
            }
            const session = this.session;
            this.abortRequests();
            const photo = { file, url: URL.createObjectURL(file) };
            this.urls.add(photo.url);
            this.analysisPhoto = photo;
            if (!this.coverPhoto) this.coverPhoto = photo;
            this.cleanupPhotos();
            this.recognitionAbort?.abort();
            const controller = this.recognitionAbort = new AbortController();
            this.busy = true;
            this.status = 'Szöveg és vonalkód felismerése a készüléken…';
            this.renderSafely();
            let completed=false;
            try {
                const recognized = plugin ? await plugin.recognize({ base64 }) : await root.BrowserBookRecognition.recognize(file,{signal:controller.signal,onProgress:status=>{
                    if (this.current(session) && this.analysisPhoto===photo) { this.status=status; this.drawStatus(); }
                }});
                if (!this.current(session) || this.analysisPhoto !== photo) return;
                const observed = textObservations(recognized);
                this.recognition = { engine: String(recognized.engine || 'mlkit-latin-bundled'), raw_text: [this.recognition.raw_text, String(recognized.text || '')].filter(Boolean).join('\n\n').slice(0, 20000), isbns: [...new Set([...this.recognition.isbns, ...observed.isbns])].slice(0, 16) };
                this.ocrLines = observed.lines;
                for (const [field, value] of Object.entries(observed.draft)) if (!this.dirty.has(field) && !this.draft[field]) this.draft[field] = value;
                if (!this.dirty.has('isbn') && !this.selected) this.draft.isbn = this.recognition.isbns.length === 1 ? this.recognition.isbns[0] : '';
                this.status = observed.lines.length || observed.isbns.length ? 'A felismerés elkészült. Ellenőrizd a látható szöveget és a kiadást; az OCR-javaslat nem forrásigazolás.' : 'Nem találtam szöveget vagy könyv-ISBN-t. Készíts élesebb, helyesen elforgatott fotót, vagy írd be kézzel az adatokat.';
                completed=true;
            } catch (error) {
                if (this.current(session)) this.status = this.photoError(error) + ' A képből kézzel is beírhatod az adatokat.';
            } finally {
                if (this.current(session) && this.analysisPhoto===photo) { this.busy = false; this.renderSafely(); }
            }
            if (completed && this.current(session) && this.analysisPhoto===photo && !this.selected) await this.lookupRecognizedPhoto(photo);
        }

        async lookupRecognizedPhoto(photo) {
            const session=this.session;
            if (!(this.sources||[]).some(source=>source.id===this.source)) await this.loadSources();
            if (!this.current(session) || this.analysisPhoto!==photo || this.client.state!=='ready' || this.selected || this.snapshot) return;
            if (!(this.sources||[]).some(source=>source.id===this.source)) return;
            if (this.mode==='isbn' && !normalizeISBN(this.draft.isbn)) {
                if (this.recognition.isbns.length>1) return;
                if (this.draft.title.trim() || this.draft.authors.trim()) this.mode='cover';
                else return;
            }
            this.results=[];
            this.matches=new Map();
            this.renderSafely();
            const succeeded=await this.search();
            if (!succeeded) return;
            if (!this.current(session) || this.analysisPhoto!==photo || this.client.state!=='ready' || this.selected || this.snapshot) return;
            // Prefill a sole candidate for review, never resolve a multiple-
            // edition decision or save a book without explicit user approval.
            if (this.results.length===1) this.selectResult(0);
        }

        cleanupPhotos() {
            const retained = new Set([this.analysisPhoto?.url, this.coverPhoto?.url]);
            for (const url of this.urls) if (!retained.has(url)) { URL.revokeObjectURL(url); this.urls.delete(url); }
        }

        photoError(error) {
            const labels = { cancelled: 'A fotózást megszakítottad.', denied: 'A kameraengedélyt megtagadtad. Válassz képet a galériából, vagy engedélyezd a kamerát az Android beállításaiban.',
                no_activity: 'Nem található kamera vagy képválasztó alkalmazás.', invalid: 'A kép nem olvasható. Próbálj másik képet.', too_large: 'A kép túl nagy. Válassz kisebb fotót.', busy: 'A kamera vagy felismerés még dolgozik. Várj, majd próbáld újra.', timeout: 'A felismerés időkorlátja lejárt. Próbálj kisebb, élesebb fotót.',
                invalid_source: 'Válaszd a Kamera vagy a Kép kiválasztása lehetőséget.', interrupted: 'A fotófeldolgozás megszakadt. Nyisd meg újra az alkalmazást, majd válassz fotót.', recognition_unavailable: 'A helyi felismerő fájljait nem sikerült betölteni. Ellenőrizd a kapcsolatot a Media Catalog szerverrel és próbáld újra.', recognition_failed: 'A szöveg- vagy vonalkódfelismerés nem sikerült. Próbáld újra, vagy írd be kézzel a látható adatokat.', error: 'A fotó nem készíthető elő. Válassz másik képet, vagy próbáld újra.' };
            const code = String(error?.code || '').toLowerCase();
            const nativeCodes = { invalid_image: 'invalid', image_too_large: 'too_large', photo_busy: 'busy', photo_interrupted: 'interrupted', photo_cancelled: 'cancelled', photo_permission_denied: 'denied', photo_unavailable: 'no_activity', photo_error: 'error', recognition_timeout: 'timeout' };
            return labels[nativeCodes[code] || code] || 'A fotófeldolgozás nem sikerült. Próbálj új képet.';
        }

        async search() {
            const isbn = normalizeISBN(this.draft.isbn);
            if (this.mode === 'isbn' && !isbn) { this.status = 'Válassz vagy adj meg érvényes ISBN-10/13 azonosítót. Egyéb EAN vonalkód nem könyv-ISBN.'; this.drawStatus(); return; }
            if (this.mode !== 'isbn' && !this.draft.title.trim() && !this.draft.authors.trim()) { this.status = 'A cím vagy szerző legyen kitöltve; az OCR-szövegből is választhatsz sort.'; this.drawStatus(); return; }
            if (this.mode === 'cover' && !this.coverPhoto) { this.status = 'A vizuális összehasonlításhoz előbb válassz borítófotót.'; this.drawStatus(); return; }
            if (!(this.sources || []).some(source => source.id === this.source)) { this.status = 'Válassz egy elérhető keresési forrást.'; this.drawStatus(); return; }
            this.busy = true;
            this.status = 'Keresés a kiválasztott forrásban…'; this.drawStatus(); this.lockControls();
            const session = this.session;
            const sequence = ++this.sequence;
            const mode = this.mode;
            const params = new URLSearchParams({ source: this.source });
            if (mode === 'isbn') params.set('isbn', isbn);
            else { if (this.draft.title.trim()) params.set('title', this.draft.title.trim()); if (this.draft.authors.trim()) params.set('author', authorNames(this.draft.authors).join(', ')); }
            try {
                const results = await this.request('/api/book-search?' + params);
                if (!this.current(session) || sequence !== this.sequence) return;
                this.results = Array.isArray(results) ? results.slice(0, 30) : [];
                this.matches = new Map();
                this.status = this.results.length ? `${this.results.length} találat. Válassz a bibliográfiai adatok alapján.` : 'Nincs találat. Javítsd a szöveget, válassz másik forrást vagy folytasd kézzel.';
                this.renderResults();
                if (mode === 'cover' && this.results.length) {
                    const candidates = this.results.map((result, index) => ({ candidate_id: String(index), cover_url: publicURL(result.cover_url) })).filter(candidate => candidate.cover_url).slice(0, 5);
                    if (candidates.length) {
                        this.status = 'A saját szerver összehasonlítja a fotózott borítót legfeljebb öt forrásborítóval…'; this.drawStatus();
                        const form = new FormData(); form.append('file', this.coverPhoto.file, 'cover-photo.jpg'); form.append('candidates', JSON.stringify(candidates));
                        const comparison = await this.request('/api/book-photo/compare-covers', { method: 'POST', body: form, timeout: 60000 });
                        if (!this.current(session) || sequence !== this.sequence) return;
                        this.matches = new Map((comparison.matches || []).map(match => [Number(match.candidate_id), { ...match, method: comparison.method }]));
                        this.status = [...this.matches.values()].filter(match => ['strong', 'possible'].includes(match.state)).length > 1
                            ? 'Több kiadás borítója hasonló. Ellenőrizd az ISBN-t, a kiadót, az évet és a nyomást további fotóval, vagy válassz kézzel. Nincs automatikusan igazolt pontos kiadás.'
                            : 'A valódi borító-összehasonlítás elkészült. A hasonlóság nem bizonyítja az évet vagy a nyomást; további fotóval ellenőrizheted.';
                    } else this.status = 'A forrásban nincs összehasonlítható borító. A borítós út nem igazolt; válassz másik forrást vagy folytasd ISBN/cím alapján.';
                }
                return true;
            } catch (error) {
                if (this.current(session)) this.status = error.status === 429 ? 'A forrás vagy szerver túlterhelt (429). Várj, majd indíts kézzel új keresést.' : 'A keresés vagy borító-összehasonlítás megszakadt. A látható találatok nem kapnak vizuális igazolást. Indíts kézzel új keresést.';
                return false;
            } finally {
                if (this.current(session)) { this.busy = false; this.drawStatus(); this.renderResults(); this.lockControls(); }
            }
        }

        candidateHTML(result, index, selected = false) {
            const e = escape;
            const url = publicURL(result.cover_url);
            const match = selected ? this.selectedMatch : this.matches.get(index);
            const sources = (result.source_urls || []).map(publicURL).filter(Boolean).slice(0, 6);
            return `<article class="photo-candidate">${url ? `<img src="${e(url)}" alt="Forrásborító" referrerpolicy="no-referrer" loading="lazy">` : '<span>Hiányzó forrásborító</span>'}<div>
                <h4>${e(result.title || 'Cím nélkül')}</h4><p>${e((result.authors || []).join('; ') || 'Hiányzó szerző')}</p>
                <dl><dt>ISBN</dt><dd>${e(result.isbn || 'Hiányzik')}</dd><dt>Kiadó</dt><dd>${e(result.publisher || 'Hiányzik')}</dd><dt>Év / kiadás</dt><dd>${e(result.publication_year || '?')} / ${e(result.edition || 'Nincs igazolt kiadás')}</dd><dt>Forrás</dt><dd>${e(result.source || 'Ismeretlen')} ${e(result.source_id || '')}</dd></dl>
                <p class="photo-visual">${match ? `${e(VISUAL_LABELS[match.state] || VISUAL_LABELS.unavailable)} · ${e(match.note || '')}` : 'Nincs vizuális összehasonlítás ehhez a találathoz.'}</p>
                ${match ? `<details><summary>Vizuális bizonyíték</summary><p>Módszer: ${e(match.method)}; pontszám: ${e(match.score)}; illeszkedő pontok: ${e(match.inliers)}; lefedettség: ${e(match.coverage)}.</p></details>` : ''}
                <p>A pontos kiadás a borítóból önmagában nem állapítható meg.</p>
                ${sources.map((link, n) => `<a href="${e(link)}" target="_blank" rel="noopener noreferrer">Forrás ${n + 1}</a>`).join(' ')}
                ${result.source_details ? `<details><summary>Forrás bizonyítékai</summary><pre>${e(JSON.stringify(result.source_details, null, 2))}</pre></details>` : result.extras ? `<details><summary>Forrás megjegyzései</summary><pre>${e(result.extras)}</pre></details>` : ''}
                ${selected ? '' : `<button type="button" class="btn btn-secondary" data-candidate="${index}">Ezt a találatot reviewzom</button>`}</div></article>`;
        }

        renderResults() {
            const target = this.container?.querySelector('.photo-results');
            if (target) target.innerHTML = this.results.map((result, index) => this.candidateHTML(result, index)).join('');
        }

        selectResult(index) {
            if (this.busy || this.snapshot || !this.results[index]) return;
            this.selected = this.results[index];
            this.selectedIndex = index;
            this.selectedMatch = this.matches.get(index) || null;
            for (const field of FIELDS) {
                if (this.dirty.has(field)) continue;
                const value = field === 'authors' ? (this.selected.authors || []).join('\n') : this.selected[field];
                this.draft[field] = value == null ? '' : String(value);
                const input = this.container.querySelector(`[name="${field}"]`);
                if (input) input.value = this.draft[field];
            }
            this.coverChoice = '';
            this.editionStatus = '';
            this.allowDuplicate = false;
            this.duplicates = [];
            this.container.querySelector('[name="reviewed"]').checked = false;
            this.container.querySelectorAll('[name="edition_status"]').forEach(input => { input.checked = false; });
            this.status = 'A kiválasztott forrás adatai láthatók. A kézi javításokat megtartottam; ellenőrizd az eltéréseket a saját könyveddel.';
            this.drawStatus(); this.renderSelected(); this.renderCoverChoices(); this.renderDuplicates();
        }

        renderSelected() {
            const target = this.container?.querySelector('.photo-selected');
            if (target) target.innerHTML = this.selected ? this.candidateHTML(this.selected, this.selectedIndex, true) : '<p>Kézi / OCR-adatok: nincs kiválasztott bibliográfiai forrás.</p>';
        }

        renderCoverChoices() {
            this.container?.querySelectorAll('[name="cover_choice"]').forEach(input => {
                input.checked = input.value === this.coverChoice;
                input.disabled = this.busy || Boolean(this.snapshot) || (input.value === 'source' && !publicURL(this.selected?.cover_url)) || (input.value === 'photo' && !this.coverPhoto);
            });
        }

        drawStatus() { const target = this.container?.querySelector('.photo-status'); if (target) target.textContent = this.status; }

        lockControls() {
            if (!this.container) return;
            const locked = Boolean(this.snapshot) || this.saving;
            this.container.querySelectorAll('input, textarea, select, button').forEach(input => {
                const action = input.dataset.action;
                if (['cancel', 'receipt', 'abandon'].includes(action)) input.disabled = action !== 'cancel' && this.busy;
                else if (action === 'retry-save') input.disabled = this.busy || !this.retryAllowed;
                else input.disabled = locked || (this.busy && input.tagName === 'BUTTON');
            });
            this.renderCoverChoices();
        }

        renderDuplicates() {
            const target = this.container?.querySelector('.photo-duplicates');
            if (!target) return;
            target.innerHTML = this.duplicates.length ? `<h3>Lehetséges meglévő könyvek</h3><p>${this.allowDuplicate ? 'Külön új példány létrehozását választottad.' : 'Válaszd a meglévő könyv megnyitását vagy a külön példány létrehozását, majd indítsd újra a mentést.'}</p>${this.duplicates.map(item => `<div><span>${escape(item.title)} · ${escape(item.authors || '')} · ISBN ${escape(item.isbn || '?')} · ${escape(item.publication_year || '?')}</span><button type="button" class="btn btn-secondary" data-existing="${Number(item.id || item.item_id)}">Meglévő megnyitása</button></div>`).join('')}<button type="button" class="btn btn-secondary" data-action="allow-duplicate" ${this.allowDuplicate ? 'disabled' : ''}>Külön új példányt kérek</button>` : '';
        }

        payload() {
            const item = { media_type: 'book', collection_status: true };
            for (const field of FIELDS) {
                const value = String(this.draft[field] || '').trim();
                item[field] = !value ? null : ['publication_year', 'pages'].includes(field) ? Number(value) : field === 'authors' ? authorNames(value).join('; ') : value;
            }
            item.isbn = item.isbn ? normalizeISBN(item.isbn) : null;
            return { item, contributors: authorNames(this.draft.authors).map(name => ({ name, role_type: 'author' })),
                provenance: { recognition: this.recognition, source_result: this.selected, visual_match: this.selected ? this.selectedMatch : null, edition_status: this.editionStatus },
                allow_duplicate: this.allowDuplicate, cover_choice: this.coverChoice,
                ...(this.coverChoice === 'source' ? { cover_url: publicURL(this.selected?.cover_url) } : {}) };
        }

        async save() {
            if (!this.current() || this.busy || this.saving || this.snapshot) return;
            if (this.pending) { this.status = identity.matches(this.pending, this.client) ? 'Előbb ellenőrizd a korábbi mentés nyugtáját.' : 'Másik vagy korábban nem azonosított katalógusban függő mentés van. Nyisd meg és ellenőrizd ott a nyugtát, vagy ellenőrzés után zárd le a bizonytalan mentést.'; this.drawStatus(); this.drawRecovery(); return; }
            if (!this.container.querySelector('[name="reviewed"]').checked || !this.editionStatus || !this.coverChoice || !this.draft.title.trim()) {
                this.status = 'Ellenőrizd a címet, válaszd ki a kiadás állapotát és a borítót, majd jelöld be a reviewt.'; this.drawStatus(); return;
            }
            if (this.draft.isbn.trim() && !normalizeISBN(this.draft.isbn)) { this.status = 'Az ISBN ellenőrzőszáma hibás. Javítsd ki vagy töröld, ha nincs ISBN.'; this.drawStatus(); return; }
            if (authorNames(this.draft.authors).length > 20 || authorNames(this.draft.authors).some(name => name.length > 200)) { this.status = 'Legfeljebb 20 szerző adható meg, névenként 200 karakterrel.'; this.drawStatus(); return; }
            this.busy = true; this.lockControls(); this.status = 'Duplikátumok ellenőrzése…'; this.drawStatus();
            const session = this.session;
            // Freeze before preflight: late edits cannot make the checked item and saved item differ.
            const payload = this.payload();
            const json = JSON.stringify(payload);
            try {
                const params = new URLSearchParams({ isbn: payload.item.isbn || '', title: payload.item.title, author: authorNames(this.draft.authors)[0] || '' });
                const duplicates = await this.request('/api/book-photo/duplicates?' + params);
                if (!this.current(session)) return;
                // User edits during the preflight invalidate it; require a fresh explicit save.
                if (json !== JSON.stringify(this.payload())) { this.status = 'Az adatok közben változtak. Ellenőrizd őket, majd indíts új mentést.'; return; }
                this.duplicates = duplicates.matches || [];
                if (this.duplicates.length && !payload.allow_duplicate) { this.status = 'Meglévő könyvet találtam. Válassz a duplikátumoknál.'; this.renderDuplicates(); return; }
                const id = identity.uuid();
                const owner = identity.marker(this.client);
                this.snapshot = { id, ...owner, json, file: this.coverChoice === 'photo' ? this.coverPhoto.file : null };
                this.pending = { id, ...owner };
                const serialized = JSON.stringify(this.pending);
                pendingRaw.set(this.pending, serialized);
                try {
                    if (!this.storage) throw new Error('Recovery storage unavailable');
                    await this.storage.setItem(PENDING_KEY, serialized);
                } catch (_) {
                    this.pending = readPending(this.storage); this.snapshot = null;
                    this.status = 'A mentési nyugta állapota nem tárolható. Könyvmentés nem indult; ellenőrizd a korábbi műveleteket, majd indítsd újra az alkalmazást.';
                    return;
                }
                if (!this.current(session)) return;
                await this.sendSnapshot();
            } catch (error) {
                if (this.current(session)) { this.status = error.status === 429 ? 'A szerver foglalt. Várj, majd indíts kézzel új ellenőrzést.' : 'A duplikátumok ellenőrzése nem sikerült; nem indult könyvmentés.'; }
            } finally { if (this.current(session)) { this.busy = false; this.drawStatus(); this.drawRecovery(); this.lockControls(); } }
        }

        async sendSnapshot() {
            if (this.saving || !this.snapshot || !identity.matches(this.snapshot, this.client)) return;
            this.saving = true; this.busy = true; this.retryAllowed = false;
            this.status = 'Az ellenőrzött új könyv mentése…'; this.drawStatus(); this.lockControls();
            const session = this.session;
            const form = new FormData(); form.append('payload', this.snapshot.json);
            if (this.snapshot.file) form.append('file', this.snapshot.file, 'cover-photo.jpg');
            try {
                const receipt = await this.request('/api/book-photo/save', { method: 'POST', headers: { 'Idempotency-Key': this.snapshot.id }, body: form, timeout: 60000 });
                if (this.current(session)) await this.saved(receipt);
            } catch (error) {
                if (!this.current(session)) return;
                if (error.status === 409 && error.detail?.code === 'duplicates') {
                    if (!await this.clearPending() || !this.current(session)) return;
                    this.duplicates = error.detail.matches || []; this.snapshot = null; this.allowDuplicate = false; this.status = 'Közben meglévő könyv került a katalógusba. Válassz a duplikátumoknál, majd indíts új mentést.'; this.renderDuplicates();
                } else if (error.status === 409 && error.detail?.code === 'idempotency_conflict') {
                    this.receiptConflict = true;
                    this.status = 'A mentési azonosítóhoz a szerveren más adatcsomag tartozik. Nem küldjük újra. Ellenőrizd a katalógust, majd zárd le ezt a mentést.';
                } else if (error.status && error.status < 500 && ![409, 429].includes(error.status)) {
                    if (!await this.clearPending() || !this.current(session)) return;
                    this.snapshot = null; this.status = 'A szerver elutasította a mentést. Ellenőrizd a mezőket és a borítót.';
                } else {
                    this.status = 'A mentés eredménye bizonytalan. Ellenőrizd a nyugtát; nincs automatikus újraküldés.';
                    await this.reconcile();
                }
            } finally { if (this.current(session)) { this.saving = false; this.busy = false; this.drawStatus(); this.drawRecovery(); this.lockControls(); } }
        }

        async reconcile() {
            if (!this.current() || !identity.matches(this.pending, this.client) || this.receiptBusy) return false;
            const session = this.session;
            const pending = this.pending;
            this.receiptBusy = true; this.retryAllowed = false;
            this.status = 'A korábbi mentés nyugtájának ellenőrzése…'; this.drawStatus();
            try {
                const receipt = await this.request('/api/book-photo/saves/' + this.pending.id, { timeout: 15000 });
                if (!this.current(session) || this.pending !== pending) return false;
                if (this.receiptConflict) {
                    this.status = 'Az ütköző azonosítóhoz létezik nyugta, de ez nem igazolja a most reviewzott adatcsomag mentését. Ellenőrizd a katalógust, majd zárd le ezt a mentést.';
                    return false;
                }
                return await this.saved(receipt);
            } catch (error) {
                if (!this.current(session) || this.pending !== pending) return false;
                if (error.status === 404) {
                    this.retryAllowed = Boolean(this.snapshot) && !this.receiptConflict;
                    this.status = this.snapshot ? 'Még nincs mentési nyugta. Kézzel újraküldheted ugyanazt az ellenőrzött adatcsomagot és mentési azonosítót; új könyv nem indul automatikusan.' : 'Ehhez a korábbi mentéshez nincs nyugta. A fotót és az adatokat nem tároltuk ezen az eszközön. Ellenőrizd a katalógust; új adatfelvitel előtt zárd le ezt a bizonytalan mentést.';
                } else if (error.status === 410 || error.detail?.code === 'item_deleted') {
                    if (!await this.clearPending() || !this.current(session)) return false;
                    this.snapshot = null; this.status = 'A nyugta szerint a korábban mentett könyvet azóta törölték. Az újraküldés nem hozza vissza.';
                } else this.status = 'A mentési nyugta nem ellenőrizhető. Csatlakozz újra, majd ellenőrizd kézzel; a mentést nem ismételjük meg.';
                return false;
            } finally { if (this.current(session)) { this.receiptBusy = false; this.drawStatus(); this.drawRecovery(); this.lockControls(); } }
        }

        async retrySave() {
            if (!this.current() || this.busy || !this.snapshot || !this.retryAllowed) return;
            this.busy = true; this.lockControls();
            const session = this.session;
            // Every manual retry checks the receipt again immediately before POST.
            const found = await this.reconcile();
            if (this.current(session) && !found && this.retryAllowed) await this.sendSnapshot();
            if (this.current(session)) { this.busy = false; this.lockControls(); }
        }

        async clearPending() {
            const session=this.session,pending=this.pending;
            this.retryAllowed = false;
            try { await identity.removeMarker(this.storage, PENDING_KEY, pendingRaw.get(pending)); }
            catch (_) { if(this.current(session) && this.pending===pending)this.status = 'A nyugta jelzője nem törölhető. A korábbi művelet megmaradt; ellenőrizd új mentés előtt.'; return false; }
            if(!this.current(session) || this.pending!==pending)return false;
            this.pending = null; return true;
        }

        drawRecovery() {
            const target = this.container?.querySelector('.photo-recovery');
            if (!target) return;
            target.innerHTML = identity.matches(this.pending, this.client) ? `<p>Függő mentés az aktuális katalógusban. A fotó és a könyvadatok csak a nyitott folyamat memóriájában élnek.</p><div class="photo-actions"><button class="btn btn-secondary" type="button" data-action="receipt">Mentési nyugta ellenőrzése</button>${this.snapshot ? `<button class="btn btn-secondary" type="button" data-action="retry-save" ${this.retryAllowed ? '' : 'disabled'}>Ugyanazon mentés kézi újraküldése</button>` : ''}<button class="btn btn-secondary" type="button" data-action="abandon">Bizonytalan mentés lezárása</button></div>` : this.pending ? `<p>Függő mentés egy másik vagy korábban nem azonosított katalógusban: ${escape(this.pending.server)}. Kapcsolódj oda a nyugta ellenőrzéséhez. A képet és az adatokat nem küldjük át az aktuális szerverre.</p><button type="button" class="btn btn-secondary" data-action="abandon">Bizonytalan mentés lezárása</button>` : '';
        }

        async saved(receipt) {
            if (!Number.isInteger(Number(receipt.item_id)) || Number(receipt.item_id) < 1) throw new Error('Invalid save receipt');
            const id = Number(receipt.item_id);
            const session=this.session,generation=this.epoch,server=this.server;
            if (!await this.clearPending() || !this.current(session)) return false;
            this.app.hideForm();
            const closedSession=this.session,revision=this.app.renderRevision;
            await this.app.loadBooks();
            if (this.client.state === 'ready' && this.client.generation===generation && this.client.base === server &&
                !this.active && this.session===closedSession && this.app.renderRevision===revision) await this.app.viewBook(id);
            return true;
        }

        async openExisting(id) {
            if (this.busy || this.saving || !Number.isInteger(id) || id < 1) return;
            const server = this.server;
            this.app.hideForm();
            await this.app.loadBooks();
            if (this.client.state === 'ready' && this.client.base === server) await this.app.viewBook(id);
        }
    }
    function receiptHTML(receipt) {
        const provenance = receipt.provenance || {};
        const recognition = provenance.recognition || {};
        const source = provenance.source_result;
        const visual = provenance.visual_match;
        const fields = value => [
            ['Cím', value.title], ['Szerzők', Array.isArray(value.authors) ? value.authors.join('; ') : value.authors],
            ['ISBN', value.isbn], ['Kiadó', value.publisher], ['Kiadási év', value.publication_year],
            ['Kiadás / nyomás', value.edition], ['Nyelv', value.language], ['Oldalszám', value.pages]
        ].filter(([, value]) => value !== null && value !== undefined && value !== '')
            .map(([label, value]) => `<dt>${escape(label)}</dt><dd>${escape(value)}</dd>`).join('');
        const sourceLinks = (Array.isArray(source?.source_urls) ? source.source_urls : []).map(publicURL).filter(Boolean).slice(0, 6);
        const observedISBNs = Array.isArray(recognition.isbns) ? recognition.isbns : [];
        return `<section aria-label="Mentéskor jóváhagyott könyvadatok"><h3>Mentéskor jóváhagyott könyvadatok</h3>
            <p>Ezek a fotós felvitelkor ellenőrzött adatok. A könyv későbbi szerkesztései az adatlapon láthatók.</p><dl>${fields(receipt.item || {})}</dl></section>
            <section aria-label="Fotóról felismert megfigyelések"><h3>Fotóról felismert megfigyelések</h3>
                <p>${recognition.engine === 'manual' ? 'Kézi adatfelvitel; nincs igazolt automatikus felismerés.' : 'A készüléken végzett szöveg- és vonalkódfelismerés eredménye.'} A felismert szöveg önmagában nem bibliográfiai forrás.</p>
                <p>Felismert könyv-ISBN: ${observedISBNs.length ? observedISBNs.map(escape).join('; ') : 'Nem talált könyv-ISBN-t.'}</p>
                ${recognition.raw_text ? `<pre class="photo-receipt-ocr">${escape(recognition.raw_text)}</pre>` : '<p>Nincs megőrzött felismert szöveg.</p>'}</section>
            <section aria-label="Kiválasztott forrástalálat"><h3>Kiválasztott forrástalálat</h3>${source ? `<p>Forrás: ${escape(source.source || 'Ismeretlen')} ${escape(source.source_id || '')}</p>
                <dl>${fields(source)}</dl>${sourceLinks.map((url, index) => `<p><a href="${escape(url)}" target="_blank" rel="noopener noreferrer">Forrás megnyitása ${index + 1}</a></p>`).join('')}` : '<p>A mentéshez nem választottál külső forrástalálatot.</p>'}
                <p>A forrásadatok és a fenti jóváhagyott könyvadatok külön maradnak meg; a kézi javítás nem módosítja a forrás megfigyeléseit.</p></section>
            <section aria-label="Borító és kiadás ellenőrzése"><h3>Borító és kiadás ellenőrzése</h3>
                <p>${visual ? `${escape(VISUAL_LABELS[visual.state] || VISUAL_LABELS.unavailable)}. ${escape(visual.note || '')}` : 'Ehhez a mentéshez nincs megőrzött vizuális borító-összehasonlítás.'}</p>
                <p>A borítóhasonlóság önmagában nem igazolja az évet, a nyomást vagy a pontos kiadást.</p>
                <p>${provenance.edition_status === 'user_confirmed' ? 'A kiadást a felhasználó a mentés előtt külön ellenőrzöttnek jelölte.' : 'A pontos kiadás a mentéskor ellenőrizetlen maradt.'}</p></section>`;
    }

    class CatalogPhotoReceipt {
        constructor(app, client) {
            this.app = app;
            this.client = client;
            this.active = false;
            client.addEventListener('statechange', () => {
                if (this.active && (this.epoch !== client.generation || this.server !== client.base || client.state !== 'ready')) this.app.hideForm();
            });
            root.addEventListener?.('pagehide', () => this.close());
        }

        close() {
            this.active = false;
            this.controller?.abort();
            if (this.container) {
                this.container.innerHTML = '';
                this.container.classList.remove('active');
                root.document?.querySelectorAll('.modal-overlay').forEach(overlay => overlay.remove());
                this.app.releaseModalFocus?.();
            }
            this.controller = null;
            this.container = null;
        }

        async open(book) {
            const key = String(book.type_metadata?.photo_save_receipt || '');
            if (this.client.state !== 'ready' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(key)) return;
            this.app.hideForm();
            this.active = true;
            this.epoch = this.client.generation;
            this.server = this.client.base;
            this.controller = new AbortController();
            const controller = this.controller;
            const current = () => this.active && this.controller === controller && !controller.signal.aborted && this.epoch === this.client.generation && this.server === this.client.base && this.client.state === 'ready';
            this.container = this.app.openModalContainer();
            this.container.innerHTML = `<div class="form-container photo-receipt" lang="hu"><div class="modal-header-actions"><h2>Fotós felvitel eredete</h2><button type="button" class="btn btn-secondary" onclick="app.hideForm()">Bezárás</button></div><div class="photo-scroll photo-receipt-content" role="status" aria-live="polite"><p>Mentési eredet betöltése…</p></div></div>`;
            const content = this.container.querySelector('.photo-receipt-content');
            try {
                const response = await this.client.fetch('/api/book-photo/saves/' + key, { signal: controller.signal, background: true, timeout: 15000 });
                if (!current()) return;
                if (!response.ok) throw Object.assign(new Error(), { status: response.status });
                const receipt = await response.json();
                if (!current()) return;
                if (receipt.item_id !== book.id || !receipt.provenance || !receipt.item) throw new Error('Invalid receipt');
                content.innerHTML = receiptHTML(receipt);
            } catch (error) {
                if (!current()) return;
                const messages = { 401: 'A munkamenet lejárt. Jelentkezz be újra az eredet megtekintéséhez.', 403: 'Nincs jogosultságod a fotós mentési eredet megtekintéséhez.', 404: 'A fotós mentési eredet nem található ezen a szerveren.', 410: 'A fotós mentéshez tartozó könyvet törölték; az eredet nem érhető el.' };
                content.innerHTML = `<p class="photo-status">${messages[error.status] || 'A mentési eredet nem tölthető be. Ellenőrizd a kapcsolatot, majd nyisd meg újra a panelt.'}</p>`;
            }
        }
    }
    root.CatalogPhotoIntake = CatalogPhotoIntake;
    root.CatalogPhotoReceipt = CatalogPhotoReceipt;
    if (typeof module !== 'undefined') module.exports = { normalizeISBN, textISBNs, recognitionISBNs, textObservations, authorNames, readPending, receiptHTML, CatalogPhotoIntake, CatalogPhotoReceipt };
})(typeof window !== 'undefined' ? window : globalThis);
