[CmdletBinding()]
param(
    [switch]$BuildNative,
    [switch]$Bootstrap,
    [string]$Python
)
$ErrorActionPreference = 'Stop'
$RepoRoot = Split-Path -Parent $PSScriptRoot
if (-not $Python) { $Python = Join-Path $RepoRoot '.venv-desktop/Scripts/python.exe' }
if (-not (Test-Path -LiteralPath $Python)) { throw 'Python 3.12 required; pass -Python.' }
$Version = & $Python -c 'import sys; print(".".join(map(str, sys.version_info[:2])))'
if ($LASTEXITCODE -ne 0 -or $Version -ne '3.12') { throw 'Android build Python must be 3.12.' }
Push-Location $RepoRoot
try {
    if ($BuildNative) {
        & $Python scripts/build_android_python.py --native-sources --download-only
        if ($LASTEXITCODE -ne 0) { throw 'Android source preparation failed.' }
        & docker build -t media-catalog-android-python:3.12 -f packaging/android/native-build.Dockerfile .build/android-python
        if ($LASTEXITCODE -ne 0) { throw 'Android native builder image failed.' }
        $BuildPath = (Resolve-Path '.build/android-python').Path
        $ConfigPath = (Resolve-Path 'packaging/android').Path
        & docker run --rm --mount "type=bind,source=$BuildPath,target=/build" --mount "type=bind,source=$ConfigPath,target=/config,readonly" --mount 'type=volume,source=media-catalog-android-python-build,target=/work' media-catalog-android-python:3.12 bash -c 'cp /config/build-native.sh /work/build-native.sh && exec bash /work/build-native.sh'
        if ($LASTEXITCODE -ne 0) { throw 'Android native wheel compilation failed.' }
    }
    if ($Bootstrap) { & $Python scripts/build_android_python.py --bootstrap }
    else { & $Python scripts/build_android_python.py }
    if ($LASTEXITCODE -ne 0) { throw 'Android wheelhouse preparation failed.' }
} finally { Pop-Location }
