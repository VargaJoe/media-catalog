/* Shared game details use the catalog API in browser and native clients. */
(function (root) {
    'use strict';
    const FIELDS = [
        ['store', 'Áruház', 'text', 200], ['platform', 'Platform', 'text', 200],
        ['external_id', 'Külső azonosító', 'text', 512], ['url', 'URL', 'url', 4096],
        ['acquired_on', 'Beszerzés dátuma', 'date'], ['price', 'Ár / eredeti árérték', 'text', 200],
        ['acquisition_status', 'Beszerzés jelölése', 'text', 200],
        ['source_reference', 'Forráshivatkozás', 'text', 4096]
    ];
    const escape = value => String(value ?? '').replace(/[&<>"']/g,
        char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
    const valueText = value => value == null ? 'Ismeretlen' : value === '' ? 'Üres érték' : String(value);
    const normalize = value => String(value ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLocaleLowerCase('hu');

    function ownershipDraft(ownership = {}) {
        return Object.fromEntries(FIELDS.map(([field]) => [field, String(ownership[field] ?? '')]));
    }

    function ownershipPayload(draft, original = null) {
        const payload = {};
        for (const [field] of FIELDS) {
            const value = String(draft[field] ?? '');
            // Unchanged blank fields retain the distinction between null and an empty source value.
            if (!original || value !== String(original[field] ?? '')) payload[field] = value === '' ? null : value;
        }
        return payload;
    }

    function newOwnershipKey(crypto = root.crypto) {
        if (typeof crypto?.randomUUID === 'function') return crypto.randomUUID();
        if (typeof crypto?.getRandomValues !== 'function') throw new Error('Secure random identifiers are unavailable.');
        return 'ui:' + Array.from(crypto.getRandomValues(new Uint8Array(24)), byte => byte.toString(16).padStart(2, '0')).join('');
    }

    function requestMatches(pending, details, ownerships) {
        if (pending.kind === 'game') return details.is_dlc === pending.payload.is_dlc &&
            details.base_game_id === pending.payload.base_game_id;
        const existing = ownerships.find(value => value.key === pending.key);
        if (pending.kind === 'delete') return !existing;
        return Boolean(existing && Object.entries(pending.payload).every(([field, value]) =>
            field === 'key' ? existing.key === value : existing[field] === value));
    }

    class GameAPIError extends Error {
        constructor(status) {
            const messages = {
                401: 'A munkamenet lejárt. Jelentkezz be újra, majd ellenőrizd az adatokat.',
                403: 'Ehhez a művelethez nincs játékjogosultságod. Kérj megfelelő hozzáférést a katalógus tulajdonosától.',
                404: 'A játék vagy a birtoklási rekord már nem érhető el. Frissítsd az adatokat.',
                409: 'Ütközés történt. Ellenőrizd a kiválasztott alapjátékot és a rekord aktuális adatait; ugyanazt a kulcsot ne használd eltérő új rekordhoz.',
                410: 'Ezt a birtoklási kulcsot már törölték. Ellenőrizd az adatokat; új birtokláshoz indíts új űrlapot.',
                422: 'A szerver nem fogadta el az adatokat. Ellenőrizd a dátumot, a HTTP(S) URL-t és a mezők hosszát.'
            };
            super(messages[status] || 'A szerver nem tudta befejezni a kérést. Próbáld újra az adatok ellenőrzését.');
            this.status = status;
            this.uncertain = status >= 500;
        }
    }

    class GameLibraryUI {
        constructor(app, client) {
            this.app = app;
            this.client = client;
            this.context = null;
            this.revision = 0;
            this.drafts = new Map();
            this.draftGeneration = client.generation;
        }

        panel(item) {
            return item?.media_type === 'game' ? '<section id="game-library-panel" class="game-library-panel" aria-labelledby="game-library-heading" aria-busy="true"><h3 id="game-library-heading">Játékkönyvtár</h3><p role="status">Birtoklás és DLC-adatok betöltése…</p></section>' : '';
        }

        card(item) {
            const summary = item?.game_summary;
            if (item?.media_type !== 'game' || !summary) return '';
            const labels = [...new Set((summary.ownerships || []).map(owner =>
                [owner.store, owner.platform].filter(value => value != null && value !== '').join(' · ') || 'Ismeretlen birtoklás'))];
            return `<div class="game-card-labels">${summary.is_dlc ? '<span class="game-label game-label-dlc">DLC</span>' : ''}${labels.slice(0, 3).map(label => `<span class="game-label">${escape(label)}</span>`).join('')}${labels.length > 3 ? `<span class="game-label">+${labels.length - 3}</span>` : ''}</div>`;
        }

        reset() {
            this.detach();
            this.context = null;
            this.revision++;
            this.drafts.clear();
            this.draftGeneration = this.client.generation;
        }

        close() {
            if (this.context) this.remember(this.context);
            this.detach();
            this.context = null;
            this.revision++;
        }

        detach() {
            const ctx = this.context;
            if (!ctx) return;
            for (const name of ['click', 'input', 'change', 'submit']) ctx.host.removeEventListener(name, ctx.handler);
        }

        current(ctx) {
            return this.context === ctx && ctx.generation === this.client.generation &&
                ctx.host.isConnected !== false && root.document?.getElementById('game-library-panel') === ctx.host &&
                (!Object.prototype.hasOwnProperty.call(this.app, 'selectedBook') || this.app.selectedBook?.id === ctx.item.id);
        }

        allowed(action) {
            const caller = this.client.caller;
            if (caller?.type === 'agent' && !caller.permissions) return false;
            const permissions = caller?.permissions || this.client.session?.permissions || this.client.sessionInfo?.permissions;
            return !permissions || (Array.isArray(permissions.game) && permissions.game.includes(action));
        }

        hasDraft() {
            const ctx = this.context;
            if (!ctx || !this.current(ctx)) return false;
            if (ctx.pending || ctx.busy) return true;
            if (ctx.editor && (!ctx.editor.original || Object.keys(ownershipPayload(ctx.editor.draft, ctx.editor.original)).length)) return true;
            return Boolean(ctx.details && ctx.gameDraft &&
                (ctx.details.is_dlc !== ctx.gameDraft.is_dlc || ctx.details.base_game_id !==
                    (ctx.gameDraft.is_dlc ? ctx.gameDraft.base_game_id : null)));
        }

        confirmLeave() {
            const ctx = this.context;
            if (!this.hasDraft()) return true;
            if (ctx.busy) {
                ctx.error = 'Várd meg a mentés és a visszaolvasás végét.';
                this.app.showNotification?.(ctx.error, 'warning');
                this.render(ctx);
                return false;
            }
            return root.confirm(ctx.pending
                ? 'A mentés eredménye még bizonytalan. Elhagyod a játékot? A kérés ellenőrzéséhez nyisd meg újra ugyanezt a játékot.'
                : 'Elhagyod a játékot a nem mentett módosításokkal?');
        }

        async open(item) {
            this.detach();
            const host = root.document?.getElementById('game-library-panel');
            if (!host || item?.media_type !== 'game') { this.context = null; return; }
            if (this.draftGeneration !== this.client.generation) this.reset();
            const saved = this.drafts.get(item.id);
            const ctx = { host, item, generation: this.client.generation, revision: ++this.revision,
                details: null, ownerships: [], gameDraft: null, editor: saved?.editor || null,
                pending: saved?.pending || null, busy: false, error: '', linkedLimit: 20, query: '' };
            this.context = ctx;
            ctx.handler = event => this.handle(ctx, event);
            for (const name of ['click', 'input', 'change', 'submit']) host.addEventListener(name, ctx.handler);
            if (this.client.info?.game_library !== 1) {
                this.message(ctx, 'Ez a szerver nem támogatja a strukturált játékadatokat. Frissítsd a Media Catalog szervert.');
                return;
            }
            await this.load(ctx);
        }

        message(ctx, message) {
            if (!this.current(ctx)) return;
            ctx.host.setAttribute('aria-busy', 'false');
            ctx.host.innerHTML = `<h3 id="game-library-heading">Játékkönyvtár</h3><p class="game-error" role="alert">${escape(message)}</p><button type="button" data-game-action="reload">Újraellenőrzés</button>`;
        }

        async read(ctx) {
            const route = `/api/items/${ctx.item.id}`;
            const responses = await Promise.all([
                this.client.fetch(route + '/game', { quiet: true, background: true }),
                this.client.fetch(route + '/ownerships', { quiet: true, background: true })
            ]);
            if (!this.current(ctx)) return null;
            for (const response of responses) if (!response.ok) throw new GameAPIError(response.status);
            const [details, ownerships] = await Promise.all(responses.map(response => response.json()));
            if (!this.current(ctx)) return null;
            if (typeof details?.is_dlc !== 'boolean' || !(details.base_game_id === null || Number.isInteger(details.base_game_id)) ||
                !Array.isArray(ownerships) || ownerships.some(row => typeof row?.key !== 'string')) throw new Error('Invalid game response.');
            return { details, ownerships };
        }

        async load(ctx) {
            if (!this.current(ctx) || ctx.busy) return;
            ctx.host.setAttribute('aria-busy', 'true');
            try {
                const result = await this.read(ctx);
                if (!result || !this.current(ctx)) return;
                Object.assign(ctx, result);
                ctx.gameDraft = { ...ctx.details };
                ctx.error = '';
                this.render(ctx);
            } catch (error) {
                if (this.current(ctx)) this.message(ctx, error instanceof GameAPIError ? error.message : 'A játékadatok nem tölthetők be. Ellenőrizd a kapcsolatot, majd próbáld újra.');
            }
        }

        remember(ctx) {
            if (ctx.editor || ctx.pending) {
                this.drafts.set(ctx.item.id, { editor: ctx.editor, pending: ctx.pending });
                // Retain a bounded set of drafts only for this catalog generation.
                if (this.drafts.size > 20) this.drafts.delete(this.drafts.keys().next().value);
            } else this.drafts.delete(ctx.item.id);
        }

        baseCandidates(ctx) {
            const terms = normalize(ctx.query).trim().split(/\s+/).filter(Boolean);
            if (!terms.length) return [];
            return (this.app.books || []).filter(item => item.media_type === 'game' && item.id !== ctx.item.id &&
                item.game_summary?.is_dlc === false && terms.every(term => normalize(`${item.title} ${item.edition ?? ''} ${item.id}`).includes(term)))
                .slice(0, 20);
        }

        baseLabel(item) {
            return `${item.title ?? 'Cím nélkül'}${item.edition ? ' — ' + item.edition : ''} (#${item.id})`;
        }

        baseResults(ctx) {
            if (!ctx.query.trim()) return '<p class="game-help">Keress címre, kiadásra vagy azonosítóra. Legfeljebb 20 találat jelenik meg.</p>';
            const candidates = this.baseCandidates(ctx);
            return candidates.length ? `<ul class="game-base-list">${candidates.map(item => `<li><button type="button" data-game-action="choose-base" data-item-id="${Number(item.id)}">${escape(this.baseLabel(item))}</button></li>`).join('')}</ul>`
                : '<p class="game-help">Nincs választható alapjáték. Csak az ismert, nem DLC játékok közül választhatsz.</p>';
        }

        ownershipForm(ctx) {
            const editor = ctx.editor;
            const disabled = ctx.busy || Boolean(ctx.pending);
            return `<form class="game-ownership-form" data-game-form="ownership"><h4>${editor.original ? 'Birtoklás szerkesztése' : 'Új birtoklás'}</h4>
                <p class="game-help">Az üres mező ismeretlent jelent. Az ár és a beszerzés jelölése szöveg: a 0, x, f és a értékeket változatlanul őrizzük meg.</p>
                <div class="game-form-grid">${FIELDS.map(([field, label, type, max]) => `<label for="game-own-${field}">${label}<input id="game-own-${field}" name="${field}" type="${type}"${max ? ` maxlength="${max}"` : ''} value="${escape(editor.draft[field])}"${disabled ? ' disabled' : ''}></label>`).join('')}</div>
                <div class="game-actions"><button type="submit"${disabled ? ' disabled' : ''}>Birtoklás mentése</button><button type="button" data-game-action="cancel-editor"${disabled ? ' disabled' : ''}>Mégse</button></div></form>`;
        }

        render(ctx, focus = '') {
            if (!this.current(ctx) || !ctx.details) return;
            const disabled = ctx.busy || Boolean(ctx.pending);
            const baseId = ctx.gameDraft.base_game_id;
            const parent = (this.app.books || []).find(item => item.id === baseId);
            const linked = (this.app.books || []).filter(item => item.media_type === 'game' && item.game_summary?.base_game_id === ctx.item.id);
            ctx.host.setAttribute('aria-busy', String(ctx.busy));
            ctx.host.innerHTML = `<h3 id="game-library-heading">Játékkönyvtár</h3>
                <div class="game-feedback" role="status" aria-live="polite">${ctx.notice ? escape(ctx.notice) : ''}</div>
                ${ctx.error ? `<p class="game-error" role="alert">${escape(ctx.error)}</p>` : ''}
                ${ctx.pending ? `<div class="game-uncertain"><p>A mentés visszaellenőrzésre vár. A kérés kulcsát és adatait megőriztük; az ellenőrzés ugyanazt a kérést folytatja.</p><button type="button" data-game-action="reconcile"${ctx.busy ? ' disabled' : ''}>Ellenőrzés és azonos kérés újrapróbálása</button></div>` : ''}
                <form data-game-form="details" class="game-dlc-form"><h4>DLC-kapcsolat</h4>
                    <label class="game-check"><input type="checkbox" name="is_dlc"${ctx.gameDraft.is_dlc ? ' checked' : ''}${disabled || !this.allowed('update') ? ' disabled' : ''}> Ez a játék DLC / kiegészítő</label>
                    ${ctx.gameDraft.is_dlc ? `<p class="game-base-selection">Alapjáték: ${baseId ? `${parent ? `<button type="button" class="game-link" data-game-action="view" data-item-id="${Number(baseId)}">${escape(this.baseLabel(parent))}</button>` : escape('Ismeretlen cím (#' + baseId + ')')} ${this.allowed('update') ? `<button type="button" data-game-action="clear-base"${disabled ? ' disabled' : ''}>Kapcsolat törlése</button>` : ''}` : '<strong>Nincs összekapcsolva</strong>'}</p>
                    <p class="game-help">A DLC alapjáték nélkül is menthető. A cím alapján nem kapcsolunk össze automatikusan játékokat.</p>
                    ${this.allowed('update') ? `<label for="game-base-query">Alapjáték keresése<input id="game-base-query" type="search" name="base_query" autocomplete="off" value="${escape(ctx.query)}"${disabled ? ' disabled' : ''}></label><div class="game-base-results">${this.baseResults(ctx)}</div>` : ''}` : '<p class="game-help">Önálló játék</p>'}
                    ${this.allowed('update') ? `<button type="submit"${disabled ? ' disabled' : ''}>DLC-adatok mentése</button>` : '<p class="game-help">A DLC-adatokhoz olvasási jogosultságod van.</p>'}
                </form>
                ${linked.length ? `<div class="game-linked"><h4>Kapcsolódó DLC-k (${linked.length})</h4><ul>${linked.slice(0, ctx.linkedLimit).map(item => `<li><button class="game-link" type="button" data-game-action="view" data-item-id="${Number(item.id)}">${escape(this.baseLabel(item))}</button></li>`).join('')}</ul>${linked.length > ctx.linkedLimit ? '<button type="button" data-game-action="more-linked">További DLC-k</button>' : ''}</div>` : ''}
                <div class="game-ownership-heading"><h4>Bolti és platformos birtoklás (${ctx.ownerships.length})</h4>${this.allowed('create') ? `<button type="button" data-game-action="add"${disabled || ctx.editor ? ' disabled' : ''}>Új birtoklás</button>` : ''}</div>
                <p class="game-help">Egy áruház–platform birtoklás külön rekord. A korábbi általános platform- és beszerzési mező ettől független.</p>
                ${ctx.ownerships.length ? `<div class="game-ownerships">${ctx.ownerships.map(owner => `<article class="game-ownership"><h5>${escape(valueText(owner.store))} · ${escape(valueText(owner.platform))}</h5><dl>${FIELDS.filter(([field]) => !['store', 'platform'].includes(field)).map(([field, label]) => `<div><dt>${label}</dt><dd>${escape(valueText(owner[field]))}</dd></div>`).join('')}</dl>
                    ${Object.keys(owner.source_payload || {}).length ? '<p class="game-help">Az importált eredeti forrásadatok megőrződnek.</p>' : ''}
                    <div class="game-actions">${this.allowed('update') ? `<button type="button" data-game-action="edit" data-owner-key="${escape(owner.key)}"${disabled || ctx.editor ? ' disabled' : ''}>Szerkesztés</button>` : ''}${this.allowed('delete') ? `<button type="button" class="game-delete" data-game-action="delete" data-owner-key="${escape(owner.key)}"${disabled || ctx.editor ? ' disabled' : ''}>Birtoklás törlése</button>` : ''}</div></article>`).join('')}</div>` : '<p>Még nincs rögzített strukturált birtoklás.</p>'}
                ${ctx.editor ? this.ownershipForm(ctx) : ''}`;
            if (focus) ctx.host.querySelector(focus)?.focus();
        }

        handle(ctx, event) {
            if (!this.current(ctx)) return;
            const target = event.target;
            if (event.type === 'input' || event.type === 'change') {
                if (ctx.busy || ctx.pending) return;
                if (target.name === 'base_query' && event.type === 'input') {
                    ctx.query = target.value;
                    const results = ctx.host.querySelector('.game-base-results');
                    if (results) results.innerHTML = this.baseResults(ctx);
                } else if (target.name === 'is_dlc') {
                    ctx.gameDraft.is_dlc = target.checked;
                    this.render(ctx, '[name="is_dlc"]');
                } else if (ctx.editor && FIELDS.some(([field]) => field === target.name)) {
                    ctx.editor.draft[target.name] = target.value;
                    this.remember(ctx);
                }
                return;
            }
            if (event.type === 'submit') {
                const form = target.closest('[data-game-form]');
                if (!form) return;
                event.preventDefault();
                if (ctx.busy || ctx.pending || !ctx.details) return;
                if (form.dataset.gameForm === 'ownership' && ctx.editor) {
                    const payload = ownershipPayload(ctx.editor.draft, ctx.editor.original);
                    if (!Object.keys(payload).length) { ctx.editor = null; this.remember(ctx); this.render(ctx); return; }
                    const kind = ctx.editor.original ? 'update' : 'create';
                    if (!this.allowed(kind === 'create' ? 'create' : 'update')) return;
                    this.mutate(ctx, { kind, key: ctx.editor.key, payload: kind === 'create' ? { key: ctx.editor.key, ...payload } : payload });
                } else if (form.dataset.gameForm === 'details' && this.allowed('update')) {
                    this.mutate(ctx, { kind: 'game', payload: { is_dlc: ctx.gameDraft.is_dlc,
                        base_game_id: ctx.gameDraft.is_dlc ? ctx.gameDraft.base_game_id : null } });
                }
                return;
            }
            if (event.type !== 'click') return;
            const button = target.closest('[data-game-action]');
            if (!button || !ctx.host.contains(button) || button.disabled) return;
            const action = button.dataset.gameAction;
            if (action === 'reload') { if (ctx.pending) this.reconcile(ctx); else this.load(ctx); return; }
            if (action === 'reconcile') { this.reconcile(ctx); return; }
            if (ctx.busy || ctx.pending) return;
            if (action === 'view') { this.app.viewBook(Number(button.dataset.itemId)); return; }
            if (action === 'more-linked') { ctx.linkedLimit += 20; this.render(ctx); return; }
            if (!ctx.details) return;
            if (action === 'add' && this.allowed('create') && !ctx.editor) {
                try { ctx.editor = { key: newOwnershipKey(), original: null, draft: ownershipDraft() }; }
                catch (_) { ctx.error = 'Nem készíthető biztonságos rekordazonosító. Frissítsd az alkalmazást vagy használj HTTPS-kapcsolatot.'; }
                this.remember(ctx); this.render(ctx, '[name="store"]');
            } else if (action === 'edit' && this.allowed('update') && !ctx.editor) {
                const original = ctx.ownerships.find(owner => owner.key === button.dataset.ownerKey);
                if (!original) return;
                ctx.editor = { key: original.key, original, draft: ownershipDraft(original) };
                this.remember(ctx); this.render(ctx, '[name="store"]');
            } else if (action === 'cancel-editor') {
                ctx.editor = null; this.remember(ctx); this.render(ctx, '[data-game-action="add"]');
            } else if (action === 'clear-base' && this.allowed('update')) {
                ctx.gameDraft.base_game_id = null; this.render(ctx, '[name="base_query"]');
            } else if (action === 'choose-base' && this.allowed('update')) {
                const base = this.baseCandidates(ctx).find(item => item.id === Number(button.dataset.itemId));
                if (!base) return;
                ctx.gameDraft.base_game_id = base.id; ctx.query = ''; this.render(ctx, '[name="base_query"]');
            } else if (action === 'delete' && this.allowed('delete')) {
                const owner = ctx.ownerships.find(row => row.key === button.dataset.ownerKey);
                if (owner && root.confirm(`Törlöd ezt a birtoklást? ${valueText(owner.store)} · ${valueText(owner.platform)}. A játék megmarad.`)) {
                    if (this.current(ctx) && !ctx.busy) this.mutate(ctx, { kind: 'delete', key: owner.key });
                }
            }
        }

        async finish(ctx, result) {
            if (!this.current(ctx)) return;
            const kind = ctx.pending?.kind;
            const gameDraft = ctx.gameDraft;
            Object.assign(ctx, result);
            ctx.gameDraft = kind === 'game' ? { ...ctx.details } : gameDraft || { ...ctx.details };
            ctx.pending = null;
            if (kind !== 'game') ctx.editor = null;
            ctx.error = ''; ctx.notice = 'Mentve és visszaellenőrizve.';
            this.remember(ctx);
            try {
                const refreshed = await this.app.refreshGameLibrary();
                if (refreshed === false && this.current(ctx)) ctx.notice = 'Az adatok mentve és visszaellenőrizve. A lista frissítése nem sikerült; frissítsd a katalógust.';
            }
            catch (_) {
                if (this.current(ctx)) ctx.notice = 'Az adatok mentve és visszaellenőrizve. A lista frissítése nem sikerült; frissítsd a katalógust.';
            }
            if (!this.current(ctx)) return;
            this.app.showNotification?.('A játékadatok mentve és visszaellenőrizve.', 'success');
        }

        async mutate(ctx, pending) {
            if (!this.current(ctx) || ctx.busy || ctx.pending) return;
            ctx.pending = pending;
            this.remember(ctx);
            await this.send(ctx);
        }

        async send(ctx) {
            if (!this.current(ctx) || ctx.busy || !ctx.pending) return;
            const pending = ctx.pending;
            const route = `/api/items/${ctx.item.id}`;
            const path = pending.kind === 'game' ? route + '/game' : route + '/ownerships' +
                (pending.kind === 'create' ? '' : '/' + encodeURIComponent(pending.key));
            const method = pending.kind === 'create' ? 'POST' : pending.kind === 'delete' ? 'DELETE' : 'PUT';
            let mutationRejected = false;
            ctx.busy = true; ctx.error = ''; ctx.notice = '';
            this.render(ctx);
            try {
                const response = await this.client.fetch(path, { method, quiet: true, background: true,
                    ...(pending.payload ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(pending.payload) } : {}) });
                if (!this.current(ctx)) return;
                if (!response.ok) {
                    mutationRejected = response.status >= 400 && response.status < 500;
                    throw new GameAPIError(response.status);
                }
                const receipt = await response.json();
                if (!this.current(ctx)) return;
                if (pending.kind !== 'game' && receipt?.key !== pending.key) throw new Error('Invalid mutation receipt.');
                const result = await this.read(ctx);
                if (!result || !this.current(ctx)) return;
                if (!requestMatches(pending, result.details, result.ownerships)) throw new Error('Mutation readback differs.');
                await this.finish(ctx, result);
            } catch (error) {
                if (!this.current(ctx)) return;
                ctx.error = error instanceof GameAPIError ? error.message : 'A mentés eredménye bizonytalan. Ellenőrizd a szerveren rögzített adatokat az alábbi gombbal.';
                // A failed readback cannot retract an accepted write or release its stable key.
                if (mutationRejected) { ctx.pending = null; this.remember(ctx); }
            } finally {
                if (this.current(ctx)) { ctx.busy = false; this.render(ctx, ctx.pending ? '[data-game-action="reconcile"]' : ctx.editor ? '[name="store"]' : '[data-game-form="details"] button[type="submit"]'); }
            }
        }

        async reconcile(ctx) {
            if (!this.current(ctx) || ctx.busy || !ctx.pending) return;
            ctx.busy = true; ctx.error = ''; this.render(ctx);
            let retry = false;
            try {
                const result = await this.read(ctx);
                if (!result || !this.current(ctx)) return;
                if (requestMatches(ctx.pending, result.details, result.ownerships)) await this.finish(ctx, result);
                else if (ctx.pending.kind === 'create' && result.ownerships.some(row => row.key === ctx.pending.key)) {
                    ctx.error = 'A megőrzött kulcshoz eltérő adatok tartoznak. Ne indíts új birtoklást: a katalógus tulajdonosával ellenőrizd az ütközést.';
                } else { Object.assign(ctx, result); retry = true; }
            } catch (error) {
                if (this.current(ctx)) ctx.error = error instanceof GameAPIError ? error.message : 'Az ellenőrzés nem sikerült. A kérés kulcsa és adatai megmaradtak; csatlakozás után próbáld újra.';
            } finally {
                if (this.current(ctx)) { ctx.busy = false; this.render(ctx, '[data-game-action="reconcile"]'); }
            }
            if (retry && this.current(ctx)) await this.send(ctx);
        }
    }

    root.GameLibraryUI = GameLibraryUI;
    if (typeof module !== 'undefined') module.exports = { GameLibraryUI, ownershipDraft, ownershipPayload,
        newOwnershipKey, requestMatches, escape, valueText, GameAPIError };
})(typeof window !== 'undefined' ? window : globalThis);
