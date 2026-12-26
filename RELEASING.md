# Publish a Koko build

The candidate originates on main. A feature branch may be integrated directly into development, then independently proposed to main through a PR. Development never merges back into main. Routine PR CI runs on Ubuntu. Merging a version-bump PR to main (which updates `Cargo.toml`) automatically runs the full exact-commit check; commits without a `Cargo.toml` bump (such as nightly or staging) still need an explicit manual CI run before tagging.

## Pick the distribution channel

| Ref pattern | Required branch | Published result |
| :--- | :--- | :--- |
| `release-vX.Y.Z` | main | A signed GitHub release and the stable `latest.json` update feed |
| `nightly-vX.Y.Z` | main | A signed prerelease for manual installation |
| `nightly-vX.Y.Z-nightly.YYYYMMDD.N` | main | The daily nightly prerelease, tagged and dispatched by the Nightly workflow |
| `dev-feed` | nightly publisher only | The rolling Dev channel prerelease carrying `latest-nightly.json`, never Latest |
| `staging-vX.Y.Z` | development | Daemon and CLI archives and checksums in Actions artifacts, with no public release or desktop signing |

The tag number has three decimal SemVer parts with no leading zeroes. It matches the workspace version in the tagged Cargo manifest. Update `Cargo.lock` in the version PR. Mobile versions separately.

The daily nightly is the exception: it tags main without a version bump commit. Its core is the workspace version while that stable tag is missing, then the next patch once the stable ships, so `0.3.9-nightly.20261221.1` sorts after `0.3.8` and before `0.3.9`. The Nightly workflow runs daily at 00:00 Asia/Jakarta and on manual dispatch, skips a main that has not moved since the newest nightly (dispatch with force to rebuild the same commit), tags the main commit, and dispatches the Release workflow on that tag. Build jobs stamp the nightly version into their checkouts with [stamp-nightly-version.mjs](scripts/stamp-nightly-version.mjs), so bundles, installers, the APK and `latest-nightly.json` all carry the prerelease version. After a nightly publishes, the publisher replaces the `latest-nightly.json` asset on the fixed `dev-feed` prerelease with that nightly manifest, creating the prerelease when it is absent. Stable releases stay manual: nothing schedules a stable tag, and a stable publish never touches the Dev feed.

## Write the version-bump PR

The bump PR body lists every update in the release, one line per included PR. When any included PR changes the UI, the body also carries every screenshot available across the included PRs, grouped under the PR each came from, so the whole release can be reviewed in one place. Screenshot URLs are the `pr-screenshot` branch blob URLs pinned to a commit SHA, verified to return HTTP 200 before posting. When no included PR carries a screenshot, the body says so instead of leaving the section out.

## Validate, tag, and inspect

1. Resolve the exact branch commit that will ship. Merging a version-bump PR to main (updating `Cargo.toml`) automatically triggers the full exact-commit CI run; for commits without a `Cargo.toml` version bump (such as nightly or staging), dispatch `gh workflow run ci.yml --ref <branch>`. Confirm the result applies to this SHA (the release gate waits for an in-progress exact-commit run automatically). A PR result or a check for another SHA cannot satisfy the publication gate.
2. Confirm the candidate contains the release workflow. Make and push one annotated tag for its channel.
3. Follow the release run through asset inventory. Staging archives appear under `artifacts-build-local-*` and `artifacts-build-global`. For a public channel, check the signatures and final asset names. A failed public candidate has no unsigned publication path.

```sh
git fetch origin main --tags
git tag -a release-v1.2.3 <verified-sha> -m "Koko 1.2.3"
git push origin refs/tags/release-v1.2.3
```

The gate verifies ancestry, version, and the latest qualifying manual or branch-push run at the tagged commit. Stable expects the complete job list from [check-release-ci.mjs](scripts/check-release-ci.mjs). Nightly and staging accept scoped runs when both `CI` and `security / security` pass. Required skipped, failed, or absent jobs block the release. Use a full dispatch on development before tagging staging and protect main with its required CI status.

## How notes and retries work

The publisher holds a channel lock from release lookup through final publication. A newer pending run can replace an older one. Retrying is appropriate for an unpublished version above the channel’s highest published version. Never move a release tag.

The baseline is the highest non-draft published version in that channel, with its tag still an ancestor. A first release uses history through its tag. Later releases enumerate merged main PRs between the two tags without duplicates, and both the feed and GitHub notes show links and author handles. Restore a missing published tag before retrying. Inspect a leftover draft before clearing it. A published version is final. Use the existing release or cut a higher one.

<a id="update-behavior-and-installers"></a>

## What the installed clients trust

Stable GPUIX retrieves [latest.json](https://github.com/efrizalde/koko/releases/latest/download/latest.json). Dev retrieves [latest-nightly.json](https://github.com/efrizalde/koko/releases/download/dev-feed/latest-nightly.json) from the fixed `dev-feed` prerelease and uses the greater of the stable and nightly versions, so switching back to Stable never downgrades and a missing feed falls back to stable. GitHub serves `releases/latest/download` only from the latest stable release, so the fixed feed tag is the subscription: each nightly publish replaces that one asset with its own manifest, whose platform entries download from the nightly tag. The copy of `latest-nightly.json` on the nightly prerelease itself still describes that one release. The feed release is always a published prerelease and never Latest, and stable publishing leaves it and `latest.json` exactly as they were. A manual plain nightly publish also moves the feed. Stable with the same numeric version cannot automatically replace a manually installed plain nightly; a dated nightly is a prerelease of its core, so that stable does replace it.

The desktop updater pins the minisign key in its updater configuration, with daemon-side installs enforcing their configured key. macOS, Linux, and remote installers accept `--version X.Y.Z` for stable, a full nightly tag, or an explicit legacy `vX.Y.Z` tag. Packaged desktop releases carry their full tag for SSH installation so the archive and signature come from the same source. Legacy builds without tag metadata keep their historical pin. Desktop and daemon ship together at the tagged version.

## Verify a downloaded release

> [!IMPORTANT]
> No published release carries an SBOM or `integrity.json` yet, and no workflow runs `release-sbom.mjs` yet. Published releases do carry a `.koko.sig` signature beside each asset and a GitHub build provenance attestation. The rest of this section describes the intended process. Remove this note in the change that wires the generator into the release workflow.

Every public release carries one CycloneDX SBOM per platform
(`koko-<platform>.cdx.json`, plus `koko-android.cdx.json` for the APK) and an
`integrity.json` manifest. The SBOMs are generated from the checked-in
lockfiles by [release-sbom.mjs](scripts/release-sbom.mjs): the locked
dependency superset for the platform, with JavaScript native packages
filtered by the os/cpu constraints pnpm records, and the commit, tag,
workflow, and build-input hashes recorded in each document. The integrity
manifest hashes every published asset and names the same commit, tag, and
workflow run. SBOMs and the manifest are signed (`.koko.sig`) and attested
with the rest of the assets, and publication gates on their presence: a
release missing an SBOM, the manifest, or any signature does not publish.
The APK is attached by its own workflow after the host manifest is signed, so
it is covered by its own signature and attestation rather than the manifest.

To verify a downloaded set, resolve the tag to its commit first, then check
the manifest, signatures, and SBOM association together. Use the release
public key provisioned independently of the download (see below), never a key
fetched beside the assets:

```sh
commit=$(git rev-list -n 1 release-vX.Y.Z)
node scripts/release-sbom.mjs verify --dir <downloaded-assets> \
  --tag release-vX.Y.Z --commit "$commit" \
  --public-key ~/.config/koko/release-public.pem
gh attestation verify <downloaded-assets>/integrity.json \
  --repo efrizalde/koko \
  --signer-workflow efrizalde/koko/.github/workflows/release.yml \
  --source-digest "$commit" --source-ref refs/tags/release-vX.Y.Z
```

Repeat the attestation check for any asset you install. Verification fails
when an asset was altered, a signature or SBOM is missing, an unlisted file
is present, or the manifest and SBOMs name a different commit than the tag
resolves to.

## Protect credentials before publishing

The destination must enforce protected tags, separate deployment reviewers, and GitHub artifact attestations. Use a repository and plan that can enforce all three.

- Protect main with required CI and review. Permit authorized direct integration commits on development. Restrict creation of release, nightly, and staging tags to release maintainers. Block tag changes and deletions. Legacy release-like names stay readable for old installations but should remain closed to new tag creation. The one exception is `dev-feed`: the nightly publisher creates that tag and prerelease on the first nightly, so tag rules must let the publication token create it, or a maintainer creates it once by hand. After that the publisher only replaces its `latest-nightly.json` asset.
- Configure `koko-desktop-release-signing` and `koko-release-publication` with selected **Tag** patterns for stable and nightly only. Exclude branches, staging, legacy tags, and PR refs. Require an independent reviewer, disable self-review and bypass, and confirm the commit’s workflow at approval.
- Keep Actions defaults read-only and prevent untrusted workflows from obtaining a writing token. Only the authorized publisher writes GitHub releases. A tag runs the workflow from its own commit, including historical definitions.
- Supply `KOKO_RELEASE_SIGNING_KEY` only through the publication environment. Supply `TAURI_SIGNING_PRIVATE_KEY`, its optional password, the `MACOS_SIGNING_P12_BASE64` / `MACOS_SIGNING_P12_PASSWORD` pair, and the Developer ID and notarization secrets below only through desktop signing. Keep all of them outside broad repository or organization secret scope.
- Grant the protected publisher `contents: write`, `id-token: write`, and `attestations: write` as needed for publication and attestations.

### The publish gate

The `plan` job runs [check-release-protection.mjs](scripts/check-release-protection.mjs) for every stable and nightly tag, before anything is built. Staging tags are not gated. The gate reads the repository with the workflow token and refuses the release unless all of these are visible:

1. `main` has classic branch protection, or an **active** branch ruleset targeting the default branch with the *Require a pull request*, *Block force pushes* and *Restrict deletions* rules.
2. An **active** tag ruleset whose targets include `refs/tags/release-v*` and `refs/tags/nightly-v*`, with the *Restrict creations*, *Restrict updates* and *Restrict deletions* rules. Add release maintainers to its bypass list so they can still push tags.
3. The `koko-release-publication` environment has *Required reviewers* with at least one reviewer and *Prevent self-review* turned on.

Anything it cannot read counts as missing. To publish one tag before these exist, set the repository variable `KOKO_RELEASE_PROTECTION_WAIVER` (Settings, Secrets and variables, Actions, Variables) to that exact tag, for example `release-v0.3.1`. The waiver matches one tag only and the run summary records that it was used; clear it afterwards. The one standing exception is the value `nightly-daily`, which waives dated nightly prereleases only so the daily automation can publish; stable and plain nightly tags still need the protections or a waiver naming their exact tag. Delete the variable to stop daily nightlies at the gate.

For SSH installs, provision the separate RSA public key in `~/.config/koko/release-public.pem` or through `KOKO_RELEASE_PUBLIC_KEY`. Set `KOKO_REPO` to the real release destination. Trust the signed archive after verification using that independently provisioned key. A daemon build needs a trusted source before the production feed can be enabled.

The Mac bundles use the persistent self-signed Koko identity until a Developer ID is provisioned. Self-signed builds are not notarized, so Gatekeeper warns on first open, macOS may ask about Keychain access again after an update, and the run prints a release-limitation warning.

### Developer ID signing and notarization

The packaging scripts already prefer a Developer ID when these exist in the `koko-desktop-release-signing` environment; the workflow secret wiring that passes them to the macOS jobs is still pending, so provisioning them alone does not activate Developer ID signing yet. Once that wiring lands, the macOS jobs sign with the Developer ID instead of the self-signed identity. They use the hardened runtime and a secure timestamp, notarize and staple both the app (before it is archived for the updater) and the `.dmg`, and fail the release if notarization is rejected:

| Name | Kind | Value |
| :--- | :--- | :--- |
| `MACOS_DEVELOPER_ID_P12_BASE64` | secret | A `.p12` export of the **Developer ID Application** certificate with its private key, base64 (`base64 -i DeveloperID.p12`). |
| `MACOS_DEVELOPER_ID_P12_PASSWORD` | secret | The password chosen when exporting that `.p12`. |
| `MACOS_NOTARY_API_KEY_BASE64` | secret | An App Store Connect API key (`AuthKey_<id>.p8`) with the Developer role, base64. |
| `MACOS_NOTARY_API_KEY_ID` | secret | That key's id. |
| `MACOS_NOTARY_API_ISSUER_ID` | secret | The App Store Connect issuer id shown above the keys list. |
| `MACOS_DEVELOPER_ID_TEAM_ID` | variable (optional) | The 10-character team id; packaging refuses a Developer ID from any other team. |

Setting the certificate pair without all three notary secrets fails the release rather than shipping an unnotarized Developer ID build. The self-signed `MACOS_SIGNING_P12_*` pair can be removed once a Developer ID release has shipped. [entitlements.plist](apps/gpuix/packaging/entitlements.plist) gives the Bun-compiled main executable the JIT and library-loading entitlements it needs under the hardened runtime. `kokod`, `koko` and the dylibs get none.

The first Developer ID release changes the app's designated requirement. macOS asks once more for Keychain access to saved machine tokens, and later updates do not. Mention this in that release's notes. If the certificate is revoked or expires, a new one from the same team keeps the same designated requirement; rotate the `.p12` secrets and the next release uses it. Both Mac architectures and the manifest are mandatory. If a Windows or Linux beta fails, its updater entry is omitted. On cold runners, provide approved read access to the pinned GPUIX and Zed forks. Do not substitute source or expose signing secrets to solve a fork fetch.

## Maintain the workflow and mobile version

Regenerate the cargo-dist 0.32.0 CI baseline in a scratch directory with `dist generate --mode=ci` after temporarily removing `allow-dirty`. Update [release-workflow.patch](scripts/release-workflow.patch) and run `node scripts/check-release-workflow.mjs` to verify the complete generated result. Main warms dist and GPUIX addon caches when their build inputs change. Both warmers also support manual dispatch. The GPUIX canary remains dispatch-only.

After the tag passes CI, stable and nightly releases build Android and prepare Linux WebKit alongside the dist targets. Desktop packaging uses the archive for each target. Android uploads its signed APK and signature after the GitHub Release exists. A failed Android job leaves the desktop release independent and appears in the Release run. Retry failed jobs to finish the APK upload. Staging tags and manual Android builds still produce artifacts only.

Mobile uses `expo.version` in `apps/mobile/app.json`. EAS advances preview and production build numbers, while publication and OTA remain manual. OTA depends on the configured project and signing certificate. Native changes need a new binary, and a mobile change that requires daemon support should ship after that support. [Mobile build and OTA setup](apps/mobile/README.md#eas) gives the commands.

Bump `PROTOCOL_VERSION` when introducing a breaking wire change, and update the daemon and both clients together.

Stable and nightly runs get one automatic retry when a single Mac archive or bundle job never acquired a hosted runner. The retry checks the tag commit and GitHub's runner annotation. A cancelled workflow, a failed step, multiple failures or a second attempt require manual review.
