// The skin ID identifies the package. data-layout identifies the trusted shelf template.
class LayoutManager {
    constructor() {
        this.library = new SkinLibrary();
        this.availableLayouts = this.library.layouts;
        this.quickViewGroups = SkinFormat.groups;
        this.currentLayout = 'dense-v1';
        this.ready = false;
    }

    getCurrentLayout() { return this.currentLayout; }
    getAvailableLayouts() { return this.availableLayouts; }
    get active() { return this.availableLayouts[this.currentLayout]; }

    init() {
        let saved;
        try { saved = localStorage.getItem('libraryLayout'); } catch { /* Read-only browser. */ }
        // A stored package may still be loading when the launcher initializes.
        this.loadLayout(this.availableLayouts[saved] ? saved : 'dense-v1', this.ready);
    }

    async restore(bridge) {
        const warning = await this.library.restore(bridge);
        this.ready = true;
        this.init();
        this.updateLayoutDropdown();
        window.SkinSettings?.init(this,warning);
    }

    loadLayout(id, persist = true) {
        const layout = this.availableLayouts[id];
        if (!layout) return;
        const oldLink = document.getElementById('layout-stylesheet');
        const link = document.createElement('link');
        link.id = 'layout-stylesheet';
        link.rel = 'stylesheet';
        link.href = '/layouts/' + layout.file + '?v=vmcs1';
        if (oldLink) oldLink.replaceWith(link);
        else document.head.appendChild(link);
        this.currentLayout = id;
        if (persist) {
            try { localStorage.setItem('libraryLayout', id); } catch { /* Still usable for this visit. */ }
        }
        const body = document.body;
        body.dataset.layout = layout.base;
        body.dataset.skin = id;
        body.dataset.sheet = layout.details.template;
        body.classList.toggle('skin-has-extra',layout.library.card.includes('extra'));
        const style = document.getElementById('skin-tokens') || document.createElement('style');
        style.id = 'skin-tokens';
        const variables = palette => Object.entries(palette).map(([k,v]) => '--catalog-'+k+':'+v+';').join('');
        const selector = 'body[data-layout][data-skin]';
        const {light,dark} = layout.palette;
        const {radius,gap,minCardWidth} = layout.library;
        // Only parsed colors, bounded numbers and locally encoded PNGs enter these rules.
        style.textContent = `
            ${selector} { ${variables(light)} }
            ${selector}[data-theme="dark"] { ${variables(dark)} }
            @media (prefers-color-scheme:dark) {
                ${selector}:not([data-theme="light"]) { ${variables(dark)} }
            }
            ${selector} #books-list .book-card {
                ${radius == null ? '' : 'border-radius:'+radius+'px;'}
            }
            ${selector} #books-list .books-grid {
                ${gap == null ? '' : 'gap:'+gap+'px;'}
                ${minCardWidth == null ? '' : 'grid-template-columns:repeat(auto-fill,minmax(min(100%,'+minCardWidth+'px),1fr));'}
                ${layout.background ? 'background-image:url("'+layout.background+'");background-size:cover;' : ''}
            }`;
        if (!style.isConnected) document.head.appendChild(style);
        const select = document.getElementById('layout-selector');
        if (select) select.value = id;
        window.dispatchEvent(new CustomEvent('catalog-layout-change',{detail:{layout:id}}));
    }

    updateLayoutDropdown() {
        const dropdown = document.getElementById('layout-selector');
        if (!dropdown) return;
        dropdown.replaceChildren();
        for (const [id,layout] of Object.entries(this.availableLayouts)) {
            const label = layout.builtin ? layout.name : layout.name+' · '+layout.author;
            dropdown.add(new Option(label,id,false,id === this.currentLayout));
        }
        dropdown.onchange = () => this.loadLayout(dropdown.value);
    }
}

// A cached older HTML shell may not include the new modules. The web startup
// check in app.js reloads that shell once before any catalog is opened.
const layoutManager = window.SkinLibrary && window.SkinFormat && window.SkinPresets
    ? new LayoutManager() : undefined;
