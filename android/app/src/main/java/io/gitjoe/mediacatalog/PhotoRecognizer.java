package io.gitjoe.mediacatalog;

import android.graphics.Bitmap;
import android.graphics.Rect;
import android.os.Handler;
import android.os.Looper;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.google.android.gms.tasks.Task;
import com.google.android.gms.tasks.TaskCompletionSource;
import com.google.android.gms.tasks.Tasks;
import com.google.mlkit.vision.barcode.BarcodeScanner;
import com.google.mlkit.vision.barcode.BarcodeScannerOptions;
import com.google.mlkit.vision.barcode.BarcodeScanning;
import com.google.mlkit.vision.barcode.common.Barcode;
import com.google.mlkit.vision.common.InputImage;
import com.google.mlkit.vision.text.Text;
import com.google.mlkit.vision.text.TextRecognition;
import com.google.mlkit.vision.text.TextRecognizer;
import com.google.mlkit.vision.text.latin.TextRecognizerOptions;
import java.util.List;
import java.util.concurrent.Executor;

/** Bundled on-device models only. No network/image upload/provider calls. */
final class PhotoRecognizer {
    static final String ENGINE = "mlkit-latin-bundled";
    static final long TIMEOUT_MS = 30000;
    private static final Executor DIRECT = Runnable::run;

    static final class Operation {
        final TaskCompletionSource<JSObject> result = new TaskCompletionSource<>();
        final TaskCompletionSource<Void> finished = new TaskCompletionSource<>();
        Task<JSObject> result() { return result.getTask(); }
        Task<Void> finished() { return finished.getTask(); }
    }

    private PhotoRecognizer() {}

    /** Owns and recycles the supplied bitmap after both SDK tasks actually stop using it. */
    static Operation recognize(Bitmap bitmap) { return recognize(bitmap, TIMEOUT_MS); }

    static Operation recognize(Bitmap bitmap, long timeoutMs) {
        Operation operation = new Operation();
        TextRecognizer textRecognizer = null;
        BarcodeScanner barcodeScanner = null;
        try {
            textRecognizer = TextRecognition.getClient(TextRecognizerOptions.DEFAULT_OPTIONS);
            barcodeScanner = BarcodeScanning.getClient(new BarcodeScannerOptions.Builder()
                .setBarcodeFormats(Barcode.FORMAT_EAN_13).build());
            InputImage image = InputImage.fromBitmap(bitmap, 0);
            Handler handler = new Handler(Looper.getMainLooper());
            Runnable timeout = () -> operation.result.trySetException(new PhotoInputException("RECOGNITION_TIMEOUT",
                "Recognition took too long. Try a clearer or smaller photo, or enter the book manually."));
            handler.postDelayed(timeout, Math.max(1, timeoutMs));
            Task<Text> textTask = textRecognizer.process(image);
            Task<List<Barcode>> barcodeTask;
            try {
                barcodeTask = barcodeScanner.process(image);
            } catch (RuntimeException | OutOfMemoryError exception) {
                // Do not recycle while the text task still owns the bitmap.
                barcodeTask = Tasks.forException(new PhotoInputException("RECOGNITION_FAILED",
                    "Recognition could not finish. Retry or enter the book manually."));
            }
            final Task<List<Barcode>> finalBarcodeTask = barcodeTask;
            final TextRecognizer finalTextRecognizer = textRecognizer;
            final BarcodeScanner finalBarcodeScanner = barcodeScanner;
            Tasks.whenAllComplete(textTask, barcodeTask).addOnCompleteListener(DIRECT, ignored -> {
                handler.removeCallbacks(timeout);
                try {
                    if (!textTask.isSuccessful() || !finalBarcodeTask.isSuccessful()) {
                        operation.result.trySetException(new PhotoInputException("RECOGNITION_FAILED",
                            "Recognition could not finish. Retry or enter the book manually."));
                    } else if (!operation.result().isComplete()) {
                        operation.result.trySetResult(toJson(textTask.getResult(), finalBarcodeTask.getResult(),
                            bitmap.getWidth(), bitmap.getHeight()));
                    }
                } catch (RuntimeException exception) {
                    operation.result.trySetException(new PhotoInputException("RECOGNITION_FAILED",
                        "Recognition could not finish. Retry or enter the book manually."));
                } catch (OutOfMemoryError error) {
                    operation.result.trySetException(PhotoImage.memoryError());
                } finally {
                    finalTextRecognizer.close();
                    finalBarcodeScanner.close();
                    bitmap.recycle();
                    operation.finished.trySetResult(null);
                }
            });
        } catch (RuntimeException exception) {
            if (textRecognizer != null) textRecognizer.close();
            if (barcodeScanner != null) barcodeScanner.close();
            bitmap.recycle();
            operation.result.trySetException(new PhotoInputException("RECOGNITION_FAILED",
                "Recognition is unavailable. Retry or enter the book manually."));
            operation.finished.trySetResult(null);
        } catch (OutOfMemoryError error) {
            if (textRecognizer != null) textRecognizer.close();
            if (barcodeScanner != null) barcodeScanner.close();
            bitmap.recycle();
            operation.result.trySetException(PhotoImage.memoryError());
            operation.finished.trySetResult(null);
        }
        return operation;
    }

    private static JSObject toJson(Text text, List<Barcode> barcodes, int width, int height) {
        JSArray lines = new JSArray();
        for (Text.TextBlock block : text.getTextBlocks()) {
            for (Text.Line line : block.getLines()) {
                Rect bounds = line.getBoundingBox();
                if (bounds == null) continue;
                JSObject box = new JSObject();
                box.put("x", Math.min(width, Math.max(0, bounds.left)));
                box.put("y", Math.min(height, Math.max(0, bounds.top)));
                box.put("width", Math.max(0, Math.min(width, bounds.right) - Math.max(0, bounds.left)));
                box.put("height", Math.max(0, Math.min(height, bounds.bottom) - Math.max(0, bounds.top)));
                JSObject entry = new JSObject();
                entry.put("text", line.getText());
                entry.put("bounds", box);
                lines.put(entry);
            }
        }
        JSArray codes = new JSArray();
        for (Barcode barcode : barcodes) {
            if (barcode.getRawValue() == null || barcode.getRawValue().isEmpty()) continue;
            JSObject entry = new JSObject();
            entry.put("raw_value", barcode.getRawValue());
            entry.put("format", "EAN_13");
            codes.put(entry);
        }
        JSObject data = new JSObject();
        data.put("engine", ENGINE);
        data.put("text", text.getText());
        data.put("lines", lines);
        data.put("barcodes", codes);
        data.put("width", width);
        data.put("height", height);
        return data;
    }
}
