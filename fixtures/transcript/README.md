# Recordings that keep both transcript readers honest

The daemon’s Rust reload path and the TypeScript live reducer read the same fixtures. Changes to event ordering, child ownership, or turn settlement should produce the same visible transcript through both readers.

| File | What the replay covers |
| :--- | :--- |
| `codex-mixed-agent-turn.json` | A minimized and redacted Codex capture from September 4, 2026. It includes root narration and tools, a delegated thread, events owned by child agents, a native child thread, the final root reply, and task updates after the turn settles. |
| `claude-background-continuation.json` | A Claude Code replay from the same date. The root reported a provisional result while Explore still worked in the background. A later notification resumed the answer. The old log omitted the turn ID on continuation chunks and supplied different IDs for their partial and final messages. |

The Claude fixture exercises recovery for an already recorded legacy shape. The daemon regression checks address the separate question of whether newly recorded turns can produce that shape. Keep fixtures redacted and preserve causal event order when reducing a capture.
