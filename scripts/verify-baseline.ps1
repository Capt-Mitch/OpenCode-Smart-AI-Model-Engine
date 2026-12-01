# Reproducible, staging-only baseline verification for Windows.
# Does not start the production SMO service, alter OpenCode config, or contact a real provider.
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$plugin = Join-Path $root 'opencode-plugin'
$serenity = Join-Path $root 'serenity-engine'
$results = [System.Collections.Generic.List[object]]::new()

function Invoke-Stage([string]$Name, [scriptblock]$Action) {
  $started = [DateTime]::UtcNow
  $timer = [System.Diagnostics.Stopwatch]::StartNew()
  Write-Output ('SMO_BASELINE_EVENT=' + (@{ event='start'; stage=$Name; timestamp=$started.ToString('o') } | ConvertTo-Json -Compress))
  try {
    $global:LASTEXITCODE = 0
    & $Action
    $exitCode = $global:LASTEXITCODE
    if ($exitCode -ne 0) { throw "Stage '$Name' exited with code $exitCode" }
    $timer.Stop()
    $record = @{ stage=$Name; status='passed'; duration_ms=$timer.ElapsedMilliseconds; timestamp=[DateTime]::UtcNow.ToString('o') }
    $results.Add($record)
    Write-Output ('SMO_BASELINE_EVENT=' + ($record | ConvertTo-Json -Compress))
  } catch {
    $timer.Stop()
    $record = @{ stage=$Name; status='failed'; duration_ms=$timer.ElapsedMilliseconds; timestamp=[DateTime]::UtcNow.ToString('o'); error=$_.Exception.Message }
    $results.Add($record)
    Write-Output ('SMO_BASELINE_EVENT=' + ($record | ConvertTo-Json -Compress))
    throw
  }
}

if ([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT) { throw 'This baseline runner requires Windows.' }
if (-not (Get-Command bun.cmd -ErrorAction SilentlyContinue)) { throw 'bun.cmd is required; install nothing automatically.' }
if (-not (Get-Command node -ErrorAction SilentlyContinue)) { throw 'Node.js is required.' }
if (-not (Get-Command python -ErrorAction SilentlyContinue)) { throw 'Python is required.' }

Push-Location $plugin
try {
  Invoke-Stage 'plugin_typecheck' { bun.cmd run typecheck }
  Invoke-Stage 'plugin_production_build' { bun.cmd run build }
  Invoke-Stage 'plugin_node_tests' { node --test ./test/*.test.mjs }
  Invoke-Stage 'python_syntax' { python -m py_compile (Join-Path $serenity 'jarvis/smo/coordinator.py') (Join-Path $serenity 'jarvis/smo/gateway.py') (Join-Path $serenity 'jarvis/smo/service.py') (Join-Path $plugin 'test/windows_store_relay_integration.py') }
} finally { Pop-Location }

Push-Location $serenity
try { Invoke-Stage 'serenity_coordinator_gateway_tests' { python -m pytest -o addopts= -q ./tests/smo } } finally { Pop-Location }

Push-Location $plugin
try { Invoke-Stage 'windows_store_mtls_relay_live_integration' { python ./test/windows_store_relay_integration.py } } finally { Pop-Location }

$passed = @($results | Where-Object status -eq 'passed').Count
$failed = @($results | Where-Object status -eq 'failed').Count
$summary = @{ event='summary'; passed=$passed; failed=$failed; stages=$results.Count; production_ready=$false; owner_approval_required=$true; timestamp=[DateTime]::UtcNow.ToString('o') }
Write-Output ('SMO_BASELINE_SUMMARY=' + ($summary | ConvertTo-Json -Compress))
if ($failed -gt 0) { exit 1 }