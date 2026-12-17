# Android Python runtime dependencies

The Capacitor app embeds Chaquopy 17.2 / CPython 3.12 in its private catalog
service. `android/app/src/main/python` provides the Android startup module;
`src/` supplies the existing complete API and domain engine. Minimum API is 24;
the packaged ABIs are `arm64-v8a` and `x86_64`.

From the repository root, using Python 3.12 and an existing Docker Linux engine:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/build_android_python.ps1 -BuildNative
```

Subsequent APK builds can reuse the compiled Pillow 13 wheels:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/build_android_python.ps1
$env:PYTHONPYCACHEPREFIX = "$PWD/.build/android-python/pycache"
# Then use scripts/build_android_debug.ps1 with the existing JDK21/Android SDK36.
```

Set Gradle `-PandroidBuildPython=C:/path/to/python.exe` to override the default
`.venv-desktop/Scripts/python.exe`. The host's Python major/minor must be 3.12;
its micro version may differ from the embedded interpreter.

`sources-lock.json` fixes download URLs and SHA256 digests. The preparer creates
an offline wheelhouse, requirements file, wheel hashes, and ELF audit under
`.build/android-python/`. It validates every included native object's ABI,
16 KB load alignment, and bundled dynamic dependencies. Repacking sets stable
ZIP timestamps and recomputes RECORD hashes. Cached downloads are revalidated.
Gradle prepares these inputs automatically before Python requirements are
packaged, and rejects a bootstrap manifest before building an app.

OpenCV 4.12.0.88 and NumPy 2.2.2 retain the existing OpenCV <5 contract. Pydantic
2.11.10 is paired with its exact required core 2.33.2. SQLAlchemy 2.1.6 uses its
upstream pure Python wheel; the existing synchronous SQLite engine does not
need the optional greenlet/asyncio extra. Base Uvicorn uses asyncio/h11 rather
than optional uvloop/reloader packages.

Native package wheels come from the Flet package index; no Flet UI or shell is
included. The adapter relocates their `opt/lib/*.so` to `chaquopy/lib/` and keeps
upstream Python, metadata, data, and licenses. NDK 27d libc++ is pinned with the
native dependency wheels. CPython and SQLite come from Chaquopy.
The selected libtiff wheel omitted its licenses; the adapter supplies the
unmodified grants from the exact upstream 4.7.0 source, including Berkeley's.

Pillow 13.0.0 is built from its pinned upstream source using pinned mobile-forge
and the Android build patch here. The patch disables host-directory guessing
and an optional unsupported Brotli dependency; it does not change Pillow's
image codecs or security fixes. Native compilation runs in the dedicated
Docker volume `media-catalog-android-python-build`; source caches and output
wheels stay under `.build/android-python`. The image uses Linux NDK 27d and an
exact Python 3.12.13 base image. Both Pillow ABIs are built explicitly.

PyZ3950's pinned source is pure Python at runtime. Its obsolete distutils/dummy
extension installer is replaced with a deterministic pure wheel preserving
the package, data, source notices, and PLY 3.11 requirement. MarkupSafe's optional
speedup is omitted in favor of its shipped Python implementation.

`-Bootstrap` is only for the initial import/build experiment using Pillow 12.3.
Its manifest explicitly reports `bootstrap_only:true`; it is not a beta artifact
or release acceptance. Normal preparation requires Pillow 13 for both ABIs.

The runtime probe must import FastAPI, SQLite/SQLAlchemy, Pydantic/core, Pillow,
NumPy/OpenCV, PyZ3950/PLY, and pymarc, then exercise actual PNG/JPEG roundtrips,
ORB operations, SQL persistence, and a parsed Z39.50 query on an isolated
emulator. ELF checks and emulator results do not replace physical ARM64 phone
acceptance.

Primary references: [Chaquopy Gradle plugin](https://chaquo.com/chaquopy/doc/current/android.html),
[Chaquopy17.2 release notes](https://chaquo.com/chaquopy/doc/current/changelog.html),
[pinned mobile-forge](https://github.com/flet-dev/mobile-forge/tree/b38989fa3954c8a491347bdce4196dedeacae399),
[Pillow13 JPEG advisory](https://github.com/python-pillow/Pillow/security/advisories/GHSA-8g5g-8vmr-9782),
[Pillow13 EXIF advisory](https://github.com/python-pillow/Pillow/security/advisories/GHSA-g4qv-2jxx-769h).
