import { content, privacyContent } from './content.mjs';
import { languageRoutes } from './routing.mjs';

export function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[character]));
}
const arrow = '<span aria-hidden="true">↗</span>';
function pageCsp(analytics) {
  const tag = 'https://www.googletagmanager.com';
  const collection = 'https://*.google-analytics.com';
  const analyticsAssets = analytics ? ` ${tag} ${collection}` : '';
  const connect = analytics ? `${tag} ${collection} https://*.google.com` : "'none'";
  return `default-src 'none'; img-src 'self'${analyticsAssets}; style-src 'self'; script-src 'self'${analytics ? ` ${tag}` : ''}; connect-src ${connect}; object-src 'none'; base-uri 'none'; form-action 'none'`;
}

function renderLanguages(routes, language) {
  return `<nav class="language-switch" aria-label="${content[language].language}"><a href="${escapeHtml(routes.en)}" lang="en" hreflang="en" data-language-switch${language === 'en' ? ' aria-current="page"' : ''}>EN</a><span aria-hidden="true">/</span><a href="${escapeHtml(routes.hu)}" lang="hu" hreflang="hu" data-language-switch${language === 'hu' ? ' aria-current="page"' : ''}>HU</a></nav>`;
}

function consentMarkup(config, language, pathname, privacyHref) {
  if (!config) return { script: '', notice: '', link: '' };
  const t = privacyContent[language];
  const page = { language, pathname, title: pathname === '/' ? 'Home' : 'Privacy' };
  const data = escapeHtml(JSON.stringify({ ...config, page }));
  return {
    script: `<script src="/consent.js" defer></script><script src="/analytics.js" data-config="${data}" defer></script>`,
    link: `<a href="#analytics-consent" data-cookie-preferences hidden>${t.preferences}</a>`,
    notice: `<aside id="analytics-consent" class="analytics-consent" aria-labelledby="analytics-consent-title" hidden>
      <h2 id="analytics-consent-title" tabindex="-1">${t.preferences}</h2>
      <p>${t.notice}</p>
      <p>${t.scope}</p>
      <div class="analytics-consent-actions">
        <button type="button" data-consent="granted" aria-pressed="false">${t.accept}</button>
        <button type="button" data-consent="denied" aria-pressed="false">${t.decline}</button>
        ${pathname === '/' ? `<a href="${privacyHref}">${t.title}</a>` : ''}
      </div>
    </aside>`,
  };
}
const icons = [
  '<path d="M3 5c4-1 7 0 9 2 2-2 5-3 9-2v15c-4-1-7 0-9 2-2-2-5-3-9-2V5Zm9 2v15"/>',
  '<path d="M4 3h16v18H4zM4 12h16M12 3v9M4 16h7"/><path d="m14 6 3 2-3 1"/>',
  '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M7 4v16M17 4v16M3 9h4m-4 6h4m10-6h4m-4 6h4"/>',
  '<path d="M7 8h10c3 0 5 9 3 11-2 2-4-3-5-3H9c-1 0-3 5-5 3C2 17 4 8 7 8Z M8 10v5m-2-2h4m6-1h.01m2 2h.01"/>',
  '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="2"/><path d="M5 12a7 7 0 0 1 7-7m0 14a7 7 0 0 0 7-7"/>',
  '<rect x="3" y="3" width="18" height="18" rx="3"/><circle cx="8" cy="8" r=".7"/><circle cx="16" cy="8" r=".7"/><circle cx="12" cy="12" r=".7"/><circle cx="8" cy="16" r=".7"/><circle cx="16" cy="16" r=".7"/>',
];
const icon = value => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${value}</svg>`;

function websiteTerms(language, base) {
  const t = content[language];
  return `<p class="wrap website-terms"><a href="${base}terms.txt" hreflang="en">${t.termsLink}</a> ${t.termsScope}</p>`;
}

function downloadControls(asset, t, release) {
  const p = t.platforms[asset.id];
  const control = asset.ready
    ? `<a class="button button-dark download-link" href="${escapeHtml(asset.url)}" rel="noreferrer" data-download="${asset.id}" data-version="${escapeHtml(release.version)}">${p.button} ${arrow}</a><p class="download-status">${release.releaseUrl ? t.githubDownload : t.opensMega}</p>`
    : `<button class="button button-dark download-link" type="button" disabled>${t.pendingButton} <span aria-hidden="true">↓</span></button><p class="download-status pending">${t.publicPending}</p>`;
  return `<p class="platform-description">${p.description}</p>
    <p class="platform-warning">${p.warning}</p>
    ${control}`;
}

function downloadCard(asset, language, t, release) {
  const p = t.platforms[asset.id];
  const size = `${new Intl.NumberFormat(language, { maximumFractionDigits: 1 }).format(asset.bytes / 1024 ** 2)} MiB`;
  return `<article class="download-card" id="download-${asset.id}">
    <div class="platform-heading"><span class="platform-symbol" aria-hidden="true">${asset.id === 'windows' ? '⊞' : '↗'}</span><div><h3>${p.name}</h3><p>${p.type}</p></div></div>
    ${downloadControls(asset, t, release)}
    <div class="file-info"><p class="filename">${escapeHtml(asset.filename)}</p><p>${size} <span aria-hidden="true">/</span> ${new Intl.NumberFormat(language).format(asset.bytes)} ${t.bytes}</p></div>
    <div class="checksum"><div class="checksum-heading"><span>${t.checksumLabel}</span><button type="button" class="copy-button" data-copy="sha-${asset.id}" data-copy-label="${t.copy}" aria-label="${t.copy} ${p.name} SHA-256" hidden>${t.copy}</button></div><code id="sha-${asset.id}" tabindex="0">${escapeHtml(asset.sha256)}</code></div>
  </article>`;
}

function downloadFiles(release, language, t, base) {
  if (!release.downloadsActive) return '';
  const releaseLink = release.releaseUrl
    ? `<br><a href="${escapeHtml(release.releaseUrl)}" rel="noreferrer">${t.releaseFiles} ${arrow}</a>` : '';
  return `<div class="download-grid">${['windows', 'android'].map(id => downloadCard(release.assets.find(a => a.id === id), language, t, release)).join('')}</div>
    <div class="checksum-footer"><a class="text-link" href="${base}SHA256SUMS.txt" download data-download="checksum">${t.checksumDownload} <span aria-hidden="true">↓</span></a><p>${t.checksumHelp}${releaseLink}</p></div>`;
}

function metadata(release, language, base, socialImage) {
  const t = content[language];
  const routes = release.origin ? languageRoutes(release.origin, release.hungarianOrigin) : { en: base, hu: `${base}hu/` };
  const imageOrigin = language === 'hu' && release.hungarianOrigin ? release.hungarianOrigin : release.origin;
  const image = `${imageOrigin ? `${imageOrigin}/` : base}assets/${socialImage}`;
  return `<title>${escapeHtml(t.title)}</title>
  <meta name="description" content="${escapeHtml(t.description)}">
  ${release.final ? '' : '<meta name="robots" content="noindex,nofollow">'}
  <link rel="canonical" href="${escapeHtml(routes[language])}">
  <link rel="alternate" hreflang="en" href="${escapeHtml(routes.en)}">
  <link rel="alternate" hreflang="hu" href="${escapeHtml(routes.hu)}">
  <link rel="alternate" hreflang="x-default" href="${escapeHtml(routes.en)}">
  <meta property="og:type" content="website">
  <meta property="og:site_name" content="Media Catalog">
  <meta property="og:title" content="${escapeHtml(t.title)}">
  <meta property="og:description" content="${escapeHtml(t.description)}">
  <meta property="og:url" content="${escapeHtml(routes[language])}">
  <meta property="og:locale" content="${language === 'hu' ? 'hu_HU' : 'en_GB'}">
  <meta property="og:locale:alternate" content="${language === 'hu' ? 'en_GB' : 'hu_HU'}">
  <meta property="og:image" content="${escapeHtml(image)}">
  <meta property="og:image:type" content="${socialImage.endsWith('.png') ? 'image/png' : 'image/svg+xml'}">
  <meta property="og:image:width" content="1200">
  <meta property="og:image:height" content="630">
  <meta property="og:image:alt" content="${escapeHtml(t.socialAlt)}">
  <meta name="twitter:card" content="summary_large_image">
  <meta name="twitter:title" content="${escapeHtml(t.title)}">
  <meta name="twitter:description" content="${escapeHtml(t.description)}">
  <meta name="twitter:image" content="${escapeHtml(image)}">
  <meta name="twitter:image:alt" content="${escapeHtml(t.socialAlt)}">`;
}

export function renderPage(release, language, { root = false, socialImage = 'social-preview.svg', analytics } = {}) {
  if (!Object.hasOwn(content, language)) throw new Error('Unknown website language.');
  const copy = content[language];
  const t = release.downloadsActive ? copy : { ...copy, ...copy.pending, nav: [...copy.nav.slice(0, -1), copy.pending.nav] };
  const base = root ? './' : '../';
  const brandHome = release.hungarianOrigin ? '/' : language === 'hu' ? `${base}hu/` : base;
  const routes = release.hungarianOrigin ? languageRoutes(release.origin, release.hungarianOrigin) : { en: base, hu: `${base}hu/` };
  const navIds = ['overview', 'looks', 'start', 'download'];
  const languages = renderLanguages(routes, language);
  const privacyHref = release.hungarianOrigin ? '/privacy/' : `${base}${language === 'hu' ? 'hu/' : ''}privacy/`;
  const consent = consentMarkup(analytics, language, '/', privacyHref);
  return `<!doctype html>
<html lang="${language}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta http-equiv="Content-Security-Policy" content="${pageCsp(analytics)}">
  <meta name="theme-color" content="#f6f2e9">
  ${metadata(release, language, base, socialImage)}
  <link rel="icon" href="${base}assets/brand-mark.svg" type="image/svg+xml">
  <link rel="stylesheet" href="${base}styles.css">
  <script src="${base}site.js" defer></script>
  ${consent.script}
</head>
<body id="top"${release.downloadsActive ? ` data-copy-success="${t.copied}" data-copy-fallback="${escapeHtml(t.copyFallback)}" data-copy-error="${escapeHtml(t.copyError)}"` : ''}>
  <a class="skip-link" href="#main">${t.skip}</a>
  ${release.final ? '' : `<div class="preview-banner">${t.preview}</div>`}
  <header class="site-header wrap">
    <a class="brand" href="${brandHome}" aria-label="Media Catalog"><img src="${base}assets/brand-wordmark.svg" width="210" height="64" alt="Media Catalog"></a>
    <nav class="main-nav" aria-label="${language === 'hu' ? 'Főmenü' : 'Main navigation'}">${navIds.map((id, i) => `<a href="#${id}">${t.nav[i]}</a>`).join('')}</nav>
    ${languages}
  </header>
  <main id="main">
    <section class="hero wrap" aria-labelledby="hero-title">
      <div class="hero-copy"><p class="eyebrow"><span class="little-mark" aria-hidden="true"></span>${t.eyebrow}</p>
        <h1 id="hero-title">${t.heroTitle}</h1>
        <p class="hero-intro">${t.heroText}</p>
        <div class="hero-actions"><a class="button button-coral" href="#download">${t.heroCta} <span aria-hidden="true">↓</span></a><a class="text-link" href="#looks">${t.heroSecondary} ${arrow}</a></div>
        <div class="hero-footnote"><span>${t.availability}</span><span>${t.localRemote}</span></div>
      </div>
      <figure class="hero-figure"><div class="hero-paper" aria-hidden="true"></div><div class="app-window"><div class="window-caption"><span class="window-dots" aria-hidden="true"><i></i><i></i><i></i></span><span>${t.screenshotBar}</span><span class="window-beta">BETA</span></div><img src="${base}assets/comfortable-v1.png" width="1440" height="900" alt="${escapeHtml(t.heroAlt)}" fetchpriority="high"></div><figcaption><span class="caption-line" aria-hidden="true"></span>${t.screenshotLabel}</figcaption><span class="edition-stamp" aria-label="${t.betaBadge} ${escapeHtml(release.version)}">${t.betaBadge}<strong>${escapeHtml(release.version)}</strong></span></figure>
    </section>
    <div class="media-strip wrap" aria-label="${language === 'hu' ? 'Médiatípusok' : 'Media types'}">${t.categories.map((category, i) => `<span class="media-type media-type-${i}">${icon(icons[i])}${category}</span>`).join('')}</div>
    <section class="overview section wrap" id="overview" aria-labelledby="overview-title"><div class="section-intro"><p class="eyebrow">${t.overviewKicker}</p><h2 id="overview-title">${t.overviewTitle}</h2><p>${t.overviewText}</p></div><div class="feature-list">${t.features.map(([title, text], i) => `<article><span class="feature-number">0${i + 1}</span><div><h3>${title}</h3><p>${text}</p></div></article>`).join('')}</div></section>
    <section class="location-section" aria-labelledby="location-title"><div class="wrap section"><div class="location-intro"><p class="eyebrow">${t.locationKicker}</p><h2 id="location-title">${t.locationTitle}</h2><p>${t.locationIntro}</p></div><div class="location-grid"><article><p class="small-label">${t.localLabel}</p><h3>${t.localTitle}</h3><p>${t.localText}</p><p class="location-note">${t.localNote}</p></article><article><p class="small-label">${t.remoteLabel}</p><h3>${t.remoteTitle}</h3><p>${t.remoteText}</p><p class="location-note">${t.remoteNote}</p></article></div></div></section>
    <section class="looks section wrap" id="looks" aria-labelledby="looks-title"><div class="looks-intro"><div><p class="eyebrow">${t.looksKicker}</p><h2 id="looks-title">${t.looksTitle}</h2></div><p>${t.looksText}</p></div>
      <div class="skin-controls" role="group" aria-label="${t.skinLabel}" hidden>${Object.entries(t.skins).map(([id, [name]], i) => `<button type="button" data-skin="${id}" aria-pressed="${i === 0}" aria-controls="skin-${id}"><span class="skin-dot skin-dot-${id}" aria-hidden="true"></span>${name}</button>`).join('')}</div>
      <div class="skin-panels">${Object.entries(t.skins).map(([id, [name, title, description]]) => `<figure class="skin-panel" id="skin-${id}" data-panel="${id}"><div class="gallery-window"><img src="${base}assets/${id}-v1.png" width="1440" height="900" loading="lazy" alt="${escapeHtml(t.screenshotAlt(name))}"></div><figcaption><div><span class="small-label">${name}</span><h3>${title}</h3></div><p>${description}</p></figcaption></figure>`).join('')}</div><p class="screenshot-note">${t.screenshotNote}</p>
    </section>
    <section class="start-section" id="start" aria-labelledby="start-title"><div class="wrap start-layout section"><div class="start-copy"><p class="eyebrow">${t.startKicker}</p><h2 id="start-title">${t.startTitle}</h2><ol class="steps">${t.steps.map(([title, text], i) => `<li><span aria-hidden="true">0${i + 1}</span><div><h3>${title}</h3><p>${text}</p></div></li>`).join('')}</ol></div><figure class="mobile-figure"><div class="mobile-accent" aria-hidden="true"></div><div class="phone-frame"><img src="${base}assets/mobile-about.png" width="390" height="844" loading="lazy" alt="${escapeHtml(t.mobileAlt)}"></div><figcaption>${t.mobileNote}</figcaption></figure></div></section>
    <section class="downloads section wrap" id="download" aria-labelledby="download-title"><div class="download-intro"><p class="eyebrow">${t.downloadKicker}</p><h2 id="download-title">${t.downloadTitle}</h2><p>${t.downloadIntro}</p><span class="release-label">${t.betaBadge} <strong>${escapeHtml(release.version)}</strong></span></div>${downloadFiles(release, language, t, base)}<div class="beta-note"><div><h3>${t.betaTitle}</h3><p>${t.betaText}</p></div><div><h3>${t.storageTitle}</h3><p>${t.storageText}</p></div></div></section>
    <section class="faq section wrap" aria-labelledby="faq-title"><div><p class="eyebrow">${t.faqKicker}</p><h2 id="faq-title">${t.faqTitle}</h2></div><div class="faq-list">${t.faqs.map(([question, answer]) => `<details><summary>${question}<span aria-hidden="true">+</span></summary><p>${answer}</p></details>`).join('')}</div></section>
  </main>
  <footer class="site-footer"><div class="wrap footer-top"><a class="footer-brand" href="${brandHome}"><img src="${base}assets/brand-mark.svg" width="58" height="58" alt="Media Catalog"><span>${t.footerText}</span></a><a class="text-link" href="#top">${t.footerBack} <span aria-hidden="true">↑</span></a></div><div class="wrap footer-bottom"><p>Media Catalog <span aria-hidden="true">/</span> ${t.footerNote}</p><div class="footer-links"><a href="${privacyHref}">${privacyContent[language].title}</a>${consent.link}${languages}</div></div>${websiteTerms(language, base)}</footer>
  ${consent.notice}
  ${release.downloadsActive ? '<p id="copy-status" class="sr-only" role="status" aria-live="polite"></p>' : ''}
</body>
</html>
`;
}

export function renderPrivacyPage(release, language, analytics) {
  const t = privacyContent[language];
  const hostNotice = release.releaseUrl ? t.githubHost : t.downloadHost;
  const hostPrivacy = release.releaseUrl
    ? '<a href="https://docs.github.com/en/site-policy/privacy-policies/github-general-privacy-statement">GitHub</a>'
    : '<a href="https://mega.io/privacy">MEGA</a>';
  const base = release.hungarianOrigin ? '/' : language === 'en' ? '../' : '../../';
  const home = release.hungarianOrigin || language === 'en' ? base : `${base}hu/`;
  const routes = release.hungarianOrigin
    ? { en: `${release.origin}/privacy/`, hu: `${release.hungarianOrigin}/privacy/` }
    : { en: `${base}privacy/`, hu: `${base}hu/privacy/` };
  const languages = renderLanguages(routes, language);
  const consent = consentMarkup(analytics, language, '/privacy/');
  return `<!doctype html>
<html lang="${language}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta http-equiv="Content-Security-Policy" content="${pageCsp(analytics)}">
  ${release.final ? '' : '<meta name="robots" content="noindex,nofollow">'}
  <title>${t.title} | Media Catalog</title>
  <link rel="stylesheet" href="${base}styles.css">
  <script src="${base}site.js" defer></script>
  ${consent.script}
</head>
<body>
  <header class="site-header wrap">
    <a class="brand" href="${home}"><img src="${base}assets/brand-wordmark.svg" width="210" height="64" alt="Media Catalog"></a>
    ${languages}
  </header>
  <main class="wrap section privacy">
    <h1>${t.title}</h1>
    <section aria-labelledby="optional-analytics">
      <h2 id="optional-analytics">${t.analyticsTitle}</h2>
      <p>${t.analytics}</p>
      <p>${release.downloadsActive ? t.events : t.pendingEvents}</p>
      <p>${t.transfer}</p>
      <p>${t.cookies}</p>
      ${analytics ? `<p>${t.withdrawal}</p>` : ''}
    </section>
    <section aria-labelledby="hosting">
      <h2 id="hosting">${t.hostingTitle}</h2>
      <p>${t.hosting}${release.downloadsActive ? ` ${hostNotice}` : ''}</p>
      <p><a href="https://policies.google.com/privacy">Google</a> · <a href="https://www.netlify.com/privacy/">Netlify</a>${release.downloadsActive ? ` · ${hostPrivacy}` : ''}</p>
    </section>
  </main>
  <footer class="site-footer"><div class="wrap footer-bottom"><a href="${home}">${t.back}</a><div class="footer-links">${consent.link}${languages}</div></div>${websiteTerms(language, base)}</footer>
  ${consent.notice}
</body>
</html>
`;
}
