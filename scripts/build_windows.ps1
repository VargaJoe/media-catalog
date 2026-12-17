[CmdletBinding()]
param([string]$Python = '.build/beta-windows-current-venv/Scripts/python.exe', [switch]$AllowDirty, [string]$OutputRoot)
$ErrorActionPreference = 'Stop'
$RepoRoot = Split-Path -Parent $PSScriptRoot
$PreviousCache = $env:PYINSTALLER_CONFIG_DIR
$PreviousPycache = $env:PYTHONPYCACHEPREFIX
$PreviousTemp = $env:TEMP
$PreviousTmp = $env:TMP
Push-Location $RepoRoot
try {
    if (-not (Test-Path -LiteralPath $Python)) { throw 'Create the isolated Python packaging environment described in docs/beta-packaging.md.' }
    $Version = (& $Python scripts/beta_package.py version | Out-String).Trim()
    if ($LASTEXITCODE -ne 0) { throw 'Version consistency check failed.' }
    $Dist = "dist/windows/$Version"
    $Build = "build/beta-windows/$Version"
    $Artifact = "artifacts/$Version/MediaCatalog-$Version-windows-x64.zip"
    if ($OutputRoot) {
        $PreviewRoot = [IO.Path]::GetFullPath([IO.Path]::Combine($RepoRoot, $OutputRoot))
        if (-not $PreviewRoot.StartsWith($RepoRoot.TrimEnd('\') + '\', [StringComparison]::OrdinalIgnoreCase)) { throw 'Preview output must stay inside the project workspace.' }
        $Dist = Join-Path $PreviewRoot "dist-windows/$Version"
        $Build = Join-Path $PreviewRoot "build-windows/$Version"
        $Artifact = Join-Path $PreviewRoot "artifacts/MediaCatalog-$Version-windows-x64.zip"
    }
    if ((Test-Path -LiteralPath $Dist) -or (Test-Path -LiteralPath $Artifact)) { throw "Versioned output already exists; preserve it: $Dist" }
    $env:PYINSTALLER_CONFIG_DIR = Join-Path $RepoRoot '.build/pyinstaller-cache'
    $env:PYTHONPYCACHEPREFIX = Join-Path $RepoRoot '.build/python-current-cache'
    $env:TEMP = Join-Path $RepoRoot '.build/beta-windows-temp'
    $env:TMP = $env:TEMP
    New-Item -ItemType Directory -Force -Path $env:TEMP | Out-Null
    New-Item -ItemType Directory -Force -Path $Build | Out-Null
    $Prepare = @('scripts/beta_package.py','prepare','--target','windows','--output',"$Build/build-manifest.json", '--tool', "pyinstaller=$(& $Python -c 'import PyInstaller; print(PyInstaller.__version__)')")
    if ($AllowDirty) { $Prepare += '--allow-dirty' }
    & $Python @Prepare
    if ($LASTEXITCODE -ne 0) { throw 'Source provenance preflight failed.' }
    & npm.cmd run build:client:windows
    if ($LASTEXITCODE -ne 0) { throw 'Windows UI build failed.' }
    & $Python -m unittest discover -s tests -p 'test_desktop*.py'
    if ($LASTEXITCODE -ne 0) { throw 'Desktop security checks failed.' }
    & $Python scripts/beta_package.py notices --target windows --output "$Build/THIRD_PARTY_NOTICES"
    if ($LASTEXITCODE -ne 0) { throw 'Original runtime license collection failed.' }
    & $Python -m PyInstaller --noconfirm --clean --windowed --onedir --name MediaCatalog `
        --icon "$(Join-Path $RepoRoot 'static/favicon.ico')" `
        --distpath $Dist --workpath "$Build/pyinstaller" --specpath $Build `
        --add-data "$(Join-Path $RepoRoot 'build/client-windows');client-ui" --collect-all webview `
        --paths src --hidden-import desktop --hidden-import desktop_runtime --hidden-import api.main `
        --collect-submodules api --collect-submodules domain --collect-submodules infrastructure `
        --collect-submodules repositories --collect-all PyZ3950 --collect-all pymarc --collect-all tzdata desktop.py
    if ($LASTEXITCODE -ne 0) { throw 'Windows packaging failed.' }
    # The catalog uses still-image features only. Leave the optional video plugin outside the ZIP.
    Get-ChildItem -LiteralPath "$Dist/MediaCatalog/_internal/cv2" -Filter 'opencv_videoio_ffmpeg*.dll' -File |
        Move-Item -Destination $Build
    Copy-Item -LiteralPath LICENSE,NOTICE.md -Destination "$Dist/MediaCatalog"
    New-Item -ItemType Directory -Force -Path "$Dist/MediaCatalog/licenses" | Out-Null
    Copy-Item -LiteralPath licenses/MediaCatalog-artwork.txt -Destination "$Dist/MediaCatalog/licenses"
    Copy-Item -LiteralPath "$Build/build-manifest.json" -Destination "$Dist/MediaCatalog/build-manifest.json"
    Copy-Item -LiteralPath "$Build/THIRD_PARTY_NOTICES" -Destination "$Dist/MediaCatalog/THIRD_PARTY_NOTICES" -Recurse
    New-Item -ItemType Directory -Force -Path (Split-Path $Artifact) | Out-Null
    Compress-Archive -LiteralPath "$Dist/MediaCatalog" -DestinationPath $Artifact
    & $Python scripts/beta_package.py finalize --artifact $Artifact --manifest "$Build/build-manifest.json"
    if ($LASTEXITCODE -ne 0) { throw 'Final Windows inventory/provenance verification failed.' }
    Write-Host "Windows beta ZIP: $Artifact"
    $PreviewExecutable = (Resolve-Path -LiteralPath (Join-Path $Dist 'MediaCatalog/MediaCatalog.exe')).Path
    Write-Host "MEDIA_CATALOG_WINDOWS_EXE=$PreviewExecutable"
} finally {
    $env:PYINSTALLER_CONFIG_DIR = $PreviousCache
    $env:PYTHONPYCACHEPREFIX = $PreviousPycache
    $env:TEMP = $PreviousTemp
    $env:TMP = $PreviousTmp
    Pop-Location
}
