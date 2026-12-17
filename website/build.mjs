import { lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { distributionTerms } from '../scripts/distribution.mjs';
import { analyticsConfig } from './analytics-config.mjs';
import { renderPage, renderPrivacyPage } from './page.mjs';
import { languageRules, searchFiles, validateSiteOrigin } from './routing.mjs';

const directory = path.dirname(fileURLToPath(import.meta.url));
const repository = path.dirname(directory);
const generator = 'media-catalog-static-site/v1';
const betaVersion = /^\d+\.\d+\.\d+-beta\.\d+$/;
const releases = 'https://github.com/VargaJoe/media-catalog/releases';
export const downloadEnvironment = Object.freeze({
  windows: 'MEDIA_CATALOG_DOWNLOAD_WINDOWS_URL',
  android: 'MEDIA_CATALOG_DOWNLOAD_ANDROID_URL',
});
export const publicAssetNames = Object.freeze([
  'brand-mark.svg', 'brand-wordmark.svg', 'comfortable-v1.png', 'dense-v1.png',
  'detailed-v1.png', 'timeline-v1.png', 'mobile-about.png', 'social-preview.svg',
]);

function check(condition, message) { if (!condition) throw new Error(message); }

// MEGA file links include decryption fragments. These fragments are public
// download data and must survive verbatim; account, folder and management URLs fail.
export function safeMegaUrl(value, field = 'download') {
  if (value === undefined || value === null || value === '') return null;
  check(typeof value === 'string' && value.length <= 512 && !/[\s\\\p{Cc}]/u.test(value), `Invalid public Mega URL for ${field}.`);
  let url;
  try { url = new URL(value); } catch { throw new Error(`Invalid public Mega URL for ${field}.`); }
  check(url.protocol === 'https:' && ['mega.nz', 'www.mega.nz'].includes(url.hostname)
    && !url.username && !url.password && !url.port && !url.search
    && ((/^\/file\/[a-z\d_-]{8}$/i.test(url.pathname) && /^#[a-z\d_-]{43}$/i.test(url.hash))
      || (url.pathname === '/' && /^#![a-z\d_-]{8}![a-z\d_-]{43}$/i.test(url.hash))), `Invalid public Mega URL for ${field}.`);
  // No decoding or fragment rewriting: a fragment is part of the file's key.
  return url.href;
}

function validatePackages(input, environment, final) {
  for (const field of ['sourceCommit', 'nativeBuildCommit']) {
    check(typeof input[field] === 'string' && /^[a-f\d]{40}$/.test(input[field]), `Invalid ${field}: a full lowercase commit is required.`);
  }
  check(Array.isArray(input.assets) && input.assets.length === 2, 'Manifest must contain exactly Windows and Android assets.');
  const seen = new Set();
  return input.assets.map(asset => {
    check(asset && Object.hasOwn(downloadEnvironment, asset.id) && !seen.has(asset.id), 'Unknown or duplicate release asset.');
    seen.add(asset.id);
    const suffix = asset.id === 'windows' ? 'windows-x64.zip' : 'android-beta.apk';
    check(asset.filename === `MediaCatalog-${input.version}-${suffix}`, `Invalid filename for ${asset.id}.`);
    check(Number.isSafeInteger(asset.bytes) && asset.bytes > 0, `Invalid byte count for ${asset.id}.`);
    check(typeof asset.sha256 === 'string' && /^[a-f\d]{64}$/.test(asset.sha256), `Invalid SHA-256 for ${asset.id}.`);
    let url;
    if (input.downloadProvider === 'github') {
      // Build both paths from the verified release metadata. Hosting variables
      // are specific to MEGA and must never override a GitHub release.
      check(!Object.hasOwn(asset, 'publicUrl'), 'GitHub downloads use generated URLs only.');
      url = `${releases}/download/v${input.version}/${asset.filename}`;
    } else {
      const manifestUrl = safeMegaUrl(asset.publicUrl, asset.id);
      url = safeMegaUrl(environment[downloadEnvironment[asset.id]], asset.id) ?? manifestUrl;
      if (final) check(url, `Final build requires ${downloadEnvironment[asset.id]} or a manifest publicUrl for ${asset.id}.`);
    }
    // Explicit public-field projection: never serialize raw manifest or env data.
    return { id: asset.id, filename: asset.filename, bytes: asset.bytes, sha256: asset.sha256, url, ready: Boolean(url) };
  });
}

export function validateManifest(input, environment = {}, final = false) {
  check(input && typeof input === 'object' && !Array.isArray(input), 'Manifest must be a JSON object.');
  check(input.schemaVersion === 1, 'Unsupported release manifest schema.');
  check(typeof input.version === 'string' && betaVersion.test(input.version), 'Invalid beta version.');
  const { downloadsActive, downloadProvider = 'mega' } = input;
  check(typeof downloadsActive === 'boolean', 'Manifest must specify downloadsActive as a boolean.');
  check(['github', 'mega'].includes(downloadProvider), 'Unsupported download provider.');
  if (!downloadsActive) {
    check(Object.keys(input).every(key => ['schemaVersion', 'version', 'downloadsActive'].includes(key)),
      'A pending manifest cannot contain package metadata.');
  }
  const assets = downloadsActive ? validatePackages(input, environment, final) : [];
  const origin = validateSiteOrigin(environment.MEDIA_CATALOG_SITE_ORIGIN, final);
  const hungarianOrigin = validateSiteOrigin(environment.MEDIA_CATALOG_SITE_ORIGIN_HU, false, 'MEDIA_CATALOG_SITE_ORIGIN_HU');
  check(!hungarianOrigin || origin, 'MEDIA_CATALOG_SITE_ORIGIN_HU requires MEDIA_CATALOG_SITE_ORIGIN.');
  check(!hungarianOrigin || hungarianOrigin !== origin, 'MEDIA_CATALOG_SITE_ORIGIN_HU must differ from MEDIA_CATALOG_SITE_ORIGIN.');
  const releaseUrl = downloadProvider === 'github' ? `${releases}/tag/v${input.version}` : null;
  return { version: input.version, sourceCommit: input.sourceCommit, nativeBuildCommit: input.nativeBuildCommit, releaseUrl,
    downloadsActive, assets, origin, hungarianOrigin, final };
}

export function checksumContents(assets) {
  // Native package order is stable regardless of manifest order.
  return ['windows', 'android'].map(id => assets.find(asset => asset.id === id))
    .map(asset => `${asset.sha256}  ${asset.filename}\n`).join('');
}

function descendant(candidate, ancestor) {
  const relative = path.relative(ancestor, candidate);
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

async function checkOutput(output) {
  const relative = path.relative(repository, output).split(path.sep);
  check(output === path.join(directory, 'dist') || (descendant(output, repository)
    && relative[0] === '.build' && relative.length > 1), 'Output must be website/dist or a child of repository .build.');
  for (let current = output; current !== path.dirname(current); current = path.dirname(current)) {
    const info = await lstat(current).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
    check(!info?.isSymbolicLink(), 'Output path must not contain symbolic links.');
  }
  const info = await lstat(output).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
  if (!info) return false;
  check(info.isDirectory(), 'Output must be a directory.');
  if ((await readdir(output)).length === 0) return true;
  const previous = await readFile(path.join(output, 'release.json'), 'utf8').then(JSON.parse).catch(() => null);
  check(previous?.generator === generator, 'Refusing to replace a nonempty directory not owned by this builder.');
  return true;
}

export async function buildWebsite({ manifestPath, outputPath = path.join(directory, 'dist'),
  production = false, requireDownloads = false, environment = process.env } = {}) {
  const version = (await readFile(path.join(repository, 'VERSION'), 'utf8')).trim();
  check(betaVersion.test(version), 'Invalid beta in VERSION.');
  const source = manifestPath ?? path.join(directory, 'releases', `${version}.json`);
  const input = JSON.parse(await readFile(path.resolve(source), 'utf8'));
  const release = validateManifest(input, environment, production || requireDownloads);
  check(release.version === version, 'Website manifest must match VERSION.');
  check(!requireDownloads || release.downloadsActive, 'Public downloads are required.');
  const analytics = analyticsConfig(environment, release);
  const output = path.resolve(outputPath);
  const hadOutput = await checkOutput(output);
  // Every public file has an explicit source. Never walk/copy the repository,
  // input release directory, binaries, private runtime data, logs, or environment.
  const files = await Promise.all([
    ...['styles.css', 'site.js', ...(analytics ? ['consent.js', 'analytics.js'] : [])]
      .map(async name => [name, await readFile(path.join(directory, name))]),
    ...publicAssetNames.map(async name => [path.posix.join('assets', name), await readFile(path.join(directory, 'assets', name))]),
  ]);
  const png = await readFile(path.join(directory, 'assets/social-preview.png')).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
  if (png) files.push(['assets/social-preview.png', png]);
  const search = searchFiles(release);
  files.push(...search.files);
  const rules = search.rules + languageRules(release.origin, release.hungarianOrigin);
  if (rules) files.push(['_redirects', rules]);
  const socialImage = png ? 'social-preview.png' : 'social-preview.svg';
  files.push(['index.html', renderPage(release, 'en', { root: true, socialImage, analytics })],
    ['en/index.html', renderPage(release, 'en', { socialImage })],
    ['hu/index.html', renderPage(release, 'hu', { socialImage, analytics })],
    ['privacy/index.html', renderPrivacyPage(release, 'en', analytics)],
    ['hu/privacy/index.html', renderPrivacyPage(release, 'hu', analytics)],
    ['terms.txt', await distributionTerms()],
    ['release.json', `${JSON.stringify({ generator, version: release.version, sourceCommit: release.sourceCommit,
      nativeBuildCommit: release.nativeBuildCommit, downloadsActive: release.downloadsActive, assets: release.assets }, null, 2)}\n`]);
  if (release.downloadsActive) files.push(['SHA256SUMS.txt', checksumContents(release.assets)]);
  // Source reads and validation finish before the previous output is touched.
  await mkdir(path.dirname(output), { recursive: true });
  const staging = await mkdtemp(path.join(path.dirname(output), '.media-catalog-site-stage-'));
  let backup;
  try {
    await Promise.all(['assets', 'en', 'hu'].map(name => mkdir(path.join(staging, name))));
    await Promise.all(['privacy', 'hu/privacy'].map(name => mkdir(path.join(staging, name))));
    await Promise.all(files.map(([name, bytes]) => writeFile(path.join(staging, name), bytes)));
    if (hadOutput) { backup = `${staging}-previous`; await rename(output, backup); }
    try { await rename(staging, output); }
    catch (error) { if (backup) await rename(backup, output); backup = undefined; throw error; }
    if (backup) await rm(backup, { recursive: true });
  } finally { await rm(staging, { recursive: true, force: true }); }
  return { output, final: release.final, downloads: release.assets.filter(asset => asset.ready).length, files: files.length };
}

function parseArguments(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === '--require-downloads' && !options.requireDownloads) options.requireDownloads = true;
    else if (argument === '--production' && !options.production) options.production = true;
    else if (['--manifest', '--output'].includes(argument)) {
      const key = argument === '--manifest' ? 'manifestPath' : 'outputPath';
      check(!options[key] && argv[index + 1] && !argv[index + 1].startsWith('--'), `Missing or duplicate ${argument}.`);
      options[key] = argv[++index];
    } else throw new Error(`Unknown or duplicate build argument: ${argument}`);
  }
  return options;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const result = await buildWebsite(parseArguments(process.argv.slice(2)));
    console.log(`Built ${result.final ? 'final' : 'preview'} Media Catalog site: ${result.downloads}/2 public downloads, ${result.files} files in ${result.output}`);
  } catch (error) {
    console.error(`Website build failed: ${error instanceof SyntaxError ? 'Invalid manifest JSON.' : error.message}`);
    process.exitCode = 1;
  }
}
