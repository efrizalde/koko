//! Say when a settled turn edited files outside the thread's folder.
//!
//! The edited-files card comes from a snapshot diff of the thread's own
//! folder, so a turn that only edited another worktree or folder looks like
//! it changed nothing. When the turn settles, its own tool records are read
//! back: paths the records name that resolve outside every folder the
//! thread owns become one quiet `OutsideEditsDetected` marker on the turn.
//! Nothing outside the folder is read to produce it (path metadata only,
//! to resolve symlinks), and shell writes are not tracked, so the count is
//! detected edits, never a completeness claim.

use super::*;
use koko_drivers::edit_paths::{edited_paths, edited_paths_from_completion, resolve_edit_path, resolve_folder};
use serde_json::Value;
use std::collections::HashSet;

/// Folders named on the marker; the file count is never capped.
const FOLDERS_NAMED: usize = 3;

impl Orchestrator {
    /// Record the outside-edits marker for a settled turn, when its tool
    /// records show edits the turn diff cannot. Best effort: a failure here
    /// never holds up the turn's checkpoint.
    pub(super) fn record_outside_edits(&self, thread: &Thread, turn_id: TurnId) {
        let edits = self.inner.store.turn_tool_events(thread.id, turn_id).map(|events| {
            let cwd = Path::new(&thread.cwd);
            let inside: Vec<PathBuf> = group_git::targets(thread).into_iter().map(|target| target.dir).collect();
            // A deselected member's checkout already gets its own row when it
            // changes (`OutsideRepoChanged`); naming it again here would say
            // the same thing twice.
            let reported: Vec<PathBuf> = thread
                .members
                .iter()
                .filter(|member| !member.included && !member.missing)
                .flat_map(|member| [group_git::member_dir(cwd, &member.path), PathBuf::from(&member.source_path)])
                .collect();
            outside_edits_from_events(cwd, &inside, &reported, &events)
        });
        match edits {
            Ok(Some(edits)) => {
                if let Err(error) = self.emit(thread.id, Some(turn_id), EventPayload::OutsideEditsDetected { edits }) {
                    tracing::warn!(thread_id = %thread.id, %turn_id, %error, "could not record outside edits");
                }
            }
            Ok(None) => {}
            Err(error) => {
                tracing::warn!(thread_id = %thread.id, %turn_id, %error, "could not read a turn's tool records for outside edits");
            }
        }
    }
}

/// The marker for one turn's tool records, or `None` when every detected
/// edit landed inside the thread's folders (or no edit was detected).
/// Only calls that finished without error count, and only those that
/// finished after any marker already written for the turn, so a resumed
/// segment reports its own edits and a repeated settle reports nothing.
fn outside_edits_from_events(cwd: &Path, inside: &[PathBuf], reported: &[PathBuf], events: &[ThreadEvent]) -> Option<OutsideEdits> {
    let marked_through = events
        .iter()
        .filter(|event| matches!(event.payload, EventPayload::OutsideEditsDetected { .. }))
        .map(|event| event.seq)
        .max()
        .unwrap_or(0);
    let mut started: Vec<&ToolCall> = Vec::new();
    let mut finished: HashMap<&str, (EventSeq, bool, &Value)> = HashMap::new();
    for event in events {
        match &event.payload {
            EventPayload::ToolCallStarted { call, .. } => started.push(call),
            EventPayload::ToolCallCompleted { tool_call_id, output, is_error, .. } => {
                finished.insert(tool_call_id, (event.seq, *is_error, output));
            }
            _ => {}
        }
    }
    let mut raw_paths: Vec<String> = Vec::new();
    for call in started {
        let Some((seq, is_error, output)) = finished.get(call.id.as_str()) else { continue };
        if *is_error || *seq <= marked_through {
            continue;
        }
        raw_paths.extend(edited_paths(call));
        raw_paths.extend(edited_paths_from_completion(&call.name, output));
    }
    classify(cwd, inside, reported, &raw_paths)
}

/// Count the distinct reported paths whose real location is outside every
/// folder the thread owns and outside every already-reported folder.
/// In-folder paths never count, so the marker cannot double-count files
/// the turn diff already shows.
fn classify(cwd: &Path, inside: &[PathBuf], reported: &[PathBuf], raw_paths: &[String]) -> Option<OutsideEdits> {
    let inside: Vec<PathBuf> = inside.iter().map(|folder| resolve_folder(folder)).collect();
    let reported: Vec<PathBuf> = reported.iter().map(|folder| resolve_folder(folder)).collect();
    let mut seen: HashSet<PathBuf> = HashSet::new();
    let mut files = 0u32;
    let mut folders: Vec<String> = Vec::new();
    let mut more_folders = false;
    for raw in raw_paths {
        let Some(path) = resolve_edit_path(cwd, raw) else { continue };
        if reported.iter().any(|folder| path.starts_with(folder)) {
            continue;
        }
        if inside.iter().any(|folder| path.starts_with(folder)) {
            continue;
        }
        if !seen.insert(path.clone()) {
            continue;
        }
        files += 1;
        let folder = path.parent().map_or_else(|| path.clone(), Path::to_path_buf).to_string_lossy().into_owned();
        if !folders.contains(&folder) {
            if folders.len() < FOLDERS_NAMED {
                folders.push(folder);
            } else {
                more_folders = true;
            }
        }
    }
    (files > 0).then_some(OutsideEdits { files, folders, more_folders })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// A scratch folder removed when the test ends (the daemon crate has
    /// no tempfile dev-dependency).
    struct TempDir {
        path: PathBuf,
    }

    impl TempDir {
        fn new() -> Self {
            let path = std::env::temp_dir().join(format!("koko-outside-edits-{}", Uuid::now_v7()));
            std::fs::create_dir_all(&path).unwrap();
            Self { path }
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.path);
        }
    }

    fn event(seq: EventSeq, payload: EventPayload) -> ThreadEvent {
        ThreadEvent { seq, thread_id: ThreadId::nil(), turn_id: Some(TurnId::nil()), at: Utc::now(), payload }
    }

    fn edit(seq: EventSeq, id: &str, path: &str, is_error: bool) -> [ThreadEvent; 2] {
        [
            event(
                seq,
                EventPayload::ToolCallStarted {
                    call: ToolCall { id: id.into(), name: "Edit".into(), input: json!({ "file_path": path }), parent_id: None },
                    origin: Default::default(),
                },
            ),
            event(
                seq + 1,
                EventPayload::ToolCallCompleted {
                    tool_call_id: id.into(),
                    output: json!("ok"),
                    output_omitted: false,
                    stream_recoverable: false,
                    is_error,
                    result_unknown: false,
                },
            ),
        ]
    }

    #[test]
    fn outside_only_in_folder_only_and_mixed_turns() {
        let dir = TempDir::new();
        let cwd = dir.path.join("repo");
        let other = dir.path.join("other");
        std::fs::create_dir_all(cwd.join("src")).unwrap();
        std::fs::create_dir_all(other.join("src")).unwrap();
        let inside = [cwd.clone()];
        let run = |events: &[ThreadEvent]| outside_edits_from_events(&cwd, &inside, &[], events);

        // Edits only outside: the marker names the folder.
        let events = edit(1, "a", other.join("src/a.rs").to_str().unwrap(), false);
        let marker = run(&events).expect("outside edits are marked");
        assert_eq!(marker.files, 1);
        assert_eq!(marker.folders, [resolve_folder(&other.join("src")).to_string_lossy().into_owned()]);
        assert!(!marker.more_folders);

        // No edits, and in-folder edits (relative or absolute), mark nothing.
        assert_eq!(run(&[]), None);
        let mut events = edit(1, "a", "src/a.rs", false).to_vec();
        events.extend(edit(3, "b", cwd.join("src/b.rs").to_str().unwrap(), false));
        assert_eq!(run(&events), None);

        // Both: only the outside paths count, once each however reported.
        let mut events = edit(1, "a", "src/a.rs", false).to_vec();
        events.extend(edit(3, "b", other.join("src/b.rs").to_str().unwrap(), false));
        events.extend(edit(5, "c", "../other/src/b.rs", false));
        events.extend(edit(7, "d", other.join("src/c.rs").to_str().unwrap(), false));
        let marker = run(&events).expect("mixed turn is marked");
        assert_eq!(marker.files, 2, "the in-folder file and the repeat do not count");
    }

    #[test]
    fn failed_unfinished_and_already_marked_calls_do_not_count() {
        let dir = TempDir::new();
        let cwd = dir.path.join("repo");
        let other = dir.path.join("other");
        std::fs::create_dir_all(&cwd).unwrap();
        std::fs::create_dir_all(&other).unwrap();
        let inside = [cwd.clone()];
        let outside = other.join("a.rs");
        let outside = outside.to_str().unwrap();

        // A failed edit changed nothing the marker can claim.
        assert_eq!(outside_edits_from_events(&cwd, &inside, &[], &edit(1, "a", outside, true)), None);
        // A call that never finished is not evidence either.
        let [started, _] = edit(1, "a", outside, false);
        assert_eq!(outside_edits_from_events(&cwd, &inside, &[], &[started]), None);

        // After a marker, only later edits are reported again.
        let mut events = edit(1, "a", outside, false).to_vec();
        events
            .push(event(3, EventPayload::OutsideEditsDetected { edits: OutsideEdits { files: 1, folders: vec![], more_folders: false } }));
        assert_eq!(outside_edits_from_events(&cwd, &inside, &[], &events), None, "a repeated settle says nothing twice");
        events.extend(edit(4, "b", other.join("b.rs").to_str().unwrap(), false));
        assert_eq!(outside_edits_from_events(&cwd, &inside, &[], &events).map(|m| m.files), Some(1));
    }

    #[test]
    fn renames_and_completion_diffs_classify_by_real_location() {
        let dir = TempDir::new();
        let cwd = dir.path.join("repo");
        let other = dir.path.join("other");
        std::fs::create_dir_all(&cwd).unwrap();
        std::fs::create_dir_all(&other).unwrap();
        let inside = [cwd.clone()];

        // A rename out of the folder: the destination is the outside edit.
        let events = [
            event(
                1,
                EventPayload::ToolCallStarted {
                    call: ToolCall {
                        id: "a".into(),
                        name: "apply_patch".into(),
                        input: json!({ "changes": [
                            { "path": "src/a.rs", "kind": { "type": "update", "move_path": other.join("a.rs").to_str().unwrap() } },
                        ] }),
                        parent_id: None,
                    },
                    origin: Default::default(),
                },
            ),
            event(
                2,
                EventPayload::ToolCallCompleted {
                    tool_call_id: "a".into(),
                    output: json!("ok"),
                    output_omitted: false,
                    stream_recoverable: false,
                    is_error: false,
                    result_unknown: false,
                },
            ),
        ];
        assert_eq!(outside_edits_from_events(&cwd, &inside, &[], &events).map(|m| m.files), Some(1));

        // Paths only reported at completion (Cursor ACP diffs) count too.
        let events = [
            event(
                1,
                EventPayload::ToolCallStarted {
                    call: ToolCall { id: "a".into(), name: "edit".into(), input: json!({ "title": "Edit" }), parent_id: None },
                    origin: Default::default(),
                },
            ),
            event(
                2,
                EventPayload::ToolCallCompleted {
                    tool_call_id: "a".into(),
                    output: json!({ "diffs": [{ "path": other.join("b.rs").to_str().unwrap() }] }),
                    output_omitted: false,
                    stream_recoverable: false,
                    is_error: false,
                    result_unknown: false,
                },
            ),
        ];
        assert_eq!(outside_edits_from_events(&cwd, &inside, &[], &events).map(|m| m.files), Some(1));
    }

    #[test]
    fn already_reported_folders_and_folder_cap() {
        let dir = TempDir::new();
        let cwd = dir.path.join("repo");
        std::fs::create_dir_all(&cwd).unwrap();
        let inside = [cwd.clone()];
        let reported = [dir.path.join("left-out")];
        let mut events = edit(1, "a", dir.path.join("left-out/a.rs").to_str().unwrap(), false).to_vec();
        assert_eq!(outside_edits_from_events(&cwd, &inside, &reported, &events), None);

        // Many folders: three are named, the count stays whole.
        for i in 0..5 {
            events.extend(edit(10 + i * 2, &format!("f{i}"), dir.path.join(format!("elsewhere-{i}/a.rs")).to_str().unwrap(), false));
        }
        let marker = outside_edits_from_events(&cwd, &inside, &reported, &events).expect("marked");
        assert_eq!(marker.files, 5);
        assert_eq!(marker.folders.len(), FOLDERS_NAMED);
        assert!(marker.more_folders);
    }
}
