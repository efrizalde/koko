#!/bin/sh
set -eu
root=$(mktemp -d)
trap 'rm -rf "$root"' EXIT
mkdir -p "$root/mock" "$root/home" "$root/payload"
printf '#!/bin/sh\nexit 0\n' > "$root/payload/koko"
cp "$root/payload/koko" "$root/payload/kokod"
tar -cJf "$root/archive" -C "$root/payload" .
openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 -out "$root/key" >/dev/null 2>&1
openssl pkey -in "$root/key" -pubout -out "$root/public" >/dev/null 2>&1
openssl dgst -sha256 -sign "$root/key" -out "$root/sig" "$root/archive"
cat > "$root/mock/curl" <<'MOCK'
#!/bin/sh
printf '%s\n' "$*" >> "$TEST_ROOT/calls"
case "$*" in *.koko.sig*) source="$TEST_ROOT/sig";; *) source="$TEST_ROOT/archive";; esac
while [ "$1" != -o ]; do shift; done
cp "$source" "$2"
MOCK
chmod +x "$root/mock/curl"
export TEST_ROOT="$root" HOME="$root/home" KOKO_REPO=example/koko KOKO_RELEASE_PUBLIC_KEY="$root/public"
PATH="$root/mock:$PATH"; export PATH
script=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)/install-remote.sh
sh "$script" --version 1.2.3
[ -x "$HOME/.cargo/bin/koko" ] && [ -x "$HOME/.cargo/bin/kokod" ]
grep -Fq '/releases/download/release-v1.2.3/' "$root/calls"
sh "$script" --version nightly-v1.2.3
grep -Fq '/releases/download/nightly-v1.2.3/' "$root/calls"
sh "$script" --version v1.2.3
grep -Fq '/releases/download/v1.2.3/' "$root/calls"
sh "$script" --version v1.2.3-dev.1
grep -Fq '/releases/download/v1.2.3-dev.1/' "$root/calls"
sh "$script" --version nightly-v1.2.4-nightly.20261221.1
grep -Fq '/releases/download/nightly-v1.2.4-nightly.20261221.1/' "$root/calls"
sh "$script" --version 1.2.4-nightly.20261221.1
grep -Fq '/releases/download/nightly-v1.2.4-nightly.20261221.1/' "$root/calls"
if sh "$script" --version release-v1.2.4-nightly.20261221.1; then echo 'stable nightly version accepted' >&2; exit 1; fi
if sh "$script" --version staging-v1.2.3; then echo 'staging tag accepted' >&2; exit 1; fi
printf bad > "$root/sig"
if sh "$script" --version 1.2.3; then echo 'invalid signature accepted' >&2; exit 1; fi
rm "$root/sig"
if sh "$script" --version 1.2.3; then echo 'missing signature accepted' >&2; exit 1; fi
rm "$root/calls"
if sh "$script"; then echo 'missing version accepted' >&2; exit 1; fi
[ ! -e "$root/calls" ]
KOKO_RELEASE_PUBLIC_KEY="$root/missing"; export KOKO_RELEASE_PUBLIC_KEY
if sh "$script" --version 1.2.3; then echo 'missing trust accepted' >&2; exit 1; fi
[ ! -e "$root/calls" ]
echo 'remote signature checks passed'
