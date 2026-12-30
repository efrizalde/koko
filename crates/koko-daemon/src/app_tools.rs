//! Thread-bound, read-only tools exposed directly to capable agent harnesses.
//!
//! These are deliberately not RPC methods. The orchestrator supplies the
//! owning thread id from the live driver session and this module never accepts
//! a caller-selected thread, project, or working directory.

use std::path::Path;

use anyhow::{Result, anyhow, bail, ensure};
use koko_git::Repo;
use koko_protocol::*;
use koko_store::Store;
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::terminal::TerminalManager;

pub(crate) const MAX_ARGUMENT_BYTES: usize = 64 * 1024;
pub(crate) fn argument_limit(name: &str) -> usize {
    if matches!(name, "koko_html_preview" | "koko_html_publish") { 768 * 1024 } else { MAX_ARGUMENT_BYTES }
}
pub(crate) const MAX_RESULT_BYTES: usize = 256 * 1024;
pub(crate) const REQUEST_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(15);
pub(crate) const MAX_CONCURRENT_REQUESTS: usize = 4;

const MAX_FILE_BYTES: u64 = 128 * 1024;
const MAX_TERMINAL_BYTES: usize = 64 * 1024;
const MAX_DIFF_PATCH_BYTES: usize = 192 * 1024;
const MAX_FILE_ENTRIES: usize = 500;
const MAX_RUNTIME_TASKS: usize = 200;
const MAX_TERMINALS: usize = 100;

/// Native tools spare the model UUID bookkeeping. A transport retry uses the
/// same operation; an optional readable key also survives a model-level retry.
/// The public RPC contract still requires explicit UUID operation IDs.
pub(crate) fn prepare_native_operation(
    thread_id: ThreadId,
    session_id: uuid::Uuid,
    turn_id: TurnId,
    call_id: &str,
    name: &str,
    arguments: &mut Value,
) -> Result<Option<OperationId>> {
    if !matches!(
        name,
        "koko_thread_send"
            | "koko_agent_delegate"
            | "koko_agent_cancel"
            | "koko_thread_interrupt"
            | "koko_note_create"
            | "koko_note_append"
            | "koko_note_update"
            | "koko_task_create"
            | "koko_task_update"
            | "koko_task_claim"
    ) {
        return Ok(None);
    }
    let object = arguments.as_object_mut().ok_or_else(|| anyhow!("tool arguments must be an object"))?;
    let request_key = object.remove("request_key");
    if let Some(value) = object.get("operation_id").filter(|value| !value.is_null()) {
        ensure!(request_key.as_ref().is_none_or(Value::is_null), "Use request_key or operation_id, not both.");
        let id = value.as_str().and_then(|value| uuid::Uuid::parse_str(value).ok()).ok_or_else(|| {
            anyhow!(
                "operation_id must be a UUID. Omit it to let Koko handle retries, or use a short request_key; no shell command is needed."
            )
        })?;
        return Ok(Some(id));
    }
    let identity = match request_key.filter(|value| !value.is_null()) {
        Some(value) => {
            let key = value.as_str().map(str::trim).filter(|key| !key.is_empty() && key.len() <= 128).ok_or_else(|| {
                anyhow!("request_key must be a non-empty label of at most 128 bytes. Reuse it only for the same operation.")
            })?;
            json!(["koko-native-key-v1", thread_id, name, key])
        }
        None => json!(["koko-native-call-v1", thread_id, session_id, turn_id, name, call_id]),
    };
    let digest = Sha256::digest(serde_json::to_vec(&identity)?);
    let mut bytes: [u8; 16] = digest[..16].try_into().expect("SHA-256 contains 16 bytes");
    bytes[6] = (bytes[6] & 0x0f) | 0x80;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let id = uuid::Uuid::from_bytes(bytes);
    object.insert("operation_id".into(), json!(id));
    Ok(Some(id))
}

#[derive(Clone)]
pub(crate) struct AppTools {
    store: Store,
    terminals: TerminalManager,
}

impl AppTools {
    pub(crate) fn terminals(&self) -> Vec<koko_protocol::methods::TerminalInfo> {
        self.terminals.list(None)
    }

    pub(crate) fn terminal_manager(&self) -> &TerminalManager {
        &self.terminals
    }

    pub(crate) fn new(store: Store, terminals: TerminalManager) -> Self {
        Self { store, terminals }
    }

    pub(crate) async fn execute(&self, thread_id: ThreadId, name: &str, arguments: Value) -> Result<Value> {
        ensure!(serde_json::to_vec(&arguments)?.len() <= MAX_ARGUMENT_BYTES, "tool arguments exceed the 64 KiB limit");
        ensure!(arguments.is_object(), "tool arguments must be a JSON object");

        let value = match name {
            "koko_thread_context" => self.thread_context(thread_id, parse(arguments)?),
            "koko_workspace_diff" => self.workspace_diff(thread_id, parse(arguments)?).await,
            "koko_read_file" => self.read_file(thread_id, parse(arguments)?).await,
            "koko_list_files" => self.list_files(thread_id, parse(arguments)?).await,
            "koko_runtime_tasks" => self.runtime_tasks(thread_id, parse(arguments)?),
            "koko_list_terminals" => self.list_terminals(thread_id, parse(arguments)?),
            "koko_read_terminal" => self.read_terminal(thread_id, parse(arguments)?),
            "koko_threads_search" => {
                let args = parse(arguments)?;
                let tools = self.clone();
                tokio::task::spawn_blocking(move || tools.threads_search(thread_id, args)).await?
            }
            "koko_thread_read" => {
                let args = parse(arguments)?;
                let tools = self.clone();
                tokio::task::spawn_blocking(move || tools.thread_read(args)).await?
            }
            _ => bail!("unknown Koko app tool: {name}"),
        }?;
        ensure!(serde_json::to_vec(&value)?.len() <= MAX_RESULT_BYTES, "tool result exceeds the 256 KiB limit");
        Ok(value)
    }

    fn thread_context(&self, thread_id: ThreadId, _args: EmptyArgs) -> Result<Value> {
        let thread = self.thread(thread_id)?;
        let project = self.store.project_get(thread.project_id)?.ok_or_else(|| anyhow!("owning project no longer exists"))?;
        let notes = self.store.thread_notes(thread_id)?;
        // The tasks this thread is a run of, if any: one, or several for a combined run.
        let tasks: Vec<Value> = self
            .store
            .task_runs_for_thread(thread_id)?
            .into_iter()
            .filter_map(|(task_id, number)| self.store.task_item_get(task_id).ok().flatten().map(|task| (task, number)))
            .map(|(task, number)| {
                json!({
                    "id": task.id, "key": task.key, "title": task.title, "status": task.status, "run_number": number,
                    "link": format!("koko://task/{}", task.id),
                    "markdown": markdown_link(&format!("{} {}", task.key, task.title), &format!("koko://task/{}", task.id)),
                })
            })
            .collect();
        let task = tasks.first().cloned();
        Ok(json!({
            "thread": {
                "id": thread.id,
                "title": thread.title,
                "status": thread.status,
                "provider": thread.provider.kind,
                "model": thread.model,
                "effort": thread.effort,
                "permission_mode": thread.permission_mode,
                "cwd": thread.cwd,
                "worktree": thread.worktree,
                "parent_thread_id": thread.parent_thread_id,
                "read_only": thread.read_only,
                "coordinator_project_id": thread.coordinator_project_id,
            },
            "project": {
                "id": project.id,
                "name": project.name,
                "path": project.path,
                "is_git": project.is_git,
                "worktrees_default": project.worktrees_default,
            },
            "notes": notes,
            "task": task,
            "tasks": tasks,
            "delegation": {
                "available": true,
                "guidance": "Use koko_threads_search and koko_thread_read to inspect prior chats without waking them. Use koko_thread_send to message another thread (queue or steer; questions get replies; held messages need the user). Use koko_agent_delegate to hand work to an agent on any installed harness and model, and end your turn so its result wakes you. Harness-native subagents suit quick same-harness work."
            }
        }))
    }

    fn threads_search(&self, caller_thread_id: ThreadId, args: ThreadSearchArgs) -> Result<Value> {
        let caller = self.thread(caller_thread_id)?;
        let requested_project = args.project_id.unwrap_or(caller.project_id);
        let project_id = (!args.all_projects).then_some(requested_project);
        let preferred_project_id = args.all_projects.then_some(requested_project);
        Ok(serde_json::to_value(self.store.search_thread_history(
            project_id,
            preferred_project_id,
            args.query.as_deref(),
            &koko_store::ThreadSearchFilters { include_archived: args.include_archived, ..Default::default() },
            args.cursor.as_deref(),
            args.limit.unwrap_or(50),
        )?)?)
    }

    fn thread_read(&self, args: ThreadReadArgs) -> Result<Value> {
        Ok(serde_json::to_value(self.store.read_thread_history(
            args.thread_id,
            args.before_seq,
            args.through_seq,
            args.limit.unwrap_or(100),
            args.message_seq,
            args.text_offset,
        )?)?)
    }

    async fn workspace_diff(&self, thread_id: ThreadId, args: WorkspaceDiffArgs) -> Result<Value> {
        let thread = self.thread(thread_id)?;
        ensure_relative_path(args.path.as_deref())?;
        if crate::orchestrator::group_git::is_group(&thread) {
            let caps = crate::orchestrator::group_git::DiffCaps { files: MAX_FILE_ENTRIES, patch_bytes: MAX_DIFF_PATCH_BYTES };
            let diff = crate::orchestrator::group_git::group_diff(
                &self.store,
                &thread,
                args.turn_id,
                args.include_patch,
                args.path.as_deref(),
                caps,
            )
            .await?;
            return serde_json::to_value(diff).map_err(Into::into);
        }
        let repo = Repo::new(&thread.cwd);
        let checkpoint = match args.turn_id {
            Some(turn_id) => {
                let checkpoint = match self.store.checkpoint_get(thread_id, turn_id)? {
                    Some(checkpoint) => checkpoint,
                    None => {
                        ensure!(self.store.checkpoint_owner(turn_id)?.is_none(), "that checkpoint belongs to another thread");
                        bail!("no checkpoint for that turn");
                    }
                };
                Some(checkpoint)
            }
            None => None,
        };
        ensure!(Repo::check(Path::new(&thread.cwd)).await?, "project is not a git repository");
        let (from, to) = match checkpoint {
            Some(checkpoint) => {
                let to = match checkpoint.after {
                    Some(after) => after,
                    None => repo.snapshot("koko app-tool diff (in progress)").await?,
                };
                (checkpoint.before, to)
            }
            None => {
                let first = self
                    .store
                    .checkpoints_for_thread(thread_id)?
                    .into_iter()
                    .next()
                    .ok_or_else(|| anyhow!("thread has no checkpoints yet"))?;
                (first.before, repo.snapshot("koko app-tool diff (now)").await?)
            }
        };
        let mut diff = repo.diff_with_options(&from, &to, args.include_patch, args.path.as_deref()).await?;
        if let Some(head) = diff.head.as_mut() {
            head.expect_branch(thread.worktree.as_ref().map(|w| w.branch.as_str()));
        }
        if diff.files.len() > MAX_FILE_ENTRIES {
            diff.files.truncate(MAX_FILE_ENTRIES);
            diff.patch_truncated = true;
        }
        if truncate_utf8(&mut diff.patch, MAX_DIFF_PATCH_BYTES) {
            diff.patch_truncated = true;
        }
        serde_json::to_value(diff).map_err(Into::into)
    }

    async fn read_file(&self, thread_id: ThreadId, args: ReadFileArgs) -> Result<Value> {
        let thread = self.thread(thread_id)?;
        ensure!(!args.path.is_empty(), "path is required");
        ensure_relative_path(Some(&args.path))?;
        let max_bytes = args.max_bytes.unwrap_or(MAX_FILE_BYTES).clamp(1, MAX_FILE_BYTES);
        Ok(serde_json::to_value(crate::files::read_file(Path::new(&thread.cwd), &args.path, max_bytes, None).await?)?)
    }

    async fn list_files(&self, thread_id: ThreadId, args: ListFilesArgs) -> Result<Value> {
        let thread = self.thread(thread_id)?;
        ensure_relative_path(args.path.as_deref())?;
        let mut entries = crate::files::list_dir(Path::new(&thread.cwd), args.path.as_deref().unwrap_or("")).await?;
        let truncated = entries.len() > MAX_FILE_ENTRIES;
        entries.truncate(MAX_FILE_ENTRIES);
        Ok(json!({ "entries": entries, "truncated": truncated }))
    }

    fn runtime_tasks(&self, thread_id: ThreadId, _args: EmptyArgs) -> Result<Value> {
        self.thread(thread_id)?;
        let mut tasks = self.store.runtime_tasks_for_thread(thread_id)?;
        let truncated = tasks.len() > MAX_RUNTIME_TASKS;
        tasks.truncate(MAX_RUNTIME_TASKS);
        Ok(json!({ "tasks": tasks, "truncated": truncated }))
    }

    fn list_terminals(&self, thread_id: ThreadId, _args: EmptyArgs) -> Result<Value> {
        self.thread(thread_id)?;
        let mut terminals = self.terminals.list(Some(thread_id));
        let truncated = terminals.len() > MAX_TERMINALS;
        terminals.truncate(MAX_TERMINALS);
        Ok(json!({ "terminals": terminals, "truncated": truncated }))
    }

    fn read_terminal(&self, thread_id: ThreadId, args: ReadTerminalArgs) -> Result<Value> {
        self.thread(thread_id)?;
        let terminal = self.terminals.get(args.terminal_id).ok_or_else(|| anyhow!("terminal not found"))?;
        let info = terminal.info();
        ensure!(info.thread_id == Some(thread_id), "terminal belongs to another thread");
        let (_, bytes) = terminal.subscribe_output(true);
        let max_bytes = args.max_bytes.unwrap_or(MAX_TERMINAL_BYTES).clamp(1, MAX_TERMINAL_BYTES);
        let start = bytes.len().saturating_sub(max_bytes);
        let content = String::from_utf8_lossy(&bytes[start..]).into_owned();
        Ok(json!({ "terminal": info, "content": content, "truncated": start > 0 }))
    }

    fn thread(&self, thread_id: ThreadId) -> Result<koko_protocol::Thread> {
        self.store.thread_get(thread_id)?.ok_or_else(|| anyhow!("owning thread no longer exists"))
    }
}

/// A ready-made Markdown link for a note or task, so agents never paste a raw
/// `koko://` URI. Brackets and backslashes in the label are escaped and line
/// breaks become spaces, so a title cannot end the link early.
pub(crate) fn markdown_link(label: &str, uri: &str) -> String {
    let mut escaped = String::with_capacity(label.len());
    for ch in label.trim().chars() {
        match ch {
            '[' | ']' | '\\' => {
                escaped.push('\\');
                escaped.push(ch);
            }
            '\n' | '\r' | '\t' => escaped.push(' '),
            _ => escaped.push(ch),
        }
    }
    format!("[{escaped}]({uri})")
}

pub(crate) fn native_tool_definitions() -> Vec<koko_drivers::NativeToolDefinition> {
    use koko_drivers::NativeToolDefinition;
    let object = |properties: Value, required: &[&str]| {
        json!({
            "type": "object", "additionalProperties": false, "properties": properties, "required": required
        })
    };
    let mut definitions = vec![
        NativeToolDefinition { name: "koko_html_preview".into(), description: "Preview a self-contained interactive HTML reply in Koko's isolated headless browser. Returns a PNG screenshot, contentHeight and bounded console logs/exceptions with page.html stack traces. Use console.log for checks and iterate before koko_html_publish. First preview installs a checksum-pinned browser (~120 MB); retry in a minute if installing. Publication needs no browser. Inline styles/scripts and remote HTTPS CDN resources work. Absolute local image paths in HTML, CSS url() and JS strings are embedded (10 MiB/image, 25 MiB prepared page). Preview reports missing images; publish requires them. Width defaults to 728; use 390 to check narrow layouts. Active-theme CSS variables and layout follow koko_html_publish.".into(), input_schema: object(json!({"html":{"type":"string","minLength":1,"maxLength":512000},"width":{"type":"integer","minimum":240,"maximum":1600},"appearance":{"type":"string","enum":["dark","light"]}}), &["html"]) },
        NativeToolDefinition { name: "koko_html_publish".into(), description: "Publish a finished, self-contained interactive HTML chart, table, diagram, collage or mockup inline in this thread before the final written reply. Use visuals when requested or useful for explanation. Preview with koko_html_preview first. Source and embedded absolute local images persist independently of workspace cleanup (512,000-byte input, 10 MiB/image, 25 MiB prepared page). Scripts run in an isolated sandbox, without Koko credentials. requestAnimationFrame, intervals and animations pause while offscreen. Custom timer loops should listen for the koko-visibility event and use event.detail.visible to pause and resume. Remote HTTPS scripts/styles/fonts and HTTP(S) images may load. Pages receive live light/dark/custom-theme variables: --background, --foreground, --card, --muted, --muted-foreground, --border, --input, --ring, --primary, --primary-foreground, --accent, --accent-foreground, --destructive, --warning, --success, --chart-1 through --chart-6, --font-sans, --font-mono, --radius. Use var() rather than fixed page colors. The page is borderless, transparent and aligned with the reply column (736px default): paint no page background, outer card or horizontal padding. Koko shows title in a caption under the page, so don't repeat it as a heading. The page is live inline and its frame fits its content (up to 20,000px), so the reader scrolls the chat through it; the wheel reaches the page only over its own scroll areas. Use fluid width, fixed chart heights and content-driven height. Viewport height units (vh, svh, lvh, dvh) are refused, and height:100% on html or body loops; don't put the main content in an inner scrolling box. height is optional: the first paint before the page measures itself. The reader sees the page: add only information it does not say in the final reply. To ask the reader to choose or tune something, set await_answer: true with answer_schema (JSON Schema of the answer, e.g. {type:object, properties:{layout:{enum:[A,B,C]}}, required:[layout]}) and optional timeout_seconds (default 900, 30-3600). The call then waits. As the reader chooses, the page calls koko.answer.draft(value, {label: \"Layout B\"}) (koko.answer.clear() to unset); Koko draws the send button, so don't draw one. Listen for the koko-answer-state event (detail.state: waiting, sending, answered, replied, skipped, timed_out; detail.answer when answered) to show the chosen state. Result: {status: answered (with answer, label), replied (the reader typed reply instead), skipped, cancelled or timed_out}. Ask at most one visual question per turn.".into(), input_schema: object(json!({"html":{"type":"string","minLength":1,"maxLength":512000},"title":{"type":"string","minLength":1,"maxLength":200},"height":{"type":"integer","minimum":80,"maximum":20000,"description":"Optional first-paint height before the page measures itself."},"await_answer":{"type":"boolean","description":"Wait for the reader's answer before returning."},"answer_schema":{"type":"object","description":"JSON Schema the answer must match."},"timeout_seconds":{"type":"integer","minimum":30,"maximum":3600,"description":"How long to wait for the answer. Default 900."}}), &["html","title"]) },
        NativeToolDefinition { name: "koko_preview_open".into(), description: "Show a web page or local HTML file in Koko's Preview panel beside this chat. Use it after starting a dev server (target \"http://localhost:5173\") or writing an HTML mockup (target \"mockups/index.html\", relative to your working folder, or an absolute path). Mockups load their relative CSS, JS, images and fonts; use relative paths, not root-absolute ones. Files outside your working folder ask the user first. Web pages outside localhost open in the user's browser instead. Returns whether the panel showed it.".into(), input_schema: object(json!({"target":{"type":"string","minLength":1,"maxLength":2048},"title":{"type":"string","maxLength":120}}), &["target"]) },
        NativeToolDefinition { name: "koko_thread_context".into(), description: "Read the active Koko thread, project, user notes, the task this thread runs (if any), and available harness/profile/model/effort choices. Use these choices when selecting a worker; a loading catalog refreshes in the background.".into(), input_schema: object(json!({}), &[]) },
        NativeToolDefinition { name: "koko_workspace_diff".into(), description: "Read the active thread worktree diff. The result names the branch actually checked out in the worktree, read from git at call time (or the commit HEAD is detached at), and flags it plainly when that differs from the branch recorded for the thread: surface a mismatch instead of attributing the changes to the recorded branch. Group threads report the branch state per member repository.".into(), input_schema: object(json!({"turn_id":{"type":["string","null"],"format":"uuid"},"path":{"type":["string","null"]},"include_patch":{"type":"boolean"}}), &[]) },
        NativeToolDefinition { name: "koko_read_file".into(), description: "Read a relative file in the active thread workspace.".into(), input_schema: object(json!({"path":{"type":"string"},"max_bytes":{"type":"integer","minimum":1}}), &["path"]) },
        NativeToolDefinition { name: "koko_list_files".into(), description: "List a relative directory in the active thread workspace.".into(), input_schema: object(json!({"path":{"type":["string","null"]}}), &[]) },
        NativeToolDefinition { name: "koko_runtime_tasks".into(), description: "Read provider-owned runtime tasks for the active thread.".into(), input_schema: object(json!({}), &[]) },
        NativeToolDefinition { name: "koko_list_terminals".into(), description: "List terminals owned by the active thread.".into(), input_schema: object(json!({}), &[]) },
        NativeToolDefinition { name: "koko_read_terminal".into(), description: "Read recent output from a terminal owned by the active thread.".into(), input_schema: object(json!({"terminal_id":{"type":"string","format":"uuid"},"max_bytes":{"type":"integer","minimum":1}}), &["terminal_id"]) },
        NativeToolDefinition { name: "koko_threads_search".into(), description: "Find current, old, or archived Koko threads. Defaults to this project; pass an explicit project_id or all_projects to search other projects on this daemon. This is read-only and never wakes a thread.".into(), input_schema: object(json!({"project_id":{"type":["string","null"],"format":"uuid"},"all_projects":{"type":"boolean"},"query":{"type":["string","null"]},"include_archived":{"type":"boolean"},"cursor":{"type":["string","null"]},"limit":{"type":"integer","minimum":1,"maximum":100}}), &[]) },
        NativeToolDefinition { name: "koko_thread_read".into(), description: "Read bounded persisted messages from any thread on this daemon with source attribution. This never starts, resumes, or wakes its provider. To continue a truncated message, pass the returned through_seq and message_seq, and set text_offset to next_text_offset.".into(), input_schema: object(json!({"thread_id":{"type":"string","format":"uuid"},"before_seq":{"type":["integer","null"]},"through_seq":{"type":["integer","null"]},"message_seq":{"type":["integer","null"]},"text_offset":{"type":["integer","null"],"minimum":0},"limit":{"type":"integer","minimum":1,"maximum":200}}), &["thread_id"]) },
        NativeToolDefinition { name: "koko_thread_rename".into(), description: "Rename this thread, the one you are running in. It takes no thread_id here, so it cannot rename another thread. Use it when the user asks for a better title, or when the goal of the thread has clearly changed and the title no longer matches the work; do not rename routinely or as you go. Keep the title short and specific. If the user set the current title by hand, the call is refused unless user_requested is true, and that is only for a rename the user explicitly asked for. To rename a thread on another machine, pass machine with that thread's thread_id; that machine's rules then apply.".into(), input_schema: object(json!({"title":{"type":"string","minLength":1,"maxLength":80,"description":"The new title, at most 80 characters."},"user_requested":{"type":["boolean","null"],"description":"True only when the user explicitly asked for this rename. Needed to replace a title the user set by hand."}}), &["title"]) },
        NativeToolDefinition { name: "koko_schedule_list".into(), description: "List the schedules for this project, read-only: name, prompt in brief, on, off, or waiting for approval, timing in words with its time zone, next run, the computer that keeps it, agent, model, permission mode, and recent runs with outcomes. A proposal waiting from this thread is marked waiting_from_this_thread, so revise it with koko_schedule_propose and its schedule_id instead of proposing a second one. Schedules kept on another computer are included when it can be read; one that cannot is named in unavailable, and complete is false, so never claim none exists then. Call this before proposing, pausing or deleting, and to answer what is scheduled. It creates, approves, and changes nothing.".into(), input_schema: object(json!({}), &[]) },
        NativeToolDefinition { name: "koko_schedule_propose".into(), description: "Propose a recurring or one-time schedule for this project: a prompt Koko runs on your harness at set times, each run in a thread the user can open. Only propose; the user reviews and approves it in Koko's Schedules before it ever runs, and no tool can approve, turn on, edit or run it. Pausing or deleting an existing schedule is koko_schedule_pause or koko_schedule_delete. Call koko_schedule_list first to check for a duplicate or a proposal already waiting. Offer a schedule once, when the user asks for something to happen regularly or the same request keeps coming back; never propose routinely. Write a prompt that stands on its own: the next run starts without this conversation. A thread keeps one proposal waiting at a time; to change it, pass its schedule_id. If the user deleted one proposed here, the call is refused unless user_requested is true, which is only for a schedule the user explicitly asked for.".into(), input_schema: object(json!({"name":{"type":["string","null"],"maxLength":80,"description":"A short name. Default: the prompt's first line."},"prompt":{"type":"string","minLength":1,"description":"What each run asks the agent to do, complete on its own."},"timing":{"type":"object","description":"When it runs. One of: {\"kind\":\"daily\",\"time\":\"HH:MM\"}, {\"kind\":\"weekly\",\"days\":[1,3],\"time\":\"HH:MM\"} (0 is Sunday), {\"kind\":\"every_hours\",\"hours\":6,\"from\":\"<RFC 3339>\"}, {\"kind\":\"after_finish\",\"minutes\":30}, {\"kind\":\"cron\",\"expr\":\"0 9 * * 1-5\"} or {\"kind\":\"once\",\"at\":\"<RFC 3339>\"}.","required":["kind"]},"time_zone":{"type":["string","null"],"description":"IANA zone for daily, weekly and cron times, such as Asia/Jakarta. Default: this computer's."},"runs_on":{"enum":["this_computer","any_computer",null],"description":"this_computer (default) or any_computer that has the project."},"thread_policy":{"enum":["new_each","continue","fresh_session",null],"description":"new_each (default): every run starts its own thread. continue: runs share one thread. fresh_session: one thread, a new session each run."},"delivery":{"enum":["queue","steer_or_start",null],"description":"For thread_policy continue only: what a run does when that thread is busy. queue (default) waits behind the turn in progress. steer_or_start joins the running turn when that is safe and queues otherwise. Ask for it only when a late run would be useless, such as a monitor."},"model":{"type":["string","null"],"description":"Default: this thread's model."},"effort":{"type":["string","null"],"description":"Default: this thread's effort."},"permission_mode":{"enum":["supervised","accept-edits","auto","full-access",null],"description":"Default supervised. Ask for more only when the runs need it; the user sees it before approving."},"schedule_id":{"type":["string","null"],"description":"To revise the proposal still waiting in this thread: its schedule_id."},"user_requested":{"type":["boolean","null"],"description":"True only when the user explicitly asked for this schedule. Needed after they deleted one proposed here."}}), &["prompt","timing"]) },
        NativeToolDefinition { name: "koko_schedule_pause".into(), description: "Pause an existing schedule from koko_schedule_list, by its schedule_id and the kept_on machine_id it shows (omit machine_id when it is kept on this computer). Pausing needs no approval: the next timer run will not happen, a run already going is stopped where it can be reached, and it stays off until the user resumes it in Schedules. Only a schedule whose permission mode is no wider than this thread's can be paused; a wider one is refused and left as it is. A schedule kept on another computer is paused there; an offline or too-old keeper is named and nothing changes. No tool can resume, edit, approve or run a schedule.".into(), input_schema: object(json!({"schedule_id":{"type":"string","format":"uuid","description":"The schedule_id from koko_schedule_list."},"machine_id":{"type":["string","null"],"description":"The kept_on machine_id from koko_schedule_list. Omit when kept on this computer."}}), &["schedule_id"]) },
        NativeToolDefinition { name: "koko_schedule_delete".into(), description: "Delete an existing schedule from koko_schedule_list, by its schedule_id and the kept_on machine_id it shows (omit machine_id when it is kept on this computer). It stops at once, will not run again, and its run history is removed; threads its past runs started stay. There is no undo, so delete only when the user asked. Only a schedule whose permission mode is no wider than this thread's can be deleted; a wider one is refused and left as it is. Deleting a proposal still waiting for approval declines it. A schedule kept on another computer is deleted there; an offline or too-old keeper is named and nothing changes.".into(), input_schema: object(json!({"schedule_id":{"type":"string","format":"uuid","description":"The schedule_id from koko_schedule_list."},"machine_id":{"type":["string","null"],"description":"The kept_on machine_id from koko_schedule_list. Omit when kept on this computer."}}), &["schedule_id"]) },
        NativeToolDefinition { name: "koko_thread_snooze".into(), description: "Snooze this thread, the one you are running in, so it leaves the user's active list until it wakes. Pass until as an ISO 8601 time for a deadline, omit it to snooze indefinitely (no end time, matching the menu), or pass wake: true to wake it now. It wakes early on an approval, a question, a failure or a new message, and at its deadline it resurfaces as unread. Use it when the user asks to be reminded later or to set this thread aside; do not snooze routinely. To snooze a thread on another machine, pass machine with that thread's thread_id.".into(), input_schema: object(json!({"until":{"type":["string","null"],"format":"date-time","description":"When the thread wakes, ISO 8601. Omit or null for indefinitely."},"wake":{"type":["boolean","null"],"description":"True wakes the thread now instead of snoozing it."}}), &[]) },
        NativeToolDefinition { name: "koko_thread_send".into(), description: concat!(
            "Send a message to another Koko thread: a progress update, an instruction, a question or a reply. The recipient sees who sent it and keeps its own project, workspace and permissions. ",
            "purpose \"message\" (default) needs no answer. \"question\" asks for one: end your turn and the reply wakes you, or set wait_for_reply to block up to 60 seconds for it (a timeout is normal, the reply still arrives later). ",
            "\"reply\" answers a question you received: pass its id as reply_to. If you do not reply, your final message of that turn is sent back automatically. ",
            "delivery \"queue\" (default) lets the recipient read it when it is idle or finishes its turn; \"steer\" puts it into a running turn when the recipient's harness supports that and queues otherwise. ",
            "A message to a thread with broader permissions than yours is held until the user approves it in that thread (delivered_as \"held\"); do not resend it. ",
            "Messaging a finished agent you delegated work to reopens it, and you are notified again when it finishes. ",
            "Two threads can exchange at most 16 messages before a person writes in either, so do not ping-pong. ",
            "Provider subagent threads are read-only (listings mark them read_only): a send to one is refused with a typed error naming its parent thread, so send there instead."
        ).into(), input_schema: object(json!({
            "operation_id":{"type":"string","format":"uuid"}, "thread_id":{"type":"string","format":"uuid","description":"The thread to message (the id in @thread[<id>])."},
            "body":{"type":"string","description":"The message. Be self-contained: the recipient sees only this."},
            "purpose":{"enum":["message","question","reply",null]}, "reply_to":{"type":["string","null"],"format":"uuid","description":"purpose reply only: the id of the question you are answering."},
            "delivery":{"enum":["queue","steer",null]}, "wait_for_reply":{"type":["boolean","null"],"description":"purpose question only: wait for the answer inside this call."},
            "timeout_ms":{"type":["integer","null"],"minimum":1000,"maximum":60000,"description":"wait_for_reply only; default 55000, at most 60000."}
        }), &["operation_id","thread_id","body"]) },
    ];
    definitions.extend(agent_tool_definitions());
    definitions.extend(crate::orchestrator::child_question_tool_definitions());
    definitions.extend(notes_tasks_tool_definitions());
    definitions.push(crate::project_map::tool_definition());
    definitions.push(crate::secrets::tool_definition());
    definitions.push(crate::pick::tool_definition());
    definitions.extend(crate::orchestrator::request_tool_definitions());
    for tool in &mut definitions {
        if tool.input_schema["properties"].get("operation_id").is_none() {
            continue;
        }
        tool.input_schema["properties"]["operation_id"] = json!({
            "type": ["string", "null"], "format": "uuid",
            "description": "Optional advanced retry UUID. Usually omit: Koko assigns this automatically."
        });
        tool.input_schema["properties"]["request_key"] = json!({
            "type": ["string", "null"], "maxLength": 128,
            "description": "Optional short unique label for this operation. Reuse for the same request on retry; choose a new label for new work. Do not also supply operation_id."
        });
        if let Some(required) = tool.input_schema["required"].as_array_mut() {
            required.retain(|value| value != "operation_id");
        }
        tool.description.push_str(" Koko handles operation IDs; omit operation_id. Use request_key for a retryable label if needed.");
    }
    definitions
}

/// Tools any thread can use to hand work to other Koko agents.
fn agent_tool_definitions() -> Vec<koko_drivers::NativeToolDefinition> {
    use koko_drivers::NativeToolDefinition;
    let object = |properties: Value, required: &[&str]| {
        json!({
            "type": "object", "additionalProperties": false, "properties": properties, "required": required
        })
    };
    let task_id = json!({"type":"string","format":"uuid","description":"The task_id koko_agent_delegate returned."});
    let timeout = json!({"type":"integer","minimum":1000,"maximum":60000,"description":"Milliseconds to wait, at most 60000 (default 55000). A timeout is a normal answer, not a failure."});
    vec![
        NativeToolDefinition {
            name: "koko_agent_capabilities".into(),
            description: "List the agent harnesses installed on this machine with their models, reasoning efforts and default model, whether each accepts steering messages mid-turn, the signed-in accounts per harness on this machine and the others (name, key, default), plus your delegation limits and how many agents you have running. Read-only. Call it before choosing a provider, model or account for koko_agent_delegate.".into(),
            input_schema: object(json!({}), &[]),
        },
        NativeToolDefinition {
            name: "koko_agent_delegate".into(),
            description: concat!(
                "Hand a self-contained task to another Koko agent. It runs as a new child thread the user can open, in any installed harness and model. ",
                "By default (mode \"async\") this returns at once: after delegating, end your turn instead of polling. Koko wakes you with a message holding every finished agent's result, batched when several finish together. ",
                "Use mode \"wait\" only for a short task whose answer you need before you can continue; it blocks up to 50 seconds (default 45), and a timeout does not stop the agent, so end your turn then. If the call itself times out or errors, retry with the same request_key: the retry returns the same agent instead of starting a second one. ",
                "The agent sees only the task text you write, not this conversation: include the goal, the files or areas involved, constraints, what to verify and what to report. Give it a concise role (implementation, research, review, design, test or general). ",
                "Agents are one-shot: for another round, delegate again with the full brief, the prior findings and any responses; do not rely on the old thread's memory. ",
                "provider, model and effort default to yours; call koko_agent_capabilities to see the choices. A child never gets more permissions than you have. ",
                "account picks the signed-in account the child runs on, on the machine that runs it; omit it for that harness's default account. Pass only an account the user named, or omit it: never spread children across accounts to stretch usage limits, which provider terms forbid. A child that runs out of limit waits for its own account's reset and continues; it never switches account. ",
                "workspace \"shared\" (default) works in your checkout and branch. The agent must not commit, stash, reset, checkout or rebase, and you integrate its edits; list owns globs (such as src/api/**) for the paths it may edit so Koko warns it when it strays onto a sibling's. ",
                "Choose workspace \"worktree\" for parallel implementers that edit overlapping code: the agent gets its own git worktree and branch (koko/<id>) seeded from your current checkout (including uncommitted changes), commits there, and its result carries the branch, base commit, commit and diffstat. If your checkout is clean, merge the branch; otherwise apply only the agent's changes with `git diff <base>..<head> | git apply --3way` so Koko's snapshot commit never lands in your history. ",
                "The number of agents running at once and the depth of delegation are limited in Settings. ",
                "Pass machine to run the agent on another machine of your network (koko_agent_capabilities lists them): it works in that machine's own checkout of this repository, a worktree starts from your current changes (sent over the network, never pushed), and an offline machine keeps the task waiting until it returns. ",
                "Prefer your harness's own subagents for quick same-harness work they can run on the model you want; use this tool for other harnesses or models, or work Koko should track and show to the user."
            ).into(),
            input_schema: object(json!({
                "operation_id": {"type":"string","format":"uuid"},
                "task": {"type":"string","description":"The complete brief. The agent sees nothing else."},
                "title": {"type":["string","null"],"description":"Short thread title; defaults to the first line of the task."},
                "role": {"enum":["implementation","research","review","design","test","general",null]},
                "provider": {"enum": ProviderKind::json_enum_or_null(),"description":"Harness; defaults to yours."},
                "model": {"type":["string","null"],"description":"Exact model id for that harness (see koko_agent_capabilities); defaults to yours on the same harness."},
                "effort": {"type":["string","null"],"description":"Reasoning effort the model supports; defaults to yours on the same harness and model."},
                "account": {"type":["string","null"],"description":"An account the user named: its name or <kind>:<email> key from koko_agent_capabilities, signed in on the machine that runs the agent. Omit for the default account."},
                "permission_mode": {"enum":["supervised","accept-edits","auto","full-access",null],"description":"Omit to inherit yours (supervised when the harness differs). It can never exceed your own."},
                "workspace": {"enum":["shared","worktree",null],"description":"shared (default) or worktree (git projects only)."},
                "owns": {"type":["array","null"],"items":{"type":"string"},"description":"Shared workspace only: globs relative to the checkout root this agent owns, such as src/api/**."},
                "mode": {"enum":["async","wait",null],"description":"async (default) or wait."},
                "timeout_ms": {"type":["integer","null"],"minimum":1000,"maximum":50000,"description":"wait mode only; default 45000, at most 50000."},
                "machine": {"type":["string","null"],"description":"Run the agent on another machine of your network: a name or id from koko_agent_capabilities. Needs a git repository. Omit to run here."},
                "project": {"type":["string","null"],"description":"With machine: which of that machine's checkouts of this repository to use when it has several (a project name or path)."}
            }), &["task"]),
        },
        NativeToolDefinition {
            name: "koko_agent_status".into(),
            description: "Read the agents you delegated: status (running, completed, failed, cancelled, interrupted), result, files touched, ownership conflicts, and for worktree agents the branch, commit and diffstat. Without task_ids it lists your most recent agents. Read-only. Prefer ending your turn; completed results wake you automatically.".into(),
            input_schema: object(json!({"task_ids":{"type":["array","null"],"items":{"type":"string","format":"uuid"}}}), &[]),
        },
        NativeToolDefinition {
            name: "koko_agent_cancel".into(),
            description: "Stop an agent you delegated, and anything it delegated in turn. Safe to repeat. Use it when the work is no longer needed or went wrong; the agent's thread stays readable.".into(),
            input_schema: object(json!({"operation_id": {"type":"string","format":"uuid"}, "task_id": task_id}), &["task_id"]),
        },
        NativeToolDefinition {
            name: "koko_agent_wait".into(),
            description: "Wait up to 60 seconds for agents you delegated to finish (all that are running when task_ids is omitted). Returns their results, or wait_timed_out when some are still working; a timeout never stops them. Prefer ending your turn instead of waiting: completed results wake you automatically.".into(),
            input_schema: object(json!({"task_ids":{"type":["array","null"],"items":{"type":"string","format":"uuid"}}, "timeout_ms": timeout}), &[]),
        },
        NativeToolDefinition {
            name: "koko_thread_interrupt".into(),
            description: "Interrupt the current turn of a thread you delegated work to (or one of its descendants), the same as pressing Stop in Koko's agents panel. Its delegation is marked cancelled. Works only on your own delegated agents.".into(),
            input_schema: object(json!({"operation_id": {"type":"string","format":"uuid"}, "thread_id": {"type":"string","format":"uuid"}}), &["thread_id"]),
        },
    ]
}

/// How agents may use the user's notes and tasks; repeated in every write tool.
const NOTES_TASKS_POLICY: &str = "Notes and tasks belong to the user: create them only when the user asks, except that you may file up to 3 follow-up tasks per turn for out-of-scope problems you notice. Always tell the user what you filed or changed, linking it with the result's `markdown` field. You cannot delete notes or tasks, or mark a task Done or Canceled; the user closes tasks. The user may be asked to approve.";

/// Tools for the user's notes and tasks. They run in the orchestrator, which owns
/// the approvals, the per-turn limit and the change notifications.
fn notes_tasks_tool_definitions() -> Vec<koko_drivers::NativeToolDefinition> {
    use koko_drivers::NativeToolDefinition;
    let object = |properties: Value, required: &[&str]| {
        json!({
            "type": "object", "additionalProperties": false, "properties": properties, "required": required
        })
    };
    let uuid = |description: &str| json!({"type":"string","format":"uuid","description":description});
    let optional_uuid = |description: &str| json!({"type":["string","null"],"format":"uuid","description":description});
    let operation = json!({"type":"string","format":"uuid"});
    let task_ref = json!({"type":"string","description":"Task key such as ADE-14, task id, or koko://task/<id> link."});
    let criterion = json!({"type":"array","items":{"type":["string","integer"]},"description":"Acceptance criteria by text, or by 1-based number from koko_task_read."});
    let priority = json!({"type":["integer","null"],"minimum":0,"maximum":4,"description":"0 none, 1 urgent, 2 high, 3 medium, 4 low."});
    let write = |text: &str| format!("{text} {NOTES_TASKS_POLICY}");
    vec![
        NativeToolDefinition { name: "koko_notes_search".into(), description: "Search the user's Koko notes by title and text, or list recent notes when query is empty. Searches every project unless project_id is given. Returns ids, titles, snippets, koko://note links, and a ready-made `markdown` link to paste into your answer; read one with koko_note_read. Read-only.".into(), input_schema: object(json!({
            "query":{"type":["string","null"]}, "project_id": optional_uuid("Only notes of this project."), "limit":{"type":"integer","minimum":1,"maximum":50}
        }), &[]) },
        NativeToolDefinition { name: "koko_note_read".into(), description: "Read one Koko note's markdown body. agent_editable is true only for notes an agent created; you may rewrite those with koko_note_update, and only append to the user's own notes. A note with project_role brief is the user's project brief: read it, but suggest changes in chat (a Coordinator proposes them with koko_coordinator_propose_brief). Read-only.".into(), input_schema: object(json!({"note_id": uuid("Note id.")}), &["note_id"]) },
        NativeToolDefinition { name: "koko_note_create".into(), description: write("Create a Koko note in this thread's project (a global note when the chat has no project, or with scope global). A project Coordinator saves the project's setup note with project_role setup."), input_schema: object(json!({
            "operation_id": operation, "title":{"type":"string"}, "body":{"type":"string","description":"Markdown."}, "scope":{"enum":["project","global",null]},
            "project_role":{"enum":["setup",null],"description":"Only a project Coordinator, once per project: how to build, run and test the project. Read it back with koko_notes_search; change it with koko_note_update."},
            "category":{"enum":["preference","decision","convention","gotcha",null],"description":"What kind of memory this is. Decision and gotcha notes are history: add dated claims with koko_note_append instead of rewriting."}
        }), &["title","body"]) },
        NativeToolDefinition { name: "koko_note_append".into(), description: write("Append markdown to a Koko note, a blank line after its current text. Without note_id it appends to this thread's own note, creating it if needed. Works on the user's notes too; use it to record findings or decisions the user wants kept. Write claims as `- YYYY-MM-DD · As of `abc1234`: what is true (`path`).`; never write 'currently' or 'now' about code without a date or commit."), input_schema: object(json!({
            "operation_id": operation, "note_id": optional_uuid("Omit for this thread's note."), "text":{"type":"string","description":"Markdown to append."},
            "category":{"enum":["preference","decision","convention","gotcha",null],"description":"Sets the note's category when it has none; a note with another category is refused."},
            "supersedes":{"type":["string","null"],"description":"An exact piece of the one line of the note this text replaces. The daemon strikes that line through and marks it superseded with today's date. Fails if no line or several lines contain it."}
        }), &["text"]) },
        NativeToolDefinition { name: "koko_note_update".into(), description: write("Replace the title or body of a note an agent created (agent_editable). The user's own notes can only be appended to with koko_note_append. Call koko_note_read first and pass its revision as expected_revision; if the note changed since, nothing is saved and you read it again."), input_schema: object(json!({
            "operation_id": operation, "note_id": uuid("Note id."), "title":{"type":["string","null"]}, "body":{"type":["string","null"],"description":"Markdown; replaces the whole body."}, "expected_revision":{"type":"integer","description":"The revision koko_note_read returned."}
        }), &["note_id","expected_revision"]) },
        NativeToolDefinition { name: "koko_tasks_list".into(), description: "List the user's Koko tasks. Defaults to open tasks (inbox, to do, running, needs review) of this thread's project plus global tasks; pass project_id for another project, status to filter (open, all, or one status), and query to match key, title, or description. Read-only.".into(), input_schema: object(json!({
            "project_id": optional_uuid("Tasks of this project (and global tasks)."), "status":{"enum":["open","all","inbox","todo","running","needs_review","done","canceled",null]}, "query":{"type":["string","null"]}, "limit":{"type":"integer","minimum":1,"maximum":200}
        }), &[]) },
        NativeToolDefinition { name: "koko_task_read".into(), description: "Read a Koko task: description, numbered acceptance criteria, linked notes, and runs (read a run's chat with koko_thread_read). agent_editable is true only for tasks an agent created. Read-only.".into(), input_schema: object(json!({"task": task_ref}), &["task"]) },
        NativeToolDefinition { name: "koko_task_create".into(), description: write("File a task in the user's Inbox, in this thread's project unless scope or project_id says otherwise. criteria become the acceptance checklist; note_ids link notes for context. At most 10 per turn."), input_schema: object(json!({
            "operation_id": operation, "title":{"type":"string"}, "description":{"type":["string","null"],"description":"Markdown."}, "criteria":{"type":"array","items":{"type":"string"}},
            "priority": priority, "scope":{"enum":["project","global",null]}, "project_id": optional_uuid("File in this project."), "note_ids":{"type":"array","items":{"type":"string","format":"uuid"}}
        }), &["title"]) },
        NativeToolDefinition { name: "koko_task_update".into(), description: write("Update a Koko task. On any task you may append to the description, check or uncheck acceptance criteria, change priority, and move it between inbox and todo while it is in one of them. Set status needs_review only from the chat running the task's latest run, while it is running, to hand your work over. Replacing the title or description works only on tasks an agent created."), input_schema: object(json!({
            "operation_id": operation, "task": task_ref, "title":{"type":["string","null"]}, "description":{"type":["string","null"],"description":"Markdown; replaces the whole description, checklist included."},
            "append":{"type":["string","null"],"description":"Markdown added to the description, above the checklist."}, "check": criterion.clone(), "uncheck": criterion, "priority": priority,
            "status":{"enum":["inbox","todo","needs_review",null]}
        }), &["task"]) },
        NativeToolDefinition { name: "koko_task_claim".into(), description: write("Link this chat to Koko tasks as their run: each task shows Running and moves to Needs review when your turn ends. Claim one task with task, or up to 10 with tasks; a list is claimed all or none. Claim only tasks the user asked you to work on. Hand a task over early with koko_task_update status needs_review. Fails when another chat's run is live or a task is closed."), input_schema: object(json!({
            "operation_id": operation, "task": task_ref.clone(), "tasks":{"type":"array","items":task_ref.clone(),"minItems":1,"maxItems":10,"description":"Several tasks to claim at once, instead of task."}
        }), &[]) },
    ]
}

pub(crate) fn parse<T: for<'de> Deserialize<'de>>(arguments: Value) -> Result<T> {
    serde_json::from_value(arguments).map_err(|error| anyhow!("invalid tool arguments: {error}"))
}

fn ensure_relative_path(path: Option<&str>) -> Result<()> {
    let Some(path) = path else { return Ok(()) };
    let path = Path::new(path);
    ensure!(!path.is_absolute(), "path must stay inside the project");
    ensure!(path.components().all(|part| matches!(part, std::path::Component::Normal(_))), "path must stay inside the project");
    Ok(())
}

fn truncate_utf8(text: &mut String, max_bytes: usize) -> bool {
    // Byte budget, grapheme-safe cut: a capped patch must not end inside a
    // cluster (flag, ZWJ sequence, combining marks).
    koko_store::text::truncate_bytes(text, max_bytes)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct EmptyArgs {}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct WorkspaceDiffArgs {
    #[serde(default)]
    turn_id: Option<TurnId>,
    #[serde(default)]
    path: Option<String>,
    #[serde(default = "default_true")]
    include_patch: bool,
}

fn default_true() -> bool {
    true
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ReadFileArgs {
    path: String,
    #[serde(default)]
    max_bytes: Option<u64>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ListFilesArgs {
    #[serde(default)]
    path: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ThreadSearchArgs {
    #[serde(default)]
    project_id: Option<ProjectId>,
    #[serde(default)]
    all_projects: bool,
    #[serde(default)]
    query: Option<String>,
    #[serde(default)]
    include_archived: bool,
    #[serde(default)]
    cursor: Option<String>,
    #[serde(default)]
    limit: Option<u32>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ThreadReadArgs {
    thread_id: ThreadId,
    #[serde(default)]
    before_seq: Option<EventSeq>,
    #[serde(default)]
    through_seq: Option<EventSeq>,
    #[serde(default)]
    message_seq: Option<EventSeq>,
    #[serde(default)]
    text_offset: Option<u64>,
    #[serde(default)]
    limit: Option<u32>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ReadTerminalArgs {
    terminal_id: koko_protocol::TerminalId,
    #[serde(default)]
    max_bytes: Option<usize>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::Utc;
    use koko_protocol::{Checkpoint, PermissionMode, Project, ProviderInstance, ProviderKind, Thread, ThreadStatus};
    use uuid::Uuid;

    #[test]
    fn the_delegate_tool_offers_every_harness() {
        let delegate = native_tool_definitions().into_iter().find(|tool| tool.name == "koko_agent_delegate").expect("delegate tool");
        let offered = delegate.input_schema["properties"]["provider"]["enum"].as_array().expect("provider enum").clone();
        for kind in ProviderKind::ALL {
            assert!(offered.contains(&kind.as_str().into()), "{} missing from koko_agent_delegate", kind.as_str());
        }
        assert!(offered.contains(&Value::Null));
    }

    #[test]
    fn markdown_links_escape_titles_that_would_end_the_link_early() {
        assert_eq!(markdown_link("ADE-12 Fix login", "koko://task/abc"), "[ADE-12 Fix login](koko://task/abc)");
        assert_eq!(markdown_link("Plan [draft] \\ v2\nnext", "koko://note/n"), "[Plan \\[draft\\] \\\\ v2 next](koko://note/n)");
        assert_eq!(markdown_link("  padded  ", "koko://note/n"), "[padded](koko://note/n)");
    }

    #[test]
    fn native_operation_retries_are_scoped_without_model_generated_uuids() {
        let thread = Uuid::now_v7();
        let session = Uuid::now_v7();
        let turn = Uuid::now_v7();
        let normalize = |thread, session, turn, call, name, mut args: Value| {
            prepare_native_operation(thread, session, turn, call, name, &mut args).unwrap().unwrap()
        };
        let name = "koko_note_create";
        let first = normalize(thread, session, turn, "call-1", name, json!({"summary":"done"}));
        assert_eq!(first, normalize(thread, session, turn, "call-1", name, json!({"summary":"done"})));
        assert_ne!(first, normalize(thread, session, turn, "call-2", name, json!({"summary":"done"})));
        assert_ne!(first, normalize(thread, session, Uuid::now_v7(), "call-1", name, json!({})));
        assert_ne!(first, normalize(Uuid::now_v7(), session, turn, "call-1", name, json!({})));
        assert_ne!(first, normalize(thread, session, turn, "call-1", "koko_note_append", json!({})));
        let key = json!({"request_key":"report-readme"});
        let keyed = normalize(thread, session, turn, "call-2", name, key.clone());
        assert_eq!(keyed, normalize(thread, Uuid::now_v7(), Uuid::now_v7(), "retry", name, key));
        assert_ne!(keyed, normalize(thread, session, turn, "call-2", name, json!({"request_key":"another-report"})));
        // Explicit IDs remain valid for clients retrying an acknowledged operation.
        assert_eq!(first, normalize(thread, session, turn, "retry", name, json!({"operation_id":first})));
        let mut malformed = json!({"operation_id":"readme-report"});
        let error = prepare_native_operation(thread, session, turn, "call", name, &mut malformed).unwrap_err();
        assert!(error.to_string().contains("no shell command is needed"));
        let mut ambiguous = json!({"operation_id":first,"request_key":"report"});
        assert!(prepare_native_operation(thread, session, turn, "call", name, &mut ambiguous).is_err());
        for tool in native_tool_definitions().iter().filter(|tool| tool.input_schema["properties"].get("operation_id").is_some()) {
            assert!(!tool.input_schema["required"].as_array().unwrap().contains(&json!("operation_id")));
            assert!(tool.input_schema["properties"].get("request_key").is_some());
        }
    }

    struct Fixture {
        root: std::path::PathBuf,
        tools: AppTools,
        store: Store,
        thread: Thread,
        other_thread: Thread,
        #[cfg(unix)]
        terminals: TerminalManager,
    }

    impl Fixture {
        fn new() -> Self {
            let root = std::env::temp_dir().join(format!("koko-app-tools-test-{}", Uuid::now_v7()));
            std::fs::create_dir_all(&root).unwrap();
            std::fs::write(root.join("inside.txt"), "safe").unwrap();
            let store = Store::open_in_memory().unwrap();
            let now = Utc::now();
            let project = Project {
                repo: None,
                repos: Vec::new(),
                id: Uuid::now_v7(),
                name: "fixture".into(),
                path: root.to_string_lossy().into(),
                is_git: false,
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
            store.project_insert(&project).unwrap();
            let make_thread = |id| Thread {
                roots: Vec::new(),
                id,
                project_id: project.id,
                title: "Fixture".into(),
                provider: ProviderInstance::default_for(ProviderKind::Pi),
                model: None,
                effort: None,
                permission_mode: PermissionMode::Supervised,
                status: ThreadStatus::Running,
                worktree: None,
                cwd: project.path.clone(),
                provider_session_id: Some("secret-provider-id".into()),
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
                snoozed_until: None,
                snoozed_indefinitely: false,
                snooze_woke_at: None,
                last_turn_attention: None,
                recap: None,
                problem: None,
                archived_with: None,
                diff_layout: None,
                interaction_mode: Default::default(),
                branch: None,
                tags: Vec::new(),
                latest_reply_preview: None,
                next_turn_target: None,
                quoted_from: None,
                comparison_group_id: None,
                read_only: false,
                subagent: None,
                delegation: None,
                members: Vec::new(),
                forked_from: None,
            };
            let thread = make_thread(Uuid::now_v7());
            let other_thread = make_thread(Uuid::now_v7());
            store.thread_upsert(&thread).unwrap();
            store.thread_upsert(&other_thread).unwrap();
            let terminals = TerminalManager::default();
            let tools = AppTools::new(store.clone(), terminals.clone());
            Self {
                root,
                tools,
                store,
                thread,
                other_thread,
                #[cfg(unix)]
                terminals,
            }
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.root);
        }
    }

    #[tokio::test]
    async fn context_is_bound_to_owner_and_excludes_provider_session_id() {
        let fixture = Fixture::new();
        let context = fixture.tools.execute(fixture.thread.id, "koko_thread_context", json!({})).await.unwrap();
        assert_eq!(context["thread"]["id"], json!(fixture.thread.id));
        assert!(context["thread"].get("provider_session_id").is_none());
        assert!(!context.to_string().contains("secret-provider-id"));
        assert!(
            fixture
                .tools
                .execute(fixture.thread.id, "koko_thread_context", json!({ "thread_id": fixture.other_thread.id }))
                .await
                .unwrap_err()
                .to_string()
                .contains("unknown field")
        );
    }

    #[tokio::test]
    async fn read_file_rejects_traversal_and_bounds_output() {
        let fixture = Fixture::new();
        let outside = fixture.root.parent().unwrap().join(format!("outside-{}", Uuid::now_v7()));
        std::fs::write(&outside, "private").unwrap();
        let error = fixture
            .tools
            .execute(
                fixture.thread.id,
                "koko_read_file",
                json!({ "path": format!("../{}", outside.file_name().unwrap().to_string_lossy()) }),
            )
            .await
            .unwrap_err();
        assert!(error.to_string().contains("inside the project"));

        std::fs::write(fixture.root.join("large.txt"), vec![b'x'; (MAX_FILE_BYTES + 1024) as usize]).unwrap();
        let result = fixture
            .tools
            .execute(fixture.thread.id, "koko_read_file", json!({ "path": "large.txt", "max_bytes": MAX_FILE_BYTES * 2 }))
            .await
            .unwrap();
        assert_eq!(result["content"].as_str().unwrap().len(), MAX_FILE_BYTES as usize);
        assert_eq!(result["truncated"], true);
        std::fs::remove_file(outside).unwrap();
    }

    #[tokio::test]
    async fn workspace_diff_rejects_another_threads_checkpoint() {
        let fixture = Fixture::new();
        let turn_id = Uuid::now_v7();
        fixture
            .store
            .checkpoint_upsert(&Checkpoint {
                thread_id: fixture.other_thread.id,
                turn_id,
                before: "before".into(),
                after: Some("after".into()),
                provider_turn_id: None,
                provider_turn_end: None,
                created_at: Utc::now(),
                repos: Vec::new(),
                incomplete: false,
            })
            .unwrap();
        let error = fixture.tools.execute(fixture.thread.id, "koko_workspace_diff", json!({ "turn_id": turn_id })).await.unwrap_err();
        assert!(error.to_string().contains("another thread"));
    }

    #[tokio::test]
    async fn workspace_diff_reports_the_checked_out_branch_and_flags_a_mismatch() {
        let fixture = Fixture::new();
        let git = |args: &[&str]| {
            let out = std::process::Command::new("git").arg("-C").arg(&fixture.root).args(args).output().unwrap();
            assert!(out.status.success(), "git {}: {}", args.join(" "), String::from_utf8_lossy(&out.stderr));
            String::from_utf8_lossy(&out.stdout).trim().to_string()
        };
        git(&["init", "-q"]);
        git(&["config", "core.autocrlf", "false"]);
        git(&["symbolic-ref", "HEAD", "refs/heads/main"]);
        git(&["config", "user.name", "Diff Test"]);
        git(&["config", "user.email", "diff@example.com"]);
        git(&["add", "."]);
        git(&["commit", "-q", "-m", "init"]);
        git(&["checkout", "-q", "-b", "koko/thread"]);
        let commit = git(&["rev-parse", "HEAD"]);

        // The thread's recorded branch is the worktree branch Koko created.
        let mut thread = fixture.thread.clone();
        thread.worktree = Some(WorktreeInfo { path: fixture.root.to_string_lossy().into(), branch: "koko/thread".into() });
        fixture.store.thread_upsert(&thread).unwrap();
        let turn_id = Uuid::now_v7();
        fixture
            .store
            .checkpoint_upsert(&Checkpoint {
                thread_id: thread.id,
                turn_id,
                before: commit.clone(),
                after: None,
                provider_turn_id: None,
                provider_turn_end: None,
                created_at: Utc::now(),
                repos: Vec::new(),
                incomplete: false,
            })
            .unwrap();
        std::fs::write(fixture.root.join("inside.txt"), "changed").unwrap();
        let diff = || async {
            fixture.tools.execute(thread.id, "koko_workspace_diff", json!({ "turn_id": turn_id, "include_patch": false })).await.unwrap()
        };

        // On the recorded branch: named, no mismatch.
        let result = diff().await;
        assert_eq!(result["head"]["branch"], "koko/thread");
        assert_eq!(result["head"]["expected_branch"], "koko/thread");
        assert!(result["head"].get("branch_mismatch").is_none(), "{result}");
        assert!(result["head"].get("note").is_none(), "{result}");

        // Someone checked out another branch in the worktree: flagged plainly.
        git(&["checkout", "-q", "-b", "other-work"]);
        let result = diff().await;
        assert_eq!(result["head"]["branch"], "other-work");
        assert_eq!(result["head"]["branch_mismatch"], true);
        let note = result["head"]["note"].as_str().unwrap();
        assert!(note.contains("other-work") && note.contains("koko/thread"), "{note}");

        // Detached HEAD: reported as detached with the commit, still a mismatch.
        git(&["checkout", "-q", "--detach"]);
        let result = diff().await;
        assert!(result["head"].get("branch").is_none(), "{result}");
        assert_eq!(result["head"]["detached_commit"], commit.as_str());
        assert_eq!(result["head"]["branch_mismatch"], true);
        assert!(result["head"]["note"].as_str().unwrap().contains("detached"), "{result}");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn terminal_reads_cannot_cross_threads() {
        let fixture = Fixture::new();
        let terminal = fixture
            .terminals
            .create(
                None,
                Some(fixture.other_thread.id),
                fixture.root.to_string_lossy().into(),
                80,
                24,
                Some(vec!["/bin/sh".into(), "-c".into(), "printf other-thread".into()]),
            )
            .unwrap();
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
        while terminal.info().alive && std::time::Instant::now() < deadline {
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        let error =
            fixture.tools.execute(fixture.thread.id, "koko_read_terminal", json!({ "terminal_id": terminal.info().id })).await.unwrap_err();
        assert!(error.to_string().contains("another thread"));
        assert!(
            fixture.tools.execute(fixture.thread.id, "koko_list_terminals", json!({})).await.unwrap()["terminals"]
                .as_array()
                .unwrap()
                .is_empty()
        );
    }

    #[tokio::test]
    async fn thread_discovery_and_history_are_bounded_inert_and_keep_stable_references() {
        let fixture = Fixture::new();
        let turn_id = Uuid::now_v7();
        let referenced = UserMessage {
            parts: vec![ContentPart::ThreadReference {
                thread_id: fixture.thread.id,
                title: "Fixture".into(),
                project_id: Some(fixture.thread.project_id),
                agent: None,
                folder: None,
            }],
        };
        fixture
            .store
            .event_append(
                fixture.other_thread.id,
                Some(turn_id),
                EventPayload::TurnStarted { message_id: Uuid::now_v7(), message: referenced, interaction_mode: Default::default() },
            )
            .unwrap();
        fixture
            .store
            .event_append(
                fixture.other_thread.id,
                Some(turn_id),
                EventPayload::AssistantMessageCompleted {
                    message_id: Uuid::now_v7(),
                    origin: EventOrigin::default(),
                    text: "A durable answer from an old thread".into(),
                    thinking: None,
                },
            )
            .unwrap();
        let before = fixture.store.thread_get(fixture.other_thread.id).unwrap().unwrap();
        let search =
            fixture.tools.execute(fixture.thread.id, "koko_threads_search", json!({"query":"durable answer","limit":1})).await.unwrap();
        assert_eq!(search["threads"][0]["thread"]["id"], json!(fixture.other_thread.id));
        let read = fixture
            .tools
            .execute(fixture.thread.id, "koko_thread_read", json!({"thread_id":fixture.other_thread.id,"limit":2}))
            .await
            .unwrap();
        assert_eq!(read["messages"].as_array().unwrap().len(), 2);
        assert_eq!(read["messages"][0]["text"], format!("@thread[{}] Fixture", fixture.thread.id));
        assert_eq!(read["messages"][1]["attribution"]["kind"], "agent");
        let after = fixture.store.thread_get(fixture.other_thread.id).unwrap().unwrap();
        assert_eq!(after.status, before.status);
        assert_eq!(after.provider_session_id, before.provider_session_id);
    }
}
