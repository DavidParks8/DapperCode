#!/bin/sh
set -eu

cd "$(dirname "$0")/.."
mkdir -p dist
CGO_ENABLED=0 go build -tags ts_omit_logtail -trimpath -o dist/inference-link ./cmd/inference-link
cp LICENSE THIRD_PARTY_NOTICES.md THIRD_PARTY_NOTICES.csv dist/
cp -R third_party_licenses dist/
