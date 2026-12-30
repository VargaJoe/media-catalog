#Requires -Version 7.0
[CmdletBinding()]
param([string]$JavaHome, [string]$SdkRoot, [string]$Python = '.build/beta-windows-venv/Scripts/python.exe', [switch]$AllowDirty, [string]$OutputRoot,
      [string]$SigningDirectory = "$env:USERPROFILE/.codex/signing/media-catalog",
      [string]$PreviousKeyStore = "$env:USERPROFILE/.android/debug.keystore")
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
$ApkSigner = Get-ChildItem -LiteralPath (Join-Path $SelectedSdk 'build-tools') -Directory | Sort-Object Name -Descending | ForEach-Object { Join-Path $_.FullName 'lib/apksigner.jar' } | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
if (-not $ApkSigner) { throw 'Android SDK apksigner is required.' }
$Policy = Get-Content -LiteralPath (Join-Path $RepoRoot 'packaging/beta-policy.json') -Raw | ConvertFrom-Json
$CurrentStore = Join-Path $SigningDirectory 'media-catalog.p12'
$Lineage = Join-Path $SigningDirectory 'media-catalog.lineage'
$Passwords = @{
    CATALOG_PREVIOUS = Join-Path $SigningDirectory 'previous.dpapi'
    CATALOG_CURRENT = Join-Path $SigningDirectory 'signing.dpapi'
}
foreach ($File in @($PreviousKeyStore, $CurrentStore, $Lineage) + @($Passwords.Values)) {
    if (-not (Test-Path -LiteralPath $File -PathType Leaf)) { throw 'Incomplete Android signing profile. See docs/beta-packaging.md.' }
}
if ((Get-FileHash -LiteralPath $Lineage).Hash -ne $Policy.androidLineageSha256) { throw 'Unexpected Android signing lineage.' }

function New-SignedApk([string]$Unsigned, [string]$OutputPath) {
    # Give only the short-lived signer process access to the passwords.
    $Start = [Diagnostics.ProcessStartInfo]::new()
    $Start.FileName = Join-Path $SelectedJava 'bin/java.exe'
    $Start.UseShellExecute = $false
    $Start.WorkingDirectory = $RepoRoot
    foreach ($Arg in @(
        '-jar', $ApkSigner, 'sign', '--rotation-min-sdk-version', $Policy.androidRotationMinSdk,
        '--lineage', $Lineage, '--ks', $PreviousKeyStore, '--ks-key-alias', 'androiddebugkey',
        '--ks-pass', 'env:CATALOG_PREVIOUS', '--next-signer', '--ks', $CurrentStore,
        '--ks-key-alias', 'media-catalog', '--ks-pass', 'env:CATALOG_CURRENT',
        '--v4-signing-enabled', 'false', '--out', $OutputPath, $Unsigned
    )) { $Start.ArgumentList.Add($Arg) }
    try {
        foreach ($Name in $Passwords.Keys) {
            $Secret = ConvertTo-SecureString (Get-Content -LiteralPath $Passwords[$Name] -Raw).Trim()
            try { $Start.Environment[$Name] = [pscredential]::new('local', $Secret).GetNetworkCredential().Password }
            finally { $Secret.Dispose() }
        }
        $Signer = [Diagnostics.Process]::Start($Start)
    } finally {
        foreach ($Name in $Passwords.Keys) { $null = $Start.Environment.Remove($Name) }
    }
    try {
        $Signer.WaitForExit()
        if ($Signer.ExitCode -ne 0) { throw 'Android signing failed.' }
    } finally { $Signer.Dispose() }
}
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
    foreach ($Suffix in @('', '.manifest.json', '.sha256')) {
        if (Test-Path -LiteralPath ($Artifact + $Suffix)) { throw "Versioned output exists; preserve it: $Artifact$Suffix" }
    }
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
    $Unsigned = 'android/app/build/outputs/apk/beta/app-beta-unsigned.apk'
    $Staging = Join-Path $RepoRoot ('.build/android-signed/' + [guid]::NewGuid())
    New-Item -ItemType Directory -Path $Staging | Out-Null
    $Candidate = Join-Path $Staging (Split-Path $Artifact -Leaf)
    New-SignedApk $Unsigned $Candidate
    & $Python scripts/beta_package.py finalize --artifact $Candidate --manifest "$Assets/build-manifest.json" --apksigner-jar $ApkSigner
    if ($LASTEXITCODE -ne 0) { throw 'Final APK signature, inventory or provenance verification failed.' }
    New-Item -ItemType Directory -Force -Path (Split-Path $Artifact) | Out-Null
    foreach ($Suffix in @('.manifest.json', '.sha256', '')) {
        [IO.File]::Move($Candidate + $Suffix, [IO.Path]::Combine($RepoRoot, $Artifact) + $Suffix)
    }
    Write-Host "Signed sideload beta APK: $Artifact"
} finally {
    foreach ($Name in $Saved.Keys) { [Environment]::SetEnvironmentVariable($Name, $Saved[$Name], 'Process') }
    Pop-Location
}
