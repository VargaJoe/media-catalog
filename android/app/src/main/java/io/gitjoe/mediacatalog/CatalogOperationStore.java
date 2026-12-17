package io.gitjoe.mediacatalog;

import android.content.Context;
import android.system.ErrnoException;
import android.system.Os;
import android.system.OsConstants;
import android.util.AtomicFile;
import org.json.JSONException;
import org.json.JSONObject;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.RandomAccessFile;
import java.nio.ByteBuffer;
import java.nio.CharBuffer;
import java.nio.channels.FileLock;
import java.nio.channels.OverlappingFileLockException;
import java.nio.charset.CharacterCodingException;
import java.nio.charset.CodingErrorAction;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.Arrays;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import java.util.UUID;

/** Durable pre-POST operation metadata, independent of WebView origins and catalog sessions. */
final class CatalogOperationStore {
    static final String PHOTO = "media-catalog.photo-save.v1";
    static final String IMPORT = "media-catalog.pending-import.v1";
    static final String PERSONAL = "media-catalog.personal.pending.v1";
    private static final String LEGACY_PHOTO = "legacy-photo-sha256", LEGACY_IMPORT = "legacy-import-sha256";
    static final int LEGACY_FILE_LIMIT = 16 * 1024, FILE_LIMIT = 1200000, MARKER_LIMIT = 4096;
    static final int PERSONAL_LIMIT = 1100000, PERSONAL_BODY_LIMIT = 262144;
    private static final Object LOCK = new Object();
    private final File location;

    CatalogOperationStore(Context context) throws IOException {
        this(new File(context.getFilesDir(), "catalog-operations.json"));
    }

    // Only instrumentation supplies a different path, always in its generated fixture directory.
    CatalogOperationStore(File location) throws IOException {
        File supplied = location.getAbsoluteFile();
        if (!"catalog-operations.json".equals(supplied.getName())) throw new IOException("Invalid operation marker storage filename");
        // Context directories legitimately use Android aliases such as /data/data
        // and /data/user/0. Approve their canonical parent before checking any leaf.
        File approvedParent = supplied.getParentFile().getCanonicalFile();
        this.location = new File(approvedParent, "catalog-operations.json");
        requireStoragePaths();
    }

    JSONObject load() throws IOException {
        synchronized (LOCK) {
            requireStoragePaths();
            if (!hasState()) return new JSONObject();
            try (RandomAccessFile lockFile = lockFile(); FileLock ignored = acquire(lockFile)) {
                return markers(read());
            }
        }
    }

    JSONObject save(String key, String value, String expected) throws IOException {
        synchronized (LOCK) {
            try (RandomAccessFile lockFile = lockFile(); FileLock ignored = acquire(lockFile)) {
                // Validate the complete on-disk state even for deletes and no-ops.
                Map<String, String> current = read();
                requireKey(key);
                if (value != null) validateMarker(key, value);
                if (expected != null) validateMarker(key, expected);
                String actual = current.get(key);
                if (Objects.equals(actual, value) && Objects.equals(actual, expected)) return markers(current);
                if (!Objects.equals(actual, expected) || (!PERSONAL.equals(key) && actual != null && value != null)) {
                    throw new IOException("A függő művelet másik példányban megváltozott vagy még nincs lezárva. Töltsd újra az alkalmazást és ellenőrizd a katalógust; a mentés nem indult el.");
                }
                Map<String, String> updated = new LinkedHashMap<>(current);
                if (value == null) updated.remove(key); else updated.put(key, value);
                persistState(updated);
                return markers(updated);
            }
        }
    }

    JSONObject migrate(String key, String value) throws IOException {
        synchronized (LOCK) {
            try (RandomAccessFile lockFile = lockFile(); FileLock ignored = acquire(lockFile)) {
                Map<String, String> current = read();
                requireKey(key);
                if (PERSONAL.equals(key)) throw new IOException("Personal commands have no legacy browser migration");
                if (value == null) throw new IOException("Legacy operation marker must be JSON text");
                validateMarker(key, value);
                String tombstone = PHOTO.equals(key) ? LEGACY_PHOTO : LEGACY_IMPORT;
                String hash = sha256(value);
                if (current.containsKey(tombstone)) {
                    if (hash.equals(current.get(tombstone))) return markers(current);
                    throw new IOException("A böngésző korábbi műveletállapota eltér a már átvitt állapottól. A meglévő helyreállítási adatokat megőriztük; ellenőrizd a katalógust.");
                }
                String actual = current.get(key);
                if (actual != null && !actual.equals(value)) throw new IOException("A korábbi böngészős művelet másik függő natív műveletet írna felül. Az adatokat megőriztük; a mentés nem indult el.");
                Map<String, String> updated = new LinkedHashMap<>(current);
                updated.put(key, value);
                updated.put(tombstone, hash);
                // Marker and migration evidence commit together. Browser removal is only cleanup.
                persistState(updated);
                return markers(updated);
            }
        }
    }

    private void persistState(Map<String, String> state) throws IOException {
        validateStateSize(state, 0);
        byte[] bytes = utf8(asJson(state).toString());
        persist(bytes);
    }

    private static void validateStateSize(Map<String, String> state, int rawSize) throws IOException {
        if (utf8(asJson(state).toString()).length > FILE_LIMIT) throw new IOException("Operation marker storage exceeds 1200000 bytes");
        Map<String, String> legacy = new LinkedHashMap<>(state);
        legacy.remove(PERSONAL);
        if (utf8(asJson(legacy).toString()).length > LEGACY_FILE_LIMIT || (!state.containsKey(PERSONAL) && rawSize > LEGACY_FILE_LIMIT))
            throw new IOException("Legacy operation marker storage exceeds 16384 bytes");
    }

    private boolean hasState() {
        return location.exists() || new File(location + ".bak").exists() || new File(location + ".new").exists();
    }

    private RandomAccessFile lockFile() throws IOException {
        requireStoragePaths();
        File parent = location.getParentFile();
        if (!parent.isDirectory()) throw new IOException("Operation marker storage directory is unavailable");
        File lock = new File(location + ".lock");
        return new RandomAccessFile(lock, "rw");
    }

    private static FileLock acquire(RandomAccessFile file) throws IOException {
        try {
            FileLock lock = file.getChannel().tryLock();
            if (lock != null) return lock;
        } catch (OverlappingFileLockException busy) { /* Another native writer owns this file. */ }
        throw new IOException("A műveletek helyreállítási állapota foglalt; nem mentettünk módosítást.");
    }

    private Map<String, String> read() throws IOException {
        requireStoragePaths();
        // Do not let AtomicFile.openRead delete unknown/truncated recovery evidence.
        if (new File(location + ".bak").exists() || new File(location + ".new").exists()) throw corrupt(null);
        if (!location.exists()) return new LinkedHashMap<>();
        try {
            byte[] raw = readBytes();
            Map<String, String> state = StrictObject.parse(decode(raw));
            for (Map.Entry<String, String> entry : state.entrySet()) {
                if (LEGACY_PHOTO.equals(entry.getKey()) || LEGACY_IMPORT.equals(entry.getKey())) {
                    if (!entry.getValue().matches("[a-f0-9]{64}")) throw new IOException("Invalid legacy migration evidence");
                } else {
                    requireKey(entry.getKey());
                    validateMarker(entry.getKey(), entry.getValue());
                }
            }
            validateStateSize(state, raw.length);
            return state;
        } catch (IOException | IllegalArgumentException failure) { throw corrupt(failure); }
    }

    private byte[] readBytes() throws IOException {
        requireDirectLeaf(location);
        if (!location.isFile() || location.length() > FILE_LIMIT) throw new IOException("Invalid operation marker file");
        try (FileInputStream input = new FileInputStream(location); ByteArrayOutputStream bytes = new ByteArrayOutputStream()) {
            byte[] buffer = new byte[4096];
            int count;
            while ((count = input.read(buffer)) != -1) {
                if (bytes.size() + count > FILE_LIMIT) throw new IOException("Operation marker file exceeds 1200000 bytes");
                bytes.write(buffer, 0, count);
            }
            return bytes.toByteArray();
        }
    }

    private void persist(byte[] bytes) throws IOException {
        requireStoragePaths();
        AtomicFile atomic = new AtomicFile(location);
        FileOutputStream output = null;
        try {
            output = atomic.startWrite();
            output.write(bytes);
            // Resolve the Capacitor call only after the marker bytes reach native storage.
            output.getFD().sync();
            atomic.finishWrite(output);
            output = null;
            // AtomicFile.finishWrite reports some rename failures only through Log.
            if (new File(location + ".new").exists() || new File(location + ".bak").exists()
                    || !Arrays.equals(bytes, readBytes())) throw new IOException("Operation marker commit was not confirmed");
        } catch (IOException | RuntimeException failure) {
            if (output != null) atomic.failWrite(output);
            throw new IOException("A művelet helyreállítási állapota nem menthető. Ellenőrizd a katalógust; a mentés nem indult el.", failure);
        }
    }

    private void requireStoragePaths() throws IOException {
        for (String suffix : new String[]{"", ".lock", ".bak", ".new"}) requireDirectLeaf(new File(location + suffix));
    }

    private static void requireDirectLeaf(File file) throws IOException {
        try {
            if (OsConstants.S_ISLNK(Os.lstat(file.getPath()).st_mode)) throw new IOException("Operation marker storage leaf cannot be a symbolic link");
        } catch (ErrnoException failure) {
            if (failure.errno != OsConstants.ENOENT) throw new IOException("Operation marker storage path is unavailable", failure);
        }
        if (!file.getCanonicalFile().equals(file.getAbsoluteFile())) throw new IOException("Invalid operation marker storage path");
    }

    private static IOException corrupt(Exception cause) {
        return new IOException("A műveletek helyreállítási állapota sérült vagy nem támogatott. A catalog-operations.json fájlt változatlanul megőriztük; a mentés nem indult el.", cause);
    }

    private static void requireKey(String key) throws IOException {
        if (!PHOTO.equals(key) && !IMPORT.equals(key) && !PERSONAL.equals(key)) throw new IOException("Unsupported operation marker key");
    }

    private static void validateMarker(String key, String serialized) throws IOException {
        if (PERSONAL.equals(key)) { validatePersonal(serialized); return; }
        if (serialized.length() > MARKER_LIMIT || utf8(serialized).length > MARKER_LIMIT) throw new IOException("Operation marker exceeds 4096 UTF-8 bytes");
        Map<String, String> marker = StrictObject.parse(serialized);
        if (!marker.containsKey("server") || (PHOTO.equals(key) && !marker.containsKey("id"))) throw new IOException("Unsupported operation marker fields");
        for (String field : marker.keySet()) {
            if (!"server".equals(field) && !"catalog".equals(field) && !"id".equals(field))
                throw new IOException("Unsupported operation marker fields");
        }
        requireText(marker.get("server"));
        // Photo saves require an id; new CLZ imports use one too, while old id-less
        // import markers remain readable as legacy uncertainty evidence.
        if (marker.containsKey("id")) {
            String id = marker.get("id");
            try {
                UUID parsed = UUID.fromString(id);
                if (parsed.version() != 4 || parsed.variant() != 2 || !parsed.toString().equals(id.toLowerCase(Locale.ROOT)))
                    throw new IllegalArgumentException();
            } catch (IllegalArgumentException failure) { throw new IOException("Operation marker id needs a UUIDv4", failure); }
        }
        if (marker.containsKey("catalog")) {
            String identity = marker.get("catalog");
            requireText(identity);
            if (identity.matches("local:windows:[a-f0-9]{64}")) return;
            if (identity.startsWith("local:android:")) {
                String id = identity.substring("local:android:".length());
                try {
                    if (!UUID.fromString(id).toString().equals(id)) throw new IllegalArgumentException();
                } catch (IllegalArgumentException failure) { throw new IOException("Operation marker needs a canonical Android catalog UUID", failure); }
            } else if (!CatalogStore.server(identity, true).equals(identity)) {
                throw new IOException("Operation marker needs a normalized catalog address");
            }
        }
        // Markers without catalog are legacy evidence. Preserve them without inferring ownership.
    }

    private static String canonicalUuid(Object value) throws IOException {
        if (!(value instanceof String)) throw new IOException("Personal operation needs a canonical catalog/request UUID");
        String text = (String) value;
        try {
            if (!UUID.fromString(text).toString().equals(text)) throw new IllegalArgumentException();
        } catch (IllegalArgumentException failure) { throw new IOException("Personal operation needs a canonical catalog/request UUID", failure); }
        return text;
    }

    private static void validatePersonal(String serialized) throws IOException {
        if (serialized.length() > PERSONAL_LIMIT || utf8(serialized).length > PERSONAL_LIMIT)
            throw new IOException("Personal operation marker exceeds 1100000 UTF-8 bytes");
        Object parsed = StrictJson.parse(serialized);
        if (!(parsed instanceof List) || ((List<?>) parsed).size() > 4)
            throw new IOException("Personal operation marker must contain at most four records");
        HashSet<String> catalogs = new HashSet<>();
        for (Object entry : (List<?>) parsed) {
            if (!(entry instanceof Map)) throw new IOException("Personal operation record must be an object");
            Map<?, ?> record = (Map<?, ?>) entry;
            if (!record.keySet().containsAll(Arrays.asList("catalog_id", "body"))
                    || !new HashSet<>(Arrays.asList("catalog_id", "body", "server")).containsAll(record.keySet()))
                throw new IOException("Unsupported personal operation record fields");
            String catalog = canonicalUuid(record.get("catalog_id"));
            if (!catalogs.add(catalog)) throw new IOException("A catalog can have only one uncertain personal command");
            if (record.containsKey("server")) {
                if (!(record.get("server") instanceof String)) throw new IOException("Invalid personal operation display label");
                requireText((String) record.get("server"));
            }
            Object body = record.get("body");
            if (!(body instanceof String) || ((String) body).length() > PERSONAL_BODY_LIMIT || utf8((String) body).length > PERSONAL_BODY_LIMIT)
                throw new IOException("Personal command body exceeds 262144 UTF-8 bytes");
            Object commandValue = StrictJson.parse((String) body);
            if (!(commandValue instanceof Map)) throw new IOException("Personal command must be an object");
            Map<?, ?> command = (Map<?, ?>) commandValue;
            if (!command.keySet().equals(new HashSet<>(Arrays.asList("request_id", "catalog_id", "operation", "payload"))))
                throw new IOException("Unsupported personal command fields");
            canonicalUuid(command.get("request_id"));
            if (!catalog.equals(command.get("catalog_id"))) throw new IOException("Personal command belongs to another catalog");
            Object operation = command.get("operation");
            if (!(operation instanceof String) || !((String) operation).matches("[a-z][a-z0-9_]{0,63}"))
                throw new IOException("Invalid personal command operation");
            if (!(command.get("payload") instanceof Map)) throw new IOException("Personal command payload must be an object");
            validatePayload(command.get("payload"), 0, new int[]{0});
        }
    }

    private static void validatePayload(Object value, int depth, int[] count) throws IOException {
        if (++count[0] > 20000 || depth > 32) throw new IOException("Personal command payload exceeds structural bounds");
        if (value instanceof Map) {
            for (Object item : ((Map<?, ?>) value).values()) validatePayload(item, depth + 1, count);
        } else if (value instanceof List) {
            for (Object item : (List<?>) value) validatePayload(item, depth + 1, count);
        }
    }

    private static void requireText(String value) throws IOException {
        if (value == null || value.isEmpty() || value.codePointCount(0, value.length()) > 2048) throw new IOException("Operation marker text exceeds its bounds");
    }

    private static JSONObject asJson(Map<String, String> values) throws IOException {
        JSONObject result = new JSONObject();
        try { for (Map.Entry<String, String> entry : values.entrySet()) result.put(entry.getKey(), entry.getValue()); }
        catch (JSONException failure) { throw new IOException("Invalid operation marker storage", failure); }
        return result;
    }

    private static JSONObject markers(Map<String, String> state) throws IOException {
        Map<String, String> visible = new LinkedHashMap<>();
        for (String key : new String[]{PHOTO, IMPORT, PERSONAL}) if (state.containsKey(key)) visible.put(key, state.get(key));
        return asJson(visible);
    }

    private static String sha256(String serialized) throws IOException {
        try {
            byte[] digest = MessageDigest.getInstance("SHA-256").digest(utf8(serialized));
            StringBuilder result = new StringBuilder(64);
            for (byte value : digest) result.append(Character.forDigit((value >>> 4) & 15, 16)).append(Character.forDigit(value & 15, 16));
            return result.toString();
        } catch (NoSuchAlgorithmException unavailable) { throw new IOException("SHA-256 is unavailable", unavailable); }
    }

    private static byte[] utf8(String value) throws IOException {
        try {
            ByteBuffer encoded = StandardCharsets.UTF_8.newEncoder().onMalformedInput(CodingErrorAction.REPORT)
                .onUnmappableCharacter(CodingErrorAction.REPORT).encode(CharBuffer.wrap(value));
            byte[] bytes = new byte[encoded.remaining()]; encoded.get(bytes); return bytes;
        } catch (CharacterCodingException failure) { throw new IOException("Invalid UTF-8 operation marker", failure); }
    }

    private static String decode(byte[] bytes) throws IOException {
        try { return StandardCharsets.UTF_8.newDecoder().onMalformedInput(CodingErrorAction.REPORT)
            .onUnmappableCharacter(CodingErrorAction.REPORT).decode(ByteBuffer.wrap(bytes)).toString(); }
        catch (CharacterCodingException failure) { throw new IOException("Invalid UTF-8 operation storage", failure); }
    }

    /** Storage and legacy marker envelopes retain their string-only schema. */
    private static final class StrictObject {
        static Map<String, String> parse(String text) throws IOException {
            Object parsed = StrictJson.parse(text);
            if (!(parsed instanceof Map)) throw new IOException("Invalid strict JSON object");
            Map<String, String> result = new LinkedHashMap<>();
            for (Map.Entry<?, ?> entry : ((Map<?, ?>) parsed).entrySet()) {
                if (!(entry.getValue() instanceof String)) throw new IOException("Operation marker values must be strings");
                result.put((String) entry.getKey(), (String) entry.getValue());
            }
            return result;
        }
    }

    /** JSON.parse-compatible syntax, duplicate rejection and bounded nesting. Never rewrites request bytes. */
    private static final class StrictJson {
        private final String text;
        private int cursor, nodes;
        private StrictJson(String text) { this.text = text; }
        static Object parse(String text) throws IOException {
            StrictJson parser = new StrictJson(text);
            Object result = parser.value(0);
            parser.whitespace();
            if (parser.cursor != text.length()) throw new IOException("Trailing operation marker JSON token");
            return result;
        }
        private void whitespace() { while (cursor < text.length() && " \t\r\n".indexOf(text.charAt(cursor)) >= 0) cursor++; }
        private boolean take(char wanted) { whitespace(); if (cursor < text.length() && text.charAt(cursor) == wanted) { cursor++; return true; } return false; }
        private void expect(char wanted) throws IOException { if (!take(wanted)) throw new IOException("Invalid strict JSON object"); }
        private Object value(int depth) throws IOException {
            if (depth > 40 || ++nodes > 24000) throw new IOException("Operation JSON exceeds structural bounds");
            whitespace();
            if (cursor >= text.length()) throw new IOException("Truncated operation JSON");
            char next = text.charAt(cursor);
            if (next == '{') return object(depth);
            if (next == '[') {
                expect('['); List<Object> result = new ArrayList<>();
                if (!take(']')) { do { result.add(value(depth + 1)); } while (take(',')); expect(']'); }
                return result;
            }
            if (next == '"') return string();
            if (text.startsWith("true", cursor)) { cursor += 4; return Boolean.TRUE; }
            if (text.startsWith("false", cursor)) { cursor += 5; return Boolean.FALSE; }
            if (text.startsWith("null", cursor)) { cursor += 4; return null; }
            int begin = cursor;
            while (cursor < text.length() && "0123456789eE+-.".indexOf(text.charAt(cursor)) >= 0) cursor++;
            String number = text.substring(begin, cursor);
            if (!number.matches("-?(0|[1-9][0-9]*)(\\.[0-9]+)?([eE][+-]?[0-9]+)?")) throw new IOException("Invalid operation JSON value");
            try {
                double numeric = Double.parseDouble(number);
                if (!Double.isFinite(numeric)) throw new NumberFormatException();
                return numeric;
            } catch (NumberFormatException failure) { throw new IOException("Operation JSON numbers must be finite", failure); }
        }
        private Map<String, Object> object(int depth) throws IOException {
            expect('{');
            Map<String, Object> result = new LinkedHashMap<>();
            if (!take('}')) {
                do {
                    String key = string(); expect(':'); Object value = value(depth + 1);
                    if (result.containsKey(key)) throw new IOException("Duplicate operation marker field");
                    result.put(key, value);
                } while (take(','));
                expect('}');
            }
            return result;
        }
        private String string() throws IOException {
            expect('"'); StringBuilder value = new StringBuilder();
            while (cursor < text.length()) {
                char next = text.charAt(cursor++);
                if (next == '"') { String result = value.toString(); utf8(result); return result; }
                if (next < 0x20) throw new IOException("Unescaped JSON control character");
                if (next != '\\') { value.append(next); continue; }
                if (cursor >= text.length()) throw new IOException("Truncated JSON escape");
                char escape = text.charAt(cursor++);
                switch (escape) {
                    case '"': case '\\': case '/': value.append(escape); break;
                    case 'b': value.append('\b'); break;
                    case 'f': value.append('\f'); break;
                    case 'n': value.append('\n'); break;
                    case 'r': value.append('\r'); break;
                    case 't': value.append('\t'); break;
                    case 'u':
                        if (cursor + 4 > text.length()) throw new IOException("Truncated Unicode escape");
                        int code = 0;
                        for (int index = 0; index < 4; index++) {
                            char digit = text.charAt(cursor++);
                            int hex = digit >= '0' && digit <= '9' ? digit - '0' : digit >= 'a' && digit <= 'f' ? digit - 'a' + 10 : digit >= 'A' && digit <= 'F' ? digit - 'A' + 10 : -1;
                            if (hex < 0) throw new IOException("Invalid Unicode escape");
                            code = (code << 4) | hex;
                        }
                        value.append((char) code); break;
                    default: throw new IOException("Invalid JSON escape");
                }
            }
            throw new IOException("Unterminated JSON string");
        }
    }
}
