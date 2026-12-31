use std::path::PathBuf;

use koko_protocol::{ContentPart, EventOrigin, EventPayload, SystemRowKind, ToolCall, UserMessage};
use serde_json::{Value, json};
use uuid::Uuid;

use super::*;

struct Fixture {
    memory: ProjectMemory,
    folder: PathBuf,
    project: ProjectId,
    thread: ThreadId,
    now: DateTime<Utc>,
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.folder);
    }
}

fn prompt(text: &str) -> EventPayload {
    message(ContentPart::Text { text: text.into() })
}

fn message(part: ContentPart) -> EventPayload {
    let message = UserMessage { parts: vec![part] };
    EventPayload::TurnStarted { message_id: Uuid::now_v7(), message, interaction_mode: Default::default() }
}

fn answer(text: &str) -> EventPayload {
    EventPayload::AssistantMessageCompleted { message_id: Uuid::now_v7(), origin: EventOrigin::Root, text: text.into(), thinking: None }
}

fn call(name: &str, input: Value, output: Value, is_error: bool) -> [EventPayload; 2] {
    let id = Uuid::now_v7().to_string();
    let call = ToolCall { id: id.clone(), name: name.into(), input, parent_id: None };
    [
        EventPayload::ToolCallStarted { call, origin: EventOrigin::Root },
        EventPayload::ToolCallCompleted {
            tool_call_id: id,
            output,
            output_omitted: false,
            stream_recoverable: false,
            is_error,
            result_unknown: false,
        },
    ]
}

fn bash(command: &str, output: &str, is_error: bool) -> [EventPayload; 2] {
    call("Bash", json!({ "command": command }), json!(output), is_error)
}

fn edit(path: &str) -> [EventPayload; 2] {
    call("Edit", json!({ "file_path": path, "old_string": "a", "new_string": "b" }), json!("ok"), false)
}

fn text_of(reply: &Value) -> String {
    reply["_koko_content"][0]["text"].as_str().unwrap().to_owned()
}

impl Fixture {
    fn new() -> Self {
        let folder = std::env::temp_dir().join(format!("koko-project-memory-{}", Uuid::now_v7()));
        Self { memory: ProjectMemory::open(&folder), folder, project: ProjectId::now_v7(), thread: ThreadId::now_v7(), now: Utc::now() }
    }

    fn turn(&self) -> FinishedTurn {
        FinishedTurn {
            project_id: self.project,
            thread_id: self.thread,
            turn_id: TurnId::now_v7(),
            root: "/code/shop".into(),
            from_user: true,
            completed: true,
        }
    }

    fn learn(&self, turn: &FinishedTurn, payloads: Vec<EventPayload>) -> usize {
        let events: Vec<_> = payloads
            .into_iter()
            .enumerate()
            .map(|(seq, payload)| ThreadEvent {
                seq: seq as _,
                thread_id: turn.thread_id,
                turn_id: Some(turn.turn_id),
                at: self.now,
                payload,
            })
            .collect();
        self.memory.learn(turn, &events, self.now).unwrap()
    }

    fn say(&self, text: &str) -> usize {
        self.learn(&self.turn(), vec![prompt(text), answer("Done.")])
    }

    fn list(&self) -> Vec<(ProjectMemoryKind, String)> {
        let entries = self.memory.list(self.project).unwrap();
        entries.into_iter().map(|entry| (entry.project.unwrap().kind, entry.title)).collect()
    }

    fn tool(&self, arguments: Value) -> Result<String> {
        let reply = self.memory.execute_tool(self.project, self.thread, true, arguments)?;
        Ok(text_of(&reply))
    }
}

fn fixed_command() -> Vec<EventPayload> {
    let mut turn = vec![prompt("Make the checkout tests pass")];
    turn.extend(bash("pnpm test checkout", "Error: connect ECONNREFUSED 127.0.0.1:5433", true));
    turn.extend(edit("/code/shop/docker-compose.yml"));
    turn.extend(bash("pnpm test checkout 2>&1 | tail -20", "12 passed", false));
    turn.push(answer("The test database now listens on port 5433."));
    turn
}

#[test]
fn nothing_is_written_until_there_is_something_to_learn() {
    let fixture = Fixture::new();
    assert_eq!(fixture.memory.pack(fixture.project).unwrap(), "");
    assert!(fixture.memory.list(fixture.project).unwrap().is_empty());
    assert!(fixture.memory.counts().unwrap().is_empty());
    fixture.memory.forget_thread(fixture.thread).unwrap();
    fixture.memory.clear(fixture.project).unwrap();
    assert!(!fixture.folder.exists());
}

#[test]
fn a_failed_command_that_later_passes_is_remembered_with_its_fix() {
    let fixture = Fixture::new();
    assert!(fixture.learn(&fixture.turn(), fixed_command()) >= 2);
    let entries = fixture.memory.list(fixture.project).unwrap();
    let fix = entries.iter().find(|entry| entry.project.as_ref().unwrap().kind == ProjectMemoryKind::Fix).unwrap();
    assert!(fix.title.starts_with("pnpm test checkout: "), "{}", fix.title);
    let body = fixture.memory.read(fixture.project, &fix.name).unwrap().body;
    assert!(body.contains("ECONNREFUSED") && body.contains("port 5433") && body.contains("files: docker-compose.yml"), "{body}");
    assert_eq!(fix.project.as_ref().unwrap().thread_id, Some(fixture.thread));
}

#[test]
fn a_fix_is_found_when_the_command_fails_one_turn_and_passes_the_next() {
    let fixture = Fixture::new();
    let (first, second): (Vec<_>, Vec<_>) = {
        let mut all = fixed_command();
        let second = all.split_off(3);
        (all, second)
    };
    fixture.learn(&fixture.turn(), first);
    assert!(!fixture.list().iter().any(|(kind, _)| *kind == ProjectMemoryKind::Fix));
    fixture.learn(&fixture.turn(), [vec![prompt("Try again with the right port")], second].concat());
    assert!(fixture.list().iter().any(|(kind, _)| *kind == ProjectMemoryKind::Fix), "{:?}", fixture.list());
}

#[test]
fn every_harness_teaches_the_same_fix() {
    // Codex wraps commands in a shell and reports an exit code; its edits are `file_change` items.
    let fixture = Fixture::new();
    let shell = |command: &str, output: &str, code: i64| {
        let output = json!({ "content": output, "exit_code": code, "status": if code == 0 { "completed" } else { "failed" } });
        call("shell", json!({ "command": format!("/bin/bash -lc '{command}'") }), output, code != 0)
    };
    let mut turn = vec![prompt("Make the checkout tests pass")];
    turn.extend(shell("pnpm test checkout", "Error: connect ECONNREFUSED", 1));
    turn.extend(edit("docker-compose.yml"));
    turn.extend(shell("pnpm test checkout", "12 passed", 0));
    turn.push(answer("The port was wrong."));
    fixture.learn(&fixture.turn(), turn);
    let (_, title) = fixture.list().into_iter().find(|(kind, _)| *kind == ProjectMemoryKind::Fix).unwrap();
    assert!(title.starts_with("pnpm test checkout: "), "{title}");
}

#[test]
fn a_command_the_user_declined_or_that_still_runs_is_no_failure() {
    let fixture = Fixture::new();
    let mut turn = vec![prompt("Ship it")];
    turn.extend(bash("npm publish", "The user doesn't want to proceed with this tool use. Error: rejected", true));
    turn.extend(call("shell", json!({"command": "npm publish"}), json!({"content": "", "exit_code": null, "status": "declined"}), true));
    turn.extend(call("Bash", json!({"command": "npm start", "run_in_background": true}), json!("Error: started"), true));
    turn.extend(edit("/code/shop/package.json"));
    turn.extend(bash("npm publish", "+ shop@1.0.1", false));
    turn.extend(bash("npm start", "ready", false));
    turn.push(answer("Published."));
    fixture.learn(&fixture.turn(), turn);
    assert!(!fixture.list().iter().any(|(kind, _)| *kind == ProjectMemoryKind::Fix), "{:?}", fixture.list());
}

#[test]
fn a_correction_in_indonesian_or_english_is_kept_word_for_word() {
    let fixture = Fixture::new();
    fixture.say("jangan pernah pakai npm di repo ini, selalu pakai pnpm");
    fixture.say("never round before tax");
    let rules: Vec<_> = fixture.list().into_iter().filter(|(kind, _)| *kind == ProjectMemoryKind::Preference).collect();
    assert_eq!(rules.len(), 2, "{rules:?}");
    let pack = fixture.memory.pack(fixture.project).unwrap();
    assert!(pack.contains("never round before tax") && pack.contains("pnpm"), "{pack}");
    assert!(pack.len() <= PACK_MAX_BYTES);
}

#[test]
fn everyday_messages_are_not_kept_as_rules() {
    let fixture = Fixture::new();
    for text in ["thanks, never mind", "always the same error", "don't change the color, only the size", "jangan yang itu"] {
        fixture.say(text);
    }
    assert!(fixture.memory.list(fixture.project).unwrap().is_empty());
}

#[test]
fn a_changed_decision_replaces_the_old_one_and_keeps_it_as_history() {
    let fixture = Fixture::new();
    fixture.say("We decided to use Redis for the cart cache.");
    fixture.say("We decided to use Valkey instead of Redis for the cart cache.");
    let entries = fixture.memory.list(fixture.project).unwrap();
    let decisions: Vec<_> = entries.iter().filter(|entry| entry.project.as_ref().unwrap().kind == ProjectMemoryKind::Decision).collect();
    assert_eq!(decisions.len(), 1, "{decisions:?}");
    assert!(decisions[0].title.contains("Valkey"));
    assert_eq!(decisions[0].project.as_ref().unwrap().replaces, 1);
    // Deleting it takes the outdated version along instead of bringing it back.
    fixture.memory.delete(fixture.project, &decisions[0].name, None, false).unwrap();
    assert!(!fixture.list().iter().any(|(kind, _)| *kind == ProjectMemoryKind::Decision));
}

#[test]
fn a_deleted_memory_does_not_come_back_with_the_next_turn() {
    let fixture = Fixture::new();
    fixture.say("never round before tax");
    let name = fixture.memory.list(fixture.project).unwrap()[0].name.clone();
    fixture.memory.delete(fixture.project, &name, None, false).unwrap();
    fixture.say("Now show me the totals page");
    assert!(!fixture.list().iter().any(|(_, title)| title.contains("round")), "{:?}", fixture.list());
    assert_eq!(fixture.memory.read(fixture.project, &name).unwrap_err(), gone(&name));
}

#[test]
fn deleted_text_is_gone_from_the_file() {
    let fixture = Fixture::new();
    fixture.say("never mention Project Bluefin in a commit message");
    let name = fixture.memory.list(fixture.project).unwrap()[0].name.clone();
    fixture.memory.delete(fixture.project, &name, None, false).unwrap();
    for file in std::fs::read_dir(fixture.folder.join("memory")).unwrap() {
        let bytes = std::fs::read(file.unwrap().path()).unwrap();
        for word in ["Bluefin", "bluefin"] {
            assert!(!bytes.windows(word.len()).any(|window| window == word.as_bytes()));
        }
    }
}

#[test]
fn a_rewind_forgets_what_its_turns_taught() {
    let fixture = Fixture::new();
    fixture.say("never round before tax");
    let turn = fixture.turn();
    fixture.learn(&turn, vec![prompt("always use tabs in this repo"), answer("Done.")]);
    assert_eq!(fixture.list().len(), 2, "{:?}", fixture.list());
    fixture.memory.forget_turns(fixture.project, fixture.thread, &[turn.turn_id]).unwrap();
    fixture.say("Now show me the totals page");
    let titles = fixture.list();
    assert!(
        titles.iter().any(|(_, title)| title.contains("round")) && !titles.iter().any(|(_, title)| title.contains("tabs")),
        "{titles:?}"
    );
}

#[test]
fn a_turn_that_ends_twice_is_learned_once() {
    let fixture = Fixture::new();
    let turn = fixture.turn();
    fixture.learn(&turn, fixed_command());
    let first = fixture.list();
    assert_eq!(fixture.learn(&turn, fixed_command()), 0);
    assert_eq!(fixture.list(), first);
}

#[test]
fn a_chat_another_agent_drives_teaches_fixes_only() {
    let fixture = Fixture::new();
    let turn = FinishedTurn { from_user: false, ..fixture.turn() };
    let mut events = fixed_command();
    events.insert(1, prompt("always use tabs in this repo"));
    fixture.learn(&turn, events);
    let kinds: Vec<_> = fixture.list().into_iter().map(|(kind, _)| kind).collect();
    assert_eq!(kinds, [ProjectMemoryKind::Fix]);
}

#[test]
fn a_message_koko_wrote_is_not_the_user_speaking() {
    let fixture = Fixture::new();
    let text = "always use tabs in this repo";
    let steps = capture::steps(
        &[ThreadEvent {
            seq: 1,
            thread_id: fixture.thread,
            turn_id: None,
            at: fixture.now,
            payload: EventPayload::TurnStarted {
                message_id: Uuid::now_v7(),
                message: UserMessage {
                    parts: vec![
                        ContentPart::SystemRow {
                            kind: SystemRowKind::Schedule,
                            text: "Nightly check".into(),
                            schedule_id: None,
                            context: None,
                        },
                        ContentPart::Text { text: text.into() },
                    ],
                },
                interaction_mode: Default::default(),
            },
        }],
        true,
        true,
        Path::new("/code/shop"),
    );
    assert!(steps.is_empty(), "{steps:?}");
}

#[test]
fn projects_do_not_see_each_other() {
    let fixture = Fixture::new();
    fixture.say("never round before tax");
    let other = ProjectId::now_v7();
    let name = fixture.memory.list(fixture.project).unwrap()[0].name.clone();
    assert_eq!(fixture.memory.pack(other).unwrap(), "");
    assert!(fixture.memory.read(other, &name).is_err());
    assert!(fixture.memory.delete(other, &name, None, true).is_err());
    assert!(fixture.memory.search(other, "round tax", 5).unwrap().is_empty());
    let reply = fixture.memory.execute_tool(other, fixture.thread, true, json!({"action": "search", "query": "round tax"})).unwrap();
    assert_eq!(text_of(&reply), "Nothing is saved for this project yet.");
    assert!(
        fixture.memory.execute_tool(other, fixture.thread, true, json!({"action": "read", "id": name.parse::<i64>().unwrap()})).is_err()
    );
    fixture.memory.clear(other).unwrap();
    assert_eq!(fixture.memory.counts().unwrap(), [(fixture.project, 1)]);
}

#[test]
fn an_agent_searches_reads_and_saves_with_one_tool() {
    let fixture = Fixture::new();
    let saved = fixture
        .tool(json!({"action": "save", "kind": "decision", "title": "Use Redis for the cart cache", "body": "Memcached lost carts."}));
    assert_eq!(saved.unwrap(), "Saved as #1.");
    assert_eq!(
        fixture
            .tool(json!({"action": "save", "kind": "decision", "title": "Use Redis for the cart cache", "body": "Memcached lost carts."}))
            .unwrap(),
        "Already saved as #1."
    );
    let replaced = fixture
        .tool(json!({"action": "save", "kind": "decision", "title": "Keep carts in Postgres", "body": "One store less.", "replaces": 1}))
        .unwrap();
    assert_eq!(replaced, "Saved as #2.\nIt replaces:\n#1 Use Redis for the cart cache");
    let found = fixture.tool(json!({"action": "search", "query": "where do we keep carts"})).unwrap();
    assert!(found.contains("Keep carts in Postgres"), "{found}");
    let read = fixture.tool(json!({"action": "read", "id": 2})).unwrap();
    assert!(read.contains("One store less.") && read.contains("Use Redis for the cart cache"), "{read}");
    assert!(fixture.tool(json!({"action": "read", "id": 9})).is_err());
    assert!(fixture.tool(json!({"action": "save", "kind": "fix", "title": "x", "replaces": 9})).is_err());
    assert_eq!(fixture.list().len(), 1);
}

#[test]
fn a_delegated_agent_reads_but_does_not_save_and_a_secret_is_refused() {
    let fixture = Fixture::new();
    let save = json!({"action": "save", "kind": "decision", "title": "Use Redis"});
    assert!(fixture.memory.execute_tool(fixture.project, fixture.thread, false, save).is_err());
    assert!(fixture.memory.execute_tool(fixture.project, fixture.thread, false, json!({"action": "search", "query": "redis"})).is_ok());
    let key = format!("ghp_{}", "a1B2c3D4".repeat(5));
    let error = fixture.tool(json!({"action": "save", "kind": "decision", "title": "Deploy key", "body": key})).unwrap_err();
    assert!(!format!("{error}").contains("a1B2"), "{error}");
    assert!(fixture.list().is_empty());
}

#[test]
fn a_secret_in_a_turn_never_reaches_the_file() {
    let fixture = Fixture::new();
    let key = format!("ghp_{}", "a1B2c3D4".repeat(5));
    let mut turn = vec![prompt(&format!("always deploy with GITHUB_TOKEN={key} set"))];
    turn.extend(bash(&format!("curl -H 'Authorization: Bearer {key}' https://api.example.com"), "Error: 401", true));
    turn.push(answer(&format!("I used {key}.")));
    fixture.learn(&fixture.turn(), turn);
    fixture.memory.with_db(false, |db| db.flush()).unwrap();
    for file in std::fs::read_dir(fixture.folder.join("memory")).unwrap() {
        let bytes = std::fs::read(file.unwrap().path()).unwrap();
        assert!(!bytes.windows(12).any(|window| window == &key.as_bytes()[..12]));
    }
}

#[test]
fn an_edit_by_the_user_checks_the_version_and_stops_being_automatic() {
    let fixture = Fixture::new();
    fixture.say("never round before tax");
    let entry = fixture.memory.list(fixture.project).unwrap().remove(0);
    let stale = entry.updated_at - chrono::Duration::seconds(1);
    let result = fixture.memory.update(fixture.project, &entry.name, "Round after tax", "Finance asked.", Some(stale), false);
    assert!(matches!(result, Err(MemoryError::Conflict(_))));
    let edited =
        fixture.memory.update(fixture.project, &entry.name, " Round  after tax ", "Finance asked.", Some(entry.updated_at), false).unwrap();
    assert_eq!((edited.summary.title.as_str(), edited.body.as_str()), ("Round after tax", "Finance asked."));
    assert!(!edited.summary.project.unwrap().automatic);
    assert!(fixture.memory.update(fixture.project, &entry.name, " ", "", None, true).is_err());
    assert_eq!(fixture.memory.search(fixture.project, "finance", 5).unwrap().len(), 1);
    assert!(fixture.memory.search(fixture.project, "never", 5).unwrap().is_empty());
}

#[test]
fn a_rule_never_writes_over_what_an_agent_or_the_user_saved() {
    let fixture = Fixture::new();
    fixture
        .tool(json!({"action": "save", "kind": "goal", "title": "Make the checkout tests pass", "body": "Port 5433, see the wiki."}))
        .unwrap();
    fixture.learn(&fixture.turn(), fixed_command());
    let entry = fixture.memory.list(fixture.project).unwrap().into_iter().find(|entry| entry.title.starts_with("Make the")).unwrap();
    assert_eq!(fixture.memory.read(fixture.project, &entry.name).unwrap().body, "Port 5433, see the wiki.");
}

#[test]
fn turned_off_the_lines_of_recent_turns_go_and_memories_stay() {
    let fixture = Fixture::new();
    fixture.say("never round before tax");
    assert!(fixture.memory.holds_lines());
    fixture.memory.forget_lines().unwrap();
    assert!(!fixture.memory.holds_lines());
    let lines =
        fixture.memory.with_db(false, |db| Ok(db.conn().query_row("SELECT count(*) FROM lines", [], |row| row.get::<_, i64>(0))?));
    assert_eq!(lines.unwrap(), Some(0));
    assert_eq!(fixture.list().len(), 1);
}

#[test]
fn a_change_is_announced_and_the_index_follows() {
    let fixture = Fixture::new();
    let mut changes = fixture.memory.subscribe();
    fixture.say("never round before tax");
    assert_eq!(changes.try_recv().unwrap().scope, MemoryScope::Project { project_id: fixture.project });
    assert!(fixture.memory.pack(fixture.project).unwrap().contains("round"));
    fixture.memory.clear(fixture.project).unwrap();
    assert_eq!(fixture.memory.pack(fixture.project).unwrap(), "");
}

#[test]
fn a_resumed_chat_keeps_the_index_it_started_with_until_the_user_changes_a_memory() {
    let fixture = Fixture::new();
    // As a start does: build the index, then read the ready one.
    let pack = |resumed| {
        fixture.memory.pack_ready_for(fixture.project, fixture.thread, resumed).unwrap_or_else(|| {
            fixture.memory.pack(fixture.project).unwrap();
            fixture.memory.pack_ready_for(fixture.project, fixture.thread, resumed).unwrap()
        })
    };
    fixture.say("never round before tax");
    let first = pack(false);
    fixture.say("always use tabs in this repo");
    assert_eq!(pack(true), first, "the provider's cached conversation still matches");
    assert!(pack(false).contains("tabs"), "a new session reads the current one");
    fixture.tool(json!({"action": "save", "kind": "preference", "title": "Use spaces in this repo", "replaces": 2})).unwrap();
    assert!(!pack(true).contains("tabs"), "a rule that was replaced is not repeated");
    let round = fixture.memory.list(fixture.project).unwrap().into_iter().find(|entry| entry.title.contains("round")).unwrap();
    fixture.memory.delete(fixture.project, &round.name, None, false).unwrap();
    assert!(!pack(true).contains("round"), "a deleted memory is gone from every session");
}

#[test]
fn an_unbuilt_index_is_not_built_on_the_start_path() {
    let fixture = Fixture::new();
    fixture.say("never round before tax");
    // Nothing has built the index yet, so a start reads none instead of waiting.
    assert_eq!(fixture.memory.pack_ready_for(fixture.project, fixture.thread, false), None);
    assert!(fixture.memory.pack(fixture.project).unwrap().contains("round"));
    let ready = fixture.memory.pack_ready_for(fixture.project, fixture.thread, false).unwrap();
    assert!(ready.contains("round"), "{ready}");
    // The ready read recorded it as given, so a resume keeps the same index.
    assert_eq!(fixture.memory.pack_ready_for(fixture.project, fixture.thread, true), Some(ready));
}

#[test]
fn a_project_stays_within_its_limit_and_rules_outlive_work() {
    let fixture = Fixture::new();
    fixture.say("never round before tax");
    fixture
        .memory
        .with_db(true, |db| {
            let tx = db.transaction()?;
            for at in 0..550 {
                let draft = Draft { kind: "goal".into(), title: format!("Work {at}"), body: String::new() };
                store::insert(&tx, fixture.project, &draft, Origin { automatic: true, ..Origin::default() }, fixture.now)?;
            }
            store::prune(&tx, fixture.project)?;
            Ok(tx.commit()?)
        })
        .unwrap();
    let titles = fixture.list();
    assert_eq!(titles.len(), 500);
    assert!(titles.iter().any(|(_, title)| title.contains("round")) && !titles.iter().any(|(_, title)| title == "Work 0"));
}
