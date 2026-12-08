# Versions and what shipped

### Stable 0.1.6

GitLab pipeline and job views now normalize pipeline states, ordered stages, paginated jobs, live traces, and downstream triggers. Desktop appearance controls match the effective readability range with adjustable Windows backdrop tinting, mobile threads resolve project labels across machines, and Windows background usage probes avoid spawning helper consoles. This release also aligns the secret-scanning history baseline after the repository refresh.

- [Appearance opacity and Windows backdrops](https://github.com/efrizalde/koko/pull/28)
- [GitLab pipeline and job views](https://github.com/efrizalde/koko/pull/29)
- [Mobile project labels across machines](https://github.com/efrizalde/koko/pull/30)
- [Refreshed security scan baseline](https://github.com/efrizalde/koko/pull/31)
- [Windows background usage-probe console suppression](https://github.com/efrizalde/koko/pull/32)
- [Published macOS, Windows, Linux, and Android assets](https://github.com/efrizalde/koko/releases/tag/release-v0.1.6)

### Stable 0.1.5

GitLab merge request reviews now paginate diffs, populate timelines with commits and notes, and reflect pipeline and merge status accurately. Windows hides daemon and helper console windows via `conhost.exe --headless` and `no_window`, and OMP background tasks reconcile cleanly when turns finish. This release also updates `serde_json` to `1.0.157` (`RUSTSEC-2026-0649`), pins the updated GPUIX native fork, refreshes onboarding copy, and rewrites the Koko handbooks.

- [Onboarding welcome copy](https://github.com/efrizalde/koko/pull/37)
- [serde_json security update](https://github.com/efrizalde/koko/pull/38)
- [GitLab merge request review fixes](https://github.com/efrizalde/koko/pull/39)
- [Windows headless console and OMP task reconciliation](https://github.com/efrizalde/koko/pull/40)
- [Published macOS, Windows, Linux, and Android assets](https://github.com/efrizalde/koko/releases/tag/release-v0.1.5)

### Stable 0.1.4

Review GitLab merge requests and pipelines from the desktop alongside GitHub work. Replies can show previews, machine recovery handles offline hosts, Antigravity reports usage, and WebSocket traffic can use compression. The mobile source moves to Expo SDK 58, with JavaScript dependency advisories enforced in CI.

- [GitLab integration](https://github.com/efrizalde/koko/pull/33)
- [Desktop and daemon changes](https://github.com/efrizalde/koko/pull/35)
- [Dependency checks and mobile upgrade](https://github.com/efrizalde/koko/pull/24)
- [Published macOS, Windows, Linux, and Android assets](https://github.com/efrizalde/koko/releases/tag/release-v0.1.4)

### Stable 0.1.3

The [published files and release notes](https://github.com/efrizalde/koko/releases/tag/release-v0.1.3) describe this build. Use the [0.1.2 → 0.1.3 comparison](https://github.com/efrizalde/koko/compare/release-v0.1.2...release-v0.1.3) to inspect the source changes.

### Stable 0.1.2

Open the [0.1.2 distribution](https://github.com/efrizalde/koko/releases/tag/release-v0.1.2) or the [diff from 0.1.1](https://github.com/efrizalde/koko/compare/release-v0.1.1...release-v0.1.2).

### Stable 0.1.1

Windows got an x64 setup executable and Android got its companion APK. The daemon and desktop gained provider switches for each machine. On Windows, the launcher now resolves the CLI from `bin/koko.exe`, avoiding a collision with the GUI executable on case-insensitive filesystems.

This release also corrected migration receipt retention, relay cookie scoping, and login-broker rotation and rebinding. Documentation gained an Indonesian version update, and ordinary CI moved to pull-request checks on Linux.

### Initial 0.1.0 alpha

The first Koko build brought out the renamed desktop app, daemon, terminal client, and phone companion with the initial set of security protections.
