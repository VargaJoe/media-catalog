(function () {
    'use strict';
    const config = window.MEDIA_CATALOG_CLIENT || {};
    const client = window.catalogClient = new CatalogClient({ native: config.native });
    const android = config.native === true && config.platform === 'android';
    const profileKey = 'media-catalog.server.v1';
    const cancelledKey = 'media-catalog.manual-login.v1'; // Server only; never a credential.
    const logoutPendingKey = 'media-catalog.logout-pending.v1';
    let profileApi = null;
    let busy = false;
    let launched = false;
    let editing = null;
    let uiRevision = 0;
    let signingOut = false;
    let markerIssue = '';

    async function desktopBridge() {
        if (window.pywebview?.api) return window.pywebview.api;
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('Desktop settings are unavailable. Restart the app.')), 10000);
            window.addEventListener('pywebviewready', () => {
                clearTimeout(timer);
                resolve(window.pywebview.api);
            }, { once: true });
        });
    }

    async function start() {
        // app.js replaces a stale web shell before opening a catalog.
        if (typeof layoutManager === 'undefined' || !layoutManager.restore) return;
        if (config.native && ['windows', 'android'].includes(config.platform)) {
            try {
                const bridge = android ? AndroidCatalog.create(client) : await desktopBridge();
                await layoutManager.restore(bridge);
                await CatalogLifecycle.start(client, bridge);
            }
            catch (error) { document.getElementById('connection-message').textContent = error.message; }
            return;
        }
        await layoutManager.restore();
        const panel = document.getElementById('connection-panel');
        const form = document.getElementById('connection-form');
        const server = document.getElementById('server-url');
        const password = document.getElementById('owner-password');
        const status = document.getElementById('connection-message');
        const action = document.getElementById('connection-submit');
        const catalog = document.getElementById('app');
        const toolbar = document.getElementById('connection-toolbar');
        const badge = document.getElementById('server-label');
        const selected = document.getElementById('selected-server');
        const settingsAddress = document.getElementById('settings-server-address');
        const shellStatus = document.getElementById('shell-connection-status');
        const settingsSlot = document.getElementById('settings-connection-slot');
        const recoverySlot = document.getElementById('connection-recovery-slot');
        const retry = document.getElementById('connection-retry');
        const settings = document.getElementById('connection-settings');
        const logout = document.getElementById('connection-logout');
        const remember = document.getElementById('remember-password');
        const rememberField = document.getElementById('remember-password-field');
        const rememberAction = document.getElementById('connection-remember');
        const forget = document.getElementById('connection-forget');
        const otherLogin = document.getElementById('connection-other-login');
        const rememberedStatus = document.getElementById('remembered-login-message');
        const plugin = android ? RememberedLogin.nativePlugin() : null;
        const remembered = android ? new RememberedLogin.RememberedLoginController(client, { plugin }) : null;
        document.getElementById('server-field').hidden = !client.native;

        const manualServers = () => {
            try {
                const stored = localStorage.getItem(cancelledKey);
                if (!stored) return [];
                let servers;
                try { servers = JSON.parse(stored); }
                catch (_) { return [stored]; } // Preserve earlier single-server markers.
                if (Array.isArray(servers)) return servers.filter(value => typeof value === 'string');
                return [stored];
            } catch (_) { return []; }
        };
        const markManual = (base = client.base) => {
            if (!android || !base) return true;
            try {
                localStorage.setItem(cancelledKey, JSON.stringify([...new Set([...manualServers(), base])]));
                return true;
            } catch (_) {
                markerIssue = 'A kézi belépés beállítását nem sikerült az eszközön menteni. Az automatikus belépés jelenleg le van állítva; próbáld újra a megjegyzett jelszó törlését.';
                return false;
            }
        };
        const clearManual = base => {
            try {
                const remaining = manualServers().filter(value => value !== base);
                if (remaining.length) localStorage.setItem(cancelledKey, JSON.stringify(remaining));
                else localStorage.removeItem(cancelledKey);
            } catch (_) { markerIssue = 'A kézi belépés beállítását nem sikerült törölni. Újraindítás után szükség lehet a jelszóra.'; }
        };
        const logoutMarker = pending => {
            try {
                if (pending) localStorage.setItem(logoutPendingKey, client.base);
                else localStorage.removeItem(logoutPendingKey);
            } catch (_) {
                markerIssue = 'A kijelentkezés beállítását nem sikerült menteni. A megjegyzett jelszó törlését továbbra is megpróbáljuk.';
            }
        };
        const update = () => {
            const ready = client.state === 'ready';
            const showCatalog = ready && !editing;
            const panelFocused = panel.contains(document.activeElement);
            if (remembered?.blocked) markManual();
            status.textContent = (remembered?.issue || (editing === 'remember'
                ? 'A megjegyzéshez add meg újra az aktuális jelszót. Csak sikeres belépés után mentjük az eszköz védett tárhelyére.'
                : editing === 'settings' ? 'Válaszd ki a használni kívánt szervert. A szerverváltás törli az aktuális katalógusnézetet.' : client.message)) + (markerIssue ? ' ' + markerIssue : '');
            selected.textContent = client.base || 'Nincs kiválasztott szerver';
            settingsAddress.textContent = client.base || 'Nincs kiválasztott szerver';
            badge.textContent = ready ? `${client.info?.server_name || 'Media Catalog'} · Kapcsolódva` : 'Nincs kapcsolat';
            badge.title = client.base;
            shellStatus.title = ready ? `${client.info?.server_name || 'Media Catalog'} · ${client.base}` : 'Nincs kapcsolat';
            panel.hidden = showCatalog;
            catalog.hidden = !showCatalog;
            document.body.classList.toggle('catalog-disconnected', !showCatalog);
            document.querySelector('.navbar').hidden = !showCatalog;
            // Keep one set of credential controls. Recovery remains reachable
            // after a failed native deletion without exposing catalog settings.
            const toolbarSlot = showCatalog ? settingsSlot : recoverySlot;
            if (toolbar.parentElement !== toolbarSlot) toolbarSlot.appendChild(toolbar);
            toolbar.hidden = false;
            logout.hidden = !ready || !client.info?.auth_required;
            settings.hidden = !client.native;
            retry.hidden = ready || !client.base;
            password.closest('label').hidden = !client.info?.auth_required;
            rememberField.hidden = !android || !client.info?.auth_required;
            remember.disabled = busy || !plugin;
            rememberAction.hidden = !android || !ready || !client.info?.auth_required || remembered.remembered;
            rememberAction.disabled = busy || !plugin;
            forget.hidden = !android || !plugin || !client.base || (!remembered.remembered && !remembered.issue && !signingOut);
            forget.disabled = busy;
            otherLogin.hidden = !android || !busy || signingOut;
            rememberedStatus.hidden = !android || (!remembered.issue && !remembered.remembered);
            rememberedStatus.textContent = remembered?.issue || (remembered?.remembered ? 'A jelszó ezen az eszközön meg van jegyezve.' : '');
            action.textContent = client.state === 'authentication' || editing === 'remember' ? 'Belépés' : 'Kapcsolódás';
            action.disabled = busy || signingOut;
            retry.disabled = busy || signingOut;
            settings.disabled = (busy && !android) || signingOut;
            logout.disabled = busy;
            server.disabled = busy || editing === 'remember';
            window.CatalogShell?.setConnected(showCatalog);
            window.app?.setCatalogVisible?.(showCatalog);
            if (ready && !launched) {
                launched = true;
                window.app = new App();
                client.observeImages(document.body);
            }
            if (showCatalog && panelFocused) document.getElementById('shell-page-title').focus({ preventScroll: true });
        };
        if (remembered) remembered.onChange = update;
        client.addEventListener('statechange', update);

        const stopAutomatic = (message) => {
            uiRevision++;
            busy = false;
            password.value = '';
            remember.checked = false;
            remembered.cancel(message);
            markManual();
        };
        const connect = async (usePassword, options = {}) => {
            if (busy) return;
            const revision = ++uiRevision;
            let secret = usePassword ? password.value : '';
            const savePassword = android && remember.checked && Boolean(secret);
            password.value = '';
            busy = true;
            update();
            try {
                if (client.native) {
                    const next = CatalogClient.normalizeServer(server.value);
                    if (next !== client.base) {
                        if (android) {
                            remembered.cancel('Válaszd ki a használni kívánt szervert.');
                            remembered.remembered = false;
                            if (!markManual(next)) throw new Error(markerIssue);
                        }
                        if (launched) {
                            if (profileApi) await profileApi.save_profile({ server_url: next });
                            else localStorage.setItem(profileKey, next);
                            if (revision !== uiRevision) return;
                            await client.logout().catch(() => {});
                            if (revision === uiRevision) location.reload();
                            return;
                        }
                        client.setServer(next);
                    }
                    if (profileApi) await profileApi.save_profile({ server_url: next });
                    else localStorage.setItem(profileKey, next);
                    if (revision !== uiRevision) return;
                }
                const wasLaunched = launched;
                const success = remembered
                    ? await remembered.connect(secret, savePassword, options)
                    : await client.connect(secret);
                secret = '';
                if (revision !== uiRevision) return;
                if (success) {
                    editing = null;
                    if (android && !remembered.blocked) clearManual(client.base);
                    remember.checked = false;
                    if (wasLaunched && window.app && !document.querySelector('#edit-item-form, #book-form-container .cover-manager')) window.app.handleRouteChange();
                }
            } catch (error) {
                if (revision === uiRevision) client.setState('configuration', error.message || 'Unable to save the server address.');
            } finally {
                secret = '';
                if (revision === uiRevision) {
                    busy = false;
                    password.value = '';
                    update();
                    if (client.state === 'authentication') password.focus();
                }
            }
        };
        form.addEventListener('submit', event => { event.preventDefault(); connect(true); });
        retry.addEventListener('click', () => connect(false));
        otherLogin.addEventListener('click', () => {
            editing = null;
            stopAutomatic('Add meg a jelszót a másik belépéshez.');
            update();
            password.focus();
        });
        settings.addEventListener('click', () => {
            if (android) stopAutomatic('Válaszd ki a használni kívánt szervert.');
            editing = 'settings';
            update();
            server.focus();
        });
        rememberAction.addEventListener('click', () => {
            editing = 'remember';
            remember.checked = true;
            update();
            password.focus();
        });

        const signOut = async () => {
            if (busy) return;
            const revision = ++uiRevision;
            busy = true;
            signingOut = android;
            if (android) {
                markManual();
                logoutMarker(true);
                if (!await remembered.forget()) {
                    const info = client.info;
                    // Keep the live bearer until the revoke attempt, even when
                    // device deletion fails. logout always clears it afterward.
                    let revoked = true;
                    try { await client.logout(); } catch (_) { revoked = false; }
                    client.info = info;
                    if (!revoked) remembered.issue += ' A szerveroldali kijelentkezést sem sikerült megerősíteni.';
                    client.setState('authentication', remembered.issue);
                    busy = false;
                    update();
                    return;
                }
                if (revision !== uiRevision) return;
                logoutMarker(false);
            }
            update();
            try {
                await client.logout();
                if (revision === uiRevision) location.reload();
            } catch (_) {
                if (client.native) {
                    if (revision === uiRevision) location.reload();
                } else {
                    busy = false;
                    client.setState('unavailable', 'Sign-out could not be confirmed because the server is unavailable. Close this window, or reconnect and sign out again.');
                    update();
                }
            }
        };
        logout.addEventListener('click', signOut);
        forget.addEventListener('click', async () => {
            if (signingOut) { await signOut(); return; }
            if (busy) return;
            busy = true;
            markManual();
            await remembered.forget();
            busy = false;
            remember.checked = false;
            update();
        });
        window.addEventListener('offline', () => {
            if (client.mode !== 'local') client.setState('unavailable', 'This device is offline. Reconnect to the network, then retry.');
        });
        let lastResume = 0;
        const resume = () => {
            if (!android || document.hidden || busy || editing || signingOut ||
                !['unavailable', 'authentication'].includes(client.state) || !client.base) return;
            const now = Date.now();
            if (now - lastResume < 1500) return;
            lastResume = now;
            connect(false);
        };
        window.addEventListener('online', resume);
        window.addEventListener('focus', resume);
        window.addEventListener('media-catalog-resume', resume);
        document.addEventListener('visibilitychange', resume);
        update();
        try {
            if (config.platform === 'windows') profileApi = await desktopBridge();
            if (client.native) {
                const saved = profileApi ? (await profileApi.load_profile())?.server_url : localStorage.getItem(profileKey);
                if (!saved) return;
                server.value = saved;
                client.setServer(saved);
                if (android) {
                    remembered.blocked = manualServers().includes(client.base);
                    signingOut = localStorage.getItem(logoutPendingKey) === client.base;
                    if (signingOut) remembered.issue = 'A kijelentkezéshez töröld a megjegyzett jelszót. Az előző törlés nem sikerült; az automatikus belépés le van állítva.';
                }
            }
            if (signingOut) {
                await client.connect('');
                update();
            } else await connect(false);
        } catch (error) {
            client.setState('configuration', error.message || 'Unable to load connection settings.');
        }
    }
    document.addEventListener('DOMContentLoaded', start);
})();
