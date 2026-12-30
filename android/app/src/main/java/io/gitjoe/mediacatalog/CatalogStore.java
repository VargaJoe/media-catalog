package io.gitjoe.mediacatalog;

import android.content.Context;
import android.content.pm.ApplicationInfo;
import android.util.AtomicFile;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.net.URI;
import java.net.URISyntaxException;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.HashSet;
import java.util.Locale;
import java.util.Set;
import java.util.UUID;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/** Durable selection/preferences, deliberately separate from the running catalog service. */
final class CatalogStore {
    private static final Set<String> PAGES = new HashSet<>(Arrays.asList("home", "library", "people", "import", "settings", "history", "progress", "lists"));
    private static final Set<String> LAYOUTS = new HashSet<>(Arrays.asList("dense-v1", "comfortable-v1", "detailed-v1", "timeline-v1"));
    private static final Set<String> APPEARANCES = new HashSet<>(Arrays.asList("system", "light", "dark"));
    private final AtomicFile file;
    private final boolean allowDebugLoopback;
    private JSONObject data;
    private JSONObject current;
    private boolean started;

    CatalogStore(Context context) throws IOException {
        this(new File(context.getFilesDir(), "catalog-state-v1.json"),
            (context.getApplicationInfo().flags & ApplicationInfo.FLAG_DEBUGGABLE) != 0);
    }

    // Explicit file injection permits isolated instrumentation without touching owner state.
    CatalogStore(File location, boolean allowDebugLoopback) throws IOException {
        this.file = new AtomicFile(location);
        this.allowDebugLoopback = allowDebugLoopback;
        try {
            if (!location.exists() && !new File(location.getPath() + ".bak").exists()) data = defaults();
            else {
                byte[] bytes = file.readFully();
                if (bytes.length > 128 * 1024) throw new IOException("Catalog state is too large.");
                data = validate(new JSONObject(new String(bytes, StandardCharsets.UTF_8)));
            }
        } catch (JSONException | IllegalArgumentException error) {
            throw new IOException("Saved catalog state is invalid; the original file was preserved.", error);
        }
    }

    /** Call once per service lifetime. Repeated WebView loads never consume a live selection. */
    synchronized JSONObject startup() throws IOException {
        if (!started) {
            current = data.optJSONObject("active");
            if (!data.optBoolean("resume_on_start", false)) {
                current = null;
                JSONObject next = copy(data);
                put(next, "active", JSONObject.NULL);
                persist(next);
            }
            started = true;
        }
        return state();
    }

    synchronized JSONObject state() throws IOException {
        JSONObject result = copy(data);
        put(result, "active", current == null ? JSONObject.NULL : copy(current));
        return result;
    }

    synchronized JSONObject activate(JSONObject descriptor) throws IOException {
        JSONObject selected = descriptor(descriptor, allowDebugLoopback);
        JSONObject next = copy(data);
        put(next, "active", selected);
        JSONArray history = new JSONArray();
        history.put(copy(selected));
        JSONArray old = next.optJSONArray("history");
        for (int i = 0; i < old.length() && history.length() < 10; i++) {
            JSONObject item = old.optJSONObject(i);
            if (!identity(item).equals(identity(selected))) history.put(copy(item));
        }
        put(next, "history", history);
        persist(next);
        current = copy(selected);
        started = true;
        return state();
    }

    synchronized JSONObject close() throws IOException {
        JSONObject next = copy(data);
        put(next, "active", JSONObject.NULL);
        persist(next);
        current = null;
        started = true;
        return state();
    }

    synchronized JSONObject page(String page) throws IOException {
        if (!PAGES.contains(page)) throw new IOException("Choose a valid catalog page.");
        if (current == null) return state();
        JSONObject updated = copy(current);
        put(updated, "page", page);
        return activate(updated);
    }

    synchronized JSONObject setResume(boolean enabled) throws IOException {
        JSONObject next = copy(data);
        put(next, "resume_on_start", enabled);
        persist(next);
        return state();
    }

    static boolean isCommunityLayout(Object value) {
        return value instanceof String && ((String) value).matches("vmcs-[a-z][a-z0-9-]{2,47}");
    }

    private static boolean isLayout(Object value) {
        return LAYOUTS.contains(value) || isCommunityLayout(value);
    }

    synchronized JSONObject preferences(JSONObject preferences) throws IOException {
        if (preferences == null) throw new IOException("Choose valid display preferences.");
        JSONObject selected = copy(data.optJSONObject("preferences"));
        for (String key : new String[]{"layout", "appearance"}) {
            if (preferences.has(key)) {
                Object value = preferences.opt(key);
                if (!("layout".equals(key) ? isLayout(value) : APPEARANCES.contains(value))) throw new IOException("Choose valid display preferences.");
                put(selected, key, value);
            }
        }
        JSONObject next = copy(data);
        put(next, "preferences", selected);
        persist(next);
        return state();
    }

    static String catalogId(String id) throws IOException {
        if (id == null || !id.matches("[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")) {
            throw new IOException("Choose a valid local catalog.");
        }
        try { if (!UUID.fromString(id).toString().equals(id)) throw new IllegalArgumentException(); }
        catch (IllegalArgumentException error) { throw new IOException("Choose a valid local catalog."); }
        return id;
    }

    static String label(String value) throws IOException {
        if (value == null) throw new IOException("Enter a catalog name.");
        String clean = value.trim();
        if (clean.isEmpty() || clean.length() > 160 || clean.codePoints().anyMatch(c -> Character.isISOControl(c))) {
            throw new IOException("Enter a catalog name containing 1 to 160 characters.");
        }
        return clean;
    }

    static JSONObject descriptor(JSONObject input, boolean allowDebugLoopback) throws IOException {
        if (input == null) throw new IOException("Choose a catalog.");
        String mode = input.optString("mode", "");
        String page = input.optString("page", "home");
        if (!PAGES.contains(page)) throw new IOException("Choose a valid catalog page.");
        JSONObject result = new JSONObject();
        put(result, "mode", mode);
        put(result, "page", page);
        if ("local".equals(mode)) {
            put(result, "id", catalogId(input.optString("id", null)));
            String name = label(input.optString("name", null));
            put(result, "name", name);
            // A display label only. No caller-supplied filesystem path reaches the WebView.
            put(result, "path", name);
        } else if ("remote".equals(mode)) put(result, "url", server(input.optString("url", null), allowDebugLoopback));
        else throw new IOException("Choose local or remote catalog mode.");
        return result;
    }

    static String server(String supplied, boolean allowDebugLoopback) throws IOException {
        if (supplied == null || supplied.isEmpty() || supplied.length() > 4096 || !supplied.equals(supplied.trim())
            || supplied.indexOf('\\') >= 0 || supplied.codePoints().anyMatch(c -> c <= 32 || c == 127)) throw invalidServer();
        try {
            URI uri = new URI(supplied);
            String host = uri.getHost();
            String scheme = uri.getScheme() == null ? "" : uri.getScheme().toLowerCase(Locale.ROOT);
            if (host == null) throw invalidServer();
            host = host.toLowerCase(Locale.ROOT);
            boolean loopback = "localhost".equals(host) || "127.0.0.1".equals(host) || "[::1]".equals(host);
            if (!("https".equals(scheme) || (allowDebugLoopback && "http".equals(scheme) && loopback))
                || uri.getRawUserInfo() != null || uri.getRawQuery() != null || uri.getRawFragment() != null
                || uri.getPort() < -1 || uri.getPort() > 65535 || uri.getPort() == 0) throw invalidServer();
            String path = uri.getRawPath();
            if (path == null) path = "";
            while (path.endsWith("/")) path = path.substring(0, path.length() - 1);
            int port = uri.getPort();
            String authority = host + ((port == -1 || (port == 443 && "https".equals(scheme)) || (port == 80 && "http".equals(scheme))) ? "" : ":" + port);
            return scheme + "://" + authority + path;
        } catch (URISyntaxException error) { throw invalidServer(); }
    }

    private static IOException invalidServer() { return new IOException("Choose a valid HTTPS address without credentials, query, or fragment."); }
    private static String identity(JSONObject descriptor) {
        return descriptor.optString("mode") + ":" + descriptor.optString("id", descriptor.optString("url"));
    }

    private JSONObject validate(JSONObject input) throws IOException {
        if (input.optInt("version", 0) != 1 || !(input.opt("resume_on_start") instanceof Boolean)) throw new IOException("Unsupported saved catalog state.");
        JSONObject result = defaults();
        put(result, "resume_on_start", input.optBoolean("resume_on_start"));
        if (!input.isNull("active")) put(result, "active", descriptor(input.optJSONObject("active"), allowDebugLoopback));
        JSONArray source = input.optJSONArray("history");
        if (source == null || source.length() > 10) throw new IOException("Invalid catalog history.");
        JSONArray history = new JSONArray();
        Set<String> seen = new HashSet<>();
        for (int i = 0; i < source.length(); i++) {
            JSONObject item = descriptor(source.optJSONObject(i), allowDebugLoopback);
            if (seen.add(identity(item))) history.put(item);
        }
        put(result, "history", history);
        JSONObject prefs = input.optJSONObject("preferences");
        if (prefs == null || !isLayout(prefs.opt("layout")) || !APPEARANCES.contains(prefs.optString("appearance"))) throw new IOException("Invalid saved display preferences.");
        JSONObject clean = new JSONObject();
        put(clean, "layout", prefs.optString("layout"));
        put(clean, "appearance", prefs.optString("appearance"));
        put(result, "preferences", clean);
        return result;
    }

    private static JSONObject defaults() throws IOException {
        JSONObject result = new JSONObject();
        put(result, "version", 1);
        put(result, "resume_on_start", false);
        put(result, "active", JSONObject.NULL);
        put(result, "history", new JSONArray());
        JSONObject preferences = new JSONObject();
        put(preferences, "layout", "comfortable-v1");
        put(preferences, "appearance", "system");
        put(result, "preferences", preferences);
        return result;
    }

    private void persist(JSONObject next) throws IOException {
        FileOutputStream output = null;
        try {
            output = file.startWrite();
            output.write(next.toString().getBytes(StandardCharsets.UTF_8));
            file.finishWrite(output);
            data = next;
        } catch (IOException | RuntimeException error) {
            if (output != null) file.failWrite(output);
            throw new IOException("Catalog selection could not be saved.", error);
        }
    }

    static JSONObject copy(JSONObject value) throws IOException {
        try { return new JSONObject(value.toString()); }
        catch (JSONException | NullPointerException error) { throw new IOException("Invalid catalog state.", error); }
    }
    static void put(JSONObject object, String key, Object value) throws IOException {
        try { object.put(key, value); }
        catch (JSONException error) { throw new IOException("Invalid catalog state.", error); }
    }
}
