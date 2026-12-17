const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');

test('cancel during decoding explicitly releases a late bitmap and permits a fresh attempt', async () => {
    let decode, closed = 0;
    const browser = {};
    const context = {window:browser, URL, DOMException, setTimeout, clearTimeout,
        document:{currentScript:{src:'https://catalog.test/static/photo-recognition.js'}},
        createImageBitmap:()=>new Promise(resolve=>{decode=resolve;})};
    vm.runInNewContext(fs.readFileSync('static/photo-recognition.js','utf8'), context);
    const signal = new AbortController();
    const job = browser.BrowserBookRecognition.recognize({type:'image/jpeg',size:10},{signal:signal.signal});
    signal.abort();
    await assert.rejects(job, {name:'AbortError'});
    decode({width:4000,height:4000,close:()=>closed++});
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(closed, 1);
    context.createImageBitmap = async()=>{throw Error('decode failed');};
    await assert.rejects(browser.BrowserBookRecognition.recognize({type:'image/jpeg',size:10}), {code:'recognition_failed'});
});
