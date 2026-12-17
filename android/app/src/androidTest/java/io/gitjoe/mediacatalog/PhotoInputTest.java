package io.gitjoe.mediacatalog;

import static org.junit.Assert.*;
import android.content.Context;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Paint;
import android.graphics.Typeface;
import android.util.Base64;
import androidx.core.content.FileProvider;
import androidx.exifinterface.media.ExifInterface;
import androidx.test.core.app.ActivityScenario;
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
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.concurrent.TimeUnit;
import org.junit.Test;
import org.junit.runner.RunWith;

/** Real bundled ML Kit pipeline and Android image/storage boundaries on a runtime. */
@RunWith(AndroidJUnit4.class)
public class PhotoInputTest {
    static Bitmap textPhoto() {
        Bitmap image = Bitmap.createBitmap(1500, 1100, Bitmap.Config.ARGB_8888);
        Canvas canvas = new Canvas(image);
        canvas.drawColor(Color.WHITE);
        Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG);
        paint.setColor(Color.BLACK);
        paint.setTypeface(Typeface.create("sans-serif", Typeface.BOLD));
        paint.setTextSize(96);
        canvas.drawText("A kis herceg", 75, 160, paint);
        paint.setTextSize(64);
        canvas.drawText("Antoine de Saint-Exupéry", 75, 300, paint);
        canvas.drawText("Árvíztűrő tükörfúrógép", 75, 440, paint);
        paint.setTextSize(52);
        canvas.drawText("Móra Könyvkiadó, Budapest", 75, 600, paint);
        canvas.drawText("ISBN 978-963-415-793-9", 75, 730, paint);
        canvas.drawText("Ő és ű: magyar ékezetek", 75, 880, paint);
        return image;
    }

    private static JSObject recognize(Bitmap bitmap) throws Exception {
        PhotoRecognizer.Operation operation = PhotoRecognizer.recognize(bitmap);
        try { return Tasks.await(operation.result(), 45, TimeUnit.SECONDS); }
        finally {
            Tasks.await(operation.finished(), 45, TimeUnit.SECONDS);
            assertTrue("Engine must release its bitmap", bitmap.isRecycled());
        }
    }

    @Test public void bundledModelReadsHungarianTextAndLineGeometry() throws Exception {
        JSObject result = recognize(textPhoto());
        assertEquals(PhotoRecognizer.ENGINE, result.getString("engine"));
        String text = result.getString("text");
        assertTrue("Printed title must be recognized", text.contains("A kis herceg"));
        assertTrue("Accented publisher must survive Unicode serialization", text.contains("Móra"));
        // Exact double-accent accuracy varies by device; the public-fixture test
        // records it separately. OCR remains an editable observation in the UI.
        assertTrue("Printed ISBN must be recognized", text.contains("978-963-415-793-9"));
        assertEquals(text, new String(text.getBytes(StandardCharsets.UTF_8), StandardCharsets.UTF_8));
        var lines = result.getJSONArray("lines");
        assertTrue(lines.length() >= 5);
        for (int i = 0; i < lines.length(); i++) {
            var bounds = lines.getJSONObject(i).getJSONObject("bounds");
            assertTrue(bounds.getInt("x") >= 0 && bounds.getInt("y") >= 0);
            assertTrue(bounds.getInt("width") > 0 && bounds.getInt("height") > 0);
            assertTrue(bounds.getInt("x") + bounds.getInt("width") <= 1500);
            assertTrue(bounds.getInt("y") + bounds.getInt("height") <= 1100);
        }
    }

    @Test public void bundledBarcodeModelReadsIsbnAndNonBookEanWithoutInventingIsbn() throws Exception {
        for (String value : new String[]{"9789634157939", "5901234123457"}) {
            Bitmap image = Bitmap.createBitmap(1500, 800, Bitmap.Config.ARGB_8888);
            Canvas canvas = new Canvas(image);
            canvas.drawColor(Color.WHITE);
            BitMatrix code = new EAN13Writer().encode(value, BarcodeFormat.EAN_13, 1200, 350);
            Paint paint = new Paint();
            paint.setColor(Color.BLACK);
            for (int x = 0; x < code.getWidth(); x++) {
                if (code.get(x, 0)) canvas.drawRect(150 + x, 200, 151 + x, 550, paint);
            }
            JSObject result = recognize(image);
            var barcodes = result.getJSONArray("barcodes");
            assertEquals(1, barcodes.length());
            assertEquals(value, barcodes.getJSONObject(0).getString("raw_value"));
            assertEquals("EAN_13", barcodes.getJSONObject(0).getString("format"));
            // ISBN validation belongs to the JS domain layer; raw non-book EAN remains raw.
            assertFalse(result.has("isbn"));
        }
    }

    @Test public void exifRotationAndPrivateMetadataAreNormalizedAway() throws Exception {
        Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        File file = new File(context.getCacheDir(), "photo-normalization-test.jpg");
        Bitmap original = textPhoto();
        try {
            try (FileOutputStream output = new FileOutputStream(file)) { original.compress(Bitmap.CompressFormat.JPEG, 92, output); }
            ExifInterface exif = new ExifInterface(file);
            exif.setAttribute(ExifInterface.TAG_ORIENTATION, String.valueOf(ExifInterface.ORIENTATION_ROTATE_90));
            exif.setAttribute(ExifInterface.TAG_GPS_LATITUDE, "47/1,30/1,0/1");
            exif.setAttribute(ExifInterface.TAG_GPS_LATITUDE_REF, "N");
            exif.setAttribute(ExifInterface.TAG_USER_COMMENT, "private test metadata");
            exif.saveAttributes();
            JSObject photo = PhotoImage.normalized(PhotoImage.read(new java.io.FileInputStream(file)));
            assertEquals("jpeg", photo.getString("format"));
            assertEquals(1100, photo.getInt("width"));
            assertEquals(1500, photo.getInt("height"));
            byte[] prepared = Base64.decode(photo.getString("base64"), Base64.NO_WRAP);
            assertTrue(prepared.length < 5 * 1024 * 1024);
            ExifInterface stripped = new ExifInterface(new java.io.ByteArrayInputStream(prepared));
            assertNull(stripped.getAttribute(ExifInterface.TAG_GPS_LATITUDE));
            assertNull(stripped.getAttribute(ExifInterface.TAG_USER_COMMENT));
            int orientation = stripped.getAttributeInt(ExifInterface.TAG_ORIENTATION, ExifInterface.ORIENTATION_UNDEFINED);
            assertTrue("Prepared pixels must not request a further EXIF rotation",
                orientation == ExifInterface.ORIENTATION_UNDEFINED || orientation == ExifInterface.ORIENTATION_NORMAL);
        } finally { original.recycle(); file.delete(); }
    }

    @Test public void allEightExifOrientationsMovePixelCornersCorrectly() {
        Bitmap bitmap = Bitmap.createBitmap(2, 3, Bitmap.Config.ARGB_8888);
        bitmap.setPixel(0, 0, Color.RED);
        bitmap.setPixel(1, 0, Color.GREEN);
        bitmap.setPixel(0, 2, Color.BLUE);
        bitmap.setPixel(1, 2, Color.YELLOW);
        int[][] topCorners = {{Color.RED, Color.GREEN}, {Color.GREEN, Color.RED},
            {Color.YELLOW, Color.BLUE}, {Color.BLUE, Color.YELLOW}, {Color.RED, Color.BLUE},
            {Color.BLUE, Color.RED}, {Color.YELLOW, Color.GREEN}, {Color.GREEN, Color.YELLOW}};
        try {
            for (int orientation = 1; orientation <= 8; orientation++) {
                Bitmap oriented = PhotoImage.orient(bitmap, orientation);
                assertEquals(topCorners[orientation - 1][0], oriented.getPixel(0, 0));
                assertEquals(topCorners[orientation - 1][1], oriented.getPixel(oriented.getWidth() - 1, 0));
                if (oriented != bitmap) oriented.recycle();
            }
        } finally { bitmap.recycle(); }
    }

    @Test public void largePhotographIsSampledAndInvalidDataIsActionable() throws Exception {
        Bitmap bitmap = Bitmap.createBitmap(4000, 2100, Bitmap.Config.ARGB_8888);
        byte[] bytes;
        try (ByteArrayOutputStream output = new ByteArrayOutputStream()) {
            bitmap.compress(Bitmap.CompressFormat.JPEG, 80, output);
            bytes = output.toByteArray();
        } finally { bitmap.recycle(); }
        JSObject normalized = PhotoImage.normalized(bytes);
        assertTrue(normalized.getInt("width") <= 2000 && normalized.getInt("height") <= 2000);
        try { PhotoImage.decode(new byte[]{1, 2, 3}); fail("Invalid photo accepted"); }
        catch (PhotoInputException expected) { assertEquals("INVALID_IMAGE", expected.code); }
        try { PhotoImage.fromBase64("A".repeat(PhotoInputLimits.MAX_BASE64_CHARS + 4)); fail("Oversized photo accepted"); }
        catch (PhotoInputException expected) { assertEquals("IMAGE_TOO_LARGE", expected.code); }
    }

    @Test public void recognitionDeadlineReturnsTypedTimeoutAndEventuallyReleasesInput() throws Exception {
        Bitmap bitmap = textPhoto();
        PhotoRecognizer.Operation operation = PhotoRecognizer.recognize(bitmap, 1);
        try {
            Tasks.await(operation.result(), 45, TimeUnit.SECONDS);
            fail("The deliberately short recognition deadline should expire");
        } catch (java.util.concurrent.ExecutionException expected) {
            assertTrue(expected.getCause() instanceof PhotoInputException);
            assertEquals("RECOGNITION_TIMEOUT", ((PhotoInputException) expected.getCause()).code);
        } finally {
            Tasks.await(operation.finished(), 45, TimeUnit.SECONDS);
            assertTrue("Do not recycle while the SDK still uses input", bitmap.isRecycled());
        }
    }

    @Test public void providerSharesOnlyDedicatedPhotoCacheAndStartupRemovesOrphans() throws Exception {
        Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        String authority = context.getPackageName() + ".photo-input";
        File folder = new File(context.getCacheDir(), "photo-intake");
        assertTrue(folder.isDirectory() || folder.mkdirs());
        File orphan = new File(folder, "orphan-test.jpg");
        assertTrue(orphan.createNewFile() || orphan.isFile());
        assertEquals("content", FileProvider.getUriForFile(context, authority, orphan).getScheme());
        try { FileProvider.getUriForFile(context, authority, new File(context.getCacheDir(), "outside.jpg")); fail("Provider escaped photo cache"); }
        catch (IllegalArgumentException expected) { /* Expected security boundary. */ }
        try (ActivityScenario<MainActivity> scenario = ActivityScenario.launch(MainActivity.class)) {
            scenario.onActivity(activity -> {
                assertNotNull(activity.getBridge().getPlugin("PhotoInput"));
                assertFalse("Restart must remove interrupted capture", orphan.exists());
                assertFalse(activity.getBridge().getConfig().isLoggingEnabled());
            });
        }
        PackageInfo info = context.getPackageManager().getPackageInfo(context.getPackageName(), PackageManager.GET_PERMISSIONS);
        var permissions = info.requestedPermissions == null ? java.util.Collections.<String>emptyList() : Arrays.asList(info.requestedPermissions);
        for (String permission : new String[]{"android.permission.CAMERA", "android.permission.READ_MEDIA_IMAGES",
                "android.permission.READ_EXTERNAL_STORAGE", "android.permission.WRITE_EXTERNAL_STORAGE"}) assertFalse(permissions.contains(permission));
    }
}
