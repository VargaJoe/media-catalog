/* Launch and settings presentation. Catalog lifecycle owns sessions and authentication. */
(function (root) {
    'use strict';
    const config = root.MEDIA_CATALOG_CLIENT || {};
    const narrow = root.matchMedia('(max-width: 720px)');
    const state = { native: config.native === true, android: config.platform === 'android', ready: false,
        active: null, busy: false, cancelBlocked: false, clientState: 'disconnected', rememberedIssue: '', signingOut: false, session: null };
    let binding = null, initialized = false, screen = 'home', category = null;
    let parentFolder = '', folderRevision = 0, mutating = false;
    const $ = id => document.getElementById(id);
    const manager = () => typeof layoutManager === 'undefined' ? null : layoutManager;

    function setFolder(path) {
        if (typeof path !== 'string') return;
        parentFolder = path;
        $('catalog-parent').value = path;
        $('catalog-default-folder').value = path;
    }

    function folderMessage(message = '') {
        $('catalog-folder-message').textContent = message;
        $('catalog-folder-message').hidden = !message;
    }

    async function loadFolder() {
        if (!binding?.bridge.get_catalog_folder || state.android) return;
        const revision = ++folderRevision;
        try {
            const result = await binding.bridge.get_catalog_folder();
            if (revision === folderRevision) setFolder(result?.path);
        } catch (error) {
            if (revision === folderRevision) folderMessage(error.message || 'Az alapmappát nem sikerült beolvasni.');
        }
    }

    function syncStatus() {
        const message = $('connection-message');
        const text = message.textContent.trim();
        // Disconnected also carries failed resume/open results and close warnings.
        // Only these exact idle prompts are neutral; unknown messages stay visible.
        const idle = ['Indítás…', 'Choose a server to connect.', 'Disconnected.',
            'Hozz létre vagy nyiss meg helyi katalógust, vagy csatlakozz egy távolihoz.'].includes(text);
        message.hidden = state.ready || !text || (idle && !state.rememberedIssue && !state.signingOut);
    }

    function historyIcon(remote) {
        const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        svg.setAttribute('viewBox', '0 0 24 24');
        svg.setAttribute('aria-hidden', 'true');
        const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
        path.setAttribute('d', remote ? 'M7 18h11a4 4 0 0 0 .5-8 6.5 6.5 0 0 0-12-2A5 5 0 0 0 7 18Z' :
            'M4 4h5v16H4ZM12 4h3v16h-3M18 5l3 14');
        svg.appendChild(path);
        return svg;
    }

    function decorateHistory() {
        const buttons = $('catalog-history').querySelectorAll('button');
        $('catalog-history-empty').hidden = buttons.length > 0;
        buttons.forEach((button, index) => {
            if (button.dataset.entryRecent || !state.session?.history?.[index]) return;
            const item = state.session.history[index], remote = item.mode === 'remote';
            const address = String(remote ? item.url || '' : item.path || '');
            let name = item.name || address;
            if (!item.name && !remote) name = address.replace(/[\\/]library\.db$/i, '').split(/[\\/]/).filter(Boolean).pop() || address;
            if (!item.name && remote) {
                try { name = new URL(address).host; } catch (_) { /* Keep the original address readable. */ }
            }
            const icon = document.createElement('span'); icon.className = 'entry-file-icon'; icon.appendChild(historyIcon(remote));
            const content = document.createElement('span'); content.className = 'entry-recent-content';
            const title = document.createElement('strong'); title.textContent = name;
            const detail = document.createElement('small'); detail.textContent = `${remote ? 'Távoli katalógus' : 'Helyi katalógus'} · ${address}`;
            content.append(title, detail);
            const arrow = document.createElement('span'); arrow.className = 'entry-arrow'; arrow.textContent = '›'; arrow.setAttribute('aria-hidden', 'true');
            button.replaceChildren(icon, content, arrow);
            button.classList.add('entry-recent'); button.dataset.entryRecent = 'true';
        });
    }

    function renderCategories() {
        const selected = category || (narrow.matches ? null : 'general');
        $('settings-panel').classList.toggle('settings-category-open', Boolean(selected));
        $('settings-categories').querySelectorAll('[data-settings-category]').forEach(button => {
            if (button.dataset.settingsCategory === selected) button.setAttribute('aria-current', 'page');
            else button.removeAttribute('aria-current');
        });
        document.querySelectorAll('[data-settings-pane]').forEach(pane => { pane.hidden = pane.dataset.settingsPane !== selected; });
    }

    function render() {
        if (!initialized) return;
        if (state.ready) screen = 'home';
        else if (state.active && screen !== 'settings') screen = state.active.mode === 'remote' ? 'remote' : 'opening';
        else if (!state.native && screen !== 'settings') screen = 'remote';
        const settingsOpen = !state.ready && screen === 'settings';
        const formOpen = screen !== 'home' && screen !== 'settings';
        $('entry-header').hidden = state.ready;
        $('entry-footer').hidden = state.ready;
        $('connection-panel').hidden = state.ready || settingsOpen;
        if (!state.ready) $('settings-panel').hidden = !settingsOpen;
        document.body.classList.toggle('catalog-entry-settings', settingsOpen);
        $('entry-home').hidden = !state.native || screen !== 'home';
        $('catalog-launcher').hidden = !state.native || screen !== 'home';
        $('entry-flow').hidden = !formOpen;
        $('catalog-create-form').hidden = screen !== 'new';
        $('connection-form').hidden = screen !== 'remote';
        $('server-field').hidden = screen !== 'remote' || !state.native;
        $('selected-server').hidden = !state.active || screen === 'new';
        $('entry-retry-actions').hidden = (!state.active && state.native) || state.ready;
        const help = document.querySelector('.connection-help');
        help.hidden = screen !== 'remote';
        help.textContent = 'A távoli katalógus megtekintéséhez és módosításához kapcsolat szükséges.';
        const title = screen === 'new' ? 'Új helyi katalógus' : screen === 'opening' ? 'Katalógus megnyitása' :
            state.clientState === 'authentication' ? 'Belépés a katalógusba' : 'Távoli katalógus';
        $('entry-flow-title').textContent = title;
        $('entry-flow-description').textContent = screen === 'new' ? 'Adj nevet a gyűjteményednek.' :
            screen === 'opening' ? 'A helyi gyűjtemény megnyitása folyamatban van.' :
            state.clientState === 'authentication' ? 'Add meg a katalógus jelszavát.' :
            state.native ? 'Add meg a katalógust futtató szerver címét.' : 'Kapcsolódás a katalógushoz.';
        $('entry-cancel').hidden = !state.native;
        // A remote login may be cancelled while its network request is pending.
        const cannotCancel = state.cancelBlocked || mutating || (state.busy && (!state.active || state.active.mode !== 'remote'));
        $('entry-cancel').disabled = cannotCancel;
        $('catalog-create-cancel').disabled = cannotCancel;
        for (const id of ['catalog-name', 'catalog-create-submit', 'catalog-parent-change', 'catalog-default-folder-change']) $(id).disabled = state.busy || mutating || !binding;
        for (const id of ['catalog-new', 'catalog-open', 'entry-remote']) $(id).disabled = state.busy || !binding;
        const folders = state.native && !state.android && Boolean(binding?.bridge.get_catalog_folder && binding?.bridge.choose_catalog_folder);
        $('catalog-parent-field').hidden = !folders;
        $('catalog-default-folder-field').hidden = !folders;
        $('catalog-create-storage').hidden = !state.android;
        $('catalog-resume-field').hidden = !state.native;
        $('catalog-resume-help').hidden = !state.native;
        $('catalog-resume').disabled = state.busy || !binding;
        $('settings-general-empty').hidden = state.native;
        $('settings-back-label').textContent = state.ready ? 'Vissza a katalógushoz' : 'Katalógusok';
        $('settings-catalog-empty').hidden = state.ready;
        $('settings-catalog-empty').querySelector('p').textContent = state.active ? 'A kiválasztott katalógus még nincs megnyitva.' : 'Nincs megnyitott katalógus.';
        const toolbar = $('connection-toolbar');
        const client = binding?.client || root.catalogClient;
        toolbar.querySelector('h4').hidden = !client?.info?.auth_required || state.active?.mode === 'local';
        const recovery = Boolean(state.rememberedIssue || state.signingOut);
        toolbar.hidden = !state.ready && !recovery;
        // Actual credential recovery also stays available inside pre-login Settings.
        const slot = settingsOpen && recovery ? $('settings-connection-slot') :
            state.ready ? $('settings-connection-slot') : $('connection-recovery-slot');
        if (toolbar.parentElement !== slot) slot.appendChild(toolbar);
        if (state.native) $('catalog-close').hidden = !state.ready;
        decorateHistory(); renderCategories(); syncStatus();
    }

    function showHome() {
        init();
        screen = state.native ? 'home' : 'remote';
        category = null;
        $('owner-password').value = '';
        render();
        $(state.native ? 'connection-title' : 'entry-flow-title').focus({ preventScroll: true });
    }

    function cancelFlow() {
        if (state.cancelBlocked || mutating || (state.busy && (!state.active || state.active.mode !== 'remote'))) return false;
        if (state.active && binding?.cancel) { binding.cancel(); return true; }
        showHome(); return true;
    }

    function openSettings() {
        init();
        category = null;
        if (state.ready && root.app) { root.app.render('settings'); return; }
        screen = 'settings'; render();
        $('settings-title').focus({ preventScroll: true });
    }

    function handleBack() {
        if (state.ready) return false;
        if (state.cancelBlocked) return true;
        if (screen === 'settings' && narrow.matches && category) {
            category = null; renderCategories(); $('settings-category-general').focus({ preventScroll: true }); return true;
        }
        if (screen === 'settings' && !state.active) { showHome(); return true; }
        if (screen === 'settings' || screen === 'new' || screen === 'opening' || (screen === 'remote' && state.native)) return cancelFlow();
        return false;
    }

    async function chooseFolder() {
        if (!binding?.bridge.choose_catalog_folder || state.busy) return;
        mutating = true; render();
        try {
            await binding.operation(async () => {
                const revision = ++folderRevision;
                try {
                    const result = await binding.bridge.choose_catalog_folder();
                    if (revision === folderRevision && result) { setFolder(result.path); folderMessage(); }
                } catch (error) { folderMessage(error.message || 'Az alapmappát nem sikerült módosítani.'); throw error; }
            });
        } finally { mutating = false; render(); }
    }

    function init() {
        if (initialized) return;
        initialized = true;
        manager()?.init(); manager()?.updateLayoutDropdown();
        $('entry-settings').addEventListener('click', openSettings);
        $('catalog-new').addEventListener('click', () => {
            if (!binding || state.busy) return;
            screen = 'new'; render(); loadFolder(); $('catalog-name').focus({ preventScroll: true });
        });
        $('entry-remote').addEventListener('click', () => {
            if (!binding || state.busy) return;
            screen = 'remote'; render(); $('server-url').focus({ preventScroll: true });
        });
        $('entry-cancel').addEventListener('click', cancelFlow);
        $('catalog-create-cancel').addEventListener('click', cancelFlow);
        $('settings-back').addEventListener('click', () => { if (!state.ready) handleBack(); });
        $('settings-home').addEventListener('click', cancelFlow);
        $('settings-categories-back').addEventListener('click', () => {
            const previous = category || 'general'; category = null; renderCategories();
            $(`settings-category-${previous}`).focus({ preventScroll: true });
        });
        $('settings-categories').addEventListener('click', event => {
            const button = event.target.closest('[data-settings-category]');
            if (!button) return;
            category = button.dataset.settingsCategory; renderCategories();
            $(`settings-pane-${category}`).querySelector('h3').focus({ preventScroll: true });
        });
        $('catalog-parent-change').addEventListener('click', chooseFolder);
        $('catalog-default-folder-change').addEventListener('click', chooseFolder);
        $('catalog-create-form').addEventListener('submit', async event => {
            event.preventDefault();
            if (!binding || state.busy || mutating) return;
            const name = $('catalog-name').value.trim();
            if (!name) { $('catalog-name').focus(); return; }
            mutating = true; render();
            try {
                await binding.operation(async () => {
                    const bridge = binding.bridge;
                    const result = bridge.create_named_catalog ? (state.android
                        ? await bridge.create_named_catalog(name)
                        : await bridge.create_named_catalog(name, parentFolder || undefined)) : await bridge.choose_catalog(true);
                    if (result) await binding.apply(result);
                });
            } finally { mutating = false; render(); }
        });
        narrow.addEventListener('change', renderCategories);
        document.addEventListener('keydown', event => {
            if (!state.ready && event.key === 'Escape' && handleBack()) { event.preventDefault(); event.stopImmediatePropagation(); }
        });
        new MutationObserver(syncStatus).observe($('connection-message'), { childList: true, characterData: true, subtree: true });
        // The fixed server web client keeps its existing connection controller.
        root.catalogClient?.addEventListener('statechange', () => queueMicrotask(() => {
            if (binding) return;
            state.clientState = root.catalogClient.state;
            state.ready = root.catalogClient.state === 'ready' && !document.body.classList.contains('catalog-disconnected');
            render();
        }));
        render();
    }

    function bind(value) {
        init(); binding = value; state.native = true; state.android = value.bridge.android === true;
        render(); loadFolder();
    }

    function update(value) {
        init(); Object.assign(state, value);
        const display = state.session?.preferences;
        if (!manager()?.library?.selected && display?.layout && manager()?.getAvailableLayouts()[display.layout] && manager().getCurrentLayout() !== display.layout) {
            manager().loadLayout(display.layout); manager().updateLayoutDropdown();
        }
        render();
    }

    root.CatalogEntry = { bind, update, showHome, openSettings, handleBack };
    document.addEventListener('DOMContentLoaded', init);
})(window);
