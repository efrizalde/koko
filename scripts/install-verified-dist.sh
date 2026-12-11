#!/usr/bin/env bash
set -euo pipefail
# cargo-dist's own release attestation binds the archive to the exact upstream tag.
version=0.32.0
case "$(uname -s):$(uname -m)" in
  Linux:x86_64) target=x86_64-unknown-linux-gnu; extension=tar.xz ;;
  Linux:aarch64) target=aarch64-unknown-linux-gnu; extension=tar.xz ;;
  Darwin:x86_64) target=x86_64-apple-darwin; extension=tar.xz ;;
  Darwin:arm64) target=aarch64-apple-darwin; extension=tar.xz ;;
  MINGW*:x86_64|MSYS*:x86_64) target=x86_64-pc-windows-msvc; extension=zip ;;
  *) echo 'Unsupported cargo-dist host' >&2; exit 1 ;;
esac
if [[ "$target" == *-unknown-linux-gnu ]]; then
  libc=$(ldd --version 2>&1 || true)
  if [[ "$libc" == *musl* ]]; then target="${target%-gnu}-musl"; fi
fi
command -v gh >/dev/null || { echo 'GitHub CLI is required to verify cargo-dist provenance' >&2; exit 1; }
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
archive="$stage/cargo-dist-$target.$extension"
curl --proto '=https' --tlsv1.2 --fail --location --silent --show-error --connect-timeout 15 --max-time 120 "https://github.com/axodotdev/cargo-dist/releases/download/v$version/$(basename "$archive")" --output "$archive"
gh attestation verify "$archive" --repo axodotdev/cargo-dist --signer-workflow axodotdev/cargo-dist/.github/workflows/release.yml --source-ref "refs/tags/v$version" --source-digest 6886366640dd4da83d33ba55cc04aa58423cbad2
case "$extension" in
  zip)
    # Windows runners no longer guarantee unzip on PATH; fall back to
    # Python's zipfile module, then to PowerShell's Expand-Archive.
    if command -v unzip >/dev/null; then
      unzip -q "$archive" -d "$stage"
    elif command -v python3 >/dev/null; then
      python3 -m zipfile -e "$archive" "$stage"
    elif command -v python >/dev/null; then
      python -m zipfile -e "$archive" "$stage"
    elif command -v powershell.exe >/dev/null; then
      powershell.exe -NoProfile -NonInteractive -Command "Expand-Archive -LiteralPath '$(cygpath -w "$archive")' -DestinationPath '$(cygpath -w "$stage")' -Force"
    else
      echo 'No unzip, Python, or PowerShell available to extract cargo-dist' >&2
      exit 1
    fi
    ;;
  tar.xz) tar -xJf "$archive" -C "$stage" ;;
esac
mkdir -p "$HOME/.cargo/bin"
binary=$(find "$stage" -type f \( -name dist -o -name dist.exe \) -print -quit)
[ -n "$binary" ] || { echo 'cargo-dist archive lacks dist' >&2; exit 1; }
cp "$binary" "$HOME/.cargo/bin/$(basename "$binary")"
chmod +x "$HOME/.cargo/bin/$(basename "$binary")"
echo "$HOME/.cargo/bin" >> "$GITHUB_PATH"
