// Real ZIP import/export against a disposable authenticated catalog.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { chromium } = require('playwright');
const { example, readFolder } = require('../scripts/build_skins.cjs');
const archive = require('../static/skin-archive.js');
const format = require('../static/skin-format.js');
const presets = require('../static/skin-presets.js');
const root = path.resolve(__dirname,'..');
const pause = ms => new Promise(resolve=>setTimeout(resolve,ms));

async function run(scenario) {
    let server, browser;
    try {
        const password = process.env.VMCS_PREVIEW_PASSWORD || 'e2e-test-password';
        let url, fixtureToken;
        if (scenario && process.env.VMCS_PREVIEW_PASSWORD) throw new Error("Requires a disposable fixture");
        if (process.env.VMCS_PREVIEW_PASSWORD) {
            url = 'http://127.0.0.1:18763/';
            assert.equal((await (await fetch(url+'api/server-info')).json()).server_name,'Polc – helyi mintakatalógus');
        } else {
            server = spawn(process.env.MEDIA_CATALOG_TEST_PYTHON || path.join(root,'.venv/Scripts/python.exe'),
                ['-u',path.join(__dirname,'serve_remote_fixture.py')],{cwd:root,stdio:['ignore','pipe','inherit']});
            const port = await new Promise((resolve,reject) => {
                const timer = setTimeout(()=>reject(new Error('Fixture startup timed out')),120000);
                server.once('error',reject);
                server.once('exit',code=>{clearTimeout(timer);reject(new Error('Fixture exited '+code));});
                server.stdout.on('data',data=>{
                    const match = String(data).match(/FIXTURE_PORT=(\d+)/);
                    if (match) {clearTimeout(timer);resolve(match[1]);}
                });
            });
            url = 'http://127.0.0.1:'+port+'/';
            for (let n=0;n<150;n++) {
                try {if ((await fetch(url+'api/server-info')).ok) break;} catch {}
                await pause(200);
            }
            const login = await fetch(url+'api/auth/login',{method:'POST',headers:{'Content-Type':'application/json'},
                body:JSON.stringify({password,client:'native'})});
            const {token} = await login.json();
            fixtureToken = token;
            if (!scenario) {
                const create = await fetch(url+'api/items',{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+token},
                    body:JSON.stringify({title:'Mintajáték',media_type:'game',rating:8,notes:'Kaland',publisher:'Mintakiadó',publication_year:2024})});
                assert.ok(create.ok);
            }
        }
        browser = await chromium.launch({executablePath:process.env.CHROME_PATH,headless:true,ignoreDefaultArgs:['--hide-scrollbars']});
        const page = await browser.newPage({viewport:{width:1440,height:900}});
        const errors = [];
        page.on('pageerror',e=>errors.push(e.message));
        page.setDefaultTimeout(20000);
        const capture = async name => {
            const dir = process.env.VMCS_EVIDENCE;
            if (!dir) return;
            fs.mkdirSync(dir,{recursive:true});
            await page.screenshot({path:path.join(dir,name+'.png'),animations:'disabled'});
        };
        const login = async () => {
            await page.goto(url+'#library');
            await page.fill('#owner-password',password);
            await page.click('#connection-submit');
            await page.waitForFunction(()=>catalogClient.state==='ready');
        };
        const go = async name => {
            await page.click('#catalog-menu-toggle');
            await page.click('#catalog-drawer a[data-page='+name+']');
            if (name==='settings') await page.click('#settings-category-appearance');
        };
        const layout = page.locator('#layout-selector');
        const files = readFolder(example);
        const upload = async bytes => page.locator('#skin-file').setInputFiles({
            name:'sample.vmcs',mimeType:'application/octet-stream',buffer:Buffer.from(bytes)
        });
        const install = async () => {
            await page.click('#skin-apply');
            await page.locator('#skin-review').waitFor({state:'hidden'});
            assert.equal(await layout.inputValue(),'vmcs-amber');
        };
        const download = async () => {
            const event = page.waitForEvent('download');
            await page.click('#skin-export');
            const file = await event;
            return fs.readFileSync(await file.path());
        };
        if (scenario) {
            await scenario({page,url,fixtureToken,login,go,layout,upload,download,capture});
            assert.deepEqual(errors,[]);
            return;
        }
        await login();
        await go('settings');
        const fork = format.compile(await archive.read(await download()));
        assert.equal(fork.id,'vmcs-copy-dense-v1');
        await upload([1,2,3]);
        await page.locator('#skin-status:not(:empty)').waitFor();
        assert.equal(await layout.inputValue(),'dense-v1');
        await upload(archive.write(files));
        await page.locator('#skin-review').waitFor();
        await capture('import');
        await page.click('#skin-cancel');
        assert.equal(await layout.locator('option').count(),4);
        await upload(archive.write(files));
        await install();
        assert.equal(await layout.locator('option').count(),5);
        const group = page.locator('[data-group=impressions]');
        await group.locator('summary').click();
        await group.locator('input[value=tags]').uncheck();
        assert.deepEqual(await download(),Buffer.from(archive.write(files)));
        await go('library');
        const card = page.locator('.book-card').first();
        await card.click();
        await page.locator('.library-detail-panel.open').waitFor();
        assert.equal(await page.locator('.book-detail-fields h3').first().innerText(),'Benyomások');
        assert.equal(await card.locator('.book-info > :first-child').getAttribute('class'),'book-title');
        assert.equal(await card.evaluate(el=>getComputedStyle(el).borderRadius),'16px');
        assert.equal(await page.locator('body').getAttribute('data-sheet'),'rows');
        await page.waitForLoadState('networkidle');
        await capture('amber');
        await page.click('.sheet-open');
        await page.locator('.item-sheet').waitFor();
        await page.setViewportSize({width:390,height:844});
        await page.locator('.section-picker select').selectOption('links');
        await page.locator('#sheet-panel-links').waitFor();
        assert.ok(await page.locator('.sheet-scroll').evaluate(e=>e.clientWidth>=e.scrollWidth));
        await page.setViewportSize({width:1440,height:900});
        await page.click('[data-sheet-close]');
        await page.reload();
        await page.waitForFunction(()=>document.body.dataset.skin==='vmcs-amber');
        if (await page.locator('#owner-password').isVisible()) {
            await page.fill('#owner-password',password);
            await page.click('#connection-submit');
        }
        await page.waitForFunction(()=>catalogClient.state==='ready');
        await go('settings');
        assert.equal(await group.locator('input[value=tags]').isChecked(),false);
        const changed = new Map(files);
        const manifest = JSON.parse(new TextDecoder().decode(files.get('manifest.json')));
        changed.set('manifest.json',Buffer.from(JSON.stringify({...manifest,version:'1.1.0'})));
        await upload(archive.write(changed));
        await page.getByRole('button',{name:'Csere és használat'}).waitFor();
        await install();
        assert.equal(await layout.locator('option').count(),5);
        assert.equal(await group.locator('input[value=tags]').isChecked(),false);
        assert.match(await page.locator('#skin-author').innerText(),/1\.1\.0/);
        page.once('dialog',dialog=>dialog.accept());
        await page.click('#skin-remove');
        await page.waitForFunction(()=>document.body.dataset.skin==='dense-v1');
        assert.equal(await layout.locator('option').count(),4);
        for (const {manifest,details} of presets) {
            const id = manifest.id;
            await layout.selectOption(id);
            const bytes = await download();
            await upload(bytes);
            await page.locator('#skin-review').waitFor();
            await page.click('#skin-apply');
            await page.locator('#skin-review').waitFor({state:'hidden'});
            const copy = 'vmcs-copy-'+id;
            assert.equal(await layout.inputValue(),copy);
            assert.equal(await page.locator('body').getAttribute('data-layout'),id);
            assert.equal(await page.locator('body').getAttribute('data-sheet'),details.template);
            assert.deepEqual(await download(),bytes);
            page.once('dialog',dialog=>dialog.accept());
            await page.click('#skin-remove');
            await page.waitForFunction(()=>document.body.dataset.skin==='dense-v1');
            assert.equal(await layout.locator('option').count(),4);
        }
        assert.deepEqual(errors,[]);
        console.log('PASS VMCS import, preview, export, shelf, mobile details, persistence, replacement, removal and four stock forks');
    } finally {
        if (server) server.kill();
        await browser?.close();
    }
}
module.exports = run;
if (require.main === module) run().catch(error=>{console.error(error);process.exitCode=1;});
