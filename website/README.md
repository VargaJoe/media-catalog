# Media Catalog public website

English/Hungarian product and download presentation for the Media Catalog
project. This directory builds a separate static website. It does not rebuild the
app, expose the repository, copy release binaries, or require package installation.
Use Node.js 22 or newer. The builder and tests use only Node built-ins.

## Preview and test

From the repository root:

```powershell
node website/build.mjs
node --test tests/test_release_website.mjs
```

The builder reads `VERSION` from the repository root and loads
`website/releases/<VERSION>.json`. It writes to `website/dist/`.
Optional `--manifest <path>` and `--output <path>` are resolved from the current
working directory. Output is restricted to `website/dist/` or a child of the
repository's ignored `.build/` directory. A nonempty directory is replaced only
when its `release.json` identifies this builder. Symlinked output paths fail.
Validation and source reads complete before an existing output is changed.

Preview shows a banner and includes `noindex,nofollow` metadata. Serve
`website/dist/` with a static HTTP server to review both languages.

## Website terms

Every localized page links to `terms.txt`. The builder reads the current
`LICENSE`, `licenses/MediaCatalog-artwork.txt` and `NOTICE.md` via
`scripts/distribution.mjs` from the repository root. Keep those inputs available
when building from the website directory. The website terms cover its current
code and artwork. App packages and server images include their own notices.

## Availability and native packages

The manifest must have `schemaVersion` set to 1, a `version` matching `VERSION`,
and a boolean `downloadsActive`. A missing or malformed manifest fails the build.

* While packages are pending, set `downloadsActive` to `false` and include
  only those three fields. Pages show availability in both languages.
  The builder ignores download URL settings and omits package links, build
  references and checksums.
* To offer downloads, set `downloadsActive` to `true` and include full lowercase
  source and native build commit IDs in `sourceCommit` and `nativeBuildCommit`.
  The `assets` array must have exactly two entries with IDs `windows` and `android`.
  Use `id`, `filename`, `bytes` and `sha256` for each.
  Use the actual size and lowercase SHA-256 of each verified file.
  Filenames are `MediaCatalog-<VERSION>-windows-x64.zip` and
  `MediaCatalog-<VERSION>-android-beta.apk`.

For GitHub Releases, copy the verified package metadata from
`artifacts/<VERSION>/website-manifest.json` into the versioned website manifest
and add `"downloadProvider": "github"` at the top level. Publish those files on
`VargaJoe/media-catalog` under the exact tag `v<VERSION>` at the native build
commit. Include the matching source and distribution materials in the release.
The builder creates the release page and direct download links from the tag and
filenames. It ignores MEGA environment settings and rejects asset URL overrides.
Verify both public downloads and their hashes before publishing the site.

## Hosting configuration

| Build variable | Purpose |
| --- | --- |
| `MEDIA_CATALOG_DOWNLOAD_WINDOWS_URL` | Public Mega file page for the Windows ZIP |
| `MEDIA_CATALOG_DOWNLOAD_ANDROID_URL` | Public Mega file page for the Android APK |
| `MEDIA_CATALOG_SITE_ORIGIN` | Agreed public HTTPS website origin, without a path |
| `MEDIA_CATALOG_SITE_ORIGIN_HU` | Hungarian HTTPS origin for domain-based language roots |

For MEGA releases (`"downloadProvider": "mega"` or omitted), environment
download URLs take precedence over each asset's optional `publicUrl`.
Both are validated when supplied.
Only HTTPS `mega.nz` / `www.mega.nz` public file links are accepted:
modern `/file/<8-character-id>#<43-character-key>` or legacy
`/#!<8-character-id>!<43-character-key>`. The complete public decryption fragment
is preserved. The builder checks URL syntax. Verify each link signed out and
compare the downloaded bytes with the manifest before publication.

The Netlify production command is `node build.mjs --production` from the
`website` directory. It requires a valid public origin and, when downloads
are active, valid links for both native packages. Preview builds disable
individual download controls when links are missing.

To require an active release with both links, run this from the repository root.

```powershell
node website/build.mjs --require-downloads
```

Active builds generate `SHA256SUMS.txt` in Windows then Android order,
with lowercase digests, two spaces before each filename and LF line endings.

## Static output boundary

The output consists of the home and privacy HTML pages, CSS, JavaScript, the
approved image allowlist, `terms.txt`, optional `SHA256SUMS.txt`, a projected public
`release.json`, and the optional generated `_redirects` rules and localized search files. There is
no recursive source copy. Unknown manifest fields and environment variables are
never serialized. No app package, source tree, raw input manifest, private release
note, `.env`, DB, media directory, log or build proof is published.
Only the verified generated `website/dist/` directory is a publish target.

With both origins configured, the English origin serves English at `/`, and the
Hungarian origin serves Hungarian at `/` through an internal Netlify HTTP 200
rewrite. The public `.hu` URL stays unchanged and works without JavaScript.
For this project, set the origins to `https://media-catalog.vargajoe.eu` and
`https://media-catalog.vargajoe.hu`.
Native EN/HU controls switch domains. JavaScript preserves ordinary query
parameters and the current section; brand links stay on the selected host.
Each language has its own root canonical and social URL, reciprocal hreflang,
and English x-default. There is no blanket `.hu` → `.eu` redirect or browser
language guessing. Old `/en`, `/hu`, their slash and `index.html` forms redirect
once to the matching domain root. Both domains serve their localized privacy
notice at `/privacy/`. Assets, downloads and unknown paths keep their own routes.

Final builds with both official origins serve separate `/robots.txt` and
`/sitemap.xml` files through exact host rewrites. Each sitemap includes only
its own canonical homepage. Preview builds and alternative hosts advertise
no sitemap. When adding public pages, update `searchFiles` in `routing.mjs`
and the language-domain tests together.

The Hungarian origin must be a different public HTTPS origin and requires the
English origin. Without it, the original single-domain `/` English + `/hu/`
Hungarian structure is retained, including local previews. Both modes retain
complete static translations and native navigation without JavaScript.

Check the domain routing and locale paths before release:

```powershell
node --test tests/test_release_website.mjs tests/test_website_language_domains.mjs tests/test_website_analytics.mjs
```

JavaScript preserves the language switch’s query and section, enhances the
screenshot selector and supports SHA-256 copying. If clipboard access fails,
it selects the full visible checksum for manual copying. The production build
also supports [consent-gated GA4](analytics.md).

## Approved images

The brand comes from `static/brand-mark.svg` and `static/brand-wordmark.svg`.
Use actual app screenshots with generated demo data. The captions identify
the Hungarian interface and the twelve-book demo catalogue.
Visible skin names follow `static/layout-manager.js`: Borítópolc, Lista,
Részletes and Gyűjtemény, translated on the English page. Screenshot filenames
retain their internal IDs. The six supported media types include board games;
software/programs are not a separate supported type.

`assets/social-preview.svg` is a self-contained 1200 × 630 source using the
approved brand. The builder automatically prefers `assets/social-preview.png`
when that committed PNG exists, and emits truthful image type metadata for the
selected file. Render a reviewed PNG for reliable social previews; builds do not
need a renderer and never fetch remote images. Keep dimensions at 1200 × 630.

## Review checklist

1. Inspect root, `/en/` and `/hu/` on desktop and at 390 CSS pixels. Check readable
   hero copy, authentic screenshots, no page overflow, navigation and language links.
2. Keyboard through links, screenshot controls, FAQs and checksums. Confirm visible
   focus, a working skip link and reduced-motion behavior. With JavaScript disabled,
   confirm both languages, all four screenshot panels, FAQs and terms links work.
3. For pending packages, confirm that both languages explain availability,
   `release.json` lists no assets and `SHA256SUMS.txt` is absent.
4. For active packages, test both links signed out and verify the downloads.
   Copy each full checksum with and without clipboard access. Compare
   `SHA256SUMS.txt` with the release files.
5. Verify canonical/hreflang and static Open Graph/Twitter metadata against the
   agreed production origin; open the social PNG URL and check its dimensions/type.
6. Check the local and remote catalogue instructions against the app.
