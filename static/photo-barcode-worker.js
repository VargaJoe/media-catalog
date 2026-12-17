/* Local barcode decoder. Pixels stay in this worker, never a remote service. */
importScripts(new URL('photo-ocr/zxing-reader.js', self.location.href).href);
self.onmessage = async event => {
    try {
        ZXingWASM.prepareZXingModule({overrides:{locateFile:()=>new URL('photo-ocr/zxing_reader.wasm', self.location.href).href}});
        const results = await ZXingWASM.readBarcodes(event.data, {formats:['EAN-13','Code128'], tryHarder:true, tryRotate:true, tryInvert:true});
        self.postMessage({barcodes:results.filter(result=>result.isValid).map(result=>({raw_value:result.text,format:result.format.replace(/[-_]/g,'').toUpperCase()==='EAN13'?'EAN_13':'CODE_128'}))});
    } catch (_) { self.postMessage({error:'recognition_failed'}); }
};
