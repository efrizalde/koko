#!/usr/bin/env bash
# The macOS code-signing identity for release builds, in a throwaway keychain, so every version keeps one
# designated requirement.
#
#   eval "$(scripts/macos-signing.sh setup)"   # prints the KOKO_CODESIGN_* exports
#   scripts/macos-signing.sh cleanup           # deletes the keychain (and restores the search list)
#
# setup prefers an Apple Developer ID (#17): MACOS_DEVELOPER_ID_P12_BASE64 (a .p12 holding the "Developer ID
# Application" certificate and its key, base64) and MACOS_DEVELOPER_ID_P12_PASSWORD. When MACOS_DEVELOPER_ID_TEAM_ID
# is set, the identity must belong to that team. It then exports KOKO_CODESIGN_KIND=developer-id, which makes
# packaging sign with the hardened runtime and a secure timestamp and notarize (scripts/macos-notarize.sh).
#
# Without a Developer ID it falls back to the self-signed "Koko Code Signing" identity from MACOS_SIGNING_P12_BASE64
# and MACOS_SIGNING_P12_PASSWORD (KOKO_CODESIGN_KIND=self-signed). With neither it prints nothing and exits 0:
# packaging then signs ad hoc and says so. Neither a key nor a password is ever printed.
set -euo pipefail

KEYCHAIN="${KOKO_SIGNING_KEYCHAIN:-${RUNNER_TEMP:-${TMPDIR:-/tmp}}/koko-signing.keychain-db}"
SEARCH_LIST="$KEYCHAIN.search-list"

case "${1:-}" in
setup)
  if [[ -n "${MACOS_DEVELOPER_ID_P12_BASE64:-}" && -n "${MACOS_DEVELOPER_ID_P12_PASSWORD:-}" ]]; then
    KIND=developer-id
    P12_BASE64="$MACOS_DEVELOPER_ID_P12_BASE64"
    P12_PASSWORD="$MACOS_DEVELOPER_ID_P12_PASSWORD"
  elif [[ -n "${MACOS_DEVELOPER_ID_P12_BASE64:-}" || -n "${MACOS_DEVELOPER_ID_P12_PASSWORD:-}" ]]; then
    echo "macos-signing: set both MACOS_DEVELOPER_ID_P12_BASE64 and MACOS_DEVELOPER_ID_P12_PASSWORD, or neither" >&2
    exit 1
  elif [[ -n "${MACOS_SIGNING_P12_BASE64:-}" && -n "${MACOS_SIGNING_P12_PASSWORD:-}" ]]; then
    KIND=self-signed
    P12_BASE64="$MACOS_SIGNING_P12_BASE64"
    P12_PASSWORD="$MACOS_SIGNING_P12_PASSWORD"
  else
    echo "macos-signing: no signing identity is set; packaging signs ad hoc" >&2
    exit 0
  fi
  WORK="$(mktemp -d)"
  trap 'rm -rf "$WORK"' EXIT
  umask 077
  printf '%s' "$P12_BASE64" | base64 --decode > "$WORK/signing.p12"
  PASS="$(openssl rand -hex 24)"
  security delete-keychain "$KEYCHAIN" >/dev/null 2>&1 || true
  security create-keychain -p "$PASS" "$KEYCHAIN"
  security set-keychain-settings -lut 21600 "$KEYCHAIN"
  security unlock-keychain -p "$PASS" "$KEYCHAIN"
  security import "$WORK/signing.p12" -k "$KEYCHAIN" -f pkcs12 -P "$P12_PASSWORD" -T /usr/bin/codesign >/dev/null
  # codesign may use the key without a prompt.
  security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$PASS" "$KEYCHAIN" >/dev/null
  # codesign is pointed at this keychain with --keychain. macOS 15 (the runners) still finds the identity only on the
  # search list, so CI puts it first there; cleanup restores the old list. Elsewhere set KOKO_SIGNING_SEARCH_LIST=1.
  if [[ -n "${CI:-}" || "${KOKO_SIGNING_SEARCH_LIST:-0}" == "1" ]]; then
    security list-keychains -d user | sed -e 's/^ *"//' -e 's/" *$//' > "$SEARCH_LIST"
    OLD=()
    while IFS= read -r item; do [[ -n "$item" ]] && OLD+=("$item"); done < "$SEARCH_LIST"
    security list-keychains -d user -s "$KEYCHAIN" ${OLD[@]+"${OLD[@]}"}
  fi
  # A Developer ID must chain to Apple and be valid (-v). The self-signed identity is never trusted, so it is read
  # without -v, as before.
  if [[ "$KIND" == developer-id ]]; then
    IDENTITIES="$(security find-identity -v -p codesigning "$KEYCHAIN")"
  else
    IDENTITIES="$(security find-identity -p codesigning "$KEYCHAIN")"
  fi
  if [[ "$KIND" == developer-id ]]; then
    LABEL='Developer ID Application'
    LINE="$(grep -F '"Developer ID Application: ' <<<"$IDENTITIES" | head -n 1 || true)"
    if [[ -n "$LINE" && -n "${MACOS_DEVELOPER_ID_TEAM_ID:-}" && "$LINE" != *"($MACOS_DEVELOPER_ID_TEAM_ID)\""* ]]; then
      echo "macos-signing: the Developer ID identity does not belong to team $MACOS_DEVELOPER_ID_TEAM_ID" >&2
      exit 1
    fi
  else
    LABEL='Koko Code Signing'
    LINE="$(grep -F '"Koko Code Signing"' <<<"$IDENTITIES" | head -n 1 || true)"
  fi
  IDENTITY="$(awk '{ print $2 }' <<<"$LINE")"
  if [[ -z "$IDENTITY" ]]; then
    echo "macos-signing: the .p12 holds no valid \"$LABEL\" identity" >&2
    exit 1
  fi
  echo "macos-signing: signing with $LABEL ($IDENTITY)" >&2
  echo "export KOKO_CODESIGN_IDENTITY=$IDENTITY"
  echo "export KOKO_CODESIGN_KIND=$KIND"
  printf 'export KOKO_CODESIGN_KEYCHAIN=%q\n' "$KEYCHAIN"
  ;;
cleanup)
  if [[ -f "$SEARCH_LIST" ]]; then
    OLD=()
    while IFS= read -r item; do [[ -n "$item" ]] && OLD+=("$item"); done < "$SEARCH_LIST"
    security list-keychains -d user -s ${OLD[@]+"${OLD[@]}"}
    rm -f "$SEARCH_LIST"
  fi
  security delete-keychain "$KEYCHAIN" >/dev/null 2>&1 || true
  ;;
*)
  echo "usage: scripts/macos-signing.sh setup|cleanup" >&2
  exit 2
  ;;
esac
