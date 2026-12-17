/* Isolated OCR owner: cancellation also terminates the engine's child worker. */
const NativeWorker = self.Worker;
const children = new Set();
self.Worker = class extends NativeWorker {
    constructor(...args) { super(...args); children.add(this); }
};
importScripts(new URL('photo-ocr/tesseract.min.js',self.location.href).href);
let cancelled=false;
const finish = ()=>{for (const child of children) child.terminate(); children.clear(); self.close();};
self.onmessage = async event => {
    if (event.data.cancel) { cancelled=true; finish(); return; }
    const assets=new URL('photo-ocr/',self.location.href).href;
    try {
        const worker=await Tesseract.createWorker(['hun','eng'],1,{workerPath:assets+'worker.min.js',corePath:assets+'core',langPath:assets+'lang',gzip:false,workerBlobURL:false,cacheMethod:'none',logger:message=>{
            if (!cancelled && message.status==='recognizing text') self.postMessage({progress:Math.round(message.progress*100)});
        }});
        if (cancelled) return;
        await worker.setParameters({tessedit_pageseg_mode:Tesseract.PSM.AUTO});
        const result=await worker.recognize(new Uint8Array(await event.data.image.arrayBuffer()),{rotateAuto:true},{blocks:true,text:true});
        if (!cancelled) {
            const lines=(result.data.blocks||[]).flatMap(block=>block.paragraphs||[]).flatMap(paragraph=>paragraph.lines||[]).map(line=>({text:line.text,bounds:{height:line.bbox.y1-line.bbox.y0,top:line.bbox.y0,left:line.bbox.x0}}));
            self.postMessage({text:result.data.text.slice(0,20000),lines});
        }
    } catch (_) { if (!cancelled) self.postMessage({error:'recognition_failed'}); }
    finally { finish(); }
};
