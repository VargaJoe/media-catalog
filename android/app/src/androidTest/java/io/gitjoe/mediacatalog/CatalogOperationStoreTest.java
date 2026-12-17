package io.gitjoe.mediacatalog;

import android.content.Context;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import org.json.JSONObject;
import org.json.JSONArray;
import org.junit.After;
import org.junit.Before;
import org.junit.Test;
import org.junit.runner.RunWith;
import java.io.File;
import java.io.IOException;
import java.io.RandomAccessFile;
import java.nio.channels.FileLock;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.Arrays;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import static org.junit.Assert.*;

/** Real AtomicFile/fd-sync/SQLite-independent operation storage, generated private fixtures only. */
@RunWith(AndroidJUnit4.class)
public class CatalogOperationStoreTest {
    private static final String PHOTO = CatalogOperationStore.PHOTO, IMPORT = CatalogOperationStore.IMPORT;
    private static final String CATALOG = "local:android:12345678-1234-3234-8234-123456789012";
    private static final String PHOTO_ID = "12345678-1234-4234-8234-123456789012";
    private File directory, file;
    private CatalogOperationStore store;
    private interface Action { void run() throws Exception; }

    @Before public void setup() throws Exception {
        Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        directory = new File(context.getCacheDir(), "operation-store-test-" + UUID.randomUUID());
        assertTrue(directory.mkdirs());
        file = new File(directory, "catalog-operations.json");
        store = new CatalogOperationStore(file);
    }

    @After public void cleanup() {
        if (directory == null) return;
        File[] entries = directory.listFiles();
        if (entries != null) for (File entry : entries) assertTrue(entry.delete());
        assertTrue(directory.delete());
    }

    private static String marker(boolean photo, String catalog, String label) throws Exception {
        JSONObject value = new JSONObject().put("server", label);
        if (photo) value.put("id", PHOTO_ID);
        if (catalog != null) value.put("catalog", catalog);
        return value.toString();
    }

    private static void rejected(Action action) throws Exception {
        try { action.run(); fail("Operation must fail closed"); }
        catch (IOException expected) { }
    }

    private byte[] bytes() throws Exception { return Files.readAllBytes(file.toPath()); }

    @Test public void durableReopenPreservesExactStringsSeparatelyFromSessionAndReturnedObjects() throws Exception {
        assertEquals(0, store.load().length());
        assertFalse(file.exists());
        assertEquals(0, directory.list().length);
        String photo = marker(true, CATALOG, "Őrzött katalógus");
        String imported = marker(false, CATALOG, "Őrzött katalógus");
        store.save(PHOTO, photo, null);
        JSONObject result = store.save(IMPORT, imported, null);
        assertEquals(photo, result.getString(PHOTO));
        result.put(PHOTO, "caller changed this object");
        JSONObject durable = new CatalogOperationStore(file).load();
        assertEquals(photo, durable.getString(PHOTO));
        assertEquals(imported, durable.getString(IMPORT));
        assertEquals(photo, new JSONObject(new String(bytes(), StandardCharsets.UTF_8)).getString(PHOTO));
        assertTrue(file.length() <= CatalogOperationStore.FILE_LIMIT);
        assertFalse(new File(file + ".new").exists());
        assertFalse(new File(file + ".bak").exists());
    }

    @Test public void casRejectsStaleDeleteOverwriteAndSameOwnerReplayWithoutChangingOtherMarker() throws Exception {
        CatalogOperationStore stale = new CatalogOperationStore(file);
        assertEquals(0, stale.load().length());
        String photo = marker(true, CATALOG, "Original"), imported = marker(false, CATALOG, "Original");
        String replacement = marker(true, CATALOG, "Replacement").replace(PHOTO_ID, "87654321-1234-4234-8234-123456789012");
        store.save(PHOTO, photo, null); store.save(IMPORT, imported, null);
        byte[] before = bytes();
        rejected(() -> stale.save(PHOTO, null, null));
        rejected(() -> stale.save(PHOTO, replacement, null));
        rejected(() -> stale.save(PHOTO, replacement, photo));
        rejected(() -> stale.save(PHOTO, photo, null));
        rejected(() -> stale.save(IMPORT, imported, null));
        rejected(() -> stale.save(IMPORT, null, "not JSON"));
        rejected(() -> stale.save("../client.json", null, null));
        assertArrayEquals(before, bytes());
        assertEquals(photo, stale.save(PHOTO, photo, photo).getString(PHOTO));
        assertArrayEquals(before, bytes());
        assertEquals(imported, stale.save(PHOTO, null, photo).getString(IMPORT));
        assertFalse(stale.load().has(PHOTO));
        stale.save(PHOTO, replacement, null);
        byte[] changed = bytes();
        rejected(() -> store.save(PHOTO, null, photo));
        assertArrayEquals(changed, bytes());
    }

    @Test public void nativeRemoteAndLegacyOwnersRemainExactWithoutOwnershipInference() throws Exception {
        for (String catalog : new String[]{CATALOG, "local:windows:" + "a".repeat(64),
                "https://catalog.example.test/library", "http://127.0.0.1:43111", "http://[::1]:43111", null}) {
            String serialized = marker(false, catalog, "Selected generated catalog");
            assertEquals(serialized, store.save(IMPORT, serialized, null).getString(IMPORT));
            assertEquals(serialized, new CatalogOperationStore(file).load().getString(IMPORT));
            store.save(IMPORT, null, serialized);
        }
        String legacyPhoto = marker(true, null, "http://127.0.0.1:43111");
        assertEquals(legacyPhoto, store.save(PHOTO, legacyPhoto, null).getString(PHOTO));
        assertFalse(new JSONObject(store.load().getString(PHOTO)).has("catalog"));
    }

    @Test public void invalidMarkersAndNoncanonicalIdentitiesCannotReplaceValidState() throws Exception {
        String good = marker(false, CATALOG, "Generated");
        store.save(IMPORT, good, null);
        byte[] before = bytes();
        for (String invalid : new String[]{"null", "[]", "{}", "{broken", "{server:'x'}", "{\"server\":\"x\",}",
                "{\"server\":\"x\"} {}", "{\"server\":\"x\",\"server\":\"y\"}", "{\"server\":\"x\",\"catalog\":null}",
                "{\"server\":\"x\",\"token\":\"private\"}", marker(false, null, ""), marker(false, null, "x".repeat(2049)),
                marker(false, "local:windows:" + "A".repeat(64), "x"), marker(false, "local:android:not-a-uuid", "x"),
                marker(false, "local:android:ABCDEF12-1234-1234-1234-123456789ABC", "x"),
                marker(false, "https://user:secret@catalog.example.test", "x"), marker(false, "https://catalog.example.test/", "x"),
                marker(false, "https://CATALOG.example.test", "x"), marker(false, "https://catalog.example.test?q=private", "x"),
                marker(false, "http://remote.example.test", "x"), marker(false, null, "界".repeat(1500))}) {
            rejected(() -> store.save(IMPORT, invalid, good));
            assertArrayEquals(before, bytes());
        }
        for (String id : new String[]{"not-a-uuid", "12345678-1234-1234-8234-123456789012", "12345678-1234-4234-1234-123456789012", "{12345678-1234-4234-8234-123456789012}"}) {
            String invalid = new JSONObject().put("server", "x").put("id", id).toString();
            rejected(() -> store.save(PHOTO, invalid, null));
            rejected(() -> store.save(IMPORT, invalid, good));
            assertArrayEquals(before, bytes());
        }
    }

    @Test public void byteBoundsApplyToSerializedUtf8AndWholeExistingFile() throws Exception {
        String base = marker(false, null, "x");
        String exact = base + " ".repeat(CatalogOperationStore.MARKER_LIMIT - base.getBytes(StandardCharsets.UTF_8).length);
        store.save(IMPORT, exact, null);
        assertEquals(exact, new CatalogOperationStore(file).load().getString(IMPORT));
        byte[] before = bytes();
        rejected(() -> store.save(PHOTO, marker(true, null, "x") + " ".repeat(4097), null));
        rejected(() -> store.save(PHOTO, marker(true, null, "界".repeat(1500)), null));
        assertArrayEquals(before, bytes());
        store.save(IMPORT, null, exact);
        String largeImport = marker(false, null, "\\".repeat(2041));
        String largePhoto = marker(true, null, "\\".repeat(2019));
        assertTrue(largeImport.getBytes(StandardCharsets.UTF_8).length <= CatalogOperationStore.MARKER_LIMIT);
        assertTrue(largePhoto.getBytes(StandardCharsets.UTF_8).length <= CatalogOperationStore.MARKER_LIMIT);
        assertTrue(new JSONObject().put(IMPORT, largeImport).put(PHOTO, largePhoto).toString().getBytes(StandardCharsets.UTF_8).length > CatalogOperationStore.LEGACY_FILE_LIMIT);
        store.save(IMPORT, largeImport, null);
        byte[] beforeCombinedOverflow = bytes();
        rejected(() -> store.save(PHOTO, largePhoto, null));
        assertArrayEquals(beforeCombinedOverflow, bytes());
        Files.write(file.toPath(), ("{}" + " ".repeat(CatalogOperationStore.LEGACY_FILE_LIMIT - 2)).getBytes(StandardCharsets.UTF_8));
        assertEquals(0, store.load().length());
        Files.write(file.toPath(), ("{}" + " ".repeat(CatalogOperationStore.LEGACY_FILE_LIMIT - 1)).getBytes(StandardCharsets.UTF_8));
        byte[] oversized = bytes();
        rejected(() -> store.load()); rejected(() -> store.save(PHOTO, null, null));
        assertArrayEquals(oversized, bytes());
    }

    @Test public void corruptUnknownDuplicateTrailingAndInvalidUtf8FilesAreNeverReplacedEvenOnDelete() throws Exception {
        String serialized = marker(false, CATALOG, "Generated");
        String duplicate = "{" + JSONObject.quote(IMPORT) + ":" + JSONObject.quote(serialized) + "," + JSONObject.quote(IMPORT) + ":" + JSONObject.quote(serialized) + "}";
        for (byte[] invalid : new byte[][]{"broken".getBytes(StandardCharsets.UTF_8), "[]".getBytes(StandardCharsets.UTF_8),
                "{} true".getBytes(StandardCharsets.UTF_8), "{'unknown':'x'}".getBytes(StandardCharsets.UTF_8),
                "{\"unknown\":\"x\"}".getBytes(StandardCharsets.UTF_8), duplicate.getBytes(StandardCharsets.UTF_8),
                new JSONObject().put(IMPORT, "{\"server\":\"x\",\"server\":\"y\"}").toString().getBytes(StandardCharsets.UTF_8),
                new JSONObject().put(PHOTO, new JSONObject().put("server", "x")).toString().getBytes(StandardCharsets.UTF_8), new byte[]{(byte)0xff}}) {
            Files.write(file.toPath(), invalid);
            rejected(() -> new CatalogOperationStore(file).load());
            rejected(() -> store.save(IMPORT, serialized, null));
            rejected(() -> store.save(IMPORT, null, serialized));
            rejected(() -> store.migrate(IMPORT, serialized));
            assertArrayEquals(invalid, bytes());
        }
    }

    @Test public void interruptedAtomicArtifactsAndBusyFileLockFailClosedWithoutRemovingEvidence() throws Exception {
        String serialized = marker(false, CATALOG, "Generated"); store.save(IMPORT, serialized, null);
        byte[] before = bytes(), evidence = "interrupted bytes".getBytes(StandardCharsets.UTF_8);
        for (String suffix : new String[]{".new", ".bak"}) {
            File interrupted = new File(file + suffix); Files.write(interrupted.toPath(), evidence);
            rejected(() -> store.load()); rejected(() -> store.save(IMPORT, null, serialized));
            rejected(() -> store.migrate(IMPORT, serialized));
            assertArrayEquals(before, bytes()); assertArrayEquals(evidence, Files.readAllBytes(interrupted.toPath()));
            assertTrue(interrupted.delete());
        }
        try (RandomAccessFile lock = new RandomAccessFile(new File(file + ".lock"), "rw"); FileLock held = lock.getChannel().lock()) {
            rejected(() -> store.load()); rejected(() -> store.save(IMPORT, null, serialized));
            assertArrayEquals(before, bytes());
        }
        assertEquals(serialized, store.load().getString(IMPORT));
    }

    @Test public void concurrentInstancesCannotBothClaimAnEmptyPhotoSlot() throws Exception {
        ExecutorService workers = Executors.newFixedThreadPool(2);
        CountDownLatch start = new CountDownLatch(1);
        try {
            java.util.concurrent.Callable<Boolean> save = () -> {
                start.await(5, TimeUnit.SECONDS);
                String photo = marker(true, CATALOG, UUID.randomUUID().toString());
                try { new CatalogOperationStore(file).save(PHOTO, photo, null); return true; }
                catch (IOException conflict) { return false; }
            };
            Future<Boolean> first = workers.submit(save), second = workers.submit(save); start.countDown();
            assertNotEquals(first.get(10, TimeUnit.SECONDS), second.get(10, TimeUnit.SECONDS));
            assertEquals(1, new CatalogOperationStore(file).load().length());
        } finally { workers.shutdownNow(); }
    }

    @Test public void approvedParentAliasesWorkButStateLockAndRecoveryLeafSymlinksNeverResolve() throws Exception {
        File alias = new File(directory, "approved-parent-alias");
        android.system.Os.symlink(directory.getCanonicalPath(), alias.getPath());
        CatalogOperationStore throughAlias = new CatalogOperationStore(new File(alias, "catalog-operations.json"));
        String serialized = marker(false, CATALOG, "Generated alias fixture");
        throughAlias.save(IMPORT, serialized, null);
        assertEquals(serialized, store.load().getString(IMPORT));
        rejected(() -> new CatalogOperationStore(new File(directory, "other-name.json")));

        File target = new File(directory, "untouched-generated-evidence.json");
        byte[] evidence = "Generated evidence must not change".getBytes(StandardCharsets.UTF_8);
        Files.write(target.toPath(), evidence);
        File absentTarget = new File(directory, "must-not-be-created.json");
        for (File linkTarget : new File[]{target, absentTarget}) {
            for (String suffix : new String[]{"", ".lock", ".bak", ".new"}) {
                File leaf = new File(file + suffix);
                byte[] previous = leaf.isFile() ? Files.readAllBytes(leaf.toPath()) : null;
                if (leaf.exists()) assertTrue(leaf.delete());
                android.system.Os.symlink(linkTarget.getCanonicalPath(), leaf.getPath());
                rejected(() -> new CatalogOperationStore(file));
                rejected(() -> store.load());
                rejected(() -> store.save(IMPORT, null, serialized));
                assertTrue(android.system.OsConstants.S_ISLNK(android.system.Os.lstat(leaf.getPath()).st_mode));
                assertArrayEquals(evidence, Files.readAllBytes(target.toPath()));
                assertFalse(absentTarget.exists());
                assertTrue(leaf.delete());
                if (previous != null) Files.write(leaf.toPath(), previous);
            }
        }
        assertEquals(serialized, throughAlias.load().getString(IMPORT));
    }

    @Test public void migrationTombstonesPreventClearedOrNewerNativeMarkersFromLegacyResurrection() throws Exception {
        for (String key : new String[]{PHOTO, IMPORT}) {
            boolean photo = PHOTO.equals(key);
            String legacy = marker(photo, null, "Legacy generated owner") + " ";
            String tombstone = photo ? "legacy-photo-sha256" : "legacy-import-sha256";
            assertEquals(legacy, store.migrate(key, legacy).getString(key));
            JSONObject disk = new JSONObject(new String(bytes(), StandardCharsets.UTF_8));
            byte[] digest = java.security.MessageDigest.getInstance("SHA-256").digest(legacy.getBytes(StandardCharsets.UTF_8));
            StringBuilder expectedHash = new StringBuilder();
            for (byte value : digest) expectedHash.append(String.format(java.util.Locale.ROOT, "%02x", value & 255));
            assertEquals(expectedHash.toString(), disk.getString(tombstone));
            assertFalse(store.load().has(tombstone));
            assertEquals(0, store.save(key, null, legacy).length());
            byte[] cleared = bytes();
            assertEquals(0, new CatalogOperationStore(file).migrate(key, legacy).length());
            assertArrayEquals(cleared, bytes());
            String newer = marker(photo, CATALOG, "New native operation").replace(PHOTO_ID, "87654321-1234-4234-8234-123456789012");
            store.save(key, newer, null);
            byte[] beforeStaleSnapshot = bytes();
            assertEquals(newer, new CatalogOperationStore(file).migrate(key, legacy).getString(key));
            assertArrayEquals(beforeStaleSnapshot, bytes());
            String differentLegacy = marker(photo, null, "Different legacy evidence");
            rejected(() -> store.migrate(key, differentLegacy));
            assertArrayEquals(beforeStaleSnapshot, bytes());
            store.save(key, null, newer);
        }
        assertEquals(0, new CatalogOperationStore(file).load().length());
        assertEquals(2, new JSONObject(new String(bytes(), StandardCharsets.UTF_8)).length());
    }

    @Test public void firstMigrationAdoptsAnExactExistingMarkerButCannotReplaceAnotherPendingMarker() throws Exception {
        String nativeMarker = marker(true, CATALOG, "Pending native operation");
        String legacy = marker(true, null, "Pending browser operation") + " ";
        store.save(PHOTO, nativeMarker, null);
        byte[] before = bytes();
        rejected(() -> store.migrate(PHOTO, legacy));
        assertArrayEquals(before, bytes());
        store.save(PHOTO, null, nativeMarker);
        store.save(PHOTO, legacy, null);
        assertEquals(legacy, store.migrate(PHOTO, legacy).getString(PHOTO));
        assertTrue(new JSONObject(new String(bytes(), StandardCharsets.UTF_8)).has("legacy-photo-sha256"));
        byte[] migrated = bytes();
        rejected(() -> store.migrate(PHOTO, legacy.trim()));
        // The exact serialized bytes, including JSON whitespace, identify the old snapshot.
        assertArrayEquals(migrated, bytes());
    }

    @Test public void corruptOrUnknownTombstonesBlockLoadsSavesDeletesAndMigrationWithoutChangingEvidence() throws Exception {
        String serialized = marker(false, null, "Generated legacy marker");
        for (String invalid : new String[]{new JSONObject().put("legacy-import-sha256", "a".repeat(63)).toString(),
                new JSONObject().put("legacy-photo-sha256", "A".repeat(64)).toString(),
                new JSONObject().put("legacy-import-sha256", 42).toString(),
                new JSONObject().put("legacy-other-sha256", "a".repeat(64)).toString(),
                "{\"legacy-photo-sha256\":\"" + "a".repeat(64) + "\",\"legacy-photo-sha256\":\"" + "b".repeat(64) + "\"}"}) {
            byte[] evidence = invalid.getBytes(StandardCharsets.UTF_8); Files.write(file.toPath(), evidence);
            rejected(() -> store.load()); rejected(() -> store.save(IMPORT, serialized, null));
            rejected(() -> store.save(IMPORT, null, serialized)); rejected(() -> store.migrate(IMPORT, serialized));
            assertArrayEquals(evidence, bytes());
        }
    }

    @Test public void migrationWholeFileOverflowNeverCommitsOnlyAMarkerOrOnlyATombstone() throws Exception {
        String imported = marker(false, null, "\\".repeat(2041)), photo = marker(true, null, "\\".repeat(2019));
        store.migrate(IMPORT, imported);
        byte[] before = bytes();
        rejected(() -> store.migrate(PHOTO, photo));
        assertArrayEquals(before, bytes());
        JSONObject disk = new JSONObject(new String(bytes(), StandardCharsets.UTF_8));
        assertTrue(disk.has(IMPORT)); assertTrue(disk.has("legacy-import-sha256"));
        assertFalse(disk.has(PHOTO)); assertFalse(disk.has("legacy-photo-sha256"));
        assertEquals(1, store.load().length());
    }

    @Test public void staleImportAcknowledgementCannotClearANewerOperationOnTheSameCatalog() throws Exception {
        String first = new JSONObject(marker(false, CATALOG, "Same generated catalog")).put("id", PHOTO_ID).toString();
        String second = new JSONObject(marker(false, CATALOG, "Same generated catalog"))
            .put("id", "87654321-1234-4234-8234-123456789012").toString();
        store.save(IMPORT, first, null);
        store.save(IMPORT, null, first);
        store.save(IMPORT, second, null);
        byte[] before = bytes();
        rejected(() -> new CatalogOperationStore(file).save(IMPORT, null, first));
        assertArrayEquals(before, bytes());
        assertEquals(second, new CatalogOperationStore(file).load().getString(IMPORT));
    }

    private static String personalBody(String catalog, String note) throws Exception {
        return new JSONObject().put("request_id", PHOTO_ID).put("catalog_id", catalog).put("operation", "create_entry")
            .put("payload", new JSONObject().put("note", note)).toString();
    }

    private static JSONObject personalRecord(String catalog, String body) throws Exception {
        return new JSONObject().put("catalog_id", catalog).put("body", body);
    }

    @Test public void personalCommandsSurviveReopenAndReplaceOnlyByExactSnapshotCas() throws Exception {
        String catalog = PHOTO_ID, other = "22345678-1234-4234-8234-123456789012";
        String body = " \n" + personalBody(catalog, "界".repeat(2000)) + " \n";
        String first = " \n" + new JSONArray().put(personalRecord(catalog, body)).toString() + " \n";
        String imported = marker(false, CATALOG, "Generated catalog"); store.save(IMPORT, imported, null);
        store.save(CatalogOperationStore.PERSONAL, first, null);
        CatalogOperationStore restarted = new CatalogOperationStore(file);
        assertEquals(first, restarted.load().getString(CatalogOperationStore.PERSONAL));
        assertEquals(body, new JSONArray(first).getJSONObject(0).getString("body"));
        String second = new JSONArray(first).put(personalRecord(other, personalBody(other, "Other catalog"))).toString();
        restarted.save(CatalogOperationStore.PERSONAL, second, first);
        byte[] before = bytes();
        rejected(() -> store.save(CatalogOperationStore.PERSONAL, first, null));
        rejected(() -> store.save(CatalogOperationStore.PERSONAL, "[]", first));
        rejected(() -> store.save(CatalogOperationStore.PERSONAL, null, first));
        assertArrayEquals(before, bytes());
        store.save(CatalogOperationStore.PERSONAL, "[]", second);
        assertEquals("[]", new CatalogOperationStore(file).load().getString(CatalogOperationStore.PERSONAL));
        store.save(CatalogOperationStore.PERSONAL, null, "[]");
        assertEquals(imported, store.load().getString(IMPORT));
        assertEquals(1, store.load().length());
    }

    @Test public void invalidPersonalCommandsCannotReplaceExistingJournalBytes() throws Exception {
        String catalog = PHOTO_ID, good = new JSONArray().put(personalRecord(catalog, personalBody(catalog, "Generated"))).toString();
        store.save(CatalogOperationStore.PERSONAL, good, null); byte[] before = bytes();
        for (String invalidBody : new String[]{"null", "[]", "{}", "{broken}",
                personalBody(catalog, "x").replace(PHOTO_ID, "not-a-uuid"),
                personalBody("22345678-1234-4234-8234-123456789012", "x"),
                new JSONObject(personalBody(catalog, "x")).put("payload", new JSONArray()).toString(),
                new JSONObject(personalBody(catalog, "x")).put("token", "private").toString(),
                new JSONObject(personalBody(catalog, "x")).put("operation", "bad operation").toString(),
                personalBody(catalog, "x").replace("\"operation\":", "\"operation\":\"other\",\"operation\":"),
                personalBody(catalog, "x").replace("\"note\":\"x\"", "\"amount\":NaN"),
                personalBody(catalog, "界".repeat(90000))}) {
            String invalid = new JSONArray().put(personalRecord(catalog, invalidBody)).toString();
            rejected(() -> store.save(CatalogOperationStore.PERSONAL, invalid, good)); assertArrayEquals(before, bytes());
        }
        for (String invalid : new String[]{"{}", "null", "[{},]", "[]" + " ".repeat(CatalogOperationStore.PERSONAL_LIMIT),
                new JSONArray(good).put(new JSONArray(good).getJSONObject(0)).toString(),
                new JSONArray().put(personalRecord(catalog, personalBody(catalog, "x")).put("token", "private")).toString(),
                new JSONArray().put(personalRecord(catalog, personalBody(catalog, "x")).put("body", new JSONObject())).toString()}) {
            rejected(() -> store.save(CatalogOperationStore.PERSONAL, invalid, good)); assertArrayEquals(before, bytes());
        }
    }

    @Test public void fourMaximumPersonalBodiesAreDurableAndWholeFileLimitRemainsBounded() throws Exception {
        JSONArray records = new JSONArray();
        for (int index = 0; index < 4; index++) {
            String catalog = index + "2345678-1234-4234-8234-123456789012";
            String body = personalBody(catalog, "Generated");
            body += " ".repeat(CatalogOperationStore.PERSONAL_BODY_LIMIT - body.getBytes(StandardCharsets.UTF_8).length);
            records.put(personalRecord(catalog, body));
        }
        String raw = records.toString(); store.save(CatalogOperationStore.PERSONAL, raw, null);
        assertEquals(raw, new CatalogOperationStore(file).load().getString(CatalogOperationStore.PERSONAL));
        records.put(personalRecord("42345678-1234-4234-8234-123456789012", personalBody(PHOTO_ID, "x")));
        rejected(() -> store.save(CatalogOperationStore.PERSONAL, records.toString(), raw));
        String empty = new JSONObject().put(CatalogOperationStore.PERSONAL, "[]").toString();
        byte[] exact = (empty + " ".repeat(CatalogOperationStore.FILE_LIMIT - empty.getBytes(StandardCharsets.UTF_8).length)).getBytes(StandardCharsets.UTF_8);
        Files.write(file.toPath(), exact); assertEquals("[]", store.load().getString(CatalogOperationStore.PERSONAL));
        byte[] oversized = Arrays.copyOf(exact, exact.length + 1); oversized[oversized.length - 1] = ' ';
        Files.write(file.toPath(), oversized); rejected(() -> store.load()); assertArrayEquals(oversized, bytes());
    }
}
