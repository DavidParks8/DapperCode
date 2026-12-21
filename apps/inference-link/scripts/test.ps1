$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

Push-Location (Split-Path -Parent $PSScriptRoot)
$hadCGOEnabled = Test-Path Env:CGO_ENABLED
$previousCGOEnabled = $env:CGO_ENABLED
try {
    $env:CGO_ENABLED = '0'
    go mod tidy -diff
    if ($LASTEXITCODE -ne 0) { throw "go mod tidy -diff failed with exit code $LASTEXITCODE" }
    go test -tags ts_omit_logtail ./...
    if ($LASTEXITCODE -ne 0) { throw "go test failed with exit code $LASTEXITCODE" }
    go vet -tags ts_omit_logtail ./...
    if ($LASTEXITCODE -ne 0) { throw "go vet failed with exit code $LASTEXITCODE" }
}
finally {
    if ($hadCGOEnabled) {
        $env:CGO_ENABLED = $previousCGOEnabled
    }
    else {
        Remove-Item Env:CGO_ENABLED -ErrorAction SilentlyContinue
    }
    Pop-Location
}
