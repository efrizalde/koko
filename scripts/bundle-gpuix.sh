#!/usr/bin/env bash
# Package Koko (apps/gpuix) as a macOS app and write the updater
# tarball that latest.json points at: dist/koko-gpuix_<version>_<arch>.app.tar.gz
# (arch aarch64 or x86_64) plus its minisign .sig, signed with the updater key
# (the one the retired Tauri app used).
#
# Usage: scripts/bundle-gpuix.sh
#   KOKO_GPUIX_TARGET         aarch64-apple-darwin (default on Apple Silicon) or
#                               x86_64-apple-darwin (Intel; cross-built from arm64)
#   KOKO_BIN_DIR              the folder holding that target's kokod and koko
#                               (releases pass dist's binaries); defaults to
#                               $CARGO_TARGET_DIR/release, or $CARGO_TARGET_DIR/<target>/release
#                               when cross-building
#   CARGO_TARGET_DIR            honoured if set
#   TAURI_SIGNING_PRIVATE_KEY   required unless SKIP_SIGN=1 (the updater key)
#   MACOS_DEVELOPER_ID_P12_BASE64,   an Apple "Developer ID Application" identity (scripts/macos-signing.sh), preferred:
#   MACOS_DEVELOPER_ID_P12_PASSWORD  the app and the .dmg are signed with the hardened runtime, then notarized and
#                                    stapled (scripts/macos-notarize.sh, which needs the MACOS_NOTARY_API_* key)
#   MACOS_SIGNING_P12_BASE64,   otherwise the self-signed "Koko Code Signing" identity, which keeps the app's
#   MACOS_SIGNING_P12_PASSWORD  designated requirement the same across versions but is not notarized; without any
#                               identity the app is signed ad hoc and every update looks like a new app to the Keychain
#
# Requires: the patched native addon for that target (apps/gpuix/native/update.sh
# with the same KOKO_GPUIX_TARGET), release builds of koko and kokod for
# it, bun, and `pnpm install` in apps/gpuix (mermaid and the Tauri CLI's
# updater signer).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "bundle-gpuix.sh must run on macOS" >&2
  exit 1
fi

HOST="$(rustc -vV | sed -n 's/^host: //p')"
TARGET="${KOKO_GPUIX_TARGET:-$HOST}"
case "$TARGET" in
  aarch64-apple-darwin) ARCH=aarch64 BUN_ARCH=arm64 ;;
  x86_64-apple-darwin) ARCH=x86_64 BUN_ARCH=x64 ;;
  *) echo "unsupported GPUIX target: $TARGET" >&2; exit 1 ;;
esac
TARGET_DIR="${CARGO_TARGET_DIR:-$ROOT/target}"
DEFAULT_BIN_DIR="$TARGET_DIR/release"
[[ "$TARGET" == "$HOST" ]] || DEFAULT_BIN_DIR="$TARGET_DIR/$TARGET/release"
BIN_DIR="$(cd "${KOKO_BIN_DIR:-$DEFAULT_BIN_DIR}" && pwd)"
DIST="$ROOT/dist"
VERSION="$(grep -m1 '^version' "$ROOT/Cargo.toml" | sed -E 's/.*"([^"]+)".*/\1/')"
TARBALL="$DIST/koko-gpuix_${VERSION}_${ARCH}.app.tar.gz"
DMG="$DIST/koko-gpuix_${VERSION}_${ARCH}.dmg"

if [[ -z "${KOKO_CODESIGN_IDENTITY:-}" && ( -n "${MACOS_DEVELOPER_ID_P12_BASE64:-}" || -n "${MACOS_SIGNING_P12_BASE64:-}" ) ]]; then
  trap 'bash "$ROOT/scripts/macos-signing.sh" cleanup' EXIT
  SIGNING="$(bash "$ROOT/scripts/macos-signing.sh" setup)"
  eval "$SIGNING"
  [[ -n "${KOKO_CODESIGN_IDENTITY:-}" ]] || { echo "the code-signing identity could not be set up" >&2; exit 1; }
fi

echo "==> packaging Koko $VERSION for $TARGET"
rm -rf apps/gpuix/dist
(cd apps/gpuix && KOKO_BIN_DIR="$BIN_DIR" bun scripts/package-app.ts --arch "$BUN_ARCH")
APP="$ROOT/apps/gpuix/dist/Koko.app"
NOTARIZE=0
if [[ -n "${KOKO_CODESIGN_IDENTITY:-}" && "${KOKO_CODESIGN_KIND:-}" == "developer-id" ]]; then NOTARIZE=1; fi
if [[ "$NOTARIZE" == "1" ]]; then
  # Staple before archiving, so the updater tarball and the .dmg both carry the ticket.
  bash "$ROOT/scripts/macos-notarize.sh" "$APP"
elif [[ -n "${KOKO_CODESIGN_IDENTITY:-}" ]]; then
  echo "==> release limitation: signed with the self-signed identity, not notarized; Gatekeeper warns on first open"
  if [[ -n "${GITHUB_ACTIONS:-}" ]]; then echo "::warning::macOS build signed with the self-signed identity and not notarized (#17)"; fi
fi

echo "==> $TARBALL"
mkdir -p "$DIST"
rm -f "$TARBALL" "$TARBALL.sig" "$DMG"
COPYFILE_DISABLE=1 tar -czf "$TARBALL" -C "$(dirname "$APP")" "Koko.app"

echo "==> $DMG"
DMG_STAGE="$(mktemp -d)"
cp -R "$APP" "$DMG_STAGE/Koko.app"
ln -s /Applications "$DMG_STAGE/Applications"
hdiutil create -volname "Koko $VERSION" -srcfolder "$DMG_STAGE" -ov -format UDZO "$DMG"
rm -rf "$DMG_STAGE"
if [[ -n "${KOKO_CODESIGN_IDENTITY:-}" ]]; then
  if [[ "$NOTARIZE" == "1" ]]; then
    CODESIGN_ARGS=(--force --timestamp --sign "$KOKO_CODESIGN_IDENTITY")
  else
    CODESIGN_ARGS=(--force --timestamp=none --sign "$KOKO_CODESIGN_IDENTITY")
  fi
  [[ -n "${KOKO_CODESIGN_KEYCHAIN:-}" ]] && CODESIGN_ARGS+=(--keychain "$KOKO_CODESIGN_KEYCHAIN")
  codesign "${CODESIGN_ARGS[@]}" "$DMG"
  if [[ "$NOTARIZE" == "1" ]]; then bash "$ROOT/scripts/macos-notarize.sh" "$DMG"; fi
fi

if [[ "${SKIP_SIGN:-0}" == "1" ]]; then
  echo "==> SKIP_SIGN=1; leaving the tarball unsigned"
  exit 0
fi
if [[ -z "${TAURI_SIGNING_PRIVATE_KEY:-}" ]]; then
  echo "TAURI_SIGNING_PRIVATE_KEY is not set" >&2
  exit 1
fi
(cd apps/gpuix && node node_modules/@tauri-apps/cli/tauri.js signer sign "$TARBALL")
(cd apps/gpuix && bun scripts/verify-archive.ts "$TARBALL")
echo "done: $TARBALL and $DMG"
