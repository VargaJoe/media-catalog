/* Shared metadata proposals: the UI and external agents use the same API. */
class CatalogEnrichment {
    escape(value) {
        return String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
    }

    sourceDetails(record) {
        if (record.source_details) return record.source_details;
        if (!String(record.source || '').toLowerCase().includes('oszk')) return null;
        const extras = record.extras || record.rows?.find(row => row.field === 'extras')?.proposed;
        if (!extras) return null;
        try {
            const legacy = JSON.parse(extras);
            if (!legacy || typeof legacy !== 'object' || Array.isArray(legacy)) return null;
            return {record_id: legacy.record_id, database: legacy.source_database,
                raw_record: legacy.raw_record || (legacy.marc_evidence || []).join('\n'),
                notes: Object.entries(legacy).filter(([key]) => !['record_id', 'source_database', 'raw_record', 'marc_evidence'].includes(key))
                    .map(([field, value]) => ({field, label: field.replaceAll('_', ' '),
                        value: Array.isArray(value) ? value.join('; ') : String(value), reason: 'Retained from the original source record.'}))};
        } catch (_) {
            return {notes: [{label: 'Legacy source notes', value: extras, reason: 'Retained from the original source record.'}]};
        }
    }

    legacySourceRow(proposal, row) {
        return row.field === 'extras' && !proposal.source_details && String(proposal.source || '').toLowerCase().includes('oszk');
    }

    renderSourceDetails(record) {
        const details = this.sourceDetails(record);
        const e = value => this.escape(value);
        if (!details) return record.extras ? `<details class="enrichment-source-details"><summary>Source details / Forrásadatok</summary><p>${e(record.extras)}</p></details>` : '';
        return `<details class="enrichment-source-details" open><summary>Source details / Forrásadatok</summary>
            <dl>${details.record_id ? `<dt>Record</dt><dd>${e(details.record_id)}</dd>` : ''}${details.database ? `<dt>Database</dt><dd>${e(details.database)}</dd>` : ''}</dl>
            ${(details.notes || []).length ? `<ul class="enrichment-source-notes">${details.notes.map(note => `<li><strong>${e(note.label || note.field || 'Source note')}</strong>${note.field ? ` <small>${e(note.field.replaceAll('_', ' '))}</small>` : ''}<p>${e(note.value)}</p>${note.reason ? `<small>${e(note.reason)}</small>` : ''}</li>`).join('')}</ul>` : '<p>No additional unmapped source notes.</p>'}
            ${details.raw_record ? `<details class="enrichment-raw-record"><summary>Raw MARC record</summary><pre>${e(details.raw_record)}</pre></details>` : ''}</details>`;
    }

    async request(path, body) {
        const response = await catalogClient.fetch(`/api${path}`, body === undefined ? {} : {
            method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)
        });
        const data = await response.json();
        if (!this.active) throw new Error('This review was closed.');
        if (!response.ok) {
            const error = new Error(typeof data.detail === 'string' ? data.detail : JSON.stringify(data.detail || data));
            error.status = response.status;
            throw error;
        }
        return data;
    }

    async open(itemId) {
        this.active = true;
        this.busy = true;
        this.saving = false;
        this.itemId = itemId;
        this.proposal = null;
        this.results = [];
        this.editForm = window.app?.editingBookId === itemId
            ? document.querySelector('#edit-item-form, #edit-book-form') : null;
        document.getElementById('enrichment-dialog')?.remove();
        this.dialog = document.createElement('dialog');
        this.dialog.id = 'enrichment-dialog';
        this.dialog.className = 'enrichment-dialog';
        this.dialog.setAttribute('aria-labelledby', 'enrichment-title');
        this.dialog.innerHTML = `<header class="enrichment-header"><h2 id="enrichment-title">Search and review metadata</h2><button class="btn enrichment-close" type="button" data-action="close" aria-label="Close metadata review">×</button></header>
            <div class="enrichment-scroll"><p class="enrichment-status" role="status" aria-live="polite">Loading…</p><div class="enrichment-body"></div></div>
            <footer class="enrichment-footer"><div id="enrichment-footer-actions"></div><button class="btn btn-secondary" type="button" data-action="dismiss">${this.editForm ? 'Back to edit' : 'Close'}</button></footer>`;
        document.body.appendChild(this.dialog);
        this.dialog.addEventListener('click', event => {
            const button = event.target.closest('button[data-action]');
            if (button) this.action(button);
        });
        this.dialog.addEventListener('close', () => { this.active = false; });
        this.dialog.addEventListener('cancel', event => {
            if (this.saving) event.preventDefault();
            else this.active = false;
        });
        this.dialog.showModal();
        try { await this.load(); } catch (error) { if (this.active) this.status(error.message); }
        finally { this.setBusy(false); }
    }

    status(message) { this.dialog.querySelector('.enrichment-status').textContent = message; }

    setBusy(value) {
        this.busy = value;
        for (const button of this.dialog.querySelectorAll('button[data-action]:not([data-action="close"]):not([data-action="dismiss"])')) button.disabled = value;
        for (const button of this.dialog.querySelectorAll('[data-action="close"], [data-action="dismiss"]')) button.disabled = this.saving;
    }

    async load() {
        [this.item, this.history, this.sources, this.fields] = await Promise.all([
            this.request(`/items/${this.itemId}`), this.request(`/items/${this.itemId}/enrichment`),
            this.request('/book-search/sources'), this.request('/enrichment-fields')
        ]);
        this.render();
        this.status('Search one book or review proposals received from an external agent.');
    }

    render() {
        const e = value => this.escape(value);
        this.dialog.querySelector('#enrichment-footer-actions').innerHTML = '';
        this.dialog.querySelector('.enrichment-body').innerHTML = `
            <h3>${e(this.item.title)}</h3><p>ISBN: ${e(this.item.isbn || 'unknown')}</p>
            <div class="enrichment-actions"><label>Source <select id="enrichment-source">${this.sources.filter(s => s.available).map(s => `<option value="${e(s.id)}">${e(s.label)}</option>`).join('')}</select></label>
            <button class="btn btn-primary" data-action="search">Search this book</button><button class="btn btn-secondary" data-action="refresh">Refresh proposals</button></div>
            <p>Results must match this edition. Missing measurements stay unknown; estimates are labelled separately.</p>
            <div id="enrichment-results"></div>
            <h3>Proposals and history</h3><p>Showing the latest 50 entries. Every proposed value keeps its submitted source information.</p>
            <div>${this.history.length ? this.history.map(h => `<p><button class="btn btn-secondary" data-action="review" data-id="${e(h.id)}">${e(h.state)} · ${e(h.source)} · ${e(h.created_at)}</button></p>`).join('') : '<p>No proposals yet.</p>'}</div>
            <div id="enrichment-review"></div>`;
        this.setBusy(this.busy);
    }

    renderProposal(proposal) {
        this.proposal = proposal;
        for (const details of this.dialog.querySelectorAll('#enrichment-results .enrichment-source-details')) details.open = false;
        const e = value => this.escape(value);
        const evidence = row => row.evidence.map(entry => {
            let link = '';
            try {
                const url = new URL(entry.url);
                if (['http:', 'https:'].includes(url.protocol)) link = `<a href="${e(url.href)}" target="_blank" rel="noopener noreferrer">${e(entry.title)}</a>`;
            } catch (_) { /* Measurements can omit URLs. */ }
            const excerpt = !proposal.source_details && String(proposal.source || '').toLowerCase().includes('oszk')
                ? `${row.field} = ${row.proposed}` : entry.excerpt;
            return `<div>${link || e(entry.title)} — ${e(excerpt)} <small>${e(entry.accessed_at)}</small></div>`;
        }).join('');
        const pending = proposal.state === 'pending';
        this.dialog.querySelector('#enrichment-review').innerHTML = `<h3>${e(proposal.state)} proposal</h3><p>${e(proposal.edition_note)}</p>
            <p>Evidence is supplied by the source or agent. Review it before accepting changes.</p>
            ${proposal.rows.some(row => this.legacySourceRow(proposal, row)) ? '<p>Legacy technical source notes are retained separately. They will not replace the item’s Extras field.</p>' : ''}
            <div class="enrichment-table-wrap"><table><thead><tr><th>Field</th><th>Current</th><th>Proposed</th><th>Evidence</th></tr></thead><tbody>
            ${proposal.rows.filter(row => !this.legacySourceRow(proposal, row)).map(row => `<tr class="${row.conflict ? 'enrichment-conflict' : ''}"><th>${e(row.field === 'height' ? 'Height (catalog description)' : row.field.replaceAll('_', ' '))}${row.conflict ? ' · conflict' : ''}${row.field === 'height' ? '<br><small>Source text and units; separate from measured height in mm.</small>' : ''}</th>
                <td>${pending ? `<label><input type="radio" name="choice_${e(row.field)}" value="current" ${row.conflict || !row.changed ? 'checked' : ''}> Keep</label><br>` : ''}${(row.current_variants || [{location: 'item', value: row.current}]).map(value => `<div>${e(value.location)}: ${e(value.value ?? 'unknown')}</div>`).join('')}</td>
                <td>${pending ? `<label><input type="radio" name="choice_${e(row.field)}" value="proposed" ${!row.conflict && row.changed ? 'checked' : ''}> Use</label><br>` : ''}${e(row.proposed)} <strong>${e(row.kind)}</strong></td><td>${evidence(row)}</td></tr>`).join('')}
            </tbody></table></div>
            ${this.renderSourceDetails(proposal)}
            ${proposal.before ? `<details><summary>Recorded changes</summary><pre>${e(JSON.stringify({before: proposal.before, after: proposal.after}, null, 2))}</pre></details>` : ''}`;
        this.dialog.querySelector('#enrichment-footer-actions').innerHTML =
            `${pending ? '<button class="btn btn-primary" data-action="apply">Save selected values</button>' : ''}
             ${proposal.can_undo ? '<button class="btn btn-secondary" data-action="undo">Undo this update</button>' : ''}`;
        this.setBusy(this.busy);
        this.dialog.querySelector('#enrichment-review').scrollIntoView({block: 'start'});
    }

    fromResult(result) {
        const urls = [...new Set([...(result.source_urls || []), ...(result.links || [])])]
            .filter(url => { try { return ['http:', 'https:'].includes(new URL(url).protocol); } catch (_) { return false; } }).slice(0, 5);
        if (!urls.length) throw new Error('This result has no citable source URL. An external agent can submit a proposal with evidence from another source.');
        const changes = {};
        for (const field of this.fields.fields) {
            if (field === 'source_details' || (field === 'extras' && String(result.source || '').toLowerCase().includes('oszk'))) continue;
            let value = result[field];
            if (['authors', 'translators', 'illustrators', 'editors', 'cover_artists'].includes(field) && Array.isArray(value)) value = value.join('; ');
            if (value === null || value === undefined || value === '') continue;
            changes[field] = {value, kind: 'source', evidence: urls.map(url => ({url, title: result.source,
                excerpt: (result.source_details?.field_evidence?.[field] || `${field} = ${value}`).slice(0, 2000), accessed_at: new Date().toISOString()}))};
        }
        return {source: result.source, edition_note: `Edition match: ${result.edition_match || 'unverified'}. ISBN: ${result.isbn || 'unknown'}. Review against your copy.`,
            ...(result.source_details ? {source_details: result.source_details} : {}), changes};
    }

    async action(button) {
        const action = button.dataset.action;
        if (action === 'close' || action === 'dismiss') {
            if (!this.saving) { this.active = false; this.dialog.close(); }
            return;
        }
        if (this.busy || !this.active) return;
        this.saving = action === 'apply' || action === 'undo';
        let mutationCommitted = false;
        this.setBusy(true);
        this.status('Working…');
        try {
            if (action === 'refresh') await this.load();
            if (action === 'search') {
                const source = this.dialog.querySelector('#enrichment-source').value;
                this.results = await this.request(`/items/${this.itemId}/metadata-search?source=${encodeURIComponent(source)}`);
                this.dialog.querySelector('#enrichment-results').innerHTML = this.results.map((result, index) => `<div><p><button class="btn btn-secondary" data-action="result" data-index="${index}">Review ${this.escape(result.title)}${result.issue_no ? ` · Volume ${this.escape(result.issue_no)}` : ''} · ${this.escape(result.isbn || 'ISBN unknown')} · ${this.escape(result.publication_year || 'year unknown')} · ${this.escape(result.edition || '')} · ${this.escape(result.edition_match || 'unverified edition')}</button></p>${this.renderSourceDetails(result)}</div>`).join('');
                this.status(this.results.length ? 'Choose a result to create a reviewable proposal. No item values have changed.' : 'No result. An external agent can research other sources and return a proposal.');
            }
            if (action === 'result') {
                this.renderProposal(await this.request(`/items/${this.itemId}/enrichment`, this.fromResult(this.results[Number(button.dataset.index)])));
                this.status('Review current and proposed values.');
            }
            if (action === 'review') {
                this.renderProposal(await this.request(`/enrichment/${encodeURIComponent(button.dataset.id)}`));
                this.status('Fresh comparison loaded.');
            }
            if (action === 'apply' || action === 'undo') {
                const payload = {revision: this.proposal.revision};
                if (action === 'apply') {
                    payload.choices = {};
                    for (const row of this.proposal.rows) payload.choices[row.field] = this.legacySourceRow(this.proposal, row)
                        ? 'current' : this.dialog.querySelector(`input[name="choice_${row.field}"]:checked`).value;
                }
                const proposal = await this.request(`/enrichment/${this.proposal.id}/${action}`, payload);
                mutationCommitted = true;
                await this.load();
                this.renderProposal(proposal);
                if (window.app) {
                    await window.app.syncReviewedMetadata(this.item, proposal, this.editForm);
                    await window.app.loadBooks();
                    if (this.active && this.editForm?.isConnected) {
                        window.app.selectedBook = {...window.app.selectedBook, ...this.item};
                        window.app.updateDetailPanel(window.app.selectedBook);
                    } else if (this.active) await window.app.viewBook(this.itemId);
                }
                this.status(action === 'undo' ? 'Update undone.' : 'Choices saved.');
            }
        } catch (error) {
            if (!this.active) return;
            if (this.saving && (mutationCommitted || !error.status || error.status === 409 || error.status >= 500) && this.editForm?.isConnected) {
                this.editForm.dataset.enrichmentStale = 'true';
                for (const button of this.editForm.querySelectorAll('[type="submit"]')) button.disabled = true;
                for (const button of this.editForm.closest('.form-container')?.querySelectorAll('[data-edit-save]') || []) button.disabled = true;
                if (!this.editForm.querySelector('.enrichment-edit-warning')) {
                    const warning = document.createElement('p');
                    warning.className = 'enrichment-edit-warning';
                    warning.setAttribute('role', 'alert');
                    warning.textContent = 'The metadata update could not be verified. Saving this draft is blocked. Copy any unsaved edits, then cancel and reopen the editor to load current values.';
                    this.editForm.prepend(warning);
                }
            }
            if (error.status === 409 && this.proposal) {
                try { this.renderProposal(await this.request(`/enrichment/${this.proposal.id}`)); } catch (_) { /* Keep original error. */ }
            }
            this.status(error.status === 409 ? `${error.message} Fresh values are shown; review your choices again.` : error.message);
        } finally { this.saving = false; this.setBusy(false); }
    }
}

window.catalogEnrichment = {
    open(itemId) {
        if (this.current?.saving) return Promise.resolve();
        if (this.current) this.current.active = false;
        this.current = new CatalogEnrichment();
        return this.current.open(itemId);
    }
};
