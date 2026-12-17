package io.gitjoe.mediacatalog;

import static org.junit.Assert.*;
import android.content.ContentResolver;
import android.content.Context;
import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;
import android.net.Uri;
import android.os.Bundle;
import android.provider.DocumentsContract;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.io.RandomAccessFile;
import java.lang.reflect.Constructor;
import java.lang.reflect.Field;
import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Method;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.UUID;
import org.json.JSONObject;
import org.junit.After;
import org.junit.Before;
import org.junit.Test;
import org.junit.runner.RunWith;

/** SAF operations go through a real, separate test-APK DocumentsProvider and Android's permission transport. */
@RunWith(AndroidJUnit4.class)
public class CatalogDocumentsTest {
    private Context context;
    private ContentResolver resolver;
    private File root;
    private File scratch;
    private CatalogDocuments documents;
    private Uri tree;
    private Uri sourceRoot;
    private Uri sourceDb;
    private Uri sourceMedia;

    @Test public void managedCatalogListKeepsProjectsBeyondRecentHistoryLimit() throws Exception {
        java.util.Set<String> ids = new java.util.HashSet<>();
        for (int index = 0; index < 12; index++) ids.add(documents.create("Project " + index).getString("id"));
        org.json.JSONArray all = documents.listCatalogs();
        assertEquals(12, all.length());
        for (int index = 0; index < all.length(); index++) assertTrue(ids.remove(all.getJSONObject(index).getString("id")));
        assertTrue(ids.isEmpty());
    }

    @Before public void setup() throws Exception {
        context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        resolver = context.getContentResolver();
        root = new File(context.getCacheDir(), "catalog-documents-test-" + UUID.randomUUID());
        assertTrue(root.mkdirs());
        scratch = new File(root, "synthetic-source.db");
        documents = new CatalogDocuments(resolver, new File(root, "catalogs"));
    }

    @After public void cleanup() throws Exception {
        if (tree != null) fixtureControl("fixture-delete", DocumentsContract.getTreeDocumentId(tree));
        if (root != null) remove(root);
    }

    private void selectedFixture() throws Exception {
        Bundle fixture = fixtureControl("fixture-create", null);
        assertNotNull(fixture);
        tree = Uri.parse(fixture.getString("tree"));
        sourceRoot = DocumentsContract.buildDocumentUriUsingTree(tree, DocumentsContract.getTreeDocumentId(tree));
        sourceDb = DocumentsContract.createDocument(resolver, sourceRoot, "application/vnd.sqlite3", "library.db");
        sourceMedia = DocumentsContract.createDocument(resolver, sourceRoot, DocumentsContract.Document.MIME_TYPE_DIR, "media");
        database(scratch, "Original Árv íz");
        publish(scratch, sourceDb);
    }
    private void failure(String mode) { fixtureControl("fixture-failure", mode); }
    private Bundle fixtureControl(String method, String argument) {
        // Separate same-signed fixture administration grants a tree, just as a real picker would.
        // All document operations remain ordinary app calls without adopted shell permissions.
        return resolver.call(Uri.parse("content://" + CatalogFixtureControlProvider.AUTHORITY), method, argument, null);
    }
    private static void database(File file, String title) {
        try (SQLiteDatabase db = SQLiteDatabase.openOrCreateDatabase(file, null)) {
            db.execSQL("CREATE TABLE IF NOT EXISTS media_items (id INTEGER PRIMARY KEY, title TEXT NOT NULL)");
            db.execSQL("DELETE FROM media_items");
            db.execSQL("INSERT INTO media_items (id,title) VALUES (1,?)", new Object[]{title});
        }
    }
    private static String title(File file) {
        try (SQLiteDatabase db = SQLiteDatabase.openDatabase(file.getPath(), null, SQLiteDatabase.OPEN_READONLY);
             Cursor cursor = db.rawQuery("SELECT title FROM media_items WHERE id=1", null)) {
            assertTrue(cursor.moveToFirst());
            return cursor.getString(0);
        }
    }
    private String sourceTitle() throws Exception {
        Uri current = child(sourceRoot, "library.db");
        assertNotNull(current);
        File copied = new File(root, "readback.db");
        try (InputStream input = resolver.openInputStream(current); OutputStream output = new FileOutputStream(copied)) { transfer(input, output); }
        return title(copied);
    }
    private void publish(File file, Uri destination) throws Exception {
        try (InputStream input = new FileInputStream(file); OutputStream output = resolver.openOutputStream(destination, "wt")) { transfer(input, output); }
    }
    private static void transfer(InputStream input, OutputStream output) throws Exception {
        assertNotNull(input); assertNotNull(output);
        byte[] buffer = new byte[8192];
        for (int count; (count = input.read(buffer)) != -1;) output.write(buffer, 0, count);
    }
    private Uri child(Uri parent, String name) {
        Uri children = DocumentsContract.buildChildDocumentsUriUsingTree(tree, DocumentsContract.getDocumentId(parent));
        try (Cursor cursor = resolver.query(children, new String[]{DocumentsContract.Document.COLUMN_DOCUMENT_ID, DocumentsContract.Document.COLUMN_DISPLAY_NAME}, null, null, null)) {
            assertNotNull(cursor);
            while (cursor.moveToNext()) if (name.equals(cursor.getString(1))) return DocumentsContract.buildDocumentUriUsingTree(tree, cursor.getString(0));
        }
        return null;
    }
    private File snapshot(JSONObject descriptor, String changedTitle) throws Exception {
        File folder = documents.resolve(descriptor.getString("id"));
        database(new File(folder, "library.db"), changedTitle);
        File backup = new File(folder, ".sync-snapshot.db");
        // Fixture databases are closed; production always uses sqlite3.Connection.backup instead.
        try (InputStream input = new FileInputStream(new File(folder, "library.db")); OutputStream output = new FileOutputStream(backup)) { transfer(input, output); }
        return backup;
    }

    @Test public void privateCreationReopensWithStrictIdentityAndHumanDisplayPath() throws Exception {
        JSONObject created = documents.create("Őrzött polc");
        assertEquals("Őrzött polc", created.getString("path"));
        assertFalse(created.toString().contains(root.getAbsolutePath()));
        File folder = documents.resolve(created.getString("id"));
        CatalogDocuments.validateDatabase(new File(folder, "library.db"));
        database(new File(folder, "library.db"), "Offline durable");
        CatalogDocuments restarted = new CatalogDocuments(resolver, new File(root, "catalogs"));
        assertEquals("Offline durable", title(new File(restarted.resolve(created.getString("id")), "library.db")));
        assertTrue(restarted.syncStatus(created).getBoolean("synced"));
        for (String bad : new String[]{"../escape", "/storage/catalog", "1-2-3-4-5"}) {
            try { restarted.resolve(bad); fail(bad); } catch (IOException expected) { }
        }
    }

    @Test public void selectedTreeImportsDatabaseAndMediaButLeavesExportLogsAndExtraFilesAtSource() throws Exception {
        selectedFixture();
        Uri covers = DocumentsContract.createDocument(resolver, sourceMedia, DocumentsContract.Document.MIME_TYPE_DIR, "covers");
        Uri cover = DocumentsContract.createDocument(resolver, covers, "image/png", "synthetic-cover.png");
        try (OutputStream output = resolver.openOutputStream(cover, "wt")) { output.write("synthetic cover bytes".getBytes(StandardCharsets.UTF_8)); }
        DocumentsContract.createDocument(resolver, sourceRoot, DocumentsContract.Document.MIME_TYPE_DIR, "logs");
        DocumentsContract.createDocument(resolver, sourceRoot, "text/plain", "owner-export.txt");
        JSONObject selected = documents.openTree(tree);
        File local = documents.resolve(selected.getString("id"));
        assertEquals("Original Árv íz", title(new File(local, "library.db")));
        assertEquals(21, new File(local, "media/covers/synthetic-cover.png").length());
        assertFalse(new File(local, "logs").exists());
        assertFalse(new File(local, "owner-export.txt").exists());
        documents.markDirty(selected);
        database(new File(local, "library.db"), "Committed before force-stop");
        CatalogDocuments restarted = new CatalogDocuments(resolver, new File(root, "catalogs"));
        JSONObject reopened = restarted.openTree(tree);
        assertEquals(selected.getString("id"), reopened.getString("id"));
        assertEquals("Committed before force-stop", title(new File(restarted.resolve(reopened.getString("id")), "library.db")));
        assertFalse(restarted.syncStatus(reopened).getBoolean("synced"));
        assertEquals("Original Árv íz", sourceTitle());
    }

    @Test public void successfulFlushWritesSelectedDatabaseAndMediaAndKeepsPrivateRecoveryCopies() throws Exception {
        selectedFixture();
        JSONObject selected = documents.openTree(tree);
        documents.markDirty(selected);
        File backup = snapshot(selected, "Updated őrzött");
        File local = documents.resolve(selected.getString("id"));
        File cover = new File(local, "media/new-cover.png");
        try (OutputStream output = new FileOutputStream(cover)) { output.write(new byte[]{1, 2, 3, 4}); }
        JSONObject status = documents.flush(selected, backup);
        assertTrue(status.toString(), status.getBoolean("synced"));
        assertEquals("Updated őrzött", sourceTitle());
        assertNotNull(child(sourceMedia, "new-cover.png"));
        assertEquals("Original Árv íz", title(new File(local, ".external-recovery.db")));
        assertEquals("Updated őrzött", title(new File(local, ".sync-recovery.db")));
        assertTrue(new CatalogDocuments(resolver, new File(root, "catalogs")).syncStatus(selected).getBoolean("synced"));
    }

    @Test public void changedSourceDatabaseIsNeverOverwrittenAndLocalCommittedChangesRemainAvailable() throws Exception {
        selectedFixture();
        JSONObject selected = documents.openTree(tree);
        documents.markDirty(selected);
        File backup = snapshot(selected, "Local committed");
        database(scratch, "External independent change");
        publish(scratch, sourceDb);
        JSONObject result = documents.flush(selected, backup);
        assertFalse(result.getBoolean("synced"));
        assertEquals("CATALOG_SYNC_CONFLICT", result.getString("code"));
        assertEquals("External independent change", sourceTitle());
        assertEquals("Local committed", title(new File(documents.resolve(selected.getString("id")), "library.db")));
        try { documents.openTree(tree); fail("Changed origin must not replace private data"); } catch (IOException expected) { }
    }

    @Test public void externalConflictIsDetectedBeforeFurtherMutationAndOnHistoryBasedResume() throws Exception {
        selectedFixture();
        JSONObject selected = documents.openTree(tree);
        database(scratch, "External change before mutation");
        publish(scratch, sourceDb);
        try { documents.markDirty(selected); fail("Known conflict must block a new mutation"); }
        catch (IOException expected) { assertTrue(expected.getMessage().contains("changed outside")); }
        assertEquals("Original Árv íz", title(new File(documents.resolve(selected.getString("id")), "library.db")));
        CatalogDocuments restarted = new CatalogDocuments(resolver, new File(root, "catalogs"));
        assertEquals("CATALOG_SYNC_CONFLICT", restarted.syncStatus(selected).getString("code"));
        assertEquals("External change before mutation", sourceTitle());
    }

    @Test public void providerWriteFailurePreservesSourceAndCanRetryFromDurableWorkingCopy() throws Exception {
        selectedFixture();
        JSONObject selected = documents.openTree(tree);
        File backup = snapshot(selected, "Committed despite provider outage");
        failure("fail-write");
        assertFalse(documents.flush(selected, backup).getBoolean("synced"));
        assertEquals("Original Árv íz", sourceTitle());
        CatalogDocuments restarted = new CatalogDocuments(resolver, new File(root, "catalogs"));
        assertFalse(restarted.syncStatus(selected).getBoolean("synced"));
        assertEquals("Committed despite provider outage", title(new File(restarted.resolve(selected.getString("id")), "library.db")));
        failure("");
        assertTrue(restarted.flush(selected, backup).getBoolean("synced"));
        assertEquals("Committed despite provider outage", sourceTitle());
    }

    @Test public void failureBetweenDatabaseRenamesRestoresOriginalThenRetryPublishesCommit() throws Exception {
        selectedFixture();
        JSONObject selected = documents.openTree(tree);
        File backup = snapshot(selected, "Retained during rename failure");
        failure("rename-after-backup");
        assertFalse(documents.flush(selected, backup).getBoolean("synced"));
        assertEquals("Original Árv íz", sourceTitle());
        assertEquals("Retained during rename failure", title(new File(documents.resolve(selected.getString("id")), "library.db")));
        assertTrue(documents.flush(selected, backup).getBoolean("synced"));
        assertEquals("Retained during rename failure", sourceTitle());
    }

    @Test public void freshInstanceRecoversProcessDeathAfterOriginalDatabaseRename() throws Exception {
        selectedFixture();
        JSONObject selected = documents.openTree(tree);
        documents.markDirty(selected);
        File backup = snapshot(selected, "Committed before process death");
        String token = UUID.randomUUID().toString();
        String previous = ".media-catalog-" + token + ".previous.db";
        String temporary = ".media-catalog-" + token + ".pending.db";
        Uri pending = DocumentsContract.createDocument(resolver, sourceRoot, "application/vnd.sqlite3", temporary);
        publish(backup, pending);
        saveInterruptedTransaction(selected, temporary, previous, digest(scratch), digest(backup));
        assertNotNull(DocumentsContract.renameDocument(resolver, sourceDb, previous));
        assertNull(child(sourceRoot, "library.db"));
        CatalogDocuments restarted = new CatalogDocuments(resolver, new File(root, "catalogs"));
        JSONObject reopened = restarted.openTree(tree);
        assertEquals(selected.getString("id"), reopened.getString("id"));
        assertEquals("Original Árv íz", sourceTitle());
        assertEquals("Committed before process death", title(new File(restarted.resolve(reopened.getString("id")), "library.db")));
        assertFalse(restarted.syncStatus(reopened).getBoolean("synced"));
        assertTrue(restarted.flush(reopened, backup).getBoolean("synced"));
        assertEquals("Committed before process death", sourceTitle());
    }

    @Test public void freshInstanceRecognizesVerifiedCommitWhenProcessDiedBeforeSavingOriginHash() throws Exception {
        selectedFixture();
        JSONObject selected = documents.openTree(tree);
        documents.markDirty(selected);
        File backup = snapshot(selected, "Committed to provider before process death");
        String token = UUID.randomUUID().toString();
        String previous = ".media-catalog-" + token + ".previous.db";
        String temporary = ".media-catalog-" + token + ".pending.db";
        Uri pending = DocumentsContract.createDocument(resolver, sourceRoot, "application/vnd.sqlite3", temporary);
        publish(backup, pending);
        saveInterruptedTransaction(selected, temporary, previous, digest(scratch), digest(backup));
        assertNotNull(DocumentsContract.renameDocument(resolver, sourceDb, previous));
        assertNotNull(DocumentsContract.renameDocument(resolver, pending, "library.db"));
        CatalogDocuments restarted = new CatalogDocuments(resolver, new File(root, "catalogs"));
        JSONObject reopened = restarted.openTree(tree);
        assertEquals("Committed to provider before process death", sourceTitle());
        assertFalse(restarted.syncStatus(reopened).getBoolean("synced"));
        assertTrue(restarted.flush(reopened, backup).getBoolean("synced"));
    }

    private void saveInterruptedTransaction(JSONObject selected, String temporary, String previous, String baseHash, String targetHash) throws Exception {
        File metadataFile = new File(documents.resolve(selected.getString("id")), ".catalog-origin-v1.json");
        byte[] bytes = new byte[(int) metadataFile.length()];
        try (InputStream input = new FileInputStream(metadataFile)) {
            int offset = 0;
            while (offset < bytes.length) { int count = input.read(bytes, offset, bytes.length - offset); assertTrue(count > 0); offset += count; }
        }
        JSONObject metadata = new JSONObject(new String(bytes, StandardCharsets.UTF_8));
        metadata.put("transaction", new JSONObject().put("temporary", temporary).put("previous", previous)
            .put("base_hash", baseHash).put("target_hash", targetHash));
        try (FileOutputStream output = new FileOutputStream(metadataFile)) {
            output.write(metadata.toString().getBytes(StandardCharsets.UTF_8));
            output.getFD().sync();
        }
    }
    private static String digest(File file) throws Exception {
        MessageDigest digest = MessageDigest.getInstance("SHA-256");
        try (InputStream input = new FileInputStream(file)) {
            byte[] buffer = new byte[8192];
            for (int count; (count = input.read(buffer)) != -1;) digest.update(buffer, 0, count);
        }
        StringBuilder result = new StringBuilder();
        for (byte value : digest.digest()) result.append(Character.forDigit((value >>> 4) & 15, 16)).append(Character.forDigit(value & 15, 16));
        return result.toString();
    }

    @Test public void providerWithoutRenameReportsUnsupportedAndPreservesBothCopies() throws Exception {
        selectedFixture();
        JSONObject selected = documents.openTree(tree);
        File backup = snapshot(selected, "Private safe copy");
        failure("no-rename");
        JSONObject result = documents.flush(selected, backup);
        assertFalse(result.getBoolean("synced"));
        assertEquals("CATALOG_SYNC_PROVIDER_UNSUPPORTED", result.getString("code"));
        assertEquals("Original Árv íz", sourceTitle());
    }

    @Test public void activeWalAndUnsafeProviderPathsAreRejectedBeforeCatalogAdoption() throws Exception {
        selectedFixture();
        Uri wal = DocumentsContract.createDocument(resolver, sourceRoot, "application/octet-stream", "library.db-wal");
        try (OutputStream output = resolver.openOutputStream(wal, "wt")) { output.write(1); }
        try { documents.openTree(tree); fail(); } catch (IOException expected) { assertTrue(expected.getMessage().contains("journal")); }
        assertTrue(DocumentsContract.deleteDocument(resolver, wal));
        failure("unsafe-name");
        try { documents.openTree(tree); fail(); } catch (IOException expected) { assertTrue(expected.getMessage().contains("filename")); }
        failure("");
        assertNotNull(documents.openTree(tree));
    }

    @Test public void conflictingMediaIsNotReplacedAndLocallyDeletedMediaRemainsAtOwnerSource() throws Exception {
        selectedFixture();
        Uri cover = DocumentsContract.createDocument(resolver, sourceMedia, "image/png", "owned.png");
        try (OutputStream output = resolver.openOutputStream(cover, "wt")) { output.write(new byte[]{7, 8}); }
        JSONObject selected = documents.openTree(tree);
        File local = documents.resolve(selected.getString("id"));
        File localCover = new File(local, "media/owned.png");
        File backup = snapshot(selected, "Updated without deleting owner media");
        try (OutputStream output = new FileOutputStream(localCover)) { output.write(new byte[]{9, 9}); }
        assertFalse(documents.flush(selected, backup).getBoolean("synced"));
        try (InputStream input = resolver.openInputStream(cover)) { assertEquals(7, input.read()); }
        assertTrue(localCover.delete());
        assertTrue(documents.flush(selected, backup).getBoolean("synced"));
        assertNotNull(child(sourceMedia, "owned.png"));
    }

    @Test public void invalidSqliteAndArbitrarySnapshotPathsAreRejectedWithoutSourceChanges() throws Exception {
        selectedFixture();
        JSONObject selected = documents.openTree(tree);
        assertFalse(documents.flush(selected, scratch).getBoolean("synced"));
        File invalid = new File(documents.resolve(selected.getString("id")), ".sync-snapshot.db");
        try (OutputStream output = new FileOutputStream(invalid)) { output.write(new byte[200]); }
        assertFalse(documents.flush(selected, invalid).getBoolean("synced"));
        assertEquals("Original Árv íz", sourceTitle());
    }

    @Test public void authorizedResourceCapsRemainUnchanged() throws Exception {
        assertEquals(256L * 1024 * 1024, cap("MAX_DB"));
        assertEquals(64L * 1024 * 1024, cap("MAX_MEDIA"));
        assertEquals(1024L * 1024 * 1024, cap("MAX_TOTAL"));
        assertEquals(10000, cap("MAX_ENTRIES"));
        assertEquals(12, cap("MAX_DEPTH"));
    }

    @Test public void byteWorkAccountingAcceptsExactlyOneGiBAndRejectsTheNextByteWithoutAllocatingIt() throws Exception {
        Object budget = newBudget();
        Method bytes = budget.getClass().getDeclaredMethod("bytes", long.class);
        bytes.setAccessible(true);
        long quarter = cap("MAX_DB");
        for (int index = 0; index < 4; index++) invoke(bytes, budget, quarter);
        assertEquals(cap("MAX_TOTAL"), budgetCounter(budget, "bytes"));
        try { invoke(bytes, budget, 1L); fail("The byte after the exact work budget must be rejected"); }
        catch (IOException expected) { assertTrue(expected.getMessage().contains("1 GiB")); }
        // This is the existing work counter, not a claim about a catalog's logical on-disk size.
        assertEquals(cap("MAX_TOTAL") + 1, budgetCounter(budget, "bytes"));
    }

    @Test public void entryWorkAccountingAcceptsTenThousandAndRejectsTheNextEntryWithoutCreatingFiles() throws Exception {
        Object budget = newBudget();
        Method entry = budget.getClass().getDeclaredMethod("entry");
        entry.setAccessible(true);
        for (int index = 0; index < cap("MAX_ENTRIES"); index++) invoke(entry, budget);
        assertEquals(cap("MAX_ENTRIES"), budgetCounter(budget, "entries"));
        try { invoke(entry, budget); fail("The entry after the exact work budget must be rejected"); }
        catch (IOException expected) { assertTrue(expected.getMessage().contains("10000")); }
        assertEquals(cap("MAX_ENTRIES") + 1, budgetCounter(budget, "entries"));
    }

    @Test public void databaseSizeMetadataAcceptsExactCapAndRejectsNextByteWithoutDamagingEitherCatalog() throws Exception {
        selectedFixture();
        String ownerHash = sourceDatabaseDigest();
        // A real provider may report a conservative size; the actual synthetic SQLite body stays small.
        failure("db-size-exact-cap");
        JSONObject selected = documents.openTree(tree);
        File localDb = new File(documents.resolve(selected.getString("id")), "library.db");
        documents.markDirty(selected);
        database(localDb, "Existing private commit survives rejected import");
        String privateHash = digest(localDb);
        failure("db-size-over-cap");
        File rejectedRoot = new File(root, "rejected-db-size-import");
        CatalogDocuments anotherImport = new CatalogDocuments(resolver, rejectedRoot);
        try { anotherImport.openTree(tree); fail("A source database reported one byte over the cap must be rejected"); }
        catch (IOException expected) { assertTrue(expected.getMessage().contains("library.db")); }
        assertEquals(ownerHash, sourceDatabaseDigest());
        assertEquals(privateHash, digest(localDb));
        assertEquals("Existing private commit survives rejected import", title(localDb));
        assertNoImportStaging(rejectedRoot);
        failure("");
    }

    @Test public void sparseDatabaseSnapshotAboveCapIsRejectedBeforeReadingAndPreservesCommittedData() throws Exception {
        selectedFixture();
        JSONObject selected = documents.openTree(tree);
        File backup = snapshot(selected, "Committed private database survives oversized snapshot");
        String ownerHash = sourceDatabaseDigest();
        File localDb = new File(documents.resolve(selected.getString("id")), "library.db");
        String privateHash = digest(localDb);
        long excessive = cap("MAX_DB") + 1;
        sparseWithSentinels(backup, excessive);
        try { CatalogDocuments.validateDatabase(backup); fail("A database one byte above the cap must fail prevalidation"); }
        catch (IOException expected) { assertTrue(expected.getMessage().contains("256 MiB")); }
        assertFalse(documents.flush(selected, backup).getBoolean("synced"));
        assertSparseSentinels(backup, excessive);
        assertEquals(ownerHash, sourceDatabaseDigest());
        assertEquals(privateHash, digest(localDb));
    }

    @Test public void mediaStreamAcceptsExactlySixtyFourMiBAndRejectsTheNextByteWithoutAllocatingAFile() throws Exception {
        Object exactBudget = newBudget();
        Method transfer = CatalogDocuments.class.getDeclaredMethod("transfer", InputStream.class, OutputStream.class,
            long.class, exactBudget.getClass());
        transfer.setAccessible(true);
        long limit = cap("MAX_MEDIA");
        CountedSink exact = new CountedSink();
        invoke(transfer, null, new ZeroStream(limit), exact, limit, exactBudget);
        assertEquals(limit, exact.bytes);
        assertEquals(limit, budgetCounter(exactBudget, "bytes"));
        CountedSink excessive = new CountedSink();
        Object excessiveBudget = newBudget();
        try {
            invoke(transfer, null, new ZeroStream(limit + 1), excessive, limit, excessiveBudget);
            fail("The byte after the exact media file cap must be rejected");
        } catch (IOException expected) { assertTrue(expected.getMessage().contains("supported size")); }
        assertEquals("The excessive byte must not be forwarded", limit, excessive.bytes);
        assertEquals(limit, budgetCounter(excessiveBudget, "bytes"));
    }

    @Test public void sparseMediaAboveCapLeavesOwnerFilesAndPrivateCommitsIntact() throws Exception {
        selectedFixture();
        JSONObject selected = documents.openTree(tree);
        File backup = snapshot(selected, "Committed private change survives oversized media");
        File folder = documents.resolve(selected.getString("id"));
        File localDb = new File(folder, "library.db");
        String ownerHash = sourceDatabaseDigest();
        String privateHash = digest(localDb);
        File excessive = new File(folder, "media/oversized-synthetic.bin");
        long size = cap("MAX_MEDIA") + 1;
        sparseWithSentinels(excessive, size);
        assertFalse(documents.flush(selected, backup).getBoolean("synced"));
        assertEquals(ownerHash, sourceDatabaseDigest());
        assertEquals(privateHash, digest(localDb));
        assertSparseSentinels(excessive, size);
        assertNull(child(sourceMedia, excessive.getName()));
    }

    @Test public void mediaImportAcceptsDepthTwelveAndRejectsThirteenWhilePreservingSourceAndPrivateCopy() throws Exception {
        selectedFixture();
        Uri deepest = sourceMedia;
        for (int level = 1; level <= cap("MAX_DEPTH"); level++) {
            deepest = DocumentsContract.createDocument(resolver, deepest, DocumentsContract.Document.MIME_TYPE_DIR, "level-" + level);
            assertNotNull(deepest);
        }
        Uri marker = DocumentsContract.createDocument(resolver, deepest, "application/octet-stream", "boundary.bin");
        try (OutputStream output = resolver.openOutputStream(marker, "wt")) { output.write(42); }
        JSONObject selected = documents.openTree(tree);
        File privateFolder = documents.resolve(selected.getString("id"));
        File privateDeepest = new File(privateFolder, "media");
        for (int level = 1; level <= cap("MAX_DEPTH"); level++) privateDeepest = new File(privateDeepest, "level-" + level);
        assertEquals(1, new File(privateDeepest, "boundary.bin").length());
        documents.markDirty(selected);
        File localDb = new File(privateFolder, "library.db");
        database(localDb, "Private depth-boundary commit");
        String ownerHash = sourceDatabaseDigest();
        String privateHash = digest(localDb);
        Uri thirteenth = DocumentsContract.createDocument(resolver, deepest, DocumentsContract.Document.MIME_TYPE_DIR, "level-13");
        assertNotNull(thirteenth);
        File rejectedRoot = new File(root, "rejected-depth-import");
        CatalogDocuments anotherImport = new CatalogDocuments(resolver, rejectedRoot);
        try { anotherImport.openTree(tree); fail("Depth thirteen must be rejected"); }
        catch (IOException expected) { assertTrue(expected.getMessage().contains("nesting")); }
        assertEquals(ownerHash, sourceDatabaseDigest());
        assertEquals(privateHash, digest(localDb));
        assertNotNull(child(deepest, "level-13"));
        assertEquals(1, new File(privateDeepest, "boundary.bin").length());
        assertNoImportStaging(rejectedRoot);
    }

    @Test public void mediaFlushAcceptsDepthTwelveAndRejectsThirteenWhileRetainingUnpublishedCommit() throws Exception {
        selectedFixture();
        JSONObject selected = documents.openTree(tree);
        File folder = documents.resolve(selected.getString("id"));
        File deepest = new File(folder, "media");
        for (int level = 1; level <= cap("MAX_DEPTH"); level++) {
            deepest = new File(deepest, "level-" + level);
            assertTrue(deepest.mkdir());
        }
        try (OutputStream output = new FileOutputStream(new File(deepest, "boundary.bin"))) { output.write(42); }
        File backup = snapshot(selected, "Published at depth twelve");
        JSONObject exact = documents.flush(selected, backup);
        assertTrue(exact.toString(), exact.getBoolean("synced"));
        Uri ownerDeepest = sourceMedia;
        for (int level = 1; level <= cap("MAX_DEPTH"); level++) {
            ownerDeepest = child(ownerDeepest, "level-" + level);
            assertNotNull(ownerDeepest);
        }
        assertNotNull(child(ownerDeepest, "boundary.bin"));
        String ownerHash = sourceDatabaseDigest();
        File thirteenth = new File(deepest, "level-13");
        assertTrue(thirteenth.mkdir());
        File marker = new File(thirteenth, "retained.bin");
        try (OutputStream output = new FileOutputStream(marker)) { output.write(99); }
        backup = snapshot(selected, "Unpublished depth-thirteen commit remains private");
        File localDb = new File(folder, "library.db");
        String privateHash = digest(localDb);
        assertFalse(documents.flush(selected, backup).getBoolean("synced"));
        assertEquals(ownerHash, sourceDatabaseDigest());
        assertEquals("Published at depth twelve", sourceTitle());
        assertEquals(privateHash, digest(localDb));
        assertEquals("Unpublished depth-thirteen commit remains private", title(localDb));
        assertEquals(1, marker.length());
        assertNull(child(ownerDeepest, "level-13"));
    }

    @Test public void fullRootRejectsChangedDatabaseBeforeAnyRenameAndPreservesNormalSourceName() throws Exception {
        selectedFixture();
        failure("root-entries-at-cap");
        assertEquals(cap("MAX_ENTRIES"), sourceEntryCount());
        JSONObject selected = documents.openTree(tree);
        File backup = snapshot(selected, "Committed privately while source directory is full");
        File localDb = new File(documents.resolve(selected.getString("id")), "library.db");
        String ownerHash = sourceDatabaseDigest();
        String privateHash = digest(localDb);
        JSONObject rejected = documents.flush(selected, backup);
        assertFalse(rejected.getBoolean("synced"));
        assertEquals(rejected.toString(), "CATALOG_SYNC_CAPACITY", rejected.getString("code"));
        assertNotNull("The original database must retain its ordinary filename", child(sourceRoot, "library.db"));
        assertEquals(ownerHash, sourceDatabaseDigest());
        assertEquals("Original Árv íz", sourceTitle());
        assertEquals(privateHash, digest(localDb));
        assertEquals("Committed privately while source directory is full", title(localDb));
        assertEquals(cap("MAX_ENTRIES"), sourceEntryCount());
        assertNoSourceTransactionDocuments();
        failure("");
    }

    @Test public void rootWithOneTransactionSlotPublishesChangedDatabaseWithoutExceedingListingCap() throws Exception {
        selectedFixture();
        failure("root-entries-one-headroom");
        assertEquals(cap("MAX_ENTRIES") - 1, sourceEntryCount());
        JSONObject selected = documents.openTree(tree);
        File backup = snapshot(selected, "Published with exactly one transaction slot");
        JSONObject published = documents.flush(selected, backup);
        assertTrue(published.toString(), published.getBoolean("synced"));
        assertEquals("Published with exactly one transaction slot", sourceTitle());
        assertEquals(cap("MAX_ENTRIES") - 1, sourceEntryCount());
        assertNoSourceTransactionDocuments();
        failure("");
    }

    private int sourceEntryCount() {
        Uri listing = DocumentsContract.buildChildDocumentsUriUsingTree(tree, DocumentsContract.getDocumentId(sourceRoot));
        try (Cursor cursor = resolver.query(listing, new String[]{DocumentsContract.Document.COLUMN_DISPLAY_NAME}, null, null, null)) {
            assertNotNull(cursor);
            return cursor.getCount();
        }
    }
    private void assertNoSourceTransactionDocuments() {
        Uri listing = DocumentsContract.buildChildDocumentsUriUsingTree(tree, DocumentsContract.getDocumentId(sourceRoot));
        try (Cursor cursor = resolver.query(listing, new String[]{DocumentsContract.Document.COLUMN_DISPLAY_NAME}, null, null, null)) {
            assertNotNull(cursor);
            while (cursor.moveToNext()) {
                String name = cursor.getString(0);
                assertFalse("A capacity rejection must happen before creating or renaming transaction files", name.startsWith(".media-catalog-"));
            }
        }
    }

    private static long cap(String name) throws Exception {
        Field field = CatalogDocuments.class.getDeclaredField(name);
        field.setAccessible(true);
        return field.getLong(null);
    }
    private static Object newBudget() throws Exception {
        Class<?> type = Class.forName(CatalogDocuments.class.getName() + "$Budget");
        Constructor<?> constructor = type.getDeclaredConstructor();
        constructor.setAccessible(true);
        return constructor.newInstance();
    }
    private static long budgetCounter(Object budget, String name) throws Exception {
        Field field = budget.getClass().getDeclaredField(name);
        field.setAccessible(true);
        return field.getLong(budget);
    }
    private static Object invoke(Method method, Object target, Object... arguments) throws Exception {
        try { return method.invoke(target, arguments); }
        catch (InvocationTargetException error) {
            Throwable cause = error.getCause();
            if (cause instanceof Exception) throw (Exception) cause;
            if (cause instanceof Error) throw (Error) cause;
            throw error;
        }
    }
    private String sourceDatabaseDigest() throws Exception {
        Uri current = child(sourceRoot, "library.db");
        assertNotNull(current);
        MessageDigest digest = MessageDigest.getInstance("SHA-256");
        try (InputStream input = resolver.openInputStream(current)) {
            assertNotNull(input);
            byte[] buffer = new byte[8192];
            for (int count; (count = input.read(buffer)) != -1;) digest.update(buffer, 0, count);
        }
        StringBuilder result = new StringBuilder();
        for (byte value : digest.digest()) result.append(Character.forDigit((value >>> 4) & 15, 16)).append(Character.forDigit(value & 15, 16));
        return result.toString();
    }
    private static void sparseWithSentinels(File file, long size) throws Exception {
        try (RandomAccessFile output = new RandomAccessFile(file, "rw")) {
            output.setLength(size);
            output.seek(0);
            output.writeInt(0x12345678);
            output.seek(size - 1);
            output.write(0x5a);
        }
    }
    private static void assertSparseSentinels(File file, long size) throws Exception {
        assertEquals(size, file.length());
        try (RandomAccessFile input = new RandomAccessFile(file, "r")) {
            assertEquals(0x12345678, input.readInt());
            input.seek(size - 1);
            assertEquals(0x5a, input.read());
        }
    }
    private static void assertNoImportStaging(File directory) {
        File[] entries = directory.listFiles();
        assertNotNull(entries);
        for (File entry : entries) assertFalse("A rejected import must not leave a partial mirror", entry.getName().startsWith(".import-"));
    }
    private static final class ZeroStream extends InputStream {
        private long remaining;
        ZeroStream(long size) { remaining = size; }
        @Override public int read() { if (remaining == 0) return -1; remaining--; return 0; }
        @Override public int read(byte[] buffer, int offset, int length) {
            if (length == 0) return 0;
            if (remaining == 0) return -1;
            int count = (int) Math.min(remaining, length);
            java.util.Arrays.fill(buffer, offset, offset + count, (byte) 0);
            remaining -= count;
            return count;
        }
    }
    private static final class CountedSink extends OutputStream {
        long bytes;
        @Override public void write(int value) { bytes++; }
        @Override public void write(byte[] buffer, int offset, int length) { bytes += length; }
    }

    private static void remove(File file) throws Exception {
        if (file.isDirectory()) {
            File[] children = file.listFiles();
            if (children != null) for (File child : children) { assertEquals(file.getCanonicalFile(), child.getCanonicalFile().getParentFile()); remove(child); }
        }
        assertTrue(file.delete());
    }
}
