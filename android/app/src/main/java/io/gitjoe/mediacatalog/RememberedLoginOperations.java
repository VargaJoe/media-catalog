package io.gitjoe.mediacatalog;

import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/** Process-wide ordering also covers activity/plugin recreation: queued forget wins after store. */
final class RememberedLoginOperations {
    private static final ExecutorService WORKER = Executors.newSingleThreadExecutor();
    private RememberedLoginOperations() {}
    static void submit(Runnable operation) { WORKER.execute(operation); }
}
