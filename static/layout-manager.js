// Layout Manager - Dynamic layout switching system for media-catalog
// Allows swapping between different library view layouts

class LayoutManager {
  constructor() {
    this.currentLayout = 'dense-v1';
    this.layoutsDir = '/layouts/';
    this.availableLayouts = {
      'dense-v1': {
        name: 'Borítópolc',
        file: 'dense-v1.css',
        description: 'Reszponziv boritopolc portre boritokkal'
      },
      'comfortable-v1': {
        name: 'Lista',
        file: 'comfortable-v1.css',
        description: 'Olvashato sorok cim, szerzo es ev adatokkal'
      },
      'detailed-v1': {
        name: 'Részletes',
        file: 'detailed-v1.css',
        description: 'Nagyobb borito es ismert kiadasadatok'
      },
      'timeline-v1': {
        name: 'Gyűjtemény',
        file: 'timeline-v1.css',
        description: 'Szines gyujtemeny, feher kartyak es sajatpeldany-jeloles'
      }
    };
  }

  /**
   * Initialize layout manager - load default or saved layout
   */
  init() {
    const saved = localStorage.getItem('libraryLayout');
    if (saved && this.availableLayouts[saved]) {
      this.loadLayout(saved);
    } else {
      this.loadLayout('dense-v1');
    }
  }

  /**
   * Get current layout name
   */
  getCurrentLayout() {
    return this.currentLayout;
  }

  /**
   * Load a specific layout CSS
   */
  loadLayout(layoutName) {
    if (!this.availableLayouts[layoutName]) {
      console.warn(`Layout '${layoutName}' not found`);
      return;
    }

    const layout = this.availableLayouts[layoutName];
    const cssPath = `${this.layoutsDir}${layout.file}`;

    // Replace in place: the common responsive shell must follow the skin CSS.
    const oldLink = document.getElementById('layout-stylesheet');

    // Load new layout stylesheet
    const link = document.createElement('link');
    link.id = 'layout-stylesheet';
    link.rel = 'stylesheet';
    // Layout styles are small and change frequently during local development.
    // A cache-busting query prevents a rebuilt container from keeping an older
    // skin stylesheet alive in an already-open browser tab.
    link.href = `${cssPath}?v=${Date.now()}`;
    if (oldLink) oldLink.replaceWith(link);
    else document.head.appendChild(link);

    this.currentLayout = layoutName;
    localStorage.setItem('libraryLayout', layoutName);

    // Update body data attribute for layout-specific styling
    document.body.setAttribute('data-layout', layoutName);
    window.dispatchEvent(new CustomEvent('catalog-layout-change', {detail: {layout: layoutName}}));

    console.log(`Layout switched to: ${layoutName}`);
  }

  /**
   * Get list of available layouts with metadata
   */
  getAvailableLayouts() {
    return this.availableLayouts;
  }

  /**
   * Update layout dropdown in UI
   */
  updateLayoutDropdown() {
    const dropdown = document.getElementById('layout-selector');
    if (!dropdown) return;

    dropdown.innerHTML = '';
    Object.entries(this.availableLayouts).forEach(([key, layout]) => {
      const option = document.createElement('option');
      option.value = key;
      option.textContent = layout.name;
      if (key === this.currentLayout) {
        option.selected = true;
      }
      dropdown.appendChild(option);
    });

    dropdown.onchange = (e) => {
      this.loadLayout(e.target.value);
    };
  }
}

// Initialize layout manager globally
const layoutManager = new LayoutManager();
