/* Owner key settings use the selected catalog's existing authenticated transport. */
(function (root) {
    'use strict';
    const operations = Object.freeze(['read', 'create', 'update', 'delete']);
    const operationLabels = Object.freeze(['Olvasás', 'Hozzáadás', 'Szerkesztés', 'Törlés']);
    const mediaLabels = Object.freeze({ book: 'Könyv', comic: 'Képregény', movie: 'Film',
        game: 'Játék', music: 'Zene', board_game: 'Társasjáték' });
    const idPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

    function defaultExpiry(now = new Date()) {
        const result = new Date(now);
        const month = result.getUTCMonth();
        result.setUTCFullYear(result.getUTCFullYear() + 10);
        if (result.getUTCMonth() !== month) result.setUTCDate(0);
        return result.toISOString();
    }

    function localDateTime(value) {
        const date = new Date(value);
        if (!Number.isFinite(date.getTime())) return '';
        return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
    }

    function keyState(key, now = Date.now()) {
        if (!key.enabled) return { id: 'revoked', label: 'Visszavont' };
        if (Date.parse(key.expires_at) <= now) return { id: 'expired', label: 'Lejárt' };
        return { id: 'active', label: 'Aktív' };
    }

    function expiryPayload(key, mode, value, now = new Date()) {
        if (key && mode === 'custom' && value === localDateTime(key.expires_at)) return {};
        const expires = mode === 'ten-years' ? new Date(defaultExpiry(now)) : new Date(value);
        if (!Number.isFinite(expires.getTime()) || expires.getTime() <= now.getTime()) throw new Error('Invalid expiry');
        return { expires_at: expires.toISOString() };
    }

    function connectionDocument(base, key, token) {
        const url = new URL(base);
        if (url.username || url.password || url.search || url.hash) throw new Error('Invalid server address');
        return JSON.stringify({ id: key.id, catalog_id: key.catalog_id, permissions: key.permissions,
            expires_at: key.expires_at, server_url: url.href.replace(/\/$/, ''), token }, null, 2) + '\n';
    }

    function collectPermissions(mediaTypes, checked) {
        return Object.fromEntries(mediaTypes.map(type => [type, operations.filter(operation => checked(type, operation))])
            .filter(([, allowed]) => allowed.length));
    }

    function node(tag, attributes = {}, text) {
        const element = document.createElement(tag);
        for (const [name, value] of Object.entries(attributes)) {
            if (name === 'className') element.className = value;
            else element.setAttribute(name, value);
        }
        if (text !== undefined) element.textContent = text;
        return element;
    }

    class ApiKeySettings {
        constructor(client, pane, host) {
            this.client = client; this.pane = pane; this.host = host;
            this.active = false; this.revision = 0; this.busy = false;
            this.data = null; this.secret = null; this.secretKey = null; this.downloadURL = null;
            this.editor = null; this.uncertain = false;
            client?.addEventListener('statechange', () => {
                this.leave(); this.active = false; this.sync();
            });
            this.observer = new MutationObserver(() => this.sync());
            this.observer.observe(document.getElementById('settings-panel'), { attributes: true, attributeFilter: ['hidden'] });
            this.observer.observe(pane, { attributes: true, attributeFilter: ['hidden'] });
            root.addEventListener('pagehide', () => { this.leave(); this.active = false; });
            root.addEventListener('pageshow', () => this.sync());
            this.sync();
        }

        clearSecret() {
            this.secret = null; this.secretKey = null;
            if (this.downloadURL) URL.revokeObjectURL(this.downloadURL);
            this.downloadURL = null;
            const secretPanel = this.host.querySelector('.api-key-secret');
            const input = secretPanel?.querySelector('textarea');
            if (input) input.value = '';
            secretPanel?.remove();
        }

        leave() {
            this.revision++; this.busy = false; this.clearSecret();
            this.editor = null; this.data = null; this.uncertain = false;
            this.host.replaceChildren(); this.host.setAttribute('aria-busy', 'false');
        }

        sync() {
            const visible = !this.pane.closest('[hidden]');
            if (!visible) {
                if (this.active) this.leave();
                this.active = false; return;
            }
            if (this.active) return;
            this.active = true;
            if (this.client?.state !== 'ready') {
                this.message('A kezeléshez nyiss meg egy katalógust.'); return;
            }
            if (this.client.info?.api_key_management !== 1) {
                this.message('Ez a szerververzió még nem támogatja az API-kulcsok kezelését.'); return;
            }
            this.load();
        }

        message(text, error = false) {
            const message = node('p', { className: 'api-keys-message', role: error ? 'alert' : 'status' }, text);
            this.host.replaceChildren(message);
        }

        setBusy(value) {
            this.busy = value; this.host.setAttribute('aria-busy', String(value));
            this.host.querySelectorAll('button,input,select').forEach(element => { element.disabled = value; });
        }

        async load() {
            const revision = ++this.revision;
            this.clearSecret(); this.editor = null; this.data = null;
            this.message('API-kulcsok betöltése…'); this.setBusy(true);
            try {
                const response = await this.client.fetch('/api/access/keys', { background: true });
                if (revision !== this.revision || !this.active) return;
                if ([401, 403].includes(response.status)) {
                    this.message('Az API-kulcsok kezeléséhez tulajdonosi belépés szükséges.'); return;
                }
                if (!response.ok) throw new Error();
                const data = await response.json();
                if (revision !== this.revision || !this.active) return;
                if (!Array.isArray(data.media_types) || !Array.isArray(data.keys)) throw new Error();
                this.data = data; this.uncertain = false; this.render();
            } catch (_) {
                if (revision !== this.revision || !this.active) return;
                this.message('Az API-kulcsokat nem sikerült beolvasni. Próbáld újra.', true);
                this.host.append(this.button('Újrapróbálás', () => this.load()));
            } finally { if (revision === this.revision) this.setBusy(false); }
        }

        button(label, action, attributes = {}) {
            const button = node('button', { type: 'button', className: 'btn btn-secondary', ...attributes }, label);
            button.addEventListener('click', () => { if (!this.busy) action(); });
            return button;
        }

        render() {
            this.host.replaceChildren();
            const data = this.data;
            if (!data.configured || !data.writable) {
                this.host.append(node('p', { className: 'api-keys-message', role: 'status' }, !data.configured
                    ? 'Az API-kulcsok még nincsenek beállítva ezen a szerveren. A kiszolgáló beállítása szükséges.'
                    : 'Az API-kulcsok jelenleg csak megtekinthetők. A kiszolgáló beállítása szükséges a módosításhoz.'));
            }
            const actions = node('div', { className: 'api-key-actions' });
            if (data.configured && data.writable && data.keys.length < data.capacity) {
                actions.append(this.button('Új API-kulcs', () => this.openEditor(), { id: 'api-key-new' }));
            }
            actions.append(this.button('Frissítés', () => this.load(), { id: 'api-keys-refresh' }));
            this.host.append(actions, node('p', { className: 'settings-help' }, `${data.keys.length} / ${data.capacity} kulcs`));
            if (!data.keys.length) this.host.append(node('p', { className: 'settings-help' }, 'Még nincs kiadott API-kulcs.'));
            if (data.keys.length >= data.capacity) this.host.append(node('p', { role: 'status' }, 'A kiadható kulcsok száma elérte a szerver korlátját.'));
            const list = node('div', { id: 'api-keys-list', className: 'api-keys-list' });
            for (const key of data.keys) {
                const card = node('section', { className: 'api-key-card', 'data-key-id': key.id });
                const heading = node('div', { className: 'api-key-heading' });
                const state = keyState(key);
                heading.append(node('h4', {}, key.id), node('span', { className: 'api-key-state', 'data-state': state.id }, state.label));
                card.append(heading, node('p', { className: 'settings-help' }, 'Lejárat: ' + this.formatDate(key.expires_at)));
                const summary = node('dl', { className: 'api-key-summary' });
                for (const type of data.media_types) {
                    const allowed = key.permissions?.[type] || [];
                    summary.append(node('dt', {}, mediaLabels[type] || type), node('dd', {}, operations
                        .map((operation, index) => allowed.includes(operation) ? operationLabels[index] : null).filter(Boolean).join(', ') || 'Nincs jogosultság'));
                }
                card.append(summary);
                if (key.enabled && data.writable && data.configured) {
                    const actions = node('div', { className: 'api-key-actions' });
                    actions.append(this.button('Szerkesztés', () => this.openEditor(key), { 'data-key-edit': key.id }),
                        this.button('Visszavonás', () => this.revoke(key), { 'data-key-revoke': key.id }));
                    card.append(actions);
                }
                list.append(card);
            }
            this.host.append(list);
        }

        formatDate(value) {
            const date = new Date(value);
            return Number.isFinite(date.getTime()) ? date.toLocaleString('hu-HU') : 'Ismeretlen';
        }

        openEditor(key = null) {
            if (this.busy || this.uncertain) return;
            this.clearSecret(); this.editor?.remove();
            const form = node('form', { id: 'api-key-editor', className: 'api-key-editor settings-card' });
            form.append(node('h4', { id: 'api-key-editor-title', tabindex: '-1' }, key ? 'API-kulcs szerkesztése' : 'Új API-kulcs'));
            const idLabel = node('label', { for: 'api-key-id' }, 'Kulcsazonosító');
            const id = node('input', { id: 'api-key-id', name: 'id', type: 'text', required: '', maxlength: '64',
                pattern: '[A-Za-z0-9][A-Za-z0-9._-]{0,63}', autocomplete: 'off', spellcheck: 'false' });
            id.value = key?.id || ''; id.readOnly = Boolean(key);
            form.append(idLabel, id, node('p', { className: 'settings-help' }, '1–64 karakter: angol betű, szám, pont, aláhúzás vagy kötőjel. Az azonosító később nem módosítható.'));
            const expiryLabel = node('label', { for: 'api-key-expiry-mode' }, 'Lejárat');
            const mode = node('select', { id: 'api-key-expiry-mode', name: 'expiry_mode' });
            mode.append(node('option', { value: 'ten-years' }, '10 év a mai naptól'), node('option', { value: 'custom' }, 'Egyedi időpont'));
            mode.value = key ? 'custom' : 'ten-years';
            const dateLabel = node('label', { for: 'api-key-expiry' }, 'Lejárati időpont (helyi idő szerint)');
            const expiry = node('input', { id: 'api-key-expiry', type: 'datetime-local', name: 'expires_at', required: '' });
            expiry.value = localDateTime(key?.expires_at || defaultExpiry());
            const syncExpiry = () => { dateLabel.hidden = expiry.hidden = mode.value !== 'custom'; expiry.required = mode.value === 'custom'; };
            mode.addEventListener('change', syncExpiry); syncExpiry();
            form.append(expiryLabel, mode, dateLabel, expiry);
            const fieldset = node('fieldset', { className: 'api-key-permissions' });
            fieldset.append(node('legend', {}, 'Jogosultságok médiatípusonként'), node('p', { className: 'settings-help', id: 'api-key-permissions-help' },
                'Minden jelölőnégyzet önálló jogosultság. A hozzáadás, szerkesztés vagy törlés nem kapcsolja be az olvasást.'));
            fieldset.append(node('p', { className: 'settings-help' }, 'A korlátozott olvasási jog a kijelölt típusok tételeire és metaadataira vonatkozik. A közös személy-, haladás- és médiaösszesítésekhez, valamint a védett képekhez teljes olvasási hozzáférés szükséges.'));
            const table = node('table', { className: 'api-key-matrix', 'aria-describedby': 'api-key-permissions-help' });
            const head = node('tr'); head.append(node('th', { scope: 'col' }, 'Médiatípus'));
            operationLabels.forEach(label => head.append(node('th', { scope: 'col' }, label)));
            const thead = node('thead'); thead.append(head); table.append(thead);
            const tbody = node('tbody');
            for (const type of this.data.media_types) {
                const row = node('tr'); row.append(node('th', { scope: 'row' }, mediaLabels[type] || type));
                operations.forEach((operation, index) => {
                    const cell = node('td');
                    const checkbox = node('input', { type: 'checkbox', 'data-media-type': type, 'data-operation': operation,
                        'aria-label': `${mediaLabels[type] || type}: ${operationLabels[index]}` });
                    checkbox.checked = Boolean(key?.permissions?.[type]?.includes(operation));
                    const target = node('label', { className: 'api-key-checkbox' });
                    target.append(checkbox); cell.append(target); row.append(cell);
                });
                tbody.append(row);
            }
            table.append(tbody); fieldset.append(table); form.append(fieldset);
            if (!key) form.append(node('p', { className: 'settings-help' }, 'A kiadás után a titkos kulcsot azonnal mentsd el védett helyre. Később nem kérhető le újra.'));
            const error = node('p', { id: 'api-key-editor-message', className: 'api-keys-message', role: 'alert', hidden: '' });
            const actions = node('div', { className: 'api-key-actions' });
            actions.append(node('button', { type: 'submit', className: 'btn btn-primary', id: 'api-key-save' }, key ? 'Változtatások mentése' : 'Kulcs kiadása'),
                this.button('Mégse', () => { form.remove(); this.editor = null; document.getElementById('api-key-new')?.focus(); }));
            form.append(error, actions);
            form.addEventListener('submit', event => {
                event.preventDefault(); if (this.busy) return;
                const permissions = collectPermissions(this.data.media_types, (type, operation) => [...tbody.querySelectorAll('input')]
                    .some(input => input.dataset.mediaType === type && input.dataset.operation === operation && input.checked));
                if (!Object.keys(permissions).length) {
                    error.textContent = 'Válassz legalább egy jogosultságot. A teljes hozzáférés megszüntetéséhez vond vissza a kulcsot.';
                    error.hidden = false; return;
                }
                let expiryChange;
                try { expiryChange = expiryPayload(key, mode.value, expiry.value); }
                catch (_) {
                    error.textContent = 'Adj meg érvényes azonosítót és jövőbeli lejárati időpontot.'; error.hidden = false; return;
                }
                if (!idPattern.test(id.value)) {
                    error.textContent = 'Adj meg érvényes kulcsazonosítót.'; error.hidden = false; return;
                }
                this.save(key, { ...(key ? {} : { id: id.value }), permissions, ...expiryChange }, error);
            });
            this.editor = form; this.host.prepend(form);
            (key ? form.querySelector('h4') : id).focus({ preventScroll: true }); form.scrollIntoView({ block: 'nearest' });
        }

        async save(key, payload, error) {
            if (this.busy || this.uncertain) return;
            const revision = this.revision;
            this.setBusy(true); error.hidden = true;
            try {
                const response = await this.client.fetch('/api/access/keys' + (key ? '/' + encodeURIComponent(key.id) : ''), {
                    method: key ? 'PUT' : 'POST', background: true, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
                if (revision !== this.revision || !this.active) return;
                if (!response.ok) {
                    if (![403, 409, 422].includes(response.status)) throw new Error('Unconfirmed change');
                    const messages = { 403: 'A módosításhoz tulajdonosi belépés és írható szerverbeállítás szükséges.',
                        409: 'Ez az azonosító már létezik, vagy a kulcs már nem módosítható.', 422: 'Ellenőrizd az azonosítót, a lejáratot és a jogosultságokat.' };
                    error.textContent = messages[response.status] || 'A művelet nem sikerült. Frissítsd a listát az újabb próbálkozás előtt.';
                    error.hidden = false; return;
                }
                const result = await response.json();
                if (revision !== this.revision || !this.active) return;
                if (!result.key || (!key && (typeof result.token !== 'string' || !result.token))) throw new Error('Unconfirmed change');
                this.data.keys = key ? this.data.keys.map(item => item.id === key.id ? result.key : item) : [...this.data.keys, result.key];
                this.editor = null; this.render();
                if (!key && typeof result.token === 'string' && result.token) this.showSecret(result.key, result.token);
                else this.host.prepend(node('p', { role: 'status' }, 'A változtatásokat elmentettük.'));
            } catch (_) {
                if (revision !== this.revision || !this.active) return;
                this.uncertain = true;
                error.textContent = key ? 'A művelet eredménye nem ellenőrizhető. Frissítsd a listát a módosítás ellenőrzéséhez.'
                    : 'A művelet eredménye nem ellenőrizhető. Frissítsd a listát; a kiadott kulcs titka nem kérhető le újra.';
                error.hidden = false;
            } finally {
                if (revision === this.revision) {
                    this.setBusy(false);
                    if (this.uncertain) {
                        this.host.querySelectorAll('input,select,button').forEach(element => { element.disabled = element.id !== 'api-keys-refresh'; });
                        error.after(this.button('Lista frissítése', () => this.load()));
                    }
                }
            }
        }

        async revoke(key) {
            if (this.busy || this.uncertain || !root.confirm(`Visszavonod a(z) „${key.id}” API-kulcsot? A hozzáférés megszűnik, és a kulcs nem aktiválható újra.`)) return;
            const revision = this.revision; this.clearSecret(); this.setBusy(true);
            try {
                const response = await this.client.fetch('/api/access/keys/' + encodeURIComponent(key.id), { method: 'DELETE', background: true });
                if (revision !== this.revision || !this.active) return;
                if (!response.ok) throw new Error();
                const result = await response.json();
                if (revision !== this.revision || !this.active) return;
                this.data.keys = this.data.keys.map(item => item.id === key.id ? result.key : item);
                this.render(); this.host.prepend(node('p', { role: 'status' }, 'A kulcsot visszavontuk.'));
            } catch (_) {
                if (revision !== this.revision || !this.active) return;
                this.message('A visszavonás eredménye nem ellenőrizhető. Frissítsd a listát az állapot ellenőrzéséhez.', true);
                this.host.append(this.button('Lista frissítése', () => this.load()));
            } finally { if (revision === this.revision) this.setBusy(false); }
        }

        showSecret(key, token) {
            this.clearSecret(); this.secret = token; this.secretKey = key;
            const card = node('section', { className: 'api-key-secret', 'aria-labelledby': 'api-key-secret-title' });
            card.append(node('h4', { id: 'api-key-secret-title', tabindex: '-1' }, 'Mentsd el most a kulcsot!'),
                node('p', {}, 'A titkos kulcs csak most látható. Bezáráskor vagy az oldal elhagyásakor eltűnik, és később nem kérhető le újra.'),
                node('p', { className: 'settings-help' }, 'A kapcsolati JSON is tartalmazza a titkos kulcsot. Csak védett helyre mentsd, a fájlhoz kizárólag a címzett férjen hozzá.'));
            const label = node('label', { for: 'api-key-token' }, 'Titkos API-kulcs');
            const input = node('textarea', { id: 'api-key-token', readonly: '', rows: '3', autocomplete: 'off', spellcheck: 'false' });
            input.value = token; card.append(label, input);
            const feedback = node('p', { className: 'settings-help', role: 'status' });
            const copy = async json => {
                try {
                    if (!this.secret) return;
                    await root.navigator.clipboard.writeText(json ? connectionDocument(this.client.base, this.secretKey, this.secret) : this.secret);
                    feedback.textContent = 'A vágólapra másolva. Csak védett célhelyre illeszd be.';
                } catch (_) { feedback.textContent = 'A másolás nem sikerült. Jelöld ki és másold ki a kulcsot, vagy töltsd le a kapcsolati fájlt.'; }
            };
            const actions = node('div', { className: 'api-key-actions' });
            actions.append(this.button('Kulcs másolása', () => copy(false), { id: 'api-key-copy' }),
                this.button('Kapcsolati JSON másolása', () => copy(true), { id: 'api-key-copy-json' }),
                this.button('Kapcsolati JSON letöltése', () => {
                    if (!this.secret) return;
                    if (this.downloadURL) URL.revokeObjectURL(this.downloadURL);
                    this.downloadURL = URL.createObjectURL(new Blob([connectionDocument(this.client.base, this.secretKey, this.secret)], { type: 'application/json' }));
                    const link = node('a', { href: this.downloadURL, download: `media-catalog-${idPattern.test(key.id) ? key.id : 'client'}.json` });
                    card.append(link); link.click(); link.remove();
                }, { id: 'api-key-download' }),
                this.button('Elmentettem, bezárás', () => { this.clearSecret(); document.getElementById('api-key-new')?.focus(); }, { id: 'api-key-secret-close' }));
            card.append(actions, feedback); this.host.prepend(card); card.querySelector('h4').focus();
        }
    }

    const exported = { defaultExpiry, localDateTime, expiryPayload, keyState, connectionDocument, collectPermissions, ApiKeySettings };
    if (typeof module !== 'undefined' && module.exports) module.exports = exported;
    if (typeof document !== 'undefined') document.addEventListener('DOMContentLoaded', () => {
        const pane = document.getElementById('settings-pane-api-keys');
        if (pane) new ApiKeySettings(root.catalogClient, pane, document.getElementById('api-keys-root'));
    });
})(typeof window !== 'undefined' ? window : globalThis);
