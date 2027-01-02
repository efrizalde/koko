# Report and handle security issues

## Send a private report

In the publishing repository, choose **Security → Advisories → Report a vulnerability**. For upstream builds, use [the private advisory form](https://github.com/efrizalde/koko/security/advisories/new). Maintainers must enable private vulnerability reporting for the form to work. If it is unavailable, wait for a private channel before disclosing details.

Include the Koko version, relevant platform, observable impact, and a safe way to investigate. Use systems you own or have permission to test. Leave out real tokens, private conversations, and other people’s data.

## When a credential appears in history

A CI scan fetches refs and examines reachable branches and tags with Gitleaks 8.24.3. The pinned action is v3.0.0 at `e0c47f4f8be36e29cdc102c57e68cb5cbf0e8d1e`. Reports contain commit, path, rule, and location information only.

1. Rotate or revoke the exposed value with its issuer, including values absent from the current checkout.
2. Record affected refs, target systems, and owners privately using redacted evidence.
3. Remove the exposed value from source or fixtures and correct the path that introduced it.
4. Arrange any history rewrite with repository owners and affected downstream users. CI only reports findings.
5. Check old clones, mirrors, caches, logs, and release artifacts. Verify replacement credentials before closing the incident.

## Stay on a supported release

Fixes target the most recent stable version. Update the daemon as well as the desktop client. An older or development build may miss fixes.

## Checks in CI

The advisory gate covers GPUIX and mobile’s pnpm locks and the Cursor SDK’s npm lock. It examines runtime, native, development, optional, and build dependencies. High or critical advisories fail the check. An exception must name one package and advisory and include an expiry. Registry failures, scanner failures, and expired exceptions also block the gate.

Other checks cover selected regressions, license terms, and common credential patterns. Their coverage does not amount to a security certification.

The curated security test set (the `security` nextest profile in `.config/nextest.toml`) includes the native credential-store checks: DPAPI wrapping and the owner-only file ACL on Windows, the Keychain round trip on macOS, owner-only file modes on Unix, and an isolated Secret Service test on Linux that stays ignored until CI provides an isolated session, so the skip is visible rather than silent. The set currently runs on Linux in CI; running the same profile on Windows and macOS runners is tracked in issue #13. Mobile transport, storage, backup and pairing checks run as unit and config-plugin tests on Linux, and the signed Android APK is signature-verified at build time; emulator and packaged-build checks are also tracked in issue #13.

## Static analysis baseline and triage

The reviewed baseline is the set of gates that already run, plus CodeQL for the JavaScript, TypeScript, and workflow code once its workflow is in place:

| Surface | Gate | Blocking rule |
| :--- | :--- | :--- |
| Rust | Clippy with warnings denied, `cargo deny` advisories, bans, licenses, and sources | Any warning or denied dependency |
| JavaScript and TypeScript | Typecheck in both apps, the advisory gate above | Type error, high or critical advisory |
| Secrets | Gitleaks over reachable history, Trivy secret scan of the checkout | Any finding |
| JavaScript, TypeScript, workflows | CodeQL `security-extended` queries | Triaged below; results stay in the private Security tab |
| Native provenance | `scripts/check-native-provenance.mjs` against `security/native-provenance.json` | Pin, patch, or binary drift from the inventory |

Rust has no CodeQL coverage in this baseline. Clippy and the curated security regression set carry that surface until a Rust SAST tool is chosen and its first findings are triaged privately.

Classify each new SAST finding before it becomes public work: record the rule, the evidence in code, whether untrusted input can reach it, and the affected scope. Fix reachable findings, or record an exception with the rule id, path, owner, reason, review date, and an expiry date, in the same shape as `security/js-advisory-exceptions.json`. An expired exception blocks again. Keep finding details in the private Security tab or a private advisory until triage decides they are safe to file in public. Do not paste match text, tokens, or exploit detail into pull request logs or public issues.

## Native dependency provenance

`security/native-provenance.json` is the reviewed inventory of the pinned GPUIX native fork and its Zed submodule commit, every shipped patch under the desktop and mobile patch roots, and any embedded binary tracked in the tree. There are currently no tracked embedded binaries; the native addon is built from the pinned fork. `node scripts/check-native-provenance.mjs` refuses a moved pin, a changed or unlisted patch, a patched dependency naming the wrong version, and any unlisted binary. After a reviewed pin or patch change, regenerate the inventory with `--write` in the same change so the diff shows exactly what moved.

## Know which process has authority

A fresh phone pairing normally gets the `agent` role. It can supervise threads and use configured agent tools. Direct terminal RPCs and administration of accounts, machine membership, or other device credentials require broader authority. Elevated `operator` and `admin` pairings require explicit consent. An upgrade retains stored token scopes and treats unrecognized role metadata as absent.

Koko’s project scopes protect RPC access. Processes still run with the host user’s applicable permissions. For host isolation, use a dedicated user, VM, container, or firewall. Treat connected machines and full-access provider processes as trusted for the data they can see, and revoke access when a device changes hands.

### Pages in the agents' browser

[Browser use](GUIDE.md#let-agents-use-a-browser) is off by default. What a page says reaches the agent marked as untrusted information, and these limits hold in every permission mode, whatever a page or an agent asks for:

- A page from the internet cannot reach this computer, its network, link-local or cloud metadata addresses. Each chat's traffic passes a guard that checks the address it really connects to, so a DNS answer that changes does not get around it. One way back is open: a site may return to a page of this computer that was opened on purpose, as after a sign-in, but never with a form.
- Koko's own ports and common service ports (databases, SSH and the like) are never opened.
- Agents cannot type into password, one-time code or card fields, or press a payment, on any site that is not on this computer. Cards and payments are handed to you in the live view. A payment is known by its button's words in 23 languages, by card details next to it, and by the button that Enter would press. A site that takes money with a button that says something else gets past this, so do not sign an agent in to an account that has a saved card.
- A password or code comes from you alone, on a card that names the site it goes to and warns when the field belongs to another site than the page or the connection is not encrypted. An unencrypted page on the internet cannot ask. The value goes from your screen to the daemon and into that field, after a second check that the page is still the same one. Koko never writes it to a transcript, log or file. It stays in memory until the chat's browser closes, so that Koko can recognize it and hide it if the page shows it back: text the agent reads says `[hidden]` in its place, pictures for the agent cover the filled fields, and a page that prints the value gets no picture. The live view is yours and shows the page as it is. The site itself gets the password, as in any browser.
- A page of a device on your network can use that network, as in any browser, but not this computer.
- Each chat has its own cookies, held in memory, and cannot paste what another chat copied. Only the addresses of its open tabs are kept on disk, in Koko's data folder, until the browser is closed. Nothing comes from your own browser, and downloads are refused.
- Agents can run JavaScript only on pages of this computer.
- Stop ends the running step and any open question at once, and keeps the agent out until you hand the browser back or send a message.

Outside Full access, a step that leaves a mark waits for your answer. What Koko cannot read counts as such a step: a button without a name, or one in a language it does not know. So does carrying text away: once a chat has read one site, an address or a box that takes more than a few words to another site asks first. Short pieces are not caught, so give a chat that reads private pages the sites it needs and no more.

The guard protects against web pages, not against an agent with a shell: a process the agent starts can still use the network as your user.

Read [permission boundaries](GUIDE.md#security-boundaries-and-untrusted-inputs), [network destinations](NETWORK.md), [credential lending](CREDENTIAL-LENDING.md), and [release verification](RELEASING.md#update-behavior-and-installers) for the separate controls.
