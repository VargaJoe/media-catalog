/**
 * media-catalog Single Page Application (SPA)
 *
 * ROUTING STRATEGY (Frontend Internal Concern):
 * Uses hash-based routing (#home, #library, #people, #import)
 *
 * Why:
 * - Fragment (#) never sent to server → backend has zero routing logic
 * - F5 refresh preserves page (browser keeps fragment)
 * - Offline-compatible (no server round-trip for navigation)
 * - Backend remains pure JSON API with no routing complexity
 *
 * Future migration to path-based routing (/library, /people) is possible
 * without touching backend - only app.js routing logic would change.
 *
 * See docs/ARCHITECTURE.md for details.
 */

// CatalogClient resolves API paths against the selected server.
const API_BASE = '/api';

// Older cached HTML may load the new app alongside incompatible scripts.
// Retry once at startup, before login or any editable draft can be opened.
if (window.MEDIA_CATALOG_CLIENT?.platform === 'web' && window.document?.currentScript &&
    (!window.SkinFlow || !window.SkinLibrary || !window.SkinFormat || !window.SkinArchive || !window.SkinPresets ||
     !window.ItemRows?.list || !window.ItemDetails?.bindSectionPicker || !window.QuickView ||
     typeof layoutManager === 'undefined' || !layoutManager.library)) {
    const url = new URL(window.location.href);
    if (!url.searchParams.has('refreshClient')) {
        url.searchParams.set('refreshClient', '1');
        window.location.replace(url.href);
    }
}

class App {
    constructor() {
        this.currentPage = 'home';
        this.books = [];
        this.people = [];
        this.pendingAuthors = [];
        this.pendingContributors = [];
        this.selectedBook = null;  // Track currently viewed/edited book
        this.editingBookId = null; // Track if in edit mode
        this.pendingAuthorsForEdit = [];
        this.pendingContributorsForEdit = [];
        this.originalContributorsForEdit = [];
        this.bookSearchResults = [];
        this.bookSearchState = { isbn: '', title: '', author: '', source: 'openlibrary' };
        this.bookSearchStatusText = '';
        this.bookSearchOpenSection = 'search';
        this.activeBookSearchMode = 'add';
        this.searchEditBookId = null;
        this.lastAutofillData = null;
        this.pendingImportedCoverPath = null;
        this.pendingImportedCoverPathEdit = null;
        this.pendingAutofillSource = null;
        this.editAutofillSourceLabel = null;
        this.pendingSearchApplyResult = null;
        this.editSearchSnapshot = null;
        this.searchSources = null;
        this.currentMediaTypeFilter = 'all';
        this.libraryQuery = '';
        this.libraryLetter = 'all';
        this.libraryOrder = window.CatalogView.orders[0];
        this.libraryPage = 1;
        this.libraryOwnedOnly = false;
        this.gameStoreFilter = '';
        this.gamePlatformFilter = '';
        this.gameKindFilter = 'all';
        this.gameLibrarySummaryState = 'idle';
        this.gameLibrary = window.GameLibraryUI ? new window.GameLibraryUI(this, window.catalogClient) : null;
        this.librarySearchOpen = false;
        this.photoIntake = new CatalogPhotoIntake(this, window.catalogClient);
        this.photoReceipt = new CatalogPhotoReceipt(this, window.catalogClient);
        this.isLibrarySidebarOpen = false;

        // Import state management
        this.importInProgress = false;
        this.importStatus = null; // Store current status HTML
        this.importStartTime = null;
        this.importFileName = null;

        this.init();
    }

    init() {
        // Initialize layout manager first
        if (typeof layoutManager !== 'undefined') {
            layoutManager.init();
            layoutManager.updateLayoutDropdown();
        }

        this.setupEventListeners();
        this.handleRouteChange();
        // Listen for hash changes (back button, direct URL navigation, F5 refresh)
        window.addEventListener('hashchange', () => this.handleRouteChange());
        window.addEventListener('catalog-layout-change', () => {
            if (this.currentPage !== 'library') return;
            const host = document.querySelector('.library-content');
            if (host && this.repaintFlow) {
                host.style.background = '';
                for (const key of Array.from(host.style)) {
                    if (key.startsWith('--flow-') || key.startsWith('--catalog-')) host.style.removeProperty(key);
                }
                this.repaintFlow = null;
            }
            this.displayBooks();
            if (this.selectedBook) {
                this.updateDetailPanel(this.selectedBook);
                this.loadBookAuthors(this.selectedBook.id);
            }
        });
        window.matchMedia?.('(prefers-color-scheme: dark)').addEventListener?.('change',()=>this.repaintFlow?.());
        document.getElementById('appearance-selector')?.addEventListener('change',()=>this.repaintFlow?.());
        window.addEventListener('quick-view-change', () => {
            if (this.currentPage === 'library' && this.selectedBook) {
                this.updateDetailPanel(this.selectedBook);
                this.loadBookAuthors(this.selectedBook.id);
            }
        });
        window.addEventListener('resize', () => {
            if (this.currentPage === 'library') this.syncLibraryPanels();
        });
        document.addEventListener('keydown', event => {
            if (event.key === 'Escape' && this.handleBackNavigation()) event.preventDefault();
        });
    }

    handleRouteChange() {
        // Extract page from URL hash: http://localhost:8000/#library → 'library'
        // Default to 'home' if hash is empty or invalid
        const hash = window.location.hash.slice(1) || 'home';
        const page = ['home', 'library', 'people', 'import', 'settings', 'history', 'progress', 'collections', 'lists'].includes(hash) ? hash : 'home';
        this.render(page);
    }

    setupEventListeners() {
        document.querySelectorAll('.nav-link').forEach(link => {
            link.addEventListener('click', (e) => {
                e.preventDefault();
                const page = e.currentTarget.getAttribute('data-page');
                this.render(page);
            });
        });
    }

    async render(page) {
        // Hash navigation must not recreate catalog controls after disconnect.
        if (window.catalogClient?.state !== 'ready') return;
        // Reconnecting must keep an uncertain photo save available for receipt
        // reconciliation rather than replacing its modal with a fresh library.
        if (page === this.currentPage && this.photoIntake?.active) return;
        if (document.getElementById('book-form-container')?.classList.contains('active')) {
            if (document.querySelector('#book-form-container form[data-saving]') || this.coverManager?.busy) {
                window.history.replaceState(null, '', `#${this.currentPage}`);
                return;
            }
            if (!this.gameLibrary?.context && document.querySelector('#book-form-container form') && !window.confirm('Elveted az űrlap módosításait?')) {
                window.history.replaceState(null, '', `#${this.currentPage}`);
                return;
            }
        }
        if (this.hideForm() === false) {
            window.history.replaceState(null, '', `#${this.currentPage}`);
            return;
        }
        this.gameLibrary?.close();
        page = page === 'lists' ? 'collections' : page;
        page = ['home', 'library', 'people', 'import', 'settings', 'history', 'progress', 'collections'].includes(page) ? page : 'home';
        const renderRevision = this.renderRevision = (this.renderRevision || 0) + 1;
        window.ShelfTools?.leavePage();
        this.catalogReturn = null;
        // Settings change presentation only. Reuse an already loaded shelf in the same live session.
        const reuseShelf = page === 'library' && this.currentPage === 'settings' &&
            this.returnToShelf && this.loadedShelf === catalogClient.generation && catalogClient.mode === 'remote';
        this.returnToShelf = page === 'settings' && this.currentPage === 'library';
        this.shelfRequest?.abort();
        this.currentPage = page;
        this.repaintFlow = null;
        if (page !== 'library') this.selectedBook = null;
        document.body.classList.remove('catalog-panel-open');
        const shellHeader = document.getElementById('catalog-header'); if (shellHeader) shellHeader.inert = false;
        const appDiv = document.getElementById('app');
        window.CatalogShell?.showPage(page);

        // Update URL hash without triggering hashchange event
        if (window.location.hash.slice(1) !== page) {
            window.history.pushState(null, '', `#${page}`);
        }

        // Remove active class from all nav links
        document.querySelectorAll('.nav-link').forEach(link => {
            link.classList.remove('active');
        });
        // Add active class to current nav link
        document.querySelector(`[data-page="${page}"]`)?.classList.add('active');

        switch (page) {
            case 'home':
                appDiv.innerHTML = this.renderHome();
                await this.loadOverview();
                break;
            case 'library':
                appDiv.innerHTML = this.renderLibrary();
                this.syncLibraryPanels();
                if (reuseShelf) {
                    this.syncGameLibraryFilters();
                    this.displayBooks();
                } else await this.loadBooks();
                if (window.catalogClient?.state !== 'ready' || renderRevision !== this.renderRevision) return;
                if (this.selectedBook) {
                    const selected = this.books.find(item => item.id === this.selectedBook.id);
                    if (selected) {
                        selected.type_metadata = this.selectedBook.type_metadata;
                        this.selectedBook = selected;
                        this.updateDetailPanel(selected);
                        await this.loadBookAuthors(selected.id);
                        if (renderRevision !== this.renderRevision) return;
                    } else {
                        this.selectedBook = null;
                        const detail = document.querySelector('.library-detail-panel');
                        if (detail) { detail.innerHTML = ''; detail.classList.remove('open'); }
                    }
                }
                this.syncLibraryPanels();
                break;
            case 'people':
                appDiv.innerHTML = this.renderPeople();
                await this.loadPeople();
                break;
            case 'import':
                appDiv.innerHTML = this.renderImport();
                break;
            case 'settings':
                appDiv.innerHTML = '';
                break;
            case 'history':
            case 'progress':
            case 'collections':
                appDiv.innerHTML = this.renderPersonalPage(page);
                await this.loadPersonalPage();
                break;
            default:
                appDiv.innerHTML = this.renderHome();
        }
    }

    renderLibrary() {
        this.restoreLibraryOrder();
        // Always show split-panel layout (sidebar | books-list with detail panel overlay)
        const detailPanel = this.selectedBook ? this.renderDetailPanel(this.selectedBook) : '';

        return `
            <div class="page library-page library-viewport">
                <div class="library-container">
                    <div class="library-header-banner">
                        <div class="library-info">
                            <h2 class="library-title">Katalógus</h2>
                            <div class="library-stats">
                                <span class="library-count" aria-live="polite"><strong id="library-item-count">…</strong> <span id="library-count-label">elem</span></span>
                                <label class="library-sort-label">
                                    <span>Rendezés</span>
                                    <select id="library-sort" class="library-sort" aria-label="Rendezés" onchange="app.setLibrarySort(this.value)">
                                        ${window.CatalogView.orders.map(order => `<option value="${order.value}"${this.libraryOrder === order ? ' selected' : ''}>${order.label}</option>`).join('')}
                                    </select>
                                </label>
                            </div>
                            <div class="library-header-actions">
                                <button type="button" class="btn" onclick="app.toggleLibrarySearch()" aria-label="Keresés">${window.CatalogView.icon('search')}Keresés</button>
                                <button id="library-sidebar-toggle"
                                        class="btn btn-sidebar-toggle"
                                        type="button"
                                        aria-controls="library-sidebar"
                                        aria-expanded="${this.isLibrarySidebarOpen}"
                                        onclick="app.toggleLibrarySidebar()">
                                    ${window.CatalogView.icon('filter')}Szűrők
                                </button>
                                <button type="button" class="btn btn-add-book" onclick="app.showLibraryEntryMenu()">${window.CatalogView.icon('plus')}Felvitel</button>
                            </div>
                        </div>
                    </div>
                    <main class="library-main">
                        <!-- Content area: sidebar and books list -->
                        <aside id="library-sidebar"
                               class="library-sidebar ${this.isLibrarySidebarOpen ? 'open' : ''}"
                               aria-hidden="${!this.isLibrarySidebarOpen}">
                            <div class="mobile-panel-header">
                                <button type="button" class="mobile-panel-back" onclick="app.toggleLibrarySidebar()">← Katalógus</button>
                                <h2>Szűrők</h2>
                            </div>
                            ${window.ShelfTools?.sidebar() || ''}
                            <div class="sidebar-section">
                                <h3>Médiatípus</h3>
                                <div class="media-filter-options">
                                    ${['all', 'book', 'comic', 'movie', 'game', 'music', 'board_game'].map(type => `
                                        <button class="media-filter-button ${this.currentMediaTypeFilter === type ? 'active' : ''}"
                                                onclick="app.filterByMediaType('${type}')">
                                            ${type === 'all' ? 'Összes' : this.getMediaTypeLabel(type)}
                                        </button>
                                    `).join('')}
                                </div>
                            </div>
                            <div class="sidebar-section">
                                <label class="library-owned-filter">Tulajdonlás<select id="library-ownership" onchange="app.setLibraryOwnership(this.value)">${[['all','Összes'],['owned','Saját példány'],['missing','Nincs meg']].map(([value,label])=>`<option value="${value}"${(this.libraryOwnership || (this.libraryOwnedOnly?'owned':'all'))===value?' selected':''}>${label}</option>`).join('')}</select></label>
                                <div id="game-library-filters" class="game-library-filters" hidden></div>
                                <h3>Kezdőbetű</h3>
                                <div class="alpha-pagination">
                                  <button type="button" class="alpha-button ${this.libraryLetter === 'all' ? 'active' : ''}" onclick="app.filterByLetter('all')">Összes</button>
                                  ${'AÁBCDEÉFGHIÍJKLMNOÓÖŐPQRSTUÚÜŰVWXYZ'.split('').map(letter=>`<button type="button" class="alpha-button ${this.libraryLetter === letter ? 'active' : ''}" onclick="app.filterByLetter('${letter}')">${letter}</button>`).join('')}
                                </div>
                                <button type="button" class="btn btn-secondary" onclick="app.resetLibraryFilters()">Szűrők törlése</button>
                            </div>
                        </aside>
                        <div class="library-content">
                          <label id="library-search-row" class="library-search-row" ${this.librarySearchOpen ? '' : 'hidden'}>${window.CatalogView.icon('search')}<input id="library-search" type="search" placeholder="Cím, szerző, ISBN…" aria-label="Keresés a könyvtárban" value="${this.escapeHtml(this.libraryQuery)}" oninput="app.searchLibrary(this.value)"></label>
                          <div id="library-order-notice" role="status" hidden></div>
                          <div id="shelf-chips" hidden></div>
                          <div id="library-load-status" role="status" hidden></div>
                          <div id="books-list"></div>
                        </div>
                        <!-- End of content area -->

                        <aside class="library-detail-panel ${this.selectedBook ? 'open' : ''}" aria-label="Gyorsnézet">
                            <div class="mobile-panel-header">
                                <button type="button" class="mobile-panel-back" onclick="app.backToLibrary()">← Katalógus</button>
                                <h2>Elem adatai</h2>
                            </div>
                            ${detailPanel}
                        </aside>

                        <div id="book-form-container" class="book-form-container"></div>
                    </main>
                </div>
                <div class="library-mobile-actions" aria-label="Katalógusi műveletek">
                  <button type="button" onclick="app.toggleLibrarySearch()" aria-label="Keresés">${window.CatalogView.icon('search')}<span>Keresés</span></button>
                  <button type="button" class="library-add-action" onclick="app.showLibraryEntryMenu()">${window.CatalogView.icon('plus')}<span>Felvitel</span></button>
                  <button id="library-mobile-filter" type="button" onclick="app.toggleLibrarySidebar()" aria-label="Szűrők" aria-controls="library-sidebar" aria-expanded="${this.isLibrarySidebarOpen}">${window.CatalogView.icon('filter')}<span>Szűrők</span><span class="library-filter-dot" hidden></span></button>
                </div>
            </div>
        `;
    }

    renderDetailPanel(book) {
        const skin = layoutManager.active;
        const header = skin?.quickConfig?.header;
        const renderBlock = block => {
            if (block === 'type') {
                return this.renderTypeMetadataDetails(book.media_type, book.type_metadata || {}) +
                    (this.gameLibrary?.card(book) || '') + this.renderPhotoReceiptControl(book);
            }
            if (block === 'links') return this.renderLinksDetails(book.links);
            if (block === 'characters') {
                const rows = window.ItemRows.list('characters',book.characters);
                return rows ? '<h3>Szereplők és közreműködők</h3>' + rows : '';
            }
            const [heading, keys] = block;
            const entries = keys.split(' ').map(key => [key,book[key]]);
            const html = window.ItemDetails.previewFields(entries, heading, book.media_type);
            return skin?.format === 2 ? window.SkinFlow.section(skin,block,html) : html;
        };
        const layouts = layoutManager.getAvailableLayouts();
        const blocks = window.QuickView?.blocks() ?? layouts[layoutManager.getCurrentLayout()]?.quickView ?? layouts['dense-v1']?.quickView;
        if (!Array.isArray(blocks) || !window.ItemRows?.list || !window.ItemDetails?.previewFields) {
            return '<p role="alert">A gyorsnézet nem töltődött be. Frissítsd az oldalt.</p>';
        }

        const fields = {
            creator:'<div id="book-authors-section-panel" class="book-authors-section book-authors-readonly"></div>',
            mediaType:'<span class="media-type-badge">'+this.getMediaTypeLabel(book.media_type)+'</span>',
            title:'<h2 class="detail-panel-title">'+this.escapeHtml(book.title || 'Cím nélkül')+'</h2>'
        };
        return `
            <div class="detail-panel-scroll">
                <div class="book-detail-panel">
                    <div class="book-infobox">
                        <div class="book-cover-section">${this.renderBookCover(book)}</div>
                        <div class="book-info-section">
                            ${header ? header.fields.map(key=>fields[key]).join('') : fields.creator}
                            <button type="button" class="btn-close-panel" onclick="app.backToLibrary()" aria-label="Gyorsnézet bezárása">×</button>
                            ${header ? '' : fields.mediaType+fields.title}
                            ${!header && book.subtitle ? `<p class="subtitle">${this.escapeHtml(book.subtitle)}</p>` : ''}
                            <div ${header ? 'hidden' : ''} class="book-id ${book.collection_status !== false ? 'in-collection' : 'not-in-collection'}">
                                Tétel #${Number(book.id)}${book.legacy_index != null ? ` · Eredeti sorszám: ${this.escapeHtml(book.legacy_index)}` : ''}
                            </div>
                        </div>
                    </div>
                    <div class="book-detail-fields">
                        ${blocks.map(renderBlock).join('')}
                    </div>
                </div>
            </div>
            <div class="detail-panel-actions">
                ${window.ShelfTools?.actions(book) || ''}
                <button type="button" class="sheet-tool sheet-open" aria-haspopup="dialog" onclick="app.openItemSheet(${Number(book.id)})">Részletek <span aria-hidden="true">→</span></button>
            </div>
        `;
    }

    editGameLibrary(id) {
        const item = this.selectedBook;
        if (item?.id !== id || item.media_type !== 'game' || !this.gameLibrary) return;
        this.sheetRequest = null;
        const container = this.openModalContainer();
        container.innerHTML = `<article class="item-sheet" role="dialog" aria-modal="true" aria-labelledby="game-edit-title">
            <header class="sheet-bar"><button type="button" class="sheet-tool" data-game-close
                onclick="app.hideForm()" aria-label="Játékszerkesztő bezárása">←</button>
                <strong id="game-edit-title">${this.escapeHtml(item.title)}</strong></header>
            <div class="sheet-scroll">${this.gameLibrary.panel(item)}</div>
        </article>`;
        container.querySelector('[data-game-close]').focus();
        this.gameLibrary.open(item);
    }

    toggleItemActions(button) {
        const menu = document.getElementById('sheet-actions');
        menu.hidden = !menu.hidden;
        button.setAttribute('aria-expanded', String(!menu.hidden));
        if (!menu.hidden) menu.querySelector('button').focus();
    }

    async openItemSheet(id) {
        if (this.selectedBook?.id !== id) return;
        this.bookSelection = (this.bookSelection || 0) + 1;
        const generation = catalogClient.generation;
        const container = this.openModalContainer();
        const request = this.sheetRequest = {};
        const current = () => this.sheetRequest === request && this.selectedBook?.id === id &&
            generation === catalogClient.generation && container.isConnected && this.editingBookId === null;
        const read = async suffix => {
            const response = await catalogClient.fetch(`${API_BASE}/items/${id}${suffix}`, {background:true});
            if (!response.ok) throw new Error('Item detail unavailable');
            return response.json();
        };
        container.innerHTML = '<div class="form-container"><p role="status">Adatlap betöltése…</p><button class="sheet-tool" onclick="app.hideForm()">Bezárás</button></div>';
        container.querySelector('button').focus();
        const [record, metadata, credits] = await Promise.allSettled([read(''),read('/metadata'),read('/people')]);
        if (!current()) return;
        const retry = `<button class="sheet-tool" type="button" onclick="app.openItemSheet(${id})">Újrapróbálás</button>`;
        if (!record.value || !metadata.value) {
            container.innerHTML = `<div class="form-container"><p role="alert">Az adatlap nem tölthető be.</p>${retry}<button class="sheet-tool" onclick="app.hideForm()">Bezárás</button></div>`;
            container.querySelector('button').focus();
            return;
        }
        // Keep the freshly read row, including any covers added since browsing.
        const row = this.books.find(book => book.id === id) || this.selectedBook;
        const item = this.selectedBook = Object.assign(row, record.value, {type_metadata:metadata.value});
        container.innerHTML = window.ItemDetails.sheet(this,item);
        window.ItemDetails.bindTabs(container.querySelector('.item-sheet'));
        container.querySelector('[data-sheet-close]').focus();
        const warn = message => {
            container.querySelector('[data-sheet-warning]').innerHTML = message + retry;
        };
        if (credits.value) {
            if (!this.people.length && credits.value.length) await this.loadPeopleOnly({background:true});
            if (!current()) return;
            const section = container.querySelector('[data-sheet-credits]');
            if (section) section.innerHTML = this.creditList(credits.value) || (item.characters ? '' : 'Nincs megadott közreműködő.');
        } else {
            container.querySelector('[data-sheet-credits]')?.replaceChildren();
            warn('A közreműködők nem tölthetők be.');
        }
        if (item.media_type === 'game' && catalogClient.info?.game_library === 1) {
            const [game,owners] = await Promise.allSettled([read('/game'),read('/ownerships')]);
            if (!current()) return;
            if (!game.value || !owners.value) warn('A játékadatok hiányosak.');
            container.querySelector('[data-sheet-game]').innerHTML =
                window.ItemDetails.gameData(game.value, owners.value || [], this.books);
        }
    }

    renderDetailField(label, value) {
        if (value === null || value === undefined || value === '') return '';
        return `<p><strong>${this.escapeHtml(label)}:</strong> ${this.escapeHtml(String(value))}</p>`;
    }

    renderTypeMetadataDetails(mediaType, metadata) {
        const physicalVolume = this.renderPhysicalVolumeDetails(metadata?.physical_volume);
        const entries = Object.entries(metadata || {}).filter(([key, value]) =>
            key !== 'photo_save_receipt' && key !== 'physical_volume' &&
            value != null && String(value).trim()
        );
        if (entries.length === 0) return physicalVolume;
        return window.ItemDetails.previewFields(entries, this.getMediaTypeLabel(mediaType) + ' – részletek', mediaType) + physicalVolume;
    }

    renderPhysicalVolumeDetails(value) {
        let volume;
        try {
            volume = typeof value === 'string' ? JSON.parse(value) : value;
        } catch {
            return '';
        }
        if (!volume || typeof volume !== 'object' || Array.isArray(volume) ||
            !Number.isSafeInteger(volume.part_number) || !Number.isSafeInteger(volume.part_count) ||
            volume.part_number < 1 || volume.part_count < 2 || volume.part_number > volume.part_count) return '';
        const part = this.renderDetailField('Fizikai kötet', `${volume.part_number}/${volume.part_count}`);
        const setIsbn = [volume.set_isbn, volume.source_set_isbn]
            .find(isbn => typeof isbn === 'string' && isbn.trim());
        const isbn = this.renderDetailField('Készlet ISBN', setIsbn);
        const covers = [...new Set(Array.isArray(volume.source_cover_paths) ? volume.source_cover_paths : [])]
            .filter(path => {
                if (typeof path !== 'string' || !path.startsWith('covers/') || /[\u0000-\u001f\u007f]/.test(path)) return false;
                try {
                    catalogClient.mediaPath(path);
                    return true;
                } catch {
                    return false;
                }
            });
        const coverImages = covers.length ? `<p><strong>Az eredeti készlet borítói:</strong></p>
            <div class="cover-preview">${covers.map((path, index) =>
                `<img data-catalog-media="${this.escapeHtml(path)}" alt="Az eredeti készlet borítója ${index + 1}" class="cover-preview-img">`
            ).join('')}</div>` : '';
        return `<h3>Kötet adatai</h3>${part}${isbn}${coverImages}`;
    }

    renderPhotoReceiptControl(book) {
        if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(String(book.type_metadata?.photo_save_receipt || ''))) return '';
        return `<p><button type="button" class="btn btn-secondary" onclick="app.showPhotoSaveReceipt(${Number(book.id)})">Fotós felvitel eredete</button></p>`;
    }

    showPhotoSaveReceipt(bookId) {
        if (this.selectedBook?.id === bookId) this.photoReceipt.open(this.selectedBook);
    }

    renderLinksDetails(value) {
        const links = window.ItemRows.list('links', value, true);
        return links ? '<h3>Linkek</h3>' + links : '';
    }

    renderEditBookFormPanel(book) {
        // Simplified edit form for detail panel
        return `
            <div class="form-container">
                <h2>Edit Book: ${this.escapeHtml(book.title)}</h2>
                <form onsubmit="event.preventDefault(); app.updateBook(${Number(book.id)}, this); return false;">
                    ${this.renderMediaTypeSelect(book.media_type)}
                    <div class="form-group">
                        <label>Title *</label>
                        <input type="text" name="title" value="${this.escapeHtml(book.title || '')}" required>
                    </div>
                    <div class="form-group">
                        <label>Subtitle</label>
                        <input type="text" name="subtitle" value="${this.escapeHtml(book.subtitle || '')}">
                    </div>
                    <div class="form-group">
                        <label>ISBN</label>
                        <input type="text" name="isbn" value="${this.escapeHtml(book.isbn || '')}">
                    </div>
                    <div class="form-group">
                        <label>Publication Year</label>
                        <input type="number" name="publication_year" value="${this.escapeHtml(book.publication_year || '')}">
                    </div>
                    <div class="form-group">
                        <label>Publisher</label>
                        <input type="text" name="publisher" value="${this.escapeHtml(book.publisher || '')}">
                    </div>
                    <div class="form-group">
                        <label>Language</label>
                        <input type="text" name="language" value="${this.escapeHtml(book.language || '')}">
                    </div>
                    <div class="form-group">
                        <label>Format</label>
                        <input type="text" name="format" placeholder="e.g., Hardcover, Paperback" value="${this.escapeHtml(book.format || '')}">
                    </div>
                    <div class="form-group">
                        <label>Page Count</label>
                        <input type="number" name="pages" value="${this.escapeHtml(book.pages || '')}">
                    </div>
                    <div class="form-group">
                        <label>My Rating</label>
                        <input type="number" name="rating" min="0" max="10" value="${this.escapeHtml(book.rating || '')}">
                    </div>
                    <div class="form-group">
                        <label>Notes</label>
                        <textarea name="notes" rows="3">${this.escapeHtml(book.notes || '')}</textarea>
                    </div>
                    <div class="form-group">
                        <label>Acquisition Date</label>
                        <input type="date" name="acquisition_date" value="${this.escapeHtml(book.acquisition_date || '')}">
                    </div>
                    <div class="form-group">
                        <label>Acquisition Source</label>
                        <input type="text" name="acquisition_source" placeholder="e.g., Library, Bookstore, Gift" value="${this.escapeHtml(book.acquisition_source || '')}">
                    </div>
                    <div class="form-group">
                        <label>Acquisition Price</label>
                        <input type="text" name="acquisition_price" placeholder="e.g., $19.99" value="${this.escapeHtml(book.acquisition_price || '')}">
                    </div>

                    <div id="edit-book-authors-section" class="book-authors-section">
                        <!-- Authors section for edit in panel -->
                    </div>

                    <div class="form-actions">
                        <button type="submit" class="btn btn-primary">Update Book</button>
                        <button type="button" class="btn btn-secondary" onclick="app.cancelEdit()">
                            Cancel
                        </button>
                    </div>
                </form>
            </div>
        `;
    }

    renderBookDetail(book) {
        const isEditing = this.editingBookId === book.id;

        if (isEditing) {
            return this.renderEditBookForm(book);
        }

        return `
            <div class="page library-page">
                <div class="page-header">
                    <button class="btn btn-secondary" onclick="app.backToLibrary()">
                        ← Back to Library
                    </button>
                </div>

                <div class="book-detail">
                    <div class="book-cover-section">
                        ${this.renderBookCover(book)}
                    </div>
                    <div class="book-info-section">
                        <h1>${this.escapeHtml(book.title)}</h1>
                        ${book.subtitle ? `<p class="subtitle">${this.escapeHtml(book.subtitle)}</p>` : ''}

                    <div id="book-authors-section" class="book-authors-section book-authors-readonly">
                        <!-- Read-only authors list loaded here -->
                    </div>

                    <div class="book-detail-fields">
                        <!-- Main Info -->
                        <h3>Main Information</h3>
                        ${book.genre ? `<p><strong>Genre:</strong> ${this.escapeHtml(book.genre)}</p>` : ''}
                        ${book.publication_year ? `<p><strong>Year:</strong> ${this.escapeHtml(book.publication_year)}</p>` : ''}
                        ${book.publisher ? `<p><strong>Publisher:</strong> ${this.escapeHtml(book.publisher)}</p>` : ''}
                        ${book.language ? `<p><strong>Language:</strong> ${this.escapeHtml(book.language)}</p>` : ''}
                        ${book.format ? `<p><strong>Format:</strong> ${this.escapeHtml(book.format)}</p>` : ''}
                        ${book.pages ? `<p><strong>Pages:</strong> ${this.escapeHtml(book.pages)}</p>` : ''}
                        ${book.isbn ? `<p><strong>ISBN:</strong> ${this.escapeHtml(book.isbn)}</p>` : ''}
                        ${book.legacy_index ? `<p><strong>Legacy Index:</strong> ${this.escapeHtml(book.legacy_index)}</p>` : ''}
                        ${book.collection_status !== false ? `<p><strong>Status:</strong> In Collection</p>` : `<p><strong>Status:</strong> Not In Collection</p>`}
                        ${book.location ? `<p><strong>Location:</strong> ${this.escapeHtml(book.location)}</p>` : ''}
                        ${book.quantity ? `<p><strong>Quantity:</strong> ${this.escapeHtml(book.quantity)}</p>` : ''}

                        <!-- Details -->
                        ${(book.series || book.edition || book.original_title || book.width || book.height || book.width_mm || book.height_mm || book.thickness_mm || book.weight_g) ? `
                        <h3>Publication Details</h3>
                        ${book.series ? `<p><strong>Series:</strong> ${this.escapeHtml(book.series)}</p>` : ''}
                        ${book.issue_no ? `<p><strong>Issue No.:</strong> ${this.escapeHtml(book.issue_no)}</p>` : ''}
                        ${book.edition ? `<p><strong>Edition:</strong> ${this.escapeHtml(book.edition)}</p>` : ''}
                        ${book.printed_by ? `<p><strong>Printed By:</strong> ${this.escapeHtml(book.printed_by)}</p>` : ''}
                        ${book.width ? `<p><strong>Width:</strong> ${this.escapeHtml(book.width)}</p>` : ''}
                        ${book.height ? `<p><strong>Height:</strong> ${this.escapeHtml(book.height)}</p>` : ''}
                        ${this.renderDetailField('Cover width (mm)', book.width_mm)}
                        ${this.renderDetailField('Height (mm)', book.height_mm)}
                        ${this.renderDetailField('Spine thickness (mm)', book.thickness_mm)}
                        ${this.renderDetailField('Weight (g)', book.weight_g)}
                        ${book.original_title ? `<p><strong>Original Title:</strong> ${this.escapeHtml(book.original_title)}</p>` : ''}
                        ${book.original_publisher ? `<p><strong>Original Publisher:</strong> ${this.escapeHtml(book.original_publisher)}</p>` : ''}
                        ${book.original_publish_date ? `<p><strong>Original Publish Date:</strong> ${this.escapeHtml(book.original_publish_date)}</p>` : ''}
                        ${book.extras ? `<p><strong>Extras:</strong> ${this.escapeHtml(book.extras)}</p>` : ''}
                        ` : ''}

                        <!-- Personal -->
                        ${(book.owner || book.condition || book.tags) ? `
                        <h3>Personal Information</h3>
                        ${book.owner ? `<p><strong>Owner:</strong> ${this.escapeHtml(book.owner)}</p>` : ''}
                        ${book.acquisition_date ? `<p><strong>Acquired:</strong> ${this.escapeHtml(book.acquisition_date)}</p>` : ''}
                        ${book.acquisition_source ? `<p><strong>Source:</strong> ${this.escapeHtml(book.acquisition_source)}</p>` : ''}
                        ${book.condition ? `<p><strong>Condition:</strong> ${this.escapeHtml(book.condition)}</p>` : ''}
                        ${book.signed_by ? `<p><strong>Signed By:</strong> ${this.escapeHtml(book.signed_by)}</p>` : ''}
                        ${book.acquisition_price ? `<p><strong>Cover Price:</strong> ${this.escapeHtml(book.acquisition_price)}</p>` : ''}
                        ${book.current_value ? `<p><strong>Current Value:</strong> ${this.escapeHtml(book.current_value)}</p>` : ''}
                        ${book.read_it ? `<p><strong>Read:</strong> Yes</p>` : `<p><strong>Read:</strong> No</p>`}
                        ${book.reading_dates ? `<p><strong>Reading Dates:</strong> ${this.escapeHtml(book.reading_dates)}</p>` : ''}
                        ${book.tags ? `<p><strong>Tags:</strong> ${this.escapeHtml(book.tags)}</p>` : ''}
                        ${book.subjects ? `<p><strong>Subjects:</strong> ${this.escapeHtml(book.subjects)}</p>` : ''}
                        ` : ''}

                        <!-- Plot & Notes -->
                        ${(book.rating || book.plot || book.notes) ? `
                        <h3>Plot & Notes</h3>
                        ${book.rating ? `<p><strong>Rating:</strong> ${this.escapeHtml(book.rating)}/10</p>` : ''}
                        ${book.plot ? `<p><strong>Plot:</strong> ${this.escapeHtml(book.plot)}</p>` : ''}
                        ${book.notes ? `<p><strong>Notes:</strong> ${this.escapeHtml(book.notes)}</p>` : ''}
                        ` : ''}
                    </div>

                    <div class="book-actions">
                        <button class="btn btn-primary" onclick="app.startEditItem(${Number(book.id)})">
                            ✎ Edit Item
                        </button>
                        <button class="btn btn-danger" onclick="app.deleteBook(${Number(book.id)})">
                            🗑 Delete Item
                        </button>
                    </div>
                </div>
            </div>
        `;
    }

    // Overview, people and import controllers are installed by whole-app.js.

    async loadCreators(signal) {
        if (catalogClient.info?.creator_summary !== 1) return {state: 'unsupported'};
        try {
            const response = await catalogClient.fetch('/api/items/creator-summary', {quiet:true, background:true, signal, timeout:8000});
            if (!response.ok) return {state: 'error'};
            const {items} = await response.json();
            return {state: 'ready', names: new Map(items.map(item => [item.item_id, item.creator]))};
        } catch (_) {
            return {state: 'error'};
        }
    }

    async loadBooks() {
        this.shelfRequest?.abort();
        this.loadedShelf = null;
        const controller = this.shelfRequest = new AbortController();
        const revision = this.renderRevision;
        const generation = catalogClient.generation;
        const current = () => revision === this.renderRevision && generation === catalogClient.generation &&
            !controller.signal.aborted && catalogClient.state === 'ready';
        const remote = catalogClient.mode === 'remote';
        const status = document.getElementById('library-load-status');
        const showStatus = text => {
            if (!status || !current()) return;
            status.hidden = !text;
            status.textContent = text;
        };
        showStatus('Katalógus betöltése…');
        let received = 0;
        try {
            // Keep a slow list read local to the shelf. Authentication failures still end the session.
            const response = await catalogClient.fetch(`${API_BASE}/items`, {
                background:remote, signal:controller.signal,
                onProgress:bytes => {
                    if (bytes - received < 512 * 1024) return;
                    received = bytes;
                    showStatus('Katalógus betöltése… ' + (bytes / 1048576).toFixed(1) + ' MiB');
                }
            });
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            const rows = await response.json();
            if (!current()) return;
            const books = catalogClient.info?.shelf_tools === 1
                ? await window.ShelfTools.load(rows, controller.signal) : rows;
            if (!current()) return;
            if (!Array.isArray(books)) throw new Error('Invalid catalog list');
            if (window.SkinFlow) {
                const supported = response.headers?.get('X-Catalog-Features')?.split(/[, ]+/).includes('summary.byType/1');
                this.summaries = new window.SkinFlow.Summaries(!!supported,async ids => {
                    const result = await catalogClient.fetch(API_BASE+'/item-summaries?ids='+ids.join(','),
                        {background:true,timeout:8000});
                    return result.ok ? result.json() : [];
                });
            }
            this.books = books;
            if (this.selectedBook && !books.some(row => row.id === this.selectedBook.id)) {
                this.backToLibrary();
                document.querySelector('.library-detail-panel')?.replaceChildren();
            }
            this.creatorState = catalogClient.info?.creator_summary === 1 ? 'loading' : 'unsupported';
            // Avoid two paints for fast summaries, but never block the shelf on optional data.
            const pending = Promise.all([this.loadCreators(controller.signal), this.refreshGameLibrary(false, controller.signal)]);
            const preview = setTimeout(() => {
                if (!current() || this.books !== books) return;
                showStatus('');
                this.displayBooks();
                this.syncLibraryPanels();
            }, 200);
            const [labels] = await pending.finally(() => clearTimeout(preview));
            if (!current() || this.books !== books) return;
            this.creatorState = labels.state;
            for (const book of books) book.creator = labels.names?.get(book.id);
            this.loadedShelf = generation;
            showStatus('');
            const focusedCard = document.activeElement?.closest?.('#books-list .book-card')?.dataset;
            const focusedItem = focusedCard?.flowId || focusedCard?.itemId;
            this.displayBooks();
            if (focusedItem) {
                const id = Number(focusedItem);
                document.querySelector(`#books-list [data-item-id="${id}"], #books-list [data-flow-id="${id}"]`)?.focus({preventScroll:true});
            }
        } catch (error) {
            if (!current()) return;
            console.error('Shelf load failed', error.name);
            if (catalogClient.info?.shelf_tools === 1) {
                this.books = [];
                this.selectedBook = null;
                const count = document.getElementById('library-item-count');
                if (count) count.textContent = '…';
                document.getElementById('shelf-chips')?.replaceChildren();
                document.getElementById('books-list')?.replaceChildren();
                document.querySelector('.library-detail-panel')?.replaceChildren();
                document.querySelector('.library-detail-panel')?.classList.remove('open');
                this.syncLibraryPanels();
            }
            const message = error.name === 'AbortError'
                ? 'A katalógus betöltése túllépte az időkorlátot.'
                : 'A katalógus nem tölthető be. Ellenőrizd a kapcsolatot.';
            if (status) {
                showStatus(message + ' ');
                const retry = document.createElement('button');
                retry.type = 'button';
                retry.className = 'btn';
                retry.textContent = 'Újrapróbálás';
                retry.onclick = () => this.loadBooks();
                status.append(retry);
            }
        }
    }

    async refreshGameLibrary(render = true, signal) {
        const books = this.books;
        const revision = this.renderRevision;
        const generation = catalogClient.generation;
        const request = this.gameSummaryRequest = (this.gameSummaryRequest || 0) + 1;
        const current = () => generation === catalogClient.generation && revision === this.renderRevision &&
            !signal?.aborted && request === this.gameSummaryRequest && books === this.books;
        for (const book of books) delete book.game_summary;
        if (!books.some(book => book.media_type === 'game')) {
            this.gameLibrarySummaryState = 'idle';
            this.syncGameLibraryFilters();
            return true;
        }
        if (catalogClient.info?.game_library_ui !== 1) {
            this.gameLibrarySummaryState = 'unsupported';
            this.syncGameLibraryFilters();
            return false;
        }
        this.gameLibrarySummaryState = 'loading';
        this.syncGameLibraryFilters();
        try {
            const response = await catalogClient.fetch('/api/game-library/summary', {quiet:true, background:true, signal, timeout:8000});
            if (!response.ok) throw new Error('Game summary unavailable');
            const summary = await response.json();
            if (!current()) return false;
            if (!Array.isArray(summary.items)) throw new Error('Invalid game summary');
            const byId = new Map(summary.items.map(item => [item.item_id, item]));
            window.ShelfTools?.limitGameReferences(books, byId);
            for (const book of books) if (book.media_type === 'game') book.game_summary = byId.get(book.id);
            this.gameLibrarySummaryState = books.some(book => book.media_type === 'game' && !book.game_summary) ? 'error' : 'ready';
        } catch (_) {
            if (!current()) return false;
            this.gameLibrarySummaryState = 'error';
        }
        this.syncGameLibraryFilters();
        if (render && this.currentPage === 'library') this.displayBooks();
        return this.gameLibrarySummaryState === 'ready';
    }

    syncGameLibraryFilters() {
        const container = document.getElementById('game-library-filters');
        if (!container) return;
        const relevant = ['all', 'game'].includes(this.currentMediaTypeFilter) && this.books.some(book => book.media_type === 'game');
        container.hidden = !relevant;
        if (!relevant) return;
        if (this.gameLibrarySummaryState !== 'ready') {
            const messages = {
                loading: 'Játékadatok betöltése…',
                unsupported: 'A bolti és DLC-szűrőkhöz frissíteni kell a szervert.',
                error: 'A bolti és DLC-szűrők adatai nem tölthetők be.'
            };
            container.innerHTML = `<p role="status">${messages[this.gameLibrarySummaryState] || 'Játékadatok betöltése…'}</p>${this.gameLibrarySummaryState === 'error' ? '<button type="button" class="btn" onclick="app.loadBooks()">Újrapróbálás</button>' : ''}`;
            return;
        }
        const focusId = container.contains?.(document.activeElement) ? document.activeElement?.id : null;
        const options = window.CatalogView.gameFilterOptions(this.books);
        if (window.ShelfTools?.enabled()) {
            const platforms = this.books.filter(book=>book.media_type === 'game')
                .map(book=>book.shelf?.meta.platform?.trim()).filter(Boolean);
            options.platforms = [...new Set([...options.platforms,...platforms])].sort((a,b)=>a.localeCompare(b,'hu'));
        }
        const choices = (values, selected, all) => [['', all], ...[...new Set([...values, ...(selected ? [selected] : [])])].map(value => [value, value])]
            .map(([value, label]) => `<option value="${this.escapeHtml(value)}"${value === selected ? ' selected' : ''}>${this.escapeHtml(label)}</option>`).join('');
        container.innerHTML = `<fieldset><legend>Játékok: bolt, platform és DLC</legend>
            <label class="library-owned-filter">Bolt<select id="game-store-filter" onchange="app.setGameLibraryFilter('store',this.value)">${choices(options.stores, this.gameStoreFilter, 'Minden bolt')}</select></label>
            <label class="library-owned-filter">Platform<select id="game-platform-filter" onchange="app.setGameLibraryFilter('platform',this.value)">${choices(options.platforms, this.gamePlatformFilter, 'Minden platform')}</select></label>
            <label class="library-owned-filter">Játék / DLC<select id="game-kind-filter" onchange="app.setGameLibraryFilter('kind',this.value)">${[['all','Minden játék és DLC'],['base','Alapjátékok'],['dlc','Minden DLC'],['linked','Alapjátékhoz kapcsolt DLC'],['unlinked','Még nem kapcsolt DLC']].map(([value, label]) => `<option value="${value}"${value === this.gameKindFilter ? ' selected' : ''}>${label}</option>`).join('')}</select></label>
            <p class="help-text">A bolt és a platform ugyanarra a birtoklásra vonatkozik.</p>
        </fieldset>`;
        if (focusId) document.getElementById(focusId)?.focus();
    }

    setGameLibraryFilter(field, value) {
        const names = {store: 'gameStoreFilter', platform: 'gamePlatformFilter', kind: 'gameKindFilter'};
        if (!names[field] || this.gameLibrarySummaryState !== 'ready') return;
        if (field === 'kind' && !['all', 'base', 'dlc', 'linked', 'unlinked'].includes(value)) return;
        this[names[field]] = String(value);
        this.displayBooks();
    }

    displayBooks() {
        const container = document.getElementById('books-list');

        // If container doesn't exist (e.g., in detail view), skip rendering
        if (!container) {
            console.log('books-list container not found, skipping displayBooks');
            return;
        }

        const {sort, direction} = this.libraryOrder || window.CatalogView.orders[0];
        const filters = {
            mediaType: this.currentMediaTypeFilter, query: this.libraryQuery,
            letter: this.libraryLetter, owned: this.libraryOwnedOnly, ownership: this.libraryOwnership, sort, direction,
            ...(this.gameLibrarySummaryState === 'ready' && ['all', 'game'].includes(this.currentMediaTypeFilter)
                ? {gameStore: this.gameStoreFilter, gamePlatform: this.gamePlatformFilter, gameKind: this.gameKindFilter} : {})
        };
        const shelf = window.ShelfTools?.enabled() ? window.ShelfTools : null;
        const key = JSON.stringify([filters, shelf?.key()]);
        if (key !== this.libraryPageKey) {
            this.libraryPageKey = key;
            this.libraryPage = 1;
            this.scrollLibraryToTop();
        }
        const results = shelf ? shelf.select(this, filters) : window.CatalogView.select(this.books, filters);
        const page = window.CatalogView.pageOf(results, this.libraryPage);
        this.libraryPage = page.current;
        this.showLibraryOrderNotice();
        const filterDot = document.querySelector('.library-filter-dot');
        if (filterDot) filterDot.hidden = !(shelf?.active() || this.currentMediaTypeFilter !== 'all' || this.libraryQuery ||
            this.libraryLetter !== 'all' || this.libraryOwnedOnly || (this.libraryOwnership && this.libraryOwnership !== 'all') ||
            (this.gameLibrarySummaryState === 'ready' && (this.gameStoreFilter || this.gamePlatformFilter || this.gameKindFilter !== 'all')));

        const itemCount = document.getElementById('library-item-count');
        if (itemCount) {
            itemCount.textContent = results.length;
        }

        if (results.length === 0) {
            container.innerHTML = this.books.length || shelf?.active()
                ? '<div class="empty-state"><h3>Nincs találat</h3><p>Módosítsd a keresést vagy a szűrőket.</p><button type="button" class="btn btn-secondary" onclick="app.resetLibraryFilters()">Szűrők törlése</button></div>'
                : '<div class="empty-state"><h3>A katalógus még üres</h3><p>A Felvitel gombbal hozzáadhatod az első elemet.</p></div>';
            return;
        }

        const skin = typeof layoutManager !== 'undefined' && layoutManager.active;
        const flow = skin?.format === 2;
        const display = flow && layoutManager.library.display(skin.id);
        const cardOrder = typeof layoutManager !== 'undefined' && layoutManager.active?.library.card;
        const booksHtml = page.items.map(book => {
            if (flow) return window.SkinFlow.card(skin,book,this.renderBookCoverSmall(book),display,
                this.summaries?.records.get(book.id)?.value);
            const creator = window.CatalogView.creator(book);
            const inCollection = book.collection_status !== false;
            const collectionMarker = `<span class="collection-marker ${inCollection ? 'in-collection' : 'not-in-collection'}" aria-label="${inCollection ? 'Saját példány' : 'Nincs meg'}">${inCollection ? '✓' : '−'}</span>`;
            const extraFields = window.CatalogView.fields(book).map(([label,value]) => `<span class="book-extra-field"><span class="book-extra-label">${label}</span> <span class="book-extra-value">${this.escapeHtml(value)}</span></span>`).join('');
            const lines = {
                badge:`<span class="media-type-badge">${this.getMediaTypeLabel(book.media_type)}</span>`,
                game:this.gameLibrary?.card(book) || '',
                title:`<h3 class="book-title">${this.escapeHtml(book.title)}</h3>`,
                subtitle:book.subtitle ? `<p class="book-subtitle">${this.escapeHtml(book.subtitle)}</p>` : '',
                creator:creator ? `<p class="book-authors">${this.escapeHtml(creator)}</p>` : '',
                year:book.publication_year ? `<p class="book-year">${this.escapeHtml(book.publication_year)}</p>` : '',
                extra:`<span class="book-extra-fields">${extraFields || '<span class="book-extra-field">További adatok nincsenek megadva</span>'}</span>`
            };

            return `
            <button type="button" class="book-card" data-item-id="${Number(book.id)}" onclick="app.viewBook(${Number(book.id)})">
                <div class="book-cover">
                    ${this.renderBookCoverSmall(book)}
                </div>
                <div class="book-info">
                    ${(cardOrder || Object.keys(lines)).map(key => lines[key]).join('')}
                </div>
                ${collectionMarker}
            </button>
        `}).join('');

        const pager = position => page.pages <= 1 ? '' : `
            <nav class="library-pages" aria-label="Lapozás ${position === 'top' ? 'felül' : 'alul'}">
                <button type="button" class="btn" aria-label="Előző oldal" onclick="app.goToLibraryPage(${page.current - 1})" ${page.current === 1 ? 'disabled' : ''}>←</button>
                <span aria-live="polite">${page.offset + 1}–${page.offset + page.items.length} / ${results.length}</span>
                <select aria-label="Oldal" onchange="app.goToLibraryPage(Number(this.value))">
                    ${Array.from({length: page.pages}, (_, i) => `<option value="${i + 1}"${i + 1 === page.current ? ' selected' : ''}>${i + 1}. oldal</option>`).join('')}
                </select>
                <button type="button" class="btn" aria-label="Következő oldal" onclick="app.goToLibraryPage(${page.current + 1})" ${page.current === page.pages ? 'disabled' : ''}>→</button>
            </nav>`;
        const gridClass = flow ? 'flow-grid' : 'books-grid';
        container.innerHTML = `${pager('top')}<div class="${gridClass}">${booksHtml}</div>${pager('bottom')}`;
        shelf?.decorate(container);
        if (flow) {
            const grid = container.querySelector('.flow-grid');
            const host = container.closest('.library-content');
            host.style.background = '';
            this.repaintFlow = window.SkinFlow.mount(host,grid,skin,display,id=>this.viewBook(id));
            const choice = window.SkinFlow.findNode(skin.library.card.layout,'byType');
            const summaries = this.summaries, generation = catalogClient.generation;
            summaries?.fill(page.items,choice,grid,()=>this.summaries === summaries && generation === catalogClient.generation);
            this.markFlowSelection(this.selectedBook?.id);
        }
    }

    markFlowSelection(id) {
        const previous = document.querySelector('#books-list [aria-current="true"]');
        previous?.removeAttribute('aria-current');
        const button = document.querySelector('[data-flow-id="'+Number(id)+'"]');
        button?.setAttribute('aria-current','true');
        return previous;
    }

    scrollLibraryToTop() {
        const content = document.querySelector('.library-content');
        if (content) content.scrollTop = 0;
    }

    goToLibraryPage(page) {
        this.libraryPage = page;
        this.displayBooks();
        this.scrollLibraryToTop();
        document.querySelector('#books-list .book-card')?.focus({preventScroll: true});
    }

    async viewBook(bookId) {
        if (this.gameLibrary?.context && this.hideForm() === false) return;
        const revision = this.renderRevision;
        const generation = catalogClient.generation;
        const selection = this.bookSelection = (this.bookSelection || 0) + 1;
        const book = this.books.find(b => b.id === bookId);
        if (book) {
            try {
                const response = await catalogClient.fetch(`${API_BASE}/items/${bookId}/metadata`);
                book.type_metadata = response.ok ? await response.json() : {};
            } catch (error) {
                console.error('Failed to load type-specific metadata:', error);
                book.type_metadata = {};
            }
            if (revision !== this.renderRevision || generation !== catalogClient.generation || selection !== this.bookSelection || this.currentPage !== 'library') return;
            this.selectedBook = book;
            this.editingBookId = null;

            // Update detail panel content without re-rendering the whole page
            this.updateDetailPanel(book);
            if (layoutManager.active?.format === 2) {
                this.markFlowSelection(book.id);
                if (!this.isMobileTimeline()) document.querySelector('.library-detail-panel .btn-close-panel')?.focus({preventScroll:true});
            }

            // Load authors for this book
            await this.loadBookAuthors(bookId);
        }
    }

    updateDetailPanel(book) {
        const detailPanel = document.querySelector('.library-detail-panel');
        if (detailPanel) {
            // Release the shared sheet's inert snapshot before detail takes
            // ownership, including metadata that completes after Menu opened.
            if (this.isMobileTimeline()) window.CatalogShell?.closePanel(false);
            // Render the detail panel content
            detailPanel.innerHTML = `<div class="mobile-panel-header">
                <button type="button" class="mobile-panel-back" onclick="app.backToLibrary()">← Katalógus</button>
                <h2>Elem adatai</h2>
            </div>${this.renderDetailPanel(book)}`;

            // Add open class to show the panel with slide animation
            detailPanel.classList.add('open');
            if (this.isLibrarySidebarOpen && this.isMobileTimeline()) this.toggleLibrarySidebar();
            this.syncLibraryPanels();
            if (this.isMobileTimeline()) detailPanel.querySelector('.mobile-panel-back')?.focus();
        }
    }

    backToLibrary() {
        if (this.gameLibrary?.confirmLeave && !this.gameLibrary.confirmLeave()) return false;
        if (this.isMobileTimeline() && this.editingBookId !== null
            && !window.confirm('Elveted a módosításokat és visszatérsz a katalógushoz?')) return false;
        this.gameLibrary?.close();
        if (this.photoReceipt?.active) this.hideForm();
        this.bookSelection = (this.bookSelection || 0) + 1;
        this.selectedBook = null;
        this.editingBookId = null;

        // Close detail panel without re-rendering the whole page
        const detailPanel = document.querySelector('.library-detail-panel');
        if (detailPanel) {
            detailPanel.classList.remove('open');
        }
        this.syncLibraryPanels();
        if (layoutManager.active?.format === 2) this.markFlowSelection(null)?.focus({preventScroll:true});
        return true;
    }

    async startEditItem(itemId) {
        if (this.gameLibrary?.confirmLeave && !this.gameLibrary.confirmLeave()) return;
        this.gameLibrary?.close();
        const item = this.books.find(candidate => candidate.id === itemId);
        if (!item) return;

        const request = this.editRequest = {catalog:catalogClient.catalogIdentity};
        const generation = catalogClient.generation;
        const current = () => this.editRequest === request && catalogClient.generation === generation;
        this.pendingImportedCoverPathEdit = null;

        let metadata;
        try {
            const response = await catalogClient.fetch(`${API_BASE}/items/${itemId}/metadata`);
            if (!response.ok) throw new Error('Item metadata unavailable');
            metadata = await response.json();
        } catch {
            if (current()) alert('Az adatok nem tölthetők be szerkesztéshez. Próbáld újra.');
            return;
        }
        if (!current()) return;
        const activeTab = document.querySelector('.item-sheet [data-sheet-tab][aria-selected="true"]')?.dataset.sheetTab;
        this.editingBookId = itemId;
        const itemData = { ...metadata, ...item };
        // A movie can store the original title independently in both sources.
        if (item.media_type === 'movie') itemData.original_title = metadata.original_title ?? item.original_title;
        const tabs = this.getTabsForMediaType(item.media_type);
        const firstTab = Math.max(0, tabs.findIndex(tab => tab.id === activeTab));
        const tabButtons = tabs.map((tab, index) =>
            `<button type="button" class="tab-button ${index === firstTab ? 'active' : ''}"
                     onclick="app.switchTab('${tab.id}')">${tab.label}</button>`
        ).join('');
        const tabContents = tabs.map((tab, index) => {
            let content;
            if (tab.id === 'covers') {
                content = this.getCoversTabContent();
            } else {
                content = this.getTabContent(tab.id, item.media_type, itemData);
                content = content.replace(
                    'id="item-contributors-section"',
                    'id="edit-item-contributors-section"'
                );
            }
            return `
                <div id="${tab.id}-tab" class="tab-content ${index === firstTab ? 'active' : ''}">
                    ${content}
                </div>
            `;
        }).join('');

        const preservedFields = [
            'subtitle', 'isbn', 'genre', 'location', 'quantity', 'authors',
            'publication_year', 'publisher', 'language', 'country', 'format',
            'pages', 'series', 'issue_no', 'edition', 'printed_by', 'width',
            'height', 'original_title', 'original_subtitle', 'original_publisher',
            'original_publish_date', 'original_country', 'original_language',
            'extras', 'owner', 'condition', 'signed_by', 'current_value',
            'reading_dates', 'tags', 'acquisition_date', 'acquisition_source',
            'acquisition_price', 'rating', 'plot', 'notes',
            'covers', 'subjects'
        ].map(field => `
            <input type="hidden" name="${field}" value="${this.escapeHtml(item[field] ?? '')}">
        `).join('');

        const container = this.openModalContainer();
        container.innerHTML = `
            <div class="form-container">
                <div class="modal-header-actions">
                    <h2>${this.escapeHtml(item.title)} – szerkesztés</h2>
                    ${item.media_type === 'book' ? `
                        <button type="button" class="btn btn-secondary"
                                onclick="app.showEditBookSearch(${Number(item.id)})">Search metadata</button>
                    ` : ''}
                </div>
                <div class="tabs">${tabButtons}</div>
                <form id="edit-item-form"
                      onsubmit="event.preventDefault(); app.updateBook(${Number(item.id)}, this); return false;">
                    ${tabContents}
                    ${preservedFields}
                </form>
                <div class="form-actions">
                    <button type="button" class="btn btn-primary" data-edit-save
                            onclick="document.getElementById('edit-item-form').requestSubmit()">Mentés</button>
                    <button type="button" class="btn btn-secondary" onclick="app.hideForm()">Cancel</button>
                </div>
            </div>
        `;
        const form = container.querySelector('#edit-item-form');
        const submit = container.querySelector('[data-edit-save]');
        submit.disabled = true;
        form.initialValues = new FormData(form);
        this.bindMediaType(form, item, metadata);
        form.initialCovers = item.covers;
        this.mountCovers(form, item.media_type, item.id, item.item_instance);
        if (activeTab === 'covers' && this.coverManager?.state === 'idle') this.coverManager.load();
        const picker = container.querySelector('.section-picker select');
        const focus = firstTab ? (picker?.offsetWidth ? picker : container.querySelector('.tab-button.active')) : form.querySelector('input[name="title"]');
        focus.focus({preventScroll:true});
        try {
            await this.loadContributorsForEdit(itemId);
            if (current()) submit.disabled = false;
        } catch {
            if (current()) alert('A közreműködők nem tölthetők be. Zárd be és nyisd meg újra az adatlapot.');
        }
    }

    startEditBook(bookId) {
        const book = this.books.find(b => b.id === bookId);
        if (!book) return;

        this.editingBookId = bookId; // Set the editing book ID

        // Add modal overlay
        const overlay = document.createElement('div');
        overlay.className = 'modal-overlay';
        overlay.onclick = () => this.hideForm();
        document.body.appendChild(overlay);

        const container = document.getElementById('book-form-container');
        container.classList.add('active');
        const editBanner = this.editAutofillSourceLabel
            ? `<div class="autofill-banner">Autofilled from ${this.escapeHtml(this.editAutofillSourceLabel)}. Review changes before saving.</div>`
            : '';
        container.innerHTML = `
            <div class="form-container">
                <div class="modal-header-actions">
                    <h2>Edit Book: ${this.escapeHtml(book.title)}</h2>
                    <button type="button" class="btn btn-secondary" onclick="app.showEditBookSearch(${Number(book.id)})">Search metadata</button>
                </div>
                <div id="edit-autofill-banner">
                    ${editBanner}
                </div>

                <!-- Tab Navigation -->
                <div class="tabs">
                    <button class="tab-button active" onclick="app.switchTab('main')">Main</button>
                    <button class="tab-button" onclick="app.switchTab('details')">Details</button>
                    <button class="tab-button" onclick="app.switchTab('personal')">Personal</button>
                    <button class="tab-button" onclick="app.switchTab('credits')">Credits</button>
                    <button class="tab-button" onclick="app.switchTab('plot-notes')">Plot & Notes</button>
                    <button class="tab-button" onclick="app.switchTab('covers')">Borítók</button>
                    <button class="tab-button" onclick="app.switchTab('links')">Links</button>
                </div>

                <form id="edit-book-form" onsubmit="event.preventDefault(); app.updateBook(${Number(book.id)}, this); return false;">
                    ${this.renderMediaTypeSelect(book.media_type)}

                    <!-- Main Tab -->
                    <div id="main-tab" class="tab-content active">
                        <div class="form-group">
                            <label>Title *</label>
                            <input type="text" name="title" value="${this.escapeHtml(book.title || '')}" required>
                        </div>
                        <!-- Authors section in Main tab -->
                        <div id="edit-book-authors-section" class="book-authors-section book-authors-edit">
                            <!-- Editable authors list loaded here -->
                        </div>
                        <div class="form-group">
                            <label>Subtitle</label>
                            <input type="text" name="subtitle" value="${this.escapeHtml(book.subtitle || '')}">
                        </div>
                        <div class="form-group">
                            <label>ISBN</label>
                            <input type="text" name="isbn" value="${this.escapeHtml(book.isbn || '')}">
                        </div>
                        <div class="form-group">
                            <label>Genre</label>
                            <input type="text" name="genre" value="${this.escapeHtml(book.genre || '')}">
                        </div>
                        <div class="form-group">
                            <label>Publication Year</label>
                            <input type="number" name="publication_year" value="${this.escapeHtml(book.publication_year || '')}">
                        </div>
                        <div class="form-group">
                            <label>Publisher</label>
                            <input type="text" name="publisher" value="${this.escapeHtml(book.publisher || '')}">
                        </div>
                        <div class="form-group">
                            <label>Language</label>
                            <input type="text" name="language" value="${this.escapeHtml(book.language || '')}">
                        </div>
                        <div class="form-group">
                            <label>Format</label>
                            <input type="text" name="format" placeholder="e.g., Hardcover, Paperback" value="${this.escapeHtml(book.format || '')}">
                        </div>
                        <div class="form-group">
                            <label>Page Count</label>
                            <input type="number" name="pages" value="${this.escapeHtml(book.pages || '')}">
                        </div>
                        <div class="form-group">
                            <label>Collection Status</label>
                            <select name="collection_status">
                                <option value="true" ${book.collection_status !== false ? 'selected' : ''}>In Collection</option>
                                <option value="false" ${book.collection_status === false ? 'selected' : ''}>Not In Collection</option>
                            </select>
                        </div>
                        <div class="form-group">
                            <label>Location</label>
                            <input type="text" name="location" value="${this.escapeHtml(book.location || '')}">
                        </div>
                        <div class="form-group">
                            <label>Quantity</label>
                            <input type="number" name="quantity" value="${this.escapeHtml(book.quantity || '')}">
                        </div>
                    </div>

                    <!-- Details Tab -->
                    <div id="details-tab" class="tab-content">
                        <div class="form-group">
                            <label>Series</label>
                            <input type="text" name="series" value="${this.escapeHtml(book.series || '')}">
                        </div>
                        <div class="form-group">
                            <label>Issue No.</label>
                            <input type="text" name="issue_no" value="${this.escapeHtml(book.issue_no || '')}">
                        </div>
                        <div class="form-group">
                            <label>Edition</label>
                            <input type="text" name="edition" value="${this.escapeHtml(book.edition || '')}">
                        </div>
                        <div class="form-group">
                            <label>Printed By</label>
                            <input type="text" name="printed_by" value="${this.escapeHtml(book.printed_by || '')}">
                        </div>
                        <div class="form-group">
                            <label>Width</label>
                            <input type="text" name="width" placeholder="e.g., 8.5 in" value="${this.escapeHtml(book.width || '')}">
                        </div>
                        <div class="form-group">
                            <label>Height</label>
                            <input type="text" name="height" placeholder="e.g., 11 in" value="${this.escapeHtml(book.height || '')}">
                        </div>
                        <div class="form-group">
                            <label>Original Title</label>
                            <input type="text" name="original_title" value="${this.escapeHtml(book.original_title || '')}">
                        </div>
                        <div class="form-group">
                            <label>Original Subtitle</label>
                            <input type="text" name="original_subtitle" value="${this.escapeHtml(book.original_subtitle || '')}">
                        </div>
                        <div class="form-group">
                            <label>Original Publisher</label>
                            <input type="text" name="original_publisher" value="${this.escapeHtml(book.original_publisher || '')}">
                        </div>
                        <div class="form-group">
                            <label>Original Publish Date</label>
                            <input type="text" name="original_publish_date" value="${this.escapeHtml(book.original_publish_date || '')}">
                        </div>
                        <div class="form-group">
                            <label>Original Country</label>
                            <input type="text" name="original_country" value="${this.escapeHtml(book.original_country || '')}">
                        </div>
                        <div class="form-group">
                            <label>Original Language</label>
                            <input type="text" name="original_language" value="${this.escapeHtml(book.original_language || '')}">
                        </div>
                        <div class="form-group">
                            <label>Extras</label>
                            <input type="text" name="extras" value="${this.escapeHtml(book.extras || '')}">
                        </div>
                    </div>

                    <!-- Personal Tab -->
                    <div id="personal-tab" class="tab-content">
                        <div class="form-group">
                            <label>Owner</label>
                            <input type="text" name="owner" value="${this.escapeHtml(book.owner || '')}">
                        </div>
                        <div class="form-group">
                            <label>Condition</label>
                            <input type="text" name="condition" value="${this.escapeHtml(book.condition || '')}">
                        </div>
                        <div class="form-group">
                            <label>Signed By</label>
                            <input type="text" name="signed_by" value="${this.escapeHtml(book.signed_by || '')}">
                        </div>
                        <div class="form-group">
                            <label>Current Value</label>
                            <input type="text" name="current_value" value="${this.escapeHtml(book.current_value || '')}">
                        </div>
                        <div class="form-group">
                            <label>Read It</label>
                            <select name="read_it">
                                <option value="true" ${book.read_it ? 'selected' : ''}>Yes</option>
                                <option value="false" ${!book.read_it ? 'selected' : ''}>No</option>
                            </select>
                        </div>
                        <div class="form-group">
                            <label>Reading Dates</label>
                            <input type="text" name="reading_dates" value="${this.escapeHtml(book.reading_dates || '')}">
                        </div>
                        <div class="form-group">
                            <label>Tags</label>
                            <input type="text" name="tags" value="${this.escapeHtml(book.tags || '')}">
                        </div>
                        <div class="form-group">
                            <label>Subjects</label>
                            <input type="text" name="subjects" placeholder="e.g., History, Science" value="${this.escapeHtml(book.subjects || '')}">
                        </div>
                        <div class="form-group">
                            <label>Acquisition Date</label>
                            <input type="date" name="acquisition_date" value="${this.escapeHtml(book.acquisition_date || '')}">
                        </div>
                        <div class="form-group">
                            <label>Acquisition Source</label>
                            <input type="text" name="acquisition_source" placeholder="e.g., Library, Bookstore, Gift" value="${this.escapeHtml(book.acquisition_source || '')}">
                        </div>
                        <div class="form-group">
                            <label>Acquisition Price</label>
                            <input type="text" name="acquisition_price" placeholder="e.g., $19.99" value="${this.escapeHtml(book.acquisition_price || '')}">
                        </div>
                    </div>

                    <!-- Credits Tab -->
                    <div id="credits-tab" class="tab-content">
                        ${window.ItemRows.editor('characters',book.characters)}
                    </div>

                    <!-- Plot & Notes Tab -->
                    <div id="plot-notes-tab" class="tab-content">
                        <div class="form-group">
                            <label>Rating</label>
                            <input type="number" name="rating" min="0" max="10" value="${this.escapeHtml(book.rating || '')}">
                        </div>
                        <div class="form-group">
                            <label>Plot</label>
                            <textarea name="plot" rows="5">${this.escapeHtml(book.plot || '')}</textarea>
                        </div>
                        <div class="form-group">
                            <label>Notes</label>
                            <textarea name="notes" rows="5">${this.escapeHtml(book.notes || '')}</textarea>
                        </div>
                    </div>

                    <!-- Covers Tab -->
                    <div id="covers-tab" class="tab-content">
                        <div id="current-covers" class="current-covers">
                            ${this.renderCurrentCovers(book)}
                        </div>
                        <input type="hidden" name="covers" value="${this.escapeHtml(book.covers || '')}">
                    </div>

                    <!-- Links Tab -->
                    <div id="links-tab" class="tab-content">
                        ${this.getLinksTabContent(book)}
                    </div>

                </form>
                <div class="form-actions">
                    <button type="submit" class="btn btn-primary" onclick="document.getElementById('edit-book-form').requestSubmit()">Update Book</button>
                    <button type="button" class="btn btn-secondary" onclick="app.hideForm()">
                        Cancel
                    </button>
                </div>
            </div>
        `;
        window.ItemDetails.bindSectionPicker(container.querySelector('.tabs'),
            this.getTabsForMediaType('book'),'main', id => this.switchTab(id));
        // Load authors for editing
        this.loadBookAuthorsForEdit(bookId);
    }

    openModalContainer() {
        this.closeCovers();
        let overlay = document.querySelector('.modal-overlay');
        if (!overlay) {
            overlay = document.createElement('div');
            overlay.className = 'modal-overlay';
            overlay.onclick = () => this.handleBackNavigation();
            document.body.appendChild(overlay);
        }

        const container = document.getElementById('book-form-container');
        container.classList.add('active');
        this.guardModalFocus(container);
        return container;
    }

    guardModalFocus(container) {
        if (this.modalInertState) return;
        this.modalPreviousFocus = document.activeElement;
        this.modalInertState = [];
        for (let current = container; current?.parentElement; current = current.parentElement) {
            for (const sibling of current.parentElement.children) {
                if (sibling === current || ['SCRIPT','STYLE','LINK'].includes(sibling.tagName) || sibling.classList.contains('modal-overlay')) continue;
                this.modalInertState.push({element:sibling, previous:sibling.inert});
                sibling.inert = true;
            }
            if (current.parentElement === document.body) break;
        }
        this.modalKeyHandler = event => {
            if (event.key !== 'Tab' || !container.classList.contains('active') || !container.contains(event.target)) return;
            const targets = [...container.querySelectorAll('button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),a[href]')].filter(element => element.getClientRects().length && !element.closest('[hidden], [inert]'));
            if (!targets.length) return;
            const index = targets.indexOf(document.activeElement);
            if ((event.shiftKey && index <= 0) || (!event.shiftKey && (index === -1 || index === targets.length - 1))) {
                event.preventDefault(); targets[event.shiftKey ? targets.length - 1 : 0].focus();
            }
        };
        document.addEventListener('keydown', this.modalKeyHandler);
    }

    releaseModalFocus(restoreFocus = true) {
        this.modalInertState?.forEach(({element,previous}) => { element.inert = previous; });
        this.modalInertState = null;
        if (this.modalKeyHandler) document.removeEventListener('keydown', this.modalKeyHandler);
        this.modalKeyHandler = null;
        if (restoreFocus && this.modalPreviousFocus?.isConnected) this.modalPreviousFocus.focus({preventScroll:true});
        this.modalPreviousFocus = null;
    }

    setCatalogVisible(visible) {
        if (!visible) window.ShelfTools?.disconnect(this);
        if (this.coverManager && (this.coverManager.identity !== catalogClient.catalogIdentity ||
            catalogClient.state === 'disconnected')) this.hideForm(true);
        const draft = document.getElementById('edit-item-form');
        if (this.editRequest && (catalogClient.state === 'disconnected' ||
                (visible && (!this.editRequest.catalog || this.editRequest.catalog !== catalogClient.catalogIdentity)))) {
            this.hideForm();
        }
        // The connection panel must stay interactive while the catalog is
        // hidden. Preserve the photo draft/receipt and restore its guard later.
        if (!visible) {
            window.CoverViewer?.close();
            if (!draft && (this.sheetRequest || this.editRequest)) this.hideForm();
            if (draft?.isConnected && draft.dataset.saving && !draft.dataset.enrichmentStale) {
                draft.dataset.enrichmentStale = 'true';
                const warning = document.createElement('p');
                warning.setAttribute('role','alert');
                warning.textContent = 'A mentés eredménye bizonytalan. Másold ki a módosításaidat, majd nyisd meg újra a tételt.';
                draft.prepend(warning);
            }
            this.releaseModalFocus(false);
            document.body.classList.remove('catalog-panel-open');
        }
        document.querySelectorAll('.modal-overlay').forEach(overlay => { overlay.hidden = !visible; });
        const container = document.getElementById('book-form-container');
        if (visible && this.coverManager && !this.coverManager.active() && this.coverManager.host.isConnected) {
            const previous = this.coverManager;
            const form = previous.host.closest('form');
            const renewed = new window.CoverManager(catalogClient,previous.host,previous.type,previous.itemId,previous.onChange,previous.instance);
            renewed.selection = previous.selection;
            previous.selection = null;
            renewed.pending = previous.pending;
            previous.close();
            this.coverManager = renewed;
            if (renewed.pending) renewed.set('uncertain','A kapcsolat megszakadt. Ellenőrizd a korábbi művelet eredményét.');
            else if (renewed.itemId && (!form || previous.state !== 'idle')) renewed.load();
            else renewed.render();
        }
        if (visible && container?.classList.contains('active')) this.guardModalFocus(container);
        else if (visible) this.syncLibraryPanels();
    }

    showPhotoBookIntake() {
        this.hideForm();
        this.photoIntake.open();
    }

    async showLibraryEntryMenu() {
        if (this.currentPage !== 'library') {
            const generation = catalogClient.generation;
            const revision = (this.renderRevision || 0) + 1;
            await this.render('library');
            if (this.currentPage !== 'library' || revision !== this.renderRevision || generation !== catalogClient.generation) return;
        }
        if (window.catalogClient?.state !== 'ready') return;
        this.hideForm();
        const container = this.openModalContainer();
        container.innerHTML = `<div class="form-container library-entry-sheet" role="dialog" aria-modal="true" aria-labelledby="library-entry-title">
          <div class="modal-header-actions"><h2 id="library-entry-title">Új elem felvitele</h2><button type="button" class="btn btn-secondary" onclick="app.hideForm()">Bezárás</button></div>
          <button type="button" class="library-entry-choice" aria-label="Fotóval felvitel" onclick="app.showPhotoBookIntake()">${window.CatalogView.icon('camera')}<span><strong>Fotóval felvitel</strong><small>ISBN, borító vagy cím alapján</small></span></button>
          <button type="button" class="library-entry-choice" aria-label="Kézi felvitel" onclick="app.showMediaTypeSelector()">${window.CatalogView.icon('edit')}<span><strong>Kézi felvitel</strong><small>Könyv, film, zene vagy játék</small></span></button>
        </div>`;
        container.querySelector('button')?.focus();
    }

    async showBookSearchModal(options = {}) {
        await this.loadSearchSources();
        const container = this.openModalContainer();
        const heading = options.heading || 'Add New Book';
        const intro = options.intro || 'Search a catalog to autofill details, or use manual entry.';
        const showManualEntry = options.showManualEntry !== false;
        const cancelLabel = options.cancelLabel || 'Cancel';
        const cancelHandler = options.cancelHandler || 'app.hideForm()';
        this.activeBookSearchMode = options.mode || 'add';
        if (this.activeBookSearchMode === 'add') {
            this.searchEditBookId = null;
        }
        const searchState = this.bookSearchState;
        const isbnValue = this.escapeHtml(searchState.isbn || '');
        const titleValue = this.escapeHtml(searchState.title || '');
        const authorValue = this.escapeHtml(searchState.author || '');
        const availableSourceIds = this.getAvailableSourceIds();
        const sourceValue = availableSourceIds.includes(searchState.source)
            ? searchState.source
            : (availableSourceIds[0] || 'openlibrary');
        const sourceOptions = this.getSearchSourceOptions(sourceValue);

        container.innerHTML = `
            <div class="form-container book-search-container">
                <h2>${heading}</h2>
                <p class="search-intro">${intro}</p>
                <div class="search-accordion">
                    <button type="button" class="accordion-toggle" onclick="app.toggleSearchAccordion('search')">
                        <span>Search</span>
                        <span class="accordion-indicator" id="search-accordion-indicator">−</span>
                    </button>
                    <div id="search-accordion-panel" class="accordion-panel open">
                        <form id="book-search-form" onsubmit="event.preventDefault(); app.runBookSearch(this); return false;">
                            <div class="form-group">
                                <label>ISBN</label>
                                <input type="text" name="isbn" placeholder="9780143127741" value="${isbnValue}">
                            </div>
                            <div class="form-group">
                                <label>Title</label>
                                <input type="text" name="title" placeholder="Book title" value="${titleValue}">
                            </div>
                            <div class="form-group">
                                <label>Author</label>
                                <input type="text" name="author" placeholder="Author name" value="${authorValue}">
                            </div>
                            <div class="form-group">
                                <label>Source</label>
                                <select name="source">
                                    ${sourceOptions}
                                </select>
                            </div>
                            <div class="search-actions">
                                <button type="submit" class="btn btn-primary">Search</button>
                                <button type="button" class="btn btn-secondary" onclick="app.clearBookSearchResults()">Clear Results</button>
                                ${showManualEntry ? '<button type="button" class="btn btn-secondary" onclick="app.showAddBookForm()">Use Manual Entry</button>' : ''}
                                <button type="button" class="btn btn-secondary" onclick="${cancelHandler}">${cancelLabel}</button>
                            </div>
                        </form>
                    </div>
                </div>
                <div class="results-accordion">
                    <button type="button" class="accordion-toggle" onclick="app.toggleSearchAccordion('results')">
                        <span>Results</span>
                        <span class="accordion-indicator" id="results-accordion-indicator">+</span>
                    </button>
                    <div id="results-accordion-panel" class="accordion-panel">
                        <div id="book-search-status" class="search-status"></div>
                        <div id="book-search-results" class="search-results"></div>
                    </div>
                </div>
            </div>
        `;

        const status = document.getElementById('book-search-status');
        const results = document.getElementById('book-search-results');
        if (status) {
            status.textContent = this.bookSearchStatusText;
        }
        if (results) {
            results.innerHTML = this.bookSearchResults.length
                ? this.renderBookSearchResults(this.bookSearchResults)
                : '';
        }

        const openSection = this.bookSearchResults.length ? this.bookSearchOpenSection : 'search';
        this.setSearchAccordionState(openSection);
    }

    showMediaTypeSelector() {
        const container = this.openModalContainer();
        container.innerHTML = `
            <div class="form-container media-type-selector">
                <h2>Add New Item</h2>
                <p>Select the type of media you want to add:</p>

                <div class="media-type-options">
                    <button class="media-type-button" onclick="app.selectMediaType('book')">
                        <div class="media-icon">📚</div>
                        <div class="media-label">Book</div>
                    </button>
                    <button class="media-type-button" onclick="app.selectMediaType('comic')">
                        <div class="media-icon">📖</div>
                        <div class="media-label">Comic / Manga</div>
                    </button>
                    <button class="media-type-button" onclick="app.selectMediaType('movie')">
                        <div class="media-icon">🎬</div>
                        <div class="media-label">Movie</div>
                    </button>
                    <button class="media-type-button" onclick="app.selectMediaType('game')">
                        <div class="media-icon">🎮</div>
                        <div class="media-label">Video Game</div>
                    </button>
                    <button class="media-type-button" onclick="app.selectMediaType('music')">
                        <div class="media-icon">🎵</div>
                        <div class="media-label">Music</div>
                    </button>
                    <button class="media-type-button" onclick="app.selectMediaType('board_game')">
                        <div class="media-icon">🎲</div>
                        <div class="media-label">Board Game</div>
                    </button>
                </div>

                <div class="form-actions">
                    <button type="button" class="btn btn-secondary" onclick="app.hideForm()">Cancel</button>
                </div>
            </div>
        `;
    }

    selectMediaType(mediaType) {
        // Store selected media type for the new item
        this.newItemMediaType = mediaType;

        // For books, show the search modal (existing workflow)
        if (mediaType === 'book') {
            this.showAddBookSearch();
        } else {
            // For other media types, go directly to manual form
            this.showAddItemForm(mediaType);
        }
    }

    async showAddBookSearch() {
        this.activeBookSearchMode = 'add';
        await this.showBookSearchModal({
            mode: 'add',
            heading: 'Add New Book',
            intro: 'Search a catalog to autofill details, or use manual entry.',
            showManualEntry: true,
            cancelLabel: 'Cancel',
            cancelHandler: 'app.hideForm()'
        });
    }

    async showEditBookSearch(bookId) {
        // Existing books always use saved, revision-checked proposals. Keep the
        // edit form underneath so cancelling a review preserves its draft.
        await catalogEnrichment.open(bookId);
    }

    async syncReviewedMetadata(item, proposal, form) {
        if (!form?.isConnected || this.editingBookId !== item.id) return;
        const fields = Object.keys(proposal.after || {}).filter(field => !field.startsWith('_'));
        const roleAliases = {authors: 'author', translators: 'translator', illustrators: 'illustrator', editors: 'editor', cover_artists: 'cover_artist'};
        const changedRoles = new Set(fields.filter(field => roleAliases[field]).map(field => roleAliases[field]));
        for (const input of form.querySelectorAll('[name]')) {
            const field = input.name.replace(/^meta_/, '');
            if (fields.includes(field)) {
                input.value = item[field] ?? '';
                form.initialValues?.set(input.name,input.value);
            }
        }
        if (changedRoles.size) {
            const response = await catalogClient.fetch(`${API_BASE}/items/${item.id}/people`);
            if (!response.ok) throw new Error('Saved metadata, but could not refresh contributors in the edit form. Reopen the editor before saving.');
            const contributors = await response.json();
            await this.loadPeopleOnly();
            if (!form.isConnected || this.editingBookId !== item.id) return;
            const accepted = contributors.filter(person => changedRoles.has(person.role_type));
            if (form.id === 'edit-item-form') {
                this.originalContributorsForEdit = contributors.map(person => ({...person}));
                this.pendingContributorsForEdit = [
                    ...this.pendingContributorsForEdit.filter(person => !changedRoles.has(person.role_type)),
                    ...accepted.map(person => ({...person}))
                ];
                this.displayContributorsForEdit();
            } else if (changedRoles.has('author')) {
                const authors = contributors.filter(person => person.role_type === 'author');
                this.originalAuthorsForEdit = authors.map(person => person.person_id);
                this.pendingAuthorsForEdit = [...this.originalAuthorsForEdit];
                this.displayBookAuthorsEditable(item.id, null);
            }
        }
    }

    prefillSearchStateFromEdit(bookId) {
        const editForm = document.getElementById('edit-item-form') || document.getElementById('edit-book-form');
        const titleValue = editForm?.querySelector('input[name="title"]')?.value || '';
        const isbnValue = editForm?.querySelector('input[name="isbn"]')?.value || '';
        const authorValue = this.getEditAuthorNamesForSearch(bookId);
        const sourceValue = this.bookSearchState.source || 'openlibrary';
        this.bookSearchState = {
            isbn: isbnValue.trim(),
            title: titleValue.trim(),
            author: authorValue.trim(),
            source: sourceValue
        };
    }

    getEditAuthorNamesForSearch(bookId) {
        if (Array.isArray(this.pendingContributorsForEdit) && this.pendingContributorsForEdit.length > 0) {
            const names = this.pendingContributorsForEdit
                .filter(item => item.role_type === 'author')
                .map(item => this.people.find(person => person.id === item.person_id))
                .filter(Boolean)
                .map(person => person.name);
            if (names.length > 0) return names.join(', ');
        }
        if (Array.isArray(this.pendingAuthorsForEdit) && this.pendingAuthorsForEdit.length > 0) {
            const names = this.pendingAuthorsForEdit
                .map(id => this.people.find(person => person.id === id))
                .filter(Boolean)
                .map(person => person.name);
            if (names.length > 0) {
                return names.join(', ');
            }
        }

        const book = this.books.find(item => item.id === bookId);
        if (book && book.authors) {
            return String(book.authors);
        }

        return '';
    }

    async loadSearchSources() {
        if (this.searchSources) {
            return;
        }

        try {
            const response = await catalogClient.fetch(`${API_BASE}/book-search/sources`);
            if (!response.ok) {
                throw new Error('Failed to load sources');
            }
            const data = await response.json();
            this.searchSources = Array.isArray(data) ? data : null;
        } catch (error) {
            this.searchSources = null;
        }
    }

    getAvailableSourceIds() {
        if (!this.searchSources) {
            return ['openlibrary', 'mokka'];
        }
        return this.searchSources
            .filter(source => source.available)
            .map(source => source.id);
    }

    getSearchSourceOptions(selectedSource) {
        if (!this.searchSources) {
            return `
                <option value="openlibrary" ${selectedSource === 'openlibrary' ? 'selected' : ''}>Open Library</option>
                <option value="mokka" ${selectedSource === 'mokka' ? 'selected' : ''}>MOKKA (Z39.50)</option>
            `;
        }

        return this.searchSources
            .filter(source => source.available)
            .map(source => {
                const selected = source.id === selectedSource ? 'selected' : '';
                const label = this.escapeHtml(source.label || source.id);
                return `<option value="${this.escapeHtml(source.id)}" ${selected}>${label}</option>`;
            })
            .join('');
    }

    decodeBase64Utf8(value) {
        if (!value) return '';
        const bytes = Uint8Array.from(atob(value), char => char.charCodeAt(0));
        return new TextDecoder('utf-8').decode(bytes);
    }

    async runBookSearch(form) {
        const data = new FormData(form);
        const isbn = (data.get('isbn') || '').trim();
        const title = (data.get('title') || '').trim();
        const author = (data.get('author') || '').trim();
        const source = data.get('source') || 'openlibrary';

        const status = document.getElementById('book-search-status');
        const resultsContainer = document.getElementById('book-search-results');

        if (!isbn && !title && !author) {
            status.textContent = 'Enter ISBN or Title/Author to search.';
            resultsContainer.innerHTML = '';
            this.bookSearchStatusText = status.textContent;
            this.bookSearchOpenSection = 'search';
            return;
        }

        const availableSourceIds = this.getAvailableSourceIds();
        if (!availableSourceIds.includes(source)) {
            status.textContent = 'This source is not available. Please select a different source.';
            resultsContainer.innerHTML = '';
            this.bookSearchStatusText = status.textContent;
            this.bookSearchOpenSection = 'search';
            return;
        }

        status.textContent = 'Searching...';
        resultsContainer.innerHTML = '';

        const params = new URLSearchParams();
        if (isbn) params.append('isbn', isbn);
        if (title) params.append('title', title);
        if (author) params.append('author', author);
        params.append('source', source);

        try {
            const requestUrl = `${API_BASE}/book-search?${params.toString()}`;
            if (source === 'mokka') {
                console.info('[book-search] MOKKA request', { isbn, title, author, url: requestUrl });
            }
            const response = await catalogClient.fetch(requestUrl);
            if (!response.ok) {
                const errorData = await response.json();
                status.textContent = errorData.detail || 'Search failed.';
                this.bookSearchStatusText = status.textContent;
                return;
            }

            if (source === 'mokka') {
                const debugHeader = response.headers.get('X-Mokka-Queries-Base64');
                if (debugHeader) {
                    const decoded = this.decodeBase64Utf8(debugHeader);
                    try {
                        const parsed = JSON.parse(decoded);
                        console.info('[book-search] MOKKA queries', parsed);
                    } catch (error) {
                        console.info('[book-search] MOKKA queries (raw)', decoded);
                    }
                }
            }

            const results = await response.json();
            this.bookSearchResults = results;
            status.textContent = results.length ? `Found ${results.length} result(s).` : 'No results found.';
            resultsContainer.innerHTML = this.renderBookSearchResults(results);
            this.bookSearchStatusText = status.textContent;
            this.bookSearchState = { isbn, title, author, source };
            this.bookSearchOpenSection = 'results';
            this.setSearchAccordionState('results');
        } catch (error) {
            console.error('Search error:', error);
            status.textContent = 'Search failed. Check your connection and try again.';
            this.bookSearchStatusText = status.textContent;
        }
    }

    renderBookSearchResults(results) {
        if (!results.length) {
            return '<p class="search-empty">No matches found. Try ISBN or refine the title/author.</p>';
        }

        return results.map((result, index) => {
            const title = this.escapeHtml(result.title || 'Untitled');
            const subtitle = result.subtitle ? `<div class="search-subtitle">${this.escapeHtml(result.subtitle)}</div>` : '';
            const authors = result.authors && result.authors.length ? this.escapeHtml(result.authors.join(', ')) : 'Unknown author';
            const year = result.publication_year ? `(${this.escapeHtml(result.publication_year)})` : '';
            const isbn = result.isbn ? this.escapeHtml(result.isbn) : 'N/A';
            const publisher = result.publisher ? this.escapeHtml(result.publisher) : '';
            const series = result.series ? this.escapeHtml(result.series) : '';
            const language = result.language ? this.escapeHtml(result.language) : '';
            const grounded = result.source === 'gemini'
                ? `Grounded: ${result.search_grounded ? 'Yes' : 'No'}`
                : '';
            const extraMeta = [publisher && `Publisher: ${publisher}`, series && `Series: ${series}`, language && `Lang: ${language}`]
                .filter(Boolean)
                .map(item => `<div class="search-meta-line">${item}</div>`)
                .join('');
            const coverUrl = this.safeExternalUrl(result.cover_url);
            const cover = coverUrl ? `<img src="${this.escapeHtml(coverUrl)}" alt="Cover" class="search-cover-img" referrerpolicy="no-referrer" onerror="this.style.display='none'">` : '<div class="search-cover-placeholder">No Cover</div>';

            return `
                <div class="search-card">
                    <div class="search-cover">
                        ${cover}
                    </div>
                    <div class="search-meta">
                        <div class="search-title">${title} ${year}</div>
                        ${subtitle}
                        <div class="search-authors">${authors}</div>
                        <div class="search-isbn">ISBN: ${isbn}</div>
                        ${extraMeta}
                        ${grounded ? `<div class="search-meta-line">${grounded}</div>` : ''}
                        <div class="search-source">Source: ${this.escapeHtml(result.source || 'unknown')}</div>
                    </div>
                    <div class="search-select">
                        <button type="button" class="btn btn-primary btn-small" onclick="app.applySearchResult(${index})">Use This Book</button>
                    </div>
                </div>
            `;
        }).join('');
    }

    async applySearchResult(index) {
        const result = this.bookSearchResults[index];
        if (!result) return;

        if (this.activeBookSearchMode === 'edit') {
            this.showEditBookApplyDialog(result);
            return;
        }

        const status = document.getElementById('book-search-status');
        if (status) {
            status.textContent = 'Preparing selection...';
        }

        await this.loadPeopleOnly();
        this.pendingAuthors = [];

        if (result.authors && result.authors.length) {
            const authorIds = await this.ensurePeopleByNames(result.authors);
            this.pendingAuthors = authorIds.map(id => ({ person_id: id, role_type: 'author' }));
        }

        let coverPath = null;
        if (result.cover_url) {
            coverPath = await this.importCoverFromSearch(result.cover_url);
        }

        this.lastAutofillData = {
            ...result,
            cover_path: coverPath
        };

        this.showAddBookForm(this.lastAutofillData);
    }

    showEditBookApplyDialog(result) {
        const container = this.openModalContainer();
        this.pendingSearchApplyResult = result;
        const currentValues = this.editSearchSnapshot || this.getEditFormSnapshot(null);

        const title = this.escapeHtml(result.title || 'Untitled');
        const authors = result.authors && result.authors.length
            ? this.escapeHtml(result.authors.join(', '))
            : 'Unknown author';
        const isbn = result.isbn ? this.escapeHtml(result.isbn) : 'N/A';
        const year = result.publication_year ? this.escapeHtml(result.publication_year) : 'N/A';
        const sourceLabel = this.escapeHtml(result.source || 'external source');
        const coverUrl = this.safeExternalUrl(result.cover_url);
        const coverPreview = coverUrl
            ? `<img src="${this.escapeHtml(coverUrl)}" alt="Cover" class="search-cover-img" referrerpolicy="no-referrer" onerror="this.style.display='none'">`
            : '<div class="search-cover-placeholder">No Cover</div>';

        const fieldRows = [];
        const pushField = (key, label, incomingValue, currentValue) => {
            fieldRows.push(`
                <label class="apply-field">
                    <input type="checkbox" name="apply_field" value="${key}" checked>
                    <span class="apply-field-label">${label}</span>
                    <span class="apply-field-current">${this.escapeHtml(currentValue || '—')}</span>
                    <span class="apply-field-incoming">${this.escapeHtml(incomingValue)}</span>
                </label>
            `);
        };

        if (result.title) pushField('title', 'Title', result.title, currentValues.title);
        if (result.subtitle) pushField('subtitle', 'Subtitle', result.subtitle, currentValues.subtitle);
        if (result.authors && result.authors.length) {
            pushField('authors', 'Authors', result.authors.join(', '), currentValues.authors);
        }
        if (result.isbn) pushField('isbn', 'ISBN', result.isbn, currentValues.isbn);
        if (result.publication_year) {
            pushField('publication_year', 'Publication Year', String(result.publication_year), currentValues.publication_year);
        }
        if (result.publisher) pushField('publisher', 'Publisher', result.publisher, currentValues.publisher);
        if (result.language) pushField('language', 'Language', result.language, currentValues.language);
        if (result.genre) pushField('genre', 'Genre', result.genre, currentValues.genre);
        if (result.series) pushField('series', 'Series', result.series, currentValues.series);
        if (result.issue_no) pushField('issue_no', 'Issue No.', result.issue_no, currentValues.issue_no);
        if (result.edition) pushField('edition', 'Edition', result.edition, currentValues.edition);
        if (result.format) pushField('format', 'Format', result.format, currentValues.format);
        if (result.pages) pushField('pages', 'Page Count', String(result.pages), currentValues.pages);
        if (result.printed_by) pushField('printed_by', 'Printed By', result.printed_by, currentValues.printed_by);
        if (result.original_title) pushField('original_title', 'Original Title', result.original_title, currentValues.original_title);
        if (result.original_subtitle) pushField('original_subtitle', 'Original Subtitle', result.original_subtitle, currentValues.original_subtitle);
        if (result.original_publisher) pushField('original_publisher', 'Original Publisher', result.original_publisher, currentValues.original_publisher);
        if (result.original_publish_date) {
            pushField('original_publish_date', 'Original Publish Date', result.original_publish_date, currentValues.original_publish_date);
        }
        if (result.original_country) pushField('original_country', 'Original Country', result.original_country, currentValues.original_country);
        if (result.original_language) pushField('original_language', 'Original Language', result.original_language, currentValues.original_language);
        if (result.width) pushField('width', 'Width', result.width, currentValues.width);
        if (result.height) pushField('height', 'Height', result.height, currentValues.height);
        if (result.extras) pushField('extras', 'Extras', result.extras, currentValues.extras);
        if (result.links && result.links.length) {
            pushField('links', 'Links', result.links.join(', '), currentValues.links);
        }
        if (result.cover_url) {
            const currentCoverLabel = currentValues.cover ? 'Existing cover' : 'No cover';
            pushField('cover', 'Cover', 'Replace cover image', currentCoverLabel);
        }

        const fieldContent = fieldRows.length
            ? fieldRows.join('')
            : '<p class="search-empty">No fields available to apply for this result.</p>';
        const applyDisabled = fieldRows.length === 0 ? 'disabled' : '';

        container.innerHTML = `
            <div class="form-container book-search-apply">
                <h2>Apply Metadata</h2>
                <p class="apply-warning">Selected fields will overwrite your current edits.</p>
                <div class="apply-preview">
                    <div class="apply-cover">${coverPreview}</div>
                    <div class="apply-preview-meta">
                        <div class="apply-title">${title}</div>
                        <div class="apply-authors">${authors}</div>
                        <div class="apply-isbn">ISBN: ${isbn}</div>
                        <div class="apply-year">Year: ${year}</div>
                        <div class="apply-source">Source: ${sourceLabel}</div>
                    </div>
                </div>
                <form id="book-search-apply-form" onsubmit="event.preventDefault(); app.applySearchSelectionToEdit(); return false;">
                    <label class="apply-only-empty">
                        <input type="checkbox" name="apply_only_empty">
                        Apply only empty fields
                    </label>
                    <div class="apply-field-header">
                        <span></span>
                        <span>Field</span>
                        <span>Current</span>
                        <span>Incoming</span>
                    </div>
                    <div class="apply-fields">
                        ${fieldContent}
                    </div>
                    <div class="form-actions">
                        <button type="button" class="btn btn-secondary" onclick="app.showEditBookSearch(${Number(this.searchEditBookId)})">Back to Results</button>
                        <button type="submit" class="btn btn-primary" ${applyDisabled}>Apply Selected Fields</button>
                        <button type="button" class="btn btn-secondary" onclick="app.hideForm()">Cancel</button>
                    </div>
                </form>
            </div>
        `;

    }

    async applySearchSelectionToEdit() {
        const result = this.pendingSearchApplyResult;
        const form = document.getElementById('book-search-apply-form');
        const editForm = await this.ensureEditFormVisible(this.searchEditBookId);
        if (!result || !form || !editForm) {
            this.hideForm();
            return;
        }

        if (this.editSearchSnapshot) {
            this.restoreEditFormSnapshot(this.editSearchSnapshot, editForm);
        }

        const applyOnlyEmpty = !!form.querySelector('input[name="apply_only_empty"]')?.checked;
        const selectedFields = Array.from(form.querySelectorAll('input[name="apply_field"]:checked'))
            .map(input => input.value);
        const selectedSet = new Set(selectedFields);

        const setFieldValue = (fieldName, value) => {
            const input = editForm.querySelector(`[name="${fieldName}"]`);
            if (!input) return;
            const currentValue = (input.value || '').trim();
            if (applyOnlyEmpty && currentValue) return;
            input.value = value ?? '';
            if (fieldName === 'links') input.dispatchEvent(new Event('change', {bubbles:true}));
        };

        if (selectedSet.has('title')) setFieldValue('title', result.title || '');
        if (selectedSet.has('subtitle')) setFieldValue('subtitle', result.subtitle || '');
        if (selectedSet.has('isbn')) setFieldValue('isbn', result.isbn || '');
        if (selectedSet.has('publication_year')) setFieldValue('publication_year', result.publication_year || '');
        if (selectedSet.has('publisher')) setFieldValue('publisher', result.publisher || '');
        if (selectedSet.has('language')) setFieldValue('language', result.language || '');
        if (selectedSet.has('genre')) setFieldValue('genre', result.genre || '');
        if (selectedSet.has('series')) setFieldValue('series', result.series || '');
        if (selectedSet.has('issue_no')) setFieldValue('issue_no', result.issue_no || '');
        if (selectedSet.has('edition')) setFieldValue('edition', result.edition || '');
        if (selectedSet.has('format')) setFieldValue('format', result.format || '');
        if (selectedSet.has('pages')) setFieldValue('pages', result.pages || '');
        if (selectedSet.has('printed_by')) setFieldValue('printed_by', result.printed_by || '');
        if (selectedSet.has('original_title')) setFieldValue('original_title', result.original_title || '');
        if (selectedSet.has('original_subtitle')) setFieldValue('original_subtitle', result.original_subtitle || '');
        if (selectedSet.has('original_publisher')) setFieldValue('original_publisher', result.original_publisher || '');
        if (selectedSet.has('original_publish_date')) {
            setFieldValue('original_publish_date', result.original_publish_date || '');
        }
        if (selectedSet.has('original_country')) setFieldValue('original_country', result.original_country || '');
        if (selectedSet.has('original_language')) setFieldValue('original_language', result.original_language || '');
        if (selectedSet.has('width')) setFieldValue('width', result.width || '');
        if (selectedSet.has('height')) setFieldValue('height', result.height || '');
        if (selectedSet.has('extras')) setFieldValue('extras', result.extras || '');
        if (selectedSet.has('links')) {
            const linksValue = Array.isArray(result.links) ? JSON.stringify(result.links) : '';
            setFieldValue('links', linksValue);
        }

        if (selectedSet.has('authors') && result.authors) {
            const authorList = Array.isArray(result.authors)
                ? result.authors
                : String(result.authors).split(',').map(name => name.trim()).filter(Boolean);
            const usesGenericContributors = editForm.id === 'edit-item-form';
            const currentAuthorCount = usesGenericContributors
                ? this.pendingContributorsForEdit.filter(item => item.role_type === 'author').length
                : this.pendingAuthorsForEdit.length;
            if (authorList.length && (!applyOnlyEmpty || currentAuthorCount === 0)) {
                const authorIds = await this.ensurePeopleByNames(authorList);
                if (usesGenericContributors) {
                    const nonAuthors = this.pendingContributorsForEdit.filter(item => item.role_type !== 'author');
                    this.pendingContributorsForEdit = [
                        ...nonAuthors,
                        ...authorIds.map(personId => ({
                            person_id: personId,
                            role_type: 'author',
                            character_name: null
                        }))
                    ];
                    this.displayContributorsForEdit();
                } else {
                    if (!this.originalAuthorsForEdit && this.editSearchSnapshot?.authorIds) {
                        this.originalAuthorsForEdit = [...this.editSearchSnapshot.authorIds];
                    }
                    this.pendingAuthorsForEdit = [...authorIds];
                    this.displayBookAuthorsEditable(this.searchEditBookId, null);
                }
            }
        }

        if (selectedSet.has('cover') && result.cover_url) {
            const hasExistingCover = this.hasExistingEditCover(editForm);
            if (!applyOnlyEmpty || !hasExistingCover) {
                const coverPath = await this.importCoverFromSearch(result.cover_url);
                if (coverPath) {
                    this.pendingImportedCoverPathEdit = coverPath;
                    this.setImportedCoverPreviewForEdit(coverPath);
                }
            }
        }

        if (result.source) {
            this.setEditAutofillBanner(result.source);
        }

        this.pendingSearchApplyResult = null;
        this.editSearchSnapshot = null;
    }

    async ensureEditFormVisible(bookId) {
        const existing = document.getElementById('edit-item-form') || document.getElementById('edit-book-form');
        if (existing) return existing;

        if (!bookId) return null;
        await this.startEditItem(bookId);
        await new Promise(resolve => setTimeout(resolve, 0));
        return document.getElementById('edit-item-form') || document.getElementById('edit-book-form');
    }

    hasExistingEditCover(editForm) {
        if (!editForm) {
            return false;
        }
        if (this.coverManager?.selection || this.pendingImportedCoverPathEdit) {
            return true;
        }

        const coversInput = editForm.querySelector('input[name="covers"]');
        const coversValue = (coversInput?.value || '').trim();
        if (!coversValue) return false;
        try {
            const parsed = JSON.parse(coversValue);
            return Array.isArray(parsed) && parsed.length > 0;
        } catch (error) {
            return true;
        }
    }

    setImportedCoverPreviewForEdit(coverPath) {
        if (!coverPath) return;

        const coversInput = document.querySelector('#edit-book-form input[name="covers"]');
        if (coversInput) {
            coversInput.value = JSON.stringify([coverPath]);
        }

        const container = document.getElementById('current-covers');
        if (container) {
            container.innerHTML = `
                <h4>Imported Cover</h4>
                <div class="cover-preview">
                    <img data-catalog-media="${this.escapeHtml(coverPath)}" alt="Imported cover" class="cover-preview-img">
                    <button type="button" class="btn btn-danger btn-sm" onclick="app.clearImportedCoverForEdit()">Remove</button>
                </div>
                <p class="help-text">Cover will be applied when you save the book.</p>
            `;
        }
    }

    clearImportedCoverForEdit() {
        this.pendingImportedCoverPathEdit = null;
        const coversInput = document.querySelector('#edit-book-form input[name="covers"]');
        if (coversInput) {
            const book = this.books.find(item => item.id === this.editingBookId);
            coversInput.value = book?.covers || '';
        }
        const bookId = this.editingBookId;
        if (bookId) {
            const book = this.books.find(item => item.id === bookId);
            if (book) {
                document.getElementById('current-covers').innerHTML = this.renderCurrentCovers(book);
            }
        }
    }

    setEditAutofillBanner(sourceLabel) {
        this.editAutofillSourceLabel = sourceLabel;
        const banner = document.getElementById('edit-autofill-banner');
        if (banner) {
            banner.innerHTML = sourceLabel
                ? `<div class="autofill-banner">Autofilled from ${this.escapeHtml(sourceLabel)}. Review changes before saving.</div>`
                : '';
        }
    }

    clearBookSearchResults() {
        this.bookSearchResults = [];
        this.bookSearchStatusText = '';
        this.bookSearchOpenSection = 'search';
        const status = document.getElementById('book-search-status');
        const results = document.getElementById('book-search-results');
        if (status) {
            status.textContent = '';
        }
        if (results) {
            results.innerHTML = '';
        }
    }

    toggleSearchAccordion(section) {
        if (section === 'search') {
            this.setSearchAccordionState('search');
        } else {
            this.setSearchAccordionState('results');
        }
    }

    setSearchAccordionState(openSection) {
        const searchPanel = document.getElementById('search-accordion-panel');
        const resultsPanel = document.getElementById('results-accordion-panel');
        const searchIndicator = document.getElementById('search-accordion-indicator');
        const resultsIndicator = document.getElementById('results-accordion-indicator');

        if (!searchPanel || !resultsPanel) return;

        const openSearch = openSection === 'search';
        searchPanel.classList.toggle('open', openSearch);
        resultsPanel.classList.toggle('open', !openSearch);

        if (searchIndicator) searchIndicator.textContent = openSearch ? '−' : '+';
        if (resultsIndicator) resultsIndicator.textContent = openSearch ? '+' : '−';
        this.bookSearchOpenSection = openSearch ? 'search' : 'results';
    }

    async ensurePeopleByNames(names) {
        const authorIds = [];
        for (const name of names) {
            const trimmed = (name || '').trim();
            if (!trimmed) continue;

            let person = this.people.find(p => p.name.toLowerCase() === trimmed.toLowerCase());
            if (!person) {
                try {
                    const response = await catalogClient.fetch(`${API_BASE}/people`, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ name: trimmed })
                    });
                    if (response.ok) {
                        person = await response.json();
                        this.people.push(person);
                    }
                } catch (error) {
                    console.error('Error creating person:', error);
                }
            }

            if (person) {
                authorIds.push(person.id);
            }
        }
        return authorIds;
    }

    async importCoverFromSearch(coverUrl) {
        try {
            const response = await catalogClient.fetch(`${API_BASE}/book-search/cover`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ cover_url: coverUrl })
            });

            if (!response.ok) {
                return null;
            }

            const payload = await response.json();
            return payload.cover_path || null;
        } catch (error) {
            console.error('Error importing cover:', error);
            return null;
        }
    }

    setImportedCoverPreview(coverPath) {
        if (!coverPath) return;
        this.pendingImportedCoverPath = coverPath;

        const coversInput = document.querySelector('#book-form input[name="covers"]');
        if (coversInput) {
            coversInput.value = JSON.stringify([coverPath]);
        }

        const container = document.getElementById('new-book-current-covers');
        if (container) {
            container.innerHTML = `
                <h4>Imported Cover</h4>
                <div class="cover-preview">
                    <img data-catalog-media="${this.escapeHtml(coverPath)}" alt="Imported cover" class="cover-preview-img">
                    <button type="button" class="btn btn-danger btn-sm" onclick="app.clearImportedCover()">Remove</button>
                </div>
            `;
        }
    }

    clearImportedCover() {
        this.pendingImportedCoverPath = null;
        const coversInput = document.querySelector('#book-form input[name="covers"]');
        if (coversInput) {
            coversInput.value = '';
        }
        const container = document.getElementById('new-book-current-covers');
        if (container) {
            container.innerHTML = '<p class="no-covers">No cover image selected yet.</p>';
        }
    }

    safeExternalUrl(value) {
        if (typeof value !== 'string' || !/^https?:\/\//i.test(value)) return '';
        try {
            const url = new URL(value);
            if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return '';
            return url.href;
        } catch {
            return '';
        }
    }

    escapeHtml(value) {
        const text = String(value ?? '');
        return text
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#039;');
    }

    getEditFormSnapshot(editForm) {
        const form = editForm || document.getElementById('edit-item-form') || document.getElementById('edit-book-form');
        const readValue = (name) => {
            if (!form) return '';
            const input = form.querySelector(`[name="${name}"]`);
            return (input?.value || '').trim();
        };

        const authorIds = form?.id === 'edit-item-form'
            ? this.pendingContributorsForEdit.filter(item => item.role_type === 'author').map(item => item.person_id)
            : this.pendingAuthorsForEdit;
        const authors = authorIds
            .map(id => this.people.find(person => person.id === id))
            .filter(Boolean)
            .map(person => person.name)
            .join(', ');

        return {
            title: readValue('title'),
            subtitle: readValue('subtitle'),
            authors: authors || readValue('authors'),
            authorIds: [...authorIds],
            isbn: readValue('isbn'),
            publication_year: readValue('publication_year'),
            publisher: readValue('publisher'),
            language: readValue('language'),
            genre: readValue('genre'),
            series: readValue('series'),
            issue_no: readValue('issue_no'),
            edition: readValue('edition'),
            format: readValue('format'),
            pages: readValue('pages'),
            printed_by: readValue('printed_by'),
            original_title: readValue('original_title'),
            original_subtitle: readValue('original_subtitle'),
            original_publisher: readValue('original_publisher'),
            original_publish_date: readValue('original_publish_date'),
            original_country: readValue('original_country'),
            original_language: readValue('original_language'),
            width: readValue('width'),
            height: readValue('height'),
            extras: readValue('extras'),
            links: readValue('links'),
            cover: this.hasExistingEditCover(form)
        };
    }

    restoreEditFormSnapshot(snapshot, editForm) {
        if (!snapshot || !editForm) return;

        const applyValue = (name, value) => {
            const input = editForm.querySelector(`[name="${name}"]`);
            if (!input) return;
            input.value = value || '';
            if (name === 'links') input.dispatchEvent(new Event('change', {bubbles:true}));
        };

        applyValue('title', snapshot.title);
        applyValue('subtitle', snapshot.subtitle);
        applyValue('isbn', snapshot.isbn);
        applyValue('publication_year', snapshot.publication_year);
        applyValue('publisher', snapshot.publisher);
        applyValue('language', snapshot.language);
        applyValue('genre', snapshot.genre);
        applyValue('series', snapshot.series);
        applyValue('issue_no', snapshot.issue_no);
        applyValue('edition', snapshot.edition);
        applyValue('format', snapshot.format);
        applyValue('pages', snapshot.pages);
        applyValue('printed_by', snapshot.printed_by);
        applyValue('original_title', snapshot.original_title);
        applyValue('original_subtitle', snapshot.original_subtitle);
        applyValue('original_publisher', snapshot.original_publisher);
        applyValue('original_publish_date', snapshot.original_publish_date);
        applyValue('original_country', snapshot.original_country);
        applyValue('original_language', snapshot.original_language);
        applyValue('width', snapshot.width);
        applyValue('height', snapshot.height);
        applyValue('extras', snapshot.extras);
        applyValue('links', snapshot.links);

        if (Array.isArray(snapshot.authorIds)) {
            if (editForm.id === 'edit-item-form') {
                const nonAuthors = this.pendingContributorsForEdit.filter(item => item.role_type !== 'author');
                this.pendingContributorsForEdit = [
                    ...nonAuthors,
                    ...snapshot.authorIds.map(personId => ({
                        person_id: personId,
                        role_type: 'author',
                        character_name: null
                    }))
                ];
                this.displayContributorsForEdit();
            } else {
                this.pendingAuthorsForEdit = [...snapshot.authorIds];
                this.displayBookAuthorsEditable(this.searchEditBookId, null);
            }
        }
    }

    async showAddBookForm(prefill = null) {
        if (this.people.length === 0) await this.loadPeopleOnly();
        const searchForm = document.getElementById('book-search-form');
        if (searchForm) {
            const data = new FormData(searchForm);
            this.bookSearchState = {
                isbn: (data.get('isbn') || '').trim(),
                title: (data.get('title') || '').trim(),
                author: (data.get('author') || '').trim(),
                source: data.get('source') || 'openlibrary'
            };
        }

        const prefillData = prefill && Object.keys(prefill).length
            ? prefill
            : (this.lastAutofillData || {});
        const container = this.openModalContainer();
        const titleValue = this.escapeHtml(prefillData.title || '');
        const subtitleValue = this.escapeHtml(prefillData.subtitle || '');
        const isbnValue = this.escapeHtml(prefillData.isbn || '');
        const publicationYearValue = this.escapeHtml(prefillData.publication_year || '');
        const publisherValue = this.escapeHtml(prefillData.publisher || '');
        const languageValue = this.escapeHtml(prefillData.language || '');
        const sourceLabel = prefillData.source ? this.escapeHtml(prefillData.source) : '';
        const sourceBanner = sourceLabel ? `<div class="autofill-banner">Autofilled from ${sourceLabel}. You can edit any field.</div>` : '';

        if (!prefillData.authors || !prefillData.authors.length) {
            this.pendingAuthors = [];
        }

        this.pendingAutofillSource = prefillData.source || null;
        this.pendingImportedCoverPath = prefillData.cover_path || null;

        container.innerHTML = `
            <div class="form-container">
                <h2>Add New Book</h2>
                ${sourceBanner}

                <!-- Tab Navigation -->
                <div class="tabs">
                    <button class="tab-button active" onclick="app.switchTab('main')">Main</button>
                    <button class="tab-button" onclick="app.switchTab('details')">Details</button>
                    <button class="tab-button" onclick="app.switchTab('personal')">Personal</button>
                    <button class="tab-button" onclick="app.switchTab('credits')">Credits</button>
                    <button class="tab-button" onclick="app.switchTab('plot-notes')">Plot & Notes</button>
                    <button class="tab-button" onclick="app.switchTab('covers')">Borítók</button>
                    <button class="tab-button" onclick="app.switchTab('links')">Links</button>
                </div>

                <form id="book-form" onsubmit="event.preventDefault(); app.saveBook(this); return false;">

                    <!-- Main Tab -->
                    <div id="main-tab" class="tab-content active">
                        <div class="form-group">
                            <label>Title *</label>
                            <input type="text" name="title" value="${titleValue}" required>
                        </div>

                        <div class="form-group">
                            <label>Subtitle</label>
                            <input type="text" name="subtitle" value="${subtitleValue}">
                        </div>
                        <div class="form-group">
                            <label>ISBN</label>
                            <input type="text" name="isbn" value="${isbnValue}">
                        </div>
                        <div class="form-group">
                            <label>Publication Year</label>
                            <input type="number" name="publication_year" value="${publicationYearValue}">
                        </div>
                        <div class="form-group">
                            <label>Publisher</label>
                            <input type="text" name="publisher" value="${publisherValue}">
                        </div>
                        <div class="form-group">
                            <label>Language</label>
                            <input type="text" name="language" value="${languageValue}">
                        </div>
                        <div class="form-group">
                            <label>Country</label>
                            <input type="text" name="country">
                        </div>
                        <div class="form-group">
                            <label>Format</label>
                            <input type="text" name="format" placeholder="e.g., Hardcover, Paperback">
                        </div>
                        <div class="form-group">
                            <label>Page Count</label>
                            <input type="number" name="pages">
                        </div>
                    </div>

                    <!-- Details Tab -->
                    <div id="details-tab" class="tab-content">
                        <div class="form-group">
                            <label>Genre</label>
                            <input type="text" name="genre">
                        </div>
                        <div class="form-group">
                            <label>Collection Status</label>
                            <select name="collection_status">
                                <option value="true" selected>In Collection</option>
                                <option value="false">Not In Collection</option>
                            </select>
                        </div>
                        <div class="form-group">
                            <label>Location</label>
                            <input type="text" name="location">
                        </div>
                        <div class="form-group">
                            <label>Quantity</label>
                            <input type="number" name="quantity">
                        </div>
                        <div class="form-group">
                            <label>Series</label>
                            <input type="text" name="series">
                        </div>
                        <div class="form-group">
                            <label>Issue No.</label>
                            <input type="text" name="issue_no">
                        </div>
                        <div class="form-group">
                            <label>Edition</label>
                            <input type="text" name="edition">
                        </div>
                        <div class="form-group">
                            <label>Printed By</label>
                            <input type="text" name="printed_by">
                        </div>
                        <div class="form-group">
                            <label>Width</label>
                            <input type="text" name="width" placeholder="e.g., 8.5 in">
                        </div>
                        <div class="form-group">
                            <label>Height</label>
                            <input type="text" name="height" placeholder="e.g., 11 in">
                        </div>
                        <div class="form-group">
                            <label>Original Title</label>
                            <input type="text" name="original_title">
                        </div>
                        <div class="form-group">
                            <label>Original Subtitle</label>
                            <input type="text" name="original_subtitle">
                        </div>
                        <div class="form-group">
                            <label>Original Publisher</label>
                            <input type="text" name="original_publisher">
                        </div>
                        <div class="form-group">
                            <label>Original Publish Date</label>
                            <input type="date" name="original_publish_date">
                        </div>
                        <div class="form-group">
                            <label>Original Country</label>
                            <input type="text" name="original_country">
                        </div>
                        <div class="form-group">
                            <label>Original Language</label>
                            <input type="text" name="original_language">
                        </div>
                        <div class="form-group">
                            <label>Extras</label>
                            <textarea name="extras" rows="3"></textarea>
                        </div>
                        <h3>Audiobook Edition</h3>
                        <div class="form-group">
                            <label><input type="checkbox" name="meta_is_audiobook"> Audiobook</label>
                        </div>
                        <div class="form-group">
                            <label><input type="checkbox" name="meta_abridged"> Abridged</label>
                        </div>
                        <div class="form-group">
                            <label>Audio Files / Parts</label>
                            <textarea name="meta_audio_files" rows="3" placeholder="JSON or a descriptive list of files/parts"></textarea>
                        </div>
                        <div class="form-group">
                            <label>Duration (seconds)</label>
                            <input type="number" name="meta_duration_seconds" min="0">
                        </div>
                        <div class="form-group">
                            <label>Original Publish Year</label>
                            <input type="number" name="meta_original_publish_year">
                        </div>
                    </div>

                    <!-- Personal Tab -->
                    <div id="personal-tab" class="tab-content">
                        <div class="form-group">
                            <label>Owner</label>
                            <input type="text" name="owner">
                        </div>
                        <div class="form-group">
                            <label>Acquisition Date</label>
                            <input type="date" name="acquisition_date">
                        </div>
                        <div class="form-group">
                            <label>Acquisition Source</label>
                            <input type="text" name="acquisition_source" placeholder="e.g., Library, Bookstore, Gift">
                        </div>
                        <div class="form-group">
                            <label>Condition</label>
                            <input type="text" name="condition" placeholder="e.g., New, Good, Worn">
                        </div>
                        <div class="form-group">
                            <label>Signed By</label>
                            <input type="text" name="signed_by">
                        </div>
                        <div class="form-group">
                            <label>Acquisition Price</label>
                            <input type="text" name="acquisition_price" placeholder="e.g., $19.99">
                        </div>
                        <div class="form-group">
                            <label>Current Value</label>
                            <input type="text" name="current_value" placeholder="e.g., $25.00">
                        </div>
                        <div class="form-group">
                            <label>Read It</label>
                            <select name="read_it">
                                <option value="false" selected>No</option>
                                <option value="true">Yes</option>
                            </select>
                        </div>
                        <div class="form-group">
                            <label>Reading Dates</label>
                            <textarea name="reading_dates" rows="2" placeholder="JSON array of dates"></textarea>
                        </div>
                        <div class="form-group">
                            <label>Tags</label>
                            <input type="text" name="tags" placeholder="Comma-separated tags">
                        </div>
                        <div class="form-group">
                            <label>Subjects</label>
                            <input type="text" name="subjects" placeholder="e.g., History, Science">
                        </div>
                        <div class="form-group">
                            <label><input type="checkbox" name="rare"> Rare / Collectible</label>
                        </div>
                    </div>

                    <!-- Credits Tab -->
                    <div id="credits-tab" class="tab-content">
                        <p class="help-text">Assign existing People and choose their role, including narrator for audiobooks.</p>
                        <div id="add-book-authors-section" class="book-authors-section"></div>
                        ${window.ItemRows.editor('characters',prefillData.characters)}
                    </div>

                    <!-- Plot & Notes Tab -->
                    <div id="plot-notes-tab" class="tab-content">
                        <div class="form-group">
                            <label>My Rating</label>
                            <input type="number" name="rating" min="0" max="10">
                        </div>
                        <div class="form-group">
                            <label>Plot</label>
                            <textarea name="plot" rows="5"></textarea>
                        </div>
                        <div class="form-group">
                            <label>Notes</label>
                            <textarea name="notes" rows="5"></textarea>
                        </div>
                    </div>

                    <!-- Covers Tab -->
                    <div id="covers-tab" class="tab-content">
                        <div id="new-book-current-covers" class="current-covers"></div>
                        ${this.getCoversTabContent()}
                        <input type="hidden" name="covers" value="">
                    </div>

                    <!-- Links Tab -->
                    <div id="links-tab" class="tab-content">
                        ${this.getLinksTabContent(prefillData)}
                    </div>

                </form>
                <div class="form-actions">
                    <button type="button" class="btn btn-secondary" onclick="app.showAddBookSearch()">
                        Back to Search
                    </button>
                    <button type="submit" class="btn btn-primary" onclick="document.getElementById('book-form').requestSubmit()">Save Book</button>
                    <button type="button" class="btn btn-secondary" onclick="app.hideForm()">
                        Cancel
                    </button>
                </div>
            </div>
        `;
        window.ItemDetails.bindSectionPicker(container.querySelector('.tabs'),
            this.getTabsForMediaType('book'),'main', id => this.switchTab(id));
        this.mountCovers(container.querySelector('#book-form'), 'book');
        // Initialize authors for new book
        this.displayBookAuthorsForNewBook();

        if (this.pendingImportedCoverPath) {
            this.setImportedCoverPreview(this.pendingImportedCoverPath);
        }
    }

    showAddItemForm(mediaType = 'book') {
        const container = this.openModalContainer();
        this.newItemMediaType = mediaType;

        // Reset state
        this.pendingAuthors = [];
        this.pendingContributors = [];
        this.pendingImportedCoverPath = null;
        this.pendingAutofillSource = null;

        // Media type labels
        const typeLabels = {
            'book': 'Book',
            'comic': 'Comic',
            'movie': 'Movie',
            'game': 'Video Game',
            'music': 'Music Release',
            'board_game': 'Board Game'
        };

        const typeLabel = typeLabels[mediaType] || 'Item';

        // Generate tabs based on media type
        const tabs = this.getTabsForMediaType(mediaType);
        const tabButtons = tabs.map((tab, index) =>
            `<button class="tab-button ${index === 0 ? 'active' : ''}" onclick="app.switchTab('${tab.id}')">${tab.label}</button>`
        ).join('');

        // Generate tab content
        const tabContents = tabs.map((tab, index) =>
            `<div id="${tab.id}-tab" class="tab-content ${index === 0 ? 'active' : ''}">
                ${this.getTabContent(tab.id, mediaType, {})}
            </div>`
        ).join('');

        container.innerHTML = `
            <div class="form-container">
                <h2>Add New ${typeLabel}</h2>

                <!-- Tab Navigation -->
                <div class="tabs">
                    ${tabButtons}
                </div>

                <form id="item-form" onsubmit="event.preventDefault(); app.saveItem(this, this.elements.media_type.value); return false;">
                    ${tabContents}

                    <div class="form-actions">
                        <button type="submit" class="btn btn-primary">Save ${typeLabel}</button>
                        <button type="button" class="btn btn-secondary" onclick="app.hideForm()">Cancel</button>
                    </div>
                </form>
            </div>
        `;

        const form = container.querySelector('#item-form');
        this.bindMediaType(form, {media_type:mediaType}, {});
        this.mountCovers(form, mediaType);
        this.displayContributorsForNewItem();
    }

    getTabsForMediaType(mediaType) {
        const specific = {
            book: { id: 'details', label: 'Kiadás' },
            comic: { id: 'series-info', label: 'Sorozat' },
            movie: { id: 'production', label: 'Gyártás' },
            game: { id: 'game-details', label: 'Játékadatok' },
            music: { id: 'music-details', label: 'Kiadás és számok' },
            board_game: { id: 'board-game-details', label: 'Játékadatok' }
        };
        const credits = { movie: 'Szereplők és stáb', music: 'Előadók és közreműködők', board_game: 'Tervezők és illusztrátorok' };
        const notes = { music: 'Jegyzetek', board_game: 'Leírás és jegyzetek' };
        const known = Object.hasOwn(specific, mediaType);
        return [
            { id: 'main', label: 'Alapadatok' },
            ...(known ? [specific[mediaType]] : []),
            { id: 'personal', label: 'Saját példány' },
            ...(known ? [{ id: 'credits', label: credits[mediaType] || 'Közreműködők' }] : []),
            { id: 'plot-notes', label: Object.hasOwn(notes, mediaType) ? notes[mediaType] : 'Tartalom és jegyzetek' },
            { id: 'covers', label: 'Borítók' },
            { id: 'links', label: 'Linkek' }
        ];
    }

    getTabContent(tabId, mediaType, itemData) {
        switch (tabId) {
            case 'main':
                return this.getMainTabContent(mediaType, itemData);
            case 'details':
                return this.getDetailsTabContent(itemData);
            case 'series-info':
                return this.getSeriesInfoTabContent(itemData);
            case 'production':
                return this.getProductionTabContent(itemData);
            case 'game-details':
                return this.getGameDetailsTabContent(itemData);
            case 'music-details':
                return this.getMusicDetailsTabContent(itemData);
            case 'board-game-details':
                return this.getBoardGameDetailsTabContent(itemData);
            case 'personal':
                return this.getPersonalTabContent(itemData);
            case 'credits':
                return this.getCreditsTabContent(mediaType, itemData);
            case 'plot-notes':
                return this.getPlotNotesTabContent(itemData);
            case 'covers':
                return this.getCoversTabContent(itemData);
            case 'links':
                return this.getLinksTabContent(itemData);
            default:
                return '<p>Tab content not implemented</p>';
        }
    }

    bindMediaType(form, item, metadata) {
        const editor = form.closest('.form-container');
        const bindPicker = tabs => window.ItemDetails.bindSectionPicker(editor.querySelector('.tabs'),
            tabs, form.querySelector('.tab-content.active').id.slice(0,-4), id => this.switchTab(id));
        bindPicker(this.getTabsForMediaType(item.media_type));
        const isNew = form.id === 'item-form';
        let current = item.media_type;
        const panels = new Map();
        const shared = {...item};
        // Keep drafts in detached panels. Only the active type participates in
        // validation and FormData. The shared tabs (including covers) stay mounted.
        const rememberPanel = panel => {
            for (const field of panel.querySelectorAll('[name]')) {
                field.initialValue = field.type === 'checkbox' ? field.checked : field.value;
            }
        };
        const first = form.querySelector('#main-tab')?.nextElementSibling;
        if (!first || !form.elements.media_type) return;
        rememberPanel(first);
        panels.set(current,first);
        form.addEventListener('change', event => {
            const select = event.target;
            if (select.name !== 'media_type' || current === select.value) return;
            const next = select.value;
            const previous = panels.get(current);
            const dirty = [...previous.querySelectorAll('[name]')].some(field =>
                field.initialValue !== (field.type === 'checkbox' ? field.checked : field.value));
            if (form.dataset.saving || this.coverManager?.busy || this.coverManager?.pending ||
                (dirty && !window.confirm('Az aktuális típus külön fülén módosításaid vannak. Mentéskor csak a kiválasztott típus mezői mentődnek. Folytatod a váltást?'))) {
                select.value = current;
                return;
            }
            const main = form.querySelector('#main-tab');
            for (const input of main.querySelectorAll('[name]')) shared[input.name] = input.value;
            shared.collection_status = shared.collection_status === 'true';
            const tabs = this.getTabsForMediaType(next);
            const specific = tabs[1];
            if (!panels.has(next)) {
                const panel = document.createElement('div');
                panel.id = specific.id + '-tab';
                panel.className = 'tab-content';
                const values = {...metadata, ...item};
                if (next === 'movie') values.original_title = metadata.original_title ?? '';
                panel.innerHTML = this.getTabContent(specific.id,next,values);
                rememberPanel(panel);
                panels.set(next,panel);
            }
            previous.replaceWith(panels.get(next));
            current = next;
            main.innerHTML = this.getMainTabContent(next,shared);
            const notice = main.querySelector('[data-type-notice]');
            if (!isNew && next !== item.media_type) {
                notice.hidden = false;
                notice.textContent = 'A típus mentéskor változik meg. A korábbi típus mentett adatai megmaradnak a részletekben.';
            }
            const buttons = editor.querySelectorAll('.tabs .tab-button');
            tabs.forEach(({id,label},i) => {
                buttons[i].textContent = label;
                buttons[i].setAttribute('onclick', `app.switchTab('${id}')`);
            });
            bindPicker(tabs);
            if (isNew) {
                this.newItemMediaType = next;
                editor.querySelector('h2').textContent = 'Új tétel – ' + this.getMediaTypeLabel(next);
                form.querySelector('[type=submit]').textContent = 'Mentés';
                if (this.coverManager) {
                    this.coverManager.type = next;
                    this.coverManager.render();
                }
                this.displayContributorsForNewItem();
            } else {
                const search = editor.querySelector('[onclick*="showEditBookSearch"]');
                if (search) search.hidden = next !== 'book';
                this.displayContributorsForEdit();
            }
            form.elements.media_type.focus({preventScroll:true});
        });
    }

    getMainTabContent(mediaType, itemData) {
        const titleLabels = {
            'game': 'Game Title',
            'board_game': 'Game Title',
            'music': 'Album / Release Title'
        };
        const titleLabel = titleLabels[mediaType] || 'Title';
        const yearLabel = ['movie', 'music', 'game'].includes(mediaType)
            ? 'Release Year'
            : 'Publication Year';
        const identifierLabels = {
            'book': 'ISBN',
            'comic': 'ISBN / Barcode',
            'movie': 'Barcode',
            'game': 'UPC',
            'music': 'UPC / Barcode',
            'board_game': 'Barcode'
        };

        return `
            <div class="form-group">
                <label for="item-media-type">Médiatípus</label>
                <select id="item-media-type" name="media_type">
                    ${Object.keys(identifierLabels).map(type => `<option value="${type}" ${type === mediaType ? 'selected' : ''}>${this.getMediaTypeLabel(type)}</option>`).join('')}
                </select>
                <p data-type-notice role="status" class="help-text" hidden></p>
            </div>
            <div class="form-group">
                <label>${titleLabel} *</label>
                <input type="text" name="title" value="${this.escapeHtml(itemData.title ?? '')}" required>
            </div>

            <div class="form-group">
                <label>Subtitle</label>
                <input type="text" name="subtitle" value="${this.escapeHtml(itemData.subtitle ?? '')}">
            </div>
            <div class="form-group">
                <label>${identifierLabels[mediaType] || 'Identifier'}</label>
                <input type="text" name="isbn" value="${this.escapeHtml(itemData.isbn ?? '')}">
            </div>
            <div class="form-group">
                <label>${yearLabel}</label>
                <input type="number" name="publication_year" value="${this.escapeHtml(itemData.publication_year ?? '')}">
            </div>
            <div class="form-group">
                <label>${mediaType === 'movie' ? 'Studio' : mediaType === 'music' ? 'Label' : 'Publisher'}</label>
                <input type="text" name="publisher" value="${this.escapeHtml(itemData.publisher ?? '')}">
            </div>
            <div class="form-group">
                <label>Language</label>
                <input type="text" name="language" value="${this.escapeHtml(itemData.language ?? '')}">
            </div>
            <div class="form-group">
                <label>Country</label>
                <input type="text" name="country" value="${this.escapeHtml(itemData.country ?? '')}">
            </div>
            <div class="form-group">
                <label>Format</label>
                <input type="text" name="format" placeholder="${this.getFormatPlaceholder(mediaType)}" value="${this.escapeHtml(itemData.format ?? '')}">
            </div>
            <div class="form-group">
                <label>Series / Franchise / Product Line</label>
                <input type="text" name="series" value="${this.escapeHtml(itemData.series ?? '')}">
            </div>
            <div class="form-group">
                <label>Edition / Release Variant</label>
                <input type="text" name="edition" value="${this.escapeHtml(itemData.edition ?? '')}">
            </div>
            ${mediaType === 'book' || mediaType === 'comic' ? `
            <div class="form-group">
                <label>Page Count</label>
                <input type="number" name="pages" value="${this.escapeHtml(itemData.pages ?? '')}">
            </div>
            ` : ''}
            <div class="form-group">
                <label>Genre</label>
                <input type="text" name="genre" value="${this.escapeHtml(itemData.genre ?? '')}">
            </div>
            <div class="form-group">
                <label>Collection Status</label>
                <select name="collection_status">
                    <option value="true" ${itemData.collection_status !== false ? 'selected' : ''}>In Collection</option>
                    <option value="false" ${itemData.collection_status === false ? 'selected' : ''}>Not In Collection</option>
                </select>
            </div>
            <div class="form-group">
                <label>Location</label>
                <input type="text" name="location" value="${this.escapeHtml(itemData.location ?? '')}">
            </div>
            <div class="form-group">
                <label>Quantity</label>
                <input type="number" name="quantity" value="${this.escapeHtml(itemData.quantity ?? '')}">
            </div>
        `;
    }

    getFormatPlaceholder(mediaType) {
        const placeholders = {
            'book': 'e.g., Hardcover, Paperback',
            'comic': 'e.g., Single Issue, Trade Paperback, Tankōbon, Magazine',
            'movie': 'e.g., Blu-ray, DVD, Digital',
            'game': 'e.g., Cartridge, Disc, Digital',
            'music': 'e.g., CD, LP, Digital',
            'board_game': 'e.g., Base Game, Expansion, Card Game'
        };
        return placeholders[mediaType] || 'Format';
    }

    getDetailsTabContent(itemData) {
        return `
            <div class="form-group">
                <label>Issue No.</label>
                <input type="text" name="issue_no" value="${this.escapeHtml(itemData.issue_no ?? '')}">
            </div>
            <div class="form-group">
                <label>Printed By</label>
                <input type="text" name="printed_by" value="${this.escapeHtml(itemData.printed_by ?? '')}">
            </div>
            <div class="form-group">
                <label>Width</label>
                <input type="text" name="width" placeholder="e.g., 8.5 in" value="${this.escapeHtml(itemData.width ?? '')}">
            </div>
            <div class="form-group">
                <label>Height</label>
                <input type="text" name="height" placeholder="e.g., 11 in" value="${this.escapeHtml(itemData.height ?? '')}">
            </div>
            <div class="form-group">
                <label>Original Title</label>
                <input type="text" name="original_title" value="${this.escapeHtml(itemData.original_title ?? '')}">
            </div>
            <div class="form-group">
                <label>Original Subtitle</label>
                <input type="text" name="original_subtitle" value="${this.escapeHtml(itemData.original_subtitle ?? '')}">
            </div>
            <div class="form-group">
                <label>Original Publisher</label>
                <input type="text" name="original_publisher" value="${this.escapeHtml(itemData.original_publisher ?? '')}">
            </div>
            <div class="form-group">
                <label>Original Publish Date</label>
                <input type="date" name="original_publish_date" value="${this.escapeHtml(itemData.original_publish_date ?? '')}">
            </div>
            <div class="form-group">
                <label>Original Country</label>
                <input type="text" name="original_country" value="${this.escapeHtml(itemData.original_country ?? '')}">
            </div>
            <div class="form-group">
                <label>Original Language</label>
                <input type="text" name="original_language" value="${this.escapeHtml(itemData.original_language ?? '')}">
            </div>
            <div class="form-group">
                <label>Extras</label>
                <textarea name="extras" rows="3">${this.escapeHtml(itemData.extras ?? '')}</textarea>
            </div>
            <h3>Audiobook Edition</h3>
            <div class="form-group">
                <label><input type="checkbox" name="meta_is_audiobook" ${this.isTruthyMetadata(itemData.is_audiobook) ? 'checked' : ''}> Audiobook</label>
            </div>
            <div class="form-group">
                <label><input type="checkbox" name="meta_abridged" ${this.isTruthyMetadata(itemData.abridged) ? 'checked' : ''}> Abridged</label>
            </div>
            <div class="form-group">
                <label>Audio Files / Parts</label>
                <textarea name="meta_audio_files" rows="3" placeholder="JSON or a descriptive list of files/parts">${this.escapeHtml(itemData.audio_files ?? '')}</textarea>
            </div>
            <div class="form-group">
                <label>Duration (seconds)</label>
                <input type="number" name="meta_duration_seconds" min="0" value="${this.escapeHtml(itemData.duration_seconds ?? '')}">
            </div>
            <div class="form-group">
                <label>Original Publish Year</label>
                <input type="number" name="meta_original_publish_year" value="${this.escapeHtml(itemData.original_publish_year ?? '')}">
            </div>
        `;
    }

    getSeriesInfoTabContent(itemData) {
        return `
            <div class="form-group">
                <label>Issue/Volume Number</label>
                <input type="text" name="issue_no" value="${this.escapeHtml(itemData.issue_no ?? '')}">
            </div>
            <div class="form-group">
                <label>Story Arc</label>
                <input type="text" name="original_title" placeholder="e.g., The Dark Phoenix Saga" value="${this.escapeHtml(itemData.original_title ?? '')}">
            </div>
            <h3>Comic / Manga Metadata</h3>
            <div class="form-group"><label>Barcode</label><input type="text" name="meta_barcode" value="${this.escapeHtml(itemData.barcode ?? '')}"></div>
            <div class="form-group"><label>Series Group</label><input type="text" name="meta_series_group" value="${this.escapeHtml(itemData.series_group ?? '')}"></div>
            <div class="form-group"><label>Release Year</label><input type="number" name="meta_release_year" value="${this.escapeHtml(itemData.release_year ?? '')}"></div>
            <div class="form-group"><label><input type="checkbox" name="meta_tpb" ${this.isTruthyMetadata(itemData.tpb) ? 'checked' : ''}> Trade Paperback / Collected Edition</label></div>
            <div class="form-group"><label><input type="checkbox" name="meta_wraparound_cover" ${this.isTruthyMetadata(itemData.wraparound_cover) ? 'checked' : ''}> Wraparound Cover</label></div>
            <div class="form-group"><label><input type="checkbox" name="meta_is_key_comic" ${this.isTruthyMetadata(itemData.is_key_comic) ? 'checked' : ''}> Key Comic</label></div>
            <div class="form-group"><label>Key Category</label><input type="text" name="meta_key_category" value="${this.escapeHtml(itemData.key_category ?? '')}"></div>
            <div class="form-group"><label>Grade</label><input type="text" name="meta_grade" value="${this.escapeHtml(itemData.grade ?? '')}"></div>
            <div class="form-group"><label><input type="checkbox" name="meta_slabbed" ${this.isTruthyMetadata(itemData.slabbed) ? 'checked' : ''}> Slabbed / Encapsulated</label></div>
        `;
    }

    getProductionTabContent(itemData) {
        return `
            <div class="form-group">
                <label>Original Title</label>
                <input type="text" name="meta_original_title" value="${this.escapeHtml(itemData.original_title ?? '')}">
            </div>
            <div class="form-group">
                <label>Runtime (minutes)</label>
                <input type="number" name="meta_runtime" min="0" value="${this.escapeHtml(itemData.runtime ?? '')}">
            </div>
            <div class="form-group">
                <label>IMDb URL</label>
                <input type="url" name="meta_imdb_url" value="${this.escapeHtml(itemData.imdb_url ?? '')}">
            </div>
            <div class="form-group">
                <label>IMDb Rating</label>
                <input type="number" name="meta_imdb_rating" min="0" max="10" step="0.1" value="${this.escapeHtml(itemData.imdb_rating ?? '')}">
            </div>
            <div class="form-group">
                <label>IMDb Votes</label>
                <input type="number" name="meta_imdb_votes" min="0" value="${this.escapeHtml(itemData.imdb_votes ?? '')}">
            </div>
            <div class="form-group">
                <label>TMDb ID</label>
                <input type="text" name="meta_tmdb_id" value="${this.escapeHtml(itemData.tmdb_id ?? '')}">
            </div>
            <div class="form-group"><label>Theatrical Release Year</label><input type="number" name="meta_release_year" value="${this.escapeHtml(itemData.release_year ?? '')}"></div>
            <div class="form-group"><label>DVD / Home Release Year</label><input type="number" name="meta_dvd_release_year" value="${this.escapeHtml(itemData.dvd_release_year ?? '')}"></div>
            <div class="form-group">
                <label>Audience Rating</label>
                <input type="text" name="meta_audience_rating" placeholder="e.g., PG-13" value="${this.escapeHtml(itemData.audience_rating ?? '')}">
            </div>
            <div class="form-group"><label>Screen Ratio</label><input type="text" name="meta_screen_ratio" placeholder="e.g., 2.39:1" value="${this.escapeHtml(itemData.screen_ratio ?? '')}"></div>
            <div class="form-group"><label>Color</label><input type="text" name="meta_color" placeholder="e.g., Color, Black & White" value="${this.escapeHtml(itemData.color ?? '')}"></div>
            <div class="form-group"><label>HDR</label><input type="text" name="meta_hdr" placeholder="e.g., HDR10, Dolby Vision" value="${this.escapeHtml(itemData.hdr ?? '')}"></div>
            <div class="form-group"><label>Disc Count</label><input type="number" name="meta_nr_discs" min="0" value="${this.escapeHtml(itemData.nr_discs ?? '')}"></div>
            <div class="form-group"><label>Studio</label><input type="text" name="meta_studio" value="${this.escapeHtml(itemData.studio ?? '')}"></div>
            <div class="form-group">
                <label><input type="checkbox" name="meta_is_tv_series" ${this.isTruthyMetadata(itemData.is_tv_series) ? 'checked' : ''}> TV Series</label>
            </div>
            <div class="form-group">
                <label>Episode Count</label>
                <input type="number" name="meta_episode_count" min="0" value="${this.escapeHtml(itemData.episode_count ?? '')}">
            </div>
        `;
    }

    getGameDetailsTabContent(itemData) {
        return `
            <div class="form-group">
                <label>Platform</label>
                <input type="text" name="meta_platform" placeholder="e.g., PlayStation 5, PC, Xbox" value="${this.escapeHtml(itemData.platform ?? '')}">
            </div>
            <div class="form-group"><label>CLZ Platform ID</label><input type="text" name="meta_clz_platform_id" value="${this.escapeHtml(itemData.clz_platform_id ?? '')}"></div>
            <div class="form-group">
                <label>Developer</label>
                <input type="text" name="meta_developer" placeholder="e.g., Naughty Dog" value="${this.escapeHtml(itemData.developer ?? '')}">
            </div>
            <div class="form-group">
                <label>ESRB Rating</label>
                <input type="text" name="meta_audience_rating" placeholder="e.g., E, T, M" value="${this.escapeHtml(itemData.audience_rating ?? '')}">
            </div>
            <div class="form-group"><label>Review Rating</label><input type="number" name="meta_review_rating" min="0" max="100" value="${this.escapeHtml(itemData.review_rating ?? '')}"></div>
            <div class="form-group"><label>Disc Count</label><input type="number" name="meta_nr_disks" min="0" value="${this.escapeHtml(itemData.nr_disks ?? '')}"></div>
            <div class="form-group"><label>Multiplayer</label><input type="text" name="meta_multiplayer" placeholder="e.g., 1–4 local, online co-op" value="${this.escapeHtml(itemData.multiplayer ?? '')}"></div>
            <div class="form-group">
                <label>Region</label>
                <input type="text" name="meta_region" placeholder="e.g., NTSC-U, PAL, NTSC-J" value="${this.escapeHtml(itemData.region ?? '')}">
            </div>
            <div class="form-group"><label><input type="checkbox" name="meta_is_hardware" ${this.isTruthyMetadata(itemData.is_hardware) ? 'checked' : ''}> Gaming Hardware</label></div>
            <div class="form-group"><label>UPC</label><input type="text" name="meta_upc" value="${this.escapeHtml(itemData.upc ?? '')}"></div>
            <div class="form-group"><label>Media Kind</label><select name="meta_media_kind"><option value="">Unspecified</option><option value="game" ${itemData.media_kind === 'game' ? 'selected' : ''}>Game</option><option value="hardware" ${itemData.media_kind === 'hardware' ? 'selected' : ''}>Hardware</option></select></div>
            <div class="form-group"><label>Hardware Category</label><input type="text" name="meta_hardware_category" placeholder="e.g., Console, Controller" value="${this.escapeHtml(itemData.hardware_category ?? '')}"></div>
            <div class="form-group"><label>Description</label><textarea name="meta_description" rows="4">${this.escapeHtml(itemData.description ?? '')}</textarea></div>
        `;
    }

    getMusicDetailsTabContent(itemData = {}) {
        return `
            <div class="form-group"><label>Album Artist</label><input type="text" name="meta_album_artist" value="${this.escapeHtml(itemData.album_artist ?? '')}"></div>
            <div class="form-group"><label>Label</label><input type="text" name="meta_label" value="${this.escapeHtml(itemData.label ?? '')}"></div>
            <div class="form-group"><label>Catalog Number</label><input type="text" name="meta_catalog_number" value="${this.escapeHtml(itemData.catalog_number ?? '')}"></div>
            <div class="form-group"><label>Packaging</label><input type="text" name="meta_packaging" placeholder="e.g., Jewel Case, Gatefold" value="${this.escapeHtml(itemData.packaging ?? '')}"></div>
            <div class="form-group"><label>Length (seconds)</label><input type="number" name="meta_length_seconds" min="0" value="${this.escapeHtml(itemData.length_seconds ?? '')}"></div>
            <div class="form-group"><label>Disc Count</label><input type="number" name="meta_disc_count" min="1" value="${this.escapeHtml(itemData.disc_count ?? '')}"></div>
            <div class="form-group"><label>Track Count</label><input type="number" name="meta_track_count" min="0" value="${this.escapeHtml(itemData.track_count ?? '')}"></div>
            <div class="form-group"><label>Original Release Year</label><input type="number" name="meta_original_release_year" value="${this.escapeHtml(itemData.original_release_year ?? '')}"></div>
            <div class="form-group"><label>Recording Year</label><input type="number" name="meta_recording_year" value="${this.escapeHtml(itemData.recording_year ?? '')}"></div>
            <div class="form-group"><label><input type="checkbox" name="meta_live" ${this.isTruthyMetadata(itemData.live) ? 'checked' : ''}> Live Recording</label></div>
            <div class="form-group"><label>Sound</label><input type="text" name="meta_sound" placeholder="e.g., Stereo, Mono, 5.1" value="${this.escapeHtml(itemData.sound ?? '')}"></div>
            <div class="form-group"><label>SPARS Code</label><input type="text" name="meta_spar_code" placeholder="e.g., AAD, ADD, DDD" value="${this.escapeHtml(itemData.spar_code ?? '')}"></div>
            <div class="form-group"><label>Vinyl Color</label><input type="text" name="meta_vinyl_color" value="${this.escapeHtml(itemData.vinyl_color ?? '')}"></div>
            <div class="form-group"><label>Vinyl Weight</label><input type="text" name="meta_vinyl_weight" placeholder="e.g., 180g" value="${this.escapeHtml(itemData.vinyl_weight ?? '')}"></div>
            <div class="form-group"><label>RPM</label><input type="text" name="meta_rpm" placeholder="e.g., 33⅓" value="${this.escapeHtml(itemData.rpm ?? '')}"></div>
            <div class="form-group"><label>UPC</label><input type="text" name="meta_upc" value="${this.escapeHtml(itemData.upc ?? '')}"></div>
            <div class="form-group"><label>Track List (JSON)</label><textarea name="meta_tracks_json" rows="8" placeholder='[{"disc":1,"track":1,"title":"..."}]'>${this.escapeHtml(itemData.tracks_json ?? '')}</textarea></div>
        `;
    }

    getBoardGameDetailsTabContent(itemData = {}) {
        return `
            <div class="form-group"><label>Minimum Players</label><input type="number" name="meta_min_players" min="1" value="${this.escapeHtml(itemData.min_players ?? '')}"></div>
            <div class="form-group"><label>Maximum Players</label><input type="number" name="meta_max_players" min="1" value="${this.escapeHtml(itemData.max_players ?? '')}"></div>
            <div class="form-group"><label>Minimum Play Time (minutes)</label><input type="number" name="meta_min_play_time" min="0" value="${this.escapeHtml(itemData.min_play_time ?? '')}"></div>
            <div class="form-group"><label>Maximum Play Time (minutes)</label><input type="number" name="meta_max_play_time" min="0" value="${this.escapeHtml(itemData.max_play_time ?? '')}"></div>
            <div class="form-group"><label>Minimum Age</label><input type="number" name="meta_minimum_age" min="0" value="${this.escapeHtml(itemData.minimum_age ?? '')}"></div>
            <div class="form-group"><label>Complexity (1–5)</label><input type="number" name="meta_complexity" min="1" max="5" step="0.01" value="${this.escapeHtml(itemData.complexity ?? '')}"></div>
            <div class="form-group"><label>Mechanics</label><input type="text" name="meta_mechanics" placeholder="e.g., Deck Building, Worker Placement" value="${this.escapeHtml(itemData.mechanics ?? '')}"></div>
            <div class="form-group"><label>Categories</label><input type="text" name="meta_categories" value="${this.escapeHtml(itemData.categories ?? '')}"></div>
            <div class="form-group"><label><input type="checkbox" name="meta_is_expansion" ${this.isTruthyMetadata(itemData.is_expansion) ? 'checked' : ''}> Expansion</label></div>
            <div class="form-group"><label>Base Game</label><input type="text" name="meta_base_game" value="${this.escapeHtml(itemData.base_game ?? '')}"></div>
        `;
    }

    getPersonalTabContent(itemData) {
        return `
            <div class="form-group">
                <label>Owner</label>
                <input type="text" name="owner" value="${this.escapeHtml(itemData.owner ?? '')}">
            </div>
            <div class="form-group">
                <label>Acquisition Date</label>
                <input type="date" name="acquisition_date" value="${this.escapeHtml(itemData.acquisition_date ?? '')}">
            </div>
            <div class="form-group">
                <label>Store</label>
                <input type="text" name="acquisition_source" placeholder="e.g., Library, Bookstore, Gift" value="${this.escapeHtml(itemData.acquisition_source ?? '')}">
            </div>
            <div class="form-group">
                <label>Condition</label>
                <input type="text" name="condition" placeholder="e.g., New, Good, Worn" value="${this.escapeHtml(itemData.condition ?? '')}">
            </div>
            <div class="form-group">
                <label>Signed By</label>
                <input type="text" name="signed_by" value="${this.escapeHtml(itemData.signed_by ?? '')}">
            </div>
            <div class="form-group">
                <label>Purchase Price</label>
                <input type="text" name="acquisition_price" placeholder="e.g., $19.99" value="${this.escapeHtml(itemData.acquisition_price ?? '')}">
            </div>
            <div class="form-group">
                <label>Current Value</label>
                <input type="text" name="current_value" placeholder="e.g., $25.00" value="${this.escapeHtml(itemData.current_value ?? '')}">
            </div>
            <div class="form-group">
                <label>Read/Watched/Played</label>
                <select name="read_it">
                    <option value="false" ${itemData.read_it ? '' : 'selected'}>No</option>
                    <option value="true" ${itemData.read_it ? 'selected' : ''}>Yes</option>
                </select>
            </div>
            <div class="form-group">
                <label>Reading / Viewing / Play Dates</label>
                <textarea name="reading_dates" rows="2" placeholder='["2026-07-31"]'>${this.escapeHtml(itemData.reading_dates ?? '')}</textarea>
            </div>
            <div class="form-group">
                <label>Tags</label>
                <input type="text" name="tags" placeholder="Comma-separated tags" value="${this.escapeHtml(itemData.tags ?? '')}">
            </div>
            <div class="form-group">
                <label>Subjects</label>
                <input type="text" name="subjects" placeholder="e.g., History, Science" value="${this.escapeHtml(itemData.subjects ?? '')}">
            </div>
            <div class="form-group">
                <label><input type="checkbox" name="rare" ${itemData.rare ? 'checked' : ''}> Rare / Collectible</label>
            </div>
        `;
    }

    getCreditsTabContent(mediaType, itemData) {
        return `
            <div id="item-contributors-section" class="book-authors-section"></div>
            ${window.ItemRows.editor('characters',itemData.characters)}
        `;
    }

    getContributorRoles(mediaType) {
        const roles = {
            book: ['author', 'editor', 'translator', 'illustrator', 'cover_artist', 'foreword', 'photographer', 'narrator', 'ghostwriter', 'contributor'],
            comic: ['writer', 'artist', 'penciller', 'inker', 'colorist', 'letterer', 'scripter', 'plotter', 'painter', 'separator', 'cover_artist', 'cover_penciller', 'cover_inker', 'cover_colorist', 'editor', 'editor_in_chief', 'translator'],
            movie: ['actor', 'director', 'producer', 'cinematographer', 'musician', 'writer', 'editor'],
            game: ['designer', 'programmer', 'sound_music', 'graphics_designer', 'writer', 'producer'],
            music: ['album_artist', 'composer', 'conductor', 'songwriter', 'musician', 'engineer', 'producer'],
            board_game: ['designer', 'artist', 'illustrator', 'writer', 'editor']
        };
        return roles[mediaType] || ['contributor'];
    }

    getDefaultContributorRole(mediaType) {
        const defaults = {
            book: 'author',
            comic: 'writer',
            movie: 'actor',
            game: 'designer',
            music: 'album_artist',
            board_game: 'designer'
        };
        return defaults[mediaType] || 'contributor';
    }

    contributorRoleOptions(mediaType, selectedRole) {
        const roles = this.getContributorRoles(mediaType);
        if (selectedRole && !roles.includes(selectedRole)) roles.push(selectedRole);
        return roles.map(role => `
            <option value="${this.escapeHtml(role)}" ${role === selectedRole ? 'selected' : ''}>
                ${this.escapeHtml(this.roleLabel(role))}
            </option>
        `).join('');
    }

    async displayContributorsForNewItem() {
        const section = document.getElementById('item-contributors-section');
        if (!section) return;
        if (this.people.length === 0) await this.loadPeopleOnly();

        if (section.isConnected) this.renderContributorRows(section, this.newItemMediaType, this.pendingContributors, false);
    }

    addPendingContributor(personId) {
        const id = parseInt(personId);
        if (!id || this.pendingContributors.some(contributor => contributor.person_id === id)) return;
        this.pendingContributors.push({
            person_id: id,
            role_type: this.getDefaultContributorRole(this.newItemMediaType),
            character_name: null
        });
        this.displayContributorsForNewItem();
    }

    updatePendingContributor(index, field, value) {
        if (!this.pendingContributors[index]) return;
        this.pendingContributors[index][field] = value || null;
    }

    removePendingContributor(index) {
        this.pendingContributors.splice(index, 1);
        this.displayContributorsForNewItem();
    }

    async loadContributorsForEdit(itemId) {
        const section = document.getElementById('edit-item-contributors-section');
        if (!section) return;
        if (this.people.length === 0) await this.loadPeopleOnly();

        if (!section.isConnected) return;
        const response = await catalogClient.fetch(`${API_BASE}/items/${itemId}/people`);
        if (!response.ok) throw new Error('Failed to load item contributors');
        const contributors = await response.json();
        if (!section.isConnected || this.editingBookId !== itemId) return;
        this.originalContributorsForEdit = contributors.map(contributor => ({ ...contributor }));
        this.pendingContributorsForEdit = contributors.map(contributor => ({ ...contributor }));
        this.displayContributorsForEdit();
    }

    displayContributorsForEdit() {
        const section = document.getElementById('edit-item-contributors-section');
        if (!section) return;
        this.renderContributorRows(section,section.closest('form').elements.media_type.value,this.pendingContributorsForEdit,true);
    }

    renderContributorRows(section,mediaType,contributors,editing) {
        const suffix = editing ? 'ForEdit' : '';
        const rows = contributors.map((contributor,index) => {
            const person = this.people.find(p => p.id === contributor.person_id);
            const name = this.escapeHtml(person?.name || 'Személy #' + contributor.person_id);
            return `<div class="contributor-item">
                <strong>${name}</strong>
                <select aria-label="${name} szerepköre" onchange="app.updatePendingContributor${suffix}(${index}, 'role_type', this.value)">
                    ${this.contributorRoleOptions(mediaType, contributor.role_type)}
                </select>
                <input type="text" aria-label="${name} szerepe vagy feltüntetett neve" placeholder="Szerep vagy feltüntetett név"
                       value="${this.escapeHtml(contributor.character_name || '')}"
                       oninput="app.updatePendingContributor${suffix}(${index}, 'character_name', this.value)">
                <button type="button" class="sheet-tool" aria-label="${name} eltávolítása"
                        onclick="app.removePendingContributor${suffix}(${index})">Eltávolítás</button>
            </div>`;
        }).join('');
        const available = this.people.filter(person => !contributors.some(row => row.person_id === person.id));
        section.innerHTML = `<div class="book-authors form-group">
            <h4>Kapcsolt személyek</h4>
            ${rows}
            ${available.length ? `<select aria-label="Személy hozzáadása" onchange="app.addPendingContributor${suffix}(this.value)">
                <option value="">Személy hozzáadása…</option>
                ${available.map(person => '<option value="' + Number(person.id) + '">' + this.escapeHtml(person.name) + '</option>').join('')}
            </select>` : ''}
            ${!this.people.length ? '<p class="help-text">A Személyek oldalon felvett embereket itt kapcsolhatod a tételhez.</p>' : ''}
        </div>`;
    }

    addPendingContributorForEdit(personId) {
        const id = parseInt(personId);
        if (!id || this.pendingContributorsForEdit.some(contributor => contributor.person_id === id)) return;
        const mediaType = document.getElementById('edit-item-form').elements.media_type.value;
        this.pendingContributorsForEdit.push({
            person_id: id,
            role_type: this.getDefaultContributorRole(mediaType),
            character_name: null
        });
        this.displayContributorsForEdit();
    }

    updatePendingContributorForEdit(index, field, value) {
        if (!this.pendingContributorsForEdit[index]) return;
        this.pendingContributorsForEdit[index][field] = value || null;
    }

    removePendingContributorForEdit(index) {
        this.pendingContributorsForEdit.splice(index, 1);
        this.displayContributorsForEdit();
    }

    async syncContributorsForEdit(itemId) {
        const request = this.editRequest;
        const originalById = new Map(this.originalContributorsForEdit.map(item => [item.id, item]));
        const pendingIds = new Set(this.pendingContributorsForEdit.filter(item => item.id != null).map(item => item.id));

        for (const [linkId] of originalById) {
            if (this.editRequest !== request) return;
            if (!pendingIds.has(linkId)) {
                const response = await catalogClient.fetch(`${API_BASE}/items/${itemId}/people-links/${linkId}`, { method: 'DELETE' });
                if (!response.ok) throw new Error(`Failed to remove contributor link ${linkId}`);
            }
        }
        for (const contributor of this.pendingContributorsForEdit) {
            if (this.editRequest !== request) return;
            const original = originalById.get(contributor.id);
            if (original && original.role_type === contributor.role_type &&
                (original.character_name || null) === (contributor.character_name || null)) continue;
            const payload = {
                role_type: contributor.role_type,
                character_name: contributor.character_name || null
            };
            const response = await catalogClient.fetch(
                `${API_BASE}/items/${itemId}/${original ? `people-links/${original.id}` : 'people'}`,
                {
                    method: original ? 'PUT' : 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(original ? payload : { person_id: contributor.person_id, ...payload })
                }
            );
            if (!response.ok) throw new Error(`Failed to save contributor ${contributor.person_id}`);
        }
        if (this.editRequest !== request) return;
        this.originalContributorsForEdit = [];
        this.pendingContributorsForEdit = [];
    }

    isTruthyMetadata(value) {
        return value === true || String(value).toLowerCase() === 'true' || String(value) === '1';
    }

    getPlotNotesTabContent(itemData) {
        return `
            <div class="form-group">
                <label>My Rating</label>
                <input type="number" name="rating" min="0" max="10" value="${this.escapeHtml(itemData.rating ?? '')}">
            </div>
            <div class="form-group">
                <label>Plot/Synopsis</label>
                <textarea name="plot" rows="5">${this.escapeHtml(itemData.plot ?? '')}</textarea>
            </div>
            <div class="form-group">
                <label>Notes</label>
                <textarea name="notes" rows="5">${this.escapeHtml(itemData.notes ?? '')}</textarea>
            </div>
        `;
    }

    getCoversTabContent() {
        return '<section class="cover-manager" aria-label="Borítókezelés"></section>';
    }

    closeCovers() {
        this.coverManager?.close();
        this.coverManager = null;
    }

    mountCovers(form, mediaType, id = null, instance = null) {
        this.closeCovers();
        const host = form.querySelector('.cover-manager');
        if (!host) return;
        this.coverManager = new window.CoverManager(catalogClient,host,mediaType,id,record => {
            this.applyCoverChange(record);
            form.initialCovers = record.covers;
        },instance);
    }

    applyCoverChange(record) {
        const changes = {covers:record.covers, last_modified:record.last_modified};
        const item = this.books.find(row => row.id === record.id);
        if (item) Object.assign(item,changes);
        if (this.selectedBook?.id === record.id) {
            Object.assign(this.selectedBook,changes);
            const cover = document.querySelector('.library-detail-panel .book-cover-section');
            if (cover) cover.innerHTML = this.renderBookCover(this.selectedBook);
        }
        if (this.currentPage === 'library') this.displayBooks();
    }

    getLinksTabContent(itemData) {
        return window.ItemRows.editor('links',itemData.links);
    }

    async saveItem(form, mediaType) {
        if (!window.ItemRows.validate(form)) return;
        const data = new FormData(form);
        const itemData = {
            media_type: mediaType,
            title: data.get('title'),
            subtitle: data.get('subtitle') || null,
            isbn: data.get('isbn') || null,
            genre: data.get('genre') || null,
            collection_status: data.get('collection_status') === 'true',
            location: data.get('location') || null,
            quantity: data.get('quantity') ? parseInt(data.get('quantity')) : null,
            publication_year: data.get('publication_year') ? parseInt(data.get('publication_year')) : null,
            publisher: data.get('publisher') || null,
            language: data.get('language') || null,
            country: data.get('country') || null,
            format: data.get('format') || null,
            pages: data.get('pages') ? parseInt(data.get('pages')) : null,
            series: data.get('series') || null,
            issue_no: data.get('issue_no') || null,
            edition: data.get('edition') || null,
            printed_by: data.get('printed_by') || null,
            width: data.get('width') || null,
            height: data.get('height') || null,
            original_title: data.get('original_title') || null,
            original_subtitle: data.get('original_subtitle') || null,
            original_publisher: data.get('original_publisher') || null,
            original_publish_date: data.get('original_publish_date') || null,
            original_country: data.get('original_country') || null,
            original_language: data.get('original_language') || null,
            extras: data.get('extras') || null,
            owner: data.get('owner') || null,
            acquisition_date: data.get('acquisition_date') || null,
            acquisition_source: data.get('acquisition_source') || null,
            condition: data.get('condition') || null,
            signed_by: data.get('signed_by') || null,
            acquisition_price: data.get('acquisition_price') || null,
            current_value: data.get('current_value') || null,
            read_it: data.get('read_it') === 'true',
            reading_dates: data.get('reading_dates') || null,
            tags: data.get('tags') || null,
            subjects: data.get('subjects') || null,
            rare: data.has('rare'),
            rating: data.get('rating') ? parseInt(data.get('rating')) : null,
            plot: data.get('plot') || null,
            notes: data.get('notes') || null,
            characters: data.get('characters') || null,
            links: data.get('links') || null
        };
        const typeMetadata = {};
        form.querySelectorAll('[name^="meta_"]').forEach((field) => {
            const key = field.name.substring(5);
            if (field.type === 'checkbox') {
                typeMetadata[key] = field.checked;
            } else if (field.value !== '') {
                typeMetadata[key] = field.value;
            }
        });

        return this.createCatalogItem(form, itemData, typeMetadata, this.pendingContributors);
    }

    async createCatalogItem(form, data, metadata, people) {
        if (form.dataset.saving || form.dataset.createdId || form.dataset.creationUncertain || !form.isConnected) return;
        const manager = this.coverManager;
        if (!manager?.active() || manager.busy || manager.state === 'invalid') {
            alert('Ellenőrizd a Borítók fület és a kapcsolatot a mentés előtt.');
            return;
        }
        const current = () => form.isConnected && this.coverManager === manager && manager.active();
        form.dataset.saving = 'true';
        const editor = form.closest('.form-container');
        editor.inert = true;
        editor.setAttribute('aria-busy','true');
        let created;
        try {
            // Do not allow the same form to create a second item if acknowledgement
            // is interrupted. A known rejection can safely re-enable submission.
            form.dataset.creationUncertain = 'true';
            const response = await catalogClient.fetch(`${API_BASE}/items`, {
                quiet:true, method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(data)
            });
            if (!response.ok) {
                if (response.status >= 400 && response.status < 500 && response.status !== 408) {
                    delete form.dataset.creationUncertain;
                    if (current()) alert('A szerver elutasította a felvitelt. Ellenőrizd az adatokat és a jogosultságokat.');
                    return;
                }
                throw new Error('Creation was not acknowledged');
            }
            created = await response.json();
            if (!Number.isSafeInteger(created?.id) || created.id < 1) throw new Error('Missing item ID');
            form.dataset.createdId = String(created.id);
            delete form.dataset.creationUncertain;
            if (!current()) return;
            if (Object.keys(metadata).length > 0) {
                const result = await catalogClient.fetch(`${API_BASE}/items/${created.id}/metadata`, {
                    method:'PUT', headers:{'Content-Type':'application/json'}, body:JSON.stringify(metadata)
                });
                if (!result.ok) throw new Error('Metadata rejected');
            }
            if (!current()) return;
            await this.addAuthorsToItem(created.id, people, current);
            if (!current()) return;
            this.pendingContributors = [];
            this.pendingAuthors = [];
            if (manager.selection) {
                // Retire the creation form before any image request. A retry can
                // only address this item, including after a lost upload response.
                manager.itemId = created.id;
                manager.instance = created.item_instance;
                manager.type = created.media_type;
                const heading = document.createElement('h2');
                heading.textContent = `Tétel mentve · ${created.title} (#${created.id})`;
                const done = document.createElement('button');
                done.type = 'button';
                done.className = 'btn btn-secondary';
                done.textContent = 'Vissza a katalógushoz';
                done.onclick = () => this.hideForm();
                editor.replaceChildren(heading,manager.host,done);
                editor.inert = false;
                editor.removeAttribute('aria-busy');
                manager.onChange = record => this.applyCoverChange(record);
                const loaded = await manager.load();
                if (loaded) await manager.begin('upload');
                if (!manager.active()) return;
                if (manager.state !== 'success') {
                    manager.host.querySelector('[data-cover-status]')?.focus();
                    await this.loadBooks();
                    return;
                }
            }
        } catch (error) {
            if (!current() || !form.dataset.createdId) return;
            alert(`A tétel létrejött (#${created.id}), de a kiegészítő adatok mentése nem teljes. Nyisd meg szerkesztésre a katalógusból.`);
        } finally {
            if (form.isConnected) {
                delete form.dataset.saving;
                if (form.dataset.creationUncertain || form.dataset.createdId) {
                    const warning = document.createElement('p');
                    warning.setAttribute('role','alert');
                    warning.dataset.creationNotice = 'true';
                    warning.textContent = form.dataset.createdId
                        ? `A tétel létrejött (#${form.dataset.createdId}). Ellenőrizd a kiegészítő adatokat a katalógusban.`
                        : 'A mentés eredménye bizonytalan. Ezt az űrlapot nem küldjük újra. Ellenőrizd a katalógust, mielőtt új tételt veszel fel.';
                    editor.prepend(warning);
                    for (const button of editor.querySelectorAll('button[type="submit"]')) button.disabled = true;
                }
                editor.inert = false;
                editor.removeAttribute('aria-busy');
            }
        }
        if (!manager.active()) return;
        this.hideForm();
        await this.render('library');
    }

    async addAuthorsToItem(itemId, authors, current = () => true) {
        for (const author of authors) {
            if (!current()) return;
            const personId = typeof author === 'object' ? author.person_id : author;
            const roleType = typeof author === 'object' ? (author.role_type || 'author') : 'author';
            const characterName = typeof author === 'object' ? (author.character_name || null) : null;
            const response = await catalogClient.fetch(`${API_BASE}/items/${itemId}/people`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    person_id: personId,
                    role_type: roleType,
                    character_name: characterName
                })
            });
            if (!response.ok) {
                throw new Error(`Failed to add contributor ${personId} (HTTP ${response.status})`);
            }
        }
    }


    renderEditBookForm(book) {
        const editBanner = this.editAutofillSourceLabel
            ? `<div class="autofill-banner">Autofilled from ${this.escapeHtml(this.editAutofillSourceLabel)}. Review changes before saving.</div>`
            : '';
        return `
            <div class="page library-page">
                <div class="page-header">
                    <div class="page-header-actions">
                        <button class="btn btn-secondary" onclick="app.cancelEdit()">
                            ← Back to Details
                        </button>
                        <button class="btn btn-secondary" onclick="app.showEditBookSearch(${Number(book.id)})">
                            Search metadata
                        </button>
                    </div>
                </div>

                <div class="form-container">
                    <h2>Edit Book: ${this.escapeHtml(book.title)}</h2>
                    <div id="edit-autofill-banner">
                        ${editBanner}
                    </div>

                    <!-- Tab Navigation -->
                    <div class="tabs">
                        <button class="tab-button active" onclick="app.switchTab('main')">Main</button>
                        <button class="tab-button" onclick="app.switchTab('details')">Details</button>
                        <button class="tab-button" onclick="app.switchTab('personal')">Personal</button>
                        <button class="tab-button" onclick="app.switchTab('credits')">Credits</button>
                        <button class="tab-button" onclick="app.switchTab('plot-notes')">Plot & Notes</button>
                        <button class="tab-button" onclick="app.switchTab('covers')">Borítók</button>
                        <button class="tab-button" onclick="app.switchTab('links')">Links</button>
                    </div>

                    <form id="edit-book-form" onsubmit="event.preventDefault(); app.updateBook(${Number(book.id)}, this); return false;">
                        ${this.renderMediaTypeSelect(book.media_type)}

                        <!-- Main Tab -->
                        <div id="main-tab" class="tab-content active">
                            <div class="form-group">
                                <label>Title *</label>
                                <input type="text" name="title" value="${this.escapeHtml(book.title || '')}" required>
                            </div>
                            <!-- Authors section in Main tab -->
                            <div id="edit-book-authors-section" class="book-authors-section book-authors-edit">
                                <!-- Editable authors list loaded here -->
                            </div>
                            <div class="form-group">
                                <label>Subtitle</label>
                                <input type="text" name="subtitle" value="${this.escapeHtml(book.subtitle || '')}">
                            </div>
                            <div class="form-group">
                                <label>ISBN</label>
                                <input type="text" name="isbn" value="${this.escapeHtml(book.isbn || '')}">
                            </div>
                            <div class="form-group">
                                <label>Genre</label>
                                <input type="text" name="genre" value="${this.escapeHtml(book.genre || '')}">
                            </div>
                            <div class="form-group">
                                <label>Publication Year</label>
                                <input type="number" name="publication_year" value="${this.escapeHtml(book.publication_year || '')}">
                            </div>
                            <div class="form-group">
                                <label>Publisher</label>
                                <input type="text" name="publisher" value="${this.escapeHtml(book.publisher || '')}">
                            </div>
                            <div class="form-group">
                                <label>Language</label>
                                <input type="text" name="language" value="${this.escapeHtml(book.language || '')}">
                            </div>
                            <div class="form-group">
                                <label>Format</label>
                                <input type="text" name="format" placeholder="e.g., Hardcover, Paperback" value="${this.escapeHtml(book.format || '')}">
                            </div>
                            <div class="form-group">
                                <label>Page Count</label>
                                <input type="number" name="pages" value="${this.escapeHtml(book.pages || '')}">
                            </div>
                            <div class="form-group">
                                <label>Collection Status</label>
                                <select name="collection_status">
                                    <option value="true" ${book.collection_status !== false ? 'selected' : ''}>In Collection</option>
                                    <option value="false" ${book.collection_status === false ? 'selected' : ''}>Not In Collection</option>
                                </select>
                            </div>
                            <div class="form-group">
                                <label>Location</label>
                                <input type="text" name="location" value="${this.escapeHtml(book.location || '')}">
                            </div>
                            <div class="form-group">
                                <label>Quantity</label>
                                <input type="number" name="quantity" value="${this.escapeHtml(book.quantity || '')}">
                            </div>
                        </div>

                        <!-- Details Tab -->
                        <div id="details-tab" class="tab-content">
                            <div class="form-group">
                                <label>Series</label>
                                <input type="text" name="series" value="${this.escapeHtml(book.series || '')}">
                            </div>
                            <div class="form-group">
                                <label>Issue No.</label>
                                <input type="text" name="issue_no" value="${this.escapeHtml(book.issue_no || '')}">
                            </div>
                            <div class="form-group">
                                <label>Edition</label>
                                <input type="text" name="edition" value="${this.escapeHtml(book.edition || '')}">
                            </div>
                            <div class="form-group">
                                <label>Printed By</label>
                                <input type="text" name="printed_by" value="${this.escapeHtml(book.printed_by || '')}">
                            </div>
                            <div class="form-group">
                                <label>Width</label>
                                <input type="text" name="width" placeholder="e.g., 8.5 in" value="${this.escapeHtml(book.width || '')}">
                            </div>
                            <div class="form-group">
                                <label>Height</label>
                                <input type="text" name="height" placeholder="e.g., 11 in" value="${this.escapeHtml(book.height || '')}">
                            </div>
                            <div class="form-group">
                                <label>Original Title</label>
                                <input type="text" name="original_title" value="${this.escapeHtml(book.original_title || '')}">
                            </div>
                            <div class="form-group">
                                <label>Original Subtitle</label>
                                <input type="text" name="original_subtitle" value="${this.escapeHtml(book.original_subtitle || '')}">
                            </div>
                            <div class="form-group">
                                <label>Original Publisher</label>
                                <input type="text" name="original_publisher" value="${this.escapeHtml(book.original_publisher || '')}">
                            </div>
                            <div class="form-group">
                                <label>Original Publish Date</label>
                                <input type="date" name="original_publish_date" value="${this.escapeHtml(book.original_publish_date || '')}">
                            </div>
                            <div class="form-group">
                                <label>Original Country</label>
                                <input type="text" name="original_country" value="${this.escapeHtml(book.original_country || '')}">
                            </div>
                            <div class="form-group">
                                <label>Original Language</label>
                                <input type="text" name="original_language" value="${this.escapeHtml(book.original_language || '')}">
                            </div>
                            <div class="form-group">
                                <label>Extras</label>
                                <textarea name="extras" rows="3">${this.escapeHtml(book.extras || '')}</textarea>
                            </div>
                        </div>

                        <!-- Personal Tab -->
                        <div id="personal-tab" class="tab-content">
                            <div class="form-group">
                                <label>Owner</label>
                                <input type="text" name="owner" value="${this.escapeHtml(book.owner || '')}">
                            </div>
                            <div class="form-group">
                                <label>Acquisition Date</label>
                                <input type="date" name="acquisition_date" value="${this.escapeHtml(book.acquisition_date || '')}">
                            </div>
                            <div class="form-group">
                                <label>Store</label>
                                <input type="text" name="acquisition_source" placeholder="e.g., Library, Bookstore, Gift" value="${this.escapeHtml(book.acquisition_source || '')}">
                            </div>
                            <div class="form-group">
                                <label>Condition</label>
                                <input type="text" name="condition" placeholder="e.g., New, Good, Worn" value="${this.escapeHtml(book.condition || '')}">
                            </div>
                            <div class="form-group">
                                <label>Signed By</label>
                                <input type="text" name="signed_by" value="${this.escapeHtml(book.signed_by || '')}">
                            </div>
                            <div class="form-group">
                                <label>Cover Price</label>
                                <input type="text" name="acquisition_price" placeholder="e.g., $19.99" value="${this.escapeHtml(book.acquisition_price || '')}">
                            </div>
                            <div class="form-group">
                                <label>Current Value</label>
                                <input type="text" name="current_value" placeholder="e.g., $25.00" value="${this.escapeHtml(book.current_value || '')}">
                            </div>
                            <div class="form-group">
                                <label>Read It</label>
                                <select name="read_it">
                                    <option value="false" ${!book.read_it ? 'selected' : ''}>No</option>
                                    <option value="true" ${book.read_it ? 'selected' : ''}>Yes</option>
                                </select>
                            </div>
                            <div class="form-group">
                                <label>Reading Dates</label>
                                <textarea name="reading_dates" rows="2" placeholder="JSON array of dates">${this.escapeHtml(book.reading_dates || '')}</textarea>
                            </div>
                            <div class="form-group">
                                <label>Tags</label>
                                <input type="text" name="tags" placeholder="Comma-separated tags" value="${this.escapeHtml(book.tags || '')}">
                            </div>
                            <div class="form-group">
                                <label>Subjects</label>
                                <input type="text" name="subjects" placeholder="e.g., History, Science" value="${this.escapeHtml(book.subjects || '')}">
                            </div>
                        </div>

                        <!-- Credits Tab -->
                        <div id="credits-tab" class="tab-content">
                            ${window.ItemRows.editor('characters',book.characters)}
                        </div>

                        <!-- Plot & Notes Tab -->
                        <div id="plot-notes-tab" class="tab-content">
                            <div class="form-group">
                                <label>My Rating</label>
                                <input type="number" name="rating" min="0" max="10" value="${this.escapeHtml(book.rating || '')}">
                            </div>
                            <div class="form-group">
                                <label>Plot</label>
                                <textarea name="plot" rows="5">${this.escapeHtml(book.plot || '')}</textarea>
                            </div>
                            <div class="form-group">
                                <label>Notes</label>
                                <textarea name="notes" rows="5">${this.escapeHtml(book.notes || '')}</textarea>
                            </div>
                        </div>

                        <!-- Covers Tab -->
                        <div id="covers-tab" class="tab-content">
                            <div id="current-covers" class="current-covers">
                                ${this.renderCurrentCovers(book)}
                            </div>
                            <input type="hidden" name="covers" value="${this.escapeHtml(book.covers || '')}">
                        </div>

                        <!-- Links Tab -->
                        <div id="links-tab" class="tab-content">
                            ${this.getLinksTabContent(book)}
                        </div>

                        <div class="form-actions">
                            <button type="submit" class="btn btn-primary">Save Changes</button>
                            <button type="button" class="btn btn-secondary" onclick="app.cancelEdit()">
                                Cancel
                            </button>
                        </div>
                    </form>
                </div>
            </div>
        `;
    }

    cancelEdit() {
        this.editingBookId = null;
        this.pendingImportedCoverPathEdit = null;
        this.editAutofillSourceLabel = null;
        this.render('library');
    }

    switchTab(tabName) {
        // Hide all tab contents
        document.querySelectorAll('.tab-content').forEach(content => {
            content.classList.remove('active');
        });
        // Remove active class from all tab buttons
        document.querySelectorAll('.tab-button').forEach(button => {
            button.classList.remove('active');
        });
        // Show selected tab content
        document.getElementById(tabName + '-tab').classList.add('active');
        const button = document.querySelector(`.tab-button[onclick="app.switchTab('${tabName}')"]`);
        button?.classList.add('active');
        const picker = button?.closest('.form-container')?.querySelector('.section-picker select');
        if (picker) picker.value = tabName;
        else button?.scrollIntoView({block:'nearest',inline:'nearest'});
        const manager = this.coverManager;
        if (tabName === 'covers' && manager?.itemId && manager.state === 'idle') manager.load();
    }

    async saveBook(form) {
        if (!window.ItemRows.validate(form)) return;
        const data = new FormData(form);
        const typeMetadata = {};
        form.querySelectorAll('[name^="meta_"]').forEach(field => {
            const key = field.name.substring(5);
            if (field.type === 'checkbox') {
                typeMetadata[key] = field.checked;
            } else if (field.value !== '') {
                typeMetadata[key] = field.value;
            }
        });
        const bookData = {
            media_type: data.get('media_type') || undefined,
            title: data.get('title'),
            subtitle: data.get('subtitle') || null,
            isbn: data.get('isbn') || null,
            genre: data.get('genre') || null,
            collection_status: data.get('collection_status') === 'true',
            location: data.get('location') || null,
            quantity: data.get('quantity') ? parseInt(data.get('quantity')) : null,
            authors: data.get('authors') || null,
            publication_year: data.get('publication_year') ?
                parseInt(data.get('publication_year')) : null,
            publisher: data.get('publisher') || null,
            language: data.get('language') || null,
            country: data.get('country') || null,
            format: data.get('format') || null,
            pages: data.get('pages') ?
                parseInt(data.get('pages')) : null,
            series: data.get('series') || null,
            issue_no: data.get('issue_no') || null,
            edition: data.get('edition') || null,
            printed_by: data.get('printed_by') || null,
            width: data.get('width') || null,
            height: data.get('height') || null,
            original_title: data.get('original_title') || null,
            original_subtitle: data.get('original_subtitle') || null,
            original_publisher: data.get('original_publisher') || null,
            original_publish_date: data.get('original_publish_date') || null,
            original_country: data.get('original_country') || null,
            original_language: data.get('original_language') || null,
            extras: data.get('extras') || null,
            owner: data.get('owner') || null,
            condition: data.get('condition') || null,
            signed_by: data.get('signed_by') || null,
            current_value: data.get('current_value') || null,
            read_it: data.get('read_it') === 'true',
            reading_dates: data.get('reading_dates') || null,
            tags: data.get('tags') || null,
            acquisition_date: data.get('acquisition_date') || null,
            acquisition_source: data.get('acquisition_source') || null,
            acquisition_price: data.get('acquisition_price') || null,
            rating: data.get('rating') ?
                parseInt(data.get('rating')) : null,
            plot: data.get('plot') || null,
            notes: data.get('notes') || null,
            characters: data.get('characters') || null,
            covers: data.get('covers') || null,
            links: data.get('links') || null,
            subjects: data.get('subjects') || null,
            rare: data.has('rare')
        };

        if (this.pendingImportedCoverPath) {
            bookData.covers = JSON.stringify([this.pendingImportedCoverPath]);
        }

        return this.createCatalogItem(form, bookData, typeMetadata, this.pendingAuthors);
    }

    async updateBook(bookId, form) {
        if (form.dataset.itemReplaced) {
            alert('Ez a tétel időközben megváltozott. Másold ki a módosításaidat, majd nyisd meg újra a tételt.');
            return;
        }
        if (this.coverManager?.busy || this.coverManager?.selection || this.coverManager?.pending) {
            alert('Előbb fejezd be a képműveletet a Borítók fülön vagy töröld a kiválasztást.');
            return;
        }
        if (form.initialValues && form.closest('.form-container').querySelector('[data-edit-save]').disabled) return;
        if (!window.ItemRows.validate(form)) return;
        if (form.dataset.enrichmentStale) {
            alert('Copy any unsaved edits, then cancel and reopen the editor before saving. The last metadata update could not be verified.');
            return;
        }
        const data = new FormData(form);
        const existingItem = this.books.find(item => item.id === bookId);
        const rareCheckbox = form.querySelector('input[name="rare"][type="checkbox"]');
        const typeMetadata = {};
        form.querySelectorAll('[name^="meta_"]').forEach(field => {
            const key = field.name.substring(5);
            typeMetadata[key] = field.type === 'checkbox'
                ? field.checked
                : (field.value === '' ? null : field.value);
        });
        const bookData = {
            media_type: data.get('media_type') || undefined,
            title: data.get('title'),
            subtitle: data.get('subtitle') || null,
            isbn: data.get('isbn') || null,
            genre: data.get('genre') || null,
            collection_status: data.get('collection_status') === 'true',
            location: data.get('location') || null,
            quantity: data.get('quantity') ? parseInt(data.get('quantity')) : null,
            authors: data.get('authors') || null,
            publication_year: data.get('publication_year') ?
                parseInt(data.get('publication_year')) : null,
            publisher: data.get('publisher') || null,
            language: data.get('language') || null,
            country: data.get('country') || null,
            format: data.get('format') || null,
            pages: data.get('pages') ?
                parseInt(data.get('pages')) : null,
            series: data.get('series') || null,
            issue_no: data.get('issue_no') || null,
            edition: data.get('edition') || null,
            printed_by: data.get('printed_by') || null,
            width: data.get('width') || null,
            height: data.get('height') || null,
            original_title: data.get('original_title') || null,
            original_subtitle: data.get('original_subtitle') || null,
            original_publisher: data.get('original_publisher') || null,
            original_publish_date: data.get('original_publish_date') || null,
            original_country: data.get('original_country') || null,
            original_language: data.get('original_language') || null,
            extras: data.get('extras') || null,
            owner: data.get('owner') || null,
            condition: data.get('condition') || null,
            signed_by: data.get('signed_by') || null,
            current_value: data.get('current_value') || null,
            read_it: data.get('read_it') === 'true',
            reading_dates: data.get('reading_dates') || null,
            tags: data.get('tags') || null,
            acquisition_date: data.get('acquisition_date') || null,
            acquisition_source: data.get('acquisition_source') || null,
            acquisition_price: data.get('acquisition_price') || null,
            rating: data.get('rating') ?
                parseInt(data.get('rating')) : null,
            plot: data.get('plot') || null,
            notes: data.get('notes') || null,
            characters: data.get('characters') || null,
            links: data.get('links') || null,
            subjects: data.get('subjects') || null,
            rare: rareCheckbox ? rareCheckbox.checked : (existingItem?.rare ?? false)
        };

        // Send only intentional edits. An unrelated save must not overwrite
        // imported values, newer catalog data or links in an older format.
        if (form.initialValues) {
            for (const key of Object.keys(bookData)) {
                if (data.get(key) === form.initialValues.get(key)) delete bookData[key];
            }
            for (const key of Object.keys(typeMetadata)) {
                const field = form.elements['meta_' + key];
                if (field.initialValue === (field.type === 'checkbox' ? field.checked : field.value)) delete typeMetadata[key];
            }
        }
        if (this.pendingImportedCoverPathEdit) {
            if (catalogClient.info?.cover_list_guard !== 1) {
                alert('A borítólista módosításához frissíteni kell a szervert.');
                return;
            }
            const raw = form.initialCovers ?? null;
            let covers;
            try { covers = JSON.parse(raw || '[]'); } catch { covers = null; }
            if (!Array.isArray(covers)) return alert('A jelenlegi képlista nem módosítható.');
            covers.unshift(this.pendingImportedCoverPathEdit);
            bookData.expected_covers = raw;
            bookData.covers = JSON.stringify(covers);
        }
        const generation = catalogClient.generation;
        const current = () => form.isConnected && generation === catalogClient.generation && catalogClient.state === 'ready';
        const submit = form.closest('.form-container')?.querySelector('[data-edit-save]');
        if (submit) submit.disabled = true;
        form.dataset.saving = 'true';
        const editor = form.closest('.form-container');
        editor.inert = true;
        editor.setAttribute('aria-busy','true');
        try {
            const response = await catalogClient.fetch(`${API_BASE}/items/${bookId}`, {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(bookData)
            });

            if (!current()) return;
            if (response.status === 409 && bookData.media_type && existingItem?.media_type === 'game') {
                this.switchTab('main');
                const notice = form.querySelector('[data-type-notice]');
                notice.hidden = false;
                notice.textContent = 'A módosítás nem menthető. A kapcsolt példánnyal, forrással vagy DLC-vel rendelkező játék típusa nem módosítható.';
                form.elements.media_type.focus();
                return;
            }
            if (response.status === 409 && 'expected_covers' in bookData) {
                alert('A képlista időközben megváltozott. A mentés elmaradt. Nyisd meg újra az adatlapot.');
                return;
            }
            if (response.ok) {
                if (Object.keys(typeMetadata).length > 0) {
                    const metadataResponse = await catalogClient.fetch(`${API_BASE}/items/${bookId}/metadata`, {
                        method: 'PUT',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify(typeMetadata)
                    });
                    if (!metadataResponse.ok) {
                        throw new Error(`Failed to update media metadata (${metadataResponse.status})`);
                    }
                }

                if (!current()) return;
                this.pendingImportedCoverPathEdit = null;
                this.editAutofillSourceLabel = null;
                if (form.id === 'edit-item-form') {
                    await this.syncContributorsForEdit(bookId);
                } else {
                    // Preserve the catalog-search-specific legacy book workflow.
                    await this.syncAuthorsForEdit(bookId);
                }
                if (!current()) return;
                await this.loadBooks();
                if (!current() || this.currentPage !== 'library') return;
                // Find updated book and set it as selected to show detail view
                this.selectedBook = this.books.find(b => b.id === bookId);
                if (this.selectedBook) {
                    const metadataResponse = await catalogClient.fetch(`${API_BASE}/items/${bookId}/metadata`);
                    const metadata = metadataResponse.ok ? await metadataResponse.json() : {};
                    if (!current() || this.selectedBook?.id !== bookId) return;
                    this.selectedBook.type_metadata = metadata;
                }
                this.hideForm();
                await this.render('library');
                if (generation === catalogClient.generation && this.selectedBook?.id === bookId) {
                    await this.loadBookAuthors(bookId);
                }
            } else {
                alert('Error updating book');
            }
        } catch (error) {
            console.error('Error updating book:', error);
            alert('Error updating book');
        } finally {
            delete form.dataset.saving;
            editor.inert = false;
            editor.removeAttribute('aria-busy');
            if (submit && current() && !form.dataset.enrichmentStale) submit.disabled = false;
        }
    }

    async deleteBook(bookId) {
        if (this.selectedBook?.id !== bookId || !confirm(`Végleg törlöd ezt a tételt?\n${this.selectedBook.title}`)) return;
        const generation = catalogClient.generation;

        try {
            const response = await catalogClient.fetch(`${API_BASE}/items/${bookId}`, {
                method: 'DELETE'
            });

            if (generation !== catalogClient.generation) return;

            if (response.status === 200 || response.status === 204) {
                // Clear selected book and re-render library (which will loadBooks)
                this.selectedBook = null;
                this.editingBookId = null;
                this.render('library');
            } else {
                const errorData = await response.json();
                console.error('Delete error response:', errorData);
                alert('Error deleting book: ' + (errorData.detail || 'Unknown error'));
            }
        } catch (error) {
            console.error('Error deleting book:', error);
            alert('Error deleting book: ' + error.message);
        }
    }

    hideForm(force = false) {
        if (this.gameLibrary?.context) {
            if (!force && !this.gameLibrary.confirmLeave()) return false;
            this.gameLibrary.close();
        }
        if (!force && this.coverManager?.active()) {
            if (this.coverManager.busy || document.querySelector('#book-form[data-saving],#item-form[data-saving]')) return false;
            if (this.coverManager.pending && !window.confirm('A képművelet ellenőrzése még nem fejeződött be. Bezáráskor az újrapróbálás lehetősége elvész. Bezárod?')) return false;
        }
        this.closeCovers();
        const closingEditor = Boolean(this.editRequest);
        this.sheetRequest = null;
        this.editRequest = null;
        window.CoverViewer?.close();
        this.photoIntake?.close();
        this.photoReceipt?.close();
        const container = document.getElementById('book-form-container');
        if (container) {
            container.innerHTML = '';
            container.classList.remove('active');
        }
        // Remove all modal overlays
        const overlays = document.querySelectorAll('.modal-overlay');
        overlays.forEach(overlay => overlay.remove());
        this.releaseModalFocus();
        this.pendingImportedCoverPath = null;
        this.pendingImportedCoverPathEdit = null;
        this.editingBookId = null;
        this.lastAutofillData = null;
        this.activeBookSearchMode = 'add';
        this.searchEditBookId = null;
        this.pendingSearchApplyResult = null;
        this.editSearchSnapshot = null;
        if (closingEditor && catalogClient.state === 'ready') this.syncLibraryPanels();
    }

    // ============== Book-Author Management ==============

    async loadBookAuthors(bookId) {
        const revision = this.renderRevision;
        const generation = catalogClient.generation;
        // Load authors for read-only detail view (both old and new panel)
        await new Promise(resolve => setTimeout(resolve, 50));

        try {
            const response = await catalogClient.fetch(`${API_BASE}/items/${bookId}/people`, {background:true});
            if (!response.ok) throw new Error('Item credits unavailable');
            const bookPeople = await response.json();
            if (revision !== this.renderRevision || generation !== catalogClient.generation || this.selectedBook?.id !== bookId) return;
            if (bookPeople.length && !this.people.length) await this.loadPeopleOnly({background:true});
            if (revision !== this.renderRevision || generation !== catalogClient.generation || this.selectedBook?.id !== bookId) return;
            this.displayBookAuthorsReadOnly(bookId, bookPeople);
            this.displayBookAuthorsReadOnly(bookId, bookPeople, 'book-authors-section-panel');
        } catch (error) {
            console.error('Error loading book authors:', error);
            const section = document.getElementById('book-authors-section');
            if (section) {
                section.innerHTML = '<p class="error">Error loading authors</p>';
            }
            const sectionPanel = document.getElementById('book-authors-section-panel');
            if (sectionPanel) {
                sectionPanel.innerHTML = '<p class="error">Error loading authors</p>';
            }
        }
    }

    async loadBookAuthorsForEdit(bookId) {
        // Load authors for edit form
        const section = document.getElementById('edit-book-authors-section');
        if (!section) return; // DOM not ready yet

        // Clear section immediately to prevent stale content
        section.innerHTML = '<p style="color: #999;">Loading authors...</p>';

        // Ensure people are loaded
        if (this.people.length === 0) {
            await this.loadPeopleOnly();
        }

        try {
            const response = await catalogClient.fetch(`${API_BASE}/items/${bookId}/people`);
            const bookPeople = await response.json();

            this.originalAuthorsForEdit = bookPeople.filter(bp => bp.role_type === 'author').map(bp => bp.person_id);
            this.pendingAuthorsForEdit = [...this.originalAuthorsForEdit];

            // Make sure section still exists and target element matches
            const currentSection = document.getElementById('edit-book-authors-section');
            if (currentSection) {
                this.displayBookAuthorsEditable(bookId, null);
            }
        } catch (error) {
            console.error('Error loading book authors:', error);
            const section = document.getElementById('edit-book-authors-section');
            if (section) {
                section.innerHTML = '<p class="error">Error loading authors</p>';
            }
        }
    }

    displayBookAuthorsForNewBook() {
        // Editable display for add book form (with add/remove buttons)
        const section = document.getElementById('add-book-authors-section');
        if (!section) return;

        const authors = this.pendingAuthors;

        let html = '<div class="book-authors">';
        html += '<h3>People & Roles</h3>';

        if (authors.length === 0) {
            html += '<p class="empty-authors">No authors assigned</p>';
        } else {
            html += '<div class="author-list">';
            authors.forEach((author, index) => {
                const person = this.people.find(p => p.id === author.person_id);
                const personName = person ? person.name : `Person #${author.person_id}`;
                html += `
                    <div class="contributor-item">
                        <strong>${this.escapeHtml(personName)}</strong>
                        <select onchange="app.updatePendingBookContributor(${index}, 'role_type', this.value)">
                            ${this.contributorRoleOptions('book', author.role_type || 'author')}
                        </select>
                        <input type="text" placeholder="Character / credited as"
                               value="${this.escapeHtml(author.character_name || '')}"
                               oninput="app.updatePendingBookContributor(${index}, 'character_name', this.value)">
                        <button type="button" class="btn-remove" onclick="app.removePendingAuthor(${index})" title="Remove contributor">×</button>
                    </div>
                `;
            });
            html += '</div>';
        }

        // Add author dropdown
        html += `<div class="add-author-section">
            <button type="button" class="btn btn-small btn-secondary" onclick="app.showAddAuthorDropdownForNewBook()">
                + Add Person
            </button>
            <div id="add-author-dropdown-new" class="add-author-dropdown" style="display: none;">
                <select onchange="app.addPendingAuthor(this.value); this.value = '';">
                    <option value="">Select a person...</option>
                    ${this.people.map(person => {
                        const alreadyAuthor = this.pendingAuthors.some(a => a.person_id === person.id);
                        if (alreadyAuthor) return '';
                        return `<option value="${Number(person.id)}">${this.escapeHtml(person.name)}</option>`;
                    }).join('')}
                </select>
            </div>
        </div>`;

        html += '</div>';
        section.innerHTML = html;
    }

    displayBookAuthorsEditable(bookId, bookPeople) {
        // Editable display for edit form (with add/remove buttons)
        const section = document.getElementById('edit-book-authors-section');
        if (!section) return;

        // Ensure clean render - no duplicates by completely replacing content
        section.innerHTML = ''; // Clear first

        const authors = this.pendingAuthorsForEdit.map(id => ({person_id: id}));

        let html = '<div class="book-authors">';
        html += '<h3>Authors</h3>';

        if (authors.length === 0) {
            html += '<p class="empty-authors">No authors assigned</p>';
        } else {
            html += '<div class="author-list">';
            authors.forEach((author, index) => {
                const person = this.people.find(p => p.id === author.person_id);
                const personName = person ? person.name : `Person #${author.person_id}`;
                html += `
                    <div class="author-item">
                        <span>${this.escapeHtml(personName)}</span>
                        <button type="button" class="btn-remove" onclick="event.preventDefault(); app.removePendingAuthorForEdit(${index})" title="Remove author">×</button>
                    </div>
                `;
            });
            html += '</div>';
        }

        // Add author dropdown
        html += `<div class="add-author-section">
            <button type="button" class="btn btn-small btn-secondary" onclick="app.showAddAuthorDropdown(${Number(bookId)})">
                + Add Author
            </button>
            <div id="add-author-dropdown-${Number(bookId)}" class="add-author-dropdown" style="display: none;">
                <select onchange="app.addPendingAuthorForEdit(this.value); this.value = '';">
                    <option value="">Select a person...</option>
                    ${this.people.map(person => {
                        const alreadyAuthor = this.pendingAuthorsForEdit.includes(person.id);
                        if (alreadyAuthor) return '';
                        return `<option value="${Number(person.id)}">${this.escapeHtml(person.name)}</option>`;
                    }).join('')}
                </select>
                ${this.people.length === 0 ? '<p class="hint">No people available. Create one on the People page.</p>' : ''}
            </div>
        </div>`;

        html += '</div>';
        section.innerHTML = html;
    }

    removePendingAuthorForEdit(index) {
        this.pendingAuthorsForEdit.splice(index, 1);
        this.displayBookAuthorsEditable(this.editingBookId, null);
    }

    addPendingAuthorForEdit(personId) {
        const id = parseInt(personId);
        if (id && !this.pendingAuthorsForEdit.includes(id)) {
            this.pendingAuthorsForEdit.push(id);
            this.displayBookAuthorsEditable(this.editingBookId, null);
        }
        // Hide dropdown after adding
        const dropdown = document.getElementById(`add-author-dropdown-${this.editingBookId}`);
        if (dropdown) dropdown.style.display = 'none';
    }

    displayBookAuthorsReadOnly(bookId, bookPeople, sectionId = 'book-authors-section') {
        // Read-only display for detail view (no add/remove buttons)
        const section = document.getElementById(sectionId);
        if (!section) return;

        let html = '<div class="book-authors">';
        html += '<h3>People & Credits</h3>';

        if (bookPeople.length === 0) {
            html += '<p class="empty-authors">' + this.escapeHtml(this.selectedBook?.authors || 'Nincs megadott közreműködő.') + '</p>';
        } else {
            html += '<div class="author-list">';
            bookPeople.forEach(contributor => {
                const person = this.people.find(p => p.id === contributor.person_id);
                const personName = person ? person.name : `Person #${contributor.person_id}`;
                const role = this.roleLabel(contributor.role_type);
                const character = contributor.character_name
                    ? ` · ${this.escapeHtml(contributor.character_name)}`
                    : '';
                html += `
                    <div class="author-item">
                        <span>${this.escapeHtml(personName)} — ${this.escapeHtml(role)}${character}</span>
                    </div>
                `;
            });
            html += '</div>';
        }

        html += '</div>';
        section.innerHTML = html;
    }

    roleLabel(role) {
        const roles = {
            author:'Szerző', editor:'Szerkesztő', translator:'Fordító', illustrator:'Illusztrátor',
            cover_artist:'Borító', narrator:'Narrátor', photographer:'Fotós', writer:'Író',
            artist:'Művész', actor:'Színész', director:'Rendező', producer:'Producer',
            cinematographer:'Operatőr', musician:'Zenész', designer:'Tervező', programmer:'Programozó',
            album_artist:'Előadó', composer:'Zeneszerző', conductor:'Karmester', songwriter:'Dalszerző',
            engineer:'Hangmérnök', contributor:'Közreműködő', sound_music:'Hang és zene',
            graphics_designer:'Grafikus', foreword:'Előszó', ghostwriter:'Szellemíró', penciller:'Rajzoló',
            inker:'Kihúzó', colorist:'Színező', letterer:'Beíró', scripter:'Forgatókönyvíró',
            plotter:'Történet', painter:'Festő', separator:'Színbontó', cover_penciller:'Borítórajz',
            cover_inker:'Borítókihúzás', cover_colorist:'Borítószínezés', editor_in_chief:'Főszerkesztő'
        };
        return Object.hasOwn(roles,role) ? roles[role] : String(role || '').replaceAll('_',' ');
    }

    creditList(contributors) {
        if (!contributors.length) return '';
        return window.ItemDetails.section('Alkotók és közreműködők', contributors.map(row => {
            const person = this.people.find(p => p.id === row.person_id);
            const role = this.roleLabel(row.role_type);
            return `<p><b>${this.escapeHtml(person?.name || 'Személy #' + row.person_id)}</b> · ${this.escapeHtml(role)}${row.character_name ? ' · ' + this.escapeHtml(row.character_name) : ''}</p>`;
        }).join(''));
    }

    showAddAuthorDropdown(bookId) {
        const dropdown = document.getElementById(`add-author-dropdown-${bookId}`);
        if (dropdown) {
            dropdown.style.display = dropdown.style.display === 'none' ? 'block' : 'none';
        }
    }

    showAddAuthorDropdownForNewBook() {
        const dropdown = document.getElementById('add-author-dropdown-new');
        if (dropdown) {
            dropdown.style.display = dropdown.style.display === 'none' ? 'block' : 'none';
        }
    }

    addPendingAuthor(personId) {
        // Add author to pending list for new book
        const id = parseInt(personId);
        if (id && !this.pendingAuthors.some(a => a.person_id === id)) {
            this.pendingAuthors.push({ person_id: id, role_type: 'author' });
            this.displayBookAuthorsForNewBook();
        }
        // Hide dropdown
        const dropdown = document.getElementById('add-author-dropdown-new');
        if (dropdown) dropdown.style.display = 'none';
    }

    removePendingAuthor(index) {
        // Remove author from pending list
        this.pendingAuthors.splice(index, 1);
        this.displayBookAuthorsForNewBook();
    }

    async selectAuthorToAdd(bookId, personId) {
        if (!personId) return;

        try {
            const response = await catalogClient.fetch(`${API_BASE}/items/${bookId}/people`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    person_id: parseInt(personId),
                    role_type: 'author'
                })
            });

            if (response.ok) {
                // Refresh the correct view based on current context
                if (this.editingBookId === bookId) {
                    // We're in edit view - refresh edit view
                    await this.loadBookAuthorsForEdit(bookId);
                    // Hide dropdown after selection
                    const dropdown = document.getElementById(`add-author-dropdown-${bookId}`);
                    if (dropdown) dropdown.style.display = 'none';
                } else {
                    // We're in detail view - refresh detail view
                    await this.loadBookAuthors(bookId);
                }
            } else {
                alert('Error adding author to book');
            }
        } catch (error) {
            console.error('Error adding author:', error);
            alert('Error adding author: ' + error.message);
        }
    }

    async removeAuthorFromBook(bookId, personId) {
        if (!confirm('Remove this author from the book?')) return;

        try {
            const response = await catalogClient.fetch(`${API_BASE}/items/${bookId}/people/${personId}`, {
                method: 'DELETE'
            });

            if (response.status === 200 || response.status === 204) {
                // Immediately refresh the correct view without leaving context
                if (this.editingBookId === bookId) {
                    // We're in edit view - stay in edit view and refresh
                    // Force a slight delay to ensure DOM is ready
                    await new Promise(resolve => setTimeout(resolve, 200));
                    await this.loadBookAuthorsForEdit(bookId);
                } else {
                    // We're in detail view - stay in detail view and refresh
                    await this.loadBookAuthors(bookId);
                }
            } else {
                const errorData = await response.json();
                alert('Error removing author: ' + (errorData.detail || 'Unknown error'));
            }
        } catch (error) {
            console.error('Error removing author:', error);
            alert('Error removing author: ' + error.message);
        }
    }

    async syncAuthorsForEdit(bookId) {
        if (!this.originalAuthorsForEdit || !this.pendingAuthorsForEdit) return;

        const toAdd = this.pendingAuthorsForEdit.filter(id => !this.originalAuthorsForEdit.includes(id));
        const toRemove = this.originalAuthorsForEdit.filter(id => !this.pendingAuthorsForEdit.includes(id));

        console.log('Syncing authors:', { toAdd, toRemove });

        for (const id of toAdd) {
            try {
                const response = await catalogClient.fetch(`${API_BASE}/items/${bookId}/people`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ person_id: id, role_type: 'author' })
                });
                if (!response.ok) console.error('Failed to add author', id);
                else console.log('Added author', id);
            } catch (error) {
                console.error('Error adding author', id, error);
            }
        }

        for (const id of toRemove) {
            try {
                const response = await catalogClient.fetch(`${API_BASE}/items/${bookId}/people/${id}`, { method: 'DELETE' });
                if (!response.ok) console.error('Failed to remove author', id);
                else console.log('Removed author', id);
            } catch (error) {
                console.error('Error removing author', id, error);
            }
        }

        // Clear
        this.originalAuthorsForEdit = null;
        this.pendingAuthorsForEdit = null;
    }



    renderBookCover(book) {
        return window.CoverViewer.cover(book);
    }

    renderBookCoverSmall(book) {
        const [path] = window.CoverViewer.paths(book.covers);
        return path ? `<span class="catalog-cover-pending" aria-hidden="true">📖</span><img data-catalog-media="${this.escapeHtml(path)}" alt="Borító" class="book-card-cover-img" onerror="this.style.display='none'">`
            : '<div class="book-card-cover-placeholder">📖</div>';
    }

    renderCurrentCovers(book) {
        const paths = window.CoverViewer.paths(book.covers);
        if (!paths.length) return '<p class="no-covers">Nincs borító.</p>';
        return `<div class="editor-covers"><div class="book-cover-section">${this.renderBookCover(book)}</div>
            <p>${paths.length} kép</p>
        </div>`;
    }

    getMediaTypeLabel(mediaType) {
        const labels = {
            'book': 'Könyv',
            'comic': 'Képregény',
            'movie': 'Film',
            'game': 'Játék',
            'music': 'Zene',
            'board_game': 'Társasjáték'
        };
        return labels[mediaType] || 'Tétel';
    }

    updatePendingBookContributor(index, field, value) {
        if (!this.pendingAuthors[index]) return;
        this.pendingAuthors[index][field] = value || null;
    }

    renderMediaTypeSelect(selectedType = 'book') {
        const types = ['book', 'comic', 'movie', 'game', 'music', 'board_game'];
        return `
            <div class="form-group">
                <label>Media Type</label>
                <select aria-label="Media Type" disabled>
                    ${types.map(type => `
                        <option value="${type}" ${type === selectedType ? 'selected' : ''}>
                            ${this.getMediaTypeLabel(type)}
                        </option>
                    `).join('')}
                </select>
                <p class="help-text">The media type is fixed after creation so its field set stays consistent.</p>
            </div>
        `;
    }

    filterByMediaType(mediaType) {
        window.ShelfTools?.changeType(this, mediaType);
        this.currentMediaTypeFilter = mediaType;
        document.querySelectorAll('.media-filter-button').forEach(button => {
            button.classList.toggle(
                'active',
                button.textContent.trim() === (mediaType === 'all' ? 'Összes' : this.getMediaTypeLabel(mediaType))
            );
        });
        this.syncGameLibraryFilters();
        this.displayBooks();
        if (this.isMobileTimeline() && this.isLibrarySidebarOpen) this.toggleLibrarySidebar();
    }

    toggleLibrarySidebar() {
        if (window.CatalogShell) {
            window.CatalogShell.toggleFilters();
            return;
        }
        this.isLibrarySidebarOpen = !this.isLibrarySidebarOpen;
        localStorage.setItem('librarySidebarOpen', String(this.isLibrarySidebarOpen));
        if (this.isLibrarySidebarOpen && this.isMobileTimeline()) {
            const detailPanel = document.querySelector('.library-detail-panel');
            if (detailPanel?.classList.contains('open')) {
                if (this.editingBookId !== null && !window.confirm('Discard this edit and open filters?')) {
                    this.isLibrarySidebarOpen = false;
                    localStorage.setItem('librarySidebarOpen', 'false');
                    return;
                }
                this.selectedBook = null;
                this.editingBookId = null;
                detailPanel.classList.remove('open');
            }
        }

        const sidebar = document.getElementById('library-sidebar');
        const toggle = document.getElementById('library-sidebar-toggle');
        if (sidebar) {
            sidebar.classList.toggle('open', this.isLibrarySidebarOpen);
            sidebar.setAttribute('aria-hidden', String(!this.isLibrarySidebarOpen));
        }
        if (toggle) {
            toggle.setAttribute('aria-expanded', String(this.isLibrarySidebarOpen));
        }
        document.getElementById('library-mobile-filter')?.setAttribute('aria-expanded', String(this.isLibrarySidebarOpen));
        this.syncLibraryPanels();
    }

    isMobileTimeline() {
        // Kept as a compatibility method for older callers; all bundled skins
        // now share the same mobile panel and back behaviour.
        return window.matchMedia('(max-width: 960px)').matches;
    }

    handleBackNavigation() {
        if (window.ShelfTools?.closeDialog()) return true;
        if (window.CoverViewer?.close()) return true;
        const menu = document.getElementById('sheet-actions');
        if (menu && !menu.hidden) {
            const button = document.querySelector('[aria-controls=\"sheet-actions\"]');
            this.toggleItemActions(button);
            button.focus();
            return true;
        }
        if (this.photoIntake?.active) {
            this.hideForm();
            return true;
        }
        if (window.catalogClient?.state !== 'ready') return false;
        const form = document.getElementById('book-form-container');
        if (form?.classList.contains('active')) {
            if (form.querySelector('form[data-saving]') || this.coverManager?.busy) return true;
            if (!this.gameLibrary?.context && form.querySelector('form') && !window.confirm('Elveted az űrlap módosításait?')) return true;
            this.hideForm();
            return true;
        }
        if (window.CatalogShell?.handleBack()) return true;
        if (document.querySelector('.library-detail-panel.open')) {
            this.backToLibrary();
            return true;
        }
        if (this.isMobileTimeline() && this.isLibrarySidebarOpen) {
            this.toggleLibrarySidebar();
            return true;
        }
        return false;
    }

    filterByLetter(letter) {
        this.libraryLetter = letter;
        const buttons = document.querySelectorAll('.alpha-button');
        buttons.forEach(btn => btn.classList.remove('active'));

        const activeBtn = Array.from(buttons).find(btn => {
            const btnText = btn.textContent.trim();
            return btnText === letter.toUpperCase() || (letter === 'all' && btnText === 'Összes');
        });

        if (activeBtn) {
            activeBtn.classList.add('active');
        }

        this.displayBooks();
        if (this.isMobileTimeline() && this.isLibrarySidebarOpen) this.toggleLibrarySidebar();
    }

    searchLibrary(query) {
        this.libraryQuery = query;
        this.displayBooks();
    }

    toggleLibrarySearch() {
        this.librarySearchOpen = !this.librarySearchOpen;
        const row = document.getElementById('library-search-row');
        if (row) row.hidden = !this.librarySearchOpen;
        if (this.librarySearchOpen) document.getElementById('library-search')?.focus();
        else { this.libraryQuery = ''; const field = document.getElementById('library-search'); if (field) field.value = ''; this.displayBooks(); }
    }

    restoreLibraryOrder() {
        const identity = catalogClient.catalogIdentity;
        if (identity && identity === this.libraryOrderIdentity) return;
        this.libraryOrderIdentity = identity;
        this.orderSaveRevision = (this.orderSaveRevision || 0) + 1;
        this.libraryPageKey = null;
        this.orderSaveFailed = false;
        const native = window.catalogLifecycle?.ordering;
        let saved;
        try {
            if (identity) saved = native ? native.read() : window.localStorage.getItem('media-catalog.order.v1:' + identity);
        } catch (_) {
            this.orderSaveFailed = true;
        }
        this.libraryOrder = window.CatalogView.orders.find(order => order.value === saved) || window.CatalogView.orders[0];
    }

    async setLibrarySort(value) {
        const order = window.CatalogView.orders.find(option => option.value === value);
        if (!order) return;
        const revision = ++this.orderSaveRevision;
        this.libraryOrder = order;
        this.orderSaveFailed = false;
        this.displayBooks();
        const identity = this.libraryOrderIdentity;
        const native = window.catalogLifecycle?.ordering;
        try {
            if (!identity || identity !== catalogClient.catalogIdentity) throw new Error('Missing catalog identity');
            if (native) await native.save(value);
            else window.localStorage.setItem('media-catalog.order.v1:' + identity, value);
        } catch (_) {
            if (revision === this.orderSaveRevision && identity === this.libraryOrderIdentity) {
                this.orderSaveFailed = true;
                this.showLibraryOrderNotice();
            }
        }
    }

    showLibraryOrderNotice() {
        const notice = document.getElementById('library-order-notice');
        if (!notice) return;
        const messages = [];
        if (this.orderSaveFailed) messages.push('A rendezés csak erre a munkamenetre érvényes.');
        if (this.libraryOrder?.sort === 'author' && this.creatorState !== 'ready') {
            messages.push(this.creatorState === 'error'
                ? 'A kapcsolt alkotók betöltése sikertelen. A rendezés a szerző mezőt használja.'
                : 'A szerver frissítéséig a rendezés a szerző mezőt használja.');
        }
        notice.textContent = messages.join(' ');
        notice.hidden = !messages.length;
    }

    setLibraryOwned(value) {
        this.libraryOwnedOnly = Boolean(value);
        this.libraryOwnership = this.libraryOwnedOnly ? 'owned' : 'all';
        this.displayBooks();
    }

    resetLibraryFilters() {
        const refresh = window.ShelfTools?.reset();
        if (refresh) {
            this.selectedBook = null;
            this.books = [];
            this.loadedShelf = null;
        }
        this.libraryQuery = '';
        this.libraryLetter = 'all';
        this.currentMediaTypeFilter = 'all';
        this.libraryOwnedOnly = false;
        this.libraryOwnership = 'all';
        this.gameStoreFilter = '';
        this.gamePlatformFilter = '';
        this.gameKindFilter = 'all';
        this.syncGameLibraryFilters();
        const ownership = document.getElementById('library-ownership'); if (ownership) ownership.value = 'all';
        const field = document.getElementById('library-search'); if (field) field.value = '';
        document.querySelectorAll('.media-filter-button').forEach(button => button.classList.toggle('active', button.textContent.trim() === 'Összes'));
        document.querySelectorAll('.alpha-button').forEach(button => button.classList.toggle('active', button.textContent.trim() === 'Összes'));
        if (refresh) this.render('library');
        else this.displayBooks();
        if (this.isMobileTimeline() && this.isLibrarySidebarOpen) this.toggleLibrarySidebar();
    }

    openDynamicGroups() { return window.ShelfTools.groups(this); }
    normalShelfMode() { return window.ShelfTools.changeMode(this, 'normal'); }

    syncLibraryPanels() {
        if (this.modalInertState) return;
        if (this.currentPage !== 'library' || !document.querySelector('.library-page')) {
            document.body.classList.remove('catalog-panel-open');
            const header = document.getElementById('catalog-header'); if (header && !this.modalInertState) header.inert = false;
            return;
        }
        window.CatalogShell?.releaseBackground();
        window.CatalogShell?.mountFilters();
        const detail = document.querySelector('.library-detail-panel');
        if (this.isMobileTimeline() && this.isLibrarySidebarOpen && detail?.classList.contains('open')) {
            this.isLibrarySidebarOpen = false;
            document.getElementById('library-sidebar')?.classList.remove('open');
        }
        const mobilePanelOpen = this.isMobileTimeline() && Boolean(document.querySelector('.library-detail-panel.open'));
        document.body.classList.toggle('catalog-panel-open', mobilePanelOpen);
        document.querySelectorAll('.library-content,.library-mobile-actions,.library-header-banner').forEach(element => { element.inert = mobilePanelOpen; });
        const header = document.getElementById('catalog-header'); if (header && !this.modalInertState) header.inert = mobilePanelOpen;
        const sidebar = document.getElementById('library-sidebar'); if (sidebar) { sidebar.inert = !this.isLibrarySidebarOpen; sidebar.setAttribute('aria-hidden', String(!this.isLibrarySidebarOpen)); }
        for (const id of ['library-sidebar-toggle', 'library-mobile-filter']) document.getElementById(id)?.setAttribute('aria-expanded', String(this.isLibrarySidebarOpen));
        if (detail) detail.inert = !detail.classList.contains('open');
        window.CatalogShell?.sync();
    }
}

// Connection UI creates App only after the selected server is ready.
window.mediaCatalogHandleBack = () => window.CatalogEntry?.handleBack() || window.app?.handleBackNavigation() || false;
