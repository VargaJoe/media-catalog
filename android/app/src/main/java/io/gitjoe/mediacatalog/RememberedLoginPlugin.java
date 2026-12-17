package io.gitjoe.mediacatalog;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import org.json.JSONObject;

/** Opt-in persistence. The UI calls store only after successful password authentication. */
@CapacitorPlugin(name = "RememberedLogin")
public class RememberedLoginPlugin extends Plugin {
    private volatile boolean destroyed;
    private RememberedLoginStore storage;

    @Override public void load() {
        try { storage = new RememberedLoginStore(getContext()); }
        catch (RuntimeException ignored) { storage = null; }
    }

    @PluginMethod public void load(PluginCall call) {
        String server = call.getString("server");
        run(call, () -> {
            String password = storage.load(server);
            JSObject response = new JSObject();
            response.put("password", password == null ? JSONObject.NULL : password);
            response.put("remembered", password != null);
            return response;
        });
    }

    @PluginMethod public void store(PluginCall call) {
        String server = call.getString("server");
        String password = call.getString("password");
        run(call, () -> {
            storage.store(server, password);
            JSObject response = new JSObject();
            response.put("saved", true);
            return response;
        });
    }

    @PluginMethod public void forget(PluginCall call) {
        String server = call.getString("server");
        run(call, () -> {
            storage.forget(server);
            JSObject response = new JSObject();
            response.put("forgotten", true);
            return response;
        });
    }

    private interface Operation { JSObject execute() throws RememberedLoginException; }

    private void run(PluginCall call, Operation operation) {
        if (destroyed) {
            call.reject("The sign-in operation was interrupted. Open the app and try again.", "REMEMBER_INTERRUPTED");
            return;
        }
        RememberedLoginOperations.submit(() -> {
            try {
                if (storage == null) throw RememberedLoginException.unavailable();
                JSObject response = operation.execute();
                if (!destroyed) call.resolve(response);
            } catch (RememberedLoginException safe) {
                if (!destroyed) call.reject(safe.getMessage(), safe.code);
            } catch (RuntimeException ignored) {
                if (!destroyed) {
                    RememberedLoginException safe = RememberedLoginException.unavailable();
                    call.reject(safe.getMessage(), safe.code);
                }
            } finally {
                getBridge().releaseCall(call);
            }
        });
    }

    @Override protected void handleOnDestroy() {
        destroyed = true;
        // Complete queued durable actions; never let activity recreation reorder store/forget.
    }
}
