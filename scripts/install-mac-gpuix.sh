#!/bin/sh
# Install Koko, the Koko desktop app, on macOS.
#
# Run a separately verified local copy. Set KOKO_REPO and provision the release
# public key before installing. Use --version to select a release and --no-open
# to install without launching. KOKO_APP_DIR selects the installation directory.
#
# Koko ships for Apple Silicon (aarch64) and Intel (x86_64) Macs, ad-hoc
# signed and not notarized. This script picks this Mac's build and fetches the
# same signed archive the in-app updater uses, so nothing is quarantined and the
# app opens directly. Later updates arrive through the app.
set -eu

REPO="${KOKO_REPO:-}"
VERSION="${KOKO_VERSION:-latest}"
DEST="${KOKO_APP_DIR:-/Applications}"
OPEN=1

while [ $# -gt 0 ]; do
  case "$1" in
    --version) VERSION="$2"; shift ;;
    --version=*) VERSION="${1#--version=}" ;;
    --no-open) OPEN=0 ;;
    -h|--help) sed -n '2,12p' "$0"; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
  shift
done

[ -n "$REPO" ] || { echo "KOKO_REPO must name the Koko release repository before installation." >&2; exit 1; }
[ "$(uname -s)" = "Darwin" ] || { echo "this installer is for macOS" >&2; exit 1; }
# A shell running under Rosetta reports x86_64 on an Apple Silicon Mac; install the native build there.
case "$(uname -m)" in
  arm64) ARCH=aarch64 ;;
  x86_64)
    if [ "$(sysctl -n sysctl.proc_translated 2>/dev/null || echo 0)" = "1" ]; then ARCH=aarch64; else ARCH=x86_64; fi ;;
  *) echo "Koko needs an Apple Silicon or Intel Mac" >&2; exit 1 ;;
esac
command -v curl >/dev/null 2>&1 || { echo "curl is required" >&2; exit 1; }
KEY="${KOKO_RELEASE_PUBLIC_KEY:-$HOME/.config/koko/release-public.pem}"
[ -r "$KEY" ] && command -v openssl >/dev/null 2>&1 && openssl pkey -pubin -in "$KEY" -noout >/dev/null 2>&1 || { echo "Provision a valid KOKO_RELEASE_PUBLIC_KEY first" >&2; exit 1; }

[ "$VERSION" != latest ] || { echo "Choose an explicit release version with --version" >&2; exit 1; }
TAG=$VERSION
case "$VERSION" in
  release-v*|nightly-v*) VERSION=${VERSION#*-v} ;;
  v*) VERSION=${VERSION#v} ;;
  *-nightly.*) TAG="nightly-v$VERSION" ;;
  *-dev.*) TAG="v$VERSION" ;;
  *) TAG="release-v$VERSION" ;;
esac
case "$VERSION" in ''|*[!0-9a-z.-]*) echo 'Invalid release version.' >&2; exit 1 ;; esac
printf '%s' "$VERSION" | grep -Eq '^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-dev\.(0|[1-9][0-9]*)|-nightly\.[0-9]{8}\.[1-9][0-9]*)?$' || { echo 'Invalid release version.' >&2; exit 1; }
case "$TAG:$VERSION" in release-v*:*dev.*|nightly-v*:*dev.*|release-v*:*nightly.*|v*:*nightly.*) exit 1 ;; esac
URL="https://github.com/$REPO/releases/download/$TAG/koko-gpuix_${VERSION}_${ARCH}.app.tar.gz"

if [ ! -w "$DEST" ]; then
  DEST="$HOME/Applications"
  mkdir -p "$DEST"
  echo "==> /Applications is not writable; installing to $DEST"
fi

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
echo "==> downloading $(basename "$URL")"
curl -fL --progress-bar -o "$TMP/app.tar.gz" "$URL"
curl -fL --progress-bar -o "$TMP/app.sig" "$URL.koko.sig"
openssl dgst -sha256 -verify "$KEY" -signature "$TMP/app.sig" "$TMP/app.tar.gz" >/dev/null 2>&1 || { echo "Invalid release signature" >&2; exit 1; }
tar -xzf "$TMP/app.tar.gz" -C "$TMP"
[ -d "$TMP/Koko.app" ] || { echo "the archive did not contain Koko.app" >&2; exit 1; }

if pgrep -xq "Koko"; then
  echo "==> closing the running Koko"
  osascript -e 'tell application "Koko" to quit' >/dev/null 2>&1 || true
  sleep 1
fi
rm -rf "$DEST/Koko.app"
mv "$TMP/Koko.app" "$DEST/Koko.app"
# Nothing here is quarantined; this only guards against a future archive that carries the flag.
xattr -dr com.apple.quarantine "$DEST/Koko.app" 2>/dev/null || true

echo "==> installed $DEST/Koko.app"
[ "$OPEN" = "1" ] && open -a "$DEST/Koko.app"
exit 0
