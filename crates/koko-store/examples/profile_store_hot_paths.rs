//! Time the store reads behind `threads.list` and opening a thread, on a synthetic
//! database: 300 short threads and one 1000-turn thread (about 120k events).
//! Run with `cargo run --release -p koko-store --example profile_store_hot_paths`.
//! `THREADS`, `TURNS` and `LONG_TURNS` change the sizes; `KOKO_DB` keeps the file.
use std::time::Instant;

use chrono::Utc;
use koko_protocol::*;
use koko_store::{Store, TranscriptFold};
use serde_json::json;
use uuid::Uuid;

fn project(store: &Store) -> Project {
    let now = Utc::now();
    let p = Project {
        repo: None,
        repos: Vec::new(),
        id: Uuid::now_v7(),
        name: "bench".into(),
        path: format!("/tmp/{}", Uuid::now_v7()),
        is_git: true,
        worktrees_default: None,
        task_prefix: None,
        brief_in_all_threads: false,
        coordinator: None,
        space_id: None,
        created_at: now,
        updated_at: now,
        kind: Default::default(),
        members: Vec::new(),
        worktree_copy: Vec::new(),
        roots: Vec::new(),
        roots_revision: 0,
        worktree_seed: true,
        instructions_offer_dismissed: false,
    };
    store.project_insert(&p).unwrap();
    p
}

fn thread(p: &Project) -> Thread {
    let now = Utc::now();
    Thread {
        roots: Vec::new(),
        id: Uuid::now_v7(),
        project_id: p.id,
        title: "t".into(),
        provider: ProviderInstance::default_for(ProviderKind::ClaudeCode),
        model: None,
        effort: None,
        permission_mode: PermissionMode::Supervised,
        status: ThreadStatus::Idle,
        worktree: None,
        cwd: p.path.clone(),
        provider_session_id: None,
        pinned: false,
        created_at: now,
        updated_at: now,
        last_seq: 0,
        parent_thread_id: None,
        coordinator_project_id: None,
        origin: None,
        inbound: None,
        moved: None,
        older_at: None,
        keep_out_of_older: false,
        diff_layout: None,
        interaction_mode: Default::default(),
        branch: None,
        tags: Vec::new(),
        latest_reply_preview: None,
        next_turn_target: None,
        quoted_from: None,
        read_only: false,
        subagent: None,
        delegation: None,
        members: Vec::new(),
        forked_from: None,
        snoozed_until: None,
        snoozed_indefinitely: false,
        snooze_woke_at: None,
        last_turn_attention: None,
        recap: None,
        problem: None,
        comparison_group_id: None,
        archived_with: None,
    }
}

fn ev(v: serde_json::Value) -> EventPayload {
    serde_json::from_value(v).unwrap()
}

/// One realistic turn: prompt, streamed text, a few tools with output, a runtime task, completion.
fn turn(store: &Store, t: ThreadId, tools: usize, out_bytes: usize) {
    let turn = Uuid::now_v7();
    let msg = Uuid::now_v7();
    store.event_append(t, Some(turn), ev(json!({"kind":"turn_started","message_id":Uuid::now_v7(),"message":{"parts":[{"type":"text","text":"please fix the bug in the parser"}]}}))).unwrap();
    for i in 0..tools {
        for _ in 0..3 {
            store.event_append(t, Some(turn), ev(json!({"kind":"assistant_text_delta","message_id":msg,"delta":"Looking at the code now, here's what I found so far. "}))).unwrap();
        }
        let id = format!("call_{}_{}", turn, i);
        store
            .event_append(
                t,
                Some(turn),
                ev(json!({"kind":"tool_call_started","call":{"id":id,"name":"Bash","input":{"command":"cargo test -p foo"}}})),
            )
            .unwrap();
        store
            .event_append(t, Some(turn), ev(json!({"kind":"tool_call_output_delta","tool_call_id":id,"delta":"running 12 tests\n"})))
            .unwrap();
        store
            .event_append(
                t,
                Some(turn),
                ev(json!({"kind":"tool_call_completed","tool_call_id":id,"output":"x".repeat(out_bytes),"is_error":false})),
            )
            .unwrap();
    }
    let task = json!({"id":format!("task-{turn}"),"thread_id":t,"origin_turn_id":turn,"kind":"process","status":"running","title":"npm run dev","started_at":"2026-12-01T00:00:00Z","updated_at":"2026-12-01T00:00:00Z"});
    store.event_append(t, Some(turn), ev(json!({"kind":"runtime_task_started","task":task}))).unwrap();
    let mut done = task.clone();
    done["status"] = json!("completed");
    store.event_append(t, Some(turn), ev(json!({"kind":"runtime_task_completed","task":done}))).unwrap();
    store
        .event_append(
            t,
            Some(turn),
            ev(json!({"kind":"assistant_message_completed","message_id":msg,"text":"Done. ".repeat(50),"thinking":null})),
        )
        .unwrap();
    store.event_append(t, Some(turn), ev(json!({"kind":"provider_usage_updated","usage":{"input_tokens":1000,"output_tokens":200}}))).ok();
    store.event_append(t, Some(turn), ev(json!({"kind":"turn_completed","stop_reason":"completed","usage":{"input_tokens":1000,"output_tokens":200},"cost_usd":0.01,"duration_ms":1000}))).unwrap();
}

fn time<T>(label: &str, reps: u32, mut f: impl FnMut() -> T) -> T {
    let mut out = f();
    let start = Instant::now();
    for _ in 0..reps {
        out = f();
    }
    let per = start.elapsed() / reps;
    println!("{label:<55} {:>10.3} ms", per.as_secs_f64() * 1000.0);
    out
}

fn main() {
    let dir = tempfile::tempdir().unwrap();
    let path = std::env::var("KOKO_DB").map(std::path::PathBuf::from).unwrap_or_else(|_| dir.path().join("koko.db"));
    let _ = std::fs::remove_file(&path);
    let store = Store::open(&path).unwrap();
    let p = project(&store);
    let threads: usize = std::env::var("THREADS").ok().and_then(|v| v.parse().ok()).unwrap_or(300);
    let turns: usize = std::env::var("TURNS").ok().and_then(|v| v.parse().ok()).unwrap_or(10);
    let long_turns: usize = std::env::var("LONG_TURNS").ok().and_then(|v| v.parse().ok()).unwrap_or(1000);
    let build = Instant::now();
    let mut ids = Vec::new();
    for _ in 0..threads {
        let th = thread(&p);
        store.thread_upsert(&th).unwrap();
        for _ in 0..turns {
            turn(&store, th.id, 4, 2000);
        }
        ids.push(th.id);
    }
    let long = thread(&p);
    store.thread_upsert(&long).unwrap();
    for _ in 0..long_turns {
        turn(&store, long.id, 4, 2000);
    }
    let head = store.events_head_seq().unwrap();
    println!("built {threads} threads x {turns} turns + long thread {long_turns} turns: {head} events in {:?}", build.elapsed());

    time("event_append (text delta)", 2000, || {
        store.event_append(long.id, None, ev(json!({"kind":"assistant_text_delta","message_id":Uuid::nil(),"delta":"abc "}))).unwrap()
    });
    let listed = time("threads_list", 20, || store.threads_list(None, false).unwrap());
    time("threads.list activity loop (runtime_tasks_for_thread each)", 5, || {
        for th in &listed {
            let tasks = store.runtime_tasks_for_thread(th.id).unwrap();
            std::hint::black_box(koko_store::project_thread_activity(th.id, &tasks));
        }
    });
    let measure_activity = || {
        for th in &listed {
            std::hint::black_box(store.thread_activity(th.id).unwrap());
        }
    };
    let cold = Instant::now();
    measure_activity();
    println!("threads.list activity cold: {:?}", cold.elapsed());
    time("threads.list activity warm", 20, measure_activity);
    time("fill_reply_previews", 5, || {
        let mut l = listed.clone();
        store.fill_reply_previews(&mut l).unwrap();
    });
    let through = store.thread_head_seq(long.id).unwrap();
    time("long thread: cold transcript fold", 3, || {
        let mut fold = TranscriptFold::omitting_tool_outputs();
        store.extend_transcript_fold(long.id, &mut fold, 0, through).unwrap();
        fold
    });
    let mut base = TranscriptFold::omitting_tool_outputs();
    store.extend_transcript_fold(long.id, &mut base, 0, through).unwrap();
    time("long thread: side state (4 queries, threads.get first page)", 5, || {
        (
            store.runtime_tasks_for_thread_through(long.id, through).unwrap(),
            store.provider_usage_through(long.id, through).unwrap(),
            store.provider_commands_through(long.id, through).unwrap(),
            store.pending_questions_through(long.id, through).unwrap(),
        )
    });
    time("long thread: live projection step (clone+extend+size)", 5, || {
        let mut fold = base.clone();
        store.extend_transcript_fold(long.id, &mut fold, through, through + 10).unwrap();
        serde_json::to_vec(fold.rows()).unwrap().len()
    });
    time("  part: fold clone", 5, || base.clone());
    time("  part: serialize rows for size", 5, || serde_json::to_vec(base.rows()).unwrap().len());
    println!("  rows: {}", base.rows().len());
    time("long thread: runtime_tasks_for_thread_through", 5, || store.runtime_tasks_for_thread_through(long.id, through).unwrap());
    time("long thread: provider_usage_through", 5, || store.provider_usage_through(long.id, through).unwrap());
    time("long thread: pending_questions_through", 5, || store.pending_questions_through(long.id, through).unwrap());
    time("long thread: provider_commands_through", 5, || store.provider_commands_through(long.id, through).unwrap());
    time("long thread: first_turn_message_and_count", 5, || store.first_turn_message_and_count(long.id).unwrap());
    time("long thread: events_for_thread (full replay)", 2, || store.events_for_thread(long.id).unwrap().len());
    time("events_after_bounded(None, head-500, 500)", 20, || store.events_after(None, head - 500, 500).unwrap().len());
}
