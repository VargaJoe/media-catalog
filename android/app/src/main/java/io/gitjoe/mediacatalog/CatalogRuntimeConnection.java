package io.gitjoe.mediacatalog;

import android.content.*;
import android.os.*;
import java.io.IOException;
import java.util.concurrent.*;
import java.util.concurrent.atomic.AtomicInteger;

/** Small IPC messages reference private files; no large payload crosses Binder. */
final class CatalogRuntimeConnection implements AutoCloseable {
    private final Context context;
    private final CompletableFuture<Messenger> ready = new CompletableFuture<>();
    private final ConcurrentHashMap<Integer, CompletableFuture<Bundle>> pending = new ConcurrentHashMap<>();
    private final AtomicInteger sequence = new AtomicInteger();
    private int pid;
    private boolean bound;
    private final Messenger replies = new Messenger(new Handler(Looper.getMainLooper(), message -> {
        CompletableFuture<Bundle> future = pending.remove(message.arg1);
        if (future != null) future.complete(message.getData());
        return true;
    }));
    private final ServiceConnection connection = new ServiceConnection() {
        @Override public void onServiceConnected(ComponentName name, IBinder binder) { ready.complete(new Messenger(binder)); }
        @Override public void onServiceDisconnected(ComponentName name) {
            for (CompletableFuture<Bundle> future : pending.values()) future.completeExceptionally(new IOException("Catalog process stopped"));
            pending.clear();
        }
        @Override public void onNullBinding(ComponentName name) { ready.completeExceptionally(new IOException("Catalog process unavailable")); }
        @Override public void onBindingDied(ComponentName name) { onServiceDisconnected(name); }
    };

    CatalogRuntimeConnection(Context context) throws IOException {
        this.context = context.getApplicationContext();
        bound = this.context.bindService(new Intent(this.context, CatalogRuntimeService.class), connection, Context.BIND_AUTO_CREATE);
        if (!bound) throw new IOException("The private catalog process could not start");
    }

    Bundle call(int kind, Bundle arguments) throws Exception {
        int id = sequence.incrementAndGet();
        CompletableFuture<Bundle> future = new CompletableFuture<>();
        pending.put(id, future);
        try {
            Message message = Message.obtain(null, kind, id, 0);
            message.setData(arguments); message.replyTo = replies;
            ready.get(15, TimeUnit.SECONDS).send(message);
            Bundle result = future.get(kind == CatalogRuntimeService.START ? 90 : kind == CatalogRuntimeService.REQUEST ? 330 : 75, TimeUnit.SECONDS);
            if (!result.getBoolean("ok")) throw new IOException(result.getString("diagnostic", result.getString("error")));
            if (kind == CatalogRuntimeService.START) pid = result.getInt("pid");
            return result;
        } finally { pending.remove(id); }
    }

    @Override public void close() {
        if (!bound) return;
        try { if (ready.isDone()) call(CatalogRuntimeService.STOP, new Bundle()); }
        catch (Exception ignored) { }
        context.unbindService(connection); bound = false;
        if (pid > 0 && pid != android.os.Process.myPid()) android.os.Process.killProcess(pid);
        for (CompletableFuture<Bundle> future : pending.values()) future.completeExceptionally(new IOException("Catalog closed"));
        pending.clear();
    }
}
