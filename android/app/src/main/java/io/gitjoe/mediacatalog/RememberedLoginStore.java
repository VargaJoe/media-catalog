package io.gitjoe.mediacatalog;

import android.content.Context;
import android.content.SharedPreferences;
import android.content.pm.ApplicationInfo;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import java.nio.ByteBuffer;
import java.nio.charset.CharacterCodingException;
import java.nio.charset.CodingErrorAction;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.Key;
import java.security.KeyStore;
import java.security.MessageDigest;
import java.util.Arrays;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

/** Password ciphertext only. AndroidKeyStore keys never leave the app's UID. */
final class RememberedLoginStore {
    static final String PRODUCTION_NAMESPACE = "io.gitjoe.mediacatalog.remembered-login.v1";
    private static final String TRANSFORMATION = "AES/GCM/NoPadding";
    private final SharedPreferences preferences;
    final String preferencesName;
    final String keyAliasPrefix;
    private final boolean allowDebugLoopback;

    RememberedLoginStore(Context context) {
        this(context, PRODUCTION_NAMESPACE,
            (context.getApplicationInfo().flags & ApplicationInfo.FLAG_DEBUGGABLE) != 0);
    }

    // Package-private namespace injection keeps instrumentation in isolated, synthetic storage.
    RememberedLoginStore(Context context, String namespace, boolean allowDebugLoopback) {
        if (namespace == null || !namespace.matches("[A-Za-z0-9._-]{1,180}")) {
            throw new IllegalArgumentException("Invalid secure-storage namespace");
        }
        this.preferencesName = namespace + ".preferences";
        this.keyAliasPrefix = namespace + ".key.";
        this.preferences = context.getApplicationContext().getSharedPreferences(preferencesName, Context.MODE_PRIVATE);
        this.allowDebugLoopback = allowDebugLoopback;
    }

    synchronized String load(String suppliedServer) throws RememberedLoginException {
        String server = RememberedLoginValidation.server(suppliedServer, allowDebugLoopback);
        final String record;
        try {
            record = preferences.getString(entryKey(server), null);
        } catch (RuntimeException ignored) {
            throw RememberedLoginException.invalidStoredLogin();
        }
        if (record == null) return null;
        byte[] plaintext = null;
        try {
            if (record.length() > 6000) throw RememberedLoginException.invalidStoredLogin();
            String[] parts = record.split(":", -1);
            if (parts.length != 3 || !"v1".equals(parts[0])) throw RememberedLoginException.invalidStoredLogin();
            byte[] iv = Base64.decode(parts[1], Base64.NO_WRAP);
            byte[] ciphertext = Base64.decode(parts[2], Base64.NO_WRAP);
            if (iv.length != 12 || ciphertext.length < 17 || ciphertext.length > 4112) {
                throw RememberedLoginException.invalidStoredLogin();
            }
            SecretKey key = existingKey(keyStore(), keyAlias(server));
            if (key == null) throw RememberedLoginException.invalidStoredLogin();
            Cipher cipher = Cipher.getInstance(TRANSFORMATION);
            cipher.init(Cipher.DECRYPT_MODE, key, new GCMParameterSpec(128, iv));
            cipher.updateAAD(aad(server));
            plaintext = cipher.doFinal(ciphertext);
            String password = StandardCharsets.UTF_8.newDecoder()
                .onMalformedInput(CodingErrorAction.REPORT).onUnmappableCharacter(CodingErrorAction.REPORT)
                .decode(ByteBuffer.wrap(plaintext)).toString();
            try { RememberedLoginValidation.password(password); }
            catch (RememberedLoginException ignored) { throw RememberedLoginException.invalidStoredLogin(); }
            return password;
        } catch (GeneralSecurityException | CharacterCodingException | RuntimeException ignored) {
            // Missing/invalidated key and tampered/unsupported ciphertext all fail closed.
            throw RememberedLoginException.invalidStoredLogin();
        } finally {
            if (plaintext != null) Arrays.fill(plaintext, (byte) 0);
        }
    }

    synchronized void store(String suppliedServer, String password) throws RememberedLoginException {
        String server = RememberedLoginValidation.server(suppliedServer, allowDebugLoopback);
        RememberedLoginValidation.password(password);
        byte[] plaintext = password.getBytes(StandardCharsets.UTF_8);
        try {
            String alias = keyAlias(server);
            SecretKey key = existingKey(keyStore(), alias);
            if (key == null) {
                KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
                generator.init(new KeyGenParameterSpec.Builder(alias,
                    KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                    .setKeySize(256).setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                    .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                    .setRandomizedEncryptionRequired(true).build());
                key = generator.generateKey();
            }
            Cipher cipher = Cipher.getInstance(TRANSFORMATION);
            // The AndroidKeyStore provider generates a fresh IV for every encryption.
            cipher.init(Cipher.ENCRYPT_MODE, key);
            cipher.updateAAD(aad(server));
            byte[] ciphertext = cipher.doFinal(plaintext);
            byte[] iv = cipher.getIV();
            if (iv == null || iv.length != 12) throw RememberedLoginException.unavailable();
            String record = "v1:" + Base64.encodeToString(iv, Base64.NO_WRAP)
                + ":" + Base64.encodeToString(ciphertext, Base64.NO_WRAP);
            if (!preferences.edit().putString(entryKey(server), record).commit()) {
                throw RememberedLoginException.unavailable();
            }
        } catch (GeneralSecurityException | RuntimeException ignored) {
            throw RememberedLoginException.unavailable();
        } finally {
            Arrays.fill(plaintext, (byte) 0);
        }
    }

    synchronized void forget(String suppliedServer) throws RememberedLoginException {
        String server = RememberedLoginValidation.server(suppliedServer, allowDebugLoopback);
        String entry = entryKey(server);
        String alias = keyAlias(server);
        boolean failed = false;
        try {
            // Attempt both removals independently: either can make a partial failure safe.
            if (!preferences.edit().remove(entry).commit()) failed = true;
        } catch (RuntimeException ignored) {
            failed = true;
        }
        try {
            KeyStore keys = keyStore();
            if (keys.containsAlias(alias)) keys.deleteEntry(alias);
        } catch (GeneralSecurityException | RuntimeException ignored) {
            failed = true;
        }
        // Never claim durable deletion succeeded when either storage operation failed.
        if (failed) throw RememberedLoginException.unavailable();
    }

    String entryKey(String server) throws RememberedLoginException { return "entry." + digest(server); }
    String keyAlias(String server) throws RememberedLoginException { return keyAliasPrefix + digest(server); }

    private byte[] aad(String server) {
        return (preferencesName + "\u0000" + server).getBytes(StandardCharsets.UTF_8);
    }

    private static String digest(String value) throws RememberedLoginException {
        try {
            byte[] bytes = MessageDigest.getInstance("SHA-256").digest(value.getBytes(StandardCharsets.UTF_8));
            StringBuilder hex = new StringBuilder(64);
            for (byte b : bytes) hex.append(Character.forDigit((b >>> 4) & 15, 16)).append(Character.forDigit(b & 15, 16));
            return hex.toString();
        } catch (GeneralSecurityException ignored) {
            throw RememberedLoginException.unavailable();
        }
    }

    private static KeyStore keyStore() throws GeneralSecurityException {
        KeyStore keys = KeyStore.getInstance("AndroidKeyStore");
        try { keys.load(null); }
        catch (java.io.IOException ignored) { throw new GeneralSecurityException(); }
        return keys;
    }

    private static SecretKey existingKey(KeyStore keys, String alias) throws GeneralSecurityException {
        Key key = keys.getKey(alias, null);
        if (key == null) return null;
        if (!(key instanceof SecretKey)) throw new GeneralSecurityException();
        return (SecretKey) key;
    }
}
