package io.gitjoe.mediacatalog;

import static org.junit.Assert.*;
import org.junit.Test;

public class PhotoInputLimitsTest {
    @Test public void photographicDimensionsAreBoundedBeforeAllocatingPixels() throws Exception {
        assertEquals(1, PhotoInputLimits.sampleSize(2000, 1300));
        assertEquals(4, PhotoInputLimits.sampleSize(6000, 4000));
        assertEquals(8, PhotoInputLimits.sampleSize(8192, 6144));
        for (int[] size : new int[][]{{0, 20}, {-1, 5}, {20001, 1}, {10001, 10000}, {Integer.MAX_VALUE, Integer.MAX_VALUE}}) {
            try { PhotoInputLimits.sampleSize(size[0], size[1]); fail("Unbounded dimensions were accepted"); }
            catch (PhotoInputException expected) { assertTrue(expected.code.equals("INVALID_IMAGE") || expected.code.equals("IMAGE_TOO_LARGE")); }
        }
    }

    @Test public void recognitionAcceptsOnlyBoundedPlainBase64() throws Exception {
        PhotoInputLimits.validateBase64("aGVsbG8=");
        PhotoInputLimits.validateBase64("YQ==");
        PhotoInputLimits.validateBase64("YWJj");
        for (String value : new String[]{null, "", "a", "Y===", "YQ=+", "YQ==\n", "data:image/jpeg;base64,YQ==", "http://example.test/picture"}) {
            try { PhotoInputLimits.validateBase64(value); fail("Invalid image data was accepted"); }
            catch (PhotoInputException expected) { assertEquals("INVALID_IMAGE", expected.code); }
        }
        try { PhotoInputLimits.validateBase64("A".repeat(PhotoInputLimits.MAX_BASE64_CHARS + 4)); fail("Oversized input accepted"); }
        catch (PhotoInputException expected) { assertEquals("IMAGE_TOO_LARGE", expected.code); }
    }
}
