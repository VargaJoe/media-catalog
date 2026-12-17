package io.gitjoe.mediacatalog;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.Intent;
import android.graphics.Bitmap;
import android.net.Uri;
import android.os.Bundle;
import android.provider.MediaStore;
import androidx.activity.result.ActivityResult;
import androidx.core.content.FileProvider;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;

@CapacitorPlugin(name = "PhotoInput")
public class PhotoInputPlugin extends Plugin {
    private final AtomicBoolean busy = new AtomicBoolean();
    private final ExecutorService worker = Executors.newSingleThreadExecutor();
    private volatile boolean destroyed;
    private volatile PluginCall currentCall;
    private File cameraFile;
    private Uri cameraUri;

    @Override public void load() {
        // A killed process cannot restore a JavaScript promise. Discard orphaned app photos.
        cleanOrphanedPhotos();
    }

    private File directory() { return new File(getContext().getCacheDir(), "photo-intake"); }

    private void cleanOrphanedPhotos() {
        File[] files = directory().listFiles();
        if (files != null) {
            for (File file : files) {
                // This plugin creates only ordinary files in its dedicated directory.
                if (file.isFile()) file.delete();
            }
        }
    }

    private boolean begin(PluginCall call) {
        if (destroyed) {
            call.reject("The photo operation was interrupted. Open the app and try again.", "PHOTO_INTERRUPTED");
            return false;
        }
        if (!busy.compareAndSet(false, true)) {
            call.reject("A photo operation is already running. Wait for it to finish and try again.", "PHOTO_BUSY");
            return false;
        }
        currentCall = call;
        return true;
    }

    @PluginMethod public void getPhoto(PluginCall call) {
        String source = call.getString("source");
        if (!"camera".equals(source) && !"gallery".equals(source)) {
            call.reject("Choose Camera or Gallery as the photo source.", "INVALID_SOURCE");
            return;
        }
        if (!begin(call)) return;
        getActivity().runOnUiThread(() -> {
            if (destroyed) return;
            cleanOrphanedPhotos();
            try {
                Intent intent;
                if ("camera".equals(source)) {
                    File folder = directory();
                    if (!folder.isDirectory() && !folder.mkdirs()) throw new IOException();
                    cameraFile = File.createTempFile("capture-", ".jpg", folder);
                    cameraUri = FileProvider.getUriForFile(getContext(), getContext().getPackageName() + ".photo-input", cameraFile);
                    intent = new Intent(MediaStore.ACTION_IMAGE_CAPTURE);
                    intent.putExtra(MediaStore.EXTRA_OUTPUT, cameraUri);
                    intent.setClipData(ClipData.newRawUri("Photo capture", cameraUri));
                    intent.addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION | Intent.FLAG_GRANT_READ_URI_PERMISSION);
                } else {
                    // The system grants access to this selected image only. No persisted grant.
                    intent = new Intent(Intent.ACTION_OPEN_DOCUMENT);
                    intent.addCategory(Intent.CATEGORY_OPENABLE);
                    intent.setType("image/*");
                }
                startActivityForResult(call, intent, "photoResult");
            } catch (ActivityNotFoundException exception) {
                fail(call, new PhotoInputException("PHOTO_UNAVAILABLE", "No camera or photo picker is available. Choose another source."));
            } catch (SecurityException exception) {
                fail(call, new PhotoInputException("PHOTO_PERMISSION_DENIED", "Photo access was denied. Allow access in the camera or picker and try again."));
            } catch (IOException | IllegalArgumentException exception) {
                fail(call, new PhotoInputException("PHOTO_ERROR", "The photo source could not be opened. Try again."));
            }
        });
    }

    @ActivityCallback private void photoResult(PluginCall call, ActivityResult result) {
        if (call == null || destroyed || !busy.get() || currentCall != call) {
            cleanupCamera();
            if (call != null && !destroyed) {
                call.reject("The photo operation was interrupted. Choose the photo again.", "PHOTO_INTERRUPTED");
                getBridge().releaseCall(call);
            }
            return;
        }
        if (result.getResultCode() != Activity.RESULT_OK) {
            fail(call, new PhotoInputException("PHOTO_CANCELLED", "No photo was selected. Choose Camera or Gallery to try again."));
            return;
        }
        final File captured = cameraFile;
        final Uri selected = result.getData() == null ? null : result.getData().getData();
        if (captured == null && (selected == null || !"content".equals(selected.getScheme()))) {
            fail(call, new PhotoInputException("INVALID_IMAGE", "The selected photo cannot be opened. Choose it again."));
            return;
        }
        revokeCameraGrant();
        worker.execute(() -> {
            try {
                byte[] bytes = captured == null
                    ? PhotoImage.read(getContext().getContentResolver().openInputStream(selected))
                    : PhotoImage.read(new FileInputStream(captured));
                JSObject data = PhotoImage.normalized(bytes);
                if (!destroyed) call.resolve(data);
                finish(call);
            } catch (PhotoInputException exception) {
                fail(call, exception);
            } catch (SecurityException exception) {
                fail(call, new PhotoInputException("PHOTO_PERMISSION_DENIED", "Photo access was denied. Choose the image again in the system picker."));
            } catch (IOException | RuntimeException exception) {
                fail(call, new PhotoInputException("PHOTO_ERROR", "The photo could not be opened. Choose it again."));
            } catch (OutOfMemoryError error) {
                fail(call, PhotoImage.memoryError());
            }
        });
    }

    @PluginMethod public void recognize(PluginCall call) {
        if (!begin(call)) return;
        worker.execute(() -> {
            try {
                Bitmap bitmap = PhotoImage.fromBase64(call.getString("base64"));
                if (destroyed) { bitmap.recycle(); finish(call); return; }
                PhotoRecognizer.Operation operation = PhotoRecognizer.recognize(bitmap);
                operation.result().addOnCompleteListener(Runnable::run, result -> {
                    if (destroyed) return;
                    if (result.isSuccessful()) call.resolve(result.getResult());
                    else {
                        Exception exception = result.getException();
                        PhotoInputException safe = exception instanceof PhotoInputException
                            ? (PhotoInputException) exception : new PhotoInputException("RECOGNITION_FAILED", "Recognition failed. Retry or enter the book manually.");
                        call.reject(safe.getMessage(), safe.code);
                    }
                });
                // On timeout keep the busy guard until the SDK has released its input bitmap.
                operation.finished().addOnCompleteListener(Runnable::run, ignored -> finish(call));
            } catch (PhotoInputException exception) {
                fail(call, exception);
            } catch (RuntimeException exception) {
                fail(call, new PhotoInputException("RECOGNITION_FAILED", "Recognition failed. Retry or enter the book manually."));
            } catch (OutOfMemoryError error) {
                fail(call, PhotoImage.memoryError());
            }
        });
    }

    private synchronized void revokeCameraGrant() {
        if (cameraUri != null) {
            getContext().revokeUriPermission(cameraUri, Intent.FLAG_GRANT_WRITE_URI_PERMISSION | Intent.FLAG_GRANT_READ_URI_PERMISSION);
            cameraUri = null;
        }
    }

    private synchronized void cleanupCamera() {
        revokeCameraGrant();
        if (cameraFile != null) { cameraFile.delete(); cameraFile = null; }
    }

    private void finish(PluginCall call) {
        cleanupCamera();
        getBridge().releaseCall(call);
        if (currentCall == call) { currentCall = null; busy.set(false); }
    }

    private void fail(PluginCall call, PhotoInputException exception) {
        if (!destroyed) call.reject(exception.getMessage(), exception.code);
        finish(call);
    }

    @Override protected Bundle saveInstanceState() {
        // Never put photo bytes or file paths in activity saved state.
        return new Bundle();
    }

    @Override protected void handleOnDestroy() {
        destroyed = true;
        cleanupCamera();
        cleanOrphanedPhotos();
        worker.shutdown();
    }
}
