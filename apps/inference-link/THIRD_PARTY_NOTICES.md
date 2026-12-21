# Third-party notices

The app is distributed under the repository's MIT License in `LICENSE`. Its Go binary also includes
third-party components. The checked-in `third_party_licenses/` directory contains dependency license
texts, and `THIRD_PARTY_NOTICES.csv` records dependency package names, license URLs, and license
identifiers. The inventory is the union of Windows amd64/arm64, Linux amd64, and macOS arm64 builds;
the app's own module is excluded.

The inventory is generated with `go-licenses` against `./cmd/inference-link` for each supported
`GOOS`/`GOARCH`. The checked-in files are the union of those reports. After changing dependencies or
supported build targets, regenerate the report and license files for every target and merge the
results. These commands show the report/save operations for one target; `--ignore` excludes the
app's own MIT license, which is distributed separately as `LICENSE`:

```powershell
go run github.com/google/go-licenses@v1.6.0 report --ignore github.com/DavidParks8/DapperCode/apps/inference-link ./cmd/inference-link
go run github.com/google/go-licenses@v1.6.0 save --ignore github.com/DavidParks8/DapperCode/apps/inference-link ./cmd/inference-link --save_path third_party_licenses --force
```

The build scripts copy the notice files beside the executable. Tailscale's BSD 3-Clause License is
included at `third_party_licenses/tailscale.com/LICENSE`.
