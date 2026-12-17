[CmdletBinding()]
param([string]$JavaHome, [string]$SdkRoot, [string]$Python = '.build/beta-windows-venv/Scripts/python.exe', [switch]$AllowDirty, [string]$OutputRoot)
$ErrorActionPreference = 'Stop'
$RepoRoot = Split-Path -Parent $PSScriptRoot
function Test-JavaHome([string]$Candidate) {
    if (-not $Candidate) { return $false }
    $Java = Join-Path $Candidate 'bin/java.exe'
    if (-not (Test-Path -LiteralPath $Java)) { return $false }
    try {
        $Version = (& $Java --version | Out-String)
        return $LASTEXITCODE -eq 0 -and $Version -match '^(?:openjdk|java)\s+(\d+)' -and [int]$Matches[1] -ge 21
    } catch { return $false }
}
$SelectedJava = @($JavaHome, $env:JAVA_HOME, (Join-Path $RepoRoot '.build/toolchains/jdk-21.0.12.1+1'), 'C:/Program Files/Android/Android Studio/jbr') | Where-Object { Test-JavaHome $_ } | Select-Object -First 1
if (-not $SelectedJava) { throw 'JDK21+ required; pass -JavaHome.' }
$SelectedSdk = @($SdkRoot, $env:ANDROID_SDK_ROOT, $env:ANDROID_HOME, "$env:LOCALAPPDATA/Android/Sdk") | Where-Object { $_ -and (Test-Path -LiteralPath (Join-Path $_ 'platforms/android-36')) } | Select-Object -First 1
if (-not $SelectedSdk) { throw 'Android SDK platform36 required; pass -SdkRoot.' }
$ApkSigner = Get-ChildItem -LiteralPath (Join-Path $SelectedSdk 'build-tools') -Directory | Sort-Object Name -Descending | ForEach-Object { Join-Path $_.FullName 'apksigner.bat' } | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
if (-not $ApkSigner) { throw 'Android SDK apksigner is required.' }
# Refuse before Gradle can silently create a replacement debug identity.
if (-not (Test-Path -LiteralPath (Join-Path $env:USERPROFILE '.android/debug.keystore'))) { throw 'Existing Android debug identity is missing. Restore the approved original keystore; do not generate or replace it.' }
$Saved = @{}
foreach ($Name in @('JAVA_HOME','ANDROID_HOME','ANDROID_SDK_ROOT','GRADLE_USER_HOME','PYTHONPYCACHEPREFIX','Path')) { $Saved[$Name] = [Environment]::GetEnvironmentVariable($Name, 'Process') }
Push-Location $RepoRoot
try {
    $env:JAVA_HOME = $SelectedJava; $env:ANDROID_HOME = $SelectedSdk; $env:ANDROID_SDK_ROOT = $SelectedSdk
    $env:GRADLE_USER_HOME = Join-Path $RepoRoot '.build/gradle'
    $env:PYTHONPYCACHEPREFIX = Join-Path $RepoRoot '.build/python-cache'
    $env:Path = "$(Join-Path $SelectedJava 'bin');$($Saved['Path'])"
    $Version = (& $Python scripts/beta_package.py version | Out-String).Trim()
    if ($LASTEXITCODE -ne 0) { throw 'Version consistency check failed.' }
    $Build = "build/beta-android/$Version"
    $Artifact = "artifacts/$Version/MediaCatalog-$Version-android-beta.apk"
    if ($OutputRoot) {
        $PreviewRoot = [IO.Path]::GetFullPath([IO.Path]::Combine($RepoRoot, $OutputRoot))
        if (-not $PreviewRoot.StartsWith($RepoRoot.TrimEnd('\') + '\', [StringComparison]::OrdinalIgnoreCase)) { throw 'Preview output must stay inside the project workspace.' }
        $Build = Join-Path $PreviewRoot "build-android/$Version"
        $Artifact = Join-Path $PreviewRoot "artifacts/MediaCatalog-$Version-android-beta.apk"
    }
    $Assets = "$Build/beta"
    if (Test-Path -LiteralPath $Artifact) { throw "Versioned artifact exists; preserve it: $Artifact" }
    New-Item -ItemType Directory -Force -Path $Assets | Out-Null
    $JavaVersion = (& (Join-Path $SelectedJava 'bin/java.exe') --version | Select-Object -First 1)
    $Prepare = @('scripts/beta_package.py','prepare','--target','android','--output',"$Assets/build-manifest.json", '--tool', "java=$JavaVersion", '--tool','gradle=8.14.3','--tool','androidSdk=36')
    if ($AllowDirty) { $Prepare += '--allow-dirty' }
    & $Python @Prepare
    if ($LASTEXITCODE -ne 0) { throw 'Source provenance preflight failed.' }
    & npm.cmd run android:sync
    if ($LASTEXITCODE -ne 0) { throw 'Android UI sync failed.' }
    & (Join-Path $RepoRoot 'android/gradlew.bat') -p android --no-daemon :app:writeBetaRuntimeDependencies --rerun-tasks --dependency-verification strict
    if ($LASTEXITCODE -ne 0) { throw 'Android dependency verification failed.' }
    & $Python scripts/beta_package.py notices --target android --output "$Assets/THIRD_PARTY_NOTICES"
    if ($LASTEXITCODE -ne 0) { throw 'Original runtime license collection failed.' }
    Copy-Item -LiteralPath LICENSE,NOTICE.md -Destination "$Assets"
    New-Item -ItemType Directory -Force -Path "$Assets/licenses" | Out-Null
    Copy-Item -LiteralPath licenses/MediaCatalog-artwork.txt -Destination "$Assets/licenses"
    $AssetDirectory = (Resolve-Path -LiteralPath $Build).Path
    $BuildPython = (Resolve-Path -LiteralPath $Python).Path
    & (Join-Path $RepoRoot 'android/gradlew.bat') -p android --no-daemon "-PbetaAssetsDirectory=$AssetDirectory" "-PandroidBuildPython=$BuildPython" :app:assembleBeta :app:testBetaUnitTest :app:lintBeta
    if ($LASTEXITCODE -ne 0) { throw 'Android beta build/test/lint failed.' }
    $Apk = 'android/app/build/outputs/apk/beta/app-beta.apk'
    $CertificateOutput = (& $ApkSigner verify --verbose --print-certs $Apk | Out-String)
    if ($LASTEXITCODE -ne 0 -or $CertificateOutput -notmatch 'Signer #1 certificate SHA-256 digest:\s*([0-9a-fA-F]{64})') { throw 'APK signature verification failed.' }
    $Certificate = $Matches[1].ToLowerInvariant()
    $Policy = Get-Content -LiteralPath packaging/beta-policy.json -Raw | ConvertFrom-Json
    if ($Certificate -ne $Policy.androidCertificateSha256) { throw 'APK signer does not match the preserved beta identity.' }
    New-Item -ItemType Directory -Force -Path (Split-Path $Artifact) | Out-Null
    Copy-Item -LiteralPath $Apk -Destination $Artifact
    & $Python scripts/beta_package.py finalize --artifact $Artifact --manifest "$Assets/build-manifest.json" --certificate $Certificate
    if ($LASTEXITCODE -ne 0) { throw 'Final APK inventory/provenance verification failed.' }
    Write-Host "Signed sideload beta APK: $Artifact"
} finally {
    foreach ($Name in $Saved.Keys) { [Environment]::SetEnvironmentVariable($Name, $Saved[$Name], 'Process') }
    Pop-Location
}
