param(
    [Parameter(ValueFromRemainingArguments = $true)]
    [string[]]$BotArgs
)

$bun = Get-Command bun -ErrorAction SilentlyContinue
if (-not $bun) {
    Write-Error 'Bun is required. Install Bun, reopen PowerShell, then run this script again.'
    exit 1
}

Push-Location $PSScriptRoot
$hadDemo = Test-Path Env:KALSHI_USE_DEMO
$demoBefore = $env:KALSHI_USE_DEMO
$hadTelemetry = Test-Path Env:TELEMETRY_ENABLED
$telemetryBefore = $env:TELEMETRY_ENABLED
$exitCode = 1
try {
    # This Windows launcher always uses demo. The persisted kill switch is the
    # separate order-placement guard until the owner explicitly lifts it.
    $env:KALSHI_USE_DEMO = 'true'
    $env:TELEMETRY_ENABLED = 'false'

    & $bun.Source install --frozen-lockfile
    $exitCode = $LASTEXITCODE
    if ($exitCode -eq 0) {
        & $bun.Source run src/index.tsx @BotArgs
        $exitCode = $LASTEXITCODE
    }
}
finally {
    if ($hadDemo) { $env:KALSHI_USE_DEMO = $demoBefore }
    else { Remove-Item Env:KALSHI_USE_DEMO -ErrorAction SilentlyContinue }
    if ($hadTelemetry) { $env:TELEMETRY_ENABLED = $telemetryBefore }
    else { Remove-Item Env:TELEMETRY_ENABLED -ErrorAction SilentlyContinue }
    Pop-Location
}
exit $exitCode
