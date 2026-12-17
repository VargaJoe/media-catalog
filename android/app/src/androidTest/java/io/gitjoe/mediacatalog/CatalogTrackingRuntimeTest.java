package io.gitjoe.mediacatalog;

import android.content.Context;
import android.os.Bundle;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.UUID;
import org.json.JSONObject;
import org.junit.After;
import org.junit.Test;
import org.junit.runner.RunWith;
import static org.junit.Assert.*;

/** The unchanged beta APK's real CPython tracking API, private IPC and SQLite. */
@RunWith(AndroidJUnit4.class)
public class CatalogTrackingRuntimeTest {
    private final Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
    private File folder, resources;
    private CatalogRuntimeConnection runtime;
    private String generation, catalogId;

    private void open() throws Exception {
        runtime = new CatalogRuntimeConnection(context);
        Bundle arguments = new Bundle();
        arguments.putString("folder", folder.getPath());
        arguments.putString("resources", resources.getPath());
        Bundle started = runtime.call(CatalogRuntimeService.START, arguments);
        generation = started.getString("generation");
        assertNotNull(generation);
        assertNotEquals(android.os.Process.myPid(), started.getInt("pid"));
    }

    private JSONObject request(String method, String path, JSONObject body, int expected) throws Exception {
        File ipc = new File(context.getCacheDir(), "catalog-ipc");
        assertTrue(ipc.isDirectory() || ipc.mkdirs());
        String identity = UUID.randomUUID().toString();
        File input = new File(ipc, identity + "-body.bin");
        File output = new File(ipc, identity + "-response.bin");
        Bundle arguments = new Bundle();
        arguments.putString("generation", generation);
        arguments.putString("method", method);
        arguments.putString("path", path);
        arguments.putString("response", output.getPath());
        arguments.putString("headers", "{\"Content-Type\":\"application/json\"}");
        if (body != null) {
            Files.write(input.toPath(), body.toString().getBytes(StandardCharsets.UTF_8));
            arguments.putString("body", input.getPath());
        }
        try {
            Bundle reply = runtime.call(CatalogRuntimeService.REQUEST, arguments);
            String text = new String(Files.readAllBytes(output.toPath()), StandardCharsets.UTF_8);
            assertEquals(method + " " + path + ": " + text, expected, reply.getInt("status"));
            return new JSONObject(text);
        } finally { input.delete(); output.delete(); }
    }

    private JSONObject commandBody(String operation, JSONObject payload) throws Exception {
        return new JSONObject().put("request_id", UUID.randomUUID().toString()).put("catalog_id", catalogId)
            .put("operation", operation).put("payload", payload);
    }

    private JSONObject command(String operation, JSONObject payload) throws Exception {
        return request("POST", "/api/tracking/commands", commandBody(operation, payload), 200).getJSONObject("result");
    }

    private static void sameCheckpoint(JSONObject expected, JSONObject actual) throws Exception {
        assertEquals(expected.getString("id"), actual.getString("id"));
        assertEquals(expected.getString("created_at"), actual.getString("created_at"));
        assertEquals(expected.getInt("revision"), actual.getInt("revision"));
        assertEquals(expected.getInt("amount"), actual.getInt("amount"));
        assertEquals(expected.getJSONObject("occurred").getString("value"), actual.getJSONObject("occurred").getString("value"));
        assertEquals(expected.getJSONObject("occurred").getString("timezone"), actual.getJSONObject("occurred").getString("timezone"));
    }

    @After public void removeOnlyGeneratedFixture() throws Exception {
        if (runtime != null) { runtime.close(); runtime = null; Thread.sleep(300); }
        if (folder != null) {
            assertEquals(new File(context.getFilesDir(), "catalogs").getCanonicalFile(), folder.getCanonicalFile().getParentFile());
            removeTree(folder);
        }
        if (resources != null) removeTree(resources);
    }

    private static void removeTree(File target) throws Exception {
        File[] children = target.listFiles();
        if (children != null) for (File child : children) removeTree(child);
        assertTrue("Cannot remove generated fixture " + target.getName(), !target.exists() || target.delete());
    }

    @Test public void trackingDatesReceiptsRevisionsListsAndProgressSurviveRuntimeRestart() throws Exception {
        JSONObject selected = new CatalogDocuments(context).create("Generated tracking runtime " + UUID.randomUUID());
        folder = new CatalogDocuments(context).resolve(selected.getString("id"));
        resources = new File(context.getCacheDir(), "tracking-runtime-resources-" + UUID.randomUUID());
        assertTrue(new File(resources, "static").mkdirs());
        try (InputStream input = context.getAssets().open("public/VERSION");
             FileOutputStream output = new FileOutputStream(new File(resources, "VERSION"))) {
            CatalogRuntimeService.transfer(input, output, 128);
        }
        open();
        assertEquals(1, request("GET", "/api/server-info", null, 200).getInt("personal_tracking"));
        JSONObject info = request("GET", "/api/tracking/info", null, 200);
        catalogId = info.getString("catalog_id");
        UUID.fromString(catalogId);
        assertEquals(2, info.getInt("schema_version"));
        assertTrue(info.getJSONArray("profiles").length() >= 12);
        JSONObject item = request("POST", "/api/items", new JSONObject().put("title", "Native tracking Árvíztűrő")
            .put("media_type", "book").put("series", "Native source series").put("issue_no", "02"), 200);
        JSONObject target = request("GET", "/api/tracking/items/" + item.getInt("id"), null, 200).getJSONObject("target");
        JSONObject cycle = command("create_cycle", new JSONObject().put("target_id", target.getString("id"))
            .put("unit", "page").put("total", 100));
        JSONObject occurred = new JSONObject().put("precision", "day").put("value", "2024-02-29")
            .put("timezone", "Europe/Budapest");
        JSONObject exactBody = commandBody("create_checkpoint", new JSONObject().put("cycle_id", cycle.getString("id"))
            .put("unit", "page").put("amount", 40).put("occurred", occurred));
        JSONObject checkpoint = request("POST", "/api/tracking/commands", exactBody, 200).getJSONObject("result");
        assertEquals("Europe/Budapest", checkpoint.getJSONObject("occurred").getString("timezone"));
        sameCheckpoint(checkpoint, request("POST", "/api/tracking/commands", exactBody, 200).getJSONObject("result"));
        request("POST", "/api/tracking/commands", commandBody("update_checkpoint", new JSONObject()
            .put("id", checkpoint.getString("id")).put("expected_revision", 0).put("amount", 60)), 409);
        JSONObject wrongCatalog = commandBody("create_list", new JSONObject().put("name", "Must not be written"));
        wrongCatalog.put("catalog_id", UUID.randomUUID().toString());
        request("POST", "/api/tracking/commands", wrongCatalog, 409);
        JSONObject completed = command("create_entry", new JSONObject().put("target_id", target.getString("id"))
            .put("kind", "completed").put("note", "Unknown date stays unknown"));
        assertEquals("unknown", completed.getJSONObject("occurred").getString("precision"));
        JSONObject list = command("create_list", new JSONObject().put("name", "Native goal").put("kind", "goal"));
        JSONObject member = new JSONObject().put("target_id", target.getString("id")).put("note", "Native saved note");
        command("set_list_members", new JSONObject().put("id", list.getString("id")).put("expected_revision", 1)
            .put("members", new org.json.JSONArray().put(member)));
        JSONObject sourceSeries = request("GET", "/api/tracking/series-preview", null, 200)
            .getJSONArray("items").getJSONObject(0);
        JSONObject exactSeriesBody = commandBody("link_legacy_series", new JSONObject()
            .put("candidate_id", sourceSeries.getString("candidate_id"))
            .put("source_fingerprint", sourceSeries.getString("source_fingerprint"))
            .put("group_id", JSONObject.NULL));
        JSONObject linkedSeries = request("POST", "/api/tracking/commands", exactSeriesBody, 200).getJSONObject("result");
        String seriesGroupId = linkedSeries.getJSONObject("group").getString("id");
        assertEquals(1, linkedSeries.getInt("added_count"));
        assertEquals(2, request("GET", "/api/tracking/collections", null, 200).getInt("total"));
        command("create_cycle", new JSONObject().put("target_id", target.getString("id")).put("unit", "page").put("label", "Repeat"));
        assertEquals(40, request("GET", "/api/tracking/cycles/" + cycle.getString("id"), null, 200)
            .getJSONObject("progress").getInt("amount"));
        String previousGeneration = generation;
        runtime.close(); runtime = null; Thread.sleep(300);
        open();
        assertNotEquals(previousGeneration, generation);
        assertEquals(catalogId, request("GET", "/api/tracking/info", null, 200).getString("catalog_id"));
        sameCheckpoint(checkpoint, request("POST", "/api/tracking/commands", exactBody, 200).getJSONObject("result"));
        assertEquals(1, request("GET", "/api/tracking/cycles/" + cycle.getString("id") + "/checkpoints", null, 200).getInt("total"));
        JSONObject restored = request("GET", "/api/tracking/items/" + item.getInt("id"), null, 200);
        assertEquals(2, restored.getJSONObject("counts").getInt("cycles"));
        assertEquals(1, restored.getJSONObject("counts").getInt("entries"));
        assertEquals(40, request("GET", "/api/tracking/cycles/" + cycle.getString("id"), null, 200)
            .getJSONObject("progress").getInt("amount"));
        JSONObject restoredList = request("GET", "/api/tracking/lists/" + list.getString("id"), null, 200);
        assertEquals(1, restoredList.getInt("completed"));
        assertEquals("Native saved note", restoredList.getJSONArray("members").getJSONObject(0).getString("note"));
        assertEquals(seriesGroupId, request("POST", "/api/tracking/commands", exactSeriesBody, 200)
            .getJSONObject("result").getJSONObject("group").getString("id"));
        assertEquals(1, request("GET", "/api/tracking/groups/" + seriesGroupId, null, 200).getInt("total"));
        JSONObject sourceItem = request("GET", "/api/items/" + item.getInt("id"), null, 200);
        assertEquals("Native source series", sourceItem.getString("series"));
        assertEquals("02", sourceItem.getString("issue_no"));
    }
}
