package io.gitjoe.mediacatalog;

import android.content.Context;
import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;
import android.graphics.Bitmap;
import android.graphics.Color;
import android.os.Bundle;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.After;
import org.junit.Assume;
import org.junit.Before;
import org.junit.Test;
import org.junit.runner.RunWith;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.ArrayList;
import java.util.List;
import java.util.UUID;
import static org.junit.Assert.*;

/**
 * B7/B8: the APK's real private CPython API and SQLite, using disposable generated data.
 * Required provider evidence is controlled; the separate public-provider smoke is opt-in.
 * No test endpoint, provider patch, production configuration or owner catalog is used.
 */
@RunWith(AndroidJUnit4.class)
public class CatalogReleaseParityTest {
    private final Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
    private final List<CatalogRuntimeConnection> clients = new ArrayList<>();
    private File folder;
    private File resources;
    private String generation;
    private CatalogRuntimeConnection runtime;

    @Before public void createDisposableCatalog() throws Exception {
        CatalogDocuments documents = new CatalogDocuments(context);
        JSONObject selected = documents.create("B7/B8 generated parity fixture " + UUID.randomUUID());
        folder = documents.resolve(selected.getString("id"));
        resources = new File(context.getCacheDir(), "catalog-parity-resources-" + UUID.randomUUID());
        assertTrue(new File(resources, "static").mkdirs());
        try (InputStream input = context.getAssets().open("public/VERSION");
             FileOutputStream output = new FileOutputStream(new File(resources, "VERSION"))) {
            CatalogRuntimeService.transfer(input, output, 128);
        }
    }

    @After public void removeOnlyDisposableFixture() throws Exception {
        closeClients();
        if (folder != null) {
            assertEquals(new File(context.getFilesDir(), "catalogs").getCanonicalFile(), folder.getCanonicalFile().getParentFile());
            removeTree(folder);
        }
        if (resources != null) removeTree(resources);
    }

    private static void removeTree(File target) throws Exception {
        File[] children = target.listFiles();
        if (children != null) for (File child : children) removeTree(child);
        assertTrue("Could not remove generated fixture " + target.getName(), !target.exists() || target.delete());
    }

    private void open() throws Exception {
        runtime = new CatalogRuntimeConnection(context);
        clients.add(runtime);
        Bundle arguments = new Bundle();
        arguments.putString("folder", folder.getPath());
        arguments.putString("resources", resources.getPath());
        Bundle started = runtime.call(CatalogRuntimeService.START, arguments);
        generation = started.getString("generation");
        assertNotNull(generation);
        assertNotEquals(android.os.Process.myPid(), started.getInt("pid"));
    }

    private void closeClients() throws Exception {
        for (int index = clients.size() - 1; index >= 0; index--) clients.get(index).close();
        clients.clear();
        runtime = null;
        // close() unbinds and kills this fixture's separate interpreter process.
        Thread.sleep(300);
    }

    private void restart() throws Exception { closeClients(); open(); }

    private static final class Reply {
        final int status;
        final byte[] bytes;
        Reply(int status, byte[] bytes) { this.status = status; this.bytes = bytes; }
        String text() { return new String(bytes, StandardCharsets.UTF_8); }
        JSONObject object() throws Exception { return new JSONObject(text()); }
        JSONArray array() throws Exception { return new JSONArray(text()); }
    }

    /** Exactly one call: failed/uncertain mutations are never retried by this client. */
    private Reply request(CatalogRuntimeConnection client, String method, String path,
                          byte[] body, String contentType, int expected) throws Exception {
        File root = new File(context.getCacheDir(), "catalog-ipc");
        assertTrue(root.isDirectory() || root.mkdirs());
        String id = UUID.randomUUID().toString();
        File input = new File(root, id + "-body.bin"), output = new File(root, id + "-response.bin");
        Bundle arguments = new Bundle();
        arguments.putString("generation", generation);
        arguments.putString("method", method);
        arguments.putString("path", path);
        arguments.putString("response", output.getPath());
        arguments.putString("headers", new JSONObject().put("Content-Type", contentType).toString());
        if (body != null) {
            Files.write(input.toPath(), body);
            arguments.putString("body", input.getPath());
        }
        try {
            Bundle response = client.call(CatalogRuntimeService.REQUEST, arguments);
            Reply result = new Reply(response.getInt("status"), Files.readAllBytes(output.toPath()));
            if (expected >= 0) assertEquals(method + " " + path + ": " + result.text(), expected, result.status);
            return result;
        } finally { input.delete(); output.delete(); }
    }

    private Reply json(CatalogRuntimeConnection client, String method, String path, JSONObject body, int expected) throws Exception {
        return request(client, method, path, body == null ? null : body.toString().getBytes(StandardCharsets.UTF_8), "application/json", expected);
    }

    private JSONObject api(String method, String path, JSONObject body) throws Exception {
        return json(runtime, method, path, body, 200).object();
    }

    private JSONArray array(String path) throws Exception { return json(runtime, "GET", path, null, 200).array(); }

    private JSONObject book(String title) throws Exception {
        return api("POST", "/api/items", new JSONObject().put("title", title).put("media_type", "book")
            .put("isbn", "9780140328721").put("extras", "Generated catalog notes remain separate from source evidence"));
    }

    private static JSONObject proposal(JSONObject values) throws Exception {
        JSONObject changes = new JSONObject();
        for (java.util.Iterator<String> names = values.keys(); names.hasNext();) {
            String name = names.next();
            JSONObject evidence = new JSONObject().put("url", "https://provider.example.test/controlled-edition")
                .put("title", "Controlled bibliographic fixture; not a live provider response")
                .put("excerpt", "Synthetic edition states " + name + ": " + values.get(name))
                .put("accessed_at", "2026-10-31T08:00:00Z");
            changes.put(name, new JSONObject().put("value", values.get(name)).put("kind", "source")
                .put("evidence", new JSONArray().put(evidence)));
        }
        JSONObject details = new JSONObject().put("record_id", "controlled-oszk-shaped-001")
            .put("database", "Controlled fixture; no external provider connection")
            .put("raw_record", "=001 controlled-oszk-shaped-001\n=300 $a333 p. ;$c25 cm\n=700 $aFordító Ő")
            .put("notes", new JSONArray().put(new JSONObject().put("field", "height_mm")
                .put("label", "Bibliographic height").put("value", "25 cm")
                .put("reason", "Approximate source description; not a measured millimeter value.")))
            .put("field_evidence", new JSONObject().put("height", "=300 $c25 cm").put("pages", "=300 $a333 p."));
        return new JSONObject().put("source", "Controlled OSZK-shaped acceptance fixture")
            .put("edition_note", "Generated same-edition ISBN fixture; no live-provider acceptance claim")
            .put("changes", changes).put("source_details", details);
    }

    private static JSONObject choices(JSONObject view, String retainedField) throws Exception {
        JSONObject choices = new JSONObject();
        JSONArray rows = view.getJSONArray("rows");
        for (int index = 0; index < rows.length(); index++) {
            String field = rows.getJSONObject(index).getString("field");
            choices.put(field, field.equals(retainedField) ? "current" : "proposed");
        }
        return new JSONObject().put("revision", view.getString("revision")).put("choices", choices);
    }

    private static JSONObject row(JSONObject view, String field) throws Exception {
        JSONArray rows = view.getJSONArray("rows");
        for (int index = 0; index < rows.length(); index++)
            if (field.equals(rows.getJSONObject(index).getString("field"))) return rows.getJSONObject(index);
        throw new AssertionError("Missing enrichment field " + field);
    }

    private static void assertJsonEquals(Object expected, Object actual) throws Exception {
        assertJsonEquals("$", expected, actual);
    }

    /** Object order is immaterial; keys, scalar values and array order must match. */
    private static void assertJsonEquals(String path, Object expected, Object actual) throws Exception {
        if (expected == null || expected == JSONObject.NULL) {
            assertTrue(path + " must be JSON null", actual == null || actual == JSONObject.NULL);
        } else if (expected instanceof JSONObject) {
            assertTrue(path + " must be a JSON object", actual instanceof JSONObject);
            JSONObject left = (JSONObject) expected, right = (JSONObject) actual;
            assertEquals(path + " key count", left.length(), right.length());
            for (java.util.Iterator<String> keys = left.keys(); keys.hasNext();) {
                String key = keys.next();
                assertTrue(path + " missing key " + key, right.has(key));
                assertJsonEquals(path + "." + key, left.get(key), right.get(key));
            }
        } else if (expected instanceof JSONArray) {
            assertTrue(path + " must be a JSON array", actual instanceof JSONArray);
            JSONArray left = (JSONArray) expected, right = (JSONArray) actual;
            assertEquals(path + " array length", left.length(), right.length());
            for (int index = 0; index < left.length(); index++)
                assertJsonEquals(path + "[" + index + "]", left.get(index), right.get(index));
        } else if (expected instanceof Number && actual instanceof Number) {
            assertEquals(path + " numeric value", 0, new java.math.BigDecimal(expected.toString())
                .compareTo(new java.math.BigDecimal(actual.toString())));
        } else {
            assertEquals(path + " scalar value", expected, actual);
        }
    }

    @Test public void optionalPublicProviderProbeReturnsActualEditionWithoutCatalogWrites() throws Exception {
        Assume.assumeTrue("PUBLIC_PROVIDER_PROBE_DISABLED: opt in with publicProviderProbe=true",
            Boolean.parseBoolean(InstrumentationRegistry.getArguments().getString("publicProviderProbe", "false")));
        open();
        int sentinel = book("Generated local sentinel; never used as a provider search term").getInt("id");
        String itemPath = "/api/items/" + sentinel;
        JSONObject before = api("GET", itemPath, null);
        Reply response;
        try {
            // Exactly one public lookup for this fixed public ISBN; no retries or cover fetch.
            response = json(runtime, "GET", "/api/book-search?isbn=9780140328721&source=openlibrary", null, -1);
        } finally {
            assertJsonEquals(before, api("GET", itemPath, null));
            assertEquals(1, array("/api/items").length());
            assertEquals(0, array("/api/people").length());
            assertEquals(0, array(itemPath + "/enrichment").length());
            assertEquals(0, array(itemPath + "/origins").length());
            assertEquals(0, new File(folder, "media").list().length);
        }
        Assume.assumeTrue("INCONCLUSIVE_PUBLIC_PROVIDER_UNAVAILABLE: HTTP " + response.status + "; one lookup, no retry",
            response.status != 429 && response.status < 500);
        assertEquals("Public lookup returned an unexpected local/API status", 200, response.status);
        JSONArray candidates = response.array();
        Assume.assumeTrue("INCONCLUSIVE_PUBLIC_PROVIDER_EMPTY: no candidate for fixed public ISBN; one lookup, no retry",
            candidates.length() > 0);
        for (int index = 0; index < candidates.length(); index++) {
            JSONObject candidate = candidates.getJSONObject(index);
            assertFalse("Provider edition needs a title", candidate.getString("title").trim().isEmpty());
            assertEquals("openlibrary", candidate.getString("source"));
            assertEquals("9780140328721", candidate.getString("isbn"));
            assertEquals("exact_isbn", candidate.getString("edition_match"));
            JSONArray sourceUrls = candidate.getJSONArray("source_urls");
            assertTrue("Actual provider edition needs a source reference", sourceUrls.length() > 0);
            assertTrue(sourceUrls.getString(0).startsWith("https://openlibrary.org/"));
        }
        android.util.Log.i("CatalogReleaseParity", "PUBLIC_PROVIDER_PROBE_CONFIRMED: " + candidates.length()
            + " exact-ISBN edition candidate(s); local sentinel unchanged; one lookup, no retry");
    }

    @Test public void controlledProviderEvidenceApplyUndoAndContributorRolesAreNativeAndDurable() throws Exception {
        open();
        JSONArray sources = array("/api/book-search/sources");
        boolean oszk = false, mokka = false;
        for (int index = 0; index < sources.length(); index++) {
            JSONObject source = sources.getJSONObject(index);
            if (source.getString("id").equals("oszk")) oszk = source.getBoolean("available");
            if (source.getString("id").equals("mokka")) mokka = source.getBoolean("available");
        }
        assertTrue("Bundled OSZK dependencies must be available", oszk);
        assertTrue("MOKKA source must be exposed", mokka);
        int item = book("Őrzött eredeti cím").getInt("id");
        String itemPath = "/api/items/" + item;
        api("PUT", itemPath, new JSONObject().put("height", "21 cm").put("height_mm", 215));
        // Legacy duplicate metadata is updated only when it already exists; apply
        // does not create a second representation for ordinary core item fields.
        api("PUT", itemPath + "/metadata", new JSONObject().put("height", "22 cm"));
        int originalPerson = api("POST", "/api/people", new JSONObject().put("name", "Eredeti Fordító Ő")).getInt("id");
        for (String role : new String[]{"translator", "narrator"})
            api("POST", itemPath + "/people", new JSONObject().put("person_id", originalPerson).put("role_type", role));
        JSONObject payload = proposal(new JSONObject().put("title", "Elutasított kutatott cím")
            .put("height", "25 cm").put("pages", 333).put("translators", "Új Fordító Ő").put("illustrators", "Új Fordító Ő"));
        JSONObject preview = api("POST", itemPath + "/enrichment/preview", payload);
        assertEquals("preview", preview.getString("state"));
        assertTrue(row(preview, "height").getBoolean("conflict"));
        assertEquals(0, array(itemPath + "/enrichment").length());
        assertEquals("21 cm", api("GET", itemPath, null).getString("height"));
        JSONObject pending = api("POST", itemPath + "/enrichment", payload);
        assertEquals("pending", pending.getString("state"));
        assertEquals("Őrzött eredeti cím", api("GET", itemPath, null).getString("title"));
        String proposalPath = "/api/enrichment/" + pending.getString("id");
        JSONObject applied = api("POST", proposalPath + "/apply", choices(pending, "title"));
        assertEquals("applied", applied.getString("state"));
        assertTrue(applied.getBoolean("can_undo"));
        JSONObject updated = api("GET", itemPath, null);
        assertEquals("Őrzött eredeti cím", updated.getString("title"));
        assertEquals("25 cm", updated.getString("height"));
        assertEquals(215, updated.getDouble("height_mm"), 0);
        assertEquals(333, updated.getInt("pages"));
        assertEquals("25 cm", api("GET", itemPath + "/metadata", null).getString("height"));
        JSONArray links = array(itemPath + "/people");
        assertEquals(3, links.length());
        int translator = 0, illustrator = 0;
        for (int index = 0; index < links.length(); index++) {
            JSONObject link = links.getJSONObject(index);
            if (link.getString("role_type").equals("translator")) translator = link.getInt("person_id");
            if (link.getString("role_type").equals("illustrator")) illustrator = link.getInt("person_id");
            if (link.getString("role_type").equals("narrator")) assertEquals(originalPerson, link.getInt("person_id"));
        }
        assertTrue(translator > 0 && translator != originalPerson);
        assertEquals(translator, illustrator);
        restart();
        JSONObject durable = api("GET", proposalPath, null);
        assertEquals("applied", durable.getString("state"));
        assertJsonEquals(payload.getJSONObject("source_details"), durable.getJSONObject("source_details"));
        assertEquals("Generated catalog notes remain separate from source evidence", api("GET", itemPath, null).getString("extras"));
        JSONObject undone = api("POST", proposalPath + "/undo", new JSONObject().put("revision", durable.getString("revision")));
        assertEquals("undone", undone.getString("state"));
        updated = api("GET", itemPath, null);
        assertEquals("21 cm", updated.getString("height"));
        assertEquals(215, updated.getDouble("height_mm"), 0);
        assertTrue(updated.isNull("pages"));
        assertEquals("22 cm", api("GET", itemPath + "/metadata", null).getString("height"));
        links = array(itemPath + "/people");
        assertEquals(2, links.length());
        for (int index = 0; index < links.length(); index++) assertEquals(originalPerson, links.getJSONObject(index).getInt("person_id"));
        restart();
        assertEquals("undone", api("GET", proposalPath, null).getString("state"));
        assertEquals(1, array(itemPath + "/enrichment").length());
    }

    @Test public void separateNativeClientsRejectStaleWritesAndReadBackOneCommittedApply() throws Exception {
        open();
        CatalogRuntimeConnection second = new CatalogRuntimeConnection(context);
        clients.add(second);
        int item = book("First client title").getInt("id");
        String itemPath = "/api/items/" + item;
        JSONObject pending = api("POST", itemPath + "/enrichment", proposal(new JSONObject().put("title", "Explicit researched title")));
        String proposalPath = "/api/enrichment/" + pending.getString("id");
        json(second, "PUT", itemPath, new JSONObject().put("title", "Second client correction"), 200);
        json(runtime, "POST", proposalPath + "/apply", choices(pending, null), 409);
        assertEquals("Second client correction", json(second, "GET", itemPath, null, 200).object().getString("title"));
        JSONObject fresh = api("GET", proposalPath, null);
        assertEquals("pending", fresh.getString("state"));
        assertNotEquals(pending.getString("revision"), fresh.getString("revision"));
        // Submit once, deliberately do not use the mutation result as acceptance evidence.
        // A separate client resolves the committed state by readback; there is no retry loop.
        json(runtime, "POST", proposalPath + "/apply", choices(fresh, null), 200);
        JSONObject readback = json(second, "GET", proposalPath, null, 200).object();
        assertEquals("applied", readback.getString("state"));
        assertEquals("Explicit researched title", json(second, "GET", itemPath, null, 200).object().getString("title"));
        assertEquals(1, json(second, "GET", itemPath + "/enrichment", null, 200).array().length());
        json(second, "PUT", itemPath, new JSONObject().put("title", "Later explicit correction"), 200);
        JSONObject afterEdit = api("GET", proposalPath, null);
        assertFalse(afterEdit.getBoolean("can_undo"));
        json(runtime, "POST", proposalPath + "/undo", new JSONObject().put("revision", afterEdit.getString("revision")), 409);
        assertEquals("Later explicit correction", json(second, "GET", itemPath, null, 200).object().getString("title"));
        restart();
        assertEquals("Later explicit correction", api("GET", itemPath, null).getString("title"));
        assertEquals("applied", api("GET", proposalPath, null).getString("state"));
        assertEquals(1, array(itemPath + "/enrichment").length());
    }

    private static byte[] png() { return png(Color.rgb(30, 100, 170)); }

    private static byte[] png(int color) {
        Bitmap image = Bitmap.createBitmap(7, 11, Bitmap.Config.ARGB_8888);
        image.eraseColor(color);
        ByteArrayOutputStream output = new ByteArrayOutputStream();
        assertTrue(image.compress(Bitmap.CompressFormat.PNG, 100, output));
        image.recycle();
        return output.toByteArray();
    }

    private Reply clz(String path, String xml, byte[] image) throws Exception {
        String boundary = "catalog-parity-" + UUID.randomUUID();
        ByteArrayOutputStream output = new ByteArrayOutputStream();
        String fields = "--" + boundary + "\r\nContent-Disposition: form-data; name=\"file\"; filename=\"generated.xml\"\r\nContent-Type: application/xml\r\n\r\n" + xml
            + "\r\n--" + boundary + "\r\nContent-Disposition: form-data; name=\"cover_paths\"\r\n\r\n[\"portable/covers/fixture.png\"]"
            + "\r\n--" + boundary + "\r\nContent-Disposition: form-data; name=\"covers\"; filename=\"fixture.png\"\r\nContent-Type: image/png\r\n\r\n";
        output.write(fields.getBytes(StandardCharsets.UTF_8));
        output.write(image);
        output.write(("\r\n--" + boundary + "--\r\n").getBytes(StandardCharsets.US_ASCII));
        return request(runtime, "POST", path, output.toByteArray(), "multipart/form-data; boundary=" + boundary, 200);
    }

    @Test public void clzPortableCoverOriginsAndExistingVolumeGroupsSurviveNativeReimport() throws Exception {
        open();
        byte[] image = png();
        String xml = "<bookinfo><booklist><book><id>generated-two-volumes</id><index>7</index>"
            + "<mainsection><title>Generált őrzött kötet I–II</title><issuenr>1</issuenr></mainsection>"
            + "<isbn>9780140328721</isbn><coverfront>C:\\old-export\\covers\\fixture.png</coverfront>"
            + "<dateadded><date>2021. 03. 04. 12:34:56</date></dateadded></book></booklist></bookinfo>";
        JSONObject preview = clz("/api/import-clz/preview", xml, image).object();
        assertEquals(1, preview.getInt("new_count"));
        assertEquals(1, preview.getJSONObject("cover_selection").getInt("matched_count"));
        assertEquals(0, array("/api/items").length());
        assertEquals(0, new File(folder, "media").list().length);
        JSONObject imported = clz("/api/import-clz", xml, image).object();
        assertEquals(1, imported.getInt("imported_count"));
        assertEquals(0, imported.getInt("partial_count"));
        JSONObject anchor = array("/api/items").getJSONObject(0);
        int first = anchor.getInt("id");
        String cover = new JSONArray(anchor.getString("covers")).getString(0);
        assertArrayEquals(image, request(runtime, "GET", "/media/" + cover, null, "image/png", 200).bytes);
        JSONObject origin = array("/api/items/" + first + "/origins").getJSONObject(0);
        assertEquals("clz:book", origin.getString("source_namespace"));
        assertEquals("id:generated-two-volumes", origin.getString("source_key"));
        assertEquals("2021. 03. 04. 12:34:56", origin.getJSONArray("snapshots").getJSONObject(0).getString("source_timestamp"));
        assertTrue(origin.getJSONArray("snapshots").getJSONObject(0).getString("raw_record_xml").contains("<id>generated-two-volumes</id>"));
        int second = book("Generált fizikai II. kötet").getInt("id");
        api("PUT", "/api/items/" + first, new JSONObject().put("title", "Edited volume I").put("legacy_index", 900));
        api("PATCH", "/api/items/" + first + "/media-type", new JSONObject().put("media_type", "comic"));
        closeClients();
        // Existing group fixture only: the public API intentionally has no group-creation endpoint.
        // Seed the generated DB with the runtime stopped, then test actual native domain reads/guards.
        try (SQLiteDatabase db = SQLiteDatabase.openDatabase(new File(folder, "library.db").getPath(), null, SQLiteDatabase.OPEN_READWRITE)) {
            db.beginTransaction();
            try {
                db.execSQL("INSERT INTO item_import_volume_members(origin_id,part_number,item_id,part_count) VALUES(?,1,?,2)", new Object[]{origin.getString("id"), first});
                db.execSQL("INSERT INTO item_import_volume_members(origin_id,part_number,item_id,part_count) VALUES(?,2,?,2)", new Object[]{origin.getString("id"), second});
                db.setTransactionSuccessful();
            } finally { db.endTransaction(); }
        }
        open();
        JSONArray firstOrigins = array("/api/items/" + first + "/origins");
        JSONArray secondOrigins = array("/api/items/" + second + "/origins");
        assertJsonEquals(firstOrigins, secondOrigins);
        JSONObject group = firstOrigins.getJSONObject(0);
        assertJsonEquals(new JSONArray().put(first).put(second), group.getJSONArray("associated_item_ids"));
        assertEquals(2, group.getJSONArray("volume_members").length());
        assertJsonEquals(origin.getJSONArray("snapshots"), group.getJSONArray("snapshots"));
        preview = clz("/api/import-clz/preview", xml, image).object();
        assertEquals(0, preview.getInt("new_count"));
        assertEquals(1, preview.getInt("skipped_count"));
        JSONObject repeated = clz("/api/import-clz", xml, png(Color.MAGENTA)).object();
        assertEquals(0, repeated.getInt("imported_count"));
        assertEquals(1, repeated.getInt("skipped_count"));
        assertEquals(1, new File(folder, "media/covers").list().length);
        for (int item : new int[]{first, second}) json(runtime, "DELETE", "/api/items/" + item, null, 409);
        assertEquals(2, array("/api/items").length());
        assertEquals("Edited volume I", api("GET", "/api/items/" + first, null).getString("title"));
        assertEquals("comic", api("GET", "/api/items/" + first, null).getString("media_type"));
        assertJsonEquals(firstOrigins, array("/api/items/" + first + "/origins"));
        restart();
        assertArrayEquals(image, request(runtime, "GET", "/media/" + cover, null, "image/png", 200).bytes);
        assertJsonEquals(firstOrigins, array("/api/items/" + second + "/origins"));
    }

    @Test public void generatedLegacyBookSchemaUpgradesWithoutLosingItemsPeopleMetadataOrCover() throws Exception {
        byte[] image = png();
        Files.write(new File(folder, "media/legacy-fixture.png").toPath(), image);
        // Synthetic pre-media-type schema: omit all ten additive migration columns,
        // retain old books/book_people names and book_id relationships/metadata.
        String textColumns = "subtitle,isbn,genre,location,authors,publisher,language,format,series,issue_no,edition,printed_by,width,height,"
            + "original_title,original_subtitle,original_publisher,original_country,original_language,extras,owner,condition,signed_by,current_value,"
            + "reading_dates,tags,acquisition_source,acquisition_price,plot,notes,characters,covers,links";
        StringBuilder schema = new StringBuilder("CREATE TABLE books(id INTEGER PRIMARY KEY,title TEXT NOT NULL");
        for (String column : textColumns.split(",")) schema.append(",\"").append(column).append("\" TEXT");
        for (String column : new String[]{"collection_status", "quantity", "publication_year", "pages", "read_it", "rating", "rare", "legacy_index"})
            schema.append(",").append(column).append(" INTEGER");
        for (String column : new String[]{"original_publish_date", "acquisition_date", "date_added", "last_modified"})
            schema.append(",").append(column).append(" DATE");
        schema.append(")");
        try (SQLiteDatabase db = SQLiteDatabase.openDatabase(new File(folder, "library.db").getPath(), null, SQLiteDatabase.OPEN_READWRITE)) {
            db.execSQL(schema.toString());
            db.execSQL("CREATE TABLE people(id INTEGER PRIMARY KEY,name TEXT NOT NULL)");
            db.execSQL("CREATE TABLE book_people(id INTEGER PRIMARY KEY,book_id INTEGER NOT NULL,person_id INTEGER NOT NULL,role_type TEXT NOT NULL)");
            db.execSQL("CREATE TABLE item_metadata(id INTEGER PRIMARY KEY,book_id INTEGER NOT NULL,meta_key TEXT NOT NULL,meta_value TEXT)");
            db.execSQL("INSERT INTO books(id,title,isbn,height,quantity,collection_status,read_it,rare,legacy_index,covers,notes) VALUES(41,?,?,?,?,1,0,0,7,?,?)",
                new Object[]{"Régi katalógus – Árvíztűrő", "9780140328721", "21 cm", 2, "[\"legacy-fixture.png\"]", "Generated legacy notes Ő"});
            db.execSQL("INSERT INTO people(id,name) VALUES(19,'Generált Régi Szerző Ő')");
            db.execSQL("INSERT INTO book_people(id,book_id,person_id,role_type) VALUES(27,41,19,'author')");
            db.execSQL("INSERT INTO item_metadata(id,book_id,meta_key,meta_value) VALUES(31,41,'height','21 cm')");
        }
        open();
        assertLegacyReadback(image);
        api("PUT", "/api/items/41", new JSONObject().put("height_mm", 215));
        int added = book("New item after legacy migration").getInt("id");
        assertTrue(added > 41);
        restart();
        assertLegacyReadback(image);
        assertEquals(215, api("GET", "/api/items/41", null).getDouble("height_mm"), 0);
        assertEquals(2, array("/api/items").length());
        closeClients();
        try (SQLiteDatabase db = SQLiteDatabase.openDatabase(new File(folder, "library.db").getPath(), null, SQLiteDatabase.OPEN_READONLY);
             Cursor cursor = db.rawQuery("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('books','book_people')", null)) {
            assertEquals("Legacy tables must be upgraded, not shadowed by empty current tables", 0, cursor.getCount());
        }
    }

    private void assertLegacyReadback(byte[] image) throws Exception {
        JSONObject item = api("GET", "/api/items/41", null);
        assertEquals("Régi katalógus – Árvíztűrő", item.getString("title"));
        assertEquals("book", item.getString("media_type"));
        assertEquals("21 cm", item.getString("height"));
        assertEquals(2, item.getInt("quantity"));
        assertEquals("Generated legacy notes Ő", item.getString("notes"));
        assertEquals("21 cm", api("GET", "/api/items/41/metadata", null).getString("height"));
        JSONArray links = array("/api/items/41/people");
        assertEquals(1, links.length());
        assertEquals(27, links.getJSONObject(0).getInt("id"));
        assertEquals(19, links.getJSONObject(0).getInt("person_id"));
        assertEquals("author", links.getJSONObject(0).getString("role_type"));
        assertEquals("Generált Régi Szerző Ő", api("GET", "/api/people/19", null).getString("name"));
        assertArrayEquals(image, request(runtime, "GET", "/media/legacy-fixture.png", null, "image/png", 200).bytes);
    }
}
