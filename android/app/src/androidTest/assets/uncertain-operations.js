/* Generated-data proof shared by native Windows and Android acceptance. Test APK only. */
function prepareNativeUncertainOperations() {
    return {catalog:CatalogIdentity.marker(catalogClient).catalog,previousBase:catalogClient.base,
        photoId:crypto.randomUUID(),clzId:crypto.randomUUID(),photoTitle:'Restart proof — uncertain photo',clzTitle:'Restart proof — uncertain CLZ'};
}
async function seedNativeUncertainOperations(proof=prepareNativeUncertainOperations()) {
    const {photoTitle,clzTitle,photoId}=proof;
    const owner = CatalogIdentity.marker(catalogClient);
    if(proof.catalog!==owner.catalog)throw Error('Prepared proof belongs to another catalog');
    const storage=CatalogIdentity.storage();
    const photo = new FormData();
    photo.append('payload', JSON.stringify({item:{title:photoTitle},contributors:[],
        provenance:{recognition:{engine:'manual',raw_text:'generated fixture',isbns:[]},edition_status:'unverified'},
        allow_duplicate:false,cover_choice:'none'}));
    const xml = '<bookinfo><booklist><book><index>991</index><mainsection><title>'+clzTitle+
        '</title><bpid>receipt-fixture</bpid></mainsection><isbn>9780306406157</isbn></book></booklist></bookinfo>';
    const clz = new FormData();clz.append('file',new Blob([xml],{type:'application/xml'}),'restart.xml');clz.append('cover_paths','[]');
    const original = catalogClient.transport;
    const loseResponse = async (route,body,headers={},markerKey,markerValue) => {
        let dropped=false;
        catalogClient.transport=async(url,options)=>{
            if(url.endsWith(route) && options.method==='POST' && catalogLifecycle.bridge.load_operation_markers) {
                // Read the committed native file before sending; this read never
                // flushes WebView storage or supplies a new trust/ownership value.
                const committed=await catalogLifecycle.bridge.load_operation_markers();
                if(committed[markerKey]!==markerValue)throw Error('Native marker not committed before mutating POST');
            }
            const response=await original(url,options);
            if(url.endsWith(route) && options.method==='POST') {
                if(!response.ok)throw Error('Fixture POST rejected: '+response.status+' '+await response.text());
                dropped=true;throw Error('Test: committed response lost before delivery');
            }
            return response;
        };
        try { await catalogClient.fetch(route,{method:'POST',body,headers}); }
        catch(error) { if(!dropped)throw error; }
        finally { catalogClient.transport=original; }
        if(!dropped)throw Error('Lost-response fixture did not send its real POST');
    };
    const photoMarker=JSON.stringify({id:photoId,...owner}),clzMarker=JSON.stringify({...owner,id:proof.clzId});
    await storage.setItem('media-catalog.photo-save.v1',photoMarker);
    await loseResponse('/api/book-photo/save',photo,{'Idempotency-Key':photoId},'media-catalog.photo-save.v1',photoMarker);
    if(!await catalogClient.connect())throw Error('Fixture local reconnect failed');
    await storage.setItem('media-catalog.pending-import.v1',clzMarker);
    await loseResponse('/api/import-clz',clz,{},'media-catalog.pending-import.v1',clzMarker);
    // Readback is deferred until the next OS process, as for a real lost response.
    return proof;
}

async function reconcileNativeUncertainOperations(expected) {
    const proof=expected;
    if(!proof || typeof proof.catalog!=='string' || typeof proof.photoId!=='string')throw Error('Explicit native fixture proof is missing or invalid');
    const storage=CatalogIdentity.storage();
    if(catalogClient.catalogIdentity!==proof.catalog)throw Error('Catalog identity changed after restart');
    const photoRaw=storage.getItem('media-catalog.photo-save.v1');
    const clzRaw=storage.getItem('media-catalog.pending-import.v1');
    if(!photoRaw || !clzRaw)throw Error('Pending markers missing BEFORE reconciliation: photo='+!!photoRaw+', CLZ='+!!clzRaw);
    const photoPending=JSON.parse(photoRaw),clzPending=JSON.parse(clzRaw);
    if(!CatalogIdentity.valid(photoPending,['id']) || photoPending.catalog!==proof.catalog || photoPending.id!==proof.photoId || !CatalogIdentity.matches(photoPending,catalogClient))throw Error('Photo pending marker does not match the expected catalog and receipt ID BEFORE reconciliation');
    if(!CatalogIdentity.valid(clzPending,['id']) || clzPending.id!==proof.clzId || clzPending.catalog!==proof.catalog || !CatalogIdentity.matches(clzPending,catalogClient))throw Error('CLZ pending marker does not match the expected catalog and operation BEFORE reconciliation');
    const read=async()=>{const r=await catalogClient.fetch('/api/items');if(!r.ok)throw Error('Readback failed');return r.json();};
    const before=await read();
    for(const title of [proof.photoTitle,proof.clzTitle])if(before.filter(item=>item.title===title).length!==1)throw Error('Lost/duplicated committed item: '+title);
    let writes=0;
    const original=catalogClient.transport;
    catalogClient.transport=(url,options)=>{if(!['GET','HEAD'].includes(options.method||'GET'))writes++;return original(url,options);};
    try {
        // The real intake action belongs to the library page, which owns its modal.
        await app.render('library');
        app.photoIntake.open();
        for(let count=0;storage.getItem('media-catalog.photo-save.v1') && count<200;count++)await new Promise(resolve=>setTimeout(resolve,100));
        if(storage.getItem('media-catalog.photo-save.v1'))throw Error('Photo receipt not reconciled');
        await app.render('import');
        if(app.importModel().stage!=='uncertain')throw Error('CLZ uncertainty lost');
        if(!CatalogIdentity.matches(JSON.parse(storage.getItem('media-catalog.pending-import.v1')),catalogClient))throw Error('CLZ marker belongs to another catalog');
        await app.startImport();
        if(writes!==0)throw Error('Uncertain operation replayed automatically');
        if(!await app.cancelImportPreview())throw Error('Explicit current-catalog acknowledgement failed');
        if(storage.getItem('media-catalog.pending-import.v1'))throw Error('CLZ marker not cleared explicitly');
        if((await read()).length!==before.length)throw Error('Reconciliation changed catalog item count');
    } finally {catalogClient.transport=original;}
    return {...proof,currentBase:catalogClient.base,itemCount:before.length,writes};
}
