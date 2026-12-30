# Windows and Android builds

The package version is `0.6.0-beta.8`. Android uses `versionCode 16`.
The [packaging policy](../packaging/beta-policy.json) defines the build inputs,
lockfiles, permitted archive layout and expected beta signing certificate.

Use a clean Git checkout, Git, Node.js 22, npm, Python 3.12 and PowerShell on
Windows. Run all commands from the repository root. Start by installing the
JavaScript dependencies and checking the version and packaging rules.

```powershell
npm ci --ignore-scripts --no-fund
New-Item -ItemType Directory -Force .build | Out-Null
py -3.12 scripts/beta_package.py version
py -3.12 -m unittest discover -s tests -p test_beta_package.py
npm run test:client
```

Build both targets from the same commit when comparing manifests. The packaging
scripts check source state and refuse to replace versioned outputs. Keep prior
outputs separately. Use `-AllowDirty` only for local experiments.

## Windows x64

The preparation script downloads and verifies the CPython archive specified in
[windows-toolchain.json](../packaging/windows-toolchain.json). Run it once.
If the pinned interpreter already exists, reuse it. Keep this packaging
environment separate from the server and Android build environments.

```powershell
py -3.12 scripts/prepare_windows_toolchain.py
.build/toolchains/python-3.14.10/python.exe -m venv .build/beta-windows-current-venv
$python = ".build/beta-windows-current-venv/Scripts/python.exe"
& $python -m pip install -r packaging/requirements-desktop.txt
& $python -m pip check
./scripts/build_windows.ps1
```

The script generates the UI, runs desktop tests, collects notices and builds
a PyInstaller directory and ZIP. Launch the executable from the complete
directory on Windows with WebView2 available.

- `dist/windows/0.6.0-beta.8/MediaCatalog/MediaCatalog.exe`
- `artifacts/0.6.0-beta.8/MediaCatalog-0.6.0-beta.8-windows-x64.zip`

To exercise the packaged app, use a test profile and run

```powershell
$env:MEDIA_CATALOG_WINDOWS_EXE = "$PWD/dist/windows/0.6.0-beta.8/MediaCatalog/MediaCatalog.exe"
npm run test:windows-packaged
npm run test:windows-lifecycle
```

## Android

Install JDK 21, Android SDK platform 36 and SDK build tools including
`apksigner`. Set `JAVA_HOME` and `ANDROID_HOME` to those installations.
Use Docker with Linux containers for the native Python dependencies. The
Gradle wrapper and dependency verification metadata are in `android/`.

The Chaquopy host requires Python 3.12. Prepare the [native wheelhouse](../packaging/android/README.md)
for `arm64-v8a` and `x86_64` before the first APK build.

```powershell
py -3.12 -m venv .venv-desktop
./scripts/build_android_python.ps1 -BuildNative
```

For a development APK on a separate test device or emulator, use the local
debug signing configuration. This route uses the default Python environment
created above.

```powershell
npm run android:sync
./android/gradlew.bat -p android :app:assembleDebug :app:testDebugUnitTest :app:lintDebug
```

For the non-debuggable **beta** variant, use PowerShell 7 on the signing
workstation. Gradle produces an unsigned APK. The packaging script signs it
with the Android SDK after assembly and verifies the APK before publishing
it to the local artifact directory.

```powershell
./scripts/build_android_debug.ps1 -Python .venv-desktop/Scripts/python.exe
```

The script synchronizes the UI, resolves verified runtime artifacts and their
notices, runs the beta assembly, tests and lint, and checks the APK signer.
The resulting package is
`artifacts/0.6.0-beta.8/MediaCatalog-0.6.0-beta.8-android-beta.apk`.

### Android signing profile and recovery

Android 9 and newer use the Media Catalog certificate through
[APK signer rotation](https://developer.android.com/tools/apksigner).
Android 7 and 8 require the previous signer for in-place updates. Keep both
stores and the signed rotation proof while supporting these Android versions.
The packaging policy pins the proof and both certificate fingerprints.
The final check verifies the APK across API 24–27 and 28–36, the ordered
certificate chain and the previous signer's capabilities. The previous certificate
retains installed-data and signature-permission trust. AndroidX declares
a signature-level receiver permission that needs this continuity during
an update. Apps signed with the previous key may therefore qualify for
signature permissions. Review this before adding any new ones. Shared UID,
rollback and authentication capabilities stay disabled for that signer.
Use disposable devices for development builds.

Keep all signing files outside the checkout in a private Windows user directory.
The default profile is `$HOME/.codex/signing/media-catalog`. Override it with
`-SigningDirectory` using an absolute path. Restore these files from verified
backups into a new profile, leaving the backups untouched.

- `media-catalog.p12` contains alias `media-catalog`.
- `media-catalog.lineage` contains the public proof of rotation.
- Keep the previous store (alias `androiddebugkey`) separate. Pass its absolute
  path with `-PreviousKeyStore` if it differs from `$HOME/.android/debug.keystore`.

Use each restored store's own password for both the store and key. Create the
two local password files under the Windows account that runs packaging.
These DPAPI files are specific to that account and machine.
Set `$SigningDirectory` to the restored profile directory before running these
commands.

```powershell
Read-Host 'Media Catalog store password' -AsSecureString |
    ConvertFrom-SecureString | Out-File "$SigningDirectory/signing.dpapi" -NoClobber
Read-Host 'Previous store password' -AsSecureString |
    ConvertFrom-SecureString | Out-File "$SigningDirectory/previous.dpapi" -NoClobber
```

Verify an update over the previous beta on a disposable emulator
before distribution. Never regenerate a missing signing identity.

## Inspect the results

For each packaged beta, compare the adjacent `.manifest.json` and `.sha256`
files with the actual archive. Verify the source commit, clean state, version,
target, dependency inputs and Android signing certificate where applicable.
Check [distribution requirements](distribution.md) for notices and source.
Use disposable catalogs to exercise local creation, offline reopen, a cover
attachment, an import preview and a remote HTTPS connection on each platform.
Before updating an Android installation, verify its package ID and certificate,
the increasing version code and the availability of a backup.
