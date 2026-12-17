export const officialOrigins = Object.freeze({
  en: 'https://media-catalog.vargajoe.eu',
  hu: 'https://media-catalog.vargajoe.hu',
});

export function validateSiteOrigin(value, required = false, field = 'MEDIA_CATALOG_SITE_ORIGIN') {
  if (value === undefined || value === null || value === '') {
    if (required) throw new Error(`Final build requires ${field}.`);
    return null;
  }
  let url;
  try { url = new URL(value); } catch { throw new Error(`Invalid ${field}.`); }
  const host = url.hostname.toLowerCase();
  if (typeof value !== 'string' || /[\s\\\p{Cc}]/u.test(value) || url.protocol !== 'https:'
    || url.username || url.password || url.port || url.pathname !== '/' || url.search || url.hash
    || !host.includes('.') || host.includes(':') || /^[\d.]+$/.test(host)
    || !host.split('.').every(label => /^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/.test(label))
    || /(?:^|\.)(?:localhost|local|internal|lan|home|arpa|test|invalid|example|onion)$/.test(host)
    || /(?:^|\.)(?:example\.(?:com|org|net))$/.test(host)) {
    throw new Error(`Invalid ${field}: use a public HTTPS origin without a path.`);
  }
  return url.origin;
}

export function languageRoutes(origin, hungarianOrigin = null) {
  return { en: `${origin ?? ''}/`, hu: hungarianOrigin ? `${hungarianOrigin}/` : `${origin ?? ''}/hu/` };
}

// Keep discovery on the same two public roots as the canonical links.
export function searchFiles(release) {
  const files = [];
  const rules = [];
  if (release.final && release.origin === officialOrigins.en && release.hungarianOrigin === officialOrigins.hu) {
    for (const [language, url] of Object.entries(languageRoutes(release.origin, release.hungarianOrigin))) {
      files.push(
        [`${language}/robots.txt`, `User-agent: *\nAllow: /\nSitemap: ${url}sitemap.xml\n`],
        [`${language}/sitemap.xml`, `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url><loc>${url}</loc></url>
</urlset>
`],
      );
      for (const root of [url, url.replace('https:', 'http:')]) {
        for (const name of ['robots.txt', 'sitemap.xml']) {
          rules.push(`${root}${name} /${language}/${name} 200!\n`);
        }
      }
    }
  }
  return { files, rules: rules.join('') };
}

export function languageRules(origin, hungarianOrigin) {
  if (!origin || !hungarianOrigin) return '';
  // Keep old shared locale URLs usable, with one redirect to the language's host.
  const legacy = Object.entries(languageRoutes(origin, hungarianOrigin)).flatMap(([language, target]) =>
    [`/${language}/index.html ${target} 301!`, `/${language} ${target} 301!`, `/${language}/ ${target} 301!`]);
  // Serve translated HTML at the Hungarian root even without JavaScript.
  // Exact routes leave assets, downloads, and unknown/private paths untouched.
  const hungarian = ['http', 'https'].flatMap(scheme => {
    const host = hungarianOrigin.replace('https:', `${scheme}:`);
    return [
      ...['/', '/index.html'].map(route => `${host}${route} /hu/index.html 200!`),
      ...['/privacy', '/privacy/', '/privacy/index.html'].map(route => `${host}${route} /hu/privacy/index.html 200!`),
    ];
  });
  return [...legacy, ...hungarian].join('\n') + '\n';
}
