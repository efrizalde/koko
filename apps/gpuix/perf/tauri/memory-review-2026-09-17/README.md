# September 17 Tauri follow-up evidence

The original work reviewed native and WebKit memory from the shipped daemon and its application fixture. The installer and archive served as evidence while the implementation remained in the source checkout. This directory keeps the data needed to revisit the comparison without relying on the old report drafts.

| Evidence | What to look for |
| :--- | :--- |
| [Environment](environment.json) | Machine and run context |
| [Daemon comparisons](daemon-comparison.json) | Before/after observations |
| [Fold profiles](fold-profile.jsonl) | Timings from cold transcript folding |
| [Native memory checkpoints](native-memory.json) | Measurements across workload phases |
| [Terminal bundle comparison](terminal-bundle-comparison.json) | Hashes for checking bundle identity |

The full vmmap logs were recorded outside this repository. The measurements apply to the retired Tauri client. Use the [GPUIX performance index](../../README.md) when measuring the current desktop.
