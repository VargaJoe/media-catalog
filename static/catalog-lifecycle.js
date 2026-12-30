/* Lifecycle adapter around the complete App; credentials stay in platform-protected storage. */
(function (root) {
    'use strict';
    root.catalogCanLeave = () => {
        const form = document.querySelector('#book-form-container.active form, #person-form-container form');
        const manager = root.app?.coverManager;
        if (manager?.busy || form?.dataset.saving) return false;
        if (manager?.pending) return root.confirm('A képművelet ellenőrzése nem fejeződött be. Kilépéskor az újrapróbálás és a nem mentett módosítások elvesznek. Folytatod?');
        const pending = root.app?.importInProgress || root.app?.clz?.busy || root.app?.photoIntake?.active;
        return !(form || pending) || root.confirm('Elveted a megnyitott szerkesztést / megszakítod a műveletet? A már elküldött mentés eredményét újranyitás után ellenőrizd.');
    };

    async function start(client, bridge) {
        const $ = id => document.getElementById(id);
        let session = null, active = null, busy = false, launched = false;
        let operationRevision = 0, editingRemember = false, signingOut = false, markerIssue = '';
        let nativeSelectionBusy = false;
        let preferenceRevision = 0, preferenceSaves = Promise.resolve();
        let storageIssue = '';
        const android = bridge.android === true;
        // Windows WebView origins and private storage change on each launch.
        // Hydrate bounded native recovery metadata before constructing App.
        await root.CatalogIdentity.configureStorage(bridge);
        const securePlugin = RememberedLogin.nativePlugin(undefined, undefined, bridge);
        const remembered = android || securePlugin ? new RememberedLogin.RememberedLoginController(client,
            { plugin: securePlugin }) : null;
        const manualKey = 'media-catalog.manual-login.v1', pendingKey = 'media-catalog.logout-pending.v1';
        const manualServers = () => {
            try {
                const text = localStorage.getItem(manualKey);
                if (!text) return [];
                try { const value = JSON.parse(text); return Array.isArray(value) ? value.filter(x => typeof x === 'string') : [text]; }
                catch (_) { return [text]; }
            } catch (_) { return []; }
        };
        const markManual = (blocked = true) => {
            if (!remembered || !active || active.mode !== 'remote') return;
            try {
                const servers = manualServers().filter(x => x !== active.url);
                if (blocked) servers.push(active.url);
                if (servers.length) localStorage.setItem(manualKey, JSON.stringify(servers));
                else localStorage.removeItem(manualKey);
            } catch (_) { markerIssue = 'A kézi belépés beállítását nem sikerült menteni. Töröld a megjegyzett jelszót, mielőtt kilépsz.'; }
        };
        const logoutMarker = pending => {
            try {
                if (pending) localStorage.setItem(pendingKey, active.url);
                else localStorage.removeItem(pendingKey);
            } catch (_) { markerIssue = 'A kijelentkezés állapotát nem sikerült menteni; ellenőrizd a megjegyzett jelszó törlését.'; }
        };
        const panel = $('connection-panel'), toolbar = $('connection-toolbar');
        const launcher = $('catalog-launcher');
        launcher.hidden = false;
        $('catalog-exit').hidden = false;
        $('catalog-resume-field').hidden = false;
        $('catalog-close').hidden = true;
        $('connection-settings').hidden = true;
        $('server-field').hidden = false;
        document.querySelector('.connection-help').textContent = android
            ? 'Helyi katalógushoz nincs szükség internetre. Az új katalógus az alkalmazás tartós tárhelyén készül; meglévőhöz a library.db és media fájlokat tartalmazó mappát válaszd. A külső könyvkeresők hálózatot igényelnek.'
            : 'Helyi katalógushoz nincs szükség internetre. A külső könyvkeresők hálózati kapcsolatot igényelnek. Új katalógushoz válassz egy üres mappát; megnyitáskor a library.db fájlt válaszd.';
        const name = item => item.mode === 'local' ? item.path : item.url;

        function update() {
            const ready = client.state === 'ready';
            panel.hidden = ready;
            $('app').hidden = !ready;
            document.querySelector('.navbar').hidden = !ready;
            document.body.classList.toggle('catalog-disconnected', !ready);
            root.CatalogShell?.setConnected(ready);
            root.app?.setCatalogVisible?.(ready);
            launcher.hidden = Boolean(active);
            $('connection-form').hidden = active?.mode === 'local';
            $('server-field').hidden = active?.mode === 'local';
            $('owner-password').closest('label').hidden = !client.info?.auth_required;
            $('connection-message').textContent = (remembered?.issue || client.message) + (markerIssue ? ' ' + markerIssue : '');
            $('catalog-storage-notice').hidden = !active || !storageIssue;
            $('catalog-storage-notice').textContent = storageIssue;
            $('selected-server').textContent = active ? name(active) : 'Nincs nyitott katalógus';
            $('settings-server-address').textContent = active ? name(active) : '';
            $('server-label').textContent = active?.mode === 'local' ? 'Helyi katalógus' : client.info?.server_name || 'Távoli katalógus';
            $('shell-connection-status').title = active?.mode === 'local' ? `Helyi · ${name(active)}` : client.base;
            $('catalog-close').hidden = !active || !ready;
            $('connection-logout').hidden = !ready || active?.mode !== 'remote' || !client.info?.auth_required;
            const remoteAuth = Boolean(remembered) && active?.mode === 'remote' && client.info?.auth_required;
            $('remember-password-field').hidden = !remoteAuth;
            $('remember-password').disabled = busy || !remembered?.plugin;
            $('connection-remember').hidden = !remoteAuth || !ready || remembered?.remembered;
            $('connection-remember').disabled = busy || !remembered?.plugin;
            $('connection-forget').hidden = !remoteAuth || !remembered?.plugin || (!remembered.remembered && !remembered.issue && !signingOut);
            $('connection-forget').disabled = busy;
            $('connection-other-login').hidden = !remoteAuth || !busy || signingOut;
            $('remembered-login-message').hidden = !remoteAuth || (!remembered.issue && !remembered.remembered);
            $('remembered-login-message').textContent = remembered?.issue || (remembered?.remembered ? 'A jelszó ezen az eszközön meg van jegyezve.' : '');
            $('connection-retry').hidden = !active || ready;
            $('connection-submit').textContent = client.state === 'authentication' ? 'Belépés' : 'Távoli csatlakozás';
            const slot = ready ? $('settings-connection-slot') : $('connection-recovery-slot');
            if (toolbar.parentElement !== slot) slot.appendChild(toolbar);
            toolbar.hidden = false;
            $('catalog-resume').checked = Boolean(session?.resume_on_start);
            for (const id of ['catalog-new', 'catalog-open', 'catalog-close', 'catalog-exit', 'catalog-resume', 'connection-submit', 'connection-retry', 'connection-logout', 'server-url']) $(id).disabled = busy;
            $('connection-submit').disabled = busy || signingOut;
            $('connection-retry').disabled = busy || signingOut;
            $('server-url').disabled = busy || signingOut || editingRemember;
            launcher.querySelectorAll('button').forEach(button => button.disabled = busy);
            if (ready && !launched) {
                launched = true;
                history.replaceState(null, '', '#' + (active?.page || 'home'));
                root.app = new App();
                client.observeImages(document.body);
            }
            root.CatalogEntry?.update({ native: true, android, ready, active, busy, clientState: client.state,
                rememberedIssue: remembered?.issue || '', signingOut, session, cancelBlocked: nativeSelectionBusy });
        }

        async function operation(work) {
            if (busy) return;
            const revision = ++operationRevision;
            busy = true;
            update();
            try { await work(revision); }
            catch (error) { if (revision === operationRevision) client.setState('configuration', error.message || String(error)); }
            finally { if (revision === operationRevision) { busy = false; update(); } }
        }

        async function connect(password = '') {
            if (remembered && active?.mode === 'remote') {
                const success = await remembered.connect(password, $('remember-password').checked && Boolean(password), { allowSaved: !signingOut });
                if (success) { markManual(false); editingRemember = false; $('remember-password').checked = false; }
                return success;
            }
            return client.connect(password);
        }

        function configureRemoteAuth() {
            if (!remembered) return;
            remembered.blocked = manualServers().includes(active.url);
            signingOut = localStorage.getItem(pendingKey) === active.url;
            if (signingOut) remembered.issue = 'A kijelentkezéshez töröld a megjegyzett jelszót. Az automatikus belépés le van állítva.';
        }

        async function reconnect() {
            if (android && active?.mode === 'local' && bridge.recover_catalog && client.state === 'unavailable') {
                await apply(await bridge.recover_catalog(), true);
            } else if (active) await connect();
            if (client.state === 'ready' && launched && root.app && !document.querySelector('#edit-item-form, #book-form-container .cover-manager')) root.app.handleRouteChange();
        }

        async function apply(value, recovering = false) {
            session = value;
            const display = value.preferences;
            if (display) {
                if (!layoutManager.getAvailableLayouts()[display.layout] || layoutManager.getAvailableLayouts()[display.layout].format === 2) display.layout = 'dense-v1';
                localStorage.setItem('libraryLayout', display.layout);
                localStorage.setItem('catalogAppearance', display.appearance);
                $('appearance-selector').value = display.appearance;
                if (display.appearance === 'system') delete document.body.dataset.theme;
                else document.body.dataset.theme = display.appearance;
            }
            active = value.active;
            if (value.sync) storageIssue = value.sync.synced === false ? value.sync.message || 'A helyi katalógus megmaradt; a kiválasztott mappa frissítése még nem igazolt.' : '';
            renderHistory();
            if (!active) {
                client.clear();
                client.base = '';
                let notice = '';
                try { notice = sessionStorage.getItem('media-catalog.close-notice.v1') || ''; sessionStorage.removeItem('media-catalog.close-notice.v1'); } catch (_) { }
                client.setState('disconnected', value.error || notice || 'Hozz létre vagy nyiss meg helyi katalógust, vagy csatlakozz egy távolihoz.');
                return;
            }
            if (active.mode === 'local') {
                client.setLocalConnection(value.connection, recovering);
            } else {
                client.setServer(active.url);
                $('server-url').value = active.url;
                configureRemoteAuth();
            }
            await connect();
        }

        function renderHistory() {
            const list = $('catalog-history');
            list.replaceChildren();
            for (const item of session?.history || []) {
                const button = document.createElement('button');
                button.type = 'button'; button.className = 'btn btn-secondary';
                const title = document.createElement('strong'), detail = document.createElement('small');
                title.textContent = item.name || (item.mode === 'local' ? String(item.path || '').split(/[\\/]/).filter(Boolean).pop() || 'Katalógus' : new URL(item.url).hostname);
                detail.textContent = item.mode === 'local' ? (android ? 'Ezen az eszközön' : item.path) : 'Távoli katalógus';
                button.append(title, detail);
                button.addEventListener('click', () => operation(async () => apply(await bridge.open_catalog(item))));
                list.appendChild(button);
            }
        }

        async function close() {
            if (!root.catalogCanLeave()) return;
            await ordering?.flush();
            // Abort reads, uploads, image jobs and authentication before stopping
            // the process. A reload discards all App controllers and late callbacks.
            client.clear();
            const result = await bridge.close_catalog();
            if (result?.sync?.synced === false) {
                try { sessionStorage.setItem('media-catalog.close-notice.v1', result.sync.message || 'A helyi katalógus megmaradt, a kiválasztott mappába mentés függőben van.'); } catch (_) { }
            }
            location.reload();
        }

        // Named creation is owned by the entry form, opening retains the native picker.
        $('catalog-open').addEventListener('click', () => operation(async () => {
            const result = await bridge.choose_catalog(false);
            if (result) await apply(result);
        }));
        $('catalog-close').addEventListener('click', () => operation(close));
        $('catalog-exit').addEventListener('click', () => operation(async () => {
            await ordering?.flush();
            if (!android || root.catalogCanLeave()) await bridge.exit_app();
        }));
        $('catalog-resume').addEventListener('change', event => {
            const enabled = event.target.checked;
            const previous = session.resume_on_start;
            session.resume_on_start = enabled;
            operation(async () => {
                try {
                    const saved = await bridge.set_catalog_resume(enabled);
                    // This response is a snapshot from the native save. Appearance
                    // may have changed while it was pending; retain those edits.
                    session.resume_on_start = saved.resume_on_start;
                }
                catch (error) { session.resume_on_start = previous; throw error; }
            });
        });
        $('connection-form').addEventListener('submit', event => {
            event.preventDefault();
            const password = $('owner-password').value;
            $('owner-password').value = '';
            operation(async revision => {
                const current = () => revision === operationRevision;
                const url = CatalogClient.normalizeServer($('server-url').value);
                if (active && (active.mode !== 'remote' || active.url !== url)) {
                    if (!root.catalogCanLeave()) return;
                    nativeSelectionBusy = true; update();
                    try {
                        await ordering?.flush();
                        client.clear();
                        await bridge.close_catalog();
                        if (!current()) return;
                        await bridge.open_catalog({ mode: 'remote', url });
                        if (!current()) return;
                        location.reload();
                    } finally { nativeSelectionBusy = false; if (current()) update(); }
                    return;
                }
                if (!active) {
                    nativeSelectionBusy = true; update();
                    try {
                        const selected = await bridge.open_catalog({ mode: 'remote', url });
                        if (!current()) return;
                        session = selected;
                        active = session.active;
                        client.setServer(url);
                        configureRemoteAuth();
                    } finally { nativeSelectionBusy = false; if (current()) update(); }
                }
                if (!current()) return;
                await connect(password);
            });
        });
        $('connection-retry').addEventListener('click', () => operation(async () => {
            await reconnect();
        }));
        const signOut = () => operation(async () => {
            if (!root.catalogCanLeave()) return;
            await ordering?.flush();
            if (remembered) {
                signingOut = true; markManual(); logoutMarker(true);
                if (!await remembered.forget()) {
                    const info = client.info;
                    try { await client.logout(); }
                    catch (_) { remembered.issue += ' A szerveroldali kijelentkezést sem sikerült megerősíteni.'; }
                    client.info = info;
                    client.setState('authentication', remembered.issue);
                    return;
                }
                logoutMarker(false);
            }
            try { await client.logout(); }
            finally { await bridge.close_catalog(); location.reload(); }
        });
        $('connection-logout').addEventListener('click', signOut);
        $('connection-forget').addEventListener('click', () => {
            if (signingOut) { signOut(); return; }
            operation(async () => { markManual(); await remembered.forget(); $('remember-password').checked = false; });
        });
        $('connection-remember').addEventListener('click', () => {
            if (busy) return;
            editingRemember = true; $('remember-password').checked = true;
            client.setState('authentication', 'A megjegyzéshez add meg újra az aktuális jelszót.');
            update(); $('owner-password').focus();
        });
        $('connection-other-login').addEventListener('click', () => {
            if (!remembered || signingOut) return;
            operationRevision++; busy = false; markManual();
            remembered.cancel('Add meg a jelszót a másik belépéshez.');
            $('owner-password').value = ''; $('remember-password').checked = false;
            update(); $('owner-password').focus();
        });
        root.addEventListener('offline', () => {
            if (active?.mode === 'remote') client.setState('unavailable', 'Az eszköz offline. A távoli katalógushoz állítsd helyre a hálózati kapcsolatot.');
        });
        client.addEventListener('statechange', update);
        if (remembered) remembered.onChange = () => { if (remembered.blocked) markManual(); update(); };
        root.addEventListener('catalog-sync-status', event => { storageIssue = event.detail; update(); });
        let lastResume = 0;
        const resume = () => {
            if (!active || document.hidden || busy || editingRemember || signingOut ||
                !['unavailable', 'authentication'].includes(client.state) || Date.now() - lastResume < 1500) return;
            lastResume = Date.now(); operation(reconnect);
        };
        for (const event of ['online', 'focus', 'media-catalog-resume']) root.addEventListener(event, resume);
        document.addEventListener('visibilitychange', resume);
        const saveDisplay = () => {
            if (!session) return;
            const layout = layoutManager.active?.format === 2
                ? localStorage.getItem('libraryLayout') || 'dense-v1' : layoutManager.getCurrentLayout();
            const value = { layout, appearance: $('appearance-selector').value };
            session.preferences = value;
            const revision = ++preferenceRevision;
            preferenceSaves = preferenceSaves.then(async () => {
                // Preserve native write order, coalescing edits which have not
                // started yet. Only the latest choice may report its outcome.
                if (revision !== preferenceRevision) return;
                try {
                    await bridge.save_catalog_preferences(value);
                    if (revision === preferenceRevision) {
                        $('settings-feedback').textContent = '';
                        $('settings-feedback').hidden = true;
                    }
                } catch (_) {
                    if (revision === preferenceRevision) {
                        $('settings-feedback').textContent = 'A megjelenési beállításokat nem sikerült menteni. Próbáld újra.';
                        $('settings-feedback').hidden = false;
                    }
                }
            });
        };
        root.addEventListener('catalog-layout-change', saveDisplay);
        $('appearance-selector').addEventListener('change', saveDisplay);
        let orderWrites = Promise.resolve();
        const ordering = !android && bridge.save_catalog_order ? {
            read: () => session?.order,
            flush: () => orderWrites,
            save(value) {
                const current = session;
                const key = current.order_key;
                const write = orderWrites.then(async () => {
                    await bridge.save_catalog_order(key, value);
                    current.order = value;
                });
                orderWrites = write.catch(() => {});
                return write;
            }
        } : null;
        root.catalogLifecycle = { close: () => operation(close), bridge, ordering };
        const cancel = async () => {
            if (nativeSelectionBusy || (busy && !active)) return;
            if (!root.catalogCanLeave()) return;
            operationRevision++; busy = false;
            await ordering?.flush();
            remembered?.cancel('');
            client.clear();
            if (active) {
                busy = true; update();
                try { await bridge.close_catalog(); location.reload(); }
                catch (_) { busy = false; client.setState('configuration', 'A kiválasztás lezárása nem sikerült. Próbáld újra.'); update(); }
            } else root.CatalogEntry?.showHome();
        };
        root.CatalogEntry?.bind({ bridge, client, operation, apply, cancel });
        // The page observer saves only accepted navigation, never forms or credentials.
        const pageObserver = new MutationObserver(() => {
            if (active && client.state === 'ready') bridge.save_catalog_page(document.body.dataset.catalogPage).catch(() => {
                $('server-label').textContent = 'A munkakörnyezetet nem sikerült menteni.';
            });
        });
        pageObserver.observe(document.body, { attributes: true, attributeFilter: ['data-catalog-page'] });
        await operation(async () => apply(await bridge.load_catalog_session()));
    }
    root.CatalogLifecycle = { start };
})(window);
