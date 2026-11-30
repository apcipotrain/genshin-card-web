param([string]$File = '', [switch]$UpdateRules)
. (Join-Path $PSScriptRoot 'backend-common.ps1')
Initialize-BackendConfiguration
Initialize-JavaTools
if (-not $File) { $File = Join-Path $script:ProjectRoot 'content/bootstrap/catalog.json' }
$importPath = (Resolve-Path -LiteralPath $File).Path
& (Join-Path $PSScriptRoot 'java-backend.ps1') -Task package -SkipTests
$runtimeJar = New-BackendRuntimeJar
Push-Location (Join-Path $script:ProjectRoot 'java-backend')
try {
    $ruleArguments = @('-jar', $runtimeJar, '--spring.main.web-application-type=none', "--app.content-import-file=$importPath", '--app.legacy-accounts=')
    if ($UpdateRules) { $ruleArguments += '--app.content-update-rules=true' }
    & $script:JavaExecutable @ruleArguments
    if ($LASTEXITCODE -ne 0) { throw "Content import failed (exit $LASTEXITCODE). Stop the running backend before importing." }
} finally {
    Pop-Location
    Remove-Item -LiteralPath $runtimeJar -ErrorAction SilentlyContinue
}
