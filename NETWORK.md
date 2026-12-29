# Traffic from Koko and its dependencies

Koko’s reviewed desktop, daemon, and mobile source contains no product analytics, crash-reporting integration, or third-party tracking. The baseline source review was December 6, 2026 at `6fbaa2c45d219e18eb36488066f868db59fb3e72`. Provider usage details were updated from later source. Session state lives on the host, and paired clients can cache the data their scopes expose. A native agent or plugin has its own network behavior.

## Where a request goes

| Operation | Destination and content | What limits it |
| :--- | :--- | :--- |
| Client connect, pairing, API, or asset access | A selected daemon over loopback, LAN, Tailscale, SSH, or a relay. Scoped tokens or single-use tickets accompany the requested data. | Route identity, token expiry and revocation, explicit private cleartext opt-in, and relay stream limits. Public routes require TLS. |
| Remote control | Pictures of the controlled screen go to the paired device that was allowed to see it, and its mouse and keys come back, over the same connection as everything else. | Off by default. This computer and Tailscale only, until the local network and relays are allowed on the controlled computer. |
| Peer relay | An enabled intermediary selected for an unavailable direct route. It receives frames and the target authorization header. | The intermediary can observe application traffic. Prefer a reachable direct route where possible. |
| Claude account quota | The installed [Claude Code CLI](crates/koko-drivers/src/claude.rs) handles its native `/usage` request. | Koko reads the command’s quota result. Provider credentials and upstream requests belong to Claude Code. |
| Cursor account quota | `https://api2.cursor.sh` or the configured backend receives the SDK authentication and returns usage metadata. | Check the backend host before enabling a custom destination. |
| Antigravity account quota | The native [agy CLI](crates/koko-drivers/src/antigravity/usage.rs) answers `agy usage --json` or the older native `/usage` command. | An unavailable login or response leaves quota unavailable. |
| Provider operations | The native process or SDK contacts its own configured services for session, login, usage, integration, and update activity. | Apply least privilege in each harness. |
| ACP registry | `cdn.agentclientprotocol.com` returns catalog JSON on access, refresh, or a stale cache for a registry-managed agent. | One-day cache after a successful fetch. Turning off harness version checks does not disable catalog refresh. |
| ACP icons | Configured HTTPS sources return SVG content only. | The [icon loader](crates/koko-daemon/src/acp_agents/icons.rs) bounds redirects and size, validates SVG, caches locally, and supplies no Koko credential. |
| Harness version or package updates | Native providers or registries receive version queries or serve packages. | Scheduled checking defaults on. Automatic installation defaults off and only runs when the harness is idle. |
| Plugins and agent package installation | Configured registry or package source. | Review the publisher and installation before authorizing it. |
| Pal chat channels | `https://slack.com/api`, `https://api.telegram.org`, `https://discord.com/api/v10`, and `wss://gateway.discord.gg` relay messages for connected Pals. | Off by default. Connects only for a channel you configure and enable with your own bot credentials. |
| Koko updates | GitHub’s stable feed, distribution manifests, and release assets. | Desktop payloads are verified with minisign and daemon archives with RSA-4096. `KOKO_DISABLE_UPDATES=1` suppresses desktop checks. |
| Icon packs | `cdn.jsdelivr.net` serves the SVG files for a downloadable desktop icon pack. | Only for a pack you choose. Versions are pinned in the [pack list](apps/gpuix/src/icons/iconPacks.ts). |
| Mermaid and math on the phone | `cdn.jsdelivr.net` serves the renderer libraries. | Only for content that needs them. |
| Suggested replies from a model | `openrouter.ai` receives up to the last 600 characters of a reply. | Off by default. Replies are written on the device unless you choose a model and, for OpenRouter, add your own key. |
| HTML screenshots and browser use | `storage.googleapis.com` serves a pinned Chrome for Testing headless shell. | Downloaded once, when an agent first needs a screenshot or you turn browser use on. |
| Agents' browser | The sites an agent opens, and what their pages load, in a private browser with none of your sign-ins. It follows the daemon's `HTTPS_PROXY`, `HTTP_PROXY` and `NO_PROXY`. | Off by default. Permission modes that ask do so once per site. Public pages cannot reach this computer or its network, and Chrome's own background requests are off. |
| Preview browser | The sites you open. A search typed in the address bar goes to Google. | Only what you open or type. |
| Windows WebView2 setup | Microsoft's bootstrapper downloads the runtime. | Only when the runtime is missing. |
| Mobile OTA | The checked-in Expo configuration disables OTA traffic. | Native distribution and an EAS-enabled configuration are separate choices. |

## Controls for sensitive data

Keep prompts, code, credentials, and project identifiers out of shared traffic traces. Prefer separate logins per machine and leave credential lending off until both ends deliberately opt in. Claude Code is never lent: sign in to Claude Code on each machine, or push an Anthropic API key. If a usage interface is unavailable, retain a stale or unavailable view instead of using consumer OAuth credentials directly. Current mobile builds encrypt cached transcripts with a device key before writing them to SQLite. Machine and thread IDs, cursors, and list caches have separate storage rules. Remove a paired computer from the phone to clear its cached copies. See [mobile cache and machine routing](apps/mobile/README.md#machines).

<a id="controlled-traffic-verification"></a>

## Check a build with synthetic traffic

Use machines and private endpoints you control, fake identities, and seeded conversations. Record the features enabled. Compare idle startup, pairing, a provider turn, a preview, an update check, and mobile access with the table. Retain only destination, platform, trigger, request class, and credential presence. Repeat optional features when disabled and confirm their own requests disappear. Exercise a test relay for disclosure, access attenuation, cancellation, expiry, pressure limits, and revocation. Redact addresses and payloads before saving evidence.

Repeat the review when a provider, credential path, feed, or destination changes. This procedure describes observed traffic. Release provenance and OS confinement have separate checks.
