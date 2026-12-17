import { cp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import './build_photo_ocr.mjs';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const platform = process.argv[2];
const version = (await readFile(path.join(root, 'VERSION'), 'ascii')).trim();
if (!['android', 'windows'].includes(platform)) throw new Error('Expected android or windows');
const output = path.join(root, platform === 'android' ? 'mobile/www' : 'build/client-windows');
// output is selected exclusively from the two fixed in-workspace paths above.
await rm(output, { recursive: true, force: true });
await mkdir(path.join(output, 'static'), { recursive: true });
await cp(path.join(root, 'static/terms.txt'), path.join(output, 'static/terms.txt'));
for (const entry of await readdir(path.join(root, 'static'), { withFileTypes: true })) {
  if (entry.isFile() && /\.(js|css|svg|png|ico|woff2)$/.test(entry.name)) {
    await cp(path.join(root, 'static', entry.name), path.join(output, 'static', entry.name));
  }
}
await cp(path.join(root, 'static/layouts'), path.join(output, 'layouts'), { recursive: true });
await cp(path.join(root, 'static/photo-ocr'), path.join(output, 'static/photo-ocr'), { recursive: true });
let html = await readFile(path.join(root, 'static/index.html'), 'utf8');
// Native assets must render without a network request (system font fallback).
html = html.replace(/^.*<link[^>]+(?:fonts\.googleapis\.com|fonts\.gstatic\.com)[^>]*>.*\r?\n/gm, '');
if (!html.includes('/static/client-config.js')) {
  html = html.replace('<head>', '<head>\n    <script src="/static/client-config.js"></script>');
}
await writeFile(path.join(output, 'index.html'), html);
await writeFile(path.join(output, 'VERSION'), version + '\n');
await writeFile(path.join(output, 'static/client-config.js'),
  `window.MEDIA_CATALOG_CLIENT = Object.freeze(${JSON.stringify({ native: true, platform, version })});\n`);
for (const asset of ['catalog-client.js', 'connection-ui.js']) {
  await readFile(path.join(output, 'static', asset));
}
console.log(`Built ${platform} local UI: ${path.relative(root, output)}`);
