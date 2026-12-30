/* Keep imported rows intact until the user explicitly changes or removes them. */
(function (root) {
    'use strict';
    const node = typeof module !== 'undefined' && module.exports;
    const details = node ? require('./item-details.js') : root.ItemDetails;
    const kinds = {
        links: {
            title: 'Hivatkozások', add: 'Hivatkozás hozzáadása', tab: 'links',
            fields: {url: 'Webcím', label: 'Megnevezés (opcionális)'},
            error: 'Adj meg egy érvényes, http:// vagy https:// kezdetű webcímet.'
        },
        characters: {
            title: 'További szereplők és közreműködők', add: 'Szereplő vagy közreműködő hozzáadása', tab: 'credits',
            fields: {name: 'Név', note: 'Megjegyzés (opcionális)'},
            error: 'Add meg a szereplő vagy közreműködő nevét.'
        }
    };
    const escape = value => String(value ?? '').replace(/[&<>"'\r\n]/g, c =>
        ({'&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;', '\r':'&#13;', '\n':'&#10;'})[c]);
    const raw = value => typeof value === 'string' ? value : value == null ? '' : JSON.stringify(value);

    function parse(value) {
        if (typeof value === 'string') {
            if (/^\s*[\[{"]/.test(value)) {
                try { value = JSON.parse(value); } catch { /* Legacy free text. */ }
            }
            if (typeof value === 'string') return value.split(/\r\n?|\n/).filter(line => line.trim());
        }
        return Array.isArray(value) ? value : value == null ? [] : [value];
    }

    function fields(kind, row) {
        const [first, second] = Object.keys(kinds[kind].fields);
        if (typeof row === 'string') return {[first]: row, [second]: ''};
        if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
        if ([first, second].some(key => row[key] != null && typeof row[key] !== 'string')) return null;
        return {[first]: row[first] ?? '', [second]: row[second] ?? ''};
    }

    // Unknown properties remain visible, including on rows from other import formats.
    function metadata(value, depth = 0) {
        if (value == null) return '';
        if (typeof value !== 'object') return escape(value);
        if (depth >= 6) return '…';
        if (Array.isArray(value)) return value.map(v => metadata(v, depth+1)).join(', ');
        return Object.entries(value).map(([key,v]) =>
            `<span><b>${escape(key.replaceAll('_', ' '))}</b> ${metadata(v, depth+1)}</span>`).join(' · ');
    }
    function extra(row, values) {
        if (!values) return metadata(row) || 'Ismeretlen bejegyzés';
        if (typeof row !== 'object') return '';
        return metadata(Object.fromEntries(Object.entries(row).filter(([key]) => !Object.hasOwn(values, key))));
    }
    function list(kind, value, onlyValidLinks = false) {
        let rows = parse(value);
        if (kind === 'links' && onlyValidLinks) rows = rows.filter(row => details.external(fields(kind, row)?.url.trim()));
        if (!rows.length) return '';
        return `<ul class="item-row-list${kind === 'links' ? ' sheet-links' : ''}">` + rows.map(row => {
            const values = fields(kind, row);
            let content = '';
            if (values && kind === 'links') {
                const url = values.url.trim();
                content = (values.label ? `<strong>${escape(values.label)}</strong> ` : '') +
                    (details.anchor(url) || (url ? `${escape(url)} <small>Nem nyitható meg</small>` : ''));
            } else if (values) {
                content = escape(values.name) + (values.note ? ` <small>${escape(values.note)}</small>` : '');
            }
            const info = extra(row, values);
            return `<li><div>${content}${info ? `<small>${info}</small>` : ''}</div></li>`;
        }).join('') + '</ul>';
    }

    function renderRow(kind, row = '', index = '') {
        const values = fields(kind, row);
        const controls = values ? Object.entries(kinds[kind].fields).map(([field,label]) => {
            const input = field === 'note' ?
                `<textarea rows="2" data-row-field="note">\n${escape(values.note)}</textarea>` :
                `<input type="text" data-row-field="${field}" ${field === 'url' ? 'inputmode="url" spellcheck="false"' : ''} value="${escape(values[field])}">`;
            return `<label>${label}${input}</label>`;
        }).join('') : '';
        const info = extra(row, values);
        return `<li data-row-index="${index}">${controls}
            <button type="button" class="sheet-tool" data-row-remove>Eltávolítás</button>
            ${info ? `<small>${info}</small>` : ''}
            <span role="alert"></span></li>`;
    }
    function editor(kind, value) {
        const config = kinds[kind];
        const items = parse(value).map((row, i) => renderRow(kind, row, i)).join('');
        return `<section class="item-row-editor form-group" data-item-rows="${kind}">
            <h4>${config.title}</h4>
            <input type="hidden" name="${kind}" value="${escape(raw(value))}">
            <ol>${items}</ol>
            <button type="button" class="sheet-tool" data-row-add="${kind}">+ ${config.add}</button>
        </section>`;
    }

    // Index into the original array, even after deleting a row or editing duplicate entries.
    function collect(kind, original, edits) {
        const rows = parse(original);
        let changed = rows.length !== edits.length;
        let invalid = -1;
        const result = edits.map(({index, values}, position) => {
            if (position !== index) changed = true;
            const source = rows[index];
            const previous = fields(kind, source);
            if (index !== null && !previous) return source;
            const [first, second] = Object.keys(kinds[kind].fields);
            const primary = values[first].trim();
            const secondary = values[second].trim();
            // Text inputs strip newlines. A textarea normalizes line endings to LF.
            const sameFirst = previous && previous[first].replace(/[\r\n]/g, '').trim() === primary;
            const sameSecond = previous && (kind === 'links'
                ? previous.label.replace(/[\r\n]/g, '')
                : previous.note.replace(/\r\n?/g, '\n')).trim() === secondary;
            if (sameFirst && sameSecond) return source;
            changed = true;
            if (invalid < 0 && (!primary || (kind === 'links' && !details.external(primary)))) invalid = position;
            if (typeof source === 'object' && source !== null) {
                const updated = {...source};
                if (!sameFirst) updated[first] = primary;
                if (!sameSecond) updated[second] = secondary;
                if (kind === 'links' && !secondary && Object.keys(updated).every(key => key === 'url' || key === 'label')) return primary;
                return updated;
            }
            if (!secondary && (kind === 'links' || typeof source === 'string')) return primary;
            return {[first]: primary, [second]: secondary};
        });
        return {value: !changed ? original : result.length ? JSON.stringify(result) : '', invalid};
    }

    const originals = new WeakMap();
    function sync(section) {
        const hidden = section.querySelector('input[type="hidden"]');
        if (!originals.has(section)) originals.set(section, hidden.value);
        const nodes = [...section.querySelectorAll('[data-row-index]')];
        const edits = nodes.map(li => ({
            index: li.dataset.rowIndex === '' ? null : Number(li.dataset.rowIndex),
            values: Object.fromEntries([...li.querySelectorAll('[data-row-field]')].map(el => [el.dataset.rowField, el.value]))
        }));
        const {value, invalid} = collect(section.dataset.itemRows, originals.get(section), edits);
        hidden.value = value;
        return nodes[invalid];
    }
    function validate(form) {
        for (const section of form.querySelectorAll('[data-item-rows]')) {
            const row = sync(section);
            if (!row) continue;
            const kind = kinds[section.dataset.itemRows];
            root.app.switchTab(kind.tab);
            const input = row.querySelector('[data-row-field]');
            input.setAttribute('aria-invalid', 'true');
            row.querySelector('[role="alert"]').textContent = kind.error;
            input.focus();
            return false;
        }
        return true;
    }
    function change({target}) {
        const section = target.closest('[data-item-rows]');
        if (!section) return;
        if (target.type === 'hidden') {
            section.outerHTML = editor(section.dataset.itemRows, target.value);
        } else if (target.dataset.rowField) {
            const row = target.closest('[data-row-index]');
            row.querySelector('[data-row-field]').removeAttribute('aria-invalid');
            row.querySelector('[role="alert"]').textContent = '';
            sync(section);
        }
    }
    function click({target}) {
        const button = target.closest('[data-row-add], [data-row-remove]');
        if (!button) return;
        const section = button.closest('[data-item-rows]');
        const list = section.querySelector('ol');
        if (button.dataset.rowAdd) {
            list.insertAdjacentHTML('beforeend', renderRow(section.dataset.itemRows));
            list.lastElementChild.querySelector('[data-row-field]').focus();
        } else {
            const row = button.closest('[data-row-index]');
            const next = row.nextElementSibling || row.previousElementSibling;
            row.remove();
            (next?.querySelector('[data-row-field], [data-row-remove]') || section.querySelector('[data-row-add]')).focus();
        }
        sync(section);
    }
    const api = {editor, list, validate};
    if (node) module.exports = {...api, collect};
    else {
        root.ItemRows = api;
        document.addEventListener('click', click);
        document.addEventListener('input', change);
        document.addEventListener('change', change);
    }
})(globalThis);
