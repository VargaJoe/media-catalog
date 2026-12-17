'use strict';
(() => {
  const script = document.currentScript;
  if (!script || window.MediaCatalogAnalytics) return;
  const { measurementId, appName, origins, page } = JSON.parse(script.dataset.config);
  const publicPath = location.pathname === '/index.html' ? '/' :
    ['/privacy', '/privacy/index.html'].includes(location.pathname) ? '/privacy/' : location.pathname;
  if (location.origin !== origins[page.language] || publicPath !== page.pathname ||
      document.documentElement.lang !== page.language) return;
  const consent = window.VJConsent;
  if (!consent) return;
  const banner = document.getElementById('analytics-consent');
  const preferences = document.querySelector('[data-cookie-preferences]');
  const title = document.getElementById('analytics-consent-title');
  const choices = [...banner.querySelectorAll('[data-consent]')];
  window.MediaCatalogAnalytics = true;

  const transferKey = 'vj_consent';
  const peer = origins[page.language === 'en' ? 'hu' : 'en'];
  const disabledKey = 'ga-disable-' + measurementId;
  const denied = {
    analytics_storage: 'denied', ad_storage: 'denied',
    ad_user_data: 'denied', ad_personalization: 'denied',
  };
  const labels = { app_name: appName, lang: page.language };
  let initialized = false;
  let choice;

  function isPeer(url) {
    return url.origin === peer && !url.username && !url.password;
  }

  function removeTransferredGrant() {
    const url = new URL(location.href);
    if (!url.searchParams.has(transferKey)) return;
    url.searchParams.delete(transferKey);
    // Old URL grants are ignored; keep unrelated query, fragment and linker data.
    try { history.replaceState(history.state, '', url.href); }
    catch { /* A failed cleanup cannot grant consent. */ }
  }

  function clearAnalyticsCookies() {
    try {
      const domains = ['', location.hostname, '.' + location.hostname,
        '.' + location.hostname.split('.').slice(-2).join('.')];
      for (const part of document.cookie.split(';')) {
        const name = part.trim().split('=')[0];
        if (!/^(_ga(?:_|$)|_gid$|_gat(?:_|$))/.test(name)) continue;
        for (const domain of domains) {
          document.cookie = name + '=; Path=/; Max-Age=0; SameSite=Lax; Secure' + (domain ? '; Domain=' + domain : '');
        }
      }
    } catch { /* Cookie access can be disabled; the in-page opt-out still applies. */ }
  }

  function referrerOrigin() {
    try {
      const url = new URL(document.referrer);
      return ['http:', 'https:'].includes(url.protocol) ? url.origin + '/' : '';
    } catch { return ''; }
  }

  window.dataLayer = window.dataLayer || [];
  function gtag() { window.dataLayer.push(arguments); }
  window.gtag = gtag;
  window[disabledKey] = true;
  gtag('consent', 'default', { ...denied });

  function grant() {
    window[disabledKey] = false;
    gtag('consent', 'update', { ...denied, analytics_storage: 'granted' });
    if (initialized) return;
    initialized = true;
    const context = {
      page_location: location.origin + page.pathname,
      page_title: page.title,
      page_referrer: referrerOrigin(),
      ...labels,
    };
    gtag('set', 'ads_data_redaction', true);
    gtag('set', 'url_passthrough', false);
    gtag('set', 'linker', { domains: Object.values(origins).map(origin => new URL(origin).hostname),
      accept_incoming: true, decorate_forms: false });
    // The global guard must precede 'js' as well as the per-stream guard.
    gtag('set', { ...context, send_page_view: false });
    gtag('js', new Date());
    gtag('config', measurementId, {
      ...context, send_page_view: false, allow_google_signals: false, allow_ad_personalization_signals: false,
    });
    gtag('event', 'page_view', { send_to: measurementId, ...context });
    const tag = document.createElement('script');
    tag.async = true;
    tag.referrerPolicy = 'no-referrer';
    tag.src = 'https://www.googletagmanager.com/gtag/js?id=' + encodeURIComponent(measurementId);
    document.head.append(tag);
  }

  function applyChoice(next) {
    const previous = choice;
    choice = ['granted', 'denied'].includes(next) ? next : undefined;
    if (choice === 'granted') {
      if (previous !== 'granted') grant();
    } else {
      window[disabledKey] = true;
      if (previous === 'granted') {
        gtag('consent', 'update', { ...denied });
      }
    }
    if (choice !== 'granted') clearAnalyticsCookies();
    for (const button of choices) button.setAttribute('aria-pressed', String(button.dataset.consent === choice));
    banner.hidden = Boolean(choice);
  }

  function saveChoice(next) {
    consent.set(next);
  }

  preferences.addEventListener('click', event => {
    event.preventDefault();
    consent.get();
    banner.hidden = false;
    title.focus();
  });
  for (const button of choices) {
    button.addEventListener('click', () => {
      saveChoice(button.dataset.consent);
      preferences.focus({ preventScroll: true });
    });
  }
  preferences.hidden = false;
  removeTransferredGrant();
  consent.subscribe(applyChoice);
  applyChoice(consent.get());

  function clicked(event) {
    consent.get();
    if (event.defaultPrevented || event.button !== (event.type === 'auxclick' ? 1 : 0)) return;
    const link = event.target instanceof Element && event.target.closest('a[href]');
    if (!link || link.getAttribute('aria-disabled') === 'true') return;
    const destination = new URL(link.href);
    if (link.hasAttribute('data-language-switch')) {
      destination.searchParams.delete(transferKey);
      if (link.href !== destination.href) link.href = destination.href;
      return;
    }
    if (choice !== 'granted' || destination.protocol !== 'https:' ||
        destination.username || destination.password || destination.port) return;

    const fields = { send_to: measurementId, ...labels, link_host: destination.hostname };
    const download = link.dataset.download;
    if (['windows', 'android'].includes(download) && ['github.com', 'mega.nz', 'www.mega.nz'].includes(destination.hostname)) {
      const version = link.dataset.version ?? '';
      if (/^\d+\.\d+\.\d+-beta\.\d+$/.test(version) && version.length <= 80) {
        gtag('event', 'download_click', { ...fields, platform: download === 'windows' ? 'windows-x64' : 'android', version });
      }
    } else if (download === 'checksum' && destination.origin === location.origin && destination.pathname === '/SHA256SUMS.txt') {
      gtag('event', 'download_click', fields);
    } else if (!download && destination.origin !== location.origin && !isPeer(destination)) {
      gtag('event', 'outbound_click', fields);
    }
  }
  document.addEventListener('click', clicked, true);
  document.addEventListener('auxclick', clicked, true);
})();
