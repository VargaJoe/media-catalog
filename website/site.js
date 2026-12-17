// All product copy, navigation, FAQs and download links work without JavaScript.
// This script enhances language links, screenshot selection and checksum copying.
// Native language links work without JS; preserve the current section and
// ordinary query parameters when switching hosts with JS enabled.
function updateLanguageLinks() {
  for (const link of document.querySelectorAll('[data-language-switch]')) {
    const target = new URL(link.href, window.location.href);
    target.search = window.location.search;
    target.searchParams.delete('lang');
    target.searchParams.delete('vj_consent');
    target.searchParams.delete('_gl');
    target.hash = window.location.hash;
    link.href = target.href;
  }
}
updateLanguageLinks();
window.addEventListener('hashchange', updateLanguageLinks);

const controls = document.querySelector('.skin-controls');
const skinButtons = [...document.querySelectorAll('[data-skin]')];
const skinPanels = [...document.querySelectorAll('[data-panel]')];
if (controls && skinButtons.length && skinPanels.length) {
  function selectSkin(id) {
    for (const button of skinButtons) button.setAttribute('aria-pressed', String(button.dataset.skin === id));
    for (const panel of skinPanels) panel.hidden = panel.dataset.panel !== id;
  }
  for (const button of skinButtons) button.addEventListener('click', () => selectSkin(button.dataset.skin));
  selectSkin(skinButtons[0].dataset.skin);
  controls.hidden = false;
}

const status = document.getElementById('copy-status');
for (const button of document.querySelectorAll('[data-copy]')) {
  const code = document.getElementById(button.dataset.copy);
  if (!code || !status) continue;
  button.hidden = false;
  button.addEventListener('click', async () => {
    status.textContent = '';
    try {
      if (!navigator.clipboard?.writeText) throw new Error('Clipboard unavailable');
      await navigator.clipboard.writeText(code.textContent.trim());
      status.textContent = document.body.dataset.copySuccess;
      button.textContent = document.body.dataset.copySuccess;
      setTimeout(() => { button.textContent = button.dataset.copyLabel; }, 2200);
    } catch {
      const selection = window.getSelection();
      if (selection) {
        const range = document.createRange();
        range.selectNodeContents(code);
        selection.removeAllRanges();
        selection.addRange(range);
        code.focus();
        status.textContent = document.body.dataset.copyFallback;
      } else {
        status.textContent = document.body.dataset.copyError;
      }
    }
  });
}
