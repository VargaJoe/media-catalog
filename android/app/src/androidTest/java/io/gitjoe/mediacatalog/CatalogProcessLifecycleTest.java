package io.gitjoe.mediacatalog;

import android.app.ActivityManager;
import android.content.Context;
import androidx.test.core.app.ActivityScenario;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import org.json.*;
import org.junit.*;
import org.junit.runner.RunWith;
import org.junit.runners.MethodSorters;
import static org.junit.Assert.*;

/** Run phases separately, with adb force-stop / install -r between a and b. */
@RunWith(AndroidJUnit4.class)
@FixMethodOrder(MethodSorters.NAME_ASCENDING)
public class CatalogProcessLifecycleTest extends CatalogUiTestSupport {
    private final Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
    private static final String TITLE = "Tartós katalógus — Árvíztűrő tükörfúrógép";

    private android.util.AtomicFile receiptProofFile() {
        // Instrumentation runs with the target app UID. This fixture-only file is
        // outside catalog/configuration paths and survives the target's install -r.
        return new android.util.AtomicFile(new java.io.File(context.getFilesDir(), "instrumentation-catalog-process-receipt-proof.json"));
    }

    private void persistReceiptProof(JSONObject proof) throws Exception {
        android.util.AtomicFile file = receiptProofFile();
        java.io.FileOutputStream output = null;
        try {
            output = file.startWrite();
            output.write(proof.toString().getBytes(java.nio.charset.StandardCharsets.UTF_8));
            output.getFD().sync();
            file.finishWrite(output);
        } catch (Exception failure) {
            if (output != null) file.failWrite(output);
            throw failure;
        }
    }

    private JSONObject readReceiptProof() throws Exception {
        android.util.AtomicFile file = receiptProofFile();
        assertTrue("Missing instrumentation-only native phase-a proof; seed this fixture before force-stop/update", file.getBaseFile().isFile());
        return new JSONObject(new String(file.readFully(), java.nio.charset.StandardCharsets.UTF_8));
    }

    private String receiptFixture() throws Exception {
        try (java.io.InputStream input=InstrumentationRegistry.getInstrumentation().getContext().getAssets().open("uncertain-operations.js");
             java.io.ByteArrayOutputStream output=new java.io.ByteArrayOutputStream()) {
            CatalogRuntimeService.transfer(input,output,64*1024);
            return new String(output.toByteArray(),java.nio.charset.StandardCharsets.UTF_8);
        }
    }

    @Test public void aSeedOpenCatalogAndExitWithoutClose() throws Exception {
        receiptProofFile().delete();
        CatalogStore store = new CatalogStore(context); store.close();
        JSONObject selected = new CatalogDocuments(context).create("Process restart and update");
        store.activate(selected); store.setResume(true); store.page("people");
        store.preferences(new JSONObject().put("layout", "timeline-v1").put("appearance", "dark"));
        try (ActivityScenario<MainActivity> scenario = ActivityScenario.launch(MainActivity.class)) {
            await(scenario, "window.catalogClient?.state==='ready' && !!window.app");
            async(scenario, "const r=await catalogClient.fetch('/api/items',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({media_type:'book',title:" + JSONObject.quote(TITLE) + "})});if(!r.ok)throw Error(await r.text());const item=await r.json();const canvas=document.createElement('canvas');canvas.width=320;canvas.height=480;const ctx=canvas.getContext('2d');ctx.fillStyle='#402080';ctx.fillRect(0,0,320,480);ctx.fillStyle='white';ctx.fillText('Durable cover',20,50);const bytes=await new Promise(resolve=>canvas.toBlob(resolve,'image/jpeg'));for(let n=0;n<2;n++){const form=new FormData();form.append('cover',bytes,'same-name.jpg');const upload=await catalogClient.fetch('/api/items/'+item.id+'/covers',{method:'POST',body:form});if(!upload.ok)throw Error(await upload.text());}const saved=await(await catalogClient.fetch('/api/items/'+item.id)).json();if(JSON.parse(saved.covers).length!==2)throw Error('Cover paths overwritten');return true;");
            async(scenario, "await catalogLifecycle.bridge.save_catalog_page('people');return true;");
            JSONObject proof = (JSONObject)async(scenario, receiptFixture()+"return prepareNativeUncertainOperations();");
            persistReceiptProof(proof);
            // Fixture bookkeeping is durable BEFORE either mutation, so no later
            // helper write or sleep can accidentally flush a pending WebView key.
            async(scenario, receiptFixture()+"return await seedNativeUncertainOperations("+proof.toString()+");");
        }
        // Activity/app exit does not close the active catalog selection.
        assertNotNull(new CatalogStore(context).startup().optJSONObject("active"));
    }

    @Test public void bResumeAfterForceStopAndUpdateThenClose() throws Exception {
        JSONObject expected = readReceiptProof();
        try (ActivityScenario<MainActivity> scenario = ActivityScenario.launch(MainActivity.class)) {
            await(scenario, "window.catalogClient?.state==='ready' && !!window.app");
            JSONObject markers = (JSONObject)async(scenario, "const storage=CatalogIdentity.storage();const photo=storage.getItem('media-catalog.photo-save.v1');const clz=storage.getItem('media-catalog.pending-import.v1');return {photoPresent:!!photo,clzPresent:!!clz,currentCatalog:catalogClient.catalogIdentity,photo,clz};");
            android.os.Bundle diagnostics = new android.os.Bundle();
            diagnostics.putString("stream", "\nPHASEB_PENDING_MARKERS " + markers.toString() + "\n");
            InstrumentationRegistry.getInstrumentation().sendStatus(0, diagnostics);
            assertTrue("Photo pending marker missing BEFORE reconciliation: " + markers, markers.getBoolean("photoPresent"));
            assertTrue("CLZ pending marker missing BEFORE reconciliation: " + markers, markers.getBoolean("clzPresent"));
            assertEquals("\"people\"", evaluate(scenario, "document.body.dataset.catalogPage"));
            assertEquals("\"timeline-v1\"", evaluate(scenario, "document.getElementById('layout-selector').value"));
            async(scenario, "const items=await(await catalogClient.fetch('/api/items')).json();const original=items.find(item=>item.title===" + JSONObject.quote(TITLE) + ");if(items.length!==3||!original)throw Error('Catalog changed after process restart/update');const covers=JSON.parse(original.covers);if(covers.length!==2||covers[0]===covers[1])throw Error('Cover list changed');for(const path of covers){const r=await catalogClient.fetch('/media/'+path);if(!r.ok||(await r.arrayBuffer()).byteLength<100)throw Error('Cover lost');}return true;");
            JSONObject proof=(JSONObject)async(scenario,receiptFixture()+"return await reconcileNativeUncertainOperations(" + expected.toString() + ");");
            assertEquals(0,proof.getInt("writes"));assertEquals(3,proof.getInt("itemCount"));
            ActivityManager manager = (ActivityManager)context.getSystemService(Context.ACTIVITY_SERVICE);
            for (ActivityManager.RunningAppProcessInfo process : manager.getRunningAppProcesses()) {
                if ((context.getPackageName() + ":catalog").equals(process.processName)) android.os.Process.killProcess(process.pid);
            }
            evaluate(scenario, "catalogClient.setState('unavailable','Test private process recovery');document.getElementById('connection-retry').click()");
            await(scenario, "window.catalogClient?.state==='ready' && !document.getElementById('connection-submit').disabled");
            async(scenario, "const items=await(await catalogClient.fetch('/api/items')).json();if(items.length!==3||!items.some(item=>item.title===" + JSONObject.quote(TITLE) + "))throw Error('Private process recovery lost data');await app.render('settings');return true;");
            evaluate(scenario, "document.getElementById('catalog-close').click()");
            await(scenario, "window.catalogClient?.state==='disconnected' && !document.getElementById('catalog-launcher').hidden && !document.getElementById('connection-submit').disabled");
        }
        CatalogStore store = new CatalogStore(context);
        assertTrue(store.startup().isNull("active")); assertTrue(store.state().getBoolean("resume_on_start"));
    }

    @Test public void cClosedCatalogNeverResumesFromHistory() throws Exception {
        try (ActivityScenario<MainActivity> scenario = ActivityScenario.launch(MainActivity.class)) {
            await(scenario, "!!window.catalogLifecycle && !document.getElementById('connection-submit').disabled");
            assertEquals("false", evaluate(scenario, "catalogClient.state==='ready'"));
            assertEquals("false", evaluate(scenario, "document.getElementById('catalog-launcher').hidden"));
            JSONObject session = (JSONObject)async(scenario, "return await catalogLifecycle.bridge.load_catalog_session();");
            assertTrue(session.isNull("active")); assertTrue(session.getBoolean("resume_on_start"));
            assertTrue(session.getJSONArray("history").length() > 0);
        }
    }

    /** Recoverable legacy fixture, distinct from an old WebView's unflushed writes. */
    @Test public void dReadableLegacyFixtureMigratesThroughActualBridge() throws Exception {
        JSONObject expected = readReceiptProof();
        try (ActivityScenario<MainActivity> scenario = ActivityScenario.launch(MainActivity.class)) {
            await(scenario, "window.catalogClient?.state==='ready' && !!window.app");
            async(scenario, "const proof="+expected.toString()+";const owner=CatalogIdentity.marker(catalogClient);if(owner.catalog!==proof.catalog)throw Error('Wrong legacy fixture catalog');const storage=CatalogIdentity.storage();if(storage.getItem('media-catalog.photo-save.v1')||storage.getItem('media-catalog.pending-import.v1'))throw Error('Preserve an existing native pending operation');localStorage.setItem('media-catalog.photo-save.v1',JSON.stringify({id:proof.photoId,...owner}));localStorage.setItem('media-catalog.pending-import.v1',JSON.stringify({...owner,id:proof.clzId}));window.__legacyFixtureBeforeReload=true;return true;");
            scenario.onActivity(activity -> activity.getBridge().getWebView().reload());
            await(scenario, "!window.__legacyFixtureBeforeReload && window.catalogClient?.state==='ready' && !!window.app && !!CatalogIdentity.storage().getItem('media-catalog.photo-save.v1') && !!CatalogIdentity.storage().getItem('media-catalog.pending-import.v1')");
            JSONObject durable = new CatalogOperationStore(context).load();
            assertEquals(expected.getString("photoId"),new JSONObject(durable.getString(CatalogOperationStore.PHOTO)).getString("id"));
            assertEquals(expected.getString("clzId"),new JSONObject(durable.getString(CatalogOperationStore.IMPORT)).getString("id"));
            android.os.Bundle diagnostics = new android.os.Bundle();
            diagnostics.putString("stream", "\nREADABLE_LEGACY_FIXTURE_MIGRATED_NATIVE_BEFORE_RESTART\n");
            InstrumentationRegistry.getInstrumentation().sendStatus(0,diagnostics);
        }
    }
}
