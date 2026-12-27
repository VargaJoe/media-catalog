/* One left panel for navigation OR the existing catalog filters. */
(function (root) {
    'use strict';
    const pageTitles = { home: 'Áttekintés', library: 'Katalógus', people: 'Személyek', import: 'Importálás', settings: 'Beállítások', history: 'Előzmények', progress: 'Haladás', collections: 'Gyűjtemények', lists: 'Gyűjtemények' };
    const narrow = root.matchMedia('(max-width: 960px)');
    let currentPage = 'home', connected = false, mode = 'closed', pinned = false;
    let elements, inertElements = [];

    function releaseBackground() {
        inertElements.forEach(({ element, previous }) => { element.inert = previous; });
        inertElements = [];
    }

    function sync() {
        if (!elements) return;
        releaseBackground();
        if (narrow.matches && document.querySelector('.library-detail-panel.open')) mode = 'closed';
        const open = connected && mode !== 'closed';
        const filters = mode === 'filters';
        const actionSlot = connected ? elements.drawer : document.getElementById('launcher-exit-slot') || document.getElementById('connection-recovery-slot');
        if (actionSlot && elements.actions.parentElement !== actionSlot) actionSlot.appendChild(elements.actions);
        elements.overlay.hidden = !open;
        elements.menu.hidden = filters;
        elements.actions.hidden = filters;
        elements.filters.hidden = !filters;
        elements.heading.textContent = filters ? 'Szűrők' : 'Főmenü';
        elements.close.setAttribute('aria-label', filters ? 'Szűrők bezárása' : 'Főmenü bezárása');
        elements.pin.hidden = filters || narrow.matches;
        elements.pin.setAttribute('aria-pressed', String(pinned));
        elements.pin.setAttribute('aria-label', pinned ? 'Főmenü rögzítésének feloldása' : 'Főmenü rögzítése');
        elements.pin.title = elements.pin.getAttribute('aria-label');
        elements.drawer.setAttribute('role', narrow.matches ? 'dialog' : 'complementary');
        // External header/filter triggers remain usable beside this nonmodal sheet.
        elements.drawer.removeAttribute('aria-modal');
        elements.toggle.setAttribute('aria-expanded', String(open && !filters));
        elements.toggle.setAttribute('aria-label', open && !filters ? 'Főmenü bezárása' : 'Főmenü megnyitása');
        document.body.dataset.leftPanel = open ? mode : 'closed';
        document.body.classList.toggle('catalog-drawer-open', open && narrow.matches);
        const sidebar = document.getElementById('library-sidebar');
        if (sidebar) {
            sidebar.classList.toggle('open', open && filters);
            sidebar.inert = !open || !filters;
            sidebar.setAttribute('aria-hidden', String(!open || !filters));
        }
        if (root.app) root.app.isLibrarySidebarOpen = open && filters;
        for (const id of ['library-sidebar-toggle', 'library-mobile-filter']) {
            document.getElementById(id)?.setAttribute('aria-expanded', String(open && filters));
        }
        const footer = document.querySelector('.library-mobile-actions');
        const footerHeight = narrow.matches && footer ? footer.getBoundingClientRect().height : 0;
        document.body.style.setProperty('--catalog-action-height', `${footerHeight}px`);
        if (open && narrow.matches) {
            const targets = currentPage === 'library'
                ? document.querySelectorAll('.library-content,.library-header-banner,.library-detail-panel,.library-mobile-actions button:first-child,.library-add-action')
                : [document.getElementById('app'), elements.settings];
            inertElements = [...targets].filter(Boolean).map(element => ({ element, previous: element.inert }));
            inertElements.forEach(({ element }) => { element.inert = true; });
        }
    }

    function closePanel(restoreFocus = true) {
        if (mode === 'closed' || !elements) return false;
        const previous = mode;
        mode = 'closed'; sync();
        if (restoreFocus && connected) {
            const target = previous === 'filters'
                ? document.getElementById(narrow.matches ? 'library-mobile-filter' : 'library-sidebar-toggle')
                : elements.toggle;
            target?.focus({ preventScroll: true });
        }
        return true;
    }

    function openPanel(next) {
        if (!elements || !connected || elements.header.hidden) return;
        if (next === 'filters' && (currentPage !== 'library' || !document.getElementById('library-sidebar'))) return;
        mode = next; sync();
        elements.close.focus({ preventScroll: true });
    }

    function toggleFilters() {
        if (mode === 'filters') closePanel();
        else openPanel('filters');
    }

    function mountFilters() {
        if (!elements) return;
        const sidebar = document.querySelector('#app #library-sidebar');
        if (sidebar) elements.filters.replaceChildren(sidebar);
    }

    function showPage(page) {
        currentPage = Object.hasOwn(pageTitles, page) ? page : 'home';
        if (!elements) return;
        releaseBackground();
        elements.filters.replaceChildren();
        const previous = mode;
        if (mode === 'filters' || narrow.matches || !pinned) mode = 'closed';
        elements.title.textContent = pageTitles[currentPage];
        elements.settings.hidden = !connected || currentPage !== 'settings';
        document.body.dataset.catalogPage = currentPage;
        elements.menu.querySelectorAll('.nav-link').forEach(link => {
            if (link.dataset.page === currentPage) link.setAttribute('aria-current', 'page');
            else link.removeAttribute('aria-current');
        });
        sync();
        if (previous !== 'closed' && mode === 'closed' && connected) elements.title.focus({ preventScroll: true });
    }

    function setConnected(ready) {
        connected = ready === true;
        if (!elements) return;
        if (!connected) {
            const focused = document.activeElement;
            const hiddenFocus = elements.header.contains(focused) || elements.drawer.contains(focused) ||
                elements.settings.contains(focused) || document.getElementById('app')?.contains(focused);
            closePanel(false); elements.settings.hidden = true;
            if (hiddenFocus) document.getElementById('connection-title')?.focus({ preventScroll: true });
        } else elements.settings.hidden = currentPage !== 'settings';
        sync();
    }

    function handleBack() {
        if (closePanel()) return true;
        if (connected && currentPage === 'settings' && root.app) {
            root.app.render('library'); elements.title.focus({ preventScroll: true }); return true;
        }
        return false;
    }

    function focusTargets() {
        return [elements.toggle, ...elements.drawer.querySelectorAll('button,a[href],input,select'), document.getElementById('library-mobile-filter')]
            .filter(element => element && !element.disabled && !element.closest('[hidden],[inert]') && element.getClientRects().length);
    }

    function init() {
        const get = id => document.getElementById(id);
        elements = {
            header: get('catalog-header'), toggle: get('catalog-menu-toggle'), close: get('catalog-menu-close'),
            overlay: get('catalog-drawer-overlay'), drawer: get('catalog-drawer'), title: get('shell-page-title'),
            settings: get('settings-panel'), menu: get('catalog-menu'), filters: get('catalog-filter-slot'),
            pin: get('catalog-menu-pin'), actions: get('catalog-menu-actions'), heading: get('catalog-drawer-title')
        };
        elements.toggle.addEventListener('click', () => mode === 'menu' ? closePanel() : openPanel('menu'));
        elements.close.addEventListener('click', () => closePanel());
        elements.pin.addEventListener('click', () => { pinned = !pinned; sync(); });
        elements.overlay.addEventListener('click', event => {
            if (narrow.matches && event.target === elements.overlay) closePanel();
        });
        get('settings-back').addEventListener('click', handleBack);
        document.addEventListener('keydown', event => {
            if (mode === 'closed' || root.app?.modalInertState || document.querySelector('.person-form-modal:not([hidden])')) return;
            if (event.key === 'Escape') {
                event.preventDefault(); event.stopImmediatePropagation(); closePanel();
            } else if (event.key === 'Tab' && narrow.matches) {
                const targets = focusTargets(), index = targets.indexOf(document.activeElement);
                event.preventDefault();
                targets[(index + (event.shiftKey ? targets.length - 1 : 1)) % targets.length]?.focus();
            }
        }, true);
        document.addEventListener('focusin', event => {
            if (!root.CoverViewer?.isOpen() && mode !== 'closed' && narrow.matches && !root.app?.modalInertState && !focusTargets().includes(event.target)) elements.close.focus();
        });
        narrow.addEventListener('change', () => { if (narrow.matches) closePanel(false); sync(); });
        root.addEventListener('resize', sync);
        showPage(currentPage);
    }

    root.CatalogShell = { showPage, setConnected, handleBack, toggleFilters, mountFilters, sync, closePanel, releaseBackground };
    document.addEventListener('DOMContentLoaded', init);
})(window);
