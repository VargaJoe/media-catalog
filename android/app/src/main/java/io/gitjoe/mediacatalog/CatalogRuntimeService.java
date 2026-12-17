package io.gitjoe.mediacatalog;

import android.app.Service;
import android.content.Intent;
import android.os.*;
import com.chaquo.python.Python;
import com.chaquo.python.PyObject;
import com.chaquo.python.android.AndroidPlatform;
import org.json.JSONObject;
import java.io.*;
import java.net.*;
import java.nio.file.Files;
import java.util.*;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/** Private, bound, disposable CPython process. Never exported or started at the launcher. */
public final class CatalogRuntimeService extends Service {
    static final int START = 1, REQUEST = 2, SNAPSHOT = 3, PROBE = 4, STOP = 5;
    private final ExecutorService worker = Executors.newSingleThreadExecutor();
    private final Messenger incoming = new Messenger(new Handler(Looper.getMainLooper(), message -> {
        if (message.sendingUid != android.os.Process.myUid()) return true;
        Bundle args = new Bundle(message.getData());
        int kind = message.what, id = message.arg1;
        Messenger reply = message.replyTo;
        worker.execute(() -> execute(kind, id, args, reply));
        return true;
    }));
    private PyObject runtime;
    private int port;
    private String generation;
    private File catalogFolder;

    @Override public IBinder onBind(Intent intent) { return incoming.getBinder(); }

    private File ipcFile(String path) throws IOException {
        File root = new File(getCacheDir(), "catalog-ipc").getCanonicalFile();
        File file = new File(path).getCanonicalFile();
        if (!file.getParentFile().equals(root) || !file.getName().matches("[a-zA-Z0-9-]+\\.bin")) {
            throw new IOException("Invalid private transfer file");
        }
        return file;
    }

    private void execute(int kind, int id, Bundle args, Messenger reply) {
        Bundle result = new Bundle();
        try {
            if (kind == START) {
                if (runtime != null) throw new IOException("A catalog is already open");
                File folder = new File(args.getString("folder")).getCanonicalFile();
                File root = new File(getFilesDir(), "catalogs").getCanonicalFile();
                if (!folder.getParentFile().equals(root) || !folder.getName().matches("[0-9a-f-]{36}")) {
                    throw new IOException("Invalid catalog folder");
                }
                catalogFolder = folder;
                if (!Python.isStarted()) Python.start(new AndroidPlatform(this));
                runtime = Python.getInstance().getModule("catalog_runtime");
                JSONObject info = new JSONObject(runtime.callAttr("start", folder.getPath(),
                    args.getString("resources"), getCacheDir().getPath()).toString());
                port = info.getInt("port");
                generation = UUID.randomUUID().toString();
                result.putString("base", "http://127.0.0.1:" + port);
                result.putString("generation", generation);
                result.putInt("pid", android.os.Process.myPid());
            } else if (kind == STOP) {
                if (runtime != null) runtime.callAttr("stop");
                runtime = null; generation = null;
            } else {
                if (runtime == null || !Objects.equals(generation, args.getString("generation"))) {
                    throw new IOException("The catalog connection has changed");
                }
                if (kind == REQUEST) result = request(args);
                else if (kind == SNAPSHOT) {
                    File destination = new File(args.getString("destination")).getCanonicalFile();
                    if (!destination.getParentFile().equals(catalogFolder) || !destination.getName().equals(".sync-snapshot.db")) {
                        throw new IOException("Invalid catalog snapshot");
                    }
                    runtime.callAttr("snapshot", destination.getPath());
                    result.putString("path", destination.getPath());
                } else if (kind == PROBE) {
                    // JSON encoding is deliberate: Python repr is not an interchange format.
                    result.putString("probe", Python.getInstance().getModule("json")
                        .callAttr("dumps", runtime.callAttr("dependency_probe")).toString());
                } else throw new IOException("Unknown catalog operation");
            }
            result.putBoolean("ok", true);
        } catch (Exception exception) {
            result.putBoolean("ok", false);
            result.putString("error", "A helyi katalógus művelete nem sikerült. Az adatok megmaradtak; ellenőrizd a katalógust az ismétlés előtt.");
            // No URLs, headers, credentials or catalog contents enter system logs.
            android.util.Log.e("CatalogRuntime", "Private operation failed: " + exception.getClass().getSimpleName());
            if (getApplicationInfo().flags != 0 && (getApplicationInfo().flags & android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE) != 0) {
                result.putString("diagnostic", exception.toString());
            }
        }
        try {
            Message response = Message.obtain(null, kind, id, 0);
            response.setData(result);
            if (reply != null) reply.send(response);
        } catch (RemoteException ignored) { }
    }

    private Bundle request(Bundle args) throws Exception {
        String path = args.getString("path", "");
        URI relative = new URI(path);
        if (relative.isAbsolute() || relative.getRawAuthority() != null || relative.getFragment() != null
                || path.contains("\\") || path.contains("\r") || path.contains("\n")
                || !(relative.getPath().startsWith("/api/") || relative.getPath().startsWith("/media/"))
                || !relative.normalize().getPath().equals(relative.getPath())) throw new IOException("Invalid request path");
        String method = args.getString("method", "GET");
        if (!Arrays.asList("GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS").contains(method)) throw new IOException("Invalid method");
        File response = ipcFile(args.getString("response"));
        String body = args.getString("body");
        if (body != null) body = ipcFile(body).getPath();
        JSONObject reply = new JSONObject(runtime.callAttr("request", method, path,
            args.getString("headers", "{}"), body, response.getPath()).toString());
        Bundle result = new Bundle();
        result.putInt("status", reply.getInt("status"));
        result.putString("headers", reply.getJSONObject("headers").toString());
        result.putString("response", response.getPath());
        return result;
    }

    static void transfer(InputStream input, OutputStream output, long limit) throws IOException {
        byte[] bytes = new byte[65536]; long total = 0; int count;
        while ((count = input.read(bytes)) != -1) {
            total += count;
            if (total > limit) throw new IOException("Catalog transfer exceeds its size limit");
            output.write(bytes, 0, count);
        }
    }

    @Override public void onDestroy() {
        worker.shutdownNow();
        // The process owns one interpreter and one catalog. No engine is retained
        // after unbind, and stale Python module state cannot cross catalogs.
        android.os.Process.killProcess(android.os.Process.myPid());
        super.onDestroy();
    }
}
