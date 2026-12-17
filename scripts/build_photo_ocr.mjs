// Reproducible, same-origin browser recognition assets from the pinned lockfile.
import {cp, mkdir, readFile, readdir, rm, writeFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {gunzipSync} from 'node:zlib';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
import { distributionTerms } from './distribution.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const output = path.join(root, 'static/photo-ocr');
await mkdir(path.join(output, 'core'), {recursive:true});
await mkdir(path.join(output, 'lang'), {recursive:true});
await writeFile(path.join(root, 'static/terms.txt'), await distributionTerms());
const manifest = {packages:{}, files:{}};
async function notice(source, destination) {
    const bytes = await readFile(path.join(root, 'docs/licenses', source));
    await writeFile(path.join(output, destination), bytes);
    manifest.files[destination] = {bytes:bytes.length, sha256:createHash('sha256').update(bytes).digest('hex')};
}
async function copy(packageName, source, destination, decompress = false) {
    const packageDir = path.join(root, 'node_modules', packageName);
    const metadata = JSON.parse(await readFile(path.join(packageDir, 'package.json'), 'utf8'));
    manifest.packages[packageName] = metadata.version;
    const target = path.join(output, destination);
    if (decompress) await writeFile(target, gunzipSync(await readFile(path.join(packageDir, source))));
    else await cp(path.join(packageDir, source), target);
    const bytes = await readFile(target);
    manifest.files[destination] = {bytes:bytes.length, sha256:createHash('sha256').update(bytes).digest('hex')};
}
await copy('tesseract.js', 'dist/tesseract.min.js', 'tesseract.min.js');
await copy('tesseract.js', 'dist/worker.min.js', 'worker.min.js');
await copy('tesseract.js', 'LICENSE.md', 'TESSERACT-LICENSE.md');
await copy('tesseract.js', 'dist/tesseract.min.js.LICENSE.txt', 'TESSERACT-BUNDLE-LICENSE.txt');
await copy('tesseract.js', 'dist/worker.min.js.LICENSE.txt', 'TESSERACT-WORKER-LICENSE.txt');
for (const file of await readdir(path.join(root, 'node_modules/tesseract.js-core'))) {
    if (file.endsWith('.wasm.js')) await copy('tesseract.js-core', file, 'core/' + file);
}
await copy('tesseract.js-core', 'LICENSE', 'TESSERACT-CORE-LICENSE');
// Android strips/decompresses .gz asset names. Use identical raw models on
// every platform, with gzip:false in the loader.
for (const language of ['hun','eng']) {
    await copy('@tesseract.js-data/'+language, `4.0.0_best_int/${language}.traineddata.gz`, `lang/${language}.traineddata`, true);
    // Remove only the two known obsolete generated files, never a directory.
    await rm(path.join(output,'lang',language+'.traineddata.gz'),{force:true});
}
await copy('zxing-wasm', 'dist/iife/reader/index.js', 'zxing-reader.js');
await copy('zxing-wasm', 'dist/reader/zxing_reader.wasm', 'zxing_reader.wasm');
await copy('zxing-wasm', 'LICENSE', 'ZXING-LICENSE');
for (const file of ['ZXING-CPP-LICENSE','ZXING-WASM-CPP-LICENSE','TESSDATA-LICENSE','PHOTO-THIRD-PARTY-NOTICES.md']) await notice(file,file);
await writeFile(path.join(output, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
console.log(`Built browser OCR/barcode assets: ${Object.keys(manifest.files).length} files, ${Object.values(manifest.files).reduce((sum,file)=>sum+file.bytes,0)} bytes; no runtime CDN`);
