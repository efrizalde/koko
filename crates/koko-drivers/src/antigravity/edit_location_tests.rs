use super::*;

// Every expected patch is what T3 Code's own `antigravityEditPatch` (AntigravityEditLocation.ts, with
// jsdiff 8.0.3 and effect 4.1.6) returns for the same input, run in node 26.

const PATH: &str = "/w/app.ts";

fn file() -> String {
    (1..=20).map(|i| format!("line {i}\n")).collect()
}

fn patch(raw_input: Value, locations: Option<Value>, text: Option<String>) -> EditPatch {
    let read = move |_: &str| text.clone();
    edit_patch(PATH, &raw_input, locations.as_ref(), Some(&read))
}

fn unread(raw_input: Value) -> EditPatch {
    edit_patch(PATH, &raw_input, None, None)
}

fn text(patch: &str) -> EditPatch {
    EditPatch::Text(format!("--- {PATH}\n+++ {PATH}\n{patch}"))
}

#[test]
fn a_located_edit_gets_its_real_lines() {
    let file = file();
    assert_eq!(
        patch(json!({ "TargetContent": "line 10", "ReplacementContent": "line TEN" }), None, Some(file.clone())),
        text("@@ -10,1 +10,1 @@\n-line 10\n+line TEN\n")
    );
    // Chunks are placed in file order, and a later one's new lines move by what the earlier one added.
    let chunks = json!({ "ReplacementChunks": [
        { "TargetContent": "line 15\nline 16\n", "ReplacementContent": "line 15\n" },
        { "target_content": "line 3\nline 4\nline 5", "replacement_content": "line 3\nline FOUR\nextra\nline 5" },
    ] });
    assert_eq!(
        patch(chunks, None, Some(file.clone())),
        text("@@ -3,3 +3,4 @@\n line 3\n-line 4\n+line FOUR\n+extra\n line 5\n@@ -15,2 +16,1 @@\n line 15\n-line 16\n")
    );
    // CRLF on either side numbers the same lines, without carriage returns.
    assert_eq!(
        patch(json!({ "TargetContent": "line 10\r\n", "ReplacementContent": "line TEN\r\n" }), None, Some(file.replace('\n', "\r\n"))),
        text("@@ -10,1 +10,1 @@\n-line 10\n+line TEN\n")
    );
    // A whole-line delete, and the announced line starting the search past an earlier match.
    assert_eq!(
        patch(json!({ "TargetContent": "line 20\n", "ReplacementContent": "" }), None, Some(file.clone())),
        text("@@ -20,1 +19,0 @@\n-line 20\n")
    );
    let twice = file.replace("line 7\n", "line 12\n");
    assert_eq!(
        patch(json!({ "TargetContent": "line 12", "ReplacementContent": "x" }), Some(json!([{ "path": PATH, "line": 10 }])), Some(twice)),
        text("@@ -12,1 +12,1 @@\n-line 12\n+x\n")
    );
}

#[test]
fn an_ambiguous_missing_or_unread_snippet_stays_a_snippet() {
    let file = file();
    let snippet = |old: &str, new: &str| text(&format!("@@ -1,1 +1,1 @@ snippet, line unknown\n-{old}\n+{new}\n"));
    let twice = file.replace("line 7\n", "line 12\n");
    assert_eq!(patch(json!({ "TargetContent": "line 12", "ReplacementContent": "x" }), None, Some(twice)), snippet("line 12", "x"));
    assert_eq!(patch(json!({ "TargetContent": "nope", "ReplacementContent": "x" }), None, Some(file.clone())), snippet("nope", "x"));
    // A match inside a line is not a placement: a hunk replaces whole lines.
    assert_eq!(patch(json!({ "TargetContent": "ne 10", "ReplacementContent": "x" }), None, Some(file)), snippet("ne 10", "x"));
    // Once the edit ran, the file is not read.
    assert_eq!(unread(json!({ "TargetContent": "line 10", "ReplacementContent": "line TEN" })), snippet("line 10", "line TEN"));
    // Snippet hunks keep jsdiff's default four lines of context, each labeled.
    let EditPatch::Text(labeled) =
        unread(json!({ "TargetContent": "a\nb\nc\nd\ne\nf\ng\nh\ni\nj\nk", "ReplacementContent": "A\nb\nc\nd\ne\nf\ng\nh\ni\nj\nK" }))
    else {
        panic!("no patch")
    };
    assert_eq!(
        labeled,
        format!(
            "--- {PATH}\n+++ {PATH}\n@@ -1,5 +1,5 @@ snippet, line unknown\n-a\n+A\n b\n c\n d\n e\n@@ -7,5 +7,5 @@ snippet, line unknown\n g\n h\n i\n j\n-k\n+K\n"
        )
    );
    assert!(is_snippet_patch(&labeled));
    // agy 1.5.20's `edit_file` (`Target`/`Replacement`) is not a snippet edit: its diff stays as it came.
    assert_eq!(
        patch(json!({ "Path": PATH, "Target": "line 10", "Replacement": "x" }), None, Some(String::from("line 10\n"))),
        EditPatch::None
    );
}

#[test]
fn a_cut_or_uncertain_edit_is_omitted() {
    let file = file();
    // A placed chunk beside an unplaced one, and a change to the line break at the end.
    let mixed = json!({ "ReplacementChunks": [
        { "TargetContent": "line 10", "ReplacementContent": "a" }, { "TargetContent": "nope", "ReplacementContent": "b" }] });
    assert_eq!(patch(mixed, None, Some(file.clone())), EditPatch::Omitted);
    assert_eq!(patch(json!({ "TargetContent": "line 10", "ReplacementContent": "a\n" }), None, Some(file)), EditPatch::Omitted);
    // Past the text budget, or more changed lines than the diff budget.
    assert_eq!(unread(json!({ "TargetContent": "a".repeat(200_000), "ReplacementContent": "b".repeat(100_000) })), EditPatch::Omitted);
    let big: Vec<String> = (0..1200).map(|i| format!("o{i}")).collect();
    let (old, new) = (big.join("\n"), big.join("\n").replace('o', "n"));
    assert_eq!(unread(json!({ "TargetContent": old, "ReplacementContent": new })), EditPatch::Omitted);

    // Text T3 Code's tool payload bounds would cut (over 8 000 UTF-16 units) is omitted, whether it is
    // the snippet in the input or a whole file in the diff (`{format: "omitted"}` from T3 Code's
    // `sanitizeAntigravityToolPayload` and `withAntigravityEditPatches`, extracted and run in node).
    let long = "x".repeat(8_001);
    let mut call = CallState::default();
    let update = json!({ "sessionUpdate": "tool_call", "toolCallId": "c", "kind": "edit", "status": "pending",
        "rawInput": { "TargetContent": long, "ReplacementContent": "y" },
        "content": [{ "type": "diff", "path": PATH, "oldText": long, "newText": "y" }] });
    let omitted = json!([{ "type": "content", "content": { "type": "text", "text": "" }, "_meta": { "koko/unpreviewableDiff": true } }]);
    assert_eq!(call.apply(&update, &|_| None), Some(omitted.as_array().unwrap().clone()));
    let mut call = CallState::default();
    let whole = json!({ "sessionUpdate": "tool_call_update", "toolCallId": "c", "kind": "edit", "status": "completed",
        "rawInput": { "Path": PATH, "Target": "a", "Replacement": "b" },
        "content": [{ "type": "diff", "path": PATH, "oldText": format!("a\n{long}"), "newText": format!("b\n{long}") }] });
    assert_eq!(call.apply(&whole, &|_| None), Some(omitted.as_array().unwrap().clone()));
}

#[test]
fn a_file_outside_the_workspace_is_never_read() {
    let root = tempfile::tempdir().unwrap();
    let workspace = root.path().join("ws");
    std::fs::create_dir(&workspace).unwrap();
    std::fs::write(workspace.join("in.txt"), "inside\n").unwrap();
    std::fs::write(root.path().join("out.txt"), "outside\n").unwrap();
    let inside = workspace.join("in.txt");
    assert_eq!(read_pre_edit_file(&workspace, inside.to_str().unwrap()).as_deref(), Some("inside\n"));
    assert_eq!(read_pre_edit_file(&workspace, "in.txt").as_deref(), Some("inside\n"));
    let outside = root.path().join("out.txt");
    assert_eq!(read_pre_edit_file(&workspace, outside.to_str().unwrap()), None);
    assert_eq!(read_pre_edit_file(&workspace, "../out.txt"), None);
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(&outside, workspace.join("link.txt")).unwrap();
        assert_eq!(read_pre_edit_file(&workspace, workspace.join("link.txt").to_str().unwrap()), None);
    }
    // Larger than 1 MiB: not read.
    std::fs::write(workspace.join("big.txt"), vec![b'a'; 1024 * 1024 + 1]).unwrap();
    assert_eq!(read_pre_edit_file(&workspace, "big.txt"), None);
}
