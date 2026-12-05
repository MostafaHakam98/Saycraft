# Native installer smoke: no real user profile, bot token or provider account is used.
param([string]$Installer = '', [switch]$DisposableMachine)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
if ($env:OS -ne 'Windows_NT') { throw 'This check must run on native Windows.' }
if ($env:CI -ne 'true' -and !$DisposableMachine) { throw 'Run installer acceptance only on a disposable Windows account/VM, with -DisposableMachine. NSIS writes installation registry entries.' }
$root = Split-Path $PSScriptRoot -Parent
$version = (Get-Content -LiteralPath (Join-Path $root 'package.json') -Raw | ConvertFrom-Json).version
if (!$Installer) { $Installer = Join-Path $root "apps/desktop/release/Jarvis-Setup-$version-x64.exe" }
$work = Join-Path ([IO.Path]::GetTempPath()) ('Jarvis installer smoke ' + [Guid]::NewGuid().ToString('N'))
$install = Join-Path $work 'Installed Jarvis'
New-Item -ItemType Directory -Path $work | Out-Null
$original = $env:JARVIS_DESKTOP_EXECUTABLE
$toolReport = Join-Path $env:LOCALAPPDATA 'Jarvis\tools\setup-report.json'
$reportBefore = if (Test-Path -LiteralPath $toolReport) { (Get-Item -LiteralPath $toolReport).LastWriteTimeUtc.Ticks } else { $null }
try {
    # /D must be the final unquoted NSIS argument, including when the directory contains spaces.
    $process = Start-Process -FilePath $Installer -ArgumentList "/S /currentuser /D=$install" -PassThru
    if (!$process.WaitForExit(180000)) { $process.Kill(); throw 'Silent Jarvis installation timed out.' }
    if ($process.ExitCode -ne 0) { throw "Jarvis installer failed: $($process.ExitCode)" }
    $manifest = Get-Content -LiteralPath (Join-Path $install 'resources/app/package.json') -Raw | ConvertFrom-Json
    if ($manifest.version -ne $version) { throw 'The installed app version is stale.' }
    foreach ($name in @('Install-Tools.ps1','Setup-Helpers.ps1','tools.json','tool-sources.html')) {
        $installedFile = Join-Path $install "resources/setup/$name"
        $sourceFile = Join-Path $root "apps/desktop/resources/windows/$name"
        if ((Get-FileHash -LiteralPath $installedFile).Hash -ne (Get-FileHash -LiteralPath $sourceFile).Hash) { throw "Installed setup resource is stale: $name" }
    }
    $sourceDist = Join-Path $root 'apps/desktop/dist'
    foreach ($file in Get-ChildItem -LiteralPath $sourceDist -Recurse -File | Where-Object { $_.Extension -ne '.map' -and !$_.Name.EndsWith('.d.ts') }) {
        $relative = $file.FullName.Substring($sourceDist.Length + 1)
        $installedFile = Join-Path $install "resources/app/dist/$relative"
        if ((Get-FileHash -LiteralPath $file.FullName).Hash -ne (Get-FileHash -LiteralPath $installedFile).Hash) { throw "Installed payload is stale: $relative" }
    }
    # Silent installer must not bootstrap the default checked agent tools.
    $reportAfter = if (Test-Path -LiteralPath $toolReport) { (Get-Item -LiteralPath $toolReport).LastWriteTimeUtc.Ticks } else { $null }
    if ($reportBefore -ne $reportAfter) { throw 'Silent app installation unexpectedly invoked optional tool setup.' }
    $env:JARVIS_DESKTOP_EXECUTABLE = Join-Path $install 'Jarvis.exe'
    & node (Join-Path $PSScriptRoot 'desktop-test.mjs') ui
    if ($LASTEXITCODE -ne 0) { throw 'Installed native Windows UI smoke failed.' }
    Write-Output 'PASS native Windows installer, packaged setup resources and installed UI smoke'
} finally {
    $env:JARVIS_DESKTOP_EXECUTABLE = $original
    # Keep the isolated install when a check fails so the runner artifacts/logs can diagnose it.
    Write-Output "Isolated Windows installation: $install"
}
