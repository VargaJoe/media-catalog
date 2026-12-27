(function (root) {
    'use strict';

    function paths(raw) {
        if (typeof raw === 'string') {
            try { raw = JSON.parse(raw); } catch { return []; }
        }
        if (!Array.isArray(raw)) return [];
        const valid = raw.map(entry => typeof entry === 'string' ? entry : entry?.path)
            .filter(path => typeof path === 'string' && path.trim() && !/[:\\\u0000-\u001f\u007f]/.test(path)
                && path.split('/').every(part => part && part !== '.' && part !== '..'));
        return [...new Set(valid)];
    }

    function escape(value) {
        return String(value).replaceAll('&', '&amp;').replaceAll('"', '&quot;')
            .replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll("'", '&#39;');
    }

    function cover(book) {
        const list = paths(book?.covers);
        if (!list.length) return '<div class="book-cover-placeholder" role="img" aria-label="Nincs borító">📖</div>';
        return `<button type="button" class="cover-trigger" aria-haspopup="dialog"
                aria-label="Borító megnyitása, ${list.length} kép"
                data-cover-paths="${escape(JSON.stringify(list))}" data-cover-title="${escape(book.title || 'Borító')}"
                data-cover-generation="${Number(root.catalogClient?.generation || 0)}">
            <span class="catalog-cover-pending" aria-hidden="true">📖</span>
            <img class="book-cover" data-catalog-media="${escape(list[0])}" alt="Borító">
            <span class="cover-count" aria-hidden="true">⤢ ${list.length}</span>
        </button>`;
    }

    let active = null;
    function close() {
        if (!active) return false;
        const {dialog, trigger, controller} = active;
        active = null;
        controller.abort();
        dialog.close();
        dialog.remove();
        if (trigger.isConnected) trigger.focus({preventScroll: true});
        return true;
    }

    function open(trigger) {
        const client = root.catalogClient;
        const generation = Number(trigger.dataset.coverGeneration);
        const list = paths(trigger.dataset.coverPaths);
        if (active || !list.length || client?.state !== 'ready' || client.generation !== generation) return;

        const dialog = document.createElement('dialog');
        dialog.id = 'cover-viewer';
        dialog.setAttribute('aria-labelledby', 'cover-title');
        dialog.innerHTML = `
            <div class="cover-toolbar">
                <strong id="cover-title"></strong>
                <span class="cover-position" aria-live="polite"></span>
                <button type="button" data-cover-action="close" aria-label="Bezárás" autofocus>×</button>
            </div>
            <div class="cover-stage" title="Dupla kattintás a nagyításhoz vagy az eredeti méret visszaállításához">
                <span role="status"></span>
            </div>
            <div class="cover-controls">
                <button type="button" data-cover-action="prev" aria-label="Előző kép">‹</button>
                <button type="button" data-cover-action="out" aria-label="Kicsinyítés">−</button>
                <button type="button" data-cover-action="reset" title="Kép igazítása az ablakhoz" aria-label="Nagyítás visszaállítása"></button>
                <button type="button" data-cover-action="in" aria-label="Nagyítás">+</button>
                <button type="button" data-cover-action="next" aria-label="Következő kép">›</button>
            </div>`;
        const stage = dialog.querySelector('.cover-stage');
        const status = stage.querySelector('[role=status]');
        const position = dialog.querySelector('.cover-position');
        const buttons = Object.fromEntries([...dialog.querySelectorAll('button')].map(b => [b.dataset.coverAction, b]));
        dialog.querySelector('#cover-title').textContent = trigger.dataset.coverTitle;
        buttons.prev.hidden = buttons.next.hidden = list.length === 1;
        const controller = new AbortController();
        const {signal} = controller;
        active = {dialog, trigger, controller};
        const pointers = new Map();
        let index = 0, image, swipeStart, ready;
        let scale = 1, x = 0, y = 0;
        const clamp = (n, limit) => Math.max(-limit, Math.min(n, limit));

        function transform() {
            if (ready) {
                const fit = Math.min(stage.clientWidth / image.naturalWidth, stage.clientHeight / image.naturalHeight);
                x = clamp(x, Math.max(0, (fit * image.naturalWidth * scale - stage.clientWidth) / 2));
                y = clamp(y, Math.max(0, (fit * image.naturalHeight * scale - stage.clientHeight) / 2));
                image.style.transform = 'translate(' + x + 'px,' + y + 'px) scale(' + scale + ')';
            }
            stage.classList.toggle('zoomed', scale > 1);
            buttons.reset.textContent = Math.round(scale * 100) + '%';
            buttons.out.disabled = buttons.reset.disabled = scale === 1;
            buttons.in.disabled = !ready || scale === 6;
        }

        // Keep the image under the cursor or the midpoint of the pinch.
        function zoom(value, anchorX = 0, anchorY = 0) {
            if (!ready) return;
            const next = Math.max(1, Math.min(6, value));
            x = anchorX + (x - anchorX) * next / scale;
            y = anchorY + (y - anchorY) * next / scale;
            scale = next;
            transform();
        }

        async function show(step) {
            if (step && list.length === 1) return;
            index = (index + step + list.length) % list.length;
            position.textContent = (index + 1) + ' / ' + list.length;
            pointers.clear();
            swipeStart = null;
            ready = false;
            scale = 1;
            x = y = 0;
            transform();
            status.textContent = 'Betöltés…';
            image?.remove();
            const current = document.createElement('img');
            image = current;
            current.draggable = false;
            current.dataset.catalogMedia = list[index];
            current.alt = 'Borító ' + (index + 1);
            const unavailable = () => {
                if (current.isConnected) status.textContent = 'Ez a kép nem érhető el.';
            };
            current.addEventListener('error', unavailable);
            current.addEventListener('load', () => {
                if (!current.isConnected) return;
                status.textContent = '';
                ready = true;
                transform();
            });
            stage.append(current);
            // CatalogClient owns authentication, the loading queue and URL cleanup.
            await client.loadImage(current, true);
            if (!current.dataset.mediaLoaded) unavailable();
        }

        const actions = {
            close, next: () => show(1), prev: () => show(-1),
            in: () => zoom(scale * 1.5), out: () => zoom(scale / 1.5), reset: () => zoom(1)
        };
        dialog.addEventListener('click', event => {
            if (event.target === dialog) close();
            else actions[event.target.dataset.coverAction]?.();
        });
        dialog.addEventListener('cancel', event => { event.preventDefault(); close(); });
        dialog.addEventListener('close', close, {signal});
        client.addEventListener('statechange', () => {
            if (client.state !== 'ready' || client.generation !== generation) close();
        }, {signal});
        root.addEventListener('resize', transform, {signal});
        root.addEventListener('keydown', event => {
            if (event.ctrlKey || event.metaKey || event.altKey) return;
            const key = event.key;
            const action = {Escape: 'close', ArrowLeft: 'prev', ArrowRight: 'next', '+': 'in', '=': 'in', '-': 'out', '0': 'reset'}[key];
            if (key === 'Tab') {
                const targets = Object.values(buttons).filter(b => !b.hidden && !b.disabled);
                const i = targets.indexOf(document.activeElement);
                targets[(i + (event.shiftKey ? -1 : 1) + targets.length) % targets.length].focus();
            } else if (event.shiftKey && key.startsWith('Arrow')) {
                x += key === 'ArrowLeft' ? 50 : key === 'ArrowRight' ? -50 : 0;
                y += key === 'ArrowUp' ? 50 : key === 'ArrowDown' ? -50 : 0;
                transform();
            } else if (action) actions[action]();
            else return;
            event.preventDefault();
            event.stopImmediatePropagation();
        }, {capture: true, signal});

        stage.addEventListener('pointerdown', event => {
            if (event.button !== 0 || pointers.size >= 2) return;
            stage.setPointerCapture(event.pointerId);
            pointers.set(event.pointerId, event);
            swipeStart = pointers.size === 1 && scale === 1 ? event : null;
        });
        stage.addEventListener('pointermove', event => {
            const previous = pointers.get(event.pointerId);
            if (!previous) return;
            pointers.set(event.pointerId, event);
            const dx = event.clientX - previous.clientX, dy = event.clientY - previous.clientY;
            if (pointers.size === 2) {
                const other = [...pointers.values()].find(p => p !== event);
                const distance = p => Math.hypot(p.clientX - other.clientX, p.clientY - other.clientY);
                const rect = stage.getBoundingClientRect();
                x += dx / 2;
                y += dy / 2;
                zoom(scale * distance(event) / Math.max(1, distance(previous)),
                    (event.clientX + other.clientX - rect.left - rect.right) / 2,
                    (event.clientY + other.clientY - rect.top - rect.bottom) / 2);
            } else if (scale > 1) {
                x += dx;
                y += dy;
                transform();
            }
        });
        stage.addEventListener('pointerup', event => {
            if (!pointers.delete(event.pointerId) || !swipeStart) return;
            const dx = event.clientX - swipeStart.clientX, dy = event.clientY - swipeStart.clientY;
            swipeStart = null;
            if (Math.abs(dx) >= 45 && Math.abs(dx) > Math.abs(dy) * 1.5) show(dx < 0 ? 1 : -1);
        });
        stage.addEventListener('lostpointercapture', event => {
            if (pointers.delete(event.pointerId)) swipeStart = null;
        });
        stage.addEventListener('dblclick', () => zoom(scale > 1 ? 1 : 2));
        stage.addEventListener('wheel', event => {
            if (!ready || !event.deltaY || event.ctrlKey || event.metaKey) return;
            event.preventDefault();
            const rect = stage.getBoundingClientRect();
            zoom(scale * (event.deltaY < 0 ? 1.2 : 1 / 1.2),
                event.clientX - rect.left - rect.width / 2, event.clientY - rect.top - rect.height / 2);
        }, {passive: false});
        document.body.append(dialog);
        dialog.showModal();
        show(0);
    }

    root.document?.addEventListener('click', event => {
        const trigger = event.target.closest?.('button.cover-trigger[data-cover-paths]');
        if (trigger) open(trigger);
    });
    const viewer = {paths, cover, close, isOpen: () => Boolean(active)};
    if (typeof module !== 'undefined') module.exports = viewer;
    else root.CoverViewer = viewer;
})(typeof window !== 'undefined' ? window : globalThis);
