// SVG master -> browser-rendered PNG/ICO + native vectors. No external artwork/font needed.
import { readFile, writeFile, mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const master = await readFile(path.join(root, 'static/brand-mark.svg'), 'utf8');
const recolour = (svg, colours) => svg.replace(/fill="([^"]+)"/g, (_, colour) => `fill="${colours[colour] ?? colour}"`);
const mono = recolour(master, Object.fromEntries(['#152C46', '#FF6248', '#75833F', '#174D3A'].map(colour => [colour, 'currentColor'])));
// The dark palette preserves all four media while keeping the lower shapes legible.
const dark = recolour(master, {'#152C46': '#FFF7EF', '#FF6248': '#FF7D66', '#75833F': '#B2BF70', '#174D3A': '#83B59A'});
await writeFile(path.join(root, 'static/brand-mark-mono.svg'), mono);
await writeFile(path.join(root, 'static/brand-mark-dark.svg'), dark);
const res = path.join(root, 'android/app/src/main/res');
const paths = svg => [...svg.matchAll(/<path\b([^>]+)\/>/g)].map(([, attributes]) => {
 const attr = name => attributes.match(new RegExp(`\\b${name}="([^"]+)"`))?.[1];
 return {fill: attr('fill'), d: attr('d'), fillRule: attr('fill-rule') ?? 'nonzero'};
});
const masterPaths = paths(master);
if (masterPaths.length !== 4 || masterPaths.some(p => !p.fill || !p.d)) throw new Error('Four Stories requires four filled SVG paths.');
// A centred 256-unit master in 512 units keeps the outer book corner inside
// Android's central 66dp safe circle on the 108dp adaptive-icon canvas.
const vector = (svg, monochrome = false) => `<?xml version="1.0" encoding="utf-8"?>\n<vector xmlns:android="http://schemas.android.com/apk/res/android" android:width="108dp" android:height="108dp" android:viewportWidth="512" android:viewportHeight="512">\n<group android:translateX="128" android:translateY="128">\n${paths(svg).map(p => `<path android:fillColor="${monochrome ? '#FFFFFF' : p.fill}" android:fillType="${p.fillRule === 'evenodd' ? 'evenOdd' : 'nonZero'}" android:pathData="${p.d}"/>`).join('\n')}\n</group>\n</vector>\n`;
await writeFile(path.join(res,'drawable-v24/ic_launcher_foreground.xml'),vector(master));
await writeFile(path.join(res,'drawable/ic_launcher_monochrome.xml'),vector(mono,true));
for (const name of ['ic_launcher', 'ic_launcher_round']) {
  await writeFile(path.join(res,`mipmap-anydpi-v26/${name}.xml`),`<?xml version="1.0" encoding="utf-8"?>\n<adaptive-icon xmlns:android="http://schemas.android.com/apk/res/android">\n<background android:drawable="@color/ic_launcher_background"/>\n<foreground android:drawable="@drawable/ic_launcher_foreground"/>\n<monochrome android:drawable="@drawable/ic_launcher_monochrome"/>\n</adaptive-icon>\n`);
}
await writeFile(path.join(res,'values/ic_launcher_background.xml'),'<?xml version="1.0" encoding="utf-8"?>\n<resources><color name="ic_launcher_background">#FFF7EF</color></resources>\n');
const wordmarkFor = svg => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 840 256" role="img" aria-label="Media Catalog">${svg.replace(/^[\s\S]*?<desc[^>]*>[\s\S]*?<\/desc>/,'').replace(/<\/svg>\s*$/,'')}<text x="290" y="151" font-family="Arial, sans-serif" font-size="76" font-weight="700" letter-spacing="-3" fill="#152C46">Media Catalog</text></svg>\n`;
const wordmark = wordmarkFor(master);
await writeFile(path.join(root,'static/brand-wordmark.svg'),wordmark);
await writeFile(path.join(root,'static/brand-wordmark-dark.svg'),recolour(wordmarkFor(dark), {'#152C46': '#FFF7EF'}));
await writeFile(path.join(root,'static/brand-wordmark-mono.svg'),recolour(wordmarkFor(mono), {'#152C46': 'currentColor'}));
const browser = await chromium.launch({headless:true,args:['--disable-gpu'],...(process.env.CHROME_PATH ? {executablePath:process.env.CHROME_PATH}:{})});
try {
 const page = await browser.newPage();
 const png = async (size,round=false) => {
  await page.setViewportSize({width:size,height:size});
  await page.setContent(`<style>html,body{margin:0;background:transparent}.icon{width:${size}px;height:${size}px;display:grid;place-items:center;background:#fff7ef;${round?'border-radius:50%;overflow:hidden':''}}svg{width:80%;height:80%}</style><div class="icon">${master}</div>`);
  return page.screenshot({omitBackground:true});
 };
 const favicon = await png(32);
 await writeFile(path.join(root,'static/favicon.png'),favicon);
 // ICO embeds standard PNG frame, supported by modern browsers and Windows.
 const header = Buffer.alloc(22);header.writeUInt16LE(1,2);header.writeUInt16LE(1,4);header[6]=32;header[7]=32;header.writeUInt16LE(1,10);header.writeUInt16LE(32,12);header.writeUInt32LE(favicon.length,14);header.writeUInt32LE(22,18);
 await writeFile(path.join(root,'static/favicon.ico'),Buffer.concat([header,favicon]));
 for (const [density,size] of [['mdpi',48],['hdpi',72],['xhdpi',96],['xxhdpi',144],['xxxhdpi',192]]) {
  await writeFile(path.join(res,`mipmap-${density}/ic_launcher.png`),await png(size));
  await writeFile(path.join(res,`mipmap-${density}/ic_launcher_round.png`),await png(size,true));
  // Adaptive vectors are authoritative; remove generated default Capacitor foreground rasters.
  await rm(path.join(res,`mipmap-${density}/ic_launcher_foreground.png`),{force:true});
 }
 // Replace all legacy Capacitor splash art with the mark; sizing follows each original canvas.
 const dimensions={'drawable':[480,800],'drawable-port-mdpi':[320,480],'drawable-port-hdpi':[480,800],'drawable-port-xhdpi':[720,1280],'drawable-port-xxhdpi':[960,1600],'drawable-port-xxxhdpi':[1280,1920],'drawable-land-mdpi':[480,320],'drawable-land-hdpi':[800,480],'drawable-land-xhdpi':[1280,720],'drawable-land-xxhdpi':[1600,960],'drawable-land-xxxhdpi':[1920,1280]};
 for(const [folder,[width,height]] of Object.entries(dimensions)) {
  await page.setViewportSize({width,height});
  await page.setContent(`<style>body{margin:0;background:#fff7ef;display:grid;place-items:center;height:100vh}svg{width:${Math.round(Math.min(width,height)*.28)}px}</style>${master}`);
  await page.screenshot({path:path.join(res,folder,'splash.png')});
 }
 await mkdir(path.join(root,'artifacts/brand'),{recursive:true});
 await page.setViewportSize({width:1120,height:730});
 await page.setContent(`<style>body{font-family:Arial;background:#fff7ef;color:#152c46;padding:32px;margin:0}h1{font-size:30px;letter-spacing:-1px}.row{display:flex;align-items:center;gap:36px;margin:34px 0}.tile{display:grid;place-items:center;background:white;border-radius:20px;padding:18px}.dark{background:#152c46;color:#fff7ef}.sizes{display:flex;align-items:center;gap:30px}small{display:block;text-align:center;margin-top:12px;font-size:13px}svg{display:block}p{font-size:16px}</style><h1>Media Catalog · Four Stories</h1><div class="row"><div class="tile">${wordmark.replace('<svg ','<svg width="720" ')}</div></div><div class="sizes">${[16,24,32,48,96].map(size=>`<div>${master.replace('<svg ',`<svg width="${size}" height="${size}" `)}<small>${size}px</small></div>`).join('')}<div class="tile dark">${mono.replace('<svg ','<svg width="96" ')}<small>Monochrome · dark</small></div><div class="tile dark">${dark.replace('<svg ','<svg width="96" ')}<small>Four colours · dark</small></div></div><p>Books · video · music · games. Four media, one collection.</p><p>Flat editable paths · navy / coral / olive / forest · transparent symbol cut-outs</p>`);
 await page.screenshot({path:path.join(root,'artifacts/brand/identity-sizes.png')});
} finally {
 // Some Windows Playwright transports keep the close handshake alive after
 // their browser has already exited. Bound teardown of this owned renderer.
 await Promise.race([browser.close(), new Promise(resolve => setTimeout(resolve, 5000))]);
}
console.log('Four Stories SVG, favicon, launcher, splash and size proof generated.');
process.exit(0);
