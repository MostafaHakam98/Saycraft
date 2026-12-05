# No installers, accounts or network access. Runs on Windows PowerShell 5.1 and pwsh.
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
$setup = Join-Path $root 'apps/desktop/resources/windows/Install-Tools.ps1'
. (Join-Path $root 'apps/desktop/resources/windows/Setup-Helpers.ps1')
$work = Join-Path ([IO.Path]::GetTempPath()) ('jarvis-setup-test-' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $work | Out-Null
function Check($condition, [string]$message) { if (!$condition) { throw $message } }
# Windows PowerShell 5.1 emits a JSON array as one object; passing it through ForEach-Object yields its items on both editions.
function Read-JsonArray([string]$Path) { return @(Get-Content -LiteralPath $Path -Raw | ConvertFrom-Json | ForEach-Object { $_ }) }
try {
    foreach ($file in @($setup, (Join-Path (Split-Path $setup) 'Setup-Helpers.ps1'))) {
        $errors = $null; $tokens = $null
        [Management.Automation.Language.Parser]::ParseFile($file, [ref]$tokens, [ref]$errors) | Out-Null
        Check (!$errors.Count) "PowerShell syntax error in $file"
    }
    $empty = (& $setup -PlanOnly) | ConvertFrom-Json
    Check ($empty.components.Count -eq 0 -and !$empty.privateNode) 'An empty selection must install nothing.'
    $claude = (& $setup -ComponentsCsv 'claude' -PlanOnly) | ConvertFrom-Json
    Check (!$claude.privateNode -and $claude.accountSignIn -eq 'manual') 'Native Claude needs no npm runtime or automatic sign-in.'
    $npm = (& $setup -ComponentsCsv ' Gemini, codex, gemini, ' -PlanOnly) | ConvertFrom-Json
    Check ($npm.privateNode -and ($npm.components -join ',') -eq 'codex,gemini') 'npm CLIs require private Node and selections must deduplicate.'
    $extras = (& $setup -ComponentsCsv 'git,python,vscode' -PlanOnly) | ConvertFrom-Json
    Check ($extras.requiresPackageAgreements -and !$extras.privateNode) 'Optional WinGet packages require explicit agreement.'
    $untouched = Join-Path $work 'must-not-exist'
    & $setup -PlanOnly -ComponentsCsv 'codex' -ToolsRoot $untouched | Out-Null
    Check (!(Test-Path -LiteralPath $untouched)) 'Plan mode must not create tool directories.'
    $rejected = $false
    try { & $setup -PlanOnly -ComponentsCsv 'codex;Write-Host injected' | Out-Null } catch { $rejected = $_.Exception.Message -like '*Unknown Jarvis setup component*' }
    Check $rejected 'Arbitrary components and command text must be rejected.'
    Write-Output 'PASS setup selections: empty, native, npm dependencies, duplicates, agreements, no side effects and invalid input'

    $fixture = Join-Path $work 'download.bin'; Set-Content -LiteralPath $fixture -Value 'original'
    $sha = Get-Sha256 $fixture
    Assert-DownloadHash $fixture $sha
    Add-Content -LiteralPath $fixture -Value 'changed'
    $rejected = $false
    try { Assert-DownloadHash $fixture $sha } catch { $rejected = $true }
    Check $rejected 'Modified downloads must be rejected before execution.'
    Write-Output 'PASS download SHA-256 validation rejects modified bytes'

    $child = Join-Path $work 'argument echo.ps1'; $output = Join-Path $work 'arguments.json'
    Set-Content -LiteralPath $child -Value 'param([string]$OutputFile,[string]$Value); ConvertTo-Json -InputObject $Value | Set-Content -LiteralPath $OutputFile'
    $exe = (Get-Process -Id $PID).Path
    foreach ($value in @('C:\Users\Test User\trailing\','a"b & | ; $notCode', '')) {
        Invoke-ToolProcess $exe @('-NoProfile','-File',$child,$output,$value) 30
        $actual = Get-Content -LiteralPath $output -Raw | ConvertFrom-Json
        Check ($actual -ceq $value) 'Native process arguments must preserve spaces, quotes, metacharacters and empty strings.'
    }
    $bad = Join-Path $work 'exit.ps1'; Set-Content -LiteralPath $bad -Value 'exit 7'
    $rejected = $false
    try { Invoke-ToolProcess $exe @('-NoProfile','-File',$bad) 30 } catch { $rejected = $_.Exception.Message -like '*code 7*' }
    Check $rejected 'Installer failures must propagate.'
    Set-Content -LiteralPath $bad -Value 'Start-Sleep -Seconds 30'
    $rejected = $false
    try { Invoke-ToolProcess $exe @('-NoProfile','-File',$bad) 1 } catch { $rejected = $_.Exception.Message -like '*timed out*' }
    Check $rejected 'Silent installers must have a deadline.'
    Write-Output 'PASS process execution: argv preservation, nonzero exit propagation and timeout'

    # Exercise the actual install coordinator with command discovery/network mocked;
    # this does not pretend to run Windows installers on Linux.
    $savedEnv = @{}
    foreach ($key in @('OS','LOCALAPPDATA','APPDATA','USERPROFILE','Path')) { $savedEnv[$key] = [Environment]::GetEnvironmentVariable($key, 'Process') }
    $global:JarvisSetupFixtureExisting = @('claude','codex','gemini')
    function Get-Command {
        [CmdletBinding()] param([string]$Name, [string]$CommandType)
        if ($Name -in $global:JarvisSetupFixtureExisting) { [pscustomobject]@{ Source = (Join-Path $work ($Name + '.exe')) } }
    }
    function Invoke-WebRequest {
        [CmdletBinding()] param([string]$Uri,[string]$OutFile,[switch]$UseBasicParsing,[int]$TimeoutSec)
        throw 'Simulated network outage; no download was attempted.'
    }
    try {
        $env:OS = 'Windows_NT'; $env:LOCALAPPDATA = $work; $env:APPDATA = $work; $env:USERPROFILE = $work
        $tools = Join-Path $work 'existing tools'
        & $setup -ComponentsCsv 'claude,codex,gemini' -ToolsRoot $tools | Out-Null
        $report = Read-JsonArray (Join-Path $tools 'setup-report.json')
        Check ($report.Count -eq 3 -and @($report | Where-Object status -ne 'existing').Count -eq 0) 'Existing CLIs must be retained without downloads or runtime replacement.'
        Check (!(Test-Path -LiteralPath (Join-Path $tools 'node'))) 'Existing CLIs need no new private Node.'
        $blocked = Join-Path $work 'agreement blocked'
        $rejected = $false
        try { & $setup -ComponentsCsv 'git' -ToolsRoot $blocked | Out-Null } catch { $rejected = $_.Exception.Message -like '*explicitly accept*' }
        Check ($rejected -and !(Test-Path -LiteralPath $blocked)) 'Unaccepted optional package agreements must block before filesystem changes.'
        $global:JarvisSetupFixtureExisting = @('claude')
        $offline = Join-Path $work 'offline tools'
        $rejected = $false
        try { & $setup -ComponentsCsv 'claude,codex' -ToolsRoot $offline | Out-Null } catch { $rejected = $_.Exception.Message -like '*optional tools failed*' }
        $report = Read-JsonArray (Join-Path $offline 'setup-report.json')
        Check $rejected 'Offline selected installations must fail visibly.'
        Check (@($report | Where-Object { $_.component -eq 'claude' -and $_.status -eq 'existing' }).Count -eq 1) 'One failed tool must not invalidate an existing independent CLI.'
        Check (@($report | Where-Object status -eq 'failed').Count -eq 2) 'Both failed implicit Node and dependent Codex must be recorded.'
        Write-Output 'PASS mocked install coordinator: existing tools retained, agreement gate, offline partial failure and retry report'
    } finally {
        Remove-Item Function:Get-Command,Function:Invoke-WebRequest
        Remove-Variable JarvisSetupFixtureExisting -Scope Global
        foreach ($key in $savedEnv.Keys) { [Environment]::SetEnvironmentVariable($key, $savedEnv[$key], 'Process') }
    }

} finally { Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue }
