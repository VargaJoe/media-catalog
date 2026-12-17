package io.gitjoe.mediacatalog;

import android.content.Intent;
import android.content.Context;
import android.database.Cursor;
import android.database.MatrixCursor;
import android.net.Uri;
import android.os.Bundle;
import android.os.CancellationSignal;
import android.os.ParcelFileDescriptor;
import android.provider.DocumentsContract;
import android.provider.DocumentsProvider;
import java.io.File;
import java.io.FileNotFoundException;
import java.io.IOException;
import java.util.UUID;

/** Actual SAF transport backed exclusively by generated files in the test application's private UID. */
public final class CatalogFixtureProvider extends DocumentsProvider {
    static final String AUTHORITY = "io.gitjoe.mediacatalog.test.catalog-fixtures";
    private File root;
    private static volatile String failure = "";
    private static final String[] DOC_COLUMNS = {DocumentsContract.Document.COLUMN_DOCUMENT_ID,
        DocumentsContract.Document.COLUMN_DISPLAY_NAME, DocumentsContract.Document.COLUMN_MIME_TYPE,
        DocumentsContract.Document.COLUMN_SIZE, DocumentsContract.Document.COLUMN_FLAGS};

    @Override public boolean onCreate() {
        try {
            root = fixtureRoot(getContext());
            return root.isDirectory() || root.mkdirs();
        } catch (IOException error) { return false; }
    }

    static Bundle control(Context context, String method, String arg) {
        final File root;
        try { root = fixtureRoot(context); }
        catch (IOException error) { throw new IllegalStateException(error); }
        if ("fixture-create".equals(method)) {
            String id = "catalog-" + UUID.randomUUID();
            File catalog = new File(root, id);
            if (!catalog.mkdirs()) throw new IllegalStateException("Cannot create synthetic fixture");
            Uri tree = DocumentsContract.buildTreeDocumentUri(AUTHORITY, id);
            context.grantUriPermission("io.gitjoe.mediacatalog", tree,
                Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION
                    | Intent.FLAG_GRANT_PREFIX_URI_PERMISSION | Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION);
            failure = "";
            Bundle result = new Bundle();
            result.putString("tree", tree.toString());
            return result;
        }
        if ("fixture-failure".equals(method)) {
            failure = arg == null ? "" : arg;
            return Bundle.EMPTY;
        }
        if ("fixture-delete".equals(method)) {
            try {
                if (arg == null || !arg.matches("catalog-[0-9a-f-]{36}")) throw new IllegalArgumentException();
                File catalog = new File(root, arg);
                if (!catalog.getCanonicalFile().equals(catalog) || !root.equals(catalog.getParentFile())) throw new IOException();
                remove(catalog);
            } catch (IOException error) { throw new IllegalStateException(error); }
            failure = "";
            return Bundle.EMPTY;
        }
        throw new IllegalArgumentException("Unknown synthetic fixture operation");
    }

    private static File fixtureRoot(Context context) throws IOException {
        File root = new File(context.getFilesDir(), "synthetic-catalog-provider").getCanonicalFile();
        if (!root.isDirectory() && !root.mkdirs()) throw new IOException("Cannot create synthetic fixture root");
        return root;
    }

    @Override public Cursor queryRoots(String[] projection) {
        String[] columns = projection == null ? new String[]{DocumentsContract.Root.COLUMN_ROOT_ID,
            DocumentsContract.Root.COLUMN_DOCUMENT_ID, DocumentsContract.Root.COLUMN_TITLE, DocumentsContract.Root.COLUMN_FLAGS} : projection;
        MatrixCursor cursor = new MatrixCursor(columns);
        MatrixCursor.RowBuilder row = cursor.newRow();
        for (String column : columns) {
            if (DocumentsContract.Root.COLUMN_ROOT_ID.equals(column)) row.add(column, "synthetic");
            else if (DocumentsContract.Root.COLUMN_DOCUMENT_ID.equals(column)) row.add(column, "root");
            else if (DocumentsContract.Root.COLUMN_TITLE.equals(column)) row.add(column, "Synthetic catalog tests");
            else if (DocumentsContract.Root.COLUMN_FLAGS.equals(column)) row.add(column, DocumentsContract.Root.FLAG_SUPPORTS_CREATE);
            else row.add(column, null);
        }
        return cursor;
    }

    @Override public Cursor queryDocument(String documentId, String[] projection) throws FileNotFoundException {
        MatrixCursor cursor = new MatrixCursor(projection == null ? DOC_COLUMNS : projection);
        add(cursor, documentId, file(documentId));
        return cursor;
    }

    @Override public Cursor queryChildDocuments(String parentId, String[] projection, String sortOrder) throws FileNotFoundException {
        MatrixCursor cursor = new MatrixCursor(projection == null ? DOC_COLUMNS : projection);
        File parent = file(parentId);
        File[] entries = parent.listFiles();
        if (entries == null) throw new FileNotFoundException("Synthetic folder unavailable");
        for (File entry : entries) add(cursor, id(entry), entry);
        // Fixed virtual rows model a large provider listing without 10,000 real files. A real
        // transaction document is additional to these rows, so transient growth stays visible.
        if (root.equals(parent.getParentFile())) {
            int virtual = "root-entries-at-cap".equals(failure) ? 10000 - 2
                : "root-entries-one-headroom".equals(failure) ? 9999 - 2 : 0;
            for (int index = 0; index < virtual; index++) {
                String name = "virtual-fixture-" + index + ".bin";
                MatrixCursor.RowBuilder row = cursor.newRow();
                for (String column : cursor.getColumnNames()) {
                    if (DocumentsContract.Document.COLUMN_DOCUMENT_ID.equals(column)) row.add(column, parentId + "/" + name);
                    else if (DocumentsContract.Document.COLUMN_DISPLAY_NAME.equals(column)) row.add(column, name);
                    else if (DocumentsContract.Document.COLUMN_MIME_TYPE.equals(column)) row.add(column, "application/octet-stream");
                    else row.add(column, 0);
                }
            }
        }
        if ("unsafe-name".equals(failure)) {
            MatrixCursor.RowBuilder row = cursor.newRow();
            for (String column : cursor.getColumnNames()) {
                if (DocumentsContract.Document.COLUMN_DOCUMENT_ID.equals(column)) row.add(column, parentId + "/unsafe");
                else if (DocumentsContract.Document.COLUMN_DISPLAY_NAME.equals(column)) row.add(column, "../escape");
                else if (DocumentsContract.Document.COLUMN_MIME_TYPE.equals(column)) row.add(column, "application/octet-stream");
                else row.add(column, 0);
            }
        }
        return cursor;
    }

    private void add(MatrixCursor cursor, String id, File file) {
        MatrixCursor.RowBuilder row = cursor.newRow();
        int flags = DocumentsContract.Document.FLAG_SUPPORTS_WRITE | DocumentsContract.Document.FLAG_SUPPORTS_DELETE;
        if (!"no-rename".equals(failure)) flags |= DocumentsContract.Document.FLAG_SUPPORTS_RENAME;
        if (file.isDirectory()) flags |= DocumentsContract.Document.FLAG_DIR_SUPPORTS_CREATE;
        for (String column : cursor.getColumnNames()) {
            if (DocumentsContract.Document.COLUMN_DOCUMENT_ID.equals(column)) row.add(column, id);
            else if (DocumentsContract.Document.COLUMN_DISPLAY_NAME.equals(column)) row.add(column, file.getName());
            else if (DocumentsContract.Document.COLUMN_MIME_TYPE.equals(column)) row.add(column, file.isDirectory() ? DocumentsContract.Document.MIME_TYPE_DIR : "application/octet-stream");
            else if (DocumentsContract.Document.COLUMN_SIZE.equals(column)) {
                long size = file.isDirectory() ? 0 : file.length();
                // Test-only provider metadata, avoiding allocation of a 256 MiB database fixture.
                if ("library.db".equals(file.getName())) {
                    if ("db-size-exact-cap".equals(failure)) size = 256L * 1024 * 1024;
                    else if ("db-size-over-cap".equals(failure)) size = 256L * 1024 * 1024 + 1;
                }
                row.add(column, size);
            }
            else if (DocumentsContract.Document.COLUMN_FLAGS.equals(column)) row.add(column, flags);
            else row.add(column, null);
        }
    }

    @Override public String createDocument(String parentId, String mimeType, String displayName) throws FileNotFoundException {
        safeName(displayName);
        File child = new File(file(parentId), displayName);
        if (child.exists()) throw new FileNotFoundException("Synthetic name collision");
        try {
            if (!(DocumentsContract.Document.MIME_TYPE_DIR.equals(mimeType) ? child.mkdir() : child.createNewFile())) throw new IOException();
        } catch (IOException error) { throw new FileNotFoundException("Synthetic create failed"); }
        return id(child);
    }

    @Override public String renameDocument(String documentId, String displayName) throws FileNotFoundException {
        safeName(displayName);
        File original = file(documentId);
        if ("rename-after-backup".equals(failure) && original.getName().endsWith(".pending.db") && "library.db".equals(displayName)) {
            failure = ""; // Recovery can rename the original database back into place.
            throw new FileNotFoundException("Injected failure after database backup");
        }
        File destination = new File(original.getParentFile(), displayName);
        if ("no-rename".equals(failure) || destination.exists() || !original.renameTo(destination)) throw new FileNotFoundException("Synthetic rename failed");
        return id(destination);
    }

    @Override public void deleteDocument(String documentId) throws FileNotFoundException {
        try { remove(file(documentId)); }
        catch (IOException error) { throw new FileNotFoundException("Synthetic delete failed"); }
    }

    @Override public boolean isChildDocument(String parentId, String documentId) {
        try { return file(documentId).getPath().startsWith(file(parentId).getPath() + File.separator); }
        catch (FileNotFoundException error) { return false; }
    }

    @Override public ParcelFileDescriptor openDocument(String documentId, String mode, CancellationSignal signal) throws FileNotFoundException {
        File file = file(documentId);
        if ("fail-write".equals(failure) && mode.contains("w")) throw new FileNotFoundException("Injected provider write failure");
        return ParcelFileDescriptor.open(file, ParcelFileDescriptor.parseMode(mode));
    }

    private File file(String id) throws FileNotFoundException {
        try {
            File result = "root".equals(id) ? root : new File(root, id);
            File canonical = result.getCanonicalFile();
            if (!canonical.equals(result) || !(canonical.equals(root) || canonical.getPath().startsWith(root.getPath() + File.separator)) || !canonical.exists()) throw new IOException();
            return canonical;
        } catch (IOException error) { throw new FileNotFoundException("Invalid synthetic document"); }
    }
    private String id(File file) { return file.getPath().substring(root.getPath().length() + 1); }
    private static void safeName(String name) throws FileNotFoundException {
        if (name == null || name.isEmpty() || name.equals(".") || name.equals("..") || name.contains("/") || name.contains("\\")) throw new FileNotFoundException("Invalid synthetic name");
    }
    private static void remove(File file) throws IOException {
        if (file.isDirectory()) {
            File[] children = file.listFiles();
            if (children != null) for (File child : children) remove(child);
        }
        if (!file.delete()) throw new IOException("Could not remove synthetic file");
    }
}
