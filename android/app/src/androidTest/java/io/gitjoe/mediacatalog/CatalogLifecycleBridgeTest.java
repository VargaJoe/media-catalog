package io.gitjoe.mediacatalog;

import android.content.Context;
import androidx.test.core.app.ActivityScenario;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import org.json.*;
import org.junit.Test;
import org.junit.runner.RunWith;
import java.io.File;
import java.nio.file.Files;
import java.security.MessageDigest;
import java.util.concurrent.*;
import java.util.concurrent.atomic.AtomicReference;
import static org.junit.Assert.*;
import static androidx.test.espresso.Espresso.onData;
import static androidx.test.espresso.action.ViewActions.*;
import static org.hamcrest.Matchers.*;
import static androidx.test.espresso.matcher.RootMatchers.isDialog;

abstract class CatalogUiTestSupport {
    protected void awaitNativeDialog(String title) throws Exception {
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(25);
        do {
            android.view.accessibility.AccessibilityNodeInfo root = InstrumentationRegistry.getInstrumentation().getUiAutomation().getRootInActiveWindow();
            if (root != null) for (android.view.accessibility.AccessibilityNodeInfo node : root.findAccessibilityNodeInfosByText(title)) {
                if (title.contentEquals(node.getText()) && "android.widget.TextView".contentEquals(node.getClassName())) return;
            }
            Thread.sleep(100);
        } while (System.nanoTime() < deadline);
        fail("Native catalog dialog did not appear: " + title);
    }
    protected String evaluate(ActivityScenario<MainActivity> scenario, String script) throws Exception {
        AtomicReference<String> value = new AtomicReference<>(); CountDownLatch done = new CountDownLatch(1);
        scenario.onActivity(activity -> activity.getBridge().getWebView().evaluateJavascript(script, result -> { value.set(result); done.countDown(); }));
        assertTrue(done.await(15, TimeUnit.SECONDS)); return value.get();
    }
    protected void await(ActivityScenario<MainActivity> scenario, String condition) throws Exception {
        long end = System.nanoTime() + TimeUnit.SECONDS.toNanos(100);
        do {
            if ("true".equals(evaluate(scenario, condition))) return;
            Thread.sleep(100);
        } while (System.nanoTime() < end);
        evaluate(scenario, "window.__transportDiagnostic='pending';window.catalogClient?.fetch('/api/server-info',{quiet:true}).then(r=>r.text()).then(v=>window.__transportDiagnostic=v).catch(e=>window.__transportDiagnostic=String(e.stack||e));");
        Thread.sleep(1500);
        fail(condition + "; " + evaluate(scenario, "JSON.stringify({state:window.catalogClient?.state,message:window.catalogClient?.message,transport:window.__transportDiagnostic,result:window.__catalogResult,text:document.body.innerText.slice(0,1400)})"));
    }
    protected Object async(ActivityScenario<MainActivity> scenario, String code) throws Exception {
        evaluate(scenario, "window.__catalogResult=null;(async()=>{try{window.__catalogResult={done:true,value:await(async()=>{" + code + "})()}}catch(error){window.__catalogResult={done:true,error:String(error.stack||error)}}})()");
        await(scenario, "!!window.__catalogResult?.done");
        String encoded = evaluate(scenario, "JSON.stringify(window.__catalogResult)");
        JSONObject result = new JSONObject((String)new JSONTokener(encoded).nextValue());
        assertFalse(result.optString("error"), result.has("error")); return result.opt("value");
    }
    protected byte[] hash(File file) throws Exception { return MessageDigest.getInstance("SHA-256").digest(Files.readAllBytes(file.toPath())); }
}

/** Existing shared UI + real Capacitor bridge + complete native local API. */
@RunWith(AndroidJUnit4.class)
public class CatalogLifecycleBridgeTest extends CatalogUiTestSupport {
    @Test public void coverManagementUsesLocalCatalogAndRetainsOtherImages() throws Exception {
        Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        CatalogStore store = new CatalogStore(context);
        store.close();
        JSONObject catalog = new CatalogDocuments(context).create("Covers " + java.util.UUID.randomUUID().toString().substring(0, 8));
        store.activate(catalog);
        store.setResume(true);
        try (ActivityScenario<MainActivity> scenario = ActivityScenario.launch(MainActivity.class)) {
            await(scenario, "window.catalogClient?.state==='ready' && !!window.app");
            assertEquals("local", new JSONTokener(evaluate(scenario, "catalogClient.mode")).nextValue());
            async(scenario,
                "const r=await catalogClient.fetch('/api/items',{method:'POST',headers:{'Content-Type':'application/json'}," +
                "body:JSON.stringify({media_type:'movie',title:'Cover fixture'})});" +
                "if(!r.ok)throw Error('Create failed');const item=await r.json();" +
                "await app.render('library');await app.startEditItem(item.id);" +
                "document.querySelector('.tab-button[onclick*=covers]').click();return true;");
            await(scenario, "app.coverManager?.state==='ready'");
            assertEquals(true, async(scenario,
                "const manager=app.coverManager;" +
                "window.chooseTestCover=async color=>{const c=document.createElement('canvas');c.width=c.height=4;" +
                "const g=c.getContext('2d');g.fillStyle=color;g.fillRect(0,0,4,4);" +
                "const blob=await new Promise(resolve=>c.toBlob(resolve,'image/png'));" +
                "await app.coverManager.choose(new File([blob],'test.png',{type:'image/png'}));};" +
                "await chooseTestCover('green');const original=catalogClient.fetch;" +
                "catalogClient.fetch=async function(...args){const result=await original.apply(this,args);" +
                "if(args[0].endsWith('/covers/upload')&&result.ok)throw Error('Response lost');return result;};" +
                "try{await manager.handle('upload');}finally{catalogClient.fetch=original;}" +
                "window.testKey=manager.pending.key;catalogClient.setState('unavailable','Offline');" +
                "document.getElementById('connection-retry').click();return !!testKey;"));
            await(scenario, "catalogClient.state==='ready' && app.coverManager?.active()");
            assertEquals(true, async(scenario,
                "const manager=app.coverManager;" +
                "if(manager.pending?.key!==testKey||!manager.selection)throw Error('Lost pending upload');" +
                "await manager.handle('retry');" +
                "if(manager.state!=='success'||manager.list.covers.length!==1)throw Error('Retry failed');" +
                "await chooseTestCover('blue');await manager.handle('upload');" +
                "if(manager.state!=='success')throw Error(manager.message);" +
                "const [first,second]=manager.list.covers;await manager.handle('primary',1);" +
                "if(manager.list.covers[0].id!==second.id)throw Error('Promotion failed');" +
                "const confirm=window.confirm;window.confirm=()=>true;" +
                "try{await manager.handle('unlink',1);}finally{window.confirm=confirm;}" +
                "const check=await catalogClient.fetch(second.content_url);" +
                "const ok=check.ok && (await check.arrayBuffer()).byteLength>30 && manager.state==='success' && " +
                "manager.list.covers.length===1 && manager.list.covers[0].id===second.id && first.id!==second.id;" +
                "app.hideForm();await catalogLifecycle.bridge.close_catalog();return ok;"));
        } finally {
            store.close();
            store.setResume(false);
        }
    }

    @Test public void openDialogCanSelectManagedCatalogOutsideRecentHistory() throws Exception {
        Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        CatalogDocuments documents = new CatalogDocuments(context);
        String name = "A oldest " + java.util.UUID.randomUUID().toString().substring(0, 8);
        JSONObject first = documents.create(name);
        CatalogStore store = new CatalogStore(context); store.close(); store.setResume(false); store.activate(first);
        for (int index = 0; index < 11; index++) store.activate(documents.create("History entry " + index));
        store.close();
        for (int index = 0; index < store.state().getJSONArray("history").length(); index++) {
            assertNotEquals(first.getString("id"), store.state().getJSONArray("history").getJSONObject(index).getString("id"));
        }
        try (ActivityScenario<MainActivity> scenario = ActivityScenario.launch(MainActivity.class)) {
            await(scenario, "!!window.catalogLifecycle && !!document.querySelector('#catalog-open:enabled')?.offsetWidth");
            evaluate(scenario, "document.getElementById('catalog-open').click()");
            awaitNativeDialog("Katalógus megnyitása");
            onData(allOf(instanceOf(String.class), startsWith(name + " · "))).inRoot(isDialog()).perform(click());
            await(scenario, "window.catalogClient?.state==='ready' && !!window.app");
            JSONObject selected = (JSONObject)async(scenario, "return await catalogLifecycle.bridge.load_catalog_session();");
            assertEquals(first.getString("id"), selected.getJSONObject("active").getString("id"));
            async(scenario, "await catalogLifecycle.bridge.close_catalog();return true;");
        }
    }


    @Test public void launcherFullUiMultipartPreviewAndExplicitClose() throws Exception {
        Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        CatalogStore state = new CatalogStore(context); state.close(); state.setResume(false);
        try (ActivityScenario<MainActivity> scenario = ActivityScenario.launch(MainActivity.class)) {
            await(scenario, "!!window.catalogLifecycle && !document.getElementById('connection-submit').disabled");
            assertEquals("false", evaluate(scenario, "window.catalogClient.state==='ready'"));
            await(scenario, "!!document.querySelector('#catalog-new:enabled')?.offsetWidth");
            evaluate(scenario, "document.getElementById('catalog-new').click()");
            await(scenario, "!!document.querySelector('#catalog-name:enabled')?.offsetWidth");
            evaluate(scenario, "document.getElementById('catalog-name').value='Android beta catalog';" +
                "document.getElementById('catalog-create-submit').click()");
            await(scenario, "window.catalogClient.state==='ready' && !!window.app && !document.getElementById('catalog-new').disabled");
            JSONObject session = (JSONObject) async(scenario, "return await catalogLifecycle.bridge.load_catalog_session();");
            assertEquals("local", session.getJSONObject("active").getString("mode"));
            String id = session.getJSONObject("active").getString("id");
            assertEquals(6, ((Number)async(scenario,
                "for(const media_type of ['book','comic','movie','game','music','board_game']){const r=await catalogClient.fetch('/api/items',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({media_type,title:'Őrzött '+media_type})});if(!r.ok)throw Error(await r.text());}return (await(await catalogClient.fetch('/api/items')).json()).length;")).intValue());
            int views = ((Number)async(scenario,
                "let count=0;for(const skin of ['dense-v1','comfortable-v1','detailed-v1','timeline-v1']){document.getElementById('layout-selector').value=skin;document.getElementById('layout-selector').dispatchEvent(new Event('change'));for(const page of ['home','library','people','import','settings']){await app.render(page);if(document.body.dataset.catalogPage!==page)throw Error('Page '+page);count++;}}return count;")).intValue();
            assertEquals(20, views);
            // Exercise a community package in the installed WebView with an isolated sample catalog.
            assertEquals(true, async(scenario,
                "const id='vmcs-android-test',source=SkinPresets[0],library=layoutManager.library;" +
                "const font={family:'sans',weight:400,size:16};" +
                "const files=SkinFormat.files({...source,manifest:{...source.manifest,id,format:2," +
                "requires:['card.flow/1','quick.sections/1'],optional:[]}," +
                "appearance:{palette:'system',card:{surface:'surface',opacity:95,border:'border',radius:8,padding:12}," +
                "text:{title:font,body:font,eyebrow:font},customizable:['card.opacity']}," +
                "library:{grid:{columns:[{from:0,count:1}],gap:12},card:{layout:{field:'title'}}}});" +
                "const file=new File([SkinArchive.write(files)],'sample.vmcs');" +
                "await library.install(await library.inspect(file),{'card.opacity':91});" +
                "try {layoutManager.loadLayout(id);await app.render('library');" +
                "const restored=new SkinLibrary();await restored.restore();" +
                "return restored.selected===id && restored.display(id)['card.opacity']===91 && " +
                "document.querySelectorAll('#books-list .flow-card').length===6;" +
                "}finally{await library.remove(id);layoutManager.loadLayout('timeline-v1');}"));
            File folder = new CatalogDocuments(context).resolve(id);
            File database = new File(folder, "library.db");
            byte[] before = hash(database); long modified = database.lastModified();
            int files = folder.list().length;
            JSONObject preview = (JSONObject)async(scenario,
                "await app.render('import');window.__portableFiles=[new File(['<bookinfo><booklist><book><id>android-portable-90210</id><index>90210</index><mainsection><title>Android portable import</title><bpid>synthetic</bpid></mainsection><coverfront>C:/old/front.png</coverfront></book></booklist></bookinfo>'],'test.xml',{type:'text/xml'}),new File([Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='),c=>c.charCodeAt(0))],'front.png',{type:'image/png'})];app.chooseImportFile(__portableFiles[0]);app.chooseImportCovers([__portableFiles[1]]);await app.startImportPreview();if(app.clz.error)throw Error(app.clz.error);return app.clz.preview;");
            assertEquals(1, preview.getInt("new_count"));
            assertArrayEquals(before, hash(database)); assertEquals(modified, database.lastModified()); assertEquals(files, folder.list().length);
            JSONObject imported = (JSONObject)async(scenario, "await app.startImport();if(app.clz.error)throw Error(app.clz.error);return app.clz.result;");
            assertEquals(1, imported.getInt("imported_count"));
            async(scenario, "const items=await(await catalogClient.fetch('/api/items')).json();const item=items.find(x=>x.title==='Android portable import');if(!item||!JSON.parse(item.covers).length)throw Error('Imported cover missing');const path=JSON.parse(item.covers)[0];const image=await catalogClient.fetch('/media/'+path);if(!image.ok||(await image.arrayBuffer()).byteLength<30)throw Error('Imported cover bytes missing');const origins=await(await catalogClient.fetch('/api/items/'+item.id+'/origins')).json();if(origins.length!==1)throw Error('Import origin missing');await app.cancelImportPreview();app.chooseImportFile(__portableFiles[0]);app.chooseImportCovers([__portableFiles[1]]);await app.startImportPreview();if(app.clz.error||app.clz.preview.new_count!==0||app.clz.preview.skipped_count!==1)throw Error('Repeat identity lost');await app.cancelImportPreview();return true;");
            async(scenario, "await catalogLifecycle.bridge.set_catalog_resume(true);await catalogLifecycle.bridge.save_catalog_page('people');return true;");
            assertTrue(new CatalogStore(context).state().getBoolean("resume_on_start"));
            async(scenario, "await catalogLifecycle.bridge.close_catalog();return true;");
            evaluate(scenario, "window.__catalogReloadMarker=true;location.reload()");
            await(scenario, "!window.__catalogReloadMarker && !!window.catalogLifecycle && window.catalogClient?.state==='disconnected' && !document.getElementById('connection-submit').disabled");
            assertEquals("false", evaluate(scenario, "window.catalogClient.state==='ready'"));
            CatalogStore restart = new CatalogStore(context);
            assertTrue(restart.startup().isNull("active")); assertTrue(restart.state().getJSONArray("history").length() > 0);
        }
    }
}
