package io.gitjoe.mediacatalog;

import android.content.ContentResolver;
import android.content.Context;
import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;
import android.net.Uri;
import android.provider.DocumentsContract;
import android.util.AtomicFile;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.Arrays;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import org.json.JSONException;
import org.json.JSONObject;
import org.json.JSONArray;

/** App-owned SQLite working directories plus guarded write-through to an explicitly chosen SAF tree. */
final class CatalogDocuments {
    private static final String METADATA = ".catalog-origin-v1.json";
    private static final long MAX_DB = 256L * 1024 * 1024;
    private static final long MAX_MEDIA = 64L * 1024 * 1024;
    private static final long MAX_TOTAL = 1024L * 1024 * 1024;
    private static final int MAX_ENTRIES = 10000;
    private static final int MAX_DEPTH = 12;
    private final ContentResolver resolver;
    private final File root;
    private final Set<String> checkedOrigins = new HashSet<>();

    CatalogDocuments(Context context) throws IOException {
        this(context.getContentResolver(), new File(context.getFilesDir(), "catalogs"));
    }

    CatalogDocuments(ContentResolver resolver, File root) throws IOException {
        this.resolver = resolver;
        this.root = root.getCanonicalFile();
        directory(this.root);
    }

    synchronized JSONObject create(String name) throws IOException {
        String clean = CatalogStore.label(name);
        String id = UUID.randomUUID().toString();
        File folder = new File(root, id);
        directory(folder);
        directory(new File(folder, "media"));
        // Produce a real SQLite header immediately. The shared runtime owns all domain schema.
        try (SQLiteDatabase database = SQLiteDatabase.openOrCreateDatabase(new File(folder, "library.db"), null)) {
            database.execSQL("VACUUM");
        } catch (RuntimeException error) { throw asIo("The new catalog database could not be created.", error); }
        JSONObject metadata = new JSONObject();
        CatalogStore.put(metadata, "version", 1);
        CatalogStore.put(metadata, "name", clean);
        CatalogStore.put(metadata, "synced", true);
        writeMetadata(folder, metadata);
        return descriptor(id, clean);
    }

    synchronized JSONObject newCatalog(String name) throws IOException { return create(name); }

    /** All managed projects remain openable after they leave the recent-history list. */
    synchronized JSONArray listCatalogs() throws IOException {
        File[] folders = root.listFiles();
        if (folders == null) throw new IOException("The catalog list is unavailable. Existing catalogs were preserved.");
        java.util.List<JSONObject> catalogs = new java.util.ArrayList<>();
        for (File folder : folders) {
            if (!folder.isDirectory() || !folder.getName().matches("[0-9a-f-]{36}")) continue;
            if (catalogs.size() >= 10000) throw new IOException("The catalog list exceeds its safe size limit.");
            try {
                File selected = resolve(folder.getName());
                catalogs.add(descriptor(folder.getName(), readMetadata(selected).optString("name")));
            } catch (IOException error) {
                // Keep an unavailable project visible; opening it reports the
                // original error instead of replacing or silently hiding it.
                catalogs.add(descriptor(folder.getName(), "Nem olvasható katalógus"));
            }
        }
        catalogs.sort((a, b) -> a.optString("name").compareToIgnoreCase(b.optString("name")));
        JSONArray result = new JSONArray();
        for (JSONObject catalog : catalogs) result.put(catalog);
        return result;
    }

    synchronized File resolve(String id) throws IOException {
        File folder = new File(root, CatalogStore.catalogId(id));
        if (!folder.getCanonicalFile().equals(folder) || !folder.isDirectory() || !root.equals(folder.getParentFile())) {
            throw new IOException("The local catalog is unavailable. Open its folder again.");
        }
        readMetadata(folder);
        return folder;
    }

    /** The caller obtains and persists the user's read/write URI grant before calling this. */
    synchronized JSONObject openTree(Uri supplied) throws IOException {
        Uri tree = canonicalTree(supplied);
        String id = UUID.nameUUIDFromBytes(("media-catalog:saf:v1:" + tree).getBytes(StandardCharsets.UTF_8)).toString();
        File folder = new File(root, id);
        if (folder.exists()) {
            folder = resolve(id);
            JSONObject metadata = readMetadata(folder);
            if (!tree.toString().equals(metadata.optString("tree"))) throw new IOException("Catalog origin does not match its saved working copy.");
            recover(folder, metadata, tree);
            Map<String, Doc> documents = children(tree, treeRoot(tree), new Budget());
            requireQuiescent(documents);
            Doc database = database(documents);
            if (!metadata.optString("db_hash").equals(hash(database.uri, MAX_DB, null))) {
                throw new IOException("The selected catalog changed outside this app. The local working copy is preserved; resolve the conflict before writing.");
            }
            // A committed private WAL must survive force-stop and be read with its working database.
            validateDatabase(new File(folder, "library.db"), false);
            checkedOrigins.add(id);
            return descriptor(id, metadata.optString("name"));
        }
        File staging = new File(root, ".import-" + UUID.randomUUID());
        directory(staging);
        try {
            Budget budget = new Budget();
            Uri parent = treeRoot(tree);
            Map<String, Doc> documents = children(tree, parent, budget);
            requireQuiescent(documents);
            Doc database = database(documents);
            File localDb = new File(staging, "library.db");
            copyFrom(database.uri, localDb, MAX_DB, budget);
            validateDatabase(localDb);
            File media = new File(staging, "media");
            directory(media);
            Doc sourceMedia = documents.get("media");
            if (sourceMedia != null) {
                if (!sourceMedia.directory) throw new IOException("The selected catalog's media entry is not a folder.");
                copyTree(tree, sourceMedia.uri, media, budget, new HashSet<>(), 0);
            }
            JSONObject metadata = new JSONObject();
            CatalogStore.put(metadata, "version", 1);
            CatalogStore.put(metadata, "name", CatalogStore.label(query(tree, parent).name));
            CatalogStore.put(metadata, "tree", tree.toString());
            CatalogStore.put(metadata, "db_hash", hash(localDb, MAX_DB));
            CatalogStore.put(metadata, "synced", true);
            writeMetadata(staging, metadata);
            // Reject sources that changed while the consistent, non-WAL copy was being prepared.
            Map<String, Doc> after = children(tree, parent, new Budget());
            requireQuiescent(after);
            if (!metadata.optString("db_hash").equals(hash(database(after).uri, MAX_DB, null))) {
                throw new IOException("The selected database changed while opening. Close other writers and try again.");
            }
            if (!staging.renameTo(folder)) throw new IOException("The catalog working copy could not be saved.");
            checkedOrigins.add(id);
            return descriptor(id, metadata.optString("name"));
        } catch (IOException | RuntimeException error) {
            removeOwned(staging);
            throw asIo("The selected catalog could not be opened. Its source files were preserved.", error);
        }
    }

    synchronized void markDirty(JSONObject descriptor) throws IOException {
        File folder = localFolder(descriptor);
        JSONObject metadata = readMetadata(folder);
        if (!metadata.has("tree")) return;
        observeOrigin(folder, metadata);
        if ("CATALOG_SYNC_CONFLICT".equals(metadata.optString("code"))) {
            throw new IOException(metadata.optString("message"));
        }
        dirtyMetadata(folder, metadata);
    }

    private static void dirtyMetadata(File folder, JSONObject metadata) throws IOException {
        CatalogStore.put(metadata, "synced", false);
        CatalogStore.put(metadata, "code", "CATALOG_SYNC_PENDING");
        CatalogStore.put(metadata, "message", "Changes are saved on this device and are awaiting the selected folder.");
        writeMetadata(folder, metadata);
    }

    synchronized JSONObject syncStatus(JSONObject descriptor) throws IOException {
        File folder = localFolder(descriptor);
        JSONObject metadata = readMetadata(folder);
        if (metadata.has("tree") && checkedOrigins.add(folder.getName())) observeOrigin(folder, metadata);
        return status(metadata.optBoolean("synced", false), metadata.optString("code", "CATALOG_SYNC_PENDING"),
            metadata.optString("message", "Changes are saved on this device and are awaiting the selected folder."));
    }

    synchronized boolean requiresPublication(JSONObject descriptor) throws IOException {
        return readMetadata(localFolder(descriptor)).has("tree");
    }

    /** A Python SQLite backup, never a raw copy of the live database, is the publication boundary. */
    synchronized JSONObject flush(JSONObject descriptor, File snapshot) throws IOException {
        File folder = localFolder(descriptor);
        JSONObject metadata = readMetadata(folder);
        if (!metadata.has("tree")) return status(true, "", "");
        dirtyMetadata(folder, metadata);
        try {
            File expected = new File(folder, ".sync-snapshot.db");
            if (snapshot == null || !snapshot.getCanonicalFile().equals(expected) || snapshot.equals(new File(folder, "library.db"))) {
                throw new IOException("A consistent private SQLite backup is required before folder synchronization.");
            }
            validateDatabase(snapshot);
            String targetHash = hash(snapshot, MAX_DB);
            // Keep a durable recovery snapshot even if the document provider later becomes unavailable.
            copyLocal(snapshot, new File(folder, ".sync-recovery.db"), MAX_DB);
            Uri tree = canonicalTree(Uri.parse(metadata.optString("tree")));
            recover(folder, metadata, tree);
            Uri parent = treeRoot(tree);
            Budget budget = new Budget();
            Map<String, Doc> documents = children(tree, parent, budget);
            requireQuiescent(documents);
            Doc database = database(documents);
            String originalHash = hash(database.uri, MAX_DB, budget);
            if (!originalHash.equals(metadata.optString("db_hash"))) {
                return failure(folder, metadata, "CATALOG_SYNC_CONFLICT", "The selected database changed outside this app. Local changes are preserved; resolve the conflict before writing.");
            }
            Doc media = documents.get("media");
            if (media == null) media = createDocument(tree, parent, "media", DocumentsContract.Document.MIME_TYPE_DIR);
            if (!media.directory) throw new IOException("The selected catalog's media entry is not a folder.");
            publishMedia(tree, media.uri, new File(folder, "media"), budget, 0);
            // Recheck just before replacing the source database, after media publication.
            documents = children(tree, parent, new Budget());
            requireQuiescent(documents);
            database = database(documents);
            if (!originalHash.equals(hash(database.uri, MAX_DB, null))) {
                return failure(folder, metadata, "CATALOG_SYNC_CONFLICT", "The selected database changed during synchronization. Local changes are preserved.");
            }
            if (!targetHash.equals(originalHash)) {
                // One additional document is needed until the verified database
                // replacement is committed. Keep recovery inside the same cap.
                if (documents.size() >= MAX_ENTRIES) {
                    return failure(folder, metadata, "CATALOG_SYNC_CAPACITY", "The selected folder has no bounded space for a recovery document. Its database was not renamed; changes remain saved on this device.");
                }
                if ((database.flags & DocumentsContract.Document.FLAG_SUPPORTS_RENAME) == 0) {
                    return failure(folder, metadata, "CATALOG_SYNC_PROVIDER_UNSUPPORTED", "This storage provider cannot safely replace the database. Local changes are saved on this device.");
                }
                copyFrom(database.uri, new File(folder, ".external-recovery.db"), MAX_DB, null);
                String token = UUID.randomUUID().toString();
                String temporaryName = ".media-catalog-" + token + ".pending.db";
                String previousName = ".media-catalog-" + token + ".previous.db";
                JSONObject transaction = new JSONObject();
                CatalogStore.put(transaction, "temporary", temporaryName);
                CatalogStore.put(transaction, "previous", previousName);
                CatalogStore.put(transaction, "target_hash", targetHash);
                CatalogStore.put(transaction, "base_hash", originalHash);
                CatalogStore.put(metadata, "transaction", transaction);
                writeMetadata(folder, metadata);
                Doc temporary = createDocument(tree, parent, temporaryName, "application/vnd.sqlite3");
                writeDocument(temporary.uri, snapshot);
                if (!targetHash.equals(hash(temporary.uri, MAX_DB, null))) throw new IOException("The storage provider did not retain the complete database.");
                if (!originalHash.equals(hash(database.uri, MAX_DB, null))) throw new SyncProblem("CATALOG_SYNC_CONFLICT", "The selected database changed before replacement. Local changes are preserved; resolve the conflict before writing.");
                rename(tree, database.uri, previousName);
                rename(tree, temporary.uri, "library.db");
                Map<String, Doc> committed = children(tree, parent, new Budget());
                if (!targetHash.equals(hash(database(committed).uri, MAX_DB, null))) throw new IOException("The replaced database could not be verified.");
                CatalogStore.put(metadata, "db_hash", targetHash);
                metadata.remove("transaction");
                // Persist the confirmed source hash before removing only our own rollback document.
                writeMetadata(folder, metadata);
                Doc previous = committed.get(previousName);
                if (previous != null) {
                    try { DocumentsContract.deleteDocument(resolver, previous.uri); }
                    catch (IOException | RuntimeException ignored) { /* Private recovery and provider rollback remain safe. */ }
                }
            }
            CatalogStore.put(metadata, "synced", true);
            metadata.remove("code");
            metadata.remove("message");
            writeMetadata(folder, metadata);
            return status(true, "", "");
        } catch (IOException | RuntimeException error) {
            // A restart can finish or roll back an interrupted rename from the durable transaction.
            try {
                if (metadata.has("tree")) recover(folder, metadata, canonicalTree(Uri.parse(metadata.optString("tree"))));
            } catch (IOException | RuntimeException ignored) { /* Preserve transaction for the next retry. */ }
            if (error instanceof SyncProblem) return failure(folder, metadata, ((SyncProblem) error).code, error.getMessage());
            return failure(folder, metadata, "CATALOG_SYNC_PENDING", "The selected folder could not be synchronized. All committed changes remain saved on this device. Reopen the folder and retry.");
        }
    }

    /** A positive mismatch blocks writes; a disconnected provider leaves the private catalog usable. */
    private void observeOrigin(File folder, JSONObject metadata) throws IOException {
        checkedOrigins.add(folder.getName());
        try {
            Uri tree = canonicalTree(Uri.parse(metadata.optString("tree")));
            recover(folder, metadata, tree);
            Map<String, Doc> entries = children(tree, treeRoot(tree), new Budget());
            requireQuiescent(entries);
            String actual = hash(database(entries).uri, MAX_DB, null);
            if (!actual.equals(metadata.optString("db_hash"))) {
                failure(folder, metadata, "CATALOG_SYNC_CONFLICT", "The selected database changed outside this app. Local changes are preserved; resolve the conflict before writing.");
            } else if ("CATALOG_SYNC_CONFLICT".equals(metadata.optString("code"))) {
                dirtyMetadata(folder, metadata);
            }
        } catch (IOException | RuntimeException error) {
            // Access loss must not turn a durable local catalog into an unavailable remote service.
            if (!"CATALOG_SYNC_CONFLICT".equals(metadata.optString("code"))) {
                failure(folder, metadata, "CATALOG_SYNC_PENDING", "The selected folder is unavailable or has an active SQLite journal. Local changes remain saved on this device.");
            }
        }
    }

    private void recover(File folder, JSONObject metadata, Uri tree) throws IOException {
        JSONObject transaction = metadata.optJSONObject("transaction");
        if (transaction == null) return;
        String temporaryName = transaction.optString("temporary");
        String previousName = transaction.optString("previous");
        if (!temporaryName.matches("\\.media-catalog-[0-9a-f-]{36}\\.pending\\.db")
            || !previousName.matches("\\.media-catalog-[0-9a-f-]{36}\\.previous\\.db")) throw new IOException("Invalid catalog recovery record.");
        Map<String, Doc> documents = children(tree, treeRoot(tree), new Budget());
        requireQuiescent(documents);
        Doc current = documents.get("library.db");
        Doc previous = documents.get(previousName);
        if (current == null && previous != null && transaction.optString("base_hash").equals(hash(previous.uri, MAX_DB, null))) {
            current = rename(tree, previous.uri, "library.db");
        }
        if (current == null || current.directory) throw new IOException("The selected folder needs database recovery. Its local working copy is preserved.");
        String actual = hash(current.uri, MAX_DB, null);
        if (actual.equals(transaction.optString("target_hash"))) CatalogStore.put(metadata, "db_hash", actual);
        else if (!actual.equals(transaction.optString("base_hash"))) throw new IOException("The selected database conflicts with an interrupted synchronization.");
        metadata.remove("transaction");
        CatalogStore.put(metadata, "synced", false);
        writeMetadata(folder, metadata);
        // Only documents whose names were generated and durably recorded by this app are removable.
        for (String name : new String[]{temporaryName, previousName}) {
            Doc owned = documents.get(name);
            if (owned != null && !owned.uri.equals(current.uri)) {
                try { DocumentsContract.deleteDocument(resolver, owned.uri); }
                catch (IOException | RuntimeException ignored) { /* Retain orphaned rollback rather than risking owner files. */ }
            }
        }
    }

    private void publishMedia(Uri tree, Uri parent, File directory, Budget budget, int depth) throws IOException {
        if (depth > MAX_DEPTH) throw new IOException("The media folder is too deeply nested.");
        Map<String, Doc> existing = children(tree, parent, budget);
        File[] files = directory.listFiles();
        if (files == null) throw new IOException("The private media folder is unavailable.");
        for (File file : files) {
            validName(file.getName());
            if (!file.getCanonicalFile().equals(file)) throw new IOException("Media links are not supported.");
            budget.entry();
            Doc target = existing.get(file.getName());
            if (file.isDirectory()) {
                if (depth >= MAX_DEPTH) throw new SyncProblem("CATALOG_SYNC_CAPACITY", "The media folder exceeds the supported nesting depth (12). Existing source files and local changes are preserved.");
                if (target == null) target = createDocument(tree, parent, file.getName(), DocumentsContract.Document.MIME_TYPE_DIR);
                if (!target.directory) throw new IOException("A media file conflicts with a folder in the selected catalog.");
                publishMedia(tree, target.uri, file, budget, depth + 1);
            } else if (file.isFile()) {
                String localHash = hash(file, MAX_MEDIA);
                if (target != null) {
                    // Covers use unique names. Preserve every pre-existing owner file, including externally edited media.
                    if (target.directory || !localHash.equals(hash(target.uri, MAX_MEDIA, budget))) throw new SyncProblem("CATALOG_SYNC_MEDIA_CONFLICT", "A media file in the selected folder conflicts with this device. Both copies were preserved; resolve the conflicting file before retrying.");
                    continue;
                }
                String temporaryName = ".media-catalog-" + UUID.randomUUID() + ".pending";
                if (existing.size() >= MAX_ENTRIES) throw new SyncProblem("CATALOG_SYNC_CAPACITY", "The media folder has no bounded space for a verified temporary copy. Existing source files and local changes are preserved.");
                Doc temporary = createDocument(tree, parent, temporaryName, "application/octet-stream");
                try {
                    writeDocument(temporary.uri, file);
                    if (!localHash.equals(hash(temporary.uri, MAX_MEDIA, budget))) throw new IOException("A media copy could not be verified.");
                    if (children(tree, parent, new Budget()).containsKey(file.getName())) throw new SyncProblem("CATALOG_SYNC_MEDIA_CONFLICT", "A media file appeared during synchronization. Both copies were preserved; resolve the conflicting file before retrying.");
                    Doc published = rename(tree, temporary.uri, file.getName());
                    existing.put(file.getName(), published);
                } catch (IOException | RuntimeException error) {
                    try { DocumentsContract.deleteDocument(resolver, temporary.uri); }
                    catch (IOException | RuntimeException ignored) { /* Keep only our incomplete document if cleanup is unavailable. */ }
                    throw error;
                }
            } else throw new IOException("The private media folder contains an unsupported entry.");
        }
        // Files removed from the local catalog are intentionally never deleted from owner storage.
    }

    private void copyTree(Uri tree, Uri parent, File target, Budget budget, Set<String> visited, int depth) throws IOException {
        if (depth > MAX_DEPTH || !visited.add(DocumentsContract.getDocumentId(parent))) throw new IOException("The media folder contains a cycle or excessive nesting.");
        for (Doc entry : children(tree, parent, budget).values()) {
            File child = new File(target, entry.name);
            if (!child.getCanonicalFile().getParentFile().equals(target)) throw new IOException("The media folder contains an invalid path.");
            if (entry.directory) {
                directory(child);
                copyTree(tree, entry.uri, child, budget, visited, depth + 1);
            } else {
                copyFrom(entry.uri, child, MAX_MEDIA, budget);
                if (!hash(child, MAX_MEDIA).equals(hash(entry.uri, MAX_MEDIA, budget))) {
                    throw new IOException("A media file changed while opening. Close other writers and try again.");
                }
            }
        }
    }

    private Map<String, Doc> children(Uri tree, Uri parent, Budget budget) throws IOException {
        Map<String, Doc> result = new HashMap<>();
        Uri uri = DocumentsContract.buildChildDocumentsUriUsingTree(tree, DocumentsContract.getDocumentId(parent));
        try (Cursor cursor = resolver.query(uri, projection(), null, null, null)) {
            if (cursor == null) throw new IOException("The selected folder is unavailable.");
            while (cursor.moveToNext()) {
                budget.entry();
                Doc entry = fromCursor(tree, cursor);
                if (result.put(entry.name, entry) != null) throw new IOException("The selected folder contains duplicate names.");
            }
        } catch (RuntimeException error) { throw asIo("The selected folder is unavailable. Grant access again using Open catalog.", error); }
        return result;
    }

    private Doc query(Uri tree, Uri uri) throws IOException {
        try (Cursor cursor = resolver.query(uri, projection(), null, null, null)) {
            if (cursor == null || !cursor.moveToFirst()) throw new IOException("The selected folder is unavailable.");
            return fromCursor(tree, cursor);
        } catch (RuntimeException error) { throw asIo("The selected folder is unavailable.", error); }
    }

    private Doc fromCursor(Uri tree, Cursor cursor) throws IOException {
        String id = cursor.getString(cursor.getColumnIndexOrThrow(DocumentsContract.Document.COLUMN_DOCUMENT_ID));
        String name = cursor.getString(cursor.getColumnIndexOrThrow(DocumentsContract.Document.COLUMN_DISPLAY_NAME));
        validName(name);
        String mime = cursor.getString(cursor.getColumnIndexOrThrow(DocumentsContract.Document.COLUMN_MIME_TYPE));
        int sizeIndex = cursor.getColumnIndexOrThrow(DocumentsContract.Document.COLUMN_SIZE);
        long size = cursor.isNull(sizeIndex) ? -1 : cursor.getLong(sizeIndex);
        int flags = cursor.getInt(cursor.getColumnIndexOrThrow(DocumentsContract.Document.COLUMN_FLAGS));
        if (id == null || id.isEmpty() || id.length() > 8192) throw new IOException("The selected folder contains an invalid document.");
        return new Doc(DocumentsContract.buildDocumentUriUsingTree(tree, id), name, DocumentsContract.Document.MIME_TYPE_DIR.equals(mime), size, flags);
    }

    private Doc createDocument(Uri tree, Uri parent, String name, String mime) throws IOException {
        validName(name);
        Uri created = DocumentsContract.createDocument(resolver, parent, mime, name);
        if (created == null) throw new IOException("The storage provider could not create a catalog file.");
        Doc result = query(tree, created);
        if (!name.equals(result.name) || DocumentsContract.Document.MIME_TYPE_DIR.equals(mime) != result.directory) throw new IOException("The storage provider changed a catalog filename.");
        return result;
    }

    private Doc rename(Uri tree, Uri document, String name) throws IOException {
        validName(name);
        Uri renamed = DocumentsContract.renameDocument(resolver, document, name);
        if (renamed == null) throw new IOException("The storage provider cannot safely rename catalog files.");
        Doc result = query(tree, renamed);
        if (!name.equals(result.name)) throw new IOException("The storage provider changed a catalog filename.");
        return result;
    }

    private void writeDocument(Uri target, File source) throws IOException {
        try (InputStream input = new FileInputStream(source); OutputStream output = resolver.openOutputStream(target, "wt")) {
            if (output == null) throw new IOException("The selected folder is read-only or unavailable.");
            transfer(input, output, Math.max(MAX_DB, MAX_MEDIA), null);
            output.flush();
        }
    }

    private void copyFrom(Uri source, File destination, long limit, Budget budget) throws IOException {
        try (InputStream input = resolver.openInputStream(source)) {
            if (input == null) throw new IOException("A selected catalog file is unavailable.");
            atomicCopy(input, destination, limit, budget);
        }
    }

    private static void copyLocal(File source, File destination, long limit) throws IOException {
        try (InputStream input = new FileInputStream(source)) { atomicCopy(input, destination, limit, null); }
    }

    private static void atomicCopy(InputStream input, File destination, long limit, Budget budget) throws IOException {
        AtomicFile file = new AtomicFile(destination);
        FileOutputStream output = null;
        try {
            output = file.startWrite();
            transfer(input, output, limit, budget);
            file.finishWrite(output);
        } catch (IOException | RuntimeException error) {
            if (output != null) file.failWrite(output);
            throw error;
        }
    }

    private static void transfer(InputStream input, OutputStream output, long limit, Budget budget) throws IOException {
        byte[] buffer = new byte[64 * 1024];
        long total = 0;
        for (int count; (count = input.read(buffer)) != -1;) {
            total += count;
            if (total > limit) throw new IOException("A catalog file exceeds the supported size.");
            if (budget != null) budget.bytes(count);
            output.write(buffer, 0, count);
        }
    }

    static void validateDatabase(File file) throws IOException {
        validateDatabase(file, true);
    }

    private static void validateDatabase(File file, boolean requireNoJournal) throws IOException {
        if (!file.isFile() || file.length() < 100 || file.length() > MAX_DB) throw new IOException("Choose a valid SQLite library.db file (up to 256 MiB).");
        byte[] header = new byte[16];
        try (InputStream input = new FileInputStream(file)) {
            int read = 0;
            while (read < header.length) { int count = input.read(header, read, header.length - read); if (count < 0) break; read += count; }
        }
        if (!Arrays.equals(header, "SQLite format 3\000".getBytes(StandardCharsets.US_ASCII))) throw new IOException("The selected library.db is not a SQLite database.");
        for (String suffix : new String[]{"-wal", "-journal"}) {
            File sidecar = new File(file.getPath() + suffix);
            if (requireNoJournal && sidecar.exists() && sidecar.length() > 0) throw new IOException("Close the catalog's other writer and checkpoint SQLite before opening its folder.");
        }
        try (SQLiteDatabase database = SQLiteDatabase.openDatabase(file.getPath(), null, SQLiteDatabase.OPEN_READONLY);
             Cursor cursor = database.rawQuery("PRAGMA quick_check(1)", null)) {
            if (!cursor.moveToFirst() || !"ok".equals(cursor.getString(0))) throw new IOException("The selected SQLite database failed its integrity check.");
        } catch (RuntimeException error) { throw asIo("The selected SQLite database could not be opened safely.", error); }
    }

    private static void requireQuiescent(Map<String, Doc> entries) throws IOException {
        for (String name : new String[]{"library.db-wal", "library.db-journal"}) {
            Doc sidecar = entries.get(name);
            if (sidecar != null && sidecar.size != 0) throw new IOException("The selected catalog has an active SQLite journal. Close its other writer and checkpoint it before opening.");
        }
    }

    private static Doc database(Map<String, Doc> entries) throws IOException {
        Doc database = entries.get("library.db");
        if (database == null || database.directory || database.size > MAX_DB) throw new IOException("Choose a catalog folder containing library.db and its media folder.");
        return database;
    }

    private File localFolder(JSONObject descriptor) throws IOException {
        if (descriptor == null || !"local".equals(descriptor.optString("mode"))) throw new IOException("Choose a local catalog.");
        return resolve(descriptor.optString("id", null));
    }

    private static JSONObject descriptor(String id, String name) throws IOException {
        JSONObject result = new JSONObject();
        CatalogStore.put(result, "mode", "local");
        CatalogStore.put(result, "id", id);
        CatalogStore.put(result, "name", name);
        CatalogStore.put(result, "path", name);
        CatalogStore.put(result, "page", "home");
        return result;
    }

    private static Uri canonicalTree(Uri supplied) throws IOException {
        try {
            if (supplied == null || !"content".equals(supplied.getScheme()) || supplied.getAuthority() == null
                || supplied.getAuthority().contains("@") || supplied.getQuery() != null || supplied.getFragment() != null
                || supplied.toString().length() > 16384 || !DocumentsContract.isTreeUri(supplied)) throw new IllegalArgumentException();
            return DocumentsContract.buildTreeDocumentUri(supplied.getAuthority(), DocumentsContract.getTreeDocumentId(supplied));
        } catch (RuntimeException error) { throw new IOException("Choose a catalog folder with the Android folder picker."); }
    }

    private static Uri treeRoot(Uri tree) { return DocumentsContract.buildDocumentUriUsingTree(tree, DocumentsContract.getTreeDocumentId(tree)); }
    private static String[] projection() { return new String[]{DocumentsContract.Document.COLUMN_DOCUMENT_ID, DocumentsContract.Document.COLUMN_DISPLAY_NAME,
        DocumentsContract.Document.COLUMN_MIME_TYPE, DocumentsContract.Document.COLUMN_SIZE, DocumentsContract.Document.COLUMN_FLAGS}; }

    private String hash(Uri source, long limit, Budget budget) throws IOException {
        try (InputStream input = resolver.openInputStream(source)) {
            if (input == null) throw new IOException("A selected catalog file is unavailable.");
            return hash(input, limit, budget);
        }
    }
    private static String hash(File source, long limit) throws IOException {
        try (InputStream input = new FileInputStream(source)) { return hash(input, limit, null); }
    }
    private static String hash(InputStream input, long limit, Budget budget) throws IOException {
        try {
            MessageDigest digest = MessageDigest.getInstance("SHA-256");
            long total = 0;
            byte[] buffer = new byte[64 * 1024];
            for (int count; (count = input.read(buffer)) != -1;) {
                total += count;
                if (total > limit) throw new IOException("A catalog file exceeds the supported size.");
                if (budget != null) budget.bytes(count);
                digest.update(buffer, 0, count);
            }
            StringBuilder result = new StringBuilder(64);
            for (byte value : digest.digest()) result.append(Character.forDigit((value >>> 4) & 15, 16)).append(Character.forDigit(value & 15, 16));
            return result.toString();
        } catch (NoSuchAlgorithmException error) { throw new IOException("File integrity verification is unavailable.", error); }
    }

    private static JSONObject readMetadata(File folder) throws IOException {
        AtomicFile file = new AtomicFile(new File(folder, METADATA));
        byte[] raw = file.readFully();
        if (raw.length > 32 * 1024) throw new IOException("The catalog origin record is invalid.");
        try {
            JSONObject metadata = new JSONObject(new String(raw, StandardCharsets.UTF_8));
            if (metadata.optInt("version") != 1 || !metadata.has("name")) throw new IOException("The catalog origin record is invalid.");
            CatalogStore.label(metadata.optString("name"));
            return metadata;
        } catch (JSONException error) { throw new IOException("The catalog origin record is invalid.", error); }
    }
    private static void writeMetadata(File folder, JSONObject metadata) throws IOException {
        AtomicFile file = new AtomicFile(new File(folder, METADATA));
        FileOutputStream output = null;
        try {
            output = file.startWrite();
            output.write(metadata.toString().getBytes(StandardCharsets.UTF_8));
            file.finishWrite(output);
        } catch (IOException | RuntimeException error) {
            if (output != null) file.failWrite(output);
            throw error;
        }
    }
    private static JSONObject failure(File folder, JSONObject metadata, String code, String message) throws IOException {
        CatalogStore.put(metadata, "synced", false);
        CatalogStore.put(metadata, "code", code);
        CatalogStore.put(metadata, "message", message);
        writeMetadata(folder, metadata);
        return status(false, code, message);
    }
    private static JSONObject status(boolean synced, String code, String message) throws IOException {
        JSONObject result = new JSONObject();
        CatalogStore.put(result, "synced", synced);
        if (!synced) { CatalogStore.put(result, "code", code); CatalogStore.put(result, "message", message); }
        return result;
    }
    private static void directory(File folder) throws IOException {
        if (!folder.isDirectory() && !folder.mkdirs()) throw new IOException("The private catalog folder could not be created.");
    }
    private static void validName(String name) throws IOException {
        if (name == null || name.isEmpty() || name.length() > 240 || ".".equals(name) || "..".equals(name)
            || name.indexOf('/') >= 0 || name.indexOf('\\') >= 0 || name.codePoints().anyMatch(c -> Character.isISOControl(c))) throw new IOException("The selected catalog contains an unsafe filename.");
    }
    private void removeOwned(File folder) throws IOException {
        if (!folder.getCanonicalFile().getParentFile().equals(root) || !folder.getName().startsWith(".import-")) return;
        removeStagingChildren(folder);
    }
    private static void removeStagingChildren(File file) throws IOException {
        if (file.isDirectory()) {
            File[] children = file.listFiles();
            if (children != null) for (File child : children) {
                if (!child.getCanonicalFile().getParentFile().equals(file)) throw new IOException("An import staging path is invalid.");
                removeStagingChildren(child);
            }
        }
        if (file.exists() && !file.delete()) throw new IOException("The incomplete private import could not be removed.");
    }
    private static IOException asIo(String message, Exception error) { return error instanceof IOException ? (IOException) error : new IOException(message, error); }
    private static final class Budget {
        int entries;
        long bytes;
        void entry() throws IOException { if (++entries > MAX_ENTRIES) throw new SyncProblem("CATALOG_SYNC_CAPACITY", "This folder operation exceeds its 10000 processed-entry verification limit; matching local and external entries are both counted. Existing source files and local changes are preserved."); }
        void bytes(long count) throws IOException { bytes += count; if (bytes > MAX_TOTAL) throw new SyncProblem("CATALOG_SYNC_CAPACITY", "This folder operation exceeds its 1 GiB verification-byte budget; copied and verified media can be counted twice. Existing source files and local changes are preserved."); }
    }
    private static final class SyncProblem extends IOException {
        private static final long serialVersionUID = 1L;
        final String code;
        SyncProblem(String code, String message) { super(message); this.code = code; }
    }
    private static final class Doc {
        final Uri uri;
        final String name;
        final boolean directory;
        final long size;
        final int flags;
        Doc(Uri uri, String name, boolean directory, long size, int flags) { this.uri = uri; this.name = name; this.directory = directory; this.size = size; this.flags = flags; }
    }
}
