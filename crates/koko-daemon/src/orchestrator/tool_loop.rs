//! Stops a turn that loops on repeated tool calls with no new information.
//!
//! The guard watches completed root tool calls within one turn. A call is
//! identified by its name and input; its result by the output it returned.
//! When the recent calls form a stable cycle (the same call back to back, an
//! alternating pair, or a small rotation) and every repeat brought back the
//! same result, the turn is interrupted with a plain-language explanation.
//!
//! Conservative by design, because a false stop costs more than a few extra
//! calls: thresholds need several exact repeats, changing results or new
//! inputs break the pattern, an intervening write resets the history (the
//! state a re-read sees may have changed), and waiting/polling calls are
//! exempt without masking an ordinary loop interleaved with them. Counting
//! lives on the active turn, so a new user turn starts fresh and the user can
//! immediately continue the thread.

use std::collections::HashMap;

use koko_protocol::ToolCall;
use serde_json::Value;

/// Identical calls back to back, with the same result each time.
const CONSECUTIVE_LIMIT: usize = 5;
/// Cycles of an alternating pair or small rotation before it counts as a loop.
const CYCLE_LIMIT: usize = 3;
/// The widest rotation watched (a period of this many distinct calls).
const MAX_PERIOD: usize = 4;
/// Completed calls remembered; older ones cannot join a new pattern.
const HISTORY_LIMIT: usize = 48;
/// Started calls awaiting completion; beyond this the oldest tracking is
/// dropped rather than growing without bound on a driver that never completes.
const PENDING_LIMIT: usize = 256;

/// A detected loop, ready to explain to the user.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct LoopReport {
    /// The repeated call names, in cycle order, each once.
    pub names: Vec<String>,
    /// Calls in one cycle: 1 for back-to-back repeats.
    pub period: usize,
    /// How many times the cycle ran.
    pub cycles: usize,
}

impl LoopReport {
    pub(super) fn explanation(&self) -> String {
        let names = match self.names.len() {
            1 => self.names[0].clone(),
            _ => {
                let (last, rest) = self.names.split_last().expect("a loop names at least one call");
                format!("{} and {}", rest.join(", "), last)
            }
        };
        if self.period == 1 {
            format!(
                "Koko stopped this turn because it looped: it called {names} {} times in a row with the same input and got the same result each time, so it was not making progress. Send a message to continue, or tell the agent what to do differently.",
                self.cycles
            )
        } else {
            format!(
                "Koko stopped this turn because it looped: it repeated the same cycle of calls ({names}) {} times with the same inputs and got the same results each time, so it was not making progress. Send a message to continue, or tell the agent what to do differently.",
                self.cycles
            )
        }
    }
}

struct PendingCall {
    name: String,
    fingerprint: u64,
    polling: bool,
    write: bool,
}

#[derive(Clone)]
struct CompletedCall {
    name: String,
    fingerprint: u64,
    result: u64,
}

/// Per-turn loop detection. One guard lives on each active turn.
#[derive(Default)]
pub(super) struct ToolLoopGuard {
    pending: HashMap<String, PendingCall>,
    history: Vec<CompletedCall>,
    tripped: bool,
}

impl ToolLoopGuard {
    /// A root tool call started. Calls inside a provider subagent
    /// (`parent_id` set) are not watched: parallel subagents legitimately
    /// repeat each other's reads, and the subagent's own thread watches its
    /// own root calls when it has one.
    pub(super) fn started(&mut self, call: &ToolCall) {
        if self.tripped || call.parent_id.is_some() {
            return;
        }
        if self.pending.len() >= PENDING_LIMIT && !self.pending.contains_key(&call.id) {
            self.pending.clear();
        }
        self.pending.insert(
            call.id.clone(),
            PendingCall {
                name: call.name.clone(),
                fingerprint: call_fingerprint(&call.name, &call.input),
                polling: is_polling(&call.name, &call.input),
                write: is_write(&call.name, &call.input),
            },
        );
    }

    /// A tool call completed. Returns a report exactly once, when the recent
    /// calls first form a stable loop.
    pub(super) fn completed(&mut self, tool_call_id: &str, output: &Value, is_error: bool) -> Option<LoopReport> {
        let pending = self.pending.remove(tool_call_id)?;
        if self.tripped || pending.polling {
            // Polling neither counts nor resets: a loop interleaved with
            // waits is still a loop.
            return None;
        }
        // An intervening write may have changed what the next read sees, so
        // it starts the history over. The write itself is recorded, and the
        // same write repeated back to back still counts: that is a loop,
        // not progress.
        if pending.write && self.history.last().is_none_or(|last| last.fingerprint != pending.fingerprint) {
            self.history.clear();
        }
        self.history.push(CompletedCall {
            name: pending.name,
            fingerprint: pending.fingerprint,
            result: result_fingerprint(output, is_error),
        });
        if self.history.len() > HISTORY_LIMIT {
            self.history.drain(..self.history.len() - HISTORY_LIMIT);
        }
        let report = detect(&self.history)?;
        self.tripped = true;
        Some(report)
    }
}

fn detect(history: &[CompletedCall]) -> Option<LoopReport> {
    // Back to back first: it is the clearest loop and names one call.
    if history.len() >= CONSECUTIVE_LIMIT {
        let window = &history[history.len() - CONSECUTIVE_LIMIT..];
        let first = &window[0];
        if window.iter().all(|call| call.fingerprint == first.fingerprint && call.result == first.result) {
            return Some(LoopReport { names: vec![first.name.clone()], period: 1, cycles: CONSECUTIVE_LIMIT });
        }
    }
    for period in 2..=MAX_PERIOD {
        let window_len = period * CYCLE_LIMIT;
        if history.len() < window_len {
            continue;
        }
        let window = &history[history.len() - window_len..];
        let cycle = &window[..period];
        // A rotation of one call is the consecutive case above.
        if cycle.iter().all(|call| call.fingerprint == cycle[0].fingerprint) {
            continue;
        }
        let repeats = window
            .chunks(period)
            .all(|chunk| chunk.iter().zip(cycle).all(|(call, first)| call.fingerprint == first.fingerprint && call.result == first.result));
        if repeats {
            let mut names: Vec<String> = Vec::new();
            for call in cycle {
                if !names.contains(&call.name) {
                    names.push(call.name.clone());
                }
            }
            return Some(LoopReport { names, period, cycles: CYCLE_LIMIT });
        }
    }
    None
}

/// Name tokens, split on separators and camelCase humps, lowercased:
/// `TaskOutput` and `mcp__ci__wait_for_run` both yield their words.
fn name_tokens(name: &str) -> Vec<String> {
    let mut tokens = Vec::new();
    let mut current = String::new();
    let mut previous_lower = false;
    for ch in name.chars() {
        if !ch.is_ascii_alphanumeric() {
            if !current.is_empty() {
                tokens.push(std::mem::take(&mut current));
            }
            previous_lower = false;
        } else if ch.is_ascii_uppercase() && previous_lower {
            tokens.push(std::mem::take(&mut current));
            current.push(ch.to_ascii_lowercase());
            previous_lower = false;
        } else {
            previous_lower = ch.is_ascii_lowercase() || ch.is_ascii_digit();
            current.push(ch.to_ascii_lowercase());
        }
    }
    if !current.is_empty() {
        tokens.push(current);
    }
    tokens
}

fn command_text(input: &Value) -> Option<&str> {
    ["command", "cmd", "script"].iter().find_map(|key| input.get(key).and_then(Value::as_str))
}

/// Waiting and polling calls are exempt: repeating them is their job, and
/// their results legitimately stay the same until the thing they watch moves.
/// Asking the user is exempt for the same reason: a person answered in
/// between, so the turn was not spinning on its own. Progress tracking
/// (a todo list) is exempt too, so updating it cannot mask a loop.
fn is_polling(name: &str, input: &Value) -> bool {
    let tokens = name_tokens(name);
    if tokens.iter().any(|token| {
        matches!(
            token.as_str(),
            "wait"
                | "poll"
                | "polling"
                | "sleep"
                | "monitor"
                | "watch"
                | "watching"
                | "ask"
                | "question"
                | "elicit"
                | "confirm"
                | "heartbeat"
                | "keepalive"
                | "todo"
        )
    }) {
        return true;
    }
    // Reading a background task's output is polling it.
    if tokens.iter().any(|token| token == "output")
        && tokens.iter().any(|token| matches!(token.as_str(), "task" | "bash" | "agent" | "session" | "process" | "shell"))
    {
        return true;
    }
    if ["wait", "poll"].iter().any(|key| input.get(key).and_then(Value::as_bool) == Some(true)) {
        return true;
    }
    if let Some(command) = command_text(input) {
        let command = command.trim().to_ascii_lowercase();
        if command.starts_with("sleep ") || command.starts_with("watch ") || command.contains(" --watch") || command.contains(" run watch")
        {
            return true;
        }
        // Checking on work that runs elsewhere is polling, however the
        // agent spells it: CI checks, a rollout, a service coming up.
        const CHECKS: &[&str] = &[
            "gh pr checks",
            "gh run view",
            "gh run list",
            "kubectl get",
            "kubectl describe",
            "kubectl rollout status",
            "docker ps",
            "systemctl status",
            "systemctl is-active",
            "service status",
        ];
        if CHECKS.iter().any(|check| command.contains(check)) {
            return true;
        }
    }
    false
}

/// A call that changes state. Broad on purpose: mistaking a read for a write
/// only resets the history (a missed loop), while mistaking a write for a
/// read can stop legitimate work that re-checks after each change.
fn is_write(name: &str, input: &Value) -> bool {
    // Progress tracking changes no state a re-read could see, and the guard
    // exempts it before this is consulted; never let it reset the history.
    if name_tokens(name).iter().any(|token| token == "todo") {
        return false;
    }
    if matches!(input.get("koko_tool_kind").and_then(Value::as_str), Some("edit" | "delete" | "move")) {
        return true;
    }
    let tokens = name_tokens(name);
    if tokens.iter().any(|token| {
        matches!(
            token.as_str(),
            "edit"
                | "write"
                | "create"
                | "delete"
                | "remove"
                | "move"
                | "rename"
                | "patch"
                | "insert"
                | "update"
                | "append"
                | "replace"
                | "overwrite"
                | "save"
                | "mkdir"
                | "apply"
                | "upload"
                | "commit"
                | "push"
                | "merge"
                | "rebase"
                | "checkout"
                | "send"
                | "post"
                | "publish"
                | "set"
                | "add"
        )
    }) {
        return true;
    }
    // A shell command that writes is an intervening write even though the
    // tool name says nothing. Plain test/build/check commands are not:
    // repeating one with the same result is exactly the loop to catch.
    if let Some(command) = command_text(input) {
        let command = format!(" {} ", command.to_ascii_lowercase());
        const WRITES: &[&str] = &[
            " >",
            ">>",
            " sed -i",
            " tee ",
            " mv ",
            " cp ",
            " rm ",
            " mkdir ",
            " touch ",
            " chmod ",
            " ln ",
            " dd ",
            " git commit",
            " git push",
            " git checkout",
            " git switch",
            " git apply",
            " git merge",
            " git rebase",
            " git add",
            " git stash",
            " apply_patch",
            " cargo fmt",
            " prettier --write",
            " eslint --fix",
            " ruff format",
            " gofmt -w",
            " install ",
            " npm install",
            " cargo add",
            " pip install",
        ];
        if WRITES.iter().any(|marker| command.contains(marker)) {
            return true;
        }
    }
    false
}

/// Deterministic FNV-1a, so fingerprints compare equal across calls.
struct Fingerprint(u64);

impl Fingerprint {
    fn new() -> Self {
        Self(0xcbf2_9ce4_8422_2325)
    }

    fn bytes(&mut self, bytes: &[u8]) {
        for byte in bytes {
            self.0 ^= u64::from(*byte);
            self.0 = self.0.wrapping_mul(0x0000_0100_0000_01b3);
        }
    }

    fn text(&mut self, text: &str) {
        self.bytes(&(text.len() as u64).to_le_bytes());
        // Very long strings (file contents, command output) are sampled at
        // both ends with their length: enough to tell results apart without
        // hashing megabytes on every completion.
        const SAMPLE: usize = 32 * 1024;
        if text.len() > SAMPLE {
            self.bytes(&text.as_bytes()[..SAMPLE]);
            self.bytes(&text.as_bytes()[text.len() - 4096..]);
        } else {
            self.bytes(text.as_bytes());
        }
    }

    fn value(&mut self, value: &Value, depth: usize) {
        if depth > 32 {
            self.bytes(b"deep");
            return;
        }
        match value {
            Value::Null => self.bytes(b"null"),
            Value::Bool(flag) => self.bytes(if *flag { b"true" } else { b"false" }),
            Value::Number(number) => {
                self.bytes(b"number");
                self.text(&number.to_string());
            }
            Value::String(text) => {
                self.bytes(b"string");
                self.text(text);
            }
            Value::Array(items) => {
                self.bytes(b"array");
                self.bytes(&(items.len() as u64).to_le_bytes());
                for item in items {
                    self.value(item, depth + 1);
                }
            }
            Value::Object(map) => {
                self.bytes(b"object");
                let mut keys: Vec<&String> = map.keys().filter(|key| !volatile_key(key)).collect();
                keys.sort();
                self.bytes(&(keys.len() as u64).to_le_bytes());
                for key in keys {
                    self.text(key);
                    self.value(&map[key], depth + 1);
                }
            }
        }
    }
}

/// Keys whose value changes without bringing new information. A result that
/// differs only in timing or a request id is the same result.
fn volatile_key(key: &str) -> bool {
    matches!(key, "duration_ms" | "elapsed_ms" | "elapsed" | "timestamp" | "started_at" | "completed_at" | "request_id" | "trace_id")
}

fn call_fingerprint(name: &str, input: &Value) -> u64 {
    let mut fingerprint = Fingerprint::new();
    fingerprint.text(name);
    // The annotation an agent writes for the reader is not part of the call:
    // the same command with a reworded description is the same call. The
    // daemon's own markers are not part of it either.
    if let Value::Object(map) = input {
        let mut stripped = map.clone();
        for key in ["description", "koko_tool_kind", "options", "permission"] {
            stripped.remove(key);
        }
        fingerprint.value(&Value::Object(stripped), 0);
    } else {
        fingerprint.value(input, 0);
    }
    fingerprint.0
}

fn result_fingerprint(output: &Value, is_error: bool) -> u64 {
    let mut fingerprint = Fingerprint::new();
    fingerprint.bytes(if is_error { b"error" } else { b"ok" });
    fingerprint.value(output, 0);
    fingerprint.0
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// Feed one completed root call; ids are unique per call, as drivers mint.
    fn call(guard: &mut ToolLoopGuard, seq: usize, name: &str, input: Value, output: Value) -> Option<LoopReport> {
        let id = format!("call-{seq}");
        guard.started(&ToolCall { id: id.clone(), name: name.into(), input, parent_id: None });
        guard.completed(&id, &output, false)
    }

    fn read(guard: &mut ToolLoopGuard, seq: usize, path: &str) -> Option<LoopReport> {
        call(guard, seq, "Read", json!({ "file_path": path }), json!("same contents"))
    }

    #[test]
    fn consecutive_identical_calls_trip_at_the_threshold_and_name_the_call() {
        let mut guard = ToolLoopGuard::default();
        for seq in 0..CONSECUTIVE_LIMIT - 1 {
            assert!(read(&mut guard, seq, "src/main.rs").is_none(), "call {seq} is below the threshold");
        }
        let report = read(&mut guard, CONSECUTIVE_LIMIT - 1, "src/main.rs").expect("the threshold call trips");
        assert_eq!(report.period, 1);
        assert_eq!(report.names, ["Read"]);
        assert!(report.explanation().contains("called Read 5 times in a row"), "{}", report.explanation());
        assert!(report.explanation().contains("Send a message to continue"));
        // Latched: further repeats do not report again.
        assert!(read(&mut guard, 99, "src/main.rs").is_none());
    }

    #[test]
    fn alternating_pair_with_stable_results_trips() {
        let mut guard = ToolLoopGuard::default();
        let mut report = None;
        for seq in 0..6 {
            report = if seq % 2 == 0 {
                read(&mut guard, seq, "a.rs")
            } else {
                call(&mut guard, seq, "Grep", json!({ "pattern": "todo" }), json!("no matches"))
            };
            if seq < 5 {
                assert!(report.is_none(), "call {seq} is below the cycle threshold");
            }
        }
        let report = report.expect("three alternating cycles trip");
        assert_eq!(report.period, 2);
        assert_eq!(report.names, ["Read", "Grep"]);
        assert!(report.explanation().contains("Read and Grep"), "{}", report.explanation());
    }

    #[test]
    fn small_rotations_with_stable_results_trip() {
        for period in 3..=4 {
            let mut guard = ToolLoopGuard::default();
            let paths = ["a.rs", "b.rs", "c.rs", "d.rs"];
            let mut report = None;
            for seq in 0..period * CYCLE_LIMIT {
                report = read(&mut guard, seq, paths[seq % period]);
                if seq + 1 < period * CYCLE_LIMIT {
                    assert!(report.is_none(), "period {period} call {seq} is below the threshold");
                }
            }
            let report = report.unwrap_or_else(|| panic!("period {period} rotation trips"));
            assert_eq!(report.period, period);
            assert_eq!(report.cycles, CYCLE_LIMIT);
        }
    }

    #[test]
    fn changing_results_never_trip() {
        let mut guard = ToolLoopGuard::default();
        for seq in 0..12 {
            let report =
                call(&mut guard, seq, "Bash", json!({ "command": "gh run view 42 --json status" }), json!(format!("status update {seq}")));
            assert!(report.is_none(), "a changing result is new information");
        }
        // Timing-only differences are not new information.
        let mut guard = ToolLoopGuard::default();
        let mut report = None;
        for seq in 0..CONSECUTIVE_LIMIT {
            report = call(
                &mut guard,
                seq,
                "Bash",
                json!({ "command": "cargo test" }),
                json!({ "output": "1 failed", "duration_ms": 1000 + seq }),
            );
        }
        assert!(report.is_some(), "the same failure with a different duration is the same result");
    }

    #[test]
    fn new_inputs_never_trip() {
        let mut guard = ToolLoopGuard::default();
        for seq in 0..12 {
            assert!(read(&mut guard, seq, &format!("src/file-{seq}.rs")).is_none());
        }
        // A reworded description does not make the same command a new call.
        let mut guard = ToolLoopGuard::default();
        let mut report = None;
        for seq in 0..CONSECUTIVE_LIMIT {
            report = call(
                &mut guard,
                seq,
                "Bash",
                json!({ "command": "cargo test", "description": format!("attempt {seq}") }),
                json!("1 failed"),
            );
        }
        assert!(report.is_some());
    }

    #[test]
    fn intervening_writes_reset_the_history() {
        let mut guard = ToolLoopGuard::default();
        for seq in 0..8 {
            assert!(read(&mut guard, seq * 2, "a.rs").is_none());
            let report = call(
                &mut guard,
                seq * 2 + 1,
                "Edit",
                json!({ "file_path": "a.rs", "old_string": format!("v{seq}"), "new_string": format!("v{}", seq + 1) }),
                json!("edited"),
            );
            assert!(report.is_none(), "re-reading after a write is legitimate");
        }
        // A shell write counts as an intervening write too.
        let mut guard = ToolLoopGuard::default();
        for seq in 0..8 {
            assert!(read(&mut guard, seq * 2, "a.rs").is_none());
            let report = call(&mut guard, seq * 2 + 1, "Bash", json!({ "command": format!("printf 'v{seq}' > a.rs") }), json!(""));
            assert!(report.is_none());
        }
    }

    #[test]
    fn the_same_write_repeated_back_to_back_still_trips() {
        let mut guard = ToolLoopGuard::default();
        let mut report = None;
        for seq in 0..CONSECUTIVE_LIMIT {
            report = call(
                &mut guard,
                seq,
                "Edit",
                json!({ "file_path": "a.rs", "old_string": "x", "new_string": "y" }),
                json!("old_string not found"),
            );
        }
        let report = report.expect("repeating the same failing edit is a loop");
        assert_eq!(report.names, ["Edit"]);
    }

    #[test]
    fn polling_is_exempt_but_does_not_mask_a_loop() {
        let mut guard = ToolLoopGuard::default();
        for seq in 0..12 {
            let report = call(&mut guard, seq, "TaskOutput", json!({ "task_id": "build" }), json!("still running"));
            assert!(report.is_none(), "polling a background task is its job");
        }
        for seq in 0..12 {
            let report = call(&mut guard, 100 + seq, "Bash", json!({ "command": "sleep 30" }), json!(""));
            assert!(report.is_none(), "sleeping is waiting, not looping");
        }
        for seq in 0..12 {
            let report = call(&mut guard, 200 + seq, "Bash", json!({ "command": "gh pr checks 42" }), json!("pending"));
            assert!(report.is_none(), "checking CI is polling, not looping");
        }
        // Reads interleaved with polls still accumulate into a loop.
        let mut guard = ToolLoopGuard::default();
        let mut report = None;
        for seq in 0..CONSECUTIVE_LIMIT {
            assert!(call(&mut guard, seq * 2, "wait_for_ci", json!({ "run": 42 }), json!("pending")).is_none());
            report = read(&mut guard, seq * 2 + 1, "a.rs");
        }
        assert!(report.is_some(), "polling between repeats does not hide the loop");
    }

    #[test]
    fn progress_tracking_does_not_mask_a_loop() {
        let mut guard = ToolLoopGuard::default();
        let mut report = None;
        for seq in 0..CONSECUTIVE_LIMIT {
            let tracking = call(
                &mut guard,
                seq * 2,
                "TodoWrite",
                json!({ "todos": [{ "content": "investigate", "status": format!("step {seq}") }] }),
                json!("ok"),
            );
            assert!(tracking.is_none());
            report = read(&mut guard, seq * 2 + 1, "a.rs");
        }
        assert!(report.is_some(), "updating a todo list between repeats is not progress on the work");
    }

    #[test]
    fn subagent_calls_and_unmatched_completions_are_not_watched() {
        let mut guard = ToolLoopGuard::default();
        for seq in 0..12 {
            let id = format!("child-{seq}");
            guard.started(&ToolCall {
                id: id.clone(),
                name: "Read".into(),
                input: json!({ "file_path": "a.rs" }),
                parent_id: Some("parent".into()),
            });
            assert!(guard.completed(&id, &json!("same"), false).is_none());
            assert!(guard.completed(&format!("unknown-{seq}"), &json!("same"), false).is_none());
        }
    }

    #[test]
    fn a_fresh_guard_starts_counting_over() {
        // The guard lives on the active turn, so a new user turn is a fresh
        // guard: repeats from the stopped turn never carry over.
        let mut guard = ToolLoopGuard::default();
        for seq in 0..CONSECUTIVE_LIMIT - 1 {
            assert!(read(&mut guard, seq, "a.rs").is_none());
        }
        let mut next_turn = ToolLoopGuard::default();
        for seq in 0..CONSECUTIVE_LIMIT - 1 {
            assert!(read(&mut next_turn, seq, "a.rs").is_none());
        }
    }
}
