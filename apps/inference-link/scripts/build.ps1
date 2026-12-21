$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

Push-Location (Split-Path -Parent $PSScriptRoot)
$hadCGOEnabled = Test-Path Env:CGO_ENABLED
$previousCGOEnabled = $env:CGO_ENABLED
try {
    $env:CGO_ENABLED = '0'
    New-Item -ItemType Directory -Force -Path 'dist' | Out-Null
    go build -tags ts_omit_logtail -trimpath `
        -o 'dist/inference-link.exe' './cmd/inference-link'
    if ($LASTEXITCODE -ne 0) { throw "go build failed with exit code $LASTEXITCODE" }
    Copy-Item -Path 'LICENSE', 'THIRD_PARTY_NOTICES.md', 'THIRD_PARTY_NOTICES.csv' -Destination 'dist' -Force
    Copy-Item -Path 'third_party_licenses' -Destination 'dist' -Recurse -Force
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
