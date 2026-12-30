package io.gitjoe.mediacatalog;

import android.app.Activity;
import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import android.util.Base64;
import android.widget.EditText;
import androidx.activity.result.ActivityResult;
import androidx.appcompat.app.AlertDialog;
import com.getcapacitor.*;
import com.getcapacitor.annotation.*;
import org.json.JSONObject;
import java.io.*;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.*;
import java.util.concurrent.*;

/** Lifecycle and bounded transfers for the single selected local catalog. */
@CapacitorPlugin(name = "CatalogRuntime")
public final class CatalogRuntimePlugin extends Plugin {
    private static final int MAX_SKIN_BYTES = 2 * 1024 * 1024;
    private byte[] pendingSkinExport;
    private final ExecutorService worker = Executors.newSingleThreadExecutor();
    private CatalogStore store;
    private CatalogDocuments documents;
    private CatalogOperationStore operations;
    private CatalogRuntimeConnection runtime;
    private JSONObject active;
    private String generation, base;
    private boolean loaded, destroyed;
    private String initializationError;
    private final Map<String, Transfer> transfers = new HashMap<>();

    private static final class Transfer {
        File body, response;
        Bundle request;
        long length;
        boolean finished;
    }
    private interface Operation { JSONObject run() throws Exception; }
    private static final class StorageRejected extends IOException {
        private static final long serialVersionUID = 1L;
        StorageRejected(String message) { super(message); }
    }

    @Override public void load() {
        try {
            store = new CatalogStore(getContext());
            documents = new CatalogDocuments(getContext());
            operations = new CatalogOperationStore(getContext());
        } catch (IOException error) { initializationError = error.getMessage(); }
    }

    private void run(PluginCall call, Operation operation) {
        if (destroyed) { call.reject("A katalógusművelet megszakadt.", "CATALOG_INTERRUPTED"); return; }
        worker.execute(() -> {
            try {
                if (initializationError != null) throw new IOException(initializationError);
                JSONObject result = operation.run();
                if (!destroyed) call.resolve(result == null ? new JSObject() : JSObject.fromJSONObject(result));
            } catch (Exception error) {
                if (!destroyed) call.reject(error.getMessage() == null ? "A katalógusművelet nem sikerült; az adatok megmaradtak." : error.getMessage(),
                    error instanceof StorageRejected ? "CATALOG_STORAGE" : "CATALOG_ERROR");
            } finally { getBridge().releaseCall(call); }
        });
    }

    private JSONObject response() throws Exception {
        JSONObject result = store.state();
        result.put("active", active == null ? JSONObject.NULL : active);
        if (runtime != null) {
            result.put("connection", new JSONObject().put("mode", "local").put("base", base)
                .put("token", generation).put("generation", generation)
                .put("catalog_id", "local:android:" + active.getString("id"))
                .put("catalog_label", active.optString("path", "Helyi katalógus")));
            result.put("sync", documents.syncStatus(active));
        } else result.put("connection", JSONObject.NULL);
        return result;
    }

    @PluginMethod public void loadSession(PluginCall call) {
        run(call, () -> {
            if (!loaded) {
                loaded = true;
                JSONObject saved = store.startup().optJSONObject("active");
                if (saved != null) {
                    try { return open(saved); }
                    catch (Exception error) {
                        store.close(); stopRuntime(); active = null;
                        return response().put("error", error.getMessage()).put("failed_catalog", saved);
                    }
                }
            }
            if (Boolean.TRUE.equals(call.getBoolean("recover", false)) && active != null
                    && "local".equals(active.optString("mode"))) {
                JSONObject saved = new JSONObject(active.toString());
                stopRuntime(); active = null;
                try { return open(saved); }
                catch (Exception error) {
                    // A failed restart does not become an empty replacement catalog.
                    active = saved;
                    throw error;
                }
            }
            return response();
        });
    }

    @PluginMethod public void loadOperationMarkers(PluginCall call) {
        run(call, () -> new JSONObject().put("markers", operations.load()));
    }

    @PluginMethod public void migrateOperationMarker(PluginCall call) {
        run(call, () -> {
            Object key = call.getData().opt("key"), value = call.getData().opt("value");
            if (!(key instanceof String) || !(value instanceof String)) throw new IOException("Invalid legacy operation marker arguments");
            return new JSONObject().put("markers", operations.migrate((String) key, (String) value));
        });
    }

    @PluginMethod public void saveOperationMarker(PluginCall call) {
        run(call, () -> {
            Object key = call.getData().opt("key");
            if (!(key instanceof String) || !call.getData().has("value")) throw new IOException("Invalid operation marker arguments");
            return new JSONObject().put("markers", operations.save((String) key,
                operationText(call.getData().opt("value")), operationText(call.getData().opt("expected"))));
        });
    }

    private static String operationText(Object value) throws IOException {
        if (value == null || value == JSONObject.NULL) return null;
        if (!(value instanceof String)) throw new IOException("Operation marker must be JSON text or null");
        return (String) value;
    }

    private File resources() throws IOException {
        File root = new File(getContext().getFilesDir(), "catalog-resources");
        File staticFolder = new File(root, "static");
        if (!staticFolder.isDirectory() && !staticFolder.mkdirs()) throw new IOException("A katalógus erőforrásai nem készíthetők elő.");
        try (InputStream input = getContext().getAssets().open("public/VERSION"); OutputStream output = new FileOutputStream(new File(root, "VERSION"))) {
            CatalogRuntimeService.transfer(input, output, 128);
        }
        return root;
    }

    private JSONObject open(JSONObject value) throws Exception {
        if (active != null) throw new IOException("Előbb zárd be a nyitott katalógust.");
        // Validation is performed before any process or filesystem is opened.
        JSONObject selected = CatalogStore.descriptor(value,
            (getContext().getApplicationInfo().flags & android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE) != 0);
        if ("local".equals(selected.getString("mode"))) {
            File folder = documents.resolve(selected.getString("id"));
            if (!new File(folder, "library.db").isFile()) throw new IOException("A helyi katalógus adatbázisa nem található. Nem hozunk létre üres pótlást.");
            runtime = new CatalogRuntimeConnection(getContext());
            try {
                Bundle args = new Bundle();
                args.putString("folder", folder.getPath()); args.putString("resources", resources().getPath());
                Bundle info = runtime.call(CatalogRuntimeService.START, args);
                generation = info.getString("generation"); base = info.getString("base");
            } catch (Exception error) { stopRuntime(); throw error; }
        }
        try { store.activate(selected); active = selected; }
        catch (Exception error) { stopRuntime(); throw error; }
        return response();
    }

    @PluginMethod public void openCatalog(PluginCall call) { run(call, () -> open(call.getObject("value"))); }

    @PluginMethod public void createNamedCatalog(PluginCall call) {
        final String name = call.getString("name", "").trim();
        if (name.isEmpty() || name.length() > 120) { call.reject("Adj meg legfeljebb 120 karakteres katalógusnevet.", "CATALOG_ERROR"); return; }
        run(call, () -> {
            if (active != null) throw new IOException("Előbb zárd be a nyitott katalógust.");
            return open(documents.create(name));
        });
    }

    @PluginMethod public void chooseCatalog(PluginCall call) {
        if (active != null) { call.reject("Előbb zárd be a nyitott katalógust."); return; }
        if (Boolean.TRUE.equals(call.getBoolean("create", false))) {
            getActivity().runOnUiThread(() -> {
                EditText name = new EditText(getActivity()); name.setHint("Katalógus neve");
                new AlertDialog.Builder(getActivity()).setTitle("Új helyi katalógus").setView(name)
                    .setMessage("A katalógus ezen az eszközön, az alkalmazás tartós tárhelyén jön létre. Frissítéskor megmarad.")
                    .setPositiveButton("Létrehozás", (dialog, which) -> run(call, () -> open(documents.create(name.getText().toString()))))
                    .setNegativeButton("Mégse", (dialog, which) -> call.resolve(new JSObject().put("cancelled", true)))
                    .setOnCancelListener(dialog -> call.resolve(new JSObject().put("cancelled", true))).show();
            });
        } else {
            worker.execute(() -> {
                try {
                    org.json.JSONArray catalogs = documents.listCatalogs();
                    String[] names = new String[catalogs.length() + 1];
                    for (int index = 0; index < catalogs.length(); index++) {
                        JSONObject item = catalogs.getJSONObject(index);
                        names[index] = item.getString("name") + " · " + item.getString("id").substring(0, 8);
                    }
                    names[catalogs.length()] = "Másik katalógusmappa megnyitása…";
                    getActivity().runOnUiThread(() -> new AlertDialog.Builder(getActivity())
                        .setTitle("Katalógus megnyitása").setItems(names, (dialog, index) -> {
                            if (index == catalogs.length()) chooseTree(call);
                            else run(call, () -> open(catalogs.getJSONObject(index)));
                        }).setNegativeButton("Mégse", (dialog, index) -> call.resolve(new JSObject().put("cancelled", true)))
                        .setOnCancelListener(dialog -> call.resolve(new JSObject().put("cancelled", true))).show());
                } catch (Exception error) { call.reject(error.getMessage(), "CATALOG_ERROR"); }
            });
        }
    }

    private void chooseTree(PluginCall call) {
        Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT_TREE);
        intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION
            | Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION | Intent.FLAG_GRANT_PREFIX_URI_PERMISSION);
        try { startActivityForResult(call, intent, "catalogChosen"); }
        catch (RuntimeException error) { call.reject("Nem érhető el mappaválasztó. Az eszközön tárolt katalógusok a listából megnyithatók."); }
    }

    @ActivityCallback private void catalogChosen(PluginCall call, ActivityResult result) {
        if (call == null || destroyed) return;
        if (result.getResultCode() != Activity.RESULT_OK || result.getData() == null || result.getData().getData() == null) {
            call.resolve(new JSObject().put("cancelled", true)); return;
        }
        Uri uri = result.getData().getData();
        int flags = result.getData().getFlags() & (Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION);
        run(call, () -> {
            if (!"content".equals(uri.getScheme()) || flags != (Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION)) {
                throw new IOException("A katalógus mappájához olvasási és írási hozzáférés szükséges.");
            }
            getContext().getContentResolver().takePersistableUriPermission(uri,
                Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION);
            return open(documents.openTree(uri));
        });
    }

    private JSONObject flush() throws Exception {
        if (runtime == null) return new JSONObject().put("synced", true);
        // Private catalogs are already durably committed by the shared SQLite
        // repositories. A full snapshot is needed only for external publication.
        if (!documents.requiresPublication(active)) return new JSONObject().put("synced", true);
        File snapshot = new File(documents.resolve(active.getString("id")), ".sync-snapshot.db");
        Bundle args = args(); args.putString("destination", snapshot.getPath());
        try {
            runtime.call(CatalogRuntimeService.SNAPSHOT, args);
            return documents.flush(active, snapshot);
        } finally { snapshot.delete(); }
    }

    @PluginMethod public void closeCatalog(PluginCall call) {
        run(call, () -> {
            JSONObject sync;
            try { sync = flush(); }
            catch (Exception error) { sync = new JSONObject().put("synced", false).put("message", "A katalógus helyi példánya megmaradt. A kiválasztott mappába mentés függőben van; a legutóbbi katalógusokból folytatható."); }
            store.close(); active = null; stopRuntime();
            return response().put("sync", sync);
        });
    }
    @PluginMethod public void setResume(PluginCall call) { run(call, () -> { store.setResume(Boolean.TRUE.equals(call.getBoolean("enabled"))); return response(); }); }
    @PluginMethod public void savePage(PluginCall call) { run(call, () -> { store.page(call.getString("page")); if (active != null) active.put("page", store.state().getJSONObject("active").getString("page")); return response(); }); }
    @PluginMethod public void savePreferences(PluginCall call) { run(call, () -> { store.preferences(call.getObject("value")); return response(); }); }

    static byte[] skinBytes(Object name, Object value) {
        if (!CatalogStore.isCommunityLayout(name) || !(value instanceof String)) throw new IllegalArgumentException();
        String encoded = (String) value;
        if (encoded.isEmpty() || encoded.length() > ((MAX_SKIN_BYTES + 2) / 3) * 4) throw new IllegalArgumentException();
        byte[] bytes = Base64.decode(encoded, Base64.NO_WRAP);
        if (bytes.length > MAX_SKIN_BYTES || !Base64.encodeToString(bytes, Base64.NO_WRAP).equals(encoded)) {
            throw new IllegalArgumentException();
        }
        return bytes;
    }

    @PluginMethod public void exportSkinPackage(PluginCall call) {
        Object name = call.getData().opt("name");
        byte[] bytes;
        try {
            // Capacitor persists pending activity arguments in a Bundle. Keep the ZIP out of it.
            if (call.getData().length() != 2) throw new IllegalArgumentException();
            bytes = skinBytes(name, call.getData().remove("base64"));
        } catch (IllegalArgumentException error) {
            call.reject("Érvénytelen skincsomag."); return;
        }
        getActivity().runOnUiThread(() -> {
            if (destroyed || pendingSkinExport != null) {
                call.reject("A mentés most nem indítható el."); return;
            }
            pendingSkinExport = bytes;
            Intent intent = new Intent(Intent.ACTION_CREATE_DOCUMENT)
                .addCategory(Intent.CATEGORY_OPENABLE).setType("application/octet-stream")
                .putExtra(Intent.EXTRA_TITLE, name + ".vmcs");
            try { startActivityForResult(call, intent, "skinDestinationChosen"); }
            catch (RuntimeException error) {
                pendingSkinExport = null;
                call.reject("A fájlválasztó nem érhető el.");
            }
        });
    }

    @ActivityCallback private void skinDestinationChosen(PluginCall call, ActivityResult result) {
        byte[] bytes = pendingSkinExport;
        pendingSkinExport = null;
        if (call == null || destroyed) return;
        if (result.getResultCode() == Activity.RESULT_CANCELED) {
            call.resolve(new JSObject().put("saved", false)); return;
        }
        Intent data = result.getData();
        Uri uri = data == null ? null : data.getData();
        if (bytes == null || result.getResultCode() != Activity.RESULT_OK || uri == null
                || !"content".equals(uri.getScheme()) || (data.getFlags() & Intent.FLAG_GRANT_WRITE_URI_PERMISSION) == 0) {
            call.reject("A skincsomag mentése megszakadt."); return;
        }
        run(call, () -> {
            try (OutputStream output = getContext().getContentResolver().openOutputStream(uri, "wt")) {
                if (output == null) throw new IOException();
                output.write(bytes);
            } catch (IOException | SecurityException error) {
                throw new IOException("A skincsomag mentése nem sikerült.");
            }
            return new JSONObject().put("saved", true);
        });
    }

    @PluginMethod public void exitApp(PluginCall call) {
        run(call, () -> {
            // Private working data and pending SAF status are already durable.
            // Failure to publish to a provider must never erase the active session.
            try { flush(); } catch (Exception ignored) { }
            stopRuntime();
            getActivity().runOnUiThread(() -> getActivity().finishAndRemoveTask());
            return new JSONObject();
        });
    }

    private Bundle args() throws IOException {
        if (runtime == null || active == null || !"local".equals(active.optString("mode"))) throw new IOException("Nincs nyitott helyi katalógus.");
        Bundle result = new Bundle(); result.putString("generation", generation); return result;
    }
    private Transfer transfer(String id) throws IOException {
        Transfer value = transfers.get(id);
        if (value == null || !Objects.equals(generation, value.request.getString("generation"))) throw new IOException("A katalóguskapcsolat megváltozott.");
        return value;
    }

    @PluginMethod public void transferBegin(PluginCall call) {
        run(call, () -> {
            Bundle request = args();
            if (!Objects.equals(generation, call.getString("generation"))) throw new IOException("A katalóguskapcsolat megváltozott.");
            if (transfers.size() >= 12) throw new IOException("Túl sok folyamatban lévő katalóguskérés.");
            String id = UUID.randomUUID().toString();
            File root = new File(getContext().getCacheDir(), "catalog-ipc");
            if (!root.isDirectory() && !root.mkdirs()) throw new IOException("Nincs átmeneti tárhely.");
            Transfer transfer = new Transfer();
            transfer.body = new File(root, id + "-body.bin"); transfer.response = new File(root, id + "-response.bin");
            request.putString("path", call.getString("path")); request.putString("method", call.getString("method", "GET"));
            request.putString("headers", call.getObject("headers", new JSObject()).toString());
            request.putString("response", transfer.response.getPath()); transfer.request = request;
            transfers.put(id, transfer);
            return new JSONObject().put("id", id);
        });
    }
    @PluginMethod public void transferWrite(PluginCall call) {
        run(call, () -> {
            Transfer transfer = transfer(call.getString("id"));
            String encoded = call.getString("base64", "");
            if (transfer.finished || encoded.length() > 350000) throw new IOException("Érvénytelen adatblokk.");
            byte[] bytes = Base64.decode(encoded, Base64.NO_WRAP);
            transfer.length += bytes.length;
            if (transfer.length > 128L * 1024 * 1024) throw new IOException("A kiválasztott fájlok túllépik a 128 MiB átviteli korlátot.");
            try (OutputStream output = new FileOutputStream(transfer.body, true)) { output.write(bytes); }
            return new JSONObject();
        });
    }
    @PluginMethod public void transferFinish(PluginCall call) {
        run(call, () -> {
            Transfer transfer = transfer(call.getString("id"));
            if (transfer.finished) throw new IOException("A kérést már elküldtük; automatikusan nem ismételjük.");
            transfer.finished = true;
            if (transfer.body.exists()) transfer.request.putString("body", transfer.body.getPath());
            String path = new java.net.URI(transfer.request.getString("path")).getPath();
            boolean readOnlyPost = "POST".equals(transfer.request.getString("method"))
                && ("/api/import-clz/preview".equals(path) || "/api/book-photo/compare-covers".equals(path)
                    || path.matches("/api/items/[0-9]+/enrichment/preview"));
            // Cover staging changes only ephemeral backend files; it must not
            // mark the owner's selected catalog dirty or flush SAF per batch.
            boolean staging = "/api/import-clz/assets".equals(path)
                || path.matches("/api/import-clz/assets/[0-9a-fA-F-]{36}");
            boolean mutation = !Arrays.asList("GET", "HEAD", "OPTIONS").contains(transfer.request.getString("method")) && !readOnlyPost && !staging;
            if (mutation) {
                try { documents.markDirty(active); }
                catch (IOException error) { throw new StorageRejected(error.getMessage()); }
            }
            Bundle result = runtime.call(CatalogRuntimeService.REQUEST, transfer.request);
            JSONObject headers = new JSONObject(result.getString("headers"));
            if (mutation) {
                JSONObject sync;
                try { sync = flush(); }
                catch (Exception error) { sync = new JSONObject().put("synced", false).put("message", "A módosítás helyben megmaradt, de a kiválasztott mappa frissítése nem igazolt. Ismétlés előtt ellenőrizd a katalógust."); }
                if (!sync.optBoolean("synced", true)) {
                    headers.put("X-Catalog-Sync", "pending");
                    headers.put("X-Catalog-Sync-Message", Base64.encodeToString(sync.optString("message").getBytes(StandardCharsets.UTF_8), Base64.NO_WRAP));
                } else headers.put("X-Catalog-Sync", "synced");
            }
            return new JSONObject().put("status", result.getInt("status")).put("headers", headers).put("size", transfer.response.length());
        });
    }
    @PluginMethod public void transferRead(PluginCall call) {
        run(call, () -> {
            Transfer transfer = transfer(call.getString("id"));
            // Capacitor stores ordinary JSON integers as Integer, not Long.
            // The bounded 64 MiB response offset always fits in an int.
            long offset = call.getInt("offset", -1);
            if (!transfer.finished || offset < 0 || offset > transfer.response.length()) throw new IOException("Érvénytelen válaszpozíció.");
            byte[] bytes = new byte[(int)Math.min(196608, transfer.response.length() - offset)];
            try (RandomAccessFile input = new RandomAccessFile(transfer.response, "r")) { input.seek(offset); input.readFully(bytes); }
            return new JSONObject().put("base64", Base64.encodeToString(bytes, Base64.NO_WRAP));
        });
    }
    @PluginMethod public void transferRelease(PluginCall call) {
        run(call, () -> { release(call.getString("id")); return new JSONObject(); });
    }
    @PluginMethod public void probe(PluginCall call) {
        run(call, () -> new JSONObject(runtime.call(CatalogRuntimeService.PROBE, args()).getString("probe")));
    }
    private void release(String id) {
        Transfer transfer = transfers.remove(id);
        if (transfer != null) { transfer.body.delete(); transfer.response.delete(); }
    }
    private void stopRuntime() {
        for (String id : new ArrayList<>(transfers.keySet())) release(id);
        if (runtime != null) runtime.close();
        runtime = null; generation = null; base = null;
    }
    @Override protected void handleOnDestroy() {
        destroyed = true;
        worker.execute(this::stopRuntime);
        worker.shutdown();
    }
}
