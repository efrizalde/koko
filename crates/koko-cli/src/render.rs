//! Terminal rendering for the CLI. Plain text; no colors dependency yet.

use std::io::Write;

use futures::StreamExt;

use anyhow::Result;
use koko_protocol::methods::*;
use koko_protocol::*;

use koko_client::Client;

pub fn info(i: &DaemonInfo) {
    println!("kokod {}  protocol v{}", i.version, i.protocol_version);
    println!("environment  {}", i.environment_id);
    println!("host         {} ({} {})", i.hostname, i.os, i.arch);
    println!("data dir     {}", i.data_dir);
    println!("started      {}", i.started_at.to_rfc3339());
    println!("scopes       {}", i.scopes.iter().map(|s| s.to_string()).collect::<Vec<_>>().join(" "));
}

pub fn activity(a: &DaemonActivity) {
    println!("connections      {}", a.connections);
    println!("agent processes  {} live, {} idle", a.live_sessions, a.idle_sessions);
    println!("running threads  {}", a.running_threads);
    println!("terminals        {}", a.terminals);
    println!("queued messages  {}", a.queued_messages);
    match (a.idle_since, a.idle_exit_at) {
        (Some(since), Some(exit)) => println!("idle since       {} (exits at {})", since.to_rfc3339(), exit.to_rfc3339()),
        (Some(since), None) => println!("idle since       {}", since.to_rfc3339()),
        _ => println!("idle since       busy"),
    }
    match a.on_battery {
        Some(true) => println!("power            battery"),
        Some(false) => println!("power            plugged in"),
        None => {}
    }
}

/// Sizes as Finder and Explorer write them (decimal units).
pub fn bytes(bytes: u64) -> String {
    const UNITS: [&str; 4] = ["KB", "MB", "GB", "TB"];
    if bytes < 1000 {
        return format!("{bytes} bytes");
    }
    let mut value = bytes as f64 / 1000.0;
    let mut unit = 0;
    while value >= 1000.0 && unit < UNITS.len() - 1 {
        value /= 1000.0;
        unit += 1;
    }
    if value >= 100.0 { format!("{value:.0} {}", UNITS[unit]) } else { format!("{value:.1} {}", UNITS[unit]) }
}

pub fn storage(s: &koko_protocol::methods::StorageStats) {
    use koko_protocol::methods::StorageReclaimStatus;
    println!("database          {}", bytes(s.database_bytes));
    println!("images and files  {}", bytes(s.files_bytes));
    println!("reclaimable       {}", bytes(s.reclaimable_bytes));
    if s.reclaimable_files_bytes > 0 {
        println!("orphan uploads    {}", bytes(s.reclaimable_files_bytes));
    }
    if s.terminal_scrollback_bytes > 0 {
        println!("terminal history  {} (in memory)", bytes(s.terminal_scrollback_bytes));
    }
    if let Some(free) = s.free_disk_bytes {
        println!("free disk         {} (compacting needs about {})", bytes(free), bytes(s.needed_disk_bytes));
    }
    let rewrite = &s.media_rewrite;
    if rewrite.done {
        println!("images            stored outside the database");
    } else if rewrite.total == 0 {
        println!("images            counting rows to move");
    } else {
        println!("images            moving out of the database: {} of {}", rewrite.processed, rewrite.total);
    }
    match &s.reclaim {
        StorageReclaimStatus::Idle => {}
        StorageReclaimStatus::Running { written_bytes, total_bytes, finishing } => match (finishing, written_bytes) {
            (true, _) => println!("reclaim           finishing"),
            (false, Some(written)) => println!("reclaim           {} of {} written", bytes(*written), bytes(*total_bytes)),
            (false, None) => println!("reclaim           running"),
        },
        StorageReclaimStatus::Done { freed_bytes } => println!("reclaim           freed {}", bytes(*freed_bytes)),
        StorageReclaimStatus::Failed { message } => println!("reclaim           {message}"),
    }
}

pub fn providers(list: &[ProviderStatus]) {
    for p in list {
        let state = if p.available { "available" } else { "unavailable" };
        let detail = p.version.clone().or_else(|| p.unavailable_reason.clone()).unwrap_or_default();
        println!("{:<12} {:<12} {}", p.kind, state, detail);
    }
}

pub fn projects(list: &[Project], spaces: &[Space]) {
    for p in list {
        let prefix = p.task_prefix.as_deref().map(|prefix| format!("  [{prefix}]")).unwrap_or_default();
        let space = p
            .space_id
            .and_then(|id| spaces.iter().find(|space| space.id == id))
            .map(|space| format!("  {}", space.name))
            .unwrap_or_default();
        let git = if p.kind == ProjectKind::Group || p.is_git { "" } else { "  (not git)" };
        println!("{}  {:<20} {}{}{}{}{}", p.id, p.name, p.path, repo_count(p), git, prefix, space);
    }
}

/// "  3 repos" for a group project, nothing for a single one.
pub fn repo_count(p: &Project) -> String {
    match (p.kind, p.members.len()) {
        (ProjectKind::Single, _) => String::new(),
        (_, 1) => "  1 repo".into(),
        (_, n) => format!("  {n} repos"),
    }
}

pub fn scan(r: &ProjectsScanReposResult) {
    println!("{}{}", r.path, if r.is_git { "  (a repository itself: \".\")" } else { "" });
    if let Some(id) = r.existing_project_id {
        println!("  already project {id}");
    }
    for c in &r.candidates {
        let branch = match (&c.branch, c.detached) {
            (Some(b), true) => format!("detached at {b}"),
            (Some(b), false) => b.clone(),
            (None, _) => "-".into(),
        };
        let mut notes = Vec::new();
        if let Some(parent) = &c.submodule_of {
            notes.push(format!("submodule of {parent}, not selectable"));
        }
        if let Some(id) = c.project_id {
            notes.push(format!("also project {id}"));
        }
        if c.added {
            notes.push("added".into());
        }
        let notes = if notes.is_empty() { String::new() } else { format!("  ({})", notes.join("; ")) };
        println!("  {:<24} {:<20} {}{notes}", c.path, c.name, branch);
    }
    for rejected in &r.rejected {
        println!("  ! {}: {}", rejected.path, rejected.reason);
    }
    if r.truncated {
        println!("  (stopped early: too many folders)");
    }
}

pub fn members(r: &ProjectsMembersStatusResult, project: Option<&Project>) {
    for m in &r.members {
        let state = match m.status {
            MemberStatus::Ok => match (&m.branch, m.detached) {
                (Some(b), true) => format!("detached at {b}"),
                (Some(b), false) => b.clone(),
                (None, _) => "-".into(),
            },
            MemberStatus::Missing => "missing".into(),
            MemberStatus::NotGit => "not a repository".into(),
        };
        let dirty = if m.dirty_files > 0 { format!("  {} uncommitted", m.dirty_files) } else { String::new() };
        let instructions = m.instructions.as_deref().map(|f| format!("  {f}")).unwrap_or_default();
        println!("  {:<24} {:<20} {state}{dirty}{instructions}", m.path, m.name);
    }
    for m in &r.pending {
        let state = match &m.problem {
            Some(problem) => format!("not added: {}", problem.hint.as_deref().unwrap_or("try again with --retry")),
            None => "adding from another machine".into(),
        };
        println!("  {:<24} {:<20} {state}", m.path, m.name);
    }
    let shared: Vec<&str> =
        [("AGENTS.md", r.agents_md), ("CLAUDE.md", r.claude_md)].into_iter().filter(|(_, on)| *on).map(|(f, _)| f).collect();
    println!("shared instructions: {}", if shared.is_empty() { "none".to_string() } else { shared.join(", ") });
    if let Some(project) = project.filter(|p| !p.worktree_copy.is_empty()) {
        println!("copied into worktrees: {}", project.worktree_copy.join(", "));
    }
}

pub fn project_map(map: &methods::ProjectMap) {
    println!("{}", map.header);
    println!("\nbuilt {}", map.built_at.format("%Y-%m-%d %H:%M:%SZ"));
    println!("\nlayout");
    for a in &map.layout {
        let name = match (&a.name, &a.manifest) {
            (Some(name), Some(kind)) => format!("  {name} ({kind})"),
            (Some(name), None) => format!("  {name}"),
            _ => String::new(),
        };
        println!("  {:<12} {:<40} {:>6}{name}", a.repo, a.path, a.files);
    }
    println!("\ncommands");
    for c in &map.commands {
        println!("  {:<12} {:<28} {:<24} {}", c.repo, c.source, c.name, c.run.replace('\n', " ; "));
    }
    println!("\nbusy areas");
    for b in &map.busy {
        println!("  {:<12} {:<40} {:>4}", b.repo, b.path, b.commits);
    }
    println!("\nremoved and renamed");
    for c in &map.removed {
        let what = match &c.from {
            Some(from) => format!("{from} -> {}", c.path),
            None => format!("deleted {}", c.path),
        };
        println!("  {:<12} {what}  {} {} {}", c.repo, c.commit, c.date.get(..10).unwrap_or(&c.date), c.subject);
    }
}

pub fn threads(list: &[Thread]) {
    for t in list {
        let status = serde_json::to_value(t.status).ok().and_then(|v| v.as_str().map(str::to_string)).unwrap_or_default();
        let delegation = t
            .delegation
            .as_ref()
            .map(|d| {
                format!(
                    "  [delegated {} {}{}]",
                    d.role,
                    d.status,
                    d.worktree_state.map(|s| format!(", worktree {s:?}")).unwrap_or_default()
                )
            })
            .unwrap_or_default();
        println!("{}  {:<18} {:<12} {}{}{}", t.id, status, t.provider.kind, t.title, if t.pinned { "  📌" } else { "" }, delegation);
    }
}

pub fn thread_messages(list: &[ThreadMessageRecord]) {
    if list.is_empty() {
        println!("no messages");
    }
    for m in list {
        let from = m.from_thread_id.map_or_else(|| "Koko".to_string(), |id| id.to_string());
        let reply = m.reply_to.map(|id| format!(" reply to {id}")).unwrap_or_default();
        let held = m.held_reason.as_deref().map(|reason| format!("  ({reason})")).unwrap_or_default();
        let body = m.body.lines().next().unwrap_or("").chars().take(80).collect::<String>();
        println!("{}  {:<9} {:<8} from {} to {}{}{}\n    {}", m.id, m.state.as_str(), m.purpose, from, m.to_thread_id, reply, held, body);
    }
}

/// One line for an event that carries thread-to-thread messaging, for `watch` and `send`.
fn messaging_summary(payload: &EventPayload) -> Option<String> {
    match payload {
        EventPayload::ThreadMessageHeld { message } => Some(format!(
            "held {} {} from {}",
            message.purpose,
            message.id,
            message.from_thread_id.map_or_else(|| "Koko".to_string(), |id| id.to_string())
        )),
        EventPayload::ThreadMessageResolved { message_id, resolution } => Some(format!("{resolution:?} {message_id}").to_lowercase()),
        EventPayload::SubagentMessageUpdated { message } => Some(format!(
            "subagent message {}: {:?}{}",
            message.id,
            message.status,
            message.error.as_deref().map(|s| format!(" — {s}")).unwrap_or_default()
        )),
        EventPayload::ThreadMessageUpdated { message } => Some(format!("{} {} {}", message.state.as_str(), message.purpose, message.id)),
        _ => None,
    }
}

pub fn notes(list: &[NoteSummary]) {
    for note in list {
        let scope = match note.scope {
            NoteScope::Global => "global",
            NoteScope::Project => "project",
            NoteScope::Thread => "thread",
        };
        let title = if note.title.is_empty() { "Untitled" } else { note.title.as_str() };
        let checklist =
            if note.checklist.total > 0 { format!("  [{}/{}]", note.checklist.done, note.checklist.total) } else { String::new() };
        let preview =
            if note.preview.is_empty() { String::new() } else { format!("  {}", note.preview.chars().take(60).collect::<String>()) };
        let category = note.category.map_or(String::new(), |category| format!("  ({})", category.as_str()));
        let flag = match (&note.stale, note.undated) {
            (Some(stale), _) => format!("  may be outdated: {}", stale.path),
            (None, true) => "  undated".to_owned(),
            (None, false) => String::new(),
        };
        println!(
            "{}  {:<8} {}{}{}{}{}{}",
            note.id,
            scope,
            title,
            category,
            if note.pinned { "  📌" } else { "" },
            checklist,
            flag,
            preview
        );
    }
}

pub fn task_status(status: TaskStatus) -> &'static str {
    match status {
        TaskStatus::Inbox => "inbox",
        TaskStatus::Todo => "todo",
        TaskStatus::Running => "running",
        TaskStatus::NeedsReview => "needs review",
        TaskStatus::Done => "done",
        TaskStatus::Canceled => "canceled",
    }
}

const PRIORITY_LABELS: [&str; 5] = ["-", "urgent", "high", "medium", "low"];

pub fn tasks(list: &[TaskItem]) {
    for task in list {
        let run = match task.runs.last() {
            Some(run) if run.state.is_live() => {
                let activity = run.activity.as_deref().map(|activity| format!(" {activity}")).unwrap_or_default();
                format!("  [run {}: {}{}]", run.number, run.state.as_str(), activity)
            }
            Some(run) => match run.diff {
                Some(diff) => {
                    format!("  [run {}: {} +{} -{} in {} files]", run.number, run.state.as_str(), diff.added, diff.removed, diff.files)
                }
                None => format!("  [run {}: {}]", run.number, run.state.as_str()),
            },
            None => String::new(),
        };
        println!(
            "{:<8} {:<13} {:<6} {}{}",
            task.key,
            task_status(task.status),
            PRIORITY_LABELS.get(usize::from(task.priority)).copied().unwrap_or("-"),
            task.title,
            run
        );
    }
}

pub fn task(task: &TaskItem) {
    println!("{}  {}", task.key, task.title);
    println!(
        "status    {}\npriority  {}\nscope     {}{}",
        task_status(task.status),
        PRIORITY_LABELS.get(usize::from(task.priority)).copied().unwrap_or("-"),
        match task.scope {
            TaskScope::Global => "global",
            TaskScope::Project => "project",
        },
        task.project_id.map(|id| format!(" {id}")).unwrap_or_default()
    );
    println!("updated   {}", task.updated_at.to_rfc3339());
    if !task.note_ids.is_empty() {
        println!("notes     {}", task.note_ids.iter().map(|id| id.to_string()).collect::<Vec<_>>().join(" "));
    }
    if let Some(followup) = &task.pending_followup {
        println!("follow-up {}", followup.replace('\n', " "));
    }
    if !task.body.trim().is_empty() {
        println!("\n{}", task.body.trim_end());
    }
    for run in &task.runs {
        let diff = run.diff.map(|diff| format!("  +{} -{} in {} files", diff.added, diff.removed, diff.files)).unwrap_or_default();
        let activity = run.activity.as_deref().map(|activity| format!("  {activity}")).unwrap_or_default();
        println!("\nrun {}  {}  {}  thread {}{}{}", run.number, run.state.as_str(), run.provider.kind, run.thread_id, diff, activity);
    }
}

pub fn approvals(list: &[ApprovalRequest]) {
    if list.is_empty() {
        println!("no pending approvals");
    }
    for a in list {
        println!("{}  thread {}  {}", a.id, a.thread_id, a.summary);
    }
}

pub fn transcript(r: &ThreadsGetResult) {
    println!("# {}  [{}]", r.thread.title, r.thread.provider.kind);
    for e in &r.transcript {
        match e {
            TranscriptEntry::Image { .. } => println!("  [Agent image — open the desktop to preview]"),
            TranscriptEntry::Visual { visual, .. } => {
                println!("  [Visual: {} — open the desktop to interact; id {}]", visual.title, visual.id)
            }
            TranscriptEntry::BrowserOpen { request, resolution, .. } => {
                let state = match resolution.as_ref().map(|r| r.outcome) {
                    Some(BrowserOpenOutcome::Opened) => "opened",
                    Some(BrowserOpenOutcome::Dismissed) => "dismissed",
                    None => "waiting",
                };
                println!("  [Page to open ({state}): {} — id {}]", request.url, request.id)
            }
            TranscriptEntry::User { message, .. } => println!("\n> {}\n", message.plain_text()),
            TranscriptEntry::Assistant { text, thinking, .. } => {
                if let Some(th) = thinking {
                    println!("  ⋯ {}", th.lines().next().unwrap_or(""));
                }
                println!("{text}");
            }
            TranscriptEntry::ToolCall { call, is_error, .. } => {
                println!("  ▸ {} {}", call.name, koko_summary(&call.name, &call.input));
                if *is_error {
                    println!("    (error)");
                }
            }
            TranscriptEntry::Approval { approval, decision, auto, .. } => {
                let d = match decision {
                    _ if *auto => "allowed by Full access",
                    Some(ApprovalDecision::Submit { .. }) => "answered",
                    Some(ApprovalDecision::AllowOnce) => "allowed",
                    Some(ApprovalDecision::AllowAlways) => "always allowed",
                    Some(ApprovalDecision::Deny { .. }) => "denied",
                    None => "pending",
                };
                println!("  ? {}  ({d})", approval.summary);
            }
            TranscriptEntry::RuntimeTask { task, .. } => println!("  ↳ {}  ({:?})", task.title, task.status),
            TranscriptEntry::Notice { text, .. } => println!("  ! {text}"),
            TranscriptEntry::Reverted { commit, .. } => println!("  ↶ reverted to {commit}"),
            TranscriptEntry::SessionCleared { .. } => println!("  ── new session ──"),
            TranscriptEntry::Forked { source_title, .. } => println!("  ── forked from \"{source_title}\" ──"),
            TranscriptEntry::SettingsChanged { model, effort, .. } => {
                println!("  · {} · {}", model.as_deref().unwrap_or("default model"), effort.as_deref().unwrap_or("default effort"))
            }
            TranscriptEntry::ContextChanged { permission_mode, branch, .. } => {
                if let Some(mode) = permission_mode {
                    println!("  ── permissions: {} ──", mode.label());
                }
                if let Some(branch) = branch {
                    println!("  ── now on {branch} ──");
                }
            }
            TranscriptEntry::AgentUpdated { provider, .. } => println!("  ── {} updated ──", provider.display_name()),
            TranscriptEntry::PalConsultation { pal_name, status, text, error, .. } => {
                println!("\n  [{pal_name} · Pal · {status:?}]");
                if !text.trim().is_empty() {
                    println!("  {}", text.trim());
                }
                if let Some(error) = error.as_deref().filter(|s| !s.trim().is_empty()) {
                    println!("  ! {error}");
                }
            }

            TranscriptEntry::Rotation { rotation_id, pending: true, .. } => println!("  ⟳ refreshing context…  ({rotation_id})"),
            TranscriptEntry::Rotation { rotation_id, handoff_status, edited, .. } => {
                let how = match handoff_status {
                    Some(HandoffStatus::Missing { why }) => format!("without a handoff: {why}"),
                    _ if *edited => "handoff edited by you".to_owned(),
                    _ => "with a handoff".to_owned(),
                };
                println!("  ⟳ context refreshed {how}  ({rotation_id})");
            }
            TranscriptEntry::History { from_machine_name, from_title, items, omitted, .. } => {
                let older = if *omitted > 0 { format!(" (+{omitted} older)") } else { String::new() };
                println!("  ⌛ earlier on {from_machine_name}: \"{from_title}\", {} items{older}", items.len());
            }
            TranscriptEntry::PullRequestLinked { link, .. } => {
                println!("  ⇡ pull request #{} {}", link.number, link.url);
            }
            TranscriptEntry::OutsideRepoChanged { repos, .. } => {
                for repo in repos {
                    println!("  ! {} changed outside this chat's worktree", repo.name);
                }
            }
            TranscriptEntry::OutsideEditsDetected { edits, .. } => {
                let folders = if edits.folders.is_empty() { String::new() } else { format!(" in {}", edits.folders.join(", ")) };
                println!(
                    "  ! detected {} edited {} outside this folder{}, not shown here",
                    edits.files,
                    if edits.files == 1 { "file" } else { "files" },
                    folders
                );
            }
            TranscriptEntry::TurnSummary { usage, cost_usd, duration_ms, error, stop_reason, .. } => match error {
                Some(err) => println!("{}", failed_turn_line(err, usage, *cost_usd, *duration_ms)),
                None => println!("{}", turn_line(*stop_reason, usage, *cost_usd, *duration_ms)),
            },
        }
    }
    for a in &r.pending_approvals {
        println!("\n  ? awaiting approval {}  {}", a.id, a.summary);
    }
}

/// Token figures for one turn: fresh input with its cached part, then output.
/// A turn that ended early or failed spent what it spent, so its figures
/// read partial instead of looking like a complete turn.
fn token_figures(usage: &Usage, partial: bool) -> String {
    let cached = usage.cache_read_tokens.saturating_add(usage.cache_write_tokens);
    let mark = if partial { " (partial)" } else { "" };
    format!("{}in ({} cached)/{}out tokens{}", usage.input_tokens, cached, usage.output_tokens, mark)
}

/// No known price is not a zero price, matching the usage table.
fn turn_cost(cost_usd: Option<f64>) -> String {
    match cost_usd {
        Some(cost) => format!("${cost:.4}"),
        None => "not priced".to_string(),
    }
}

fn turn_line(stop_reason: StopReason, usage: &Usage, cost_usd: Option<f64>, duration_ms: u64) -> String {
    format!(
        "\n  ✓ {:?}  {}  {:.1}s  {}",
        stop_reason,
        token_figures(usage, stop_reason != StopReason::Completed),
        duration_ms as f64 / 1000.0,
        turn_cost(cost_usd)
    )
}

fn failed_turn_line(error: &str, usage: &Usage, cost_usd: Option<f64>, duration_ms: u64) -> String {
    format!("\n  ✗ {error}  {}  {:.1}s  {}", token_figures(usage, true), duration_ms as f64 / 1000.0, turn_cost(cost_usd))
}

fn koko_summary(name: &str, input: &serde_json::Value) -> String {
    for key in ["command", "file_path", "path", "url", "pattern", "query"] {
        if let Some(v) = input.get(key).and_then(|v| v.as_str()) {
            let _ = name;
            return v.lines().next().unwrap_or("").chars().take(100).collect();
        }
    }
    String::new()
}

/// Print the turn as it streams, prompting on approvals, until the turn ends.
pub async fn follow_turn(client: &Client, subscription_id: SubscriptionId, thread_id: ThreadId, json: bool) -> Result<()> {
    let mut notes = client.notifications.lock().await;
    let mut stdout = std::io::stdout();
    let mut line_open = false;
    while let Some(n) = notes.next().await {
        if n.method != EVENT_NOTIFICATION {
            continue;
        }
        let Ok(en) = serde_json::from_value::<EventNotification>(n.params) else { continue };
        if en.subscription_id != subscription_id || en.event.thread_id != thread_id {
            continue;
        }
        if json {
            println!("{}", serde_json::to_string(&en.event)?);
        }
        match &en.event.payload {
            EventPayload::AssistantTextDelta { delta, .. } if !json => {
                print!("{delta}");
                stdout.flush()?;
                line_open = true;
            }
            EventPayload::ToolCallStarted { call, .. } if !json => {
                if line_open {
                    println!();
                    line_open = false;
                }
                println!("  ▸ {} {}", call.name, koko_summary(&call.name, &call.input));
            }
            EventPayload::ApprovalRequested { approval } | EventPayload::UserInputRequested { approval } => {
                if line_open {
                    println!();
                    line_open = false;
                }
                let decision = prompt_approval(approval)?;
                client.call::<ApprovalsRespond>(ApprovalsRespondParams { approval_id: approval.id, decision }).await?;
            }
            EventPayload::ThreadMessageHeld { .. }
            | EventPayload::ThreadMessageResolved { .. }
            | EventPayload::ThreadMessageUpdated { .. }
            | EventPayload::SubagentMessageUpdated { .. }
                if !json =>
            {
                if line_open {
                    println!();
                    line_open = false;
                }
                eprintln!("  [message] {}", messaging_summary(&en.event.payload).unwrap_or_default());
            }
            EventPayload::ProviderNotice { level, text, .. } if !json => {
                if line_open {
                    println!();
                    line_open = false;
                }
                eprintln!("  [{level:?}] {text}");
            }
            EventPayload::TurnCompleted { usage, cost_usd, duration_ms, stop_reason, .. } => {
                if !json {
                    if line_open {
                        println!();
                    }
                    eprintln!("{}", turn_line(*stop_reason, usage, *cost_usd, *duration_ms));
                }
                return Ok(());
            }
            EventPayload::TurnFailed { error, .. } => {
                if !json {
                    if line_open {
                        println!();
                    }
                    eprintln!("\n  ✗ {error} (partial)");
                }
                return Ok(());
            }
            _ => {}
        }
    }
    Ok(())
}

fn prompt_approval(a: &ApprovalRequest) -> Result<ApprovalDecision> {
    if a.is_user_input() {
        eprintln!("\n  ? {}", a.summary);
        eprintln!("{}", serde_json::to_string_pretty(&a.input)?);
        eprint!("    Enter a JSON response, or leave blank to decline: ");
        std::io::stderr().flush()?;
        let mut line = String::new();
        std::io::stdin().read_line(&mut line)?;
        return if line.trim().is_empty() {
            Ok(ApprovalDecision::Deny { reason: None })
        } else {
            Ok(ApprovalDecision::Submit { response: serde_json::from_str(&line)? })
        };
    }
    eprintln!("\n  ? {} wants to run: {}", a.tool_name, a.summary);
    if let Ok(pretty) = serde_json::to_string_pretty(&a.input) {
        for l in pretty.lines().take(30) {
            eprintln!("      {l}");
        }
    }
    eprint!("    allow once [y] / always [a] / deny [n]: ");
    std::io::stderr().flush()?;
    let mut line = String::new();
    std::io::stdin().read_line(&mut line)?;
    Ok(match line.trim().to_ascii_lowercase().as_str() {
        "y" | "yes" | "" => ApprovalDecision::AllowOnce,
        "a" | "always" => ApprovalDecision::AllowAlways,
        _ => ApprovalDecision::Deny { reason: None },
    })
}

pub async fn watch(client: &Client, subscription_id: SubscriptionId, json: bool) -> Result<()> {
    let mut notes = client.notifications.lock().await;
    while let Some(n) = notes.next().await {
        if n.method == "events.lagged" {
            eprintln!("(fell behind; some events were dropped)");
            continue;
        }
        if n.method != EVENT_NOTIFICATION {
            continue;
        }
        let Ok(en) = serde_json::from_value::<EventNotification>(n.params) else { continue };
        if en.subscription_id != subscription_id {
            continue;
        }
        if json {
            println!("{}", serde_json::to_string(&en.event)?);
        } else {
            let kind = serde_json::to_value(&en.event.payload)
                .ok()
                .and_then(|v| v.get("kind").and_then(|k| k.as_str().map(str::to_string)))
                .unwrap_or_default();
            let short = match &en.event.payload {
                EventPayload::AssistantTextDelta { delta, .. } => delta.replace('\n', "⏎"),
                EventPayload::ToolCallStarted { call, .. } => call.name.clone(),
                EventPayload::ApprovalRequested { approval } | EventPayload::UserInputRequested { approval } => approval.summary.clone(),
                EventPayload::TurnFailed { error, .. } => error.clone(),
                EventPayload::ThreadUpdated { thread } => {
                    let delegation = thread.delegation.as_ref().map(|d| format!(" [delegated {}]", d.status)).unwrap_or_default();
                    format!("{:?} {}{}", thread.status, thread.title, delegation)
                }
                other => messaging_summary(other).unwrap_or_default(),
            };
            println!("{:>6}  {}  {:<28} {}", en.event.seq, &en.event.thread_id.to_string()[..8], kind, short);
        }
    }
    Ok(())
}

pub fn usage(r: &UsageSummaryResult) {
    print!("{}", usage_table(r));
}

fn usage_table(r: &UsageSummaryResult) -> String {
    use std::fmt::Write as _;
    let mut out = String::new();
    if r.machines.len() > 1 {
        for machine in &r.machines {
            let _ = writeln!(out, "{}: {}", machine.name, if machine.stale { "last reading (stale)" } else { "live" });
        }
    }
    let split = r.rows.first().is_some_and(|row| row.provider.is_some());
    if split {
        let _ = write!(out, "{:<12} ", "provider");
    }
    let _ = writeln!(out, "{:<28} {:>6} {:>10} {:>10} {:>10} {:>9}", "", "turns", "input", "output", "cache", "cost");
    for row in r.rows.iter().chain(std::iter::once(&r.total)) {
        if split {
            let _ = write!(out, "{:<12} ", row.provider.map_or("", ProviderKind::as_str));
        }
        // Turns without telemetry are not a measured zero: say how many the figures leave out.
        let unmeasured = match row.unmeasured_turns {
            0 => String::new(),
            n if n == row.turns => " (usage unknown)".to_string(),
            1 => " (1 turn without usage)".to_string(),
            n => format!(" ({n} turns without usage)"),
        };
        // Partial turns spent what they spent: name the count after the
        // existing columns and marks so script parsers keep their positions.
        let partial = match row.partial_turns {
            0 => String::new(),
            1 => " (1 partial turn)".to_string(),
            n => format!(" ({n} partial turns)"),
        };
        let marker = if row.unpriced {
            " (unpriced)"
        } else if row.cost_estimated {
            " (est.)"
        } else {
            ""
        };
        // No price known is not priced at zero: show no estimate.
        let cost =
            if row.unpriced && row.cost_usd == 0.0 && !row.cost_estimated { "—".to_string() } else { format!("${:.2}", row.cost_usd) };
        let _ = writeln!(
            out,
            "{:<28} {:>6} {:>10} {:>10} {:>10} {:>9}{}{}{}",
            row.key.chars().take(28).collect::<String>(),
            row.turns,
            row.usage.input_tokens,
            row.usage.output_tokens,
            row.usage.cache_read_tokens.saturating_add(row.usage.cache_write_tokens),
            cost,
            marker,
            unmeasured,
            partial
        );
    }
    // Unreadable turns are in no figure above: say so once, quietly.
    match r.unreadable_turns {
        0 => {}
        1 => {
            let _ = writeln!(out, "1 turn could not be read. Totals may be low. Update Koko to include it.");
        }
        n => {
            let _ = writeln!(out, "{n} turns could not be read. Totals may be low. Update Koko to include them.");
        }
    }
    out
}

pub async fn terminal(client: &Client, cmd: crate::TerminalCommand, json: bool) -> Result<()> {
    use crate::TerminalCommand as T;
    use base64::Engine;
    let b64 = base64::engine::general_purpose::STANDARD;
    match cmd {
        T::List => {
            let r = client.call::<TerminalsList>(TerminalsListParams { thread_id: None }).await?;
            if json {
                println!("{}", serde_json::to_string_pretty(&r)?)
            } else {
                for t in r.terminals {
                    println!("{}  {:<6} {}x{:<4} {}  {}", t.id, if t.alive { "alive" } else { "exited" }, t.cols, t.rows, t.title, t.cwd);
                }
            }
        }
        T::Create { thread, cwd } => {
            let info = client
                .call::<TerminalsCreate>(TerminalsCreateParams {
                    terminal_id: None,
                    thread_id: thread.map(|t| t.parse()).transpose()?,
                    cwd,
                    cols: 120,
                    rows: 32,
                    command: None,
                    root_id: None,
                })
                .await?;
            println!("{}", info.id);
        }
        T::Send { terminal, input } => {
            let mut line = input.join(" ");
            // A terminal's Enter is a carriage return; cmd and PowerShell on Windows ignore a bare line feed.
            line.push(if cfg!(windows) { '\r' } else { '\n' });
            client
                .call::<TerminalsInput>(TerminalsInputParams { terminal_id: terminal.parse()?, data: b64.encode(line.as_bytes()) })
                .await?;
        }
        T::Attach { terminal } => {
            let id: TerminalId = terminal.parse()?;
            client.call::<TerminalsSubscribe>(TerminalsSubscribeParams { terminal_id: id, replay: true }).await?;
            stream_terminal(client, id, None).await?;
        }
        T::Run { thread, cwd, seconds, command } => {
            let info = client
                .call::<TerminalsCreate>(TerminalsCreateParams {
                    terminal_id: None,
                    thread_id: thread.map(|t| t.parse()).transpose()?,
                    cwd,
                    cols: 120,
                    rows: 32,
                    command: None,
                    root_id: None,
                })
                .await?;
            client.call::<TerminalsSubscribe>(TerminalsSubscribeParams { terminal_id: info.id, replay: true }).await?;
            let mut line = command.join(" ");
            line.push('\n');
            client.call::<TerminalsInput>(TerminalsInputParams { terminal_id: info.id, data: b64.encode(line.as_bytes()) }).await?;
            stream_terminal(client, info.id, Some(std::time::Duration::from_secs(seconds))).await?;
            let _ = client.call::<TerminalsClose>(TerminalsCloseParams { terminal_id: info.id }).await;
        }
        T::Close { terminal } => {
            client.call::<TerminalsClose>(TerminalsCloseParams { terminal_id: terminal.parse()? }).await?;
            println!("closed");
        }
    }
    Ok(())
}

async fn stream_terminal(client: &Client, id: TerminalId, limit: Option<std::time::Duration>) -> Result<()> {
    use base64::Engine;
    let mut notes = client.notifications.lock().await;
    let mut stdout = std::io::stdout();
    let deadline = limit.map(|d| tokio::time::Instant::now() + d);
    loop {
        let next = match deadline {
            Some(dl) => match tokio::time::timeout_at(dl, notes.next()).await {
                Ok(n) => n,
                Err(_) => break,
            },
            None => notes.next().await,
        };
        let Some(n) = next else { break };
        match n.method.as_str() {
            m if m == TERMINAL_OUTPUT_NOTIFICATION => {
                let Ok(p) = serde_json::from_value::<TerminalOutputNotification>(n.params) else { continue };
                if p.terminal_id != id {
                    continue;
                }
                if let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(&p.data) {
                    stdout.write_all(&bytes)?;
                    stdout.flush()?;
                }
            }
            m if m == TERMINAL_EXITED_NOTIFICATION => {
                let Ok(p) = serde_json::from_value::<TerminalExitedNotification>(n.params) else { continue };
                if p.terminal_id == id {
                    eprintln!("\n[terminal exited{}]", p.exit_code.map(|c| format!(" with code {c}")).unwrap_or_default());
                    break;
                }
            }
            _ => {}
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn usage_with(input: u64, cached_read: u64, cached_write: u64, output: u64) -> Usage {
        Usage {
            input_tokens: input,
            output_tokens: output,
            cache_read_tokens: cached_read,
            cache_write_tokens: cached_write,
            ..Usage::default()
        }
    }

    #[test]
    fn completed_turn_line_shows_cached_part_and_price() {
        let line = turn_line(StopReason::Completed, &usage_with(6_000, 32_000, 2_000, 3_240), Some(0.123_45), 1_500);
        assert_eq!(line, "\n  ✓ Completed  6000in (34000 cached)/3240out tokens  1.5s  $0.1235");
    }

    #[test]
    fn interrupted_turn_line_marks_figures_partial_and_unpriced() {
        let line = turn_line(StopReason::Interrupted, &usage_with(100, 40, 0, 10), None, 500);
        assert_eq!(line, "\n  ✓ Interrupted  100in (40 cached)/10out tokens (partial)  0.5s  not priced");
    }

    #[test]
    fn failed_turn_line_keeps_partial_figures() {
        let line = failed_turn_line("provider stopped", &usage_with(100, 0, 0, 10), None, 250);
        assert_eq!(line, "\n  ✗ provider stopped  100in (0 cached)/10out tokens (partial)  0.2s  not priced");
    }

    #[test]
    fn usage_table_marks_partial_turns_per_row_and_total() {
        let row = UsageRow {
            key: "model-a".to_string(),
            turns: 4,
            unmeasured_turns: 1,
            partial_turns: 2,
            usage: usage_with(1_000, 300, 100, 200),
            cost_usd: 0.0,
            unpriced: true,
            ..UsageRow::default()
        };
        let total = UsageRow {
            key: "total".to_string(),
            turns: 5,
            partial_turns: 1,
            usage: usage_with(2_000, 300, 100, 400),
            cost_usd: 1.5,
            ..UsageRow::default()
        };
        let table = usage_table(&UsageSummaryResult { rows: vec![row], total, unreadable_turns: 0, machines: Vec::new() });
        let lines: Vec<&str> = table.lines().collect();
        assert!(lines[0].contains("turns") && lines[0].contains("cache") && lines[0].contains("cost"), "{table}");
        assert!(lines[1].contains("— (unpriced) (1 turn without usage) (2 partial turns)"), "{table}");
        assert!(lines[2].contains("$1.50 (1 partial turn)"), "{table}");
        assert!(!table.contains("could not be read"), "{table}");
    }

    #[test]
    fn usage_table_names_unreadable_turns_once_with_the_right_number() {
        let total = UsageRow { key: "total".to_string(), turns: 1, ..UsageRow::default() };
        let one = usage_table(&UsageSummaryResult { rows: Vec::new(), total: total.clone(), unreadable_turns: 1, machines: Vec::new() });
        assert!(one.contains("1 turn could not be read. Totals may be low. Update Koko to include it."), "{one}");
        let many = usage_table(&UsageSummaryResult { rows: Vec::new(), total, unreadable_turns: 3, machines: Vec::new() });
        assert!(many.contains("3 turns could not be read. Totals may be low. Update Koko to include them."), "{many}");
    }
}
