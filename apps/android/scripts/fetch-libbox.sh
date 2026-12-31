#!/usr/bin/env bash
set -euo pipefail

android_dir="$(cd "$(dirname "$0")/../android" && pwd)"
destination="$android_dir/app/libs/libbox.aar"
if [[ -s "$destination" ]]; then
  printf '%s\n' "Using existing $destination"
  exit 0
fi

temp="$(mktemp -d)"
trap 'rm -rf -- "$temp"' EXIT
git clone --depth 1 --branch v1.14.12 https://github.com/SagerNet/sing-box.git "$temp/source"
cd "$temp/source"
export GOBIN="$(go env GOPATH)/bin"
export PATH="$GOBIN:$PATH"
go install github.com/sagernet/gomobile/cmd/gomobile@v0.1.13
go install github.com/sagernet/gomobile/cmd/gobind@v0.1.13
go run ./cmd/internal/build_libbox -target android -platform android/arm64,android/arm
test -s libbox.aar
mkdir -p "$(dirname "$destination")"
cp -n libbox.aar "$destination"
