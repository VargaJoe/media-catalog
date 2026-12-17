package io.gitjoe.mediacatalog;

import static org.junit.Assert.*;
import android.content.Context;
import android.content.ContextWrapper;
import android.content.SharedPreferences;
import android.security.keystore.KeyInfo;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import java.io.File;
import java.io.FileInputStream;
import java.io.ByteArrayOutputStream;
import java.lang.reflect.Proxy;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.util.ArrayList;
import java.util.Collections;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;
import javax.crypto.SecretKey;
import javax.crypto.SecretKeyFactory;
import org.junit.After;
import org.junit.Before;
import org.junit.Test;
import org.junit.runner.RunWith;

/** Real AndroidKeyStore crypto/persistence, isolated from all owner remembered-login records. */
@RunWith(AndroidJUnit4.class)
public class RememberedLoginStoreTest {
    private static final String SERVER = "https://remembered-login.invalid/catalog-one";
    private static final String OTHER_SERVER = "https://remembered-login.invalid/catalog-two";
    private static final String PASSWORD = "Synthetic only — Árvíztűrő 😀  secret";
    private Context context;
    private String namespace;
    private RememberedLoginStore storage;
    private SharedPreferences preferences;

    @Before public void createSyntheticNamespace() {
        context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        namespace = "io.gitjoe.mediacatalog.remembered-login.test." + UUID.randomUUID();
        assertFalse(namespace.equals(RememberedLoginStore.PRODUCTION_NAMESPACE));
        storage = new RememberedLoginStore(context, namespace, false);
        preferences = context.getSharedPreferences(storage.preferencesName, Context.MODE_PRIVATE);
    }

    @After public void clearOnlySyntheticNamespace() throws Exception {
        if (storage == null) return;
        assertTrue(storage.keyAliasPrefix.startsWith("io.gitjoe.mediacatalog.remembered-login.test."));
        // Queue cleanup behind any operations from a failed ordering test.
        CountDownLatch cleaned = new CountDownLatch(1);
        AtomicReference<Throwable> failure = new AtomicReference<>();
        RememberedLoginOperations.submit(() -> {
            try {
                KeyStore keys = keys();
                ArrayList<String> aliases = Collections.list(keys.aliases());
                for (String alias : aliases) if (alias.startsWith(storage.keyAliasPrefix)) keys.deleteEntry(alias);
                assertTrue(preferences.edit().clear().commit());
                assertTrue(context.deleteSharedPreferences(storage.preferencesName));
            } catch (Throwable error) { failure.set(error); }
            finally { cleaned.countDown(); }
        });
        assertTrue("Synthetic secure-storage cleanup timed out", cleaned.await(15, TimeUnit.SECONDS));
        if (failure.get() != null) throw new AssertionError("Synthetic cleanup failed", failure.get());
    }

    private static KeyStore keys() throws Exception {
        KeyStore keys = KeyStore.getInstance("AndroidKeyStore");
        keys.load(null);
        return keys;
    }

    private void cannotLoad(String server) throws Exception {
        try {
            storage.load(server);
            fail("Invalid remembered-login ciphertext was accepted");
        } catch (RememberedLoginException error) {
            assertEquals("REMEMBER_STORED_LOGIN_INVALID", error.code);
            assertFalse(error.getMessage().contains(PASSWORD));
            assertFalse(error.getMessage().contains(SERVER));
        }
    }

    @Test public void encryptedPersistenceUsesNonExportableAes256KeyAndFreshIv() throws Exception {
        assertNull(storage.load(SERVER));
        storage.store(SERVER, PASSWORD);
        String entryKey = storage.entryKey(SERVER);
        String first = preferences.getString(entryKey, null);
        assertNotNull(first);
        assertFalse(entryKey.contains(SERVER));
        assertFalse(first.contains(PASSWORD));
        assertFalse(first.contains(SERVER));
        assertEquals(PASSWORD, new RememberedLoginStore(context, namespace, false).load(SERVER));

        SecretKey key = (SecretKey) keys().getKey(storage.keyAlias(SERVER), null);
        assertEquals("AES", key.getAlgorithm());
        assertNull("AndroidKeyStore key material must not be exportable", key.getEncoded());
        KeyInfo info = (KeyInfo) SecretKeyFactory.getInstance("AES", "AndroidKeyStore").getKeySpec(key, KeyInfo.class);
        assertEquals(256, info.getKeySize());
        assertArrayEquals(new String[]{KeyProperties.BLOCK_MODE_GCM}, info.getBlockModes());
        assertFalse(info.isUserAuthenticationRequired());

        storage.store(SERVER, PASSWORD);
        String second = preferences.getString(entryKey, null);
        assertNotEquals(first, second);
        assertNotEquals(first.split(":")[1], second.split(":")[1]);
        assertEquals(12, Base64.decode(second.split(":")[1], Base64.NO_WRAP).length);
        assertEquals(PASSWORD, storage.load(SERVER));

        File xml = new File(new File(context.getApplicationInfo().dataDir, "shared_prefs"), storage.preferencesName + ".xml");
        String persisted;
        try (FileInputStream input = new FileInputStream(xml); ByteArrayOutputStream output = new ByteArrayOutputStream()) {
            byte[] buffer = new byte[4096];
            for (int count; (count = input.read(buffer)) != -1;) output.write(buffer, 0, count);
            persisted = output.toString(StandardCharsets.UTF_8.name());
        }
        assertFalse("Password must never enter private preferences as plaintext", persisted.contains(PASSWORD));
        assertFalse(persisted.contains(SERVER));
    }

    @Test public void serverAndPrefixIsolationAndTargetedForget() throws Exception {
        storage.store(SERVER, PASSWORD);
        assertNull(storage.load(OTHER_SERVER));
        assertNull(storage.load("https://another-remembered-login.invalid/catalog-one"));
        storage.store(OTHER_SERVER, "Different synthetic password");
        assertEquals(PASSWORD, storage.load(SERVER));
        assertEquals("Different synthetic password", storage.load(OTHER_SERVER));
        storage.forget(SERVER);
        assertNull(new RememberedLoginStore(context, namespace, false).load(SERVER));
        assertFalse(preferences.contains(storage.entryKey(SERVER)));
        assertFalse(keys().containsAlias(storage.keyAlias(SERVER)));
        assertEquals("Different synthetic password", storage.load(OTHER_SERVER));
        // Idempotent forgetting does not create a key or disturb the other server.
        storage.forget(SERVER);
        assertFalse(keys().containsAlias(storage.keyAlias(SERVER)));
    }

    @Test public void authenticatedServerBindingRejectsCopiedCiphertext() throws Exception {
        storage.store(SERVER, PASSWORD);
        storage.store(OTHER_SERVER, "Other synthetic secret");
        // Direct copying fails because each server has its own non-exportable key.
        String first = preferences.getString(storage.entryKey(SERVER), null);
        assertTrue(preferences.edit().putString(storage.entryKey(OTHER_SERVER), first).commit());
        cannotLoad(OTHER_SERVER);
        // Use the target key with source-server AAD to test the independent server binding.
        String[] parts = first.split(":");
        SecretKey otherKey = (SecretKey) keys().getKey(storage.keyAlias(OTHER_SERVER), null);
        javax.crypto.Cipher cipher = javax.crypto.Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(javax.crypto.Cipher.ENCRYPT_MODE, otherKey);
        cipher.updateAAD((storage.preferencesName + "\u0000" + SERVER).getBytes(StandardCharsets.UTF_8));
        byte[] encrypted = cipher.doFinal(PASSWORD.getBytes(StandardCharsets.UTF_8));
        String copied = parts[0] + ":" + Base64.encodeToString(cipher.getIV(), Base64.NO_WRAP)
            + ":" + Base64.encodeToString(encrypted, Base64.NO_WRAP);
        assertTrue(preferences.edit().putString(storage.entryKey(OTHER_SERVER), copied).commit());
        cannotLoad(OTHER_SERVER);
        assertEquals(PASSWORD, storage.load(SERVER));
    }

    @Test public void tamperedAndMalformedRecordsFailClosedUntilForgotten() throws Exception {
        storage.store(SERVER, PASSWORD);
        String key = storage.entryKey(SERVER);
        String original = preferences.getString(key, null);
        String[] parts = original.split(":");
        byte[] bytes = Base64.decode(parts[2], Base64.NO_WRAP);
        bytes[bytes.length - 1] ^= 1;
        assertTrue(preferences.edit().putString(key, "v1:" + parts[1] + ":" + Base64.encodeToString(bytes, Base64.NO_WRAP)).commit());
        cannotLoad(SERVER);
        assertTrue("Corruption must not silently erase a remembered login", preferences.contains(key));
        for (String malformed : new String[]{"", "plaintext-password", "v2:" + parts[1] + ":" + parts[2], "v1:not-base64:bad", "v1::"}) {
            assertTrue(preferences.edit().putString(key, malformed).commit());
            cannotLoad(SERVER);
        }
        storage.forget(SERVER);
        assertNull(storage.load(SERVER));
        storage.store(SERVER, PASSWORD);
        assertEquals(PASSWORD, storage.load(SERVER));
    }

    @Test public void lostKeystoreKeyFailsClosedAndForgetAllowsFreshSignIn() throws Exception {
        storage.store(SERVER, PASSWORD);
        keys().deleteEntry(storage.keyAlias(SERVER));
        cannotLoad(SERVER);
        assertTrue(preferences.contains(storage.entryKey(SERVER)));
        storage.forget(SERVER);
        assertNull(storage.load(SERVER));
        storage.store(SERVER, PASSWORD);
        assertEquals(PASSWORD, storage.load(SERVER));
    }

    @Test public void failedPreferenceDeletionStillDestroysKeyAndReportsFailure() throws Exception {
        for (boolean throwOnEdit : new boolean[]{false, true}) {
            storage.store(SERVER, PASSWORD);
            SharedPreferences failing = (SharedPreferences) Proxy.newProxyInstance(getClass().getClassLoader(),
                new Class<?>[]{SharedPreferences.class}, (proxy, method, arguments) -> {
                    if (!"edit".equals(method.getName())) return method.invoke(preferences, arguments);
                    if (throwOnEdit) throw new IllegalStateException("Synthetic preferences failure");
                    SharedPreferences.Editor editor = preferences.edit();
                    return Proxy.newProxyInstance(getClass().getClassLoader(), new Class<?>[]{SharedPreferences.Editor.class},
                        (editorProxy, editorMethod, editorArguments) -> {
                            if ("commit".equals(editorMethod.getName())) return false;
                            Object result = editorMethod.invoke(editor, editorArguments);
                            return result instanceof SharedPreferences.Editor ? editorProxy : result;
                        });
                });
            Context failingContext = new ContextWrapper(context) {
                @Override public Context getApplicationContext() { return this; }
                @Override public SharedPreferences getSharedPreferences(String name, int mode) {
                    assertEquals(storage.preferencesName, name);
                    return failing;
                }
            };
            RememberedLoginStore failingStorage = new RememberedLoginStore(failingContext, namespace, false);
            try { failingStorage.forget(SERVER); fail("Partial deletion must report a typed failure"); }
            catch (RememberedLoginException error) { assertEquals("REMEMBER_STORAGE_UNAVAILABLE", error.code); }
            assertTrue("Synthetic failed commit must retain ciphertext", preferences.contains(storage.entryKey(SERVER)));
            assertFalse("Key deletion must still run after a preference failure", keys().containsAlias(storage.keyAlias(SERVER)));
            cannotLoad(SERVER);
            storage.forget(SERVER);
            assertNull(storage.load(SERVER));
        }
    }

    @Test public void queuedForgetWinsOverPendingStoreAcrossStorageRecreation() throws Exception {
        CountDownLatch storeEntered = new CountDownLatch(1);
        CountDownLatch allowStore = new CountDownLatch(1);
        CountDownLatch completed = new CountDownLatch(1);
        AtomicReference<Throwable> failure = new AtomicReference<>();
        RememberedLoginOperations.submit(() -> {
            storeEntered.countDown();
            try {
                assertTrue(allowStore.await(10, TimeUnit.SECONDS));
                storage.store(SERVER, PASSWORD);
            } catch (Throwable error) { failure.set(error); }
        });
        try {
            assertTrue(storeEntered.await(5, TimeUnit.SECONDS));
            RememberedLoginOperations.submit(() -> {
                try { new RememberedLoginStore(context, namespace, false).forget(SERVER); }
                catch (Throwable error) { failure.compareAndSet(null, error); }
            });
            RememberedLoginOperations.submit(() -> {
                try {
                    assertNull(new RememberedLoginStore(context, namespace, false).load(SERVER));
                    assertFalse(keys().containsAlias(storage.keyAlias(SERVER)));
                } catch (Throwable error) { failure.compareAndSet(null, error); }
                finally { completed.countDown(); }
            });
        } finally { allowStore.countDown(); }
        assertTrue("Ordered secure-storage operations timed out", completed.await(15, TimeUnit.SECONDS));
        if (failure.get() != null) throw new AssertionError("Queued forget did not win", failure.get());
    }

    @Test public void invalidInputDoesNotCreateCredentialOrKey() throws Exception {
        char[] oversized = new char[1025];
        java.util.Arrays.fill(oversized, 'x');
        for (String password : new String[]{"", " ", new String(oversized)}) {
            try { storage.store(SERVER, password); fail("Invalid password was saved"); }
            catch (RememberedLoginException error) { assertEquals("REMEMBER_INVALID_PASSWORD", error.code); }
        }
        try { storage.store("http://remembered-login.invalid", PASSWORD); fail("HTTP server was saved"); }
        catch (RememberedLoginException error) { assertEquals("REMEMBER_INVALID_SERVER", error.code); }
        assertTrue(preferences.getAll().isEmpty());
        assertFalse(keys().containsAlias(storage.keyAlias(SERVER)));
    }
}
