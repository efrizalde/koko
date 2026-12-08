#!/usr/bin/env bash
# Fails when a Koko Linux package carries a symlink that only works on the machine that built it: an
# absolute target, or a relative one that leaves the package or names nothing in it. 0.25 and 0.26 shipped
# resources/wpe/lib/libWPEWebKit-2.0.so.1 -> /home/runner/work/…, so the web view could not load anywhere else
# (KYB-9); the build machine's own ldd checks still passed because that path existed there.
#
# It reads each package's own contents, so it can run anywhere: verify-linux.sh calls it before installing.
# An argument is a .deb (dpkg-deb, or ar and tar), an .rpm (its file list from rpm -qp), an .AppImage (--appimage-extract)
# or an unpacked folder such as an installed /usr/lib/koko-gpuix.
#
#   apps/gpuix/packaging/check-linux-links.sh <package or folder>...
set -euo pipefail
shopt -s inherit_errexit
(( $# )) || { echo "usage: $0 <.deb|.rpm|.AppImage|folder>..." >&2; exit 2; }
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
status=0

unpack() {
  local file=$1 into=$2
  mkdir -p "$into"
  case $file in
    *.deb)
      if command -v dpkg-deb > /dev/null; then dpkg-deb -x "$file" "$into"
      else
        command -v ar > /dev/null || { echo "FAILED: install dpkg-deb or ar (binutils) to read $file" >&2; return 1; }
        local data
        data=$(ar t "$file" | grep '^data\.tar')
        (cd "$scratch" && ar x "$file" "$data") && tar -xf "$scratch/$data" -C "$into" && rm -f "$scratch/$data"
      fi ;;
    *.rpm)
      # The package's own file list, not its payload: cpio can fail to unpack an rpm (v0.28.0's release run:
      # "cpio: ./usr/bin/koko-gpuix: Cannot open"). Each directory, empty file and link is made as listed, with
      # the link's target as written, which is all the check below reads.
      command -v rpm > /dev/null || { echo "FAILED: install rpm to read $file" >&2; return 1; }
      local mode name target listing
      listing=$(rpm -qp --qf '[%{FILEMODES:perms}\t%{FILENAMES}\t%{FILELINKTOS}\n]' "$file") || { echo "FAILED: rpm could not read $file" >&2; return 1; }
      while IFS=$'\t' read -r mode name target; do
        [[ -n $name ]] || continue
        case $mode in
          d*) mkdir -p "$into$name" ;;
          l*) mkdir -p "$(dirname "$into$name")" && ln -sfn "$target" "$into$name" ;;
          *) mkdir -p "$(dirname "$into$name")" && : > "$into$name" ;;
        esac
      done <<< "$listing" ;;
    *.AppImage)
      chmod +x "$file"
      (cd "$into" && "$file" --appimage-extract > /dev/null) && mv "$into/squashfs-root" "$into/root"
      into=$into/root ;;
    *) echo "FAILED: $file is not a .deb, .rpm or .AppImage" >&2; return 1 ;;
  esac
  printf '%s\n' "$into"
}

for arg in "$@"; do
  if [[ -d $arg ]]; then root=$(cd "$arg" && pwd)
  else root=$(unpack "$(cd "$(dirname "$arg")" && pwd)/$(basename "$arg")" "$scratch/$RANDOM")
  fi
  links=0 bad=0
  while IFS= read -r -d '' link; do
    links=$((links + 1))
    target=$(readlink "$link") resolved=$(realpath -m "$link")
    if [[ $target == /* ]]; then why="absolute target"
    elif [[ $resolved != "$root"/* ]]; then why="points outside the package"
    elif [[ ! -e $resolved ]]; then why="nothing at the target"
    else continue
    fi
    echo "  ${link#"$root"/} -> $target ($why)" >&2
    bad=$((bad + 1))
  done < <(find "$root" -type l -print0)
  if (( bad )); then echo "FAILED: $arg has $bad of $links symlinks that break off the build machine" >&2; status=1
  else echo "ok: $arg has $links symlinks, all relative and inside the package"
  fi
  [[ -d $arg ]] || rm -rf "${root%/root}"
done
exit $status
