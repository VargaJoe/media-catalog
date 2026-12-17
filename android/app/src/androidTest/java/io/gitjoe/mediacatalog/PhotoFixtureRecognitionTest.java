package io.gitjoe.mediacatalog;

import static org.junit.Assert.*;
import android.content.Context;
import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Paint;
import android.util.Base64;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import com.getcapacitor.JSObject;
import com.google.android.gms.tasks.Tasks;
import com.google.zxing.BarcodeFormat;
import com.google.zxing.common.BitMatrix;
import com.google.zxing.oned.EAN13Writer;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.TimeUnit;
import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Assume;
import org.junit.Test;
import org.junit.runner.RunWith;

/** Opt-in local/publisher fixtures live only in the test APK, never production assets. */
@RunWith(AndroidJUnit4.class)
public class PhotoFixtureRecognitionTest {
    private static JSObject recognize(JSObject normalized) throws Exception {
        PhotoRecognizer.Operation operation = PhotoRecognizer.recognize(PhotoImage.fromBase64(normalized.getString("base64")));
        try { return Tasks.await(operation.result(), 45, TimeUnit.SECONDS); }
        finally { Tasks.await(operation.finished(), 45, TimeUnit.SECONDS); }
    }

    private static Bitmap syntheticIsbnBarcode(String isbn) throws Exception {
        Bitmap image = Bitmap.createBitmap(1500, 800, Bitmap.Config.ARGB_8888);
        Canvas canvas = new Canvas(image);
        canvas.drawColor(Color.WHITE);
        BitMatrix code = new EAN13Writer().encode(isbn, BarcodeFormat.EAN_13, 1200, 350);
        Paint paint = new Paint();
        paint.setColor(Color.BLACK);
        for (int x = 0; x < code.getWidth(); x++) {
            if (code.get(x, 0)) canvas.drawRect(150 + x, 200, 151 + x, 550, paint);
        }
        return image;
    }

    /** Export exactly the prepared pixels supplied to the actual ML Kit pipeline. */
    private static JSObject syntheticResult(Context app, Bitmap bitmap, String filename, String expectedIsbn) throws Exception {
        JSObject normalized;
        try (ByteArrayOutputStream output = new ByteArrayOutputStream()) {
            assertTrue(bitmap.compress(Bitmap.CompressFormat.PNG, 100, output));
            normalized = PhotoImage.normalized(output.toByteArray());
        } finally { bitmap.recycle(); }
        File source = new File(app.getExternalFilesDir(null), filename);
        try (FileOutputStream output = new FileOutputStream(source)) {
            output.write(Base64.decode(normalized.getString("base64"), Base64.NO_WRAP));
        }
        assertTrue(source.length() > 0);
        JSObject result = recognize(normalized);
        result.put("fixture", filename);
        result.put("synthetic", true);
        result.put("expected_isbn", expectedIsbn);
        return result;
    }

    @Test public void optionalRealCoversExportActualBundledRecognizerResults() throws Exception {
        Context instrumentation = InstrumentationRegistry.getInstrumentation().getContext();
        Context app = InstrumentationRegistry.getInstrumentation().getTargetContext();
        byte[] manifest;
        try (InputStream input = instrumentation.getAssets().open("photo-fixtures.json")) {
            manifest = PhotoImage.read(input);
        } catch (IOException missing) {
            Assume.assumeTrue("Opt in using -PphotoFixtures=<ignored fixture directory>", false);
            return;
        }
        JSONArray fixtures = new JSONObject(new String(manifest, StandardCharsets.UTF_8)).getJSONArray("fixtures");
        assertTrue("A fixture run must include covers", fixtures.length() >= 2);
        JSONArray results = new JSONArray();
        for (int index = 0; index < fixtures.length(); index++) {
            JSONObject fixture = fixtures.getJSONObject(index);
            String filename = fixture.getString("file");
            assertTrue("Only flat fixture names are allowed", filename.matches("[A-Za-z0-9_.-]+\\.(jpg|jpeg|png|webp)"));
            byte[] bytes;
            try (InputStream input = instrumentation.getAssets().open(filename)) { bytes = PhotoImage.read(input); }
            JSObject normalized = PhotoImage.normalized(bytes);
            JSObject recognized = recognize(normalized);
            assertTrue("Actual cover should contain recognizable text", !recognized.getString("text").trim().isEmpty());
            recognized.put("fixture", filename);
            recognized.put("expected_isbn", fixture.optString("expected_isbn", ""));
            results.put(recognized);
        }
        JSObject barcodeResult = syntheticResult(app, syntheticIsbnBarcode("9789634157939"),
            "synthetic-isbn-2019.jpg", "9789634157939");
        JSONArray barcodes = barcodeResult.getJSONArray("barcodes");
        boolean recognizedIsbn = false;
        for (int index = 0; index < barcodes.length(); index++) {
            if ("9789634157939".equals(barcodes.getJSONObject(index).getString("raw_value"))) recognizedIsbn = true;
        }
        assertTrue("Actual bundled barcode model must decode the synthetic ISBN", recognizedIsbn);
        results.put(barcodeResult);
        JSObject hungarianResult = syntheticResult(app, PhotoInputTest.textPhoto(),
            "synthetic-hungarian-text.jpg", "9789634157939");
        String hungarianText = hungarianResult.getString("text");
        results.put(hungarianResult);
        JSONObject accuracy = new JSONObject()
            .put("title_exact", hungarianText.contains("A kis herceg"))
            .put("publisher_exact", hungarianText.contains("Móra"))
            .put("accent_probe_exact", hungarianText.contains("Árvíztűrő"));
        // This is a measured accuracy probe, not a promise that every accent is
        // recognized perfectly on every Android font/device. Preserve mistakes
        // as observations for the editable OCR review, never repair from fixtures.
        JSONObject report = new JSONObject().put("engine", PhotoRecognizer.ENGINE)
            .put("fixtures", results).put("hungarian_accuracy_probe", accuracy);
        File destination = new File(app.getExternalFilesDir(null), "photo-fixture-results.json");
        try (FileOutputStream output = new FileOutputStream(destination)) {
            output.write(report.toString(2).getBytes(StandardCharsets.UTF_8));
        }
        assertTrue(destination.length() > 0);
        assertTrue("Actual Hungarian title/publisher/ISBN must be readable; accent probe is recorded separately",
            hungarianText.contains("A kis herceg") && hungarianText.contains("Móra")
                && hungarianText.contains("978-963-415-793-9"));
    }
}
