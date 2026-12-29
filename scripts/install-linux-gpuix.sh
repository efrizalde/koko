#!/bin/sh
# Install Koko, the Koko desktop app (beta on Linux), on x86_64 Linux.
#
# Run a separately verified local copy after provisioning the release public key.
#
#   ... | sh -s -- --appimage           the AppImage in ~/Applications, no root needed; it updates itself
#   ... | sh -s -- --deb | --rpm        force a package format
#   ... | sh -s -- --version 0.16.0     pin a release instead of latest
#   ... | sh -s -- --no-open            install without launching the app
#   ... | sh -s -- --uninstall          remove Koko (your ~/.koko data stays)
#
# Needs glibc 2.35 or newer: Ubuntu 22.04+, Debian 12+, Fedora 36+, openSUSE
# Leap 16 or Tumbleweed and the like. RHEL, Rocky and Alma 9, Debian 11, Ubuntu
# 20.04 and openSUSE Leap 15 are older and not supported yet.
#
# By default this installs the package for this distribution: the .deb with apt
# (Debian, Ubuntu and derivatives) or the .rpm with dnf or zypper (Fedora, RHEL,
# openSUSE), which asks for your password through sudo. Packages are updated by
# rerunning this script (the app announces new releases and shows the command).
# Anywhere else, or with --appimage, it installs the AppImage, which replaces
# itself when you choose Update in the app. Rerun the script to upgrade either.
# Run it as your own user, not root: the AppImage and the menu entry belong in
# your home folder. (As root, only the package formats are available and the
# app is not launched.)
#
# The AppImage is the file the app later verifies against the release signature
# (.sig, minisign) before every self-update. This script does not verify it: it
# relies on the HTTPS download from GitHub, and has no minisign to check with.
set -eu

usage() {
  cat <<'USAGE'
Install Koko on x86_64 Linux (glibc 2.35 or newer).

  --appimage        the AppImage in ~/Applications (no root; it updates itself)
  --deb | --rpm     force a package format (asks for your password through sudo)
  --version X.Y.Z   pin a release instead of the latest one
  --no-open         install without launching the app
  --uninstall       remove Koko (your ~/.koko data stays)
  -h, --help        show this text

Not supported yet: RHEL, Rocky and Alma 9, Debian 11, Ubuntu 20.04, openSUSE Leap 15 (glibc older than 2.35).
USAGE
}

die() { echo "$*" >&2; exit 1; }

# The major.minor of the C library, `musl` for Alpine, empty when it can't be told.
glibc_version() {
  v="$(getconf GNU_LIBC_VERSION 2>/dev/null | sed -n 's/^glibc \([0-9][0-9]*\.[0-9][0-9]*\).*/\1/p')"
  if [ -z "$v" ]; then
    out="$(ldd --version 2>&1 | head -n 1 || true)"
    case "$out" in
      *musl*) echo musl; return ;;
    esac
    v="$(printf '%s\n' "$out" | sed -n 's/.*[^0-9.]\([0-9][0-9]*\.[0-9][0-9]*\)$/\1/p')"
  fi
  echo "$v"
}

check_glibc() {
  libc="$(glibc_version)"
  case "$libc" in
    musl) die "Koko needs glibc 2.35 or newer; this system uses musl (Alpine). Use a glibc distribution such as Ubuntu 22.04+, Debian 12+ or Fedora 36+." ;;
    "") echo "==> couldn't read the glibc version; continuing (Koko needs 2.35 or newer)" >&2; return ;;
  esac
  major="${libc%%.*}"
  minor="${libc#*.}"
  if [ "$major" -lt 2 ] || { [ "$major" -eq 2 ] && [ "$minor" -lt 35 ]; }; then
    die "Koko needs glibc 2.35 or newer; this system has $libc.
RHEL, Rocky and Alma 9 (2.34), Debian 11, Ubuntu 20.04 and openSUSE Leap 15 (2.31) are not supported yet.
Ubuntu 22.04+, Debian 12+, Fedora 36+ and openSUSE Leap 16 or Tumbleweed are. Nothing was installed."
  fi
}

# Delete the download in progress and the scratch folder, whatever happens.
cleanup() {
  [ -z "${PART:-}" ] || rm -f "$PART"
  [ -z "${TMP:-}" ] || rm -rf "$TMP"
}

# The newer of two package versions, by sort -V.
newer_of() { printf '%s\n%s\n' "$1" "$2" | sort -V | tail -n 1; }

uninstall() {
  DEST="${KOKO_APP_DIR:-$HOME/Applications}"
  DATA="${XDG_DATA_HOME:-$HOME/.local/share}"
  removed=0
  if command -v dpkg >/dev/null 2>&1 && dpkg -s koko-gpuix >/dev/null 2>&1; then
    echo "==> removing the koko-gpuix package"
    $SUDO apt-get remove -y koko-gpuix
    removed=1
  elif command -v rpm >/dev/null 2>&1 && rpm -q koko-gpuix >/dev/null 2>&1; then
    echo "==> removing the koko-gpuix package"
    if command -v dnf >/dev/null 2>&1; then $SUDO dnf remove -y koko-gpuix
    else $SUDO zypper --non-interactive remove koko-gpuix
    fi
    removed=1
  fi
  if [ "$(id -u)" != 0 ]; then
    APP="$DEST/Koko-GPUIX-x86_64.AppImage"
    # Only a link to this app's own copies; Settings → About → Terminal command made it.
    LINK="$HOME/.local/bin/koko"
    if [ -L "$LINK" ]; then
      target="$(readlink "$LINK" 2>/dev/null || true)"
      case "$target" in
        "$DATA"/koko-gpuix/bin/*|"$APP") rm -f "$LINK"; echo "==> removed $LINK" ;;
      esac
    fi
    for file in "$APP" "$DATA/applications/dev.koko.gpuix.desktop" "$DATA/icons/hicolor/256x256/apps/dev.koko.gpuix.png"; do
      if [ -e "$file" ]; then rm -f "$file"; echo "==> removed $file"; removed=1; fi
    done
    # The staged daemon and CLI copies; a daemon still running keeps its file until it exits.
    if [ -d "$DATA/koko-gpuix" ]; then rm -rf "$DATA/koko-gpuix"; echo "==> removed $DATA/koko-gpuix"; removed=1; fi
  fi
  [ "$removed" = 1 ] || echo "==> nothing to remove: Koko is not installed"
  echo "==> your Koko data in ~/.koko was left alone"
}

main() {
  REPO="${KOKO_REPO:-}"
  VERSION="${KOKO_VERSION:-latest}"
  FORMAT=auto
  OPEN=1
  UNINSTALL=0
  PART=
  TMP=

  while [ $# -gt 0 ]; do
    case "$1" in
      --appimage) FORMAT=AppImage ;;
      --deb) FORMAT=deb ;;
      --rpm) FORMAT=rpm ;;
      --version) [ $# -ge 2 ] || die "--version needs a release number, for example --version 0.16.0"; VERSION="$2"; shift ;;
      --version=*) VERSION="${1#--version=}" ;;
      --no-open) OPEN=0 ;;
      --uninstall) UNINSTALL=1 ;;
      -h|--help) usage; exit 0 ;;
      *) echo "unknown option: $1" >&2; usage >&2; exit 2 ;;
    esac
    shift
  done

  [ "$(uname -s)" = "Linux" ] || die "this installer is for Linux; on macOS use koko-gpuix-mac-install.sh"
  [ "$(uname -m)" = "x86_64" ] || die "Koko for Linux is built for x86_64 only"

  SUDO=
  [ "$(id -u)" = 0 ] || SUDO=sudo

  if [ "$UNINSTALL" = 1 ]; then
    uninstall
    return 0
  fi
  [ -n "$REPO" ] || die "KOKO_REPO must name the Koko release repository before installation."

  check_glibc
  command -v curl >/dev/null 2>&1 || die "curl is required"
  KEY="${KOKO_RELEASE_PUBLIC_KEY:-$HOME/.config/koko/release-public.pem}"
  [ -r "$KEY" ] && command -v openssl >/dev/null 2>&1 && openssl pkey -pubin -in "$KEY" -noout >/dev/null 2>&1 || die "Provision a valid KOKO_RELEASE_PUBLIC_KEY first"

  if [ "$FORMAT" = auto ]; then
    if command -v apt-get >/dev/null 2>&1 && command -v dpkg >/dev/null 2>&1; then FORMAT=deb
    elif command -v dnf >/dev/null 2>&1 || command -v zypper >/dev/null 2>&1; then FORMAT=rpm
    else FORMAT=AppImage
    fi
  fi
  if [ "$FORMAT" = AppImage ] && [ "$(id -u)" = 0 ]; then
    die "run this as your own user, not root: the AppImage and its menu entry go in your home folder. For a system-wide install use --deb or --rpm."
  fi
  if [ "$FORMAT" != AppImage ] && [ "$(id -u)" != 0 ] && ! command -v sudo >/dev/null 2>&1; then
    die "installing the $FORMAT needs root and sudo is missing; rerun as root or with --appimage"
  fi

  [ "$VERSION" != latest ] || die "Choose an explicit release version with --version"
  PINNED=1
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
  URL="https://github.com/$REPO/releases/download/$TAG/koko-gpuix_${VERSION}_x86_64.$FORMAT"
  FILE="$(basename "$URL")"
  NEW="${FILE#koko-gpuix_}"
  NEW="${NEW%%_x86_64*}"

  TMP="$(mktemp -d)"
  trap cleanup EXIT
  trap 'exit 1' HUP INT TERM

  case "$FORMAT" in
    deb)
      echo "==> downloading $FILE"
      curl -fL --retry 3 --progress-bar -o "$TMP/$FILE" "$URL"
      curl -fL --retry 3 --progress-bar -o "$TMP/release.sig" "$URL.koko.sig"
      openssl dgst -sha256 -verify "$KEY" -signature "$TMP/release.sig" "$TMP/$FILE" >/dev/null 2>&1 || die "Invalid release signature"
      # apt reads the file as its unprivileged _apt user; a private mktemp folder would only earn a warning.
      chmod 755 "$TMP"; chmod 644 "$TMP/$FILE"
      # Going back to an older release the user asked for by number is the only reason to allow a downgrade.
      DOWNGRADE=
      if [ "$PINNED" = 1 ]; then
        # shellcheck disable=SC2016
        have="$(dpkg-query -W -f='${Version}' koko-gpuix 2>/dev/null || true)"
        if [ -n "$have" ] && dpkg --compare-versions "$have" gt "$(printf '%s' "$NEW" | tr '-' '~')"; then DOWNGRADE=--allow-downgrades; fi
      fi
      # shellcheck disable=SC2086
      $SUDO apt-get install -y $DOWNGRADE "$TMP/$FILE"
      APP=/usr/bin/koko-gpuix ;;
    rpm)
      echo "==> downloading $FILE"
      curl -fL --retry 3 --progress-bar -o "$TMP/$FILE" "$URL"
      curl -fL --retry 3 --progress-bar -o "$TMP/release.sig" "$URL.koko.sig"
      openssl dgst -sha256 -verify "$KEY" -signature "$TMP/release.sig" "$TMP/$FILE" >/dev/null 2>&1 || die "Invalid release signature"
      have="$(rpm -q --qf '%{VERSION}' koko-gpuix 2>/dev/null || true)"
      older=0
      if [ "$PINNED" = 1 ] && [ -n "$have" ] && [ "$(newer_of "$have" "$(printf '%s' "$NEW" | tr '-' '~')")" = "$have" ] && [ "$have" != "$(printf '%s' "$NEW" | tr '-' '~')" ]; then older=1; fi
      if command -v dnf >/dev/null 2>&1; then
        if [ "$older" = 1 ]; then $SUDO dnf downgrade -y "$TMP/$FILE"; else $SUDO dnf install -y "$TMP/$FILE"; fi
      elif [ "$older" = 1 ]; then $SUDO zypper --non-interactive install --oldpackage --allow-unsigned-rpm "$TMP/$FILE"
      else $SUDO zypper --non-interactive install --allow-unsigned-rpm "$TMP/$FILE"
      fi
      APP=/usr/bin/koko-gpuix ;;
    AppImage)
      DEST="${KOKO_APP_DIR:-$HOME/Applications}"
      mkdir -p "$DEST"
      APP="$DEST/Koko-GPUIX-x86_64.AppImage"
      # Downloaded beside its final name so the last step is a rename on one filesystem, which is atomic. A running
      # Koko keeps its mounted old image; nothing ever writes into the file it runs from.
      PART="$DEST/.$FILE.part"
      echo "==> downloading $FILE"
      curl -fL --retry 3 --progress-bar -o "$PART" "$URL"
      curl -fL --retry 3 --progress-bar -o "$TMP/release.sig" "$URL.koko.sig"
      openssl dgst -sha256 -verify "$KEY" -signature "$TMP/release.sig" "$PART" >/dev/null 2>&1 || die "Invalid release signature"
      chmod 755 "$PART"
      mv -f "$PART" "$APP"
      PART=
      # A menu entry and icon, like the deb and rpm install, pointing at this file.
      DATA="${XDG_DATA_HOME:-$HOME/.local/share}"
      mkdir -p "$DATA/applications" "$DATA/icons/hicolor/256x256/apps"
      (cd "$TMP" && "$APP" --appimage-extract dev.koko.gpuix.png >/dev/null 2>&1) \
        && cp -L "$TMP/squashfs-root/dev.koko.gpuix.png" "$DATA/icons/hicolor/256x256/apps/dev.koko.gpuix.png" 2>/dev/null || true
      # AppImages mount through FUSE. Without it the menu entry starts the image with its extract-and-run mode
      # (APPIMAGE_EXTRACT_AND_RUN=1: unpacked to a temporary folder for each run, slower to start) instead of failing.
      EXEC="\"$APP\""
      if ! command -v fusermount3 >/dev/null 2>&1 && ! command -v fusermount >/dev/null 2>&1; then
        EXEC="env APPIMAGE_EXTRACT_AND_RUN=1 \"$APP\""
        APPIMAGE_EXTRACT_AND_RUN=1
        export APPIMAGE_EXTRACT_AND_RUN
        echo "==> FUSE is missing: the menu entry unpacks the AppImage on each start. Install fuse3 for a faster start (sudo apt install fuse3, sudo dnf install fuse3)"
      fi
      cat > "$DATA/applications/dev.koko.gpuix.desktop" <<DESKTOP
[Desktop Entry]
Type=Application
Name=Koko
GenericName=Coding agent workspace
Comment=Run and review coding agents (native client, beta)
Exec=$EXEC
Icon=dev.koko.gpuix
Terminal=false
Categories=Development;
StartupWMClass=dev.koko.gpuix
DESKTOP
      ;;
  esac

  echo "==> installed $APP"
  if [ "$OPEN" = "1" ] && [ "$(id -u)" != 0 ] && [ -n "${DISPLAY:-}${WAYLAND_DISPLAY:-}" ]; then
    nohup "$APP" >/dev/null 2>&1 &
  fi
  return 0
}

# Everything is defined before anything runs, so a truncated download runs nothing.
main "$@"
