package io.gitjoe.mediacatalog;

import android.content.ContentProvider;
import android.content.ContentValues;
import android.content.pm.PackageManager;
import android.database.Cursor;
import android.net.Uri;
import android.os.Binder;
import android.os.Bundle;
import java.util.Arrays;

/** Test-APK-only administration. The production APK never contains this provider. */
public final class CatalogFixtureControlProvider extends ContentProvider {
    static final String AUTHORITY = "io.gitjoe.mediacatalog.test.catalog-control";
    @Override public boolean onCreate() { return true; }

    @Override public Bundle call(String method, String argument, Bundle extras) {
        PackageManager packages = getContext().getPackageManager();
        String[] callers = packages.getPackagesForUid(Binder.getCallingUid());
        if (callers == null || !Arrays.asList(callers).contains("io.gitjoe.mediacatalog")
            || packages.checkSignatures("io.gitjoe.mediacatalog", getContext().getPackageName()) != PackageManager.SIGNATURE_MATCH) {
            throw new SecurityException("Only the same-signed catalog instrumentation target may administer synthetic fixtures");
        }
        long identity = Binder.clearCallingIdentity();
        try { return CatalogFixtureProvider.control(getContext(), method, argument); }
        finally { Binder.restoreCallingIdentity(identity); }
    }

    @Override public Cursor query(Uri uri, String[] projection, String selection, String[] arguments, String order) { throw new UnsupportedOperationException(); }
    @Override public String getType(Uri uri) { throw new UnsupportedOperationException(); }
    @Override public Uri insert(Uri uri, ContentValues values) { throw new UnsupportedOperationException(); }
    @Override public int delete(Uri uri, String selection, String[] arguments) { throw new UnsupportedOperationException(); }
    @Override public int update(Uri uri, ContentValues values, String selection, String[] arguments) { throw new UnsupportedOperationException(); }
}
