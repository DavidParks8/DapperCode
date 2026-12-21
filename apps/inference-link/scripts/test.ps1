$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

Push-Location (Split-Path -Parent $PSScriptRoot)
$hadCGOEnabled = Test-Path Env:CGO_ENABLED
$previousCGOEnabled = $env:CGO_ENABLED
try {
    $env:CGO_ENABLED = '0'
    go mod tidy -diff
    if ($LASTEXITCODE -ne 0) { throw "go mod tidy -diff failed with exit code $LASTEXITCODE" }
    $packages = go list -tags ts_omit_logtail ./...
    if ($LASTEXITCODE -ne 0) { throw "go list failed with exit code $LASTEXITCODE" }
    if (@($packages).Count -eq 0) { throw 'go list returned no packages to test.' }
    New-Item -ItemType Directory -Force -Path 'coverage' | Out-Null
    $profileIndex = 0
    foreach ($package in $packages) {
        $profilePath = "coverage/package-$profileIndex"
        $testOutput = go test -count=1 -tags ts_omit_logtail -cover -covermode=atomic "-coverprofile=$profilePath" $package 2>&1
        $testExitCode = $LASTEXITCODE
        $testOutput | ForEach-Object { Write-Output $_ }
        if ($testExitCode -ne 0) { throw "go test failed for $package with exit code $testExitCode" }
        if ($testOutput -match '\[no test files\]') { throw "$package has no Go tests." }
        $coverageMatch = [regex]::Match(($testOutput -join "`n"), 'coverage:\s+([0-9]+(?:\.[0-9]+)?)%\s+of statements')
        if (-not $coverageMatch.Success) { throw "Could not read coverage percentage for $package." }
        $coveragePercent = [double]::Parse($coverageMatch.Groups[1].Value, [System.Globalization.CultureInfo]::InvariantCulture)
        if ($coveragePercent -lt 80.0) { throw "$package coverage is $coveragePercent%; minimum is 80%." }
        Write-Output "$package coverage threshold passed ($coveragePercent%)."
        $profileIndex++
    }
    go vet -tags ts_omit_logtail ./...
    if ($LASTEXITCODE -ne 0) { throw "go vet failed with exit code $LASTEXITCODE" }
    golangci-lint config verify
    if ($LASTEXITCODE -ne 0) { throw "golangci-lint config verification failed with exit code $LASTEXITCODE" }
    golangci-lint run
    if ($LASTEXITCODE -ne 0) { throw "golangci-lint failed with exit code $LASTEXITCODE" }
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
