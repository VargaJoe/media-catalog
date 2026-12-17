/* Browser OCR/barcodes, using only bundled same-origin engines and models. */
(function(root) {
    'use strict';
    const source = new URL(document.currentScript.src);
    let running = false;
    const error = code => Object.assign(new Error(code), {code});

    async function recognize(file, {signal,onProgress=()=>{}} = {}) {
        if (running) throw error('photo_busy');
        if (!file || !['image/jpeg','image/png','image/webp'].includes(file.type) || !file.size || file.size>5*1024*1024) throw error('invalid_image');
        if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
        running = true;
        let ocr, barcode, bitmap, abortReject;
        let cancelled = false;
        const stop = ()=>{
            barcode?.terminate();
            if (ocr) { const closing=ocr; closing.postMessage({cancel:true}); setTimeout(()=>closing.terminate(),500); ocr=null; }
        };
        const abort = ()=>{cancelled=true; stop(); abortReject(new DOMException('Aborted', 'AbortError'));};
        const abortPromise = new Promise((_,reject)=>{abortReject=reject;});
        const timer = setTimeout(()=>{cancelled=true; stop(); abortReject(error('recognition_timeout'));}, 60000);
        signal?.addEventListener('abort', abort, {once:true});
        const assertActive = ()=>{if (cancelled || signal?.aborted) { stop(); throw new DOMException('Aborted','AbortError'); }};
        try {
            return await Promise.race([abortPromise, (async()=>{
                onProgress('A fotó előkészítése…');
                bitmap = await createImageBitmap(file);
                // Cancellation can settle the outer race before decoding ends.
                // Release late pixels here, rather than waiting for browser GC.
                if (cancelled || signal?.aborted) { bitmap.close(); bitmap=null; }
                assertActive();
                if (!bitmap.width || !bitmap.height || bitmap.width*bitmap.height>20000000) throw error('image_too_large');
                const scale = Math.min(4, 1800/Math.max(bitmap.width,bitmap.height));
                const canvas = document.createElement('canvas');
                canvas.width=Math.round(bitmap.width*scale); canvas.height=Math.round(bitmap.height*scale);
                const context = canvas.getContext('2d');
                context.fillStyle='#fff'; context.fillRect(0,0,canvas.width,canvas.height);
                context.drawImage(bitmap,0,0,canvas.width,canvas.height);
                bitmap.close(); bitmap=null;
                const image = await new Promise(resolve=>canvas.toBlob(resolve,'image/png'));
                canvas.width=canvas.height=0;
                assertActive();
                if (!image) throw error('invalid_image');
                barcode = new Worker(new URL('photo-barcode-worker.js',source));
                const barcodeResult = new Promise(resolve=>{
                    barcode.onmessage=event=>resolve(event.data.barcodes || []);
                    barcode.onerror=()=>resolve([]);
                    barcode.postMessage(image);
                });
                onProgress('A helyi magyar és angol felismerő betöltése…');
                ocr = new Worker(new URL('photo-ocr-worker.js',source));
                const textResult=await new Promise((resolve,reject)=>{
                    ocr.onmessage=event=>{
                        if (cancelled) return;
                        if (event.data.progress!==undefined) onProgress(`Szöveg és ISBN felismerése… ${event.data.progress}%`);
                        else if (event.data.error) reject(error(event.data.error));
                        else resolve(event.data);
                    };
                    ocr.onerror=()=>reject(error('recognition_unavailable'));
                    ocr.postMessage({image});
                });
                assertActive();
                return {engine:'tesseract7-hun-eng+zxing3.1.5-local',...textResult,barcodes:await barcodeResult};
            })()]);
        } catch (failure) {
            if (failure.name==='AbortError' || failure.code) throw failure;
            throw error('recognition_failed');
        } finally {
            clearTimeout(timer); signal?.removeEventListener('abort',abort);
            cancelled=true; stop(); bitmap?.close(); running=false;
        }
    }
    root.BrowserBookRecognition = Object.freeze({recognize});
})(window);
