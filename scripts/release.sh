#!/bin/sh
set -eu

version=${1:?usage: release.sh vX.Y.Z}
if [ "$#" -ne 1 ] || ! printf '%s\n' "$version" | grep -Eq '^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$'; then
	echo 'release version must be vX.Y.Z (for example, v0.1.0)' >&2
	exit 1
fi

command -v bun >/dev/null 2>&1 || { echo 'bun is required to build releases' >&2; exit 1; }

cd "$(dirname "$0")/.."
release_version=${version#v}
mkdir -p dist
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
trap 'exit 1' HUP INT TERM

for target in linux-amd64 linux-arm64 darwin-amd64 darwin-arm64; do
	case "$target" in
		linux-amd64) bun_target=bun-linux-x64 ;;
		linux-arm64) bun_target=bun-linux-arm64 ;;
		darwin-amd64) bun_target=bun-darwin-x64 ;;
		darwin-arm64) bun_target=bun-darwin-arm64 ;;
	esac
	echo "Building sesh-$target"
	bun build --compile --target "$bun_target" \
		--define "Bun.env.SESH_VERSION=\"$release_version\"" \
		--outfile "dist/sesh-$target" bin/sesh.ts
	cp "dist/sesh-$target" "$stage/"
done

cp LICENSE "$stage/"
archive="sesh_${version}.tar.gz"
COPYFILE_DISABLE=1 tar -czf "dist/$archive" -C "$stage" .
cp install.sh dist/install.sh

cd dist
if command -v sha256sum >/dev/null 2>&1; then
	sha256sum "$archive" > checksums.txt
else
	shasum -a 256 "$archive" > checksums.txt
fi
