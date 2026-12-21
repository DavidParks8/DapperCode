#!/bin/sh
set -eu

cd "$(dirname "$0")/.."
CGO_ENABLED=0 go mod tidy -diff
packages=$(CGO_ENABLED=0 go list -tags ts_omit_logtail ./...)
if [ -z "$packages" ]; then
  echo 'go list returned no packages to test.' >&2
  exit 1
fi
mkdir -p coverage
profile_index=0
for package in $packages; do
  profile="coverage/package-$profile_index"
  if test_output=$(CGO_ENABLED=0 go test -count=1 -tags ts_omit_logtail -cover -covermode=atomic "-coverprofile=$profile" "$package" 2>&1); then
    printf '%s\n' "$test_output"
  else
    test_status=$?
    printf '%s\n' "$test_output" >&2
    exit "$test_status"
  fi
  case "$test_output" in
    *'[no test files]'*)
      echo "$package has no Go tests." >&2
      exit 1
      ;;
  esac
  coverage_percent=$(printf '%s\n' "$test_output" | awk '/coverage: [0-9]+(\.[0-9]+)?% of statements/ { line=$0; sub(/^.*coverage: /, "", line); sub(/% of statements.*$/, "", line); print line }')
  if [ -z "$coverage_percent" ]; then
    echo "Could not read coverage percentage for $package." >&2
    exit 1
  fi
  if awk -v coverage="$coverage_percent" 'BEGIN { exit !(coverage >= 80.0) }'; then
    printf '%s coverage threshold passed (%s%%).\n' "$package" "$coverage_percent"
  else
    printf '%s coverage is %s%%; minimum is 80%%.\n' "$package" "$coverage_percent" >&2
    exit 1
  fi
  profile_index=$((profile_index + 1))
done
CGO_ENABLED=0 go vet -tags ts_omit_logtail ./...
CGO_ENABLED=0 golangci-lint config verify
CGO_ENABLED=0 golangci-lint run
