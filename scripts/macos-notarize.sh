#!/usr/bin/env bash
# Notarize and staple one macOS release artifact (#17): Koko.app or the .dmg.
#
#   scripts/macos-notarize.sh path/to/Koko.app
#   scripts/macos-notarize.sh path/to/koko-gpuix_X.Y.Z_arch.dmg
#
# Uses an App Store Connect API key, read only from the environment:
#   MACOS_NOTARY_API_KEY_BASE64   the AuthKey_<id>.p8 file, base64
#   MACOS_NOTARY_API_KEY_ID       its key id
#   MACOS_NOTARY_API_ISSUER_ID    the issuer id of the App Store Connect team
#
# Fails closed: a missing credential, a rejected submission or a failed staple exits non-zero, so an unnotarized
# build never leaves a Developer ID release. The key is written to a private temporary file and removed on exit;
# no key, id or log line with a credential is printed. Apple's notarization log is printed on rejection: it names
# files and problems, never credentials.
set -euo pipefail

TARGET="${1:?usage: scripts/macos-notarize.sh <Koko.app|file.dmg>}"
[[ -e "$TARGET" ]] || { echo "macos-notarize: $TARGET does not exist" >&2; exit 1; }
for name in MACOS_NOTARY_API_KEY_BASE64 MACOS_NOTARY_API_KEY_ID MACOS_NOTARY_API_ISSUER_ID; do
  if [[ -z "${!name:-}" ]]; then
    echo "macos-notarize: $name is not set; a Developer ID build must be notarized" >&2
    exit 1
  fi
done

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
umask 077
KEY="$WORK/AuthKey.p8"
printf '%s' "$MACOS_NOTARY_API_KEY_BASE64" | base64 --decode > "$KEY"
AUTH=(--key "$KEY" --key-id "$MACOS_NOTARY_API_KEY_ID" --issuer "$MACOS_NOTARY_API_ISSUER_ID")

# An app is submitted as a zip of its bundle; a disk image is submitted as it is.
if [[ -d "$TARGET" ]]; then
  SUBMIT="$WORK/$(basename "$TARGET").zip"
  ditto -c -k --keepParent "$TARGET" "$SUBMIT"
else
  SUBMIT="$TARGET"
fi

echo "==> notarizing $(basename "$TARGET")"
RESULT="$WORK/result.json"
xcrun notarytool submit "$SUBMIT" "${AUTH[@]}" --wait --timeout 45m --output-format json > "$RESULT"
STATUS="$(plutil -extract status raw -o - "$RESULT" 2>/dev/null || true)"
ID="$(plutil -extract id raw -o - "$RESULT" 2>/dev/null || true)"
if [[ "$STATUS" != "Accepted" ]]; then
  echo "macos-notarize: notarization of $(basename "$TARGET") ended as '${STATUS:-unknown}'" >&2
  [[ -n "$ID" ]] && xcrun notarytool log "$ID" "${AUTH[@]}" >&2 || true
  exit 1
fi

xcrun stapler staple "$TARGET"
xcrun stapler validate "$TARGET"
if [[ -d "$TARGET" ]]; then
  spctl --assess --type execute --verbose=2 "$TARGET"
else
  spctl --assess --type open --context context:primary-signature --verbose=2 "$TARGET"
fi
echo "==> $(basename "$TARGET") is notarized and stapled"
