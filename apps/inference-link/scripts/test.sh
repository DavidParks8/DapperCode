#!/bin/sh
set -eu

cd "$(dirname "$0")/.."
CGO_ENABLED=0 go mod tidy -diff
CGO_ENABLED=0 go test -tags ts_omit_logtail ./...
CGO_ENABLED=0 go vet -tags ts_omit_logtail ./...
