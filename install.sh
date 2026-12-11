#!/bin/sh
set -eu

# Keep the installer in one function so a truncated curl pipe cannot run half a script.
main() {
	if [ "$#" -gt 1 ]; then
		echo 'usage: install.sh [vX.Y.Z]' >&2
		exit 1
	fi
	version=${1:-latest}
	home=${HOME:-}
	if [ -z "$home" ]; then
		echo 'HOME must be set to install sesh' >&2
		exit 1
	fi
	install_dir=${SESH_INSTALL_DIR:-"$home/.local/bin"}
	releases=https://github.com/shxntanu/sesh/releases

	case "$(uname -s)/$(uname -m)" in
		Linux/x86_64|Linux/amd64) target=linux-amd64 ;;
		Linux/aarch64|Linux/arm64) target=linux-arm64 ;;
		Darwin/x86_64) target=darwin-amd64 ;;
		Darwin/arm64) target=darwin-arm64 ;;
		*) echo 'sesh supports Linux and macOS on amd64 and arm64' >&2; exit 1 ;;
	esac
	for cmd in curl tar mktemp grep awk; do
		command -v "$cmd" >/dev/null 2>&1 || { echo "missing required command: $cmd" >&2; exit 1; }
	done
	if command -v sha256sum >/dev/null 2>&1; then
		checksum=sha256sum
	elif command -v shasum >/dev/null 2>&1; then
		checksum=shasum
	else
		echo 'SHA-256 verification requires sha256sum or shasum' >&2
		exit 1
	fi

	if [ "$version" = latest ]; then
		url=$(curl -fsSLI -o /dev/null -w '%{url_effective}' "$releases/latest")
		version=${url##*/}
	fi
	if ! printf '%s\n' "$version" | grep -Eq '^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$'; then
		echo "invalid release version: $version (expected vX.Y.Z)" >&2
		exit 1
	fi

	tmp=$(mktemp -d)
	stage=
	trap 'rm -rf "$tmp"; if [ -n "$stage" ]; then rm -rf "$stage"; fi' EXIT
	trap 'exit 1' HUP INT TERM
	archive="sesh_${version}.tar.gz"
	base="$releases/download/$version"
	echo "Downloading sesh $version..."
	curl -fsSL "$base/$archive" -o "$tmp/$archive"
	curl -fsSL "$base/checksums.txt" -o "$tmp/checksums.txt"
	# Select the archive checksum so unrelated release assets cannot affect verification.
	expected=$(awk -v file="$archive" '$2 == file { print $1 }' "$tmp/checksums.txt")
	if [ "${#expected}" -ne 64 ] || ! printf '%s\n' "$expected" | grep -Eq '^[0-9a-fA-F]+$'; then
		echo 'missing or invalid archive checksum' >&2
		exit 1
	fi
	if [ "$checksum" = sha256sum ]; then
		(cd "$tmp"; printf '%s  %s\n' "$expected" "$archive" | sha256sum -c -)
	else
		(cd "$tmp"; printf '%s  %s\n' "$expected" "$archive" | shasum -a 256 -c -)
	fi
	tar -xzf "$tmp/$archive" -C "$tmp"

	mkdir -p "$install_dir"
	stage=$(mktemp -d "$install_dir/.sesh-install.XXXXXX")
	cp "$tmp/sesh-$target" "$stage/sesh"
	chmod 755 "$stage/sesh"
	# Move the completed binary into place only after download and checksum checks pass.
	mv -f "$stage/sesh" "$install_dir/sesh"
	echo "Installed sesh $version to $install_dir/sesh"
	case ":${PATH:-}:" in
		*":$install_dir:"*) ;;
		*) printf 'Add it to your PATH: export PATH="%s:%s"\n' "$install_dir" "${PATH:-}" ;;
	esac
}

main "$@"
