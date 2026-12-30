const run = require('./vmcs.e2e.cjs');
const assert = require('node:assert/strict');
const {readFolder,pulsarNext,folio} = require('../scripts/build_skins.cjs');
const archive = require('../static/skin-archive.js');

async function scenario({page,url,fixtureToken,login,go,layout,upload,download,capture}) {
    const samples = [
        ['movie','Távoli partok','Völgyi Juli','Kalandfilm','Blu-ray',{runtime:118}],
        ['comic','Holdjárók','Fenyő Lilla','Képregény','Füzet',{issue_no:'1'}],
        ['music','Hajnali fény','Páravonal','Elektronikus','Hanglemez',{track_count:3}],
        ['board_game','A folyó városai','Hegyi Dénes','Stratégia','Dobozos',{min_players:2,max_players:5}],
        ['book','A szél térképe','Kőris Júlia','Kalandregény','Keménytáblás',{pages:312}],
        ['game','Csillagösvény','Keringő Stúdió','Stratégia','Digitális',{platform:'PC'}]
    ];
    async function write(path,method,payload) {
        const headers = {Authorization:'Bearer '+fixtureToken};
        const file = payload instanceof FormData;
        if (!file) headers['Content-Type'] = 'application/json';
        const response = await fetch(url+'api/items'+path,{method,headers,body:file ? payload : JSON.stringify(payload)});
        assert.ok(response.ok,path+' '+response.status);
        return response.json();
    }
    const batches = [];
    page.on('request',req=>{ if (req.url().includes('/item-summaries?')) batches.push(req.url()); });
    page.on('pageerror',error=>console.error(error.message));
    page.setDefaultTimeout(7500);
    for (const [i,[media_type,title,authors,genre,format,meta]] of samples.entries()) {
        const record = await write('','POST',{media_type,title,authors,genre,format,publication_year:2024,language:'magyar',
            rating:7+i%3,location:'Felső polc',tags:'Kedvencek',plot:'A társak új állomást építenek a távoli csillag körül.',
            ...(['book','comic'].includes(media_type) ? meta : {})});
        if (!['book','comic'].includes(media_type)) await write('/'+record.id+'/metadata','PUT',meta);
        const png = await page.evaluate(({title,authors,i})=>{
            const canvas = document.createElement('canvas');
            canvas.width = 480; canvas.height = 680;
            const ctx = canvas.getContext('2d');
            ctx.fillStyle = ['#114469','#51335b','#9c3e33','#17544d','#204059','#282155'][i];
            ctx.fillRect(0,0,480,680);
            ctx.fillStyle = '#fff';
            ctx.font = '20px sans-serif'; ctx.fillText('POLC   /   MINTA  0'+(i+1),32,56);
            ctx.font = 'bold 53px Georgia'; ctx.fillText(title,32,144,412);
            ctx.font = '22px sans-serif'; ctx.fillText(authors.toUpperCase(),32,632);
            ctx.strokeStyle = ctx.fillStyle = ['#a2e3cd','#ffb79b','#fcd995','#d5dd86','#e2b971','#82dedf'][i];
            ctx.lineWidth = 2.4;
            for (let j=0;j<15;j++) {
                ctx.beginPath(); ctx.ellipse(240,410,160,35+i*10,j*.18+i,0,Math.PI*2); ctx.stroke();
            }
            ctx.beginPath(); ctx.arc(240,410,20,0,Math.PI*2); ctx.fill();
            return canvas.toDataURL().split(',')[1];
        },{title,authors,i});
        const data = new FormData();
        data.append('cover',new Blob([Buffer.from(png,'base64')],{type:'image/png'}),'sample.png');
        await write('/'+record.id+'/covers','POST',data);
    }
    const bytes = archive.write(readFolder(pulsarNext));
    const active = id=>page.waitForFunction(value=>document.body.dataset.skin===value,id);
    await login();
    await page.waitForSelector('#books-list .book-card');
    await go('settings');
    const thumbnail = page.locator('#skin-thumbnail');
    const colors = () => thumbnail.evaluate(svg => [
        getComputedStyle(svg).backgroundColor,
        ...Array.from(svg.children, rect=>getComputedStyle(rect).fill)
    ]);
    await page.setViewportSize({width:320,height:800});
    for (const [id,count] of [['comfortable-v1',3],['detailed-v1',2],['dense-v1',3]]) {
        await layout.selectOption(id);
        await active(id);
        assert.equal(await thumbnail.locator('rect[stroke]').count(),count);
        assert.ok(await thumbnail.evaluate(el=>el.clientWidth>=80 && document.documentElement.scrollWidth<=innerWidth));
    }
    await page.emulateMedia({colorScheme:'dark'});
    assert.ok((await colors()).includes('rgb(140, 213, 175)'));
    await page.selectOption('#appearance-selector','light');
    assert.ok((await colors()).includes('rgb(23, 77, 58)'));
    await page.emulateMedia({colorScheme:'light'});
    await page.selectOption('#appearance-selector','system');
    await page.setViewportSize({width:432,height:900});
    await layout.selectOption('timeline-v1');
    await active('timeline-v1');
    await page.waitForFunction(()=>document.getElementById('layout-stylesheet').sheet?.href.includes('timeline-v1'));
    await layout.focus();
    const spacing = await layout.evaluate(el=>{
        const label = document.querySelector('label[for=layout-selector]');
        return [label.offsetHeight, document.getElementById('skin-author').getBoundingClientRect().top - el.getBoundingClientRect().bottom];
    });
    assert.ok(spacing[0] > 10 && spacing[1] >= 10, 'The mobile label and focus outline must clear the author line');
    assert.equal(await layout.locator('option:checked').innerText(),'Alkony');
    const sunset = await colors();
    for (const color of ['rgb(58, 58, 58)','rgb(26, 54, 93)','rgb(245, 158, 11)','rgb(255, 255, 255)']) {
        assert.ok(sunset.includes(color), 'Alkony thumbnail missing '+color);
    }
    await capture('alkony-mobile');
    await upload(bytes);
    await page.locator('#skin-try .flow-card').first().waitFor();
    for (const width of [320,432,844]) {
        await page.setViewportSize({width,height:width===844?390:900});
        await page.waitForFunction(()=>document.querySelector('#skin-try .flow-cover')?.offsetWidth>0);
        const dimensions = await page.locator('#skin-try .flow-frame').evaluate(frame=>({
            overflow:frame.scrollHeight-frame.clientHeight,
            horizontal:document.documentElement.scrollWidth-innerWidth,
            actionsFirst:document.getElementById('skin-apply').getBoundingClientRect().bottom < frame.getBoundingClientRect().top
        }));
        assert.ok(dimensions.overflow<=1 && dimensions.horizontal<=1 && dimensions.actionsFirst, JSON.stringify(dimensions));
        if (width===432) {
            await page.locator('#skin-review').evaluate(el=>el.scrollIntoView({block:'start'}));
            await capture('mobile-install');
        }
    }
    await page.click('#skin-cancel');
    await layout.selectOption('dense-v1');
    await active('dense-v1');
    await page.setViewportSize({width:1440,height:900});
    await upload(bytes);
    await page.locator('#skin-try .flow-card').first().waitFor();
    assert.equal(await page.locator('#skin-try .flow-card').count(),6);
    await page.selectOption('#skin-try [data-width]','1440');
    await page.check('#skin-try [data-sparse]');
    await page.uncheck('#skin-try [data-sparse]');
    await page.locator('#skin-try .flow-card').first().click();
    await page.click('#skin-try [data-next]');
    await page.click('#skin-try [data-close]');
    // Closing the detail panel expands the grid before its ResizeObserver updates the columns.
    await page.waitForFunction(()=>getComputedStyle(document.querySelector('#skin-try .flow-grid'))
        .gridTemplateColumns.split(' ').length === 3);
    const geometry = el=>[el.clientWidth,el.children[0].offsetWidth,el.querySelector('.flow-cover').offsetWidth];
    const preview = await page.locator('#skin-try .flow-grid').evaluate(geometry);
    await capture('preview');
    assert.equal(batches.length,0);
    await page.click('#skin-cancel');
    assert.equal(await layout.inputValue(),'dense-v1');
    await upload(bytes);
    await page.click('#skin-apply');
    await active('vmcs-pulsar-next');
    assert.ok((await colors()).includes('rgb(100, 245, 223)'));
    assert.ok(await thumbnail.evaluate(el=>getComputedStyle(el).backgroundImage.includes('data:image/png')));
    assert.equal(await thumbnail.locator('rect[stroke]').count(),4);
    assert.deepEqual(await download(),Buffer.from(bytes));
    await go('library');
    const card = page.locator('#books-list .flow-card').first();
    await page.locator('#books-list [data-fact]').filter({hasText:'PC'}).first().waitFor();
    const actual = await page.locator('#books-list [data-fact]').allTextContents();
    assert.deepEqual(actual.sort(),['PC','312 oldal','2–5 játékos','3 szám','1. szám','118 perc'].sort());
    await page.waitForLoadState('networkidle');
    assert.ok(await page.locator('.library-content').evaluate(el=>getComputedStyle(el).backgroundImage.includes('data:image/png')));
    const grid = page.locator('#books-list .flow-grid');
    assert.equal(await grid.evaluate(el=>getComputedStyle(el).gridTemplateColumns.split(' ').length),3);
    const live = await grid.evaluate(geometry);
    assert.ok(live.every((v,i)=>Math.abs(v-preview[i]) <= 1),JSON.stringify({live,preview}));
    await capture('pulsar');
    assert.equal(batches.length,1);
    const check = async()=>assert.deepEqual(await page.evaluate(()=>[document.documentElement,
        ...document.querySelectorAll('.library-content,.library-detail-panel,.detail-panel-scroll,.flow-card,.sheet-scroll,.sheet-tabs')]
        .filter(node=>node.clientWidth && node.scrollWidth>node.clientWidth+1).map(node=>node.className)),[]);
    for (const width of [1440,1280,1024,768,390,320,1920]) {
        await page.setViewportSize({width,height:900});
        await check();
        if (width===390) await capture('phone');
        if (width===390) {
            await page.click('#catalog-menu-toggle');
            await page.waitForSelector('#catalog-menu [aria-current=page]');
            const ratio = await page.locator('#catalog-menu [aria-current=page]').evaluate(el=>{
                const luminance = value => {
                    const [r,g,b] = value.match(/\d+/g).slice(0,3).map(n=>n/255)
                        .map(n=>n<=.04045 ? n/12.92 : ((n+.055)/1.055)**2.4);
                    return r*.2126+g*.7152+b*.0722;
                };
                const style = getComputedStyle(el);
                const pair = [style.color,style.backgroundColor].map(luminance);
                return (Math.max(...pair)+.05)/(Math.min(...pair)+.05);
            });
            assert.ok(ratio>=4.5,'Selected menu item contrast: '+ratio);
            await capture('pulsar-menu');
            await page.click('#catalog-menu-close');
        }
        await card.click();
        await page.waitForSelector('.library-detail-panel.open .flow-facts');
        await check();
        if (width===1440) await capture('quick');
        await page.click('.sheet-open');
        await page.waitForSelector('.item-sheet');
        await check();
        if (width===1440) await capture('sheet');
        await page.click('[data-sheet-close]');
        await page.keyboard.press('Escape');
        await page.waitForSelector('.library-detail-panel.open',{state:'hidden'});
    }
    assert.equal(batches.length,1);
    await page.setViewportSize({width:1440,height:900});
    await go('settings');
    const rating = page.locator('#skin-personal [data-control="rating.visible"]');
    await rating.uncheck();
    await page.click('#skin-personal [data-undo]');
    assert.equal(await rating.isChecked(),true);
    await rating.uncheck();
    await page.fill('#skin-personal [data-control="cover.width"]','148');
    await page.click('#skin-personal [data-save]');
    await page.waitForFunction(()=>document.querySelector('#skin-status').textContent.includes('mentve'));
    await page.reload();
    await active('vmcs-pulsar-next');
    await go('library');
    await card.waitFor();
    assert.equal(await page.locator('#books-list .flow-score').count(),0);
    assert.equal(await card.locator('.flow-cover').evaluate(el=>el.offsetWidth),148);
    await go('settings');
    await upload(archive.write(readFolder(folio)));
    await page.click('#skin-apply');
    await active('vmcs-folio');
    assert.equal(await thumbnail.locator('rect[stroke]').count(),3);
    assert.equal(await thumbnail.evaluate(el=>getComputedStyle(el).backgroundImage),'none');
    await go('library');
    await card.waitFor();
    await page.waitForLoadState('networkidle');
    await capture('folio');
    await check();
    await go('settings');
    await layout.selectOption('comfortable-v1');
    await active('comfortable-v1');
    await layout.selectOption('vmcs-pulsar-next');
    await active('vmcs-pulsar-next');
    assert.equal(await rating.isChecked(),false);
    assert.deepEqual(await download(),Buffer.from(bytes));
    const group = page.locator('[data-group=tonight]');
    await group.locator('summary').click();
    await group.locator('input[value=tags]').uncheck();
    await page.waitForFunction(()=>layoutManager.library.quick('vmcs-pulsar-next')?.fields.includes('tags') === false);
    await upload(bytes);
    await page.click('#skin-apply');
    await page.waitForSelector('#skin-review',{state:'hidden'});
    assert.equal(await rating.isChecked(),false);
    assert.equal(await group.locator('input[value=tags]').isChecked(),false);
    const before = batches.length;
    await page.route(/\/api\/items$/,async route=>{
        const response = await route.fetch();
        const headers = response.headers();
        delete headers['x-catalog-features'];
        await route.fulfill({response,headers});
    });
    await go('library');
    await card.waitFor();
    await page.waitForLoadState('networkidle');
    assert.equal(batches.length,before);
    assert.ok((await page.locator('#books-list [data-fact]').allTextContents()).includes('Digitális'));
    await go('settings');
    page.once('dialog',dialog=>dialog.accept());
    await page.click('#skin-remove');
    await active('dense-v1');
    assert.equal(await page.evaluate(()=>layoutManager.library.selected),'');
    console.log('PASS VMCS v2 • both packages, six types, seven widths, single batch, sheets, preferences and round trip');
}
run(scenario).catch(error=>{console.error(error);process.exitCode=1;});
