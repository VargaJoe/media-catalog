package io.gitjoe.mediacatalog;

import android.content.Context;
import android.os.Bundle;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import org.json.*;
import org.junit.Test;
import org.junit.runner.RunWith;
import java.io.*;
import java.net.*;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.UUID;
import static org.junit.Assert.*;

/** Actual APK, CPython/native libraries, private HTTP, shared API and durable SQLite. */
@RunWith(AndroidJUnit4.class)
public class CatalogRuntimeTest {
    private final Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
    private String generation;
    private CatalogRuntimeConnection runtime;

    private Bundle open(File folder) throws Exception {
        File resources = new File(context.getCacheDir(), "runtime-test-resources");
        new File(resources, "static").mkdirs();
        try (InputStream input = context.getAssets().open("public/VERSION"); OutputStream output = new FileOutputStream(new File(resources, "VERSION"))) {
            CatalogRuntimeService.transfer(input, output, 128);
        }
        runtime = new CatalogRuntimeConnection(context);
        Bundle arguments = new Bundle(); arguments.putString("folder", folder.getPath()); arguments.putString("resources", resources.getPath());
        Bundle response = runtime.call(CatalogRuntimeService.START, arguments);
        generation = response.getString("generation");
        return response;
    }
    private Bundle arguments() { Bundle value = new Bundle(); value.putString("generation", generation); return value; }

    private String request(String method, String path, String body) throws Exception {
        File root = new File(context.getCacheDir(), "catalog-ipc"); root.mkdirs();
        String id = UUID.randomUUID().toString();
        File input = new File(root, id + "-body.bin"), output = new File(root, id + "-response.bin");
        Bundle args = arguments(); args.putString("path", path); args.putString("method", method);
        args.putString("response", output.getPath()); args.putString("headers", "{\"Content-Type\":\"application/json\"}");
        if (body != null) { Files.write(input.toPath(), body.getBytes(StandardCharsets.UTF_8)); args.putString("body", input.getPath()); }
        try {
            Bundle response = runtime.call(CatalogRuntimeService.REQUEST, args);
            String text = new String(Files.readAllBytes(output.toPath()), StandardCharsets.UTF_8);
            assertTrue("API " + path + " status=" + response.getInt("status") + " " + text,
                response.getInt("status") >= 200 && response.getInt("status") < 300);
            return text;
        } finally { input.delete(); output.delete(); }
    }

    @Test public void completeNativeEngineAndDurableRepository() throws Exception {
        CatalogDocuments documents = new CatalogDocuments(context);
        JSONObject selected = documents.create("Android motor — Árvíztűrő tükörfúrógép");
        File folder = documents.resolve(selected.getString("id"));
        try {
            Bundle info = open(folder);
            assertTrue(info.getInt("pid") != android.os.Process.myPid());
            JSONObject probe = new JSONObject(runtime.call(CatalogRuntimeService.PROBE, arguments()).getString("probe"));
            assertEquals("strong", probe.getString("cover_comparison"));
            assertTrue(probe.getBoolean("pyz3950"));
            assertEquals(3, probe.getJSONArray("codecs").length());
            assertTrue(probe.getString("opencv").startsWith("4."));
            assertEquals("2ef52ad56b4803e264045c915e55c236cbfa045b84b81efefc218a19eb44bd2b",probe.getString("ssl_ca_sha256"));
            assertTrue(probe.getInt("ssl_ca_count")>100);
            assertTrue("Default Python TLS context must use exactly the refreshed CA bundle",probe.getBoolean("ssl_context_uses_bundle"));
            assertEquals("media-catalog", new JSONObject(request("GET", "/api/server-info", null)).getString("product"));
            // Other apps do not get the per-process bearer, including server-info.
            int port = new URL(info.getString("base")).getPort();
            try (Socket unauthenticated = new Socket("127.0.0.1", port)) {
                unauthenticated.setSoTimeout(10000);
                unauthenticated.getOutputStream().write(("GET /api/server-info HTTP/1.1\r\nHost: 127.0.0.1:" + port + "\r\nConnection: close\r\n\r\n").getBytes(StandardCharsets.US_ASCII));
                assertTrue(new BufferedReader(new InputStreamReader(unauthenticated.getInputStream())).readLine().contains("401"));
            }
            int first = 0;
            for (String type : new String[]{"book", "comic", "movie", "game", "music", "board_game"}) {
                JSONObject item = new JSONObject(request("POST", "/api/items", new JSONObject()
                    .put("media_type", type).put("title", "Őrzött " + type).put("notes", "hosszú ékezetes tesztadat ".repeat(30)).toString()));
                if (first == 0) first = item.getInt("id");
            }
            JSONObject person = new JSONObject(request("POST", "/api/people", "{\"name\":\"Teszt Szerző Ő\"}"));
            request("POST", "/api/items/" + first + "/people", new JSONObject().put("person_id", person.getInt("id")).put("role_type", "author").toString());
            assertEquals(6, new JSONArray(request("GET", "/api/items", null)).length());
            assertEquals(1, new JSONArray(request("GET", "/api/items/" + first + "/people", null)).length());
            File snapshot = new File(folder, ".sync-snapshot.db");
            Bundle args = arguments(); args.putString("destination", snapshot.getPath());
            runtime.call(CatalogRuntimeService.SNAPSHOT, args);
            CatalogDocuments.validateDatabase(snapshot);
            runtime.close(); runtime = null;
            Thread.sleep(300);
            open(folder);
            assertEquals(6, new JSONArray(request("GET", "/api/items", null)).length());
            assertEquals(1, new JSONArray(request("GET", "/api/people", null)).length());
        } finally { if (runtime != null) runtime.close(); }
    }
}
