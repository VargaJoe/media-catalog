package io.gitjoe.mediacatalog;

import static org.junit.Assert.*;
import android.app.Activity;
import android.app.Instrumentation;
import android.content.Intent;
import android.content.IntentFilter;
import android.graphics.Bitmap;
import android.net.Uri;
import android.provider.MediaStore;
import android.util.Base64;
import androidx.test.core.app.ActivityScenario;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import java.io.File;
import java.io.ByteArrayOutputStream;
import java.io.OutputStream;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;
import org.junit.Test;
import org.junit.runner.RunWith;

/** Native bridge + intent contract. Intercepted camera is separate from physical-camera proof. */
@RunWith(AndroidJUnit4.class)
public class PhotoInputBridgeTest {
    private String evaluate(ActivityScenario<MainActivity> scenario, String script) throws InterruptedException {
        AtomicReference<String> value = new AtomicReference<>();
        CountDownLatch complete = new CountDownLatch(1);
        scenario.onActivity(activity -> activity.getBridge().getWebView().evaluateJavascript(script, result -> {
            value.set(result); complete.countDown();
        }));
        assertTrue("Native bridge JavaScript did not return", complete.await(10, TimeUnit.SECONDS));
        return value.get();
    }

    private void await(ActivityScenario<MainActivity> scenario, String condition) throws Exception {
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(15);
        do {
            if ("true".equals(evaluate(scenario, condition))) return;
            Thread.sleep(50);
        } while (System.nanoTime() < deadline);
        fail("Photo bridge result did not reach the expected state: " + condition + "; error codes: "
            + evaluate(scenario, "JSON.stringify({photo:window.__photoBridge?.code,recognition:window.__badRecognition,busy:window.__photoBusy,shared:window.__sharedPhotoDiagnostics})"));
    }

    private void ready(ActivityScenario<MainActivity> scenario) throws Exception {
        await(scenario, "location.origin === 'https://localhost' && document.readyState === 'complete'"
            + " && typeof window.Capacitor?.nativePromise === 'function'");
    }

    private void getPhoto(ActivityScenario<MainActivity> scenario, String source) throws Exception {
        evaluate(scenario, "window.__photoBridge = null;"
            + "Capacitor.nativePromise('PhotoInput','getPhoto',{source:'" + source + "'})"
            + ".then(p => window.__photoBridge={ok:true,format:p.format,width:p.width,height:p.height,bytes:p.base64.length})"
            + ".catch(e => window.__photoBridge={ok:false,code:e.code}); true");
    }

    @Test public void cancelledCameraIsActionableAndReleasesBusyGuardAndTempPhoto() throws Exception {
        Instrumentation instrumentation = InstrumentationRegistry.getInstrumentation();
        var monitor = instrumentation.addMonitor(new IntentFilter(MediaStore.ACTION_IMAGE_CAPTURE),
            new Instrumentation.ActivityResult(Activity.RESULT_CANCELED, null), true);
        try (ActivityScenario<MainActivity> scenario = ActivityScenario.launch(MainActivity.class)) {
            ready(scenario);
            for (int attempt = 0; attempt < 2; attempt++) {
                getPhoto(scenario, "camera");
                await(scenario, "window.__photoBridge?.code === 'PHOTO_CANCELLED'");
                File folder = new File(instrumentation.getTargetContext().getCacheDir(), "photo-intake");
                assertNotNull(folder.list());
                assertEquals("Cancelled camera must remove its output", 0, folder.list().length);
            }
            assertEquals(2, monitor.getHits());
        } finally { instrumentation.removeMonitor(monitor); }
    }

    @Test public void cameraIntentAcquiresPhotoWithoutStartingRecognition() throws Exception {
        Instrumentation instrumentation = InstrumentationRegistry.getInstrumentation();
        AtomicReference<Throwable> cameraFailure = new AtomicReference<>();
        var monitor = new Instrumentation.ActivityMonitor() {
            @Override public Instrumentation.ActivityResult onStartActivity(Intent intent) {
                if (!MediaStore.ACTION_IMAGE_CAPTURE.equals(intent.getAction())) return null;
                Bitmap bitmap = PhotoInputTest.textPhoto();
                try {
                    Uri output = intent.getParcelableExtra(MediaStore.EXTRA_OUTPUT);
                    assertNotNull(output);
                    assertEquals(instrumentation.getTargetContext().getPackageName() + ".photo-input", output.getAuthority());
                    assertEquals("content", output.getScheme());
                    assertTrue((intent.getFlags() & Intent.FLAG_GRANT_WRITE_URI_PERMISSION) != 0);
                    try (OutputStream stream = instrumentation.getTargetContext().getContentResolver().openOutputStream(output)) {
                        assertNotNull(stream);
                        bitmap.compress(Bitmap.CompressFormat.JPEG, 90, stream);
                    }
                    return new Instrumentation.ActivityResult(Activity.RESULT_OK, null);
                } catch (Throwable failure) {
                    cameraFailure.set(failure);
                    return new Instrumentation.ActivityResult(Activity.RESULT_CANCELED, null);
                } finally { bitmap.recycle(); }
            }
        };
        instrumentation.addMonitor(monitor);
        try (ActivityScenario<MainActivity> scenario = ActivityScenario.launch(MainActivity.class)) {
            ready(scenario);
            getPhoto(scenario, "camera");
            await(scenario, "window.__photoBridge !== null");
            if (cameraFailure.get() != null) throw new AssertionError("Camera intent contract failed", cameraFailure.get());
            assertEquals("true", evaluate(scenario, "window.__photoBridge.ok === true && window.__photoBridge.format === 'jpeg'"
                + " && window.__photoBridge.width === 1500 && window.__photoBridge.height === 1100"
                + " && window.__photoBridge.bytes > 0"));
            File folder = new File(instrumentation.getTargetContext().getCacheDir(), "photo-intake");
            assertEquals("Successful capture must remove its raw output", 0, folder.list().length);
        } finally { instrumentation.removeMonitor(monitor); }
    }

    @Test public void invalidSourceAndRecognitionDataReturnTypedErrorsThenPickerCanRun() throws Exception {
        Instrumentation instrumentation = InstrumentationRegistry.getInstrumentation();
        IntentFilter picker = new IntentFilter(Intent.ACTION_OPEN_DOCUMENT);
        picker.addDataType("image/*");
        picker.addCategory(Intent.CATEGORY_OPENABLE);
        var monitor = instrumentation.addMonitor(picker,
            new Instrumentation.ActivityResult(Activity.RESULT_CANCELED, null), true);
        try (ActivityScenario<MainActivity> scenario = ActivityScenario.launch(MainActivity.class)) {
            ready(scenario);
            getPhoto(scenario, "unknown");
            await(scenario, "window.__photoBridge?.code === 'INVALID_SOURCE'");
            evaluate(scenario, "window.__badRecognition=null; Capacitor.nativePromise('PhotoInput','recognize',{base64:'garbage'})"
                + ".catch(e => window.__badRecognition=e.code); true");
            await(scenario, "window.__badRecognition === 'INVALID_IMAGE'");
            getPhoto(scenario, "gallery");
            await(scenario, "window.__photoBridge?.code === 'PHOTO_CANCELLED'");
            assertEquals(1, monitor.getHits());
        } finally { instrumentation.removeMonitor(monitor); }
    }

    @Test public void nativeRecognizerReturnsResultAndRejectsConcurrentIntake() throws Exception {
        Bitmap bitmap = PhotoInputTest.textPhoto();
        String base64;
        try (ByteArrayOutputStream output = new ByteArrayOutputStream()) {
            bitmap.compress(Bitmap.CompressFormat.JPEG, 90, output);
            base64 = Base64.encodeToString(output.toByteArray(), Base64.NO_WRAP);
        } finally { bitmap.recycle(); }
        try (ActivityScenario<MainActivity> scenario = ActivityScenario.launch(MainActivity.class)) {
            ready(scenario);
            evaluate(scenario, "window.__nativeOcr=null;window.__photoBusy=null;"
                + "Capacitor.nativePromise('PhotoInput','recognize',{base64:'" + base64 + "'})"
                + ".then(r=>window.__nativeOcr={engine:r.engine,text:r.text,width:r.width,height:r.height})"
                + ".catch(e=>window.__nativeOcr={code:e.code});"
                + "Capacitor.nativePromise('PhotoInput','getPhoto',{source:'gallery'})"
                + ".catch(e=>window.__photoBusy=e.code);true");
            await(scenario, "window.__photoBusy==='PHOTO_BUSY' && window.__nativeOcr!==null");
            assertEquals("true", evaluate(scenario, "window.__nativeOcr.engine==='mlkit-latin-bundled'"
                + " && window.__nativeOcr.text.includes('A kis herceg')"
                + " && window.__nativeOcr.width===1500 && window.__nativeOcr.height===1100"));
        }
    }

    @Test public void sharedPhotoIntakeFactoryCallsActualNativePlugin() throws Exception {
        try (ActivityScenario<MainActivity> scenario = ActivityScenario.launch(MainActivity.class)) {
            ready(scenario);
            await(scenario, "typeof CatalogPhotoIntake==='function' && typeof App==='function'"
                + " && window.MEDIA_CATALOG_CLIENT?.platform==='android'"
                + " && window.catalogClient instanceof EventTarget"
                + " && typeof window.catalogClient.addEventListener==='function'");
            // App normally starts after connecting; its photo factory also works while disconnected.
            evaluate(scenario, "window.__sharedPhotoCodes=null;window.__sharedPhotoDiagnostics={stage:'starting'};"
                + "(async()=>{const diagnostic=window.__sharedPhotoDiagnostics;try{"
                + "diagnostic.stage='app';diagnostic.existingApp=window.app instanceof App;"
                + "if(!(window.app instanceof App))window.app=new App();"
                + "diagnostic.stage='factory';const plugin=window.app.photoIntake.nativePlugin();"
                + "diagnostic.getPhoto=typeof plugin?.getPhoto==='function';"
                + "diagnostic.recognize=typeof plugin?.recognize==='function';"
                + "const codes=[];diagnostic.stage='getPhoto';"
                + "try{const pending=plugin.getPhoto({source:'invalid'});diagnostic.photoPromise=typeof pending?.then==='function';"
                + "await pending;codes.push('UNEXPECTED_SUCCESS');}catch(error){codes.push(String(error.code||error.name));}"
                + "diagnostic.stage='recognize';"
                + "try{const pending=plugin.recognize({base64:'garbage'});diagnostic.recognitionPromise=typeof pending?.then==='function';"
                + "await pending;codes.push('UNEXPECTED_SUCCESS');}catch(error){codes.push(String(error.code||error.name));}"
                + "window.__sharedPhotoCodes=codes;diagnostic.stage='done';"
                + "}catch(error){diagnostic.failedAt=diagnostic.stage;diagnostic.stage='failed';diagnostic.errorType=String(error.name||'Error');"
                + "diagnostic.errorCode=String(error.code||'');}})();true");
            await(scenario, "Array.isArray(window.__sharedPhotoCodes)||window.__sharedPhotoDiagnostics?.stage==='failed'");
            String diagnostics = evaluate(scenario, "JSON.stringify(window.__sharedPhotoDiagnostics)");
            assertEquals(diagnostics, "true", evaluate(scenario, "window.__sharedPhotoDiagnostics.stage==='done'"
                + " && window.__sharedPhotoDiagnostics.getPhoto && window.__sharedPhotoDiagnostics.recognize"
                + " && window.__sharedPhotoDiagnostics.photoPromise && window.__sharedPhotoDiagnostics.recognitionPromise"));
            assertEquals("true", evaluate(scenario, "window.__sharedPhotoCodes[0]==='INVALID_SOURCE'"
                + " && window.__sharedPhotoCodes[1]==='INVALID_IMAGE'"));
        }
    }
}
