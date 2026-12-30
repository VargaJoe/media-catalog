package io.gitjoe.mediacatalog;

import static org.junit.Assert.*;
import android.content.Context;
import android.util.Base64;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.UUID;
import org.json.JSONObject;
import org.junit.After;
import org.junit.Before;
import org.junit.Test;
import org.junit.runner.RunWith;

@RunWith(AndroidJUnit4.class)
public class CatalogStoreTest {
    private File directory;
    private File state;
    private CatalogStore store;

    @Before public void setup() throws Exception {
        Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        directory = new File(context.getCacheDir(), "catalog-store-test-" + UUID.randomUUID());
        assertTrue(directory.mkdirs());
        state = new File(directory, "state.json");
        store = new CatalogStore(state, false);
    }
    @After public void cleanup() {
        if (directory == null) return;
        File[] files = directory.listFiles();
        if (files != null) for (File file : files) assertTrue(file.delete());
        assertTrue(directory.delete());
    }
    private JSONObject local(String name) throws Exception {
        return new JSONObject().put("mode", "local").put("id", UUID.randomUUID().toString()).put("name", name).put("path", "/private/not-for-webview").put("page", "home");
    }
    private JSONObject remote(String url) throws Exception { return new JSONObject().put("mode", "remote").put("url", url).put("page", "library"); }

    @Test public void defaultStartupShowsChooserButPreservesHistoryAndDoesNotConsumeLiveSelection() throws Exception {
        assertFalse(store.startup().getBoolean("resume_on_start"));
        JSONObject selected = local("Árvíztűrő");
        store.activate(selected);
        assertEquals(selected.getString("id"), store.startup().getJSONObject("active").getString("id"));
        CatalogStore freshProcess = new CatalogStore(state, false);
        JSONObject restarted = freshProcess.startup();
        assertTrue(restarted.isNull("active"));
        assertEquals(1, restarted.getJSONArray("history").length());
        freshProcess.setResume(true);
        assertTrue("Consumed active selection must not reappear later", new CatalogStore(state, false).startup().isNull("active"));
    }

    @Test public void resumeAndPageSurviveNewStoreAndExplicitCloseRetainsHistory() throws Exception {
        store.startup();
        JSONObject selected = local("Őrzött katalógus");
        store.activate(selected);
        store.setResume(true);
        store.page("people");
        CatalogStore restarted = new CatalogStore(state, false);
        JSONObject active = restarted.startup().getJSONObject("active");
        assertEquals("people", active.getString("page"));
        assertEquals("Őrzött katalógus", active.getString("path"));
        restarted.close();
        JSONObject closed = new CatalogStore(state, false).startup();
        assertTrue(closed.isNull("active"));
        assertEquals(selected.getString("id"), closed.getJSONArray("history").getJSONObject(0).getString("id"));
    }

    @Test public void personalPagesSurviveNativeSessionRestart() throws Exception {
        store.startup(); store.activate(local("Generated personal page fixture")); store.setResume(true);
        for (String page : new String[]{"history", "progress", "lists"}) {
            store.page(page);
            assertEquals(page, new CatalogStore(state, false).startup().getJSONObject("active").getString("page"));
        }
    }

    @Test public void historyIsBoundedDeduplicatedAndRemoteAddressesAreCanonical() throws Exception {
        store.startup();
        for (int index = 0; index < 12; index++) store.activate(remote("https://catalog-" + index + ".invalid/"));
        assertEquals(10, store.state().getJSONArray("history").length());
        store.activate(remote("https://CATALOG-11.invalid:443///"));
        JSONObject result = store.state();
        assertEquals(10, result.getJSONArray("history").length());
        assertEquals("https://catalog-11.invalid", result.getJSONObject("active").getString("url"));
    }

    @Test public void preferencesPersistAndReturnedStateCannotMutateStorage() throws Exception {
        store.preferences(new JSONObject().put("layout", "timeline-v1").put("appearance", "dark"));
        JSONObject returned = store.state();
        returned.getJSONObject("preferences").put("appearance", "light");
        JSONObject saved = new CatalogStore(state, false).startup().getJSONObject("preferences");
        assertEquals("dark", saved.getString("appearance"));
        assertEquals("timeline-v1", saved.getString("layout"));
        try { store.preferences(new JSONObject().put("layout", "huge")); fail(); } catch (IOException expected) { }
        try { store.page("../home"); fail(); } catch (IOException expected) { }
    }

    @Test public void communityLayoutsPersistWithoutAllowingArbitraryNames() throws Exception {
        String longest = "vmcs-" + new String(new char[48]).replace('\0', 'a');
        for (String id : new String[]{"dense-v1", "comfortable-v1", "detailed-v1", "timeline-v1", "vmcs-a0-", longest}) {
            store.preferences(new JSONObject().put("layout", id));
            assertEquals(id, new CatalogStore(state, false).startup().getJSONObject("preferences").getString("layout"));
        }
        for (Object id : new Object[]{"vmcs-a0", "vmcs-0ab", "vmcs-Test", "vmcs-őab", "vmcs-abc\n",
                "vmcs-../test", "vmcs-a_b", longest + "a", 123, JSONObject.NULL}) {
            try { store.preferences(new JSONObject().put("layout", id)); fail(); } catch (IOException expected) { }
        }
        assertEquals(longest, store.state().getJSONObject("preferences").getString("layout"));
        try { store.preferences(new JSONObject().put("appearance", "vmcs-abc")); fail(); } catch (IOException expected) { }
    }

    @Test public void exportedSkinBytesAreBoundedAndCommunityOnly() {
        byte[] largest = new byte[2 * 1024 * 1024];
        String encoded = Base64.encodeToString(largest, Base64.NO_WRAP);
        assertArrayEquals(largest, CatalogRuntimePlugin.skinBytes("vmcs-example", encoded));
        for (String invalid : new String[]{"", "!!", "QQ=", "QQ==\n", encoded.replace('=', 'A')}) {
            try { CatalogRuntimePlugin.skinBytes("vmcs-example", invalid); fail(); } catch (IllegalArgumentException expected) { }
        }
        for (String name : new String[]{"dense-v1", "vmcs-../save", "vmcs-example.vmcs"}) {
            try { CatalogRuntimePlugin.skinBytes(name, "QQ=="); fail(); } catch (IllegalArgumentException expected) { }
        }
    }

    @Test public void remoteCredentialsQueriesFragmentsAndProductionHttpAreRejected() throws Exception {
        for (String value : new String[]{"http://localhost:8000", "http://catalog.invalid", "https://u:p@catalog.invalid", "https://catalog.invalid?q=x", "https://catalog.invalid/#x", "https://catalog.invalid:0", "https://catalog.invalid\\other", " https://catalog.invalid"}) {
            try { store.activate(remote(value)); fail(value); } catch (IOException expected) { }
        }
        assertEquals("http://127.0.0.1:8000", CatalogStore.server("http://127.0.0.1:8000/", true));
        assertEquals("http://[::1]:8000", CatalogStore.server("http://[::1]:8000/", true));
        try { CatalogStore.server("http://192.168.1.1:8000/", true); fail(); } catch (IOException expected) { }
    }

    @Test public void strictIdsAndDescriptorWhitelistKeepPrivatePathsAndExtraDataOut() throws Exception {
        JSONObject selected = local("Synthetic");
        selected.put("tree", "content://not-exported/tree/secret").put("password", "not-exported");
        JSONObject active = store.activate(selected).getJSONObject("active");
        assertEquals("Synthetic", active.getString("path"));
        assertFalse(active.has("password"));
        assertFalse(active.has("tree"));
        for (String id : new String[]{"../outside", "C:/catalog", "123-1-1-1-123", "ABCDEF12-1234-1234-1234-123456789ABC"}) {
            try { store.activate(local("Synthetic").put("id", id)); fail(id); } catch (IOException expected) { }
        }
    }

    @Test public void truncatedStateFailsWithoutSilentlyErasingHistory() throws Exception {
        byte[] original = "{\"version\":1,\"history\":[".getBytes(StandardCharsets.UTF_8);
        try (FileOutputStream output = new FileOutputStream(state)) { output.write(original); }
        try { new CatalogStore(state, false); fail(); } catch (IOException expected) { }
        assertEquals(original.length, state.length());
    }
}
