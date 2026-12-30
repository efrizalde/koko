//! Owns live provider sessions and turns their events into the persisted,
//! broadcast thread log.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::{Duration, Instant, SystemTime};

use anyhow::{Context, Result, anyhow};
use chrono::Utc;
use koko_drivers::registry::DriverRegistry;
use koko_drivers::{
    AgentSession, DriverEvent, DriverRuntimeTask, DriverRuntimeTaskUpdate, RewindPoint, SessionConfig, SpawnedSession, TurnAnchors,
};
use koko_git::{Repo, RepoState, checkpoint_ref};
use koko_protocol::methods::{DiffSource, GitLogEntry, GitLogParams, GitLogResult};
use koko_protocol::*;
use koko_store::{Store, TurnUsageRow};
use tokio::sync::{Mutex, Notify, Semaphore};
use uuid::Uuid;

use crate::config::Paths;
use crate::settings::SettingsStore;

mod account_switch;
mod accounts;
mod agent_items;
mod antigravity_rules;
mod archive_cascade;
mod aside;
mod asset_intake;
use asset_intake::{asset_extension, validated_image_part};
mod askpass;
pub(crate) mod audio_capability;
mod background_compaction;
mod base_branch;
pub(crate) mod branch_switch;
mod browser_open;
mod browser_use;
mod change_report;
mod child_questions;
mod claude_sessions;
mod compaction_breaker;
mod delegation;
mod event_pump;
mod expired_login;
mod federated_tools;
pub(crate) mod fork_machine;
mod fork_turn;
mod free_chat;
mod goal;
pub(crate) mod group_git;
mod group_pr;
mod group_transfer;
mod groups;
mod harness_switch;
mod idle_compaction;
pub(crate) mod image_capability;
pub(crate) mod image_validation;
pub(crate) mod inbound;
mod keep_awake_work;
mod lead;
mod lead_git;
mod lead_proposals;
mod login_borrow;
mod login_request;
mod mcp_apps;
mod messaging;
mod model_catalog;
mod model_identity;
pub(crate) mod move_thread;
mod network_edge;
mod note_claims;
mod note_staleness;
mod note_tidy;
mod notes;
mod older;
mod omp_recovery;
mod open_work;
mod outside_edits;
mod oversized;
mod pal_channels;
mod pal_group_plans;
mod pal_groups;
mod pal_heartbeat;
mod pal_join;
mod pal_learning;
mod pal_transfer;
mod pals;
mod pick_request;
mod picker_refusals;
mod pins;
mod plan_policy;
use plan_policy::{PLAN_READ_ONCE, asks_user, plan_app_tool_allowed, plan_read_once_input, plan_read_only};
mod prewarm;
mod project_clone;
mod project_map;
pub(crate) mod project_roots;
pub(crate) mod provision;
mod pull_links;
mod queue_hold;
mod recap;
pub(crate) mod remote_delegation;
mod request_tools;
mod resend;
mod restricted_model;
mod rewind_guard;
mod root_worktrees;
mod rotation;
mod schedules;
mod suggested_replies;
pub(crate) mod thread_roots;
mod usage_pooled;
pub use schedules::ScheduleError;
mod secret_request;
mod session_clear;
mod settle;
mod snooze;
mod spaces;
mod subagent_messaging;
pub(crate) mod subagents;
mod tasks;
mod thread_pals;
mod thread_rename;
mod titles;
mod tool_loop;
mod turn_recap;
mod turn_watchdog;
mod visual_answer;
mod worktree_create;
mod worktrees;
mod writing_style;

#[derive(Clone)]
pub struct Orchestrator {
    inner: Arc<Inner>,
}

/// A native session's history ready to become a Koko thread (`adopt_session_history`).
pub(crate) struct AdoptSession {
    pub project: Project,
    /// The account the history was discovered in.
    pub instance: String,
    pub history: koko_drivers::sessions::SessionHistory,
    pub imported_profile: Option<String>,
    /// The thread's `updated_at`: now for a single resume, the session's own last activity for a bulk import.
    pub updated_at: chrono::DateTime<Utc>,
    /// Stream the whole history to live subscribers (a single resume, which the client opens next). A bulk import
    /// announces only the thread's creation and import: its history stays in the store for whoever opens it.
    pub announce_history: bool,
}

/// Why a thread can never accept a user or queued message, if it cannot.
pub(crate) fn undeliverable_reason(thread: &Thread) -> Option<String> {
    if thread.subagent.is_some() {
        return Some(subagents::READ_ONLY_ERROR.into());
    }
    if thread.inbound.is_some() {
        return Some(inbound::INBOUND_READ_ONLY.into());
    }
    if let Some(moved) = &thread.moved {
        return Some(move_thread::moved_message(moved));
    }
    None
}

/// A rejected send, before any turn was accepted. Thread messaging may retry
/// this condition; provider/startup failures must still surface for inspection.
#[derive(Debug)]
struct ThreadBusy;

impl std::fmt::Display for ThreadBusy {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("thread is busy")
    }
}

impl std::error::Error for ThreadBusy {}

const COMMIT_MESSAGE_DIFF_LIMIT: usize = 20_000;

/// A generated-message diff cut to the prompt budget, with the cut named in
/// the prompt instead of silent (#109).
fn commit_message_prompt_diff(diff: &str, truncated: bool) -> String {
    let mut shown: String = diff.chars().take(COMMIT_MESSAGE_DIFF_LIMIT).collect();
    if truncated || shown.chars().count() < diff.chars().count() {
        shown.push_str("\n\n[Diff truncated: only the first part is shown. Describe only what is shown.]");
    }
    shown
}

/// Content-free summary of a recovery failure for one thread. Serde and
/// SQLite messages can echo stored values, so the log gets the failure
/// class and position only, never the message.
fn recovery_failure(error: &anyhow::Error) -> String {
    for cause in error.chain() {
        if let Some(decode) = cause.downcast_ref::<serde_json::Error>() {
            return format!("stored event could not be decoded at line {} column {}", decode.line(), decode.column());
        }
        if cause.downcast_ref::<rusqlite::Error>().is_some_and(|sql| sql.to_string().contains("malformed JSON")) {
            return "stored event is not valid JSON".into();
        }
    }
    "recovery step failed".into()
}

/// Whether a recovery failure is stored data this build cannot decode, as
/// opposed to a store or write failure the next launch may get past.
fn is_decode_failure(error: &anyhow::Error) -> bool {
    error.chain().any(|cause| {
        cause.downcast_ref::<serde_json::Error>().is_some()
            || cause.downcast_ref::<rusqlite::Error>().is_some_and(|sql| sql.to_string().contains("malformed JSON"))
    })
}

impl Orchestrator {
    pub(crate) fn provider_catalog_cache(&self) -> Arc<crate::state::ProviderCatalogCache> {
        self.inner.provider_catalogs.clone()
    }

    /// On open, upgrade old Cursor picker IDs from the cached account catalog.
    /// Only thread fields change; saved transcript events retain their original text.
    pub(crate) fn migrate_cursor_model(&self, thread: Thread) -> Result<Thread> {
        if thread.provider.kind != ProviderKind::Cursor
            || !thread.model.as_deref().is_some_and(|model| model.starts_with("cursor-") && !model.starts_with("cursor-model:"))
        {
            return Ok(thread);
        }
        let settings = self.inner.settings.get();
        let provider = settings.providers.get(&ProviderKind::Cursor).cloned().unwrap_or_default();
        let project = self.inner.store.project_get(thread.project_id)?.ok_or_else(|| anyhow!("project not found"))?;
        // Last-known catalogs describe the project's default account only.
        if thread.provider.instance != crate::provider_accounts::resolve(&provider, Some(&project.path), None) {
            return Ok(thread);
        }
        let Some((statuses, _)) = self.inner.provider_catalogs.last_known(&thread.project_id.to_string()) else { return Ok(thread) };
        let Some(status) = statuses.iter().find(|status| status.kind == ProviderKind::Cursor) else { return Ok(thread) };
        let Some((model, effort)) = koko_drivers::cursor::legacy_model_selection(thread.model.as_deref().unwrap(), &status.models) else {
            return Ok(thread);
        };
        let _updates = self.inner.thread_updates.lock().map_err(|_| anyhow!("thread update lock poisoned"))?;
        let mut current = self.inner.store.thread_get(thread.id)?.ok_or_else(|| anyhow!("thread not found"))?;
        if current.model != thread.model {
            return Ok(current);
        }
        current.model = Some(model);
        if current.effort.is_none() {
            current.effort = effort;
        }
        self.write_thread_update(current, true)
    }

    async fn cached_provider_statuses(&self, project_id: ProjectId) -> Result<Option<Vec<ProviderStatus>>> {
        let project = self.inner.store.project_get(project_id)?.ok_or_else(|| anyhow!("project not found"))?;
        let cwd = PathBuf::from(project.path);
        let settings = self.inner.settings.get();
        let cache_key = serde_json::to_string(&(Some(project_id), Some(&cwd), &settings.providers))?;
        Ok(self.inner.provider_catalogs.get_if_fresh(&cache_key).await)
    }

    async fn refresh_provider_statuses(&self, project_id: ProjectId) -> Result<Vec<ProviderStatus>> {
        let project = self.inner.store.project_get(project_id)?.ok_or_else(|| anyhow!("project not found"))?;
        let cwd = PathBuf::from(project.path);
        let settings = self.inner.settings.get();
        let cache_key = serde_json::to_string(&(Some(project_id), Some(&cwd), &settings.providers))?;
        let drivers = self.inner.drivers.clone();
        let catalogs = self.inner.provider_catalogs.clone();
        Ok(self
            .inner
            .provider_catalogs
            .get_or_refresh(cache_key, false, || async move {
                let probes = ProviderKind::ALL.into_iter().map(|kind| {
                    let driver = drivers.get(kind);
                    let provider_settings = crate::settings::provider_settings(&settings, kind, cwd.to_str());
                    let context = koko_drivers::ProbeContext {
                        binary: provider_settings.binary.map(PathBuf::from),
                        cwd: Some(cwd.clone()),
                        env: provider_settings.env,
                    };
                    async move {
                        match driver {
                            Some(driver) => driver.probe_with_context(&context).await,
                            None => ProviderStatus {
                                kind,
                                display_name: kind.display_name().to_string(),
                                available: false,
                                binary_path: None,
                                version: None,
                                unavailable_reason: Some("driver not implemented yet".into()),
                                supported_permission_modes: vec![],
                                supports_fork: false,
                                supports_model_switch: false,
                                supports_effort_switch: false,
                                supported_efforts: vec![],
                                models: vec![],
                                instances: vec![],
                            },
                        }
                    }
                });
                let statuses = futures::future::join_all(probes).await;
                // Keep it for a slow probe later, and across restarts.
                catalogs.remember(&project_id.to_string(), &statuses);
                statuses
            })
            .await)
    }

    async fn validate_provider_selection(
        &self,
        project_id: ProjectId,
        provider: &ProviderInstance,
        model: Option<&str>,
        effort: Option<&str>,
    ) -> Result<()> {
        let settings = self.inner.settings.get();
        if settings.disabled_providers.contains(&provider.kind) {
            return Err(anyhow!("{} is disabled on this machine. Enable it in Settings › Agent providers.", provider.kind.display_name()));
        }
        let provider_settings = settings.providers.get(&provider.kind).cloned().unwrap_or_default();
        crate::provider_accounts::environment(&provider_settings, provider.kind, &provider.instance)?;
        let project = self.inner.store.project_get(project_id)?.ok_or_else(|| anyhow!("Project not found."))?;
        if provider.instance != crate::provider_accounts::resolve(&provider_settings, Some(&project.path), None) {
            // The legacy aggregate cache describes the project-default account.
            // It cannot reject a model/effort advertised by a different account.
            return Ok(());
        }

        let Some(statuses) = self.cached_provider_statuses(project_id).await? else { return Ok(()) };
        let Some(status) = statuses.iter().find(|status| status.kind == provider.kind) else { return Ok(()) };
        let selected_model = model.filter(|model| !model.trim().is_empty());
        let catalog_model = selected_model.and_then(|selected| status.models.iter().find(|candidate| candidate.id == selected));
        if let Some(effort) = effort.filter(|effort| !effort.trim().is_empty()) {
            let supported = match catalog_model {
                Some(catalog_model) if !catalog_model.efforts.is_empty() => catalog_model.efforts.as_slice(),
                Some(_) if !status.supported_efforts.is_empty() => status.supported_efforts.as_slice(),
                Some(_) => {
                    self.record_effort_refusal(provider, selected_model, None, status);
                    return Err(picker_refusals::effort_refused(format!(
                        "Model {} on {} has no effort levels. Clear the effort, or pick a model that lists efforts.",
                        selected_model.unwrap_or_default(),
                        provider.kind
                    )));
                }
                None => status.supported_efforts.as_slice(),
            };
            if !supported.is_empty() && !supported.iter().any(|candidate| candidate == effort) {
                let choices = supported.iter().take(20).cloned().collect::<Vec<_>>().join(", ");
                self.record_effort_refusal(provider, selected_model, Some(effort), status);
                return Err(picker_refusals::effort_refused(format!(
                    "Unknown effort '{}' for {}. Available efforts: {}.",
                    effort, provider.kind, choices
                )));
            }
        }
        self.clear_effort_refusal(provider, selected_model, effort);
        self.clear_model_refusal(provider, selected_model);
        Ok(())
    }

    fn set_thread_relationships(
        &self,
        thread_id: ThreadId,
        parent_thread_id: Option<ThreadId>,
        coordinator_project_id: Option<ProjectId>,
    ) -> Result<Thread> {
        self.inner.store.thread_set_relationships(thread_id, parent_thread_id, coordinator_project_id)?;
        let thread = self.inner.store.thread_get(thread_id)?.ok_or_else(|| anyhow!("thread disappeared while updating relationships"))?;
        self.update_thread(thread)
    }

    /// Plan mode (#111) gate for Koko's own tools, which never raise a
    /// provider permission request: only the explicit read-only allowlist
    /// in [`plan_app_tool_allowed`] runs, everything else, unknown tools
    /// included, is refused and named. Checked before gateway, federated,
    /// and forwarded calls too, so a Plan turn cannot mutate through
    /// another machine or an MCP gateway server either.
    fn refuse_plan_app_tool(&self, thread: &Thread, turn_id: TurnId, name: &str, arguments: &serde_json::Value) -> Result<()> {
        if self.turn_interaction_mode(turn_id, thread) == InteractionMode::Plan && !plan_app_tool_allowed(name, arguments) {
            return Err(anyhow!(
                "Plan mode: {name} is refused. This turn only inspects and proposes a plan; do not mutate, finish with the proposed plan instead."
            ));
        }
        Ok(())
    }

    pub fn execute_native_app_tool_call<'a>(
        &'a self,
        thread_id: ThreadId,
        session_instance_id: Uuid,
        call_id: &'a str,
        name: &'a str,
        mut arguments: serde_json::Value,
    ) -> futures::future::BoxFuture<'a, Result<serde_json::Value>> {
        Box::pin(async move {
            let live = self
                .inner
                .sessions
                .lock()
                .await
                .get(&thread_id)
                .cloned()
                .ok_or_else(|| anyhow!("native tool caller session is no longer active"))?;
            if live.session_instance_id != session_instance_id {
                return Err(anyhow!("native tool credential belongs to a replaced session"));
            }
            let turn_id = self
                .owns_app_tool_turn(thread_id, &live, None)
                .await
                .ok_or_else(|| anyhow!("native tool request has no active owning turn"))?;
            let thread = self.inner.store.thread_get(thread_id)?.ok_or_else(|| anyhow!("native tool caller thread no longer exists"))?;
            self.refuse_plan_app_tool(&thread, turn_id, name, &arguments)?;
            // A tool of an MCP gateway server (#201): the gateway checks the scope again and journals it.
            if crate::mcp_gateway::is_gateway_tool(name) {
                let session = session_instance_id.to_string();
                return self.inner.mcp_gateway.call(&thread, &session, call_id, name, arguments).await;
            }
            let operation_id =
                crate::app_tools::prepare_native_operation(thread_id, session_instance_id, turn_id, call_id, name, &mut arguments)?;
            // `machine: "all"` reads every machine's notes and tasks (design §9.2).
            if crate::network::federated::wants_all(&arguments) {
                return self.federated_tool_call(thread_id, session_instance_id, name, arguments).await;
            }
            // `machine` runs the tool on another machine of the network (forwarded tools, design §6.3).
            if inbound::named_machine(&arguments).is_some() {
                match self.forward_named_call(thread_id, session_instance_id, turn_id, call_id, name, arguments, operation_id).await? {
                    inbound::Forwarded::Done(value) => return Ok(value),
                    inbound::Forwarded::Local(local) => arguments = local,
                }
            }
            let mut result = self.execute_native_app_tool(thread_id, session_instance_id, name, arguments).await?;
            if let (Some(id), Some(object)) = (operation_id, result.as_object_mut()) {
                object.insert("operation_id".into(), serde_json::to_value(id)?);
            }
            Ok(result)
        })
    }

    pub fn execute_native_app_tool<'a>(
        &'a self,
        thread_id: ThreadId,
        session_instance_id: Uuid,
        name: &'a str,
        arguments: serde_json::Value,
    ) -> futures::future::BoxFuture<'a, Result<serde_json::Value>> {
        Box::pin(async move {
            let live = self
                .inner
                .sessions
                .lock()
                .await
                .get(&thread_id)
                .cloned()
                .ok_or_else(|| anyhow!("native tool caller session is no longer active"))?;
            if live.session_instance_id != session_instance_id {
                return Err(anyhow!("native tool credential belongs to a replaced session"));
            }
            let thread = self.inner.store.thread_get(thread_id)?.ok_or_else(|| anyhow!("native tool caller thread no longer exists"))?;
            let restrictions = self.native_tool_restrictions(&thread)?;
            if (!restrictions.allowed_tools.is_empty() && !restrictions.allowed_tools.iter().any(|allowed| allowed == name))
                || restrictions.denied_tools.iter().any(|denied| denied == name)
            {
                if self.is_thread_consultation_lane(thread_id) {
                    return Err(anyhow!("This tool is unavailable during a read-only Pal consultation."));
                }
                return Err(anyhow!(
                    "This tool is unavailable to a project Coordinator. Delegate the task to a child with koko_agent_delegate."
                ));
            }
            let turn_id = live
                .turn
                .lock()
                .await
                .as_ref()
                .filter(|turn| !turn.completed && turn.internal.is_none())
                .map(|turn| turn.id)
                .ok_or_else(|| anyhow!("native tool request has no active owning turn"))?;
            self.dispatch_native_tool(&thread, turn_id, &live, session_instance_id, name, arguments).await
        })
    }

    /// Run one Koko agent tool for `thread`, whose live session `live` owns the turn `turn_id`. The caller
    /// has checked that the session is current and that the tool is offered; a forwarded call from another
    /// machine arrives here too, as the inbound thread (`inbound.rs`).
    fn dispatch_native_tool<'a>(
        &'a self,
        thread: &'a Thread,
        turn_id: TurnId,
        live: &'a Arc<LiveSession>,
        session_instance_id: Uuid,
        name: &'a str,
        arguments: serde_json::Value,
    ) -> futures::future::BoxFuture<'a, Result<serde_json::Value>> {
        Box::pin(async move {
            let thread_id = thread.id;
            let live = live.clone();
            // Defense in depth for forwarded and direct calls that reach
            // dispatch without the entry gate above.
            self.refuse_consultation_tool(thread, name)?;
            self.refuse_plan_app_tool(thread, turn_id, name, &arguments)?;
            if matches!(name, "koko_html_preview" | "koko_html_publish") {
                anyhow::ensure!(serde_json::to_vec(&arguments)?.len() <= 768 * 1024, "HTML tool arguments exceed 768 KiB.");
                if name == "koko_html_preview" {
                    let mut object = arguments.as_object().cloned().ok_or_else(|| anyhow!("HTML arguments must be an object"))?;
                    anyhow::ensure!(!object.contains_key("thread_id"), "HTML tools are bound to the current thread.");
                    object.insert("thread_id".into(), serde_json::json!(thread_id));
                    let params = crate::app_tools::parse(serde_json::Value::Object(object))?;
                    let result = crate::visuals::preview(&self.inner.paths, params).await?;
                    let metadata = serde_json::json!({"width": result.width, "contentHeight":result.content_height,"capturedHeight":result.captured_height,"consoleMessages":result.console_messages,"missingImages":result.missing_images});
                    return Ok(
                        serde_json::json!({"_koko_content":[{"type":"text","text":metadata.to_string()},{"type":"image","mimeType":"image/png","data":result.screenshot}]}),
                    );
                }
                let mut object = arguments.as_object().cloned().ok_or_else(|| anyhow!("HTML arguments must be an object"))?;
                anyhow::ensure!(!object.contains_key("thread_id"), "HTML tools are bound to the current thread.");
                object.insert("thread_id".into(), serde_json::json!(thread_id));
                // The frame fits the page; without a height the measured one (or a default) is the first paint.
                object.entry("height").or_insert(serde_json::json!(0));
                let params: methods::HtmlPublishParams = crate::app_tools::parse(serde_json::Value::Object(object))?;
                let ask = crate::visuals::answer_ask(&params)?;
                if ask.is_some() {
                    self.ensure_one_visual_question(turn_id, &live).await?;
                }
                let event = crate::visuals::publish(
                    &self.inner.store,
                    &self.inner.events,
                    &self.inner.paths,
                    thread_id,
                    turn_id,
                    &params.html,
                    &params.title,
                    params.height,
                    ask,
                )
                .await?;
                let EventPayload::HtmlPublished { visual } = &event.payload else { unreachable!() };
                let visual = visual.clone();
                if visual.ask.is_some() {
                    let wait = crate::visuals::answer_wait(params.timeout_seconds);
                    return self.execute_visual_answer(thread_id, turn_id, &live, visual, wait).await;
                }
                return Ok(
                    serde_json::json!({"visual":visual,"message":"The visual is published inline. Add only what the page does not already explain."}),
                );
            }
            if name == crate::network::forward::MACHINES_TOOL {
                return self.execute_machines(thread).await;
            }
            if name == provision::ADD_TOOL {
                return self.execute_add_to_machine(thread, turn_id, &live, arguments).await;
            }
            if name == crate::previews::agent::TOOL {
                let roots = crate::previews::thread_roots(&self.inner.store, thread);
                let policy = crate::previews::GrantPolicy::new(&self.inner.paths.root);
                let settings = self.inner.settings.get();
                let clients = self.inner.preview_requests.receiver_count();
                let outcome = crate::previews::agent::open(thread_id, &roots, &settings, &policy, arguments, clients)?;
                if let Some(notification) = outcome.notify {
                    let _ = self.inner.preview_requests.send(notification);
                }
                return Ok(outcome.result);
            }
            if crate::computer::ComputerUse::is_tool(name) {
                let consent = ComputerConsent { orchestrator: self, thread_id, turn_id, live: live.clone() };
                let ctx = crate::computer::CallContext {
                    thread_id,
                    permission_mode: thread.permission_mode,
                    session_instance_id,
                    turn_id,
                    consent: &consent,
                    ready_elsewhere: self.computer_machines(thread),
                };
                return self.inner.computer.execute(ctx, name, arguments).await;
            }
            if crate::browser_use::BrowserUse::is_tool(name) {
                return self.execute_browser_tool(thread, turn_id, session_instance_id, &live, name, arguments).await;
            }
            if crate::secrets::is_tool(name) {
                return self.execute_request_secret(thread, turn_id, &live, arguments).await;
            }
            if crate::pick::is_tool(name) {
                return self.execute_request_pick(thread, turn_id, &live, arguments).await;
            }
            if login_request::is_tool(name) {
                return self.execute_request_login(thread, turn_id, &live, arguments).await;
            }
            if request_tools::is_tool(name) {
                return self.execute_request_tool(thread, turn_id, &live, name, arguments).await;
            }
            if crate::lead_git::is_tool(name) {
                return self.execute_lead_git(thread, turn_id, &live, arguments).await;
            }
            if lead_proposals::is_tool(name) {
                return self.execute_lead_tool(thread, turn_id, &live, name, arguments).await;
            }
            if crate::project_map::is_tool(name) {
                return self.execute_project_map(thread, arguments).await;
            }
            if agent_items::is_tool(name) {
                return self.execute_notes_tasks_tool(thread, turn_id, &live, name, arguments).await;
            }
            if delegation::is_tool(name) {
                return self.execute_agent_tool(thread, turn_id, &live, name, arguments).await;
            }
            if child_questions::is_tool(name) {
                return self.execute_child_question_tool(thread, name, arguments).await;
            }
            if messaging::is_tool(name) {
                return self.execute_messaging_tool(thread, turn_id, &live, name, arguments).await;
            }
            if name == thread_rename::TOOL {
                return self.execute_thread_rename(thread, arguments);
            }
            if name == schedules::SCHEDULE_PROPOSE_TOOL {
                return self.execute_schedule_propose(thread, arguments);
            }
            if name == schedules::SCHEDULE_LIST_TOOL {
                return self.execute_schedule_list(thread, arguments).await;
            }
            if name == snooze::TOOL {
                return self.execute_thread_snooze(thread, arguments);
            }
            if name == koko_protocol::PAL_MEMORY_TOOL {
                return self.inner.pals.memory_tool(thread_id, arguments).map_err(|error| anyhow!(error.to_string()));
            }
            let mut value = self.inner.app_tools.execute(thread_id, name, arguments).await?;
            if name == "koko_thread_context" {
                let cached = self.cached_provider_statuses(thread.project_id).await?;
                let catalog_state = if cached.is_some() {
                    "cached"
                } else {
                    let this = self.clone();
                    let project_id = thread.project_id;
                    tokio::spawn(async move {
                        if let Err(error) = this.refresh_provider_statuses(project_id).await {
                            tracing::warn!(%project_id, %error, "provider catalog background refresh failed");
                        }
                    });
                    "loading"
                };
                let mut providers = cached
                    .unwrap_or_default()
                    .into_iter()
                    .map(|status| {
                        let model_count = status.models.len();
                        let models = status
                            .models
                            .into_iter()
                            .take(32)
                            .map(|model| {
                                let mut id = model.id;
                                let mut display_name = model.display_name;
                                truncate_utf8(&mut id, 256);
                                truncate_utf8(&mut display_name, 256);
                                let efforts = model
                                    .efforts
                                    .into_iter()
                                    .take(20)
                                    .map(|mut effort| {
                                        truncate_utf8(&mut effort, 128);
                                        effort
                                    })
                                    .collect::<Vec<_>>();
                                serde_json::json!({
                                    "id": id,
                                    "display_name": display_name,
                                    "efforts": efforts,
                                    "default_effort": model.default_effort,
                                    "is_default": model.is_default,
                                })
                            })
                            .collect::<Vec<_>>();
                        serde_json::json!({
                            "kind": status.kind,
                            "available": status.available,
                            "unavailable_reason": status.unavailable_reason,
                            "instances": status.instances,
                            "supported_permission_modes": status.supported_permission_modes,
                            "supports_fork": status.supports_fork,
                            "supports_model_switch": status.supports_model_switch,
                            "supports_effort_switch": status.supports_effort_switch,
                            "supported_efforts": status.supported_efforts,
                            "models": models,
                            "models_truncated": model_count.saturating_sub(32),
                        })
                    })
                    .collect::<Vec<_>>();
                if catalog_state == "loading" {
                    providers.extend(ProviderKind::ALL.into_iter().map(|kind| {
                        serde_json::json!({
                            "kind": kind,
                            "available": null,
                            "unavailable_reason": "provider catalog is loading for this project",
                            "instances": ["default"],
                            "supported_permission_modes": [],
                            "supports_fork": null,
                            "supports_model_switch": null,
                            "supports_effort_switch": null,
                            "supported_efforts": [],
                            "models": [],
                            "models_truncated": 0,
                        })
                    }));
                }
                let object = value.as_object_mut().expect("thread context serializes as an object");
                object.insert("providers".into(), providers.into());
                object.insert("provider_catalog_state".into(), catalog_state.into());
                if serde_json::to_vec(&value)?.len() > 256 * 1024 {
                    return Err(anyhow!("tool result exceeds the 256 KiB limit"));
                }
            }
            Ok(value)
        })
    }
}

fn derived_operation_id(base: Uuid, discriminator: u8) -> Uuid {
    let mut bytes = *base.as_bytes();
    bytes[0] ^= discriminator;
    Uuid::from_bytes(bytes)
}

fn truncate_utf8(text: &mut String, max_bytes: usize) {
    // Byte budget, grapheme-safe cut: never split a cluster (flag, ZWJ
    // sequence, combining marks) in text people read or copy.
    koko_store::text::truncate_bytes(text, max_bytes);
}

/// Live filesystem probe for a project's git status, mirroring the check
/// `add_project` uses at registration. Git reads, project listing and the client
/// maintenance sweep refresh the cached `Project.is_git`; callers that gate
/// git-only behavior also use this fallback to pick up a later `git init`.
fn project_path_is_git(project_path: &str) -> bool {
    std::path::Path::new(project_path).join(".git").exists()
}

type RetainedSessions = HashMap<(ThreadId, String), (ProviderInstance, Arc<LiveSession>)>;

struct Inner {
    commands: std::sync::Mutex<()>,
    session_admission: Mutex<HashMap<ThreadId, Arc<Mutex<()>>>>,
    /// One checkpoint at a time per thread, so a turn's "after" snapshot,
    /// taken once the turn has ended, lands before the next turn's "before"
    /// and before a revert.
    checkpoint_locks: std::sync::Mutex<HashMap<ThreadId, Arc<Mutex<()>>>>,
    /// One answer at a time per approval card, so two surfaces answering
    /// at once settle it exactly once (`respond_approval_as`).
    approval_locks: std::sync::Mutex<HashMap<ApprovalId, Arc<Mutex<()>>>>,
    workspace_ops: Mutex<()>,
    question_answers: Mutex<()>,
    lead_commands: Mutex<()>,
    /// Creates that carry a client-chosen thread id, one at a time per id (`with_client_thread_id`).
    client_thread_ids: std::sync::Mutex<HashMap<ThreadId, Arc<Mutex<()>>>>,
    /// Cancelled worktree-backed creations still removing what they made, by
    /// thread id: a retry waits for the entry to clear (`worktree_create`).
    worktree_settling: std::sync::Mutex<HashMap<ThreadId, Arc<Notify>>>,
    thread_updates: std::sync::Mutex<()>,
    store: Store,
    drivers: DriverRegistry,
    events: crate::bounded_broadcast::Sender<ThreadEvent>,
    paths: Paths,
    settings: SettingsStore,
    provider_catalogs: Arc<crate::state::ProviderCatalogCache>,
    app_tools: crate::app_tools::AppTools,
    native_tools: Option<crate::native_tools_mcp::NativeToolsGateway>,
    /// MCP servers configured on this machine for its threads (#201).
    mcp_gateway: crate::mcp_gateway::McpGateway,
    computer: crate::computer::ComputerUse,
    browser: crate::browser_use::BrowserUse,
    sessions: Mutex<HashMap<ThreadId, Arc<LiveSession>>>,
    /// Draft sessions started before their first message was sent
    /// (`prewarm.rs`), by the client-chosen thread id they predict.
    prewarms: Mutex<HashMap<ThreadId, prewarm::Prewarm>>,
    retained_sessions: Mutex<RetainedSessions>,
    /// Successful terminal sign-ins per account: a process started before one may never
    /// re-read the credentials it wrote, so the count joins the session identity and the
    /// next send retires the old process instead of reusing it.
    terminal_sign_ins: std::sync::Mutex<HashMap<ProviderInstance, u64>>,
    /// Close barriers for sessions being released, oldest first. Several can
    /// overlap for one thread (a pump cleanup and a forced stop, say): a
    /// later barrier never replaces an earlier one, and finishing one never
    /// clears another, so a waiting send cannot spawn a second writer while
    /// any previous process is still closing.
    releasing: std::sync::Mutex<HashMap<ThreadId, Vec<tokio::sync::watch::Receiver<()>>>>,
    harness_gates: HashMap<ProviderKind, Arc<HarnessGate>>,
    /// Helper-model health from real one-shot requests (#297), in memory only.
    helper_health: Arc<crate::helper_health::HelperHealth>,
    /// How long a direct send waits for a harness update to finish before
    /// giving up (milliseconds). Tests shrink it.
    harness_wait_ms: std::sync::atomic::AtomicU64,
    /// Shell calls a harness held for confirmation because they recursively delete a root, system, home or workspace
    /// folder (#746), by tool call id, with the resolved target: Full access does not answer their permission request.
    catastrophic_calls: std::sync::Mutex<HashMap<String, String>>,
    /// How long a computer use consent card ignores answers (milliseconds, `computer::ANSWER_FLOOR`). Tests shrink it.
    computer_answer_floor_ms: std::sync::atomic::AtomicU64,
    /// How long a turn's "before" snapshot may take before the turn starts
    /// without one (milliseconds, `CHECKPOINT_BASELINE_BUDGET`). Tests shrink it.
    checkpoint_baseline_budget_ms: std::sync::atomic::AtomicU64,
    /// Threads whose next session must fork the provider conversation at this point.
    pending_rewinds: Mutex<HashMap<ThreadId, RewindPoint>>,
    /// Turns recent rewinds removed, so the event pump can skip assistant
    /// output that was still in flight when a rewind committed (#556).
    recent_removed_turns: std::sync::Mutex<rewind_guard::RecentRemovedTurns>,
    /// Clones started by `projects.clone.start` (#461).
    project_clones: std::sync::Mutex<project_clone::ProjectClones>,
    /// Serializes recording a removal against the assistant write path, so
    /// a delta cannot check, pass, and then write after the rewind event.
    rewind_gate: std::sync::Mutex<()>,
    /// Regenerations in flight, by thread: a second regenerate while one is
    /// running returns it instead of sending another turn.
    regenerating: Mutex<HashMap<ThreadId, (TurnId, MessageId, bool)>>,
    /// Threads with a recap generation running (`recap`): a second generate
    /// request reports the running one instead of starting another.
    recap_generating: std::sync::Mutex<HashSet<ThreadId>>,
    /// Woken whenever a queued follow-up may have become dispatchable, so the
    /// queue worker sleeps instead of polling the store.
    queue_wakeup: Arc<Notify>,
    /// The queued follow-up the queue worker has claimed for dispatch, by
    /// thread: set under the command gate before the pre-send work, cleared
    /// when the dispatch settles. A reorder that would cross the claimed
    /// head refuses instead of silently losing to the send already under way.
    queue_claims: std::sync::Mutex<HashMap<ThreadId, MessageId>>,
    /// The claimed rows being handed to a running turn (`pal_join.rs`): they
    /// can no longer be edited or removed.
    queue_joining: std::sync::Mutex<HashMap<ThreadId, MessageId>>,
    /// Rows a turn has refused for good, so the worker does not offer them again.
    queue_refused: std::sync::Mutex<HashSet<(TurnId, MessageId)>>,
    /// Edit locks on queued follow-ups, by thread and message: while any
    /// holder remains, the row does not dispatch and cannot move or merge.
    /// In memory only, so a daemon restart drops every lock and the queue
    /// resumes instead of wedging on a holder that may never return.
    queue_edit_locks: std::sync::Mutex<HashMap<(ThreadId, MessageId), QueueEditState>>,
    /// The daemon is stopping ([`Orchestrator::begin_shutdown`]): a turn whose agent fails now was
    /// interrupted by the stop, not by its own error.
    shutting_down: std::sync::atomic::AtomicBool,
    /// Koko Pals (#248): profiles, folders, memory and session prompts.
    pals: crate::pals::PalService,
    /// Serializes creating a Pal's canonical conversation.
    pal_opens: Mutex<()>,
    /// Active consultations and per-`(parent_thread_id, pal_id)` queue locks for tagged Pals.
    thread_pals: thread_pals::ThreadPalRuntime,
    /// Note changes, forwarded to clients as `notes.changed`.
    notes_changed: tokio::sync::broadcast::Sender<methods::NotesChangedNotification>,
    /// Task changes, forwarded to clients as `tasks.items.changed`.
    tasks_changed: tokio::sync::broadcast::Sender<methods::TaskItemsChangedNotification>,
    /// The project list after each change, forwarded as `projects.changed`.
    projects_changed: tokio::sync::broadcast::Sender<methods::ProjectsChangedNotification>,
    spaces_changed: tokio::sync::broadcast::Sender<methods::SpacesChangedNotification>,
    /// Worktree preparation during `threads.create`, forwarded as `threads.workspace_progress`.
    workspace_progress: tokio::sync::broadcast::Sender<methods::ThreadsWorkspaceProgress>,
    /// Provider session startup/wake-up progress, forwarded as `threads.session_progress`.
    session_progress: tokio::sync::broadcast::Sender<methods::ThreadsSessionProgress>,
    /// Active provider startup states per thread, replayed on new WS connections.
    session_startups: std::sync::Mutex<HashMap<ThreadId, ActiveSessionStartup>>,
    /// In-flight dependency seeding per thread (`threads.workspace_skip` sets the flag).
    workspace_skips: std::sync::Mutex<HashMap<ThreadId, Arc<std::sync::atomic::AtomicBool>>>,
    /// Group worktree threads: each deselected member's state when a turn started,
    /// compared when it ends (`group_git::OutsideBaseline`).
    outside_baselines: std::sync::Mutex<HashMap<TurnId, Vec<group_git::OutsideBaseline>>>,
    /// Each turn's upstream when it started, so its end sees a push (`pull_links`).
    upstream_baselines: pull_links::UpstreamBaselines,
    /// Serialises space writes so name checks and inserts cannot interleave.
    space_writes: std::sync::Mutex<()>,
    /// Agent requests to show a page, forwarded as `previews.open_requested`.
    preview_requests: tokio::sync::broadcast::Sender<methods::PreviewOpenRequestedNotification>,
    /// Live state of sign-in, permission and deadline cards, forwarded as `requests.progress`.
    requests: crate::requests::RequestHub,
    /// Preview tickets, revoked when a thread is archived.
    previews: Arc<crate::previews::tickets::PreviewTickets>,
    /// Account plan limits per provider, forwarded as `usage.limits.changed`.
    usage: crate::usage::UsageMonitor,
    /// Serializes task writes, including the run tracker that `emit` calls.
    /// Always taken after `commands` when both are needed.
    task_writes: std::sync::Mutex<()>,
    /// Threads that are a task's run, so `emit` skips the store for every other thread.
    task_threads: std::sync::Mutex<HashSet<ThreadId>>,
    /// When a run's task was last published, to space out activity-only updates.
    task_published: std::sync::Mutex<HashMap<ThreadId, Instant>>,
    /// Agent notes-and-tasks grants and per-turn task counts.
    agent_items: std::sync::Mutex<agent_items::AgentItemState>,
    /// Serializes agent notes-and-tasks writes with their operation receipts.
    agent_item_ops: Mutex<()>,
    /// Routing state for the read-only child threads of provider subagents.
    subagents: std::sync::Mutex<subagents::SubagentRouter>,
    /// Orchestrator V2 delegation engine state (batches, waiters).
    delegation: delegation::DelegationState,
    /// Remote delegation: the machine hub, followers of children on other machines.
    remote: remote_delegation::RemoteState,
    /// Forwarded agent tools served for other machines: their inbound threads' sessions.
    inbound: inbound::InboundState,
    /// Orchestrator V2 messaging engine state (blocked askers, owed answers, edit guards).
    messaging: messaging::MessagingState,
    /// Test hooks for the Coordinator's git tool (the `gh` program, git environment).
    lead_git: crate::lead_git::LeadGitConfig,
    /// Coordinator context rotations in progress, and the handoff deadline.
    rotation: rotation::RotationState,
    /// Compactions planned for idle threads ("Compact idle threads: Before the cache expires").
    idle_compactions: idle_compaction::IdleCompactions,
    /// Labs, "Compact in the background": copies being prepared (issue #386).
    background_compactions: background_compaction::BackgroundCompactions,
    older_sweeps: older::OlderSweeps,
    /// Threads archived since the cleanup sweep last looked (`settle`).
    settled_archives: std::sync::Mutex<Vec<ThreadId>>,
    /// Turns moving to a new session (a lost conversation, a rejected login, a poisoned Antigravity signature), so Stop ends them (`resend.rs`).
    resends: resend::Resends,
    /// Probes, waits and automatic switches for threads that ran out of limit.
    account_switch: account_switch::SwitchState,
    schedules: schedules::ScheduleState,
    /// Admission gate for draining in-flight work before a restart or update (#305).
    drain: crate::drain::DrainGate,
}

struct PlanApprovalFlip {
    thread_was_plan: bool,
}

/// A spawned session that is not installed yet (`spawn_detached`): the
/// process is up and its provider events are buffered in `events`.
struct DetachedSession {
    live: Arc<LiveSession>,
    events: tokio::sync::mpsc::Receiver<DriverEvent>,
    brief_revision: Option<i64>,
    lead_settings: Option<EffectiveCoordinatorSettings>,
    /// Whether the spawn's instructions carried the model identity line.
    /// Recorded at install, so a discarded prewarm writes no thread state.
    instructions_carry_identity: bool,
}

struct ActiveSessionStartup {
    turn_id: TurnId,
    prompt_sent: bool,
    provider_ready: bool,
    payload: methods::ThreadsSessionProgress,
}

struct SessionStartupGuard {
    orchestrator: Orchestrator,
    thread_id: ThreadId,
    turn_id: TurnId,
    disarmed: bool,
}

impl SessionStartupGuard {
    fn new(orchestrator: Orchestrator, thread_id: ThreadId, turn_id: TurnId) -> Self {
        Self { orchestrator, thread_id, turn_id, disarmed: false }
    }

    fn complete(mut self, live_ready: bool) {
        self.disarmed = true;
        self.orchestrator.mark_session_prompt_sent(self.thread_id, self.turn_id, live_ready);
    }
}

impl Drop for SessionStartupGuard {
    fn drop(&mut self) {
        if !self.disarmed {
            self.orchestrator.finish_session_startup(self.thread_id, Some(self.turn_id));
        }
    }
}

struct LiveSession {
    /// Daemon-local identity for one spawned process. Native tool credentials bind to it.
    session_instance_id: Uuid,
    /// Native conversation ID, independent of the thread's current foreground binding.
    native_session_id: std::sync::Mutex<Option<String>>,
    session: Box<dyn AgentSession>,
    /// Whether this process was spawned with the computer-use tools.
    computer_tools: bool,
    /// The process was started with the browser tools.
    browser_tools: bool,
    /// Last moment the user or the provider touched this session. Idle
    /// release is measured from here.
    last_activity: std::sync::Mutex<SessionActivityTime>,
    /// Set once the daemon decided to close this process on purpose, so the
    /// provider's exit is not reported as a failure.
    released: AtomicBool,
    /// Set once the provider emits `SessionBound`, `ResponseStarted`, or a response event.
    provider_ready: AtomicBool,
    /// Owns outgoing background services; root responses cannot re-enter the thread.
    retained: AtomicBool,
    /// This process failed on a broken or stale model catalog: it may finish
    /// background work as a retained session, but no turn is sent to it again.
    catalog_broken: AtomicBool,
    /// Forced stop owns cleanup and discards late provider events.
    stop_cleanup: AtomicBool,
    /// The MCP App notes (tool call id, digest) the current turn's messages carried; recorded as delivered only if the
    /// turn completes (T3 Code's `appContextOffered`).
    mcp_context_offered: std::sync::Mutex<Option<Vec<(String, String)>>>,
    /// The turn currently executing, if any.
    turn: Mutex<Option<ActiveTurn>>,
    /// A settled Claude turn can receive native background-task continuations.
    /// Keep only the latest turn; a new user request replaces this context.
    continuation: Mutex<Option<ActiveTurn>>,
    turn_ready: Notify,
    /// Most recent parent turn. Provider task notifications can arrive after
    /// the parent reports completion.
    last_turn_id: Mutex<Option<TurnId>>,
    /// Latest provider-owned task state for targeted controls and checkpointing.
    tasks: Mutex<HashMap<String, RuntimeTask>>,
    /// Raw harness ids may repeat across accounts/processes. Only colliding ids
    /// acquire a public namespace; native controls translate back to their owner.
    task_aliases: Mutex<HashMap<String, String>>,
    /// Parent turns whose after-checkpoint waits for launched work to settle.
    deferred_checkpoints: Mutex<HashSet<TurnId>>,
    /// Approval id -> provider request id, for pending permission requests.
    pending: Mutex<HashMap<ApprovalId, String>>,
    /// Approvals the daemon asks for itself (computer use). They resolve here
    /// instead of in the provider, and keep their answer until the turn ends
    /// so a tool call retried after a slow answer sees it.
    daemon_approvals: Mutex<HashMap<ApprovalId, DaemonApproval>>,
    /// In-flight internal tool request ids. A bounded semaphore prevents one
    /// provider session from monopolizing daemon read work.
    app_tool_requests: Mutex<HashSet<String>>,
    app_tool_permits: Arc<Semaphore>,
    /// Project brief revision this session's instructions carry; only a Coordinator tracks it.
    brief_revision: Mutex<Option<i64>>,
    /// The Coordinator settings this session was last told; only a Coordinator tracks them.
    lead_settings: Mutex<Option<EffectiveCoordinatorSettings>>,
    /// The latest context report of this process, for the rotation budget.
    context_usage: std::sync::Mutex<Option<ContextUsage>>,
    /// Repeated compactions that do not shrink the context (#1048).
    compaction_breaker: std::sync::Mutex<compaction_breaker::CompactionBreaker>,
    /// A Cursor process told to send Koko's instructions block with its first
    /// prompt; once a turn completes, its conversation is recorded as having it.
    instructions_unconfirmed: AtomicBool,
    /// Pending and serialized mid-turn steers for this session.
    steers: SteerTracker,
    /// Health of this session's provider event pump (#149): quarantined
    /// events, degradation and recovery, for notices and diagnostics.
    pump_health: std::sync::Mutex<event_pump::PumpHealth>,
}

#[derive(Default)]
pub(super) struct SteerTracker {
    /// Serializes concurrent steer submissions/retries without holding
    /// `LiveSession::turn` while the driver awaits a steer.
    gate: Mutex<()>,
    /// Monotonic counter so exit drains preserve submission order.
    next_seq: AtomicU64,
    /// The turn whose first message is still on its way to the agent. A queued
    /// follow-up must not join it yet (`pal_join.rs`).
    starting: std::sync::Mutex<Option<TurnId>>,
    /// The response an interrupt was last asked for. Scoped by response id, so
    /// the next turn or continuation is unaffected.
    interrupted: std::sync::Mutex<Option<Uuid>>,
    /// Steers currently being submitted or awaiting `DriverEvent::SteerSettled`.
    pending: std::sync::Mutex<HashMap<MessageId, PendingSteer>>,
}

struct PendingSteer {
    seq: u64,
    turn_id: TurnId,
    message: methods::QueuedMessage,
    emit_message_steered: bool,
    state: PendingSteerState,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum PendingSteerState {
    Submitting,
    Pending,
    AlreadyHandled(koko_drivers::SteerOutcome),
    /// The provider stopped while `steer()` was still in flight. The exit drain
    /// leaves the entry to that call's result, which records delivery or queues
    /// the message exactly once. `turn_fails` picks the notice copy.
    Drained {
        turn_fails: bool,
    },
}

struct DaemonApproval {
    turn_id: TurnId,
    key: String,
    decision: tokio::sync::watch::Sender<Option<ApprovalDecision>>,
    /// The operation that used this card's one-time answer. Only a retry of that
    /// operation may reuse the card; any other call with the same key opens a new one.
    consumed_by: Option<Uuid>,
}

/// Meta key prefix holding the sequence of a thread's newest `SessionCleared` event (#869), written
/// by the store in the same transaction that appends the clear, before it is published.
const LAST_CLEAR_PREFIX: &str = "last_clear_seq:";

/// How an answer to a request landed. Two surfaces can answer the same
/// card at nearly the same time: exactly one settles it, and the other is
/// told it was already settled, with nothing changed by its answer.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ApprovalOutcome {
    Settled,
    AlreadySettled,
}

/// How a daemon-owned approval card was answered.
enum DaemonAnswer {
    Decided(ApprovalDecision),
    /// The turn ended (and denied the card) before the user answered.
    TurnEnded,
    /// No answer within the wait; the card stays open for a retry.
    Pending,
}

/// A Coordinator's copy of `message` with each child-result batch and thread
/// message flattened to text cut at `LEAD_COPY_BYTES`, or `None` when it holds
/// neither. Only the provider sees it; the stored message is untouched.
fn lead_capped_message(message: &UserMessage) -> Option<UserMessage> {
    let capped: Vec<Option<String>> = message.parts.iter().map(ContentPart::lead_orchestration_text).collect();
    if capped.iter().all(Option::is_none) {
        return None;
    }
    let parts =
        message.parts.iter().zip(capped).map(|(part, text)| text.map_or_else(|| part.clone(), |text| ContentPart::Text { text })).collect();
    Some(UserMessage { parts })
}

impl Orchestrator {
    /// `provider_message` for a thread's own session: pull-request references
    /// resolve on this machine first, and a Coordinator's copy also has child
    /// results and thread messages cut to `LEAD_COPY_BYTES`, with a pointer to
    /// the rest.
    async fn provider_message_for(&self, thread: &Thread, message: &UserMessage, live: &LiveSession) -> UserMessage {
        let resolved = self.expand_pull_references(thread, message).await;
        let message = resolved.as_ref().unwrap_or(message);
        // Audio goes natively only to a model that advertises it through
        // an engine that carries it (#412); otherwise the provider copy
        // names the file reference and why, never a silent drop.
        let delivery = if audio_capability::audio_parts(message).0 > 0 { Some(self.audio_delivery(thread).await) } else { None };
        let inlined;
        let message = match delivery {
            Some(audio_capability::AudioDelivery::Native) => {
                inlined = self.inline_audio_attachments(message);
                &inlined
            }
            _ => message,
        };
        let copy = if thread.coordinator_project_id.is_some()
            && let Some(capped) = lead_capped_message(message)
        {
            std::borrow::Cow::Owned(self.provider_message_with_audio(&capped, live, delivery).into_owned())
        } else {
            self.provider_message_with_audio(message, live, delivery)
        };
        // A skill from another agent's folder travels as its text (#219); the agent's own skills keep their native form.
        let copy =
            match crate::skill_frame::expand(&copy, thread.provider.kind, &crate::network::skill_sync::SkillHomes::default().resolve()) {
                Some(framed) => std::borrow::Cow::Owned(framed),
                None => copy,
            };
        // The notes the thread's MCP Apps set (`ui/update-model-context`) that this session has not received, ahead of
        // the message (T3 Code); they count as delivered once the turn completes.
        let notes = self.inner.store.mcp_app_context_for_thread(thread.id).unwrap_or_else(|error| {
            tracing::warn!(thread_id = %thread.id, %error, "could not read MCP app model context");
            Vec::new()
        });
        let claude = thread.provider.kind == ProviderKind::ClaudeCode;
        match crate::mcp_apps::provider_context(&notes, thread.provider_session_id.as_deref(), claude, &copy) {
            Some((context, offered)) => {
                *live.mcp_context_offered.lock().unwrap_or_else(|poison| poison.into_inner()) = Some(offered);
                let mut message = copy.into_owned();
                message.parts.splice(0..0, context);
                message
            }
            None => copy.into_owned(),
        }
    }

    /// The copy of a user message a provider receives. Koko-only mentions become
    /// text: `@Computer` an instruction, a `koko://note/<id>` mention the note, a
    /// `koko://task/<id>` mention the task.
    /// Everything else passes through unchanged; the stored message keeps the chips.
    fn provider_message<'a>(&self, message: &'a UserMessage, live: &LiveSession) -> std::borrow::Cow<'a, UserMessage> {
        self.provider_message_with_audio(message, live, None)
    }

    fn provider_message_with_audio<'a>(
        &self,
        message: &'a UserMessage,
        live: &LiveSession,
        delivery: Option<audio_capability::AudioDelivery>,
    ) -> std::borrow::Cow<'a, UserMessage> {
        // "From schedule …" is the person's row; the provider gets only the prompt, plus a late
        // run's timing context where the row carries one. The stored message keeps both as written.
        if message.parts.iter().any(schedules::is_schedule_row) {
            let prompt = UserMessage {
                parts: message
                    .parts
                    .iter()
                    .filter_map(|part| match part {
                        ContentPart::SystemRow { kind: SystemRowKind::Schedule, context: Some(context), .. } => {
                            Some(ContentPart::Text { text: context.clone() })
                        }
                        part if schedules::is_schedule_row(part) => None,
                        part => Some(part.clone()),
                    })
                    .collect(),
            };
            return std::borrow::Cow::Owned(self.provider_message_with_audio(&prompt, live, delivery).into_owned());
        }
        // The tools are in this session but not set up on this machine: they reach another one.
        let remote_only = live.computer_tools && !self.inner.computer.locally_offerable();
        let computer = crate::computer::ComputerUse::expand_mention(message, live.computer_tools, remote_only);
        let remote_only = live.browser_tools && !self.inner.browser.locally_offerable();
        let computer =
            crate::browser_use::BrowserUse::expand_mention(computer.as_ref().unwrap_or(message), live.browser_tools, remote_only)
                .or(computer);
        let items = match self.expand_item_mentions(computer.as_ref().unwrap_or(message)) {
            Some(expanded) => std::borrow::Cow::Owned(expanded),
            None => match computer {
                Some(expanded) => std::borrow::Cow::Owned(expanded),
                None => std::borrow::Cow::Borrowed(message),
            },
        };
        let (store, assets) = (&self.inner.store, &self.inner.paths.assets);
        let chips = match crate::chips::expand(&items, |id| {
            let id: AssetId = id.parse().ok()?;
            store.asset_get(id).ok().flatten()?;
            Some(assets.join(id.to_string()))
        }) {
            Some(expanded) => std::borrow::Cow::Owned(expanded),
            None => items,
        };
        match self.expand_file_attachments(&chips, delivery) {
            Some(expanded) => std::borrow::Cow::Owned(expanded),
            None => chips,
        }
    }

    /// A message that names an upload this machine doesn't have is refused before anything starts: the agent would
    /// get only the name. A draft that changed machines after the upload is the usual cause.
    pub(crate) fn ensure_attachments_here(&self, message: &UserMessage) -> Result<()> {
        for part in &message.parts {
            if let ContentPart::Attachment { asset_id, name, .. } = part
                && (self.inner.store.asset_get(*asset_id)?.is_none() || !self.inner.paths.assets.join(asset_id.to_string()).is_file())
            {
                return Err(MissingAttachment { name: name.clone() }.into());
            }
        }
        Ok(())
    }

    /// An attached file the daemon did not inline (a document, not an image) becomes its path on this machine, so the
    /// agent can read it; drivers alone only know its name. Sends are refused when an upload is missing
    /// (`ensure_attachments_here`); one removed since keeps the name.
    fn expand_file_attachments(&self, message: &UserMessage, delivery: Option<audio_capability::AudioDelivery>) -> Option<UserMessage> {
        if !message.parts.iter().any(|part| matches!(part, ContentPart::Attachment { .. })) {
            return None;
        }
        let parts = message
            .parts
            .iter()
            .map(|part| match part {
                ContentPart::Attachment { asset_id, name, media_type, size, duration_ms } => match self.asset_file(*asset_id) {
                    Some(path) if audio_capability::claims_audio(name, media_type) => {
                        // Audio that did not go natively stays visible as
                        // a file reference, with the reason (#412).
                        let reason = match delivery {
                            Some(audio_capability::AudioDelivery::Native) if *size > audio_capability::MAX_NATIVE_AUDIO_BYTES => {
                                "it is over the 25 MB native audio limit"
                            }
                            Some(audio_capability::AudioDelivery::Native) => "its format could not be confirmed from its contents",
                            Some(audio_capability::AudioDelivery::FileReference(reason)) => reason,
                            None => "the model has not said it accepts audio",
                        };
                        let duration = duration_ms.map(|ms| format!(", {}", format_duration_ms(ms))).unwrap_or_default();
                        ContentPart::Text {
                            text: format!(
                                "\n[attached audio {name}{duration}, sent as a file reference because {reason}; read it at {}]\n",
                                path.display()
                            ),
                        }
                    }
                    Some(path) => ContentPart::Text { text: format!("\n[attached file {name}, read it at {}]\n", path.display()) },
                    None => part.clone(),
                },
                other => other.clone(),
            })
            .collect();
        Some(UserMessage { parts })
    }

    /// The provider copy with each audio attachment the file's own
    /// header confirms, within the native size bound, inlined as native
    /// audio in its original format. The stored message keeps the
    /// attachment; an unconfirmed or oversized file stays an attachment
    /// and `expand_file_attachments` names it as a file reference.
    fn inline_audio_attachments(&self, message: &UserMessage) -> UserMessage {
        use base64::Engine;
        let parts = message
            .parts
            .iter()
            .map(|part| match part {
                ContentPart::Attachment { asset_id, name, media_type, size, duration_ms }
                    if audio_capability::claims_audio(name, media_type) && *size <= audio_capability::MAX_NATIVE_AUDIO_BYTES =>
                {
                    let path = self.inner.paths.assets.join(asset_id.to_string());
                    match std::fs::read(&path)
                        .ok()
                        .and_then(|bytes| audio_capability::sniff_audio(&bytes[..bytes.len().min(64 * 1024)]).map(|format| (bytes, format)))
                    {
                        Some((bytes, format)) => ContentPart::Audio {
                            media_type: format.media_type.to_string(),
                            data: base64::engine::general_purpose::STANDARD.encode(bytes),
                            name: Some(name.clone()),
                            duration_ms: duration_ms.or(format.duration_ms),
                        },
                        None => part.clone(),
                    }
                }
                other => other.clone(),
            })
            .collect();
        UserMessage { parts }
    }
}

/// A recording's playing time as `1:05` (or `1:02:03` past an hour).
pub(crate) fn format_duration_ms(ms: u64) -> String {
    let seconds = ms / 1000;
    if seconds >= 3600 {
        format!("{}:{:02}:{:02}", seconds / 3600, (seconds % 3600) / 60, seconds % 60)
    } else {
        format!("{}:{:02}", seconds / 60, seconds % 60)
    }
}

/// A message's attachment was never uploaded to this machine, or its upload
/// expired before the message was sent (an unreferenced upload is reclaimed
/// after its pending grace).
#[derive(Debug)]
pub(crate) struct MissingAttachment {
    pub name: String,
}

impl std::fmt::Display for MissingAttachment {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{} didn't upload to this machine, or its upload expired. Attach it again.", self.name)
    }
}

impl std::error::Error for MissingAttachment {}

/// How many times a transient provider start failure is attempted before the
/// waiting turn fails, and how long a send waits for a previous session's
/// close barrier before failing with a clear reason instead of hanging.
const SPAWN_ATTEMPTS: usize = 3;
const RELEASE_WAIT: Duration = Duration::from_secs(30);

/// Backoff before the next start attempt: 200 ms, then 800 ms, capped.
fn spawn_backoff(attempt: usize) -> Duration {
    Duration::from_millis(200u64.saturating_mul(4u64.saturating_pow(u32::try_from(attempt).unwrap_or(u32::MAX))).min(2_000))
}

/// `Problem.subject`s of a refused queue move (`packages/koko-client/src/problems.ts`).
pub(crate) const QUEUE_ANCHOR_GONE_SUBJECT: &str = "queue_anchor_gone";
pub(crate) const QUEUE_ANCHOR_STALE_SUBJECT: &str = "queue_anchor_stale";
pub(crate) const QUEUE_BOUNDARY_SUBJECT: &str = "queue_boundary";
pub(crate) const QUEUE_EDITING_SUBJECT: &str = "queue_editing";

/// A queue move the current queue refuses. Typed so the RPC layer answers
/// with a conflict `Problem` the client resolves by re-reading the queue,
/// not a bare failure.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum QueueMoveRefused {
    /// The moved follow-up or its named neighbor already started or was removed.
    Gone,
    /// Both rows are still queued, but they are no longer neighbors: the
    /// queue changed under the client (another reorder, insert, or removal).
    Stale,
    /// The move would cross the dispatch boundary: one of the two rows is
    /// the head the queue worker has claimed and is already sending.
    Boundary,
    /// One of the two rows is being edited under an edit lock; moving it
    /// would change the queue under the editor.
    Editing,
}

impl std::fmt::Display for QueueMoveRefused {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::Gone => "A follow-up in this move already started or was removed; refresh the queue",
            Self::Stale => "The queue changed while moving; refresh the queue and try again",
            Self::Boundary => "The next follow-up is already sending; refresh the queue and try again",
            Self::Editing => "A follow-up in this move is being edited; finish the edit and try again",
        })
    }
}

impl std::error::Error for QueueMoveRefused {}

/// `Problem.subject`s of a refused queue merge (`packages/koko-client/src/problems.ts`).
pub(crate) const QUEUE_MERGE_GONE_SUBJECT: &str = "queue_merge_gone";
pub(crate) const QUEUE_MERGE_STALE_SUBJECT: &str = "queue_merge_stale";
pub(crate) const QUEUE_MERGE_BOUNDARY_SUBJECT: &str = "queue_merge_boundary";
pub(crate) const QUEUE_MERGE_INCOMPATIBLE_SUBJECT: &str = "queue_merge_incompatible";
pub(crate) const QUEUE_MERGE_EDITING_SUBJECT: &str = "queue_merge_editing";

/// A queue merge the current queue refuses. Typed so the RPC layer answers
/// with a conflict `Problem` the client resolves by re-reading the queue,
/// not a bare failure.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum QueueMergeRefused {
    /// One of the two follow-ups already started or was removed.
    Gone,
    /// Both rows are still queued, but they are no longer adjacent in this
    /// order: the queue changed under the client.
    Stale,
    /// One of the two rows is the head the queue worker has claimed and is
    /// already sending, so the merge would cross the dispatch boundary.
    Boundary,
    /// The rows do not belong together: a relayed or Koko-added message, or
    /// dispatch settings (target, permission) that differ, so folding one
    /// into the other would change where or how it sends.
    Incompatible,
    /// One of the two rows is being edited under an edit lock; folding it
    /// would change the message under the editor.
    Editing,
}

impl std::fmt::Display for QueueMergeRefused {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::Gone => "A follow-up in this merge already started or was removed; refresh the queue",
            Self::Stale => "The queue changed while merging; refresh the queue and try again",
            Self::Boundary => "The next follow-up is already sending; refresh the queue and try again",
            Self::Incompatible => "These follow-ups cannot merge; they send from different sources or with different settings",
            Self::Editing => "A follow-up in this merge is being edited; finish the edit and try again",
        })
    }
}

impl std::error::Error for QueueMergeRefused {}

/// How long an edit lock stands without renewal. The editor renews while
/// it is open; a phone that vanishes mid-edit cannot wedge the queue past
/// this lease, and removal clears a lock at once regardless.
const QUEUE_EDIT_LOCK_LEASE: Duration = Duration::from_secs(600);

/// One device's edit session holding a queued follow-up. `holder` is the
/// calling principal as the RPC layer authenticated it (device token or
/// machine grant), never a client-claimed name.
struct QueueEditHolder {
    holder: String,
    session_id: Uuid,
    expires_at: Instant,
}

/// The edit locks on one queued row, plus the version naming this
/// incarnation of the row on this machine. The version survives the last
/// unlock so a stale receipt stays recognisable, and dies with the row:
/// a re-queued row or another machine's queue mints a fresh one.
struct QueueEditState {
    queue_version: String,
    holders: Vec<QueueEditHolder>,
}

impl QueueEditState {
    fn prune(&mut self, now: Instant) {
        self.holders.retain(|holder| holder.expires_at > now);
    }
    fn held(&mut self, now: Instant) -> bool {
        self.prune(now);
        !self.holders.is_empty()
    }
}

/// `Problem.subject` of a steer that named its turn (`expected_turn_id`) and
/// was refused because that turn is no longer the running one
/// (`packages/koko-client/src/problems.ts`). The client tells it apart from a
/// transport failure and queues the message behind its follow-ups instead of
/// letting it start a turn ahead of them.
pub(crate) const STEER_TURN_ENDED_SUBJECT: &str = "steer_turn_ended";

/// A named steer whose turn ended, or whose provider would not take it into
/// that turn. Typed so the RPC layer answers with a conflict `Problem` the
/// client resolves by requeueing in its own order. The message is never
/// recorded before this refusal, so the same id can queue right after.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct SteerTurnEnded {
    pub expected_turn_id: TurnId,
}

impl std::fmt::Display for SteerTurnEnded {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("That turn has ended, so your message was not steered into it. Queue it to keep it in line.")
    }
}

impl std::error::Error for SteerTurnEnded {}

/// Whether a queued message is the user's own follow-up, the only kind a
/// merge may fold: a relayed thread message, a delegated-results batch, or
/// a Koko-added row carries delivery semantics of its own.
fn mergeable_source(message: &UserMessage) -> bool {
    !message
        .parts
        .iter()
        .any(|part| matches!(part, ContentPart::ThreadMessage { .. } | ContentPart::AgentResults { .. } | ContentPart::SystemRow { .. }))
}

/// The parts of two queued follow-ups as one message: both part lists in
/// order, so attachments keep their relative order and their paragraph,
/// with a blank line between the two bodies where they meet.
fn merged_parts(first: &UserMessage, second: &UserMessage) -> Vec<ContentPart> {
    let mut parts = first.parts.clone();
    if parts.is_empty() {
        return second.parts.clone();
    }
    if second.parts.is_empty() {
        return parts;
    }
    match (parts.last_mut(), second.parts.first()) {
        (Some(ContentPart::Text { text }), Some(ContentPart::Text { text: next })) => {
            if !text.ends_with("\n\n") && !next.starts_with("\n\n") {
                text.push_str(if text.ends_with('\n') || next.starts_with('\n') { "\n" } else { "\n\n" });
            }
        }
        _ => parts.push(ContentPart::Text { text: "\n\n".into() }),
    }
    parts.extend(second.parts.iter().cloned());
    parts
}

/// `Problem.subject`s of a send refused by its agent's update, and of an update
/// request refused because one is already running or the agent is off
/// (`packages/koko-client/src/problems.ts`).
pub(crate) const AGENT_UPDATE_FAILED_SUBJECT: &str = "agent_update_failed";
pub(crate) const AGENT_UPDATE_TIMED_OUT_SUBJECT: &str = "agent_update_timed_out";
pub(crate) const AGENT_UPDATE_RUNNING_SUBJECT: &str = "agent_update_running";
pub(crate) const AGENT_UPDATE_DISABLED_SUBJECT: &str = "agent_update_disabled";

/// A send (or an update request) refused by an agent update. Typed so the RPC
/// layer answers with a `Problem` (title, hint, subject) the client words
/// from, and so a refused send is known retryable under the same message id:
/// no turn was started for it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum AgentUpdateRefused {
    /// The send waited through an update that failed.
    Failed { kind: ProviderKind },
    /// The send waited past its bound and the update is still running.
    TimedOut { kind: ProviderKind },
    /// An update for this agent is already queued or running.
    AlreadyRunning { kind: ProviderKind },
    /// The agent is disabled or not configured on this machine.
    Disabled { kind: ProviderKind },
}

impl AgentUpdateRefused {
    pub(crate) fn kind(self) -> ProviderKind {
        match self {
            Self::Failed { kind } | Self::TimedOut { kind } | Self::AlreadyRunning { kind } | Self::Disabled { kind } => kind,
        }
    }
    pub(crate) fn subject(self) -> &'static str {
        match self {
            Self::Failed { .. } => AGENT_UPDATE_FAILED_SUBJECT,
            Self::TimedOut { .. } => AGENT_UPDATE_TIMED_OUT_SUBJECT,
            Self::AlreadyRunning { .. } => AGENT_UPDATE_RUNNING_SUBJECT,
            Self::Disabled { .. } => AGENT_UPDATE_DISABLED_SUBJECT,
        }
    }
    pub(crate) fn title(self) -> String {
        let agent = self.kind().display_name();
        match self {
            Self::Failed { .. } => format!("{agent} update failed"),
            Self::TimedOut { .. } => format!("{agent} is still updating"),
            Self::AlreadyRunning { .. } => format!("{agent} is already updating"),
            Self::Disabled { .. } => format!("{agent} is off on this machine"),
        }
    }
    pub(crate) fn hint(self) -> String {
        let agent = self.kind().display_name();
        match self {
            Self::Failed { .. } => {
                format!("Your message was not sent. Check the {agent} installation, then try sending again.")
            }
            Self::TimedOut { .. } => "Your message was not sent; try sending again once the update finishes.".into(),
            Self::AlreadyRunning { .. } => "Wait for that update to finish before asking for another.".into(),
            Self::Disabled { .. } => {
                format!("Enable {agent} in Settings \u{203a} Agent providers, or install it, before updating it.")
            }
        }
    }
}

impl std::fmt::Display for AgentUpdateRefused {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}. {}", self.title(), self.hint())
    }
}

impl std::error::Error for AgentUpdateRefused {}

/// One agent's update gate: the read/write lock sends and updates already
/// held, plus how the latest update ended. A send that waited records the
/// generation it waited on, so a later update's outcome can never be read
/// as the one it waited through.
pub(crate) struct HarnessGate {
    lock: Arc<tokio::sync::RwLock<()>>,
    state: std::sync::Mutex<HarnessGateState>,
}

#[derive(Default)]
struct HarnessGateState {
    next_generation: u64,
    updating: Option<u64>,
    last_outcome: Option<(u64, AgentUpdateWaitOutcome)>,
}

impl HarnessGate {
    fn new() -> Self {
        Self { lock: Arc::new(tokio::sync::RwLock::new(())), state: std::sync::Mutex::new(HarnessGateState::default()) }
    }
    /// The generation of the update holding the gate, if one is.
    fn updating_generation(&self) -> Option<u64> {
        self.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).updating
    }
    /// How generation `generation` ended, once it has.
    fn outcome(&self, generation: u64) -> Option<AgentUpdateWaitOutcome> {
        let state = self.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        state.last_outcome.and_then(|(ended, outcome)| (generation == 0 || ended == generation).then_some(outcome))
    }
    fn begin(&self) -> u64 {
        let mut state = self.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        state.next_generation += 1;
        state.updating = Some(state.next_generation);
        state.next_generation
    }
    fn finish(&self, generation: u64, outcome: AgentUpdateWaitOutcome) {
        let mut state = self.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if state.updating == Some(generation) {
            state.updating = None;
        }
        state.last_outcome = Some((generation, outcome));
    }
}

/// The write side of a [`HarnessGate`], held for one update. Dropping it
/// records how the update ended (deferred, unless [`Self::finish`] said
/// otherwise) before the lock opens, and wakes the queue worker so a
/// follow-up held by this update dispatches promptly.
pub struct HarnessUpdateGuard {
    gate: Arc<HarnessGate>,
    generation: u64,
    outcome: Option<AgentUpdateWaitOutcome>,
    queue_wakeup: Arc<Notify>,
    guard: Option<tokio::sync::OwnedRwLockWriteGuard<()>>,
}

impl HarnessUpdateGuard {
    /// Record how the update ended; the record lands when the guard drops,
    /// before any waiting send can take the read side.
    pub fn finish(&mut self, outcome: AgentUpdateWaitOutcome) {
        self.outcome = Some(outcome);
    }
}

impl Drop for HarnessUpdateGuard {
    fn drop(&mut self) {
        self.gate.finish(self.generation, self.outcome.unwrap_or(AgentUpdateWaitOutcome::Deferred));
        // Open the gate before waking the queue worker, so its first drain
        // already sees the update over instead of re-arming its fallback.
        drop(self.guard.take());
        self.queue_wakeup.notify_one();
    }
}

/// Announces one direct send's wait for its agent's update: a typed waiting
/// event when the wait starts and the matching ended event on every exit,
/// including the send future being dropped mid-wait.
struct AgentUpdateWaitAnnouncer {
    orchestrator: Orchestrator,
    thread_id: ThreadId,
    message_id: MessageId,
    waiting: Option<(ProviderKind, Arc<HarnessGate>, u64)>,
}

impl AgentUpdateWaitAnnouncer {
    fn begin(&mut self, kind: ProviderKind, gate: Arc<HarnessGate>, generation: u64) {
        if self
            .waiting
            .as_ref()
            .is_some_and(|(waiting_kind, _, waiting_generation)| *waiting_kind == kind && *waiting_generation == generation)
        {
            return;
        }
        if let Some((previous, _, _)) = self.waiting.take() {
            self.emit_ended(previous, AgentUpdateWaitOutcome::Deferred);
        }
        self.waiting = Some((kind, gate, generation));
        let _ = self.orchestrator.emit(
            self.thread_id,
            None,
            EventPayload::SendWaitingForAgentUpdate {
                message_id: self.message_id,
                provider: kind,
                text: format!("{} is updating. Your message will send when the update finishes.", kind.display_name()),
            },
        );
    }
    /// End the announced wait, if any. Returns the generation waited on.
    fn end(&mut self, outcome: AgentUpdateWaitOutcome) -> Option<u64> {
        let (kind, _, generation) = self.waiting.take()?;
        self.emit_ended(kind, outcome);
        Some(generation)
    }
    /// End the wait with the outcome the gate recorded for it. A generation
    /// of 0 means the waiter arrived in the instant before the update
    /// recorded its generation; the gate's latest outcome is that update's,
    /// because the waiter still holds the read side.
    fn end_recorded(&mut self) -> Option<(ProviderKind, AgentUpdateWaitOutcome)> {
        let (kind, gate, generation) = self.waiting.take()?;
        let outcome = gate.outcome(generation).unwrap_or(AgentUpdateWaitOutcome::Deferred);
        self.emit_ended(kind, outcome);
        Some((kind, outcome))
    }
    fn emit_ended(&self, kind: ProviderKind, outcome: AgentUpdateWaitOutcome) {
        let agent = kind.display_name();
        let text = match outcome {
            AgentUpdateWaitOutcome::Succeeded => format!("{agent} update finished. Your message is sending."),
            AgentUpdateWaitOutcome::Failed => format!("{agent} update failed. Your message was not sent."),
            AgentUpdateWaitOutcome::TimedOut => format!("{agent} is still updating. Your message was not sent."),
            AgentUpdateWaitOutcome::Cancelled => "The wait for the update ended. Your message was not sent.".into(),
            AgentUpdateWaitOutcome::Deferred => format!("The {agent} update did not run. Your message is sending."),
        };
        let _ = self.orchestrator.emit(
            self.thread_id,
            None,
            EventPayload::SendAgentUpdateWaitEnded { message_id: self.message_id, provider: kind, outcome, text },
        );
    }
}

impl Drop for AgentUpdateWaitAnnouncer {
    fn drop(&mut self) {
        if let Some((kind, _, _)) = self.waiting.take() {
            self.emit_ended(kind, AgentUpdateWaitOutcome::Cancelled);
        }
    }
}

/// Whether a session with these restrictions sees this bridge tool.
fn restrictions_allow(restrictions: &koko_drivers::NativeToolRestrictions, probe: &str) -> bool {
    (restrictions.allowed_tools.is_empty() || restrictions.allowed_tools.iter().any(|tool| tool == probe))
        && !restrictions.denied_tools.iter().any(|tool| tool == probe)
}

/// Computer-use consent for one tool call, bound to its owning turn.
struct ComputerConsent<'a> {
    orchestrator: &'a Orchestrator,
    thread_id: ThreadId,
    turn_id: TurnId,
    live: Arc<LiveSession>,
}

impl crate::computer::ConsentGate for ComputerConsent<'_> {
    fn ask(&self, request: crate::computer::ConsentRequest) -> futures::future::BoxFuture<'_, Result<crate::computer::ConsentAnswer>> {
        Box::pin(self.orchestrator.ask_computer_consent(self.thread_id, self.turn_id, &self.live, request))
    }

    fn cancelled(&self) -> futures::future::BoxFuture<'_, bool> {
        Box::pin(async move {
            self.live.is_released() || self.live.turn.lock().await.as_ref().is_none_or(|turn| turn.id != self.turn_id || turn.completed)
        })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RuntimeTaskUpdateKind {
    Progress,
    Resume,
    Complete,
}

/// Idle expiry includes suspend time, which `Instant` does not count on macOS.
/// Keep both clocks so moving the wall clock backward cannot extend a session
/// beyond its normal awake-time limit. A forward clock change can expire an
/// idle process early; its conversation remains resumable.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct SessionActivityTime {
    monotonic: Instant,
    wall: SystemTime,
}

impl SessionActivityTime {
    fn now() -> Self {
        Self { monotonic: Instant::now(), wall: SystemTime::now() }
    }

    fn idle_for(self, now: Instant, wall_now: SystemTime) -> Duration {
        now.saturating_duration_since(self.monotonic).max(wall_now.duration_since(self.wall).unwrap_or_default())
    }
}

/// `meta` key recording that a provider conversation received Koko's
/// instructions block (for harnesses that carry it in the conversation).
fn instructions_key(session_id: &str) -> String {
    format!("instructions_delivered:{session_id}")
}

/// Harnesses that reply by themselves after a turn settled (Claude's background tasks, Antigravity's
/// backgrounded commands on ACP): that reply reopens the settled turn (`TurnResumed`) as its own
/// response segment instead of arriving with no turn or folding into the settled response.
/// The thread's turns in the order they started, from the event log.
fn turn_order(events: &[ThreadEvent]) -> Vec<TurnId> {
    let mut order = Vec::new();
    for event in events {
        if matches!(event.payload, EventPayload::TurnStarted { .. })
            && let Some(turn_id) = event.turn_id
            && !order.contains(&turn_id)
        {
            order.push(turn_id);
        }
    }
    order
}

/// Whether a native fork can cut between the last kept turn and the first
/// dropped turn. Each harness cuts by a different anchor: Claude Code
/// resumes at the kept turn's last entry, Muse Code cuts after the kept
/// turn it can name, and the rest fork before the dropped turn. A kept
/// `/compact` or failed turn records no Claude end anchor, so forking
/// there would resume the whole session and keep the dropped turns; the
/// portable handoff carries the kept turns instead.
fn fork_cut_anchor(kind: ProviderKind, keep: Option<&Checkpoint>, drop: Option<&Checkpoint>) -> bool {
    match kind {
        ProviderKind::ClaudeCode => keep.is_some_and(|c| c.provider_turn_end.is_some()),
        ProviderKind::Muse => keep.is_some_and(|c| c.provider_turn_id.is_some()),
        _ => drop.is_some_and(|c| c.provider_turn_id.is_some()),
    }
}

/// Whether two thread folders are the same directory, resolving symlinks
/// where the filesystem allows.
fn same_folder(a: &str, b: &str) -> bool {
    let canonical = |path: &str| std::fs::canonicalize(path).unwrap_or_else(|_| std::path::PathBuf::from(path));
    canonical(a) == canonical(b)
}

fn resumes_settled_turns(kind: ProviderKind) -> bool {
    matches!(kind, ProviderKind::ClaudeCode | ProviderKind::Antigravity | ProviderKind::Muse)
}

/// Harnesses with no system channel: Koko's instructions block is the start of the first prompt.
fn carries_instructions_in_conversation(kind: ProviderKind) -> bool {
    matches!(kind, ProviderKind::Cursor | ProviderKind::Antigravity | ProviderKind::GrokBuild)
}

/// How a send is taken: queued behind a running turn or started now, whether
/// its id may replay, an interaction mode for this turn only, and whether a
/// request-too-large rejection continues as a handoff (`oversized.rs`).
struct SendOptions {
    queued: bool,
    retryable: bool,
    interaction_override: Option<InteractionMode>,
    recover_oversized: bool,
}

/// How `send_with_id` took a message.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(super) enum Admission {
    /// It started a turn.
    Started,
    /// A retry of a message that already started a turn.
    Replayed,
    /// It waits in the thread's queue (a Coordinator's context is being refreshed).
    Queued,
}

/// How long a queued message may hold the turn lock while a harness takes it.
const QUEUE_STEER_TIMEOUT: Duration = Duration::from_secs(if cfg!(test) { 1 } else { 10 });

#[derive(Debug, thiserror::Error)]
#[error("The agent did not answer in time, so the message stays queued.")]
pub(super) struct SteerTimedOut;

/// Who is steering a turn. Only a person's message may restart the turn on a
/// newly selected target; Koko's own deliveries (agent results, thread
/// messages) are queued for the next turn instead.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum SteerSource {
    Client,
    Koko,
    /// The queue worker handing its claimed row to the running turn. Like
    /// `Koko` it never restarts a turn or requeues, and the row being pending
    /// is expected rather than a reason to answer "queued".
    Queue,
}

struct ActiveTurn {
    id: TurnId,
    /// Distinguishes repeated native continuations of the same persisted turn.
    response_id: Uuid,
    /// Time after the harness was ready; retained for provider-reported turn duration fallback.
    started: std::time::Instant,
    /// Time immediately before `TurnStarted` was persisted, for end-to-end startup timing.
    startup_started: std::time::Instant,
    provider: ProviderKind,
    session_reused: bool,
    first_event_observed: bool,
    /// Provider origin + message id -> our MessageId, so root and child ids can
    /// never collide even if a provider reuses identifiers across threads.
    messages: HashMap<(EventOrigin, String), MessageId>,
    /// Logical message currently receiving deltas for each origin. Provider
    /// item ids are aliases: chunk and completion frames may disagree on them.
    active_messages: HashMap<EventOrigin, MessageId>,
    /// Last completed non-empty root message; persisted with TurnCompleted so
    /// clients never have to guess which assistant row is the final answer.
    terminal_message_id: Option<MessageId>,
    completed: bool,
    /// Cumulative accounting of a settled response whose background tasks may
    /// still report: the continuation reopens this turn as its own segment
    /// and retains stable message ids, while usage and cost keep summing.
    pending_completion: Option<PendingTurnCompletion>,
    /// A Koko-internal turn (the rotation handoff): its output is collected
    /// here and never persisted, and clients never see the turn.
    internal: Option<rotation::InternalTurn>,
    /// The context-refresh seed this turn's message carried. It is cleared once the
    /// turn completes, so a provider that failed before reading it gets it again.
    rotation_seed: Option<rotation::RotationSeed>,
    /// The turn waits for its expired login to refresh (`expired_login.rs`).
    login_recovery: Option<expired_login::LoginRecoveryWait>,
    /// This turn already recovered once from an expired login; a second
    /// authentication failure surfaces instead of looping.
    login_recovery_attempted: bool,
    /// Network-edge retries this turn has already scheduled (`network_edge.rs`);
    /// a further labelled block after the cap fails the turn instead.
    network_edge_attempts: u8,
    /// Watches this turn's tool calls for a stable loop (`tool_loop.rs`).
    /// A new user turn builds a new `ActiveTurn`, so counting resets there.
    tool_loop: tool_loop::ToolLoopGuard,
    /// Fails this turn if the provider makes no real progress for too
    /// long (`turn_watchdog.rs`); no budget for harnesses whose driver
    /// already carries the guard.
    progress_watch: turn_watchdog::ProgressWatch,
}

#[derive(Clone)]
struct PendingTurnCompletion {
    stop_reason: StopReason,
    usage: Usage,
    cost_usd: Option<f64>,
    duration_ms: u64,
    anchors: TurnAnchors,
    partial: bool,
    /// What of the cumulative figures above already landed on the turn's
    /// usage row, so a later segment writes only its own delta onto that
    /// row instead of replacing a failed attempt's recorded tokens.
    recorded_usage: Usage,
    recorded_cost_usd: Option<f64>,
    recorded_duration_ms: u64,
}

impl PendingTurnCompletion {
    fn merge(
        &mut self,
        stop_reason: StopReason,
        usage: Usage,
        cost_usd: Option<f64>,
        duration_ms: u64,
        anchors: TurnAnchors,
        partial: bool,
    ) {
        self.stop_reason = stop_reason;
        self.partial |= partial || stop_reason != StopReason::Completed;
        self.usage.add(&usage);
        // A segment's negative reported cost is bad data, not a refund:
        // drop it here so it cannot net against another segment's charge.
        let cost_usd = cost_usd.filter(|cost| *cost >= 0.0);
        self.cost_usd = match (self.cost_usd, cost_usd) {
            (Some(left), Some(right)) => Some(left + right),
            (left, right) => left.or(right),
        };
        self.duration_ms = self.duration_ms.saturating_add(duration_ms);
        if anchors.turn_id.is_some() {
            self.anchors.turn_id = anchors.turn_id;
        }
        if anchors.previous_end.is_some() {
            self.anchors.previous_end = anchors.previous_end;
        }
    }
}

impl PendingTurnCompletion {
    /// The part of the cumulative figures not yet on the usage row.
    fn unrecorded(&self) -> (Usage, Option<f64>, u64) {
        let sub = |now: u64, before: u64| now.saturating_sub(before);
        let usage = Usage {
            input_tokens: sub(self.usage.input_tokens, self.recorded_usage.input_tokens),
            output_tokens: sub(self.usage.output_tokens, self.recorded_usage.output_tokens),
            cache_read_tokens: sub(self.usage.cache_read_tokens, self.recorded_usage.cache_read_tokens),
            cache_write_tokens: sub(self.usage.cache_write_tokens, self.recorded_usage.cache_write_tokens),
            cache_write_1h_tokens: sub(self.usage.cache_write_1h_tokens, self.recorded_usage.cache_write_1h_tokens),
            reasoning_tokens: sub(self.usage.reasoning_tokens, self.recorded_usage.reasoning_tokens),
            other_input_tokens: sub(self.usage.other_input_tokens, self.recorded_usage.other_input_tokens),
            other_output_tokens: sub(self.usage.other_output_tokens, self.recorded_usage.other_output_tokens),
            other_cache_read_tokens: sub(self.usage.other_cache_read_tokens, self.recorded_usage.other_cache_read_tokens),
            other_cache_write_tokens: sub(self.usage.other_cache_write_tokens, self.recorded_usage.other_cache_write_tokens),
            // A tier, not a count: the row keeps whatever the turn reported (`fast = MAX(...)`).
            fast: self.usage.fast,
        };
        let cost = match (self.cost_usd, self.recorded_cost_usd) {
            (Some(now), Some(before)) => Some((now - before).max(0.0)),
            (now, None) => now,
            (None, Some(_)) => None,
        };
        (usage, cost, sub(self.duration_ms, self.recorded_duration_ms))
    }

    fn mark_recorded(&mut self) {
        self.recorded_usage = self.usage.clone();
        self.recorded_cost_usd = self.cost_usd;
        self.recorded_duration_ms = self.duration_ms;
    }
}

impl LiveSession {
    // A Codex account can still own background work on an older native ID
    // after the foreground conversation has moved to a fork.
    fn retained_identity(identity: &str, provider: ProviderKind, native_id: Option<&str>) -> String {
        match (provider, native_id) {
            (ProviderKind::Codex, Some(id)) => format!("{identity}:{id}"),
            _ => identity.to_owned(),
        }
    }

    fn touch(&self) {
        *self.last_activity.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = SessionActivityTime::now();
    }

    fn last_activity(&self) -> SessionActivityTime {
        *self.last_activity.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn mark_released(&self) {
        self.released.store(true, Ordering::Relaxed);
    }

    fn is_released(&self) -> bool {
        self.released.load(Ordering::Relaxed)
    }
}

/// One agent process the daemon closed because nothing needed it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SessionRelease {
    pub thread_id: ThreadId,
    pub reason: SessionReleaseReason,
}

/// Live-session counts for `daemon.activity` and the idle-exit decision.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct SessionActivity {
    /// Threads with an agent process alive.
    pub live: usize,
    /// Live sessions with no turn, approval, or background work in progress.
    pub idle: usize,
}

pub const DEFAULT_TITLE: &str = "New thread";

/// Total budget for a thread's first generated title, shared by every
/// candidate and retry in the helper chain (#297). Tens of seconds: long
/// enough for a cold helper CLI, short enough that a hanging provider
/// leaves the plain derived title instead of a regenerating shimmer
/// minutes after the turn finished. Explicit regeneration is unbudgeted.
const FIRST_TITLE_BUDGET: Duration = Duration::from_secs(30);

/// How long a turn waits for its "before" snapshot (#148). Hashing a very
/// large tree can take minutes, and the turn does not start until the
/// baseline is taken. Past this budget the snapshot is stopped and the turn
/// goes on without one, with a warning in the thread: it can't be undone or
/// diffed, which is said rather than implied by a missing checkpoint. The
/// next turn tries again, and its stat cache makes a retry cheaper.
const CHECKPOINT_BASELINE_BUDGET: Duration = Duration::from_secs(90);

/// How one helper request runs down its candidate chain: which feature it
/// serves, the provider the person explicitly configured for it (when
/// there is one), and the total budget every candidate shares.
struct HelperChain {
    feature: methods::HelperTextFeature,
    configured: Option<ProviderKind>,
    budget: Option<Duration>,
}

/// Run one helper attempt inside the chain's shared deadline, if any.
/// `None` means the deadline cancelled the attempt.
async fn within_helper_budget<T>(
    deadline: Option<(tokio::time::Instant, Duration)>,
    attempt: impl std::future::Future<Output = T>,
) -> Option<T> {
    match deadline {
        Some((deadline, _)) => tokio::time::timeout_at(deadline, attempt).await.ok(),
        None => Some(attempt.await),
    }
}

impl Orchestrator {
    pub fn new(
        store: Store,
        drivers: DriverRegistry,
        events: crate::bounded_broadcast::Sender<ThreadEvent>,
        paths: Paths,
        settings: SettingsStore,
    ) -> Self {
        let app_tools = crate::app_tools::AppTools::new(store.clone(), crate::terminal::TerminalManager::default());
        let computer = crate::computer::ComputerUse::new(settings.clone());
        let browser = crate::browser_use::BrowserUse::new(settings.clone(), &paths.root);
        let mcp_gateway = crate::mcp_gateway::McpGateway::open(store.clone(), &paths.root);
        mcp_gateway.spawn_idle_stops();
        let catalog_file = paths.root.join("cache").join("provider-catalogs.json");
        let usage = crate::usage::UsageMonitor::new(store.clone(), settings.clone());
        let task_threads = store.task_run_thread_ids().map(|ids| ids.into_iter().collect::<HashSet<_>>()).unwrap_or_else(|error| {
            tracing::warn!(%error, "could not load the threads that run tasks");
            HashSet::new()
        });
        let pals = crate::pals::PalService::new(store.clone(), &paths.root);
        Self {
            inner: Arc::new(Inner {
                commands: std::sync::Mutex::new(()),
                session_admission: Mutex::new(HashMap::new()),
                checkpoint_locks: std::sync::Mutex::new(HashMap::new()),
                approval_locks: std::sync::Mutex::new(HashMap::new()),
                workspace_ops: Mutex::new(()),
                question_answers: Mutex::new(()),
                lead_commands: Mutex::new(()),
                client_thread_ids: std::sync::Mutex::new(HashMap::new()),
                worktree_settling: std::sync::Mutex::new(HashMap::new()),
                thread_updates: std::sync::Mutex::new(()),
                store,
                drivers,
                events,
                paths,
                settings,
                provider_catalogs: Arc::new(crate::state::ProviderCatalogCache::with_disk(catalog_file)),
                app_tools,
                native_tools: None,
                mcp_gateway,
                computer,
                browser,
                sessions: Mutex::new(HashMap::new()),
                prewarms: Mutex::new(HashMap::new()),
                retained_sessions: Mutex::new(HashMap::new()),
                terminal_sign_ins: std::sync::Mutex::new(HashMap::new()),
                releasing: std::sync::Mutex::new(HashMap::new()),
                harness_gates: ProviderKind::EVERY.into_iter().map(|kind| (kind, Arc::new(HarnessGate::new()))).collect(),
                helper_health: Arc::new(crate::helper_health::HelperHealth::new()),
                harness_wait_ms: std::sync::atomic::AtomicU64::new(600_000),
                catastrophic_calls: std::sync::Mutex::new(HashMap::new()),
                computer_answer_floor_ms: std::sync::atomic::AtomicU64::new(crate::computer::ANSWER_FLOOR.as_millis() as u64),
                checkpoint_baseline_budget_ms: std::sync::atomic::AtomicU64::new(CHECKPOINT_BASELINE_BUDGET.as_millis() as u64),
                pending_rewinds: Mutex::new(HashMap::new()),
                recent_removed_turns: std::sync::Mutex::new(Default::default()),
                project_clones: std::sync::Mutex::new(Default::default()),
                rewind_gate: std::sync::Mutex::new(()),
                regenerating: Mutex::new(HashMap::new()),
                recap_generating: std::sync::Mutex::new(HashSet::new()),
                queue_wakeup: Arc::new(Notify::new()),
                queue_joining: Default::default(),
                queue_refused: Default::default(),
                queue_claims: std::sync::Mutex::new(HashMap::new()),
                queue_edit_locks: std::sync::Mutex::new(HashMap::new()),
                shutting_down: std::sync::atomic::AtomicBool::new(false),
                pals,
                pal_opens: Mutex::new(()),
                thread_pals: Default::default(),
                notes_changed: tokio::sync::broadcast::channel(1024).0,
                tasks_changed: tokio::sync::broadcast::channel(1024).0,
                projects_changed: tokio::sync::broadcast::channel(64).0,
                spaces_changed: tokio::sync::broadcast::channel(64).0,
                workspace_progress: tokio::sync::broadcast::channel(256).0,
                session_progress: tokio::sync::broadcast::channel(256).0,
                session_startups: std::sync::Mutex::new(HashMap::new()),
                workspace_skips: std::sync::Mutex::new(HashMap::new()),
                outside_baselines: std::sync::Mutex::new(HashMap::new()),
                upstream_baselines: std::sync::Mutex::new(HashMap::new()),
                space_writes: std::sync::Mutex::new(()),
                preview_requests: tokio::sync::broadcast::channel(64).0,
                requests: Default::default(),
                previews: Arc::default(),
                usage,
                task_writes: std::sync::Mutex::new(()),
                task_threads: std::sync::Mutex::new(task_threads),
                task_published: std::sync::Mutex::new(HashMap::new()),
                agent_items: std::sync::Mutex::new(Default::default()),
                agent_item_ops: Mutex::new(()),
                subagents: std::sync::Mutex::new(Default::default()),
                delegation: Default::default(),
                remote: Default::default(),
                inbound: Default::default(),
                messaging: Default::default(),
                lead_git: Default::default(),
                rotation: Default::default(),
                idle_compactions: Default::default(),
                background_compactions: Default::default(),
                older_sweeps: Default::default(),
                settled_archives: Default::default(),
                resends: Default::default(),
                account_switch: Default::default(),
                schedules: schedules::ScheduleState::new(),
                drain: crate::drain::DrainGate::new(),
            }),
        }
    }

    /// Use the daemon's shared terminal registry for thread-bound app tools.
    /// Existing embedders keep an isolated empty registry by default.
    pub fn with_terminal_manager(mut self, terminals: crate::terminal::TerminalManager) -> Self {
        let store = self.inner.store.clone();
        Arc::get_mut(&mut self.inner).expect("terminal manager must be installed before cloning the orchestrator").app_tools =
            crate::app_tools::AppTools::new(store, terminals);
        self
    }

    pub fn with_previews(mut self, previews: Arc<crate::previews::tickets::PreviewTickets>) -> Self {
        Arc::get_mut(&mut self.inner).expect("preview tickets must be installed before cloning the orchestrator").previews = previews;
        self
    }

    /// Live state of the request cards, for `requests.progress` and `requests.act`.
    pub fn requests(&self) -> &crate::requests::RequestHub {
        &self.inner.requests
    }

    /// Helper-model health for `helper_models.health` and its change notification.
    pub fn helper_health(&self) -> &crate::helper_health::HelperHealth {
        &self.inner.helper_health
    }

    /// Live provider event-pump health for diagnostics (#149), worst first.
    /// Retained sessions count too: their pumps still write background work
    /// into the thread, so a failing one is the same evidence. One session
    /// instance is reported once even if both maps hold it.
    pub async fn pump_health_diagnostics(&self) -> Vec<methods::ProviderPumpHealth> {
        let mut sessions: Vec<(ThreadId, Arc<LiveSession>)> =
            self.inner.sessions.lock().await.iter().map(|(id, live)| (*id, live.clone())).collect();
        sessions.extend(self.inner.retained_sessions.lock().await.iter().map(|((id, _), (_, live))| (*id, live.clone())));
        let mut seen = HashSet::new();
        let mut pumps: Vec<(u8, std::cmp::Reverse<u64>, methods::ProviderPumpHealth)> = sessions
            .into_iter()
            .filter(|(_, live)| seen.insert(live.session_instance_id))
            .map(|(thread_id, live)| {
                let snapshot = live.pump_health.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).snapshot();
                let ingress = live.session.event_ingress();
                let ingress_lost = ingress.map_or(0, |ingress| ingress.lost());
                let rank = snapshot.diagnostic_rank(ingress_lost);
                let lost = snapshot.quarantined + ingress_lost;
                let title = self.inner.store.thread_get(thread_id).ok().flatten().map(|thread| thread.title);
                (rank, std::cmp::Reverse(lost), snapshot.into_protocol(thread_id, title, ingress))
            })
            .collect();
        pumps.sort_by_key(|a| (a.0, a.1, a.2.thread_id));
        pumps.into_iter().map(|(_, _, pump)| pump).collect()
    }

    /// Agent requests to show a page, for forwarding to connected clients.
    pub fn subscribe_preview_requests(&self) -> tokio::sync::broadcast::Receiver<methods::PreviewOpenRequestedNotification> {
        self.inner.preview_requests.subscribe()
    }

    pub fn with_native_tools(mut self, native_tools: crate::native_tools_mcp::NativeToolsGateway) -> Self {
        Arc::get_mut(&mut self.inner).expect("native tools must be installed before cloning the orchestrator").native_tools =
            Some(native_tools);
        self
    }

    pub(crate) fn computer(&self) -> &crate::computer::ComputerUse {
        &self.inner.computer
    }

    pub(crate) fn mcp_gateway(&self) -> &crate::mcp_gateway::McpGateway {
        &self.inner.mcp_gateway
    }

    pub(crate) fn usage(&self) -> &crate::usage::UsageMonitor {
        &self.inner.usage
    }

    fn revoke_native_session(&self, live: &LiveSession) {
        if let Err(error) = self.fail_session_subagent_messages(live.session_instance_id) {
            tracing::warn!(%error, "Unable to settle the closed native child inbox");
        }
        if let Some(gateway) = &self.inner.native_tools {
            gateway.revoke(live.session_instance_id);
        }
    }

    /// The drain admission gate (#305), shared with the daemon state.
    pub fn drain_gate(&self) -> crate::drain::DrainGate {
        self.inner.drain.clone()
    }

    /// Schedule runs being started right now, for the drain blocker report.
    pub fn schedule_launching(&self) -> usize {
        self.inner.schedules.launching.lock().map(|launching| launching.len()).unwrap_or(0)
    }

    /// Resolves the next time a queued follow-up may be ready to dispatch.
    pub async fn queue_changed(&self) {
        self.inner.queue_wakeup.notified().await;
    }

    /// Nothing in the daemon or the provider is using this session: no turn,
    /// no pending approval, no provider-owned background work, and the thread
    /// is not marked busy in the store.
    async fn session_parked(&self, thread_id: ThreadId, live: &LiveSession) -> Result<bool> {
        // A context refresh owns the session between its handoff turns.
        if live.turn.lock().await.as_ref().is_some_and(|turn| !turn.completed) || self.is_rotating(thread_id) {
            return Ok(false);
        }
        if live.tasks.lock().await.values().any(|task| task.status.is_active()) {
            return Ok(false);
        }
        if !live.pending.lock().await.is_empty() {
            return Ok(false);
        }
        let Some(thread) = self.inner.store.thread_get(thread_id)? else { return Ok(true) };
        Ok(!matches!(thread.status, ThreadStatus::Running | ThreadStatus::AwaitingApproval))
    }

    /// Release only a parked session owned by this daemon. Never adopt or kill
    /// an unidentified process merely because it holds a provider writer lock.
    pub async fn release_session(&self, thread_id: ThreadId) -> Result<()> {
        let (live, done, waiting) = {
            let mut sessions = self.inner.sessions.lock().await;
            let live = sessions.get(&thread_id).cloned().ok_or_else(|| anyhow!("Koko has no live agent process for this thread. If another app owns the conversation, close that session there and retry."))?;
            if !self.session_parked(thread_id, &live).await? {
                return Err(anyhow!("This agent has active work or approvals. Wait for them to finish before reconnecting."));
            }
            let (done, waiting) = self.begin_release(thread_id);
            sessions.remove(&thread_id);
            live.mark_released();
            self.revoke_native_session(&live);
            (live, done, waiting)
        };
        let this = self.clone();
        // Disconnecting the requesting client must not cancel cleanup.
        tokio::spawn(async move {
            let result = live.session.close().await;
            this.finish_release(thread_id, &waiting);
            drop(done);
            result?;
            this.emit(thread_id, None, EventPayload::ProviderSessionReleased { reason: SessionReleaseReason::Manual })?;
            Ok::<_, anyhow::Error>(())
        })
        .await??;
        Ok(())
    }

    pub async fn session_activity(&self) -> Result<SessionActivity> {
        let snapshot: Vec<(ThreadId, Arc<LiveSession>)> =
            self.inner.sessions.lock().await.iter().map(|(id, live)| (*id, live.clone())).collect();
        let mut activity = SessionActivity { live: 0, idle: 0 };
        for (thread_id, live) in &snapshot {
            if live.is_released() {
                continue;
            }
            if let Some(active) = self.inbound_session_active(*thread_id, live).await {
                // An inbound thread uses an inert stand-in with no child process: count it only
                // while a forwarded tool call or approval is actually in flight.
                if active {
                    activity.live += 1;
                }
                continue;
            }
            activity.live += 1;
            if self.session_parked(*thread_id, live).await? {
                activity.idle += 1;
            }
        }
        // Prewarmed draft sessions are live processes kept warm, and count
        // against the same cap (`prewarm.rs`).
        let prewarms = self.prewarm_count().await;
        activity.live += prewarms;
        activity.idle += prewarms;
        Ok(activity)
    }

    /// Close agent processes that nothing needs: parked sessions idle for
    /// longer than the policy allows, then the least recently used parked
    /// sessions beyond the warm cap. Each closed thread resumes its provider
    /// conversation on the next message.
    ///
    /// Candidates are chosen without holding the session map, then claimed
    /// under it with the parked check repeated, so a message that arrived in
    /// between keeps its live process.
    ///
    /// With `saving_power` the host is on battery and the policy asks to
    /// spare it: every parked session is released after a short grace,
    /// and the warm cap does not apply.
    pub async fn release_idle_sessions(&self, policy: &BackgroundSettings, saving_power: bool) -> Result<Vec<SessionRelease>> {
        self.release_idle_sessions_at(policy, saving_power, Instant::now(), SystemTime::now()).await
    }

    async fn release_idle_sessions_at(
        &self,
        policy: &BackgroundSettings,
        saving_power: bool,
        now: Instant,
        wall_now: SystemTime,
    ) -> Result<Vec<SessionRelease>> {
        // Never in the way of the idle sweep: it logs its own failures and closes in the background.
        self.close_quiet_retained_sessions(now).await;
        self.inbound_sweep().await;
        // Abandoned drafts release their prewarmed sessions here, and a
        // setting turned off releases them all (`prewarm.rs`).
        self.expire_prewarms(policy, saving_power, now, wall_now).await;
        let (idle_limit, cap, idle_reason) = if saving_power {
            (Some(BackgroundSettings::BATTERY_SESSION_IDLE), None, SessionReleaseReason::Power)
        } else {
            (policy.session_idle(), policy.idle_session_cap(), SessionReleaseReason::Idle)
        };
        let snapshot: Vec<(ThreadId, Arc<LiveSession>)> =
            self.inner.sessions.lock().await.iter().map(|(id, live)| (*id, live.clone())).collect();
        let mut parked = Vec::new();
        for (thread_id, live) in snapshot {
            if self.session_parked(thread_id, &live).await? {
                let last_activity = live.last_activity();
                parked.push((thread_id, live, last_activity));
            }
        }
        parked.sort_by_key(|(_, _, last_activity)| last_activity.monotonic);
        let mut planned = Vec::new();
        let mut fresh = Vec::new();
        for (thread_id, live, last_activity) in parked {
            match idle_limit {
                Some(limit) if last_activity.idle_for(now, wall_now) >= limit => {
                    planned.push((thread_id, live, idle_reason, last_activity));
                }
                _ => fresh.push((thread_id, live, last_activity)),
            }
        }
        if let Some(cap) = cap {
            // Prewarmed draft sessions count against the same warm cap,
            // and go first: a draft that may never send never evicts a
            // real thread's parked session.
            let warm = fresh.len() + self.prewarm_count().await;
            if warm > cap {
                let released = self.trim_prewarms(warm - cap).await;
                let excess = (warm - cap).saturating_sub(released);
                if excess > 0 {
                    planned.extend(
                        fresh
                            .drain(..excess.min(fresh.len()))
                            .map(|(thread_id, live, last_activity)| (thread_id, live, SessionReleaseReason::Capacity, last_activity)),
                    );
                }
            }
        }
        if planned.is_empty() {
            return Ok(Vec::new());
        }
        let mut claimed = Vec::new();
        let mut rotations = Vec::new();
        {
            let mut sessions = self.inner.sessions.lock().await;
            for (thread_id, live, reason, last_activity) in planned {
                if !sessions.get(&thread_id).is_some_and(|current| Arc::ptr_eq(current, &live)) {
                    continue;
                }
                if !self.session_parked(thread_id, &live).await? || live.last_activity() != last_activity {
                    // Work can start and finish while the sweep is selecting
                    // candidates. Give that newly quiet session its full grace.
                    continue;
                }
                if live.pump_health.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).snapshot().blocks_quiet_settlement() {
                    // A degraded event pump's silence is Koko failing to
                    // record the provider, not the provider going quiet
                    // (#149). Revalidated here, under the sessions lock,
                    // alongside activity and ownership.
                    continue;
                }
                // A Coordinator far into its budget writes a handoff before its
                // process closes, so the next message starts fresh.
                if self.idle_rotation_due(thread_id, &live) {
                    rotations.push((thread_id, live));
                    continue;
                }
                let (done, waiting) = self.begin_release(thread_id);
                sessions.remove(&thread_id);
                live.mark_released();
                self.revoke_native_session(&live);
                claimed.push((thread_id, live, reason, done, waiting));
            }
        }
        for (thread_id, live) in rotations {
            self.rotate_idle(thread_id, live);
        }
        // Once claimed, cleanup must finish even if the maintenance caller is
        // cancelled. Keep each resume barrier until its own process is closed.
        let closing = claimed
            .into_iter()
            .map(|(thread_id, live, reason, done, waiting)| {
                let this = self.clone();
                tokio::spawn(async move {
                    if let Err(error) = live.session.close().await {
                        tracing::warn!(%thread_id, %error, "agent process did not close cleanly");
                    }
                    this.finish_release(thread_id, &waiting);
                    drop(done);
                    tracing::info!(%thread_id, ?reason, "released idle agent process");
                    this.emit(thread_id, None, EventPayload::ProviderSessionReleased { reason })?;
                    Ok::<_, anyhow::Error>(SessionRelease { thread_id, reason })
                })
            })
            .collect::<Vec<_>>();
        let mut released = Vec::with_capacity(closing.len());
        for outcome in futures::future::join_all(closing).await {
            released.push(outcome??);
        }
        Ok(released)
    }

    /// How many chats are running on `kind` or waiting for an answer: what an update of it waits for.
    pub fn running_chats(&self, kind: ProviderKind) -> Result<usize> {
        Ok(self.inner.store.threads_running()?.iter().filter(|thread| thread.provider.kind == kind).count())
    }

    /// The write guard prevents sends and one-shot jobs from racing an update.
    /// Dropping it records how the update ended in the gate (see
    /// [`HarnessUpdateGuard`]) and wakes the queue worker.
    pub async fn idle_harness_for_update(&self, kind: ProviderKind) -> Result<Option<HarnessUpdateGuard>> {
        let gate = self.inner.harness_gates[&kind].clone();
        let Ok(write) = gate.lock.clone().try_write_owned() else { return Ok(None) };
        let mut guard = HarnessUpdateGuard {
            generation: gate.begin(),
            gate,
            outcome: None,
            queue_wakeup: self.inner.queue_wakeup.clone(),
            guard: Some(write),
        };
        let idle = async {
            let threads = self.inner.store.threads_list(None, true)?;
            for thread in threads.iter().filter(|thread| thread.provider.kind == kind) {
                if matches!(thread.status, ThreadStatus::Running | ThreadStatus::AwaitingApproval)
                    || self.inner.store.runtime_tasks_for_thread(thread.id)?.iter().any(|task| task.status.is_active())
                {
                    return Ok::<_, anyhow::Error>(None);
                }
            }
            // Prewarmed draft sessions hold the old executable too.
            self.discard_prewarms_for_kind(kind).await;
            // Resume the persisted conversation with the new executable on the next send.
            for thread in threads.iter().filter(|thread| thread.provider.kind == kind) {
                let live = self.inner.sessions.lock().await.remove(&thread.id);
                if let Some(live) = live {
                    live.mark_released();
                    self.revoke_native_session(&live);
                    live.session.close().await?;
                    self.emit(thread.id, None, EventPayload::ProviderSessionReleased { reason: SessionReleaseReason::Update })?;
                }
            }
            Ok(Some(()))
        }
        .await;
        match idle {
            Ok(Some(())) => Ok(Some(guard)),
            // Busy: the update did not run, so a send waiting on the gate proceeds.
            Ok(None) => Ok(None),
            Err(error) => {
                guard.finish(AgentUpdateWaitOutcome::Failed);
                Err(error)
            }
        }
    }

    /// Hold `kind`'s gate the way an update does, for tests.
    #[cfg(test)]
    pub(crate) async fn hold_harness_gate_for_test(&self, kind: ProviderKind) -> HarnessUpdateGuard {
        let gate = self.inner.harness_gates[&kind].clone();
        let write = gate.lock.clone().write_owned().await;
        HarnessUpdateGuard {
            generation: gate.begin(),
            gate,
            outcome: None,
            queue_wakeup: self.inner.queue_wakeup.clone(),
            guard: Some(write),
        }
    }

    /// Binary override for a provider from settings.
    fn binary_for(&self, kind: ProviderKind) -> Option<PathBuf> {
        self.inner.settings.get().providers.get(&kind).and_then(|p| p.binary.clone()).map(PathBuf::from)
    }

    /// Provider-owned tasks and turns cannot survive a daemon restart. Close
    /// both projections explicitly so clients never show immortal work.
    ///
    ///
    /// One thread whose stored events cannot be decoded must not stop the
    /// daemon: its recovery is isolated, it is marked with a named problem
    /// state by thread row only, and every other thread recovers as usual.
    /// The stored events stay untouched.
    pub async fn recover_after_restart(&self) -> Result<()> {
        self.forget_retired_resend_markers();
        self.sweep_interrupted_clones();
        self.fail_all_subagent_messages("Not delivered — native session ended before delivery could be confirmed.")?;
        let mut damaged = HashSet::new();
        self.reconcile_open_work_after_restart(&mut damaged).await?;
        for t in self.inner.store.threads_running()? {
            // Record threads rest at Idle with their turn open, so the running list misses them;
            // their own recovery pass below closes the turn without the "send a message" notice.
            if t.inbound.is_some() {
                continue;
            }
            if let Err(error) = self.recover_running_thread(t.clone()) {
                self.isolate_recovery_failure(&mut damaged, &t, &error);
            }
        }
        self.inbound_recover_after_restart(&mut damaged).await?;
        self.delegation_recover_after_restart()?;
        self.account_waits_recover_after_restart()?;
        self.messaging_recover_after_restart().await?;
        self.rotation_recover_after_restart().await?;
        self.thread_pals_recover_after_restart()?;
        self.checkpoint_open_work(&damaged)?;
        Ok(())
    }

    fn recover_running_thread(&self, mut t: Thread) -> Result<()> {
        // Open-turn recovery ignores turns a rewind removed: closing one
        // would write a fresh terminal row for work the person undid.
        let events = self.inner.store.events_for_thread(t.id)?;
        let removed = rewind_guard::removed_turn_ids(&events);
        let last_turn = events.iter().rev().find_map(|e| match e.payload {
            EventPayload::TurnStarted { .. } => e.turn_id.filter(|turn_id| !removed.contains(turn_id)),
            _ => None,
        });
        for a in self.inner.store.approvals_pending(Some(t.id))? {
            let decision = ApprovalDecision::Deny { reason: Some("daemon restarted".into()) };
            if self.inner.store.approval_resolve(a.id, &decision)? {
                self.emit(t.id, Some(a.turn_id), EventPayload::ApprovalResolved { approval_id: a.id, decision, answered_by: None })?;
            }
        }
        // A restart is not the agent's failure: end the turn as interrupted and
        // leave the thread idle so its queue keeps draining. A schedule run cut off this way
        // settles host-stopped, not as a person's cancel.
        if let Some(turn_id) = last_turn {
            self.mark_schedule_host_stopped(turn_id);
            self.pal_release_queue_after_host_stop(t.id, turn_id);
        }
        self.emit(
            t.id,
            last_turn,
            EventPayload::TurnCompleted {
                stop_reason: StopReason::Interrupted,
                usage: Usage::default(),
                cost_usd: None,
                duration_ms: 0,
                terminal_message_id: None,
                quiet: false,
            },
        )?;
        self.emit(
            t.id,
            last_turn,
            EventPayload::ProviderNotice {
                level: NoticeLevel::Warning,
                text: "Koko restarted while this turn was running. Send a message to continue.".into(),
                data: None,
                problem: None,
            },
        )?;
        t.status = ThreadStatus::Idle;
        self.update_thread(t).map(|_| ())
    }

    /// Record one thread's recovery failure without stopping the pass.
    /// Decode damage marks the named problem state from every pass,
    /// including the whole-store scan, so an idle damaged thread is
    /// marked too. Other failures keep the status so the next launch
    /// retries.
    fn isolate_recovery_failure(&self, damaged: &mut HashSet<ThreadId>, thread: &Thread, error: &anyhow::Error) {
        tracing::warn!(
            thread_id = %thread.id,
            failure = %recovery_failure(error),
            "could not recover a thread after the restart; other threads continue"
        );
        damaged.insert(thread.id);
        if is_decode_failure(error) {
            self.mark_thread_damaged(thread);
        }
    }

    /// Mark a decode-damaged thread by thread row only: the problem marker
    /// names why it cannot be read, status becomes Failed, and an archived
    /// thread stays archived. No event is appended, so the damaged log
    /// stays byte-identical. Best effort: a failed write warns and leaves
    /// the thread for the next launch.
    fn mark_thread_damaged(&self, thread: &Thread) {
        if let Err(error) = self.inner.store.thread_mark_problem(thread.id, ThreadProblem::StoredEventUnreadable) {
            tracing::warn!(
                thread_id = %thread.id,
                failure = %recovery_failure(&error),
                "could not mark a damaged thread; it retries on the next start"
            );
        }
    }

    /// The daemon is stopping. A signal that stops the daemon reaches its agents too (a terminal's
    /// Ctrl+C, systemd stopping the unit), and an agent stopped that way reports a raw failure.
    /// From here on such a turn ends as interrupted, with a notice that says why.
    pub fn begin_shutdown(&self) {
        self.inner.shutting_down.store(true, std::sync::atomic::Ordering::SeqCst);
    }

    fn shutting_down(&self) -> bool {
        self.inner.shutting_down.load(std::sync::atomic::Ordering::SeqCst)
    }

    pub async fn shutdown(&self) {
        // From here the settle path writes nothing guessed: work still open
        // when the daemon stops is recorded at the next start as outcome
        // unknown, not as a failure this shutdown invented.
        self.begin_shutdown();
        self.close_all_prewarms().await;
        self.shutdown_background_compactions().await;
        let mut sessions: Vec<_> = self.inner.sessions.lock().await.drain().collect();
        sessions.extend(self.inner.retained_sessions.lock().await.drain().map(|((thread_id, _), (_, live))| (thread_id, live)));
        for (_, live) in &sessions {
            live.mark_released();
            self.revoke_native_session(live);
        }
        let _ = futures::future::join_all(sessions.iter().map(|(_, live)| live.session.close())).await;
        self.inner.computer.shutdown().await;
        self.inner.browser.shutdown().await;
        self.inner.mcp_gateway.shutdown().await;
    }

    // ---- persistence helpers ----

    pub(crate) fn emit(&self, thread_id: ThreadId, turn_id: Option<TurnId>, mut payload: EventPayload) -> Result<ThreadEvent> {
        // Whether a schedule started this turn, read before anything settles the run (#178 recaps).
        let schedule_turn = matches!(payload, EventPayload::TurnCompleted { .. } | EventPayload::TurnFailed { .. })
            && turn_id.is_some_and(|turn_id| self.is_schedule_turn(turn_id));
        // A scheduled check with no reply settles quietly before its completion is stored or
        // broadcast, so the event itself tells clients to leave no done marker (`schedules.rs`).
        self.schedule_quiet_settle(thread_id, turn_id, &mut payload);
        // For a task run's thread the task lock spans the append and the task update,
        // so its events reach the task in the order they were stored.
        let task_order = self.task_event_guard(thread_id, &payload);
        let events = self.inner.events.clone();
        let ev = self.inner.store.event_append_publishing(thread_id, turn_id, payload, |event| {
            let _ = events.send(event.clone());
        })?;
        if matches!(
            ev.payload,
            EventPayload::MessageQueued { .. }
                | EventPayload::MessageQueueMoved { .. }
                | EventPayload::MessageQueueMerged { .. }
                | EventPayload::ThreadUpdated { .. }
                | EventPayload::RuntimeTaskCompleted { .. }
        ) {
            self.inner.queue_wakeup.notify_one();
        }
        // The thread's agent process is gone: so are the gateway processes it had of its own (#853).
        if matches!(ev.payload, EventPayload::ProviderSessionReleased { .. })
            && let Ok(runtime) = tokio::runtime::Handle::try_current()
        {
            let (gateway, released_at) = (self.inner.mcp_gateway.clone(), std::time::Instant::now());
            runtime.spawn(async move { gateway.release_thread(thread_id, released_at).await });
        }
        // A completed reply's pictures are copied into the data folder, so they still load after their files or
        // worktree are deleted (`kept_images`). Off the turn path: copying never delays or fails the turn, and a
        // picture that cannot be copied is passed over.
        if let EventPayload::AssistantMessageCompleted { text, .. } = &ev.payload
            && text.contains("![")
            && let Ok(runtime) = tokio::runtime::Handle::try_current()
        {
            let (store, data_root, text) = (self.inner.store.clone(), self.inner.paths.root.clone(), text.clone());
            runtime.spawn_blocking(move || {
                let Ok(Some(thread)) = store.thread_get(thread_id) else { return };
                let cwd = std::path::PathBuf::from(&thread.cwd);
                let root = std::fs::canonicalize(&cwd).unwrap_or(cwd);
                let home = directories::BaseDirs::new().map(|dirs| dirs.home_dir().to_path_buf());
                crate::kept_images::keep_message_pictures(&data_root, &root, home.as_deref(), thread_id, &text, crate::kept_images::CAPS);
            });
        }
        // A move that waited for this thread's turn to end can go now.
        if let EventPayload::ThreadUpdated { thread } = &ev.payload {
            self.move_thread_idle(thread);
        }
        if matches!(
            ev.payload,
            EventPayload::ApprovalRequested { .. } | EventPayload::UserInputRequested { .. } | EventPayload::ApprovalResolved { .. }
        ) {
            self.track_child_question(&ev);
        }
        // A snoozed thread wakes at once for an approval, a question, a failure
        // or a new message: it never silently blocks behind the snooze.
        self.wake_on_event(thread_id, &ev.payload);
        // A turn that ended gets its recap a few seconds later (#178); a quiet check gets none.
        let turn_end = match &ev.payload {
            EventPayload::TurnCompleted { stop_reason, duration_ms, quiet: false, .. } => Some((Some(*stop_reason), Some(*duration_ms))),
            EventPayload::TurnFailed { .. } => Some((None, None)),
            _ => None,
        };
        if let (Some((stop_reason, duration_ms)), Some(turn_id)) = (turn_end, ev.turn_id) {
            let automation =
                schedule_turn || self.inner.store.thread_get(thread_id).ok().flatten().is_some_and(|thread| thread.inbound.is_some());
            self.schedule_turn_recap(thread_id, turn_recap::TurnEnd { turn_id, stop_reason, duration_ms, at: ev.at, automation });
        }
        if matches!(ev.payload, EventPayload::ApprovalRequested { .. }) {
            // A timer-fired schedule run does not wait forever for permission (#460).
            self.schedule_permission_requested(&ev);
        }
        if task_order.is_some() {
            self.track_task_run(&ev);
        }
        drop(task_order);
        if matches!(
            ev.payload,
            EventPayload::TurnStarted { .. }
                | EventPayload::MessageSteered { .. }
                | EventPayload::TurnCompleted { .. }
                | EventPayload::TurnFailed { .. }
        ) {
            self.schedule_track_turn(&ev);
        }
        if matches!(ev.payload, EventPayload::TurnCompleted { .. } | EventPayload::TurnFailed { .. } | EventPayload::ThreadArchived) {
            self.finish_session_startup(thread_id, None);
        }
        Ok(ev)
    }

    fn update_thread(&self, thread: Thread) -> Result<Thread> {
        if thread.coordinator_project_id.is_some() {
            antigravity_rules::refuse_lead(thread.provider.kind)?;
        }
        let _updates = self.inner.thread_updates.lock().map_err(|_| anyhow!("thread update lock poisoned"))?;
        // Only a chosen or changed mode or harness is checked: a thread already in its mode keeps saving
        // its turns, status and title whatever this machine's `agy` was last found to take.
        if antigravity_rules::changes_mode_or_provider(
            self.inner.store.thread_get(thread.id)?.as_ref(),
            thread.provider.kind,
            thread.permission_mode,
        ) {
            self.validate_mode(&thread.provider, thread.provider_session_id.as_deref(), thread.permission_mode)?;
            // A mode or harness change can't loosen a read-only folder or hand folders to a harness that ignores them.
            if let Some(refusal) = thread_roots::launch_refusal(thread.provider.kind, thread.permission_mode, &thread.roots) {
                return Err(anyhow!(refusal));
            }
        }
        self.write_thread_update(thread, true)
    }

    /// Persist and publish a thread. The caller holds `thread_updates`. With
    /// `keep_stored_delegation` a stale copy cannot roll a delegation back:
    /// only [`Orchestrator::delegation_update`] changes it.
    fn write_thread_update(&self, mut thread: Thread, keep_stored_delegation: bool) -> Result<Thread> {
        if let Some(current) = self.inner.store.thread_get(thread.id)? {
            // A late provider completion must not unarchive a thread and allow the
            // daemon queue worker to resume it while its session is being closed.
            if current.status == ThreadStatus::Archived {
                thread.status = ThreadStatus::Archived;
                // Archiving freed a Coordinator's slot; a stale copy must not take it back.
                thread.coordinator_project_id = current.coordinator_project_id;
            }
            if keep_stored_delegation {
                thread.delegation = current.delegation;
            }
            // Only the move code changes the lease; a stale copy must not undo it.
            thread.moved = current.moved;
            // Only the Older code (`older.rs`) moves a thread to or from Older; a stale copy must not undo it.
            thread.older_at = current.older_at;
            thread.keep_out_of_older = current.keep_out_of_older;
            // Only `threads.update`'s diff-layout choice changes it; a stale copy must not undo it.
            thread.diff_layout = current.diff_layout;
            // Only creation and a send record the branch a local thread runs on; a stale copy must not undo it.
            thread.branch = current.branch;
            // Only `threads.update`'s tag edit changes them; a stale copy must not undo it.
            thread.tags = current.tags;
            // Only the snooze paths (`snooze.rs`) change these; a stale copy must not undo them.
            thread.snoozed_until = current.snoozed_until;
            thread.snoozed_indefinitely = current.snoozed_indefinitely;
            thread.snooze_woke_at = current.snooze_woke_at;
            // Only the turn lifecycle writes the attention policy (#990); a stale copy must not undo it.
            thread.last_turn_attention = current.last_turn_attention;
            // Only `threads.update`'s interaction-mode choice changes it; a stale copy must not undo it.
            thread.interaction_mode = current.interaction_mode;
            // Promotion clears the side chat marker for good; a stale copy
            // from before it must not bring the marker back.
            if current.forked_from.as_ref().is_some_and(|lineage| lineage.side_chat == Some(false))
                && let Some(lineage) = &mut thread.forked_from
            {
                lineage.side_chat = Some(false);
            }
        }
        thread.updated_at = Utc::now();
        // A quiet scheduled check keeps its pre-turn place in the list: the first thread
        // update after its completion restores that time instead of bumping it. A stale
        // restore (no update followed the check) is dropped, never applied late.
        if let Ok(Some(restore)) = self.inner.store.meta_get(&format!("quiet_restore:{}", thread.id)) {
            let _ = self.inner.store.meta_delete_prefix(&format!("quiet_restore:{}", thread.id));
            if let Some((before, at)) = restore.rsplit_once('|')
                && at.parse::<i64>().is_ok_and(|at| Utc::now().timestamp_millis() - at < 120_000)
                && let Ok(before) = chrono::DateTime::parse_from_rfc3339(before)
            {
                thread.updated_at = before.with_timezone(&Utc);
            }
        }
        self.inner.store.thread_upsert(&thread)?;
        let ev = self.emit(thread.id, None, EventPayload::ThreadUpdated { thread: thread.clone() })?;
        thread.last_seq = ev.seq;
        // Keep the stored last_seq in sync with what we just emitted.
        self.inner.store.thread_upsert(&thread)?;
        Ok(thread)
    }

    // ---- projects ----

    /// Git may have been initialized or removed since registration. Probe the
    /// project checkout itself: a thread can be running in a separate worktree.
    pub async fn refresh_project_git(&self, project_id: ProjectId) -> Result<()> {
        if let Some(project) = self.inner.store.project_get(project_id)? {
            if project.kind == ProjectKind::Group {
                if self.refresh_group_members(&project)? {
                    self.publish_projects();
                }
                return Ok(());
            }
            let is_git = Repo::is_repo(std::path::Path::new(&project.path)).await;
            if self.inner.store.project_set_git_status(project.id, is_git)? {
                self.publish_projects();
            }
        }
        Ok(())
    }

    /// Reconcile at boot and during the existing connected-client sweep, even
    /// when no thread exists yet to issue `git.status`. Publish once per batch.
    pub async fn refresh_projects_git(&self) -> Result<Vec<Project>> {
        let mut changed = false;
        let projects = self.inner.store.projects_list()?;
        // A list read must not wait for one git subprocess per project in
        // sequence. Bound process concurrency, and keep store writes/publishing
        // on this task after every batch completes.
        // Group folders are not repositories themselves; their members are probed instead.
        let (groups, projects): (Vec<_>, Vec<_>) = projects.into_iter().partition(|project| project.kind == ProjectKind::Group);
        for project in &groups {
            changed |= self.refresh_group_members(project)?;
        }
        for project in &projects {
            let plain = koko_git::simplify_path(std::path::Path::new(&project.path)).to_string_lossy().into_owned();
            if plain != project.path && self.inner.store.project_by_path(&plain)?.is_none() {
                let mut fixed = project.clone();
                fixed.path = plain;
                self.inner.store.project_update(&fixed)?;
                changed = true;
            }
        }
        let projects =
            self.inner.store.projects_list()?.into_iter().filter(|project| project.kind != ProjectKind::Group).collect::<Vec<_>>();
        for batch in projects.chunks(8) {
            let probes = batch.iter().map(|project| async { (project.id, Repo::is_repo(std::path::Path::new(&project.path)).await) });
            for (id, is_git) in futures::future::join_all(probes).await {
                if self.inner.store.project_set_git_status(id, is_git)? {
                    changed = true;
                    // A folder that became (or stopped being) a repository has a new identity.
                    self.spawn_repo_identity(id);
                }
            }
        }
        // A repository added before its first commit (or remote) has no identity yet, so other machines cannot match it.
        // Look again on every list instead of waiting for the periodic pass; projects that have one are not touched.
        for project in projects.iter().filter(|project| project.is_git && project.repo.is_none()) {
            self.spawn_repo_identity(project.id);
        }
        // The same for a group member: one with no commits yet is known by its remote only, and other machines'
        // full clones of it would keep the group split in the sidebar until the periodic pass.
        for group in groups
            .iter()
            .filter(|group| group.repos.len() < group.members.len() || group.repos.iter().any(|repo| repo.roots().next().is_none()))
        {
            self.spawn_repo_identity(group.id);
        }
        if changed {
            self.publish_projects();
        }
        self.inner.store.projects_list()
    }

    pub fn add_project(&self, path: String, name: Option<String>, space_id: Option<SpaceId>) -> Result<Project> {
        let p = PathBuf::from(&path);
        // `canonicalize` returns `\\?\D:\x` on Windows; the project is stored and shown as `D:\x`.
        let p = koko_git::simplify_path(&p.canonicalize().with_context(|| format!("project path {path} does not exist"))?);
        if !p.is_dir() {
            return Err(anyhow!("{} is not a directory", p.display()));
        }
        // A free-chat folder belongs to its chat, never to a project.
        if self.classify_free_chat_path(&p)?.is_some() {
            return Err(anyhow!("Free-chat folders can't be added as a project. Start a free chat instead."));
        }
        let path = p.to_string_lossy().to_string();
        if let Some(space_id) = space_id
            && self.inner.store.space_get(space_id)?.is_none()
        {
            return Err(anyhow!("not found: space"));
        }
        // A project registered before the prefix was dropped keeps working: it is found by its old path and renamed.
        let verbatim = format!(r"\\?\{path}");
        let found = match self.inner.store.project_by_path(&path)? {
            Some(existing) => Some(existing),
            None => self.inner.store.project_by_path(&verbatim)?,
        };
        if let Some(mut existing) = found {
            if existing.path != path && existing.kind != ProjectKind::Group {
                existing.path = path.clone();
                existing.updated_at = Utc::now();
                self.inner.store.project_update(&existing)?;
                self.publish_projects();
            }
            // Self-heal a stale cached flag: the folder may have gained (or lost) a
            // repo since it was first registered. Re-probe and persist any change so
            // edit/integration spawns are not permanently blocked after a `git init`.
            if existing.kind == ProjectKind::Group {
                return Ok(existing);
            }
            let live = project_path_is_git(&existing.path);
            if live != existing.is_git {
                existing.is_git = live;
                existing.updated_at = Utc::now();
                self.inner.store.project_update(&existing)?;
                self.publish_projects();
                self.spawn_repo_identity(existing.id);
            }
            return Ok(existing);
        }
        let now = Utc::now();
        let project = Project {
            repo: None,
            repos: Vec::new(),
            id: Uuid::now_v7(),
            name: name.unwrap_or_else(|| p.file_name().map(|s| s.to_string_lossy().to_string()).unwrap_or_else(|| path.clone())),
            is_git: project_path_is_git(&path),
            path,
            worktrees_default: None,
            task_prefix: None,
            brief_in_all_threads: false,
            coordinator: None,
            space_id,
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
        if let Err(error) = self.inner.store.project_insert(&project) {
            // Concurrent imports may discover the same folder before either
            // inserts it. Reuse the winner of the unique-path constraint.
            if let Some(existing) = self.inner.store.project_by_path(&project.path)? {
                return Ok(existing);
            }
            return Err(error);
        }
        self.publish_projects();
        self.spawn_repo_identity(project.id);
        // The store assigns the task prefix on insert; return the project as stored.
        Ok(self.inner.store.project_get(project.id)?.unwrap_or(project))
    }

    /// Worktree preparation progress of thread creates, for forwarding to connected clients.
    pub fn subscribe_workspace_progress(&self) -> tokio::sync::broadcast::Receiver<methods::ThreadsWorkspaceProgress> {
        self.inner.workspace_progress.subscribe()
    }

    /// Provider startup and wake-up progress, for forwarding to connected clients.
    pub fn subscribe_session_progress(&self) -> tokio::sync::broadcast::Receiver<methods::ThreadsSessionProgress> {
        self.inner.session_progress.subscribe()
    }

    /// Currently active provider startup states, replayed when a client connects.
    pub fn active_session_progress(&self) -> Vec<methods::ThreadsSessionProgress> {
        self.inner
            .session_startups
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .values()
            .map(|entry| entry.payload.clone())
            .collect()
    }

    fn session_provider_name(&self, provider: &ProviderInstance) -> Option<String> {
        if provider.kind != ProviderKind::Acp {
            return None;
        }
        self.inner
            .settings
            .get()
            .providers
            .get(&ProviderKind::Acp)
            .and_then(|settings| settings.accounts.get(&provider.instance))
            .map(|account| account.name.trim().to_string())
            .filter(|name| !name.is_empty())
    }

    pub(crate) fn begin_session_startup(&self, thread: &Thread, turn_id: TurnId, phase: methods::SessionStartupPhase) {
        let payload = methods::ThreadsSessionProgress {
            thread_id: thread.id,
            turn_id,
            provider: thread.provider.kind,
            provider_name: self.session_provider_name(&thread.provider),
            phase,
            finished: false,
        };
        let replaced = {
            let mut startups = self.inner.session_startups.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            if let Some(existing) = startups.get(&thread.id)
                && existing.turn_id == turn_id
                && existing.payload.phase == phase
            {
                return;
            }
            let previous = startups
                .insert(thread.id, ActiveSessionStartup { turn_id, prompt_sent: false, provider_ready: false, payload: payload.clone() });
            previous.filter(|entry| entry.turn_id != turn_id).map(|entry| entry.payload)
        };
        if let Some(mut stale) = replaced {
            stale.finished = true;
            let _ = self.inner.session_progress.send(stale);
        }
        let _ = self.inner.session_progress.send(payload);
    }

    fn mark_session_provider_ready(&self, thread_id: ThreadId) {
        let finished = {
            let mut startups = self.inner.session_startups.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            match startups.get_mut(&thread_id) {
                Some(entry) => {
                    entry.provider_ready = true;
                    if entry.prompt_sent { startups.remove(&thread_id).map(|done| done.payload) } else { None }
                }
                None => None,
            }
        };
        if let Some(mut payload) = finished {
            payload.finished = true;
            let _ = self.inner.session_progress.send(payload);
        }
    }

    fn mark_session_prompt_sent(&self, thread_id: ThreadId, turn_id: TurnId, live_ready: bool) {
        let finished = {
            let mut startups = self.inner.session_startups.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            match startups.get_mut(&thread_id) {
                Some(entry) if entry.turn_id == turn_id => {
                    entry.prompt_sent = true;
                    entry.provider_ready |= live_ready;
                    if entry.provider_ready { startups.remove(&thread_id).map(|done| done.payload) } else { None }
                }
                _ => None,
            }
        };
        if let Some(mut payload) = finished {
            payload.finished = true;
            let _ = self.inner.session_progress.send(payload);
        }
    }

    fn finish_session_startup(&self, thread_id: ThreadId, only_turn: Option<TurnId>) {
        let finished = {
            let mut startups = self.inner.session_startups.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            let matches = startups.get(&thread_id).is_some_and(|entry| only_turn.is_none_or(|turn_id| entry.turn_id == turn_id));
            if matches { startups.remove(&thread_id).map(|done| done.payload) } else { None }
        };
        if let Some(mut payload) = finished {
            payload.finished = true;
            let _ = self.inner.session_progress.send(payload);
        }
    }

    /// Changes to the project list, for forwarding to connected clients.
    pub fn subscribe_projects(&self) -> tokio::sync::broadcast::Receiver<methods::ProjectsChangedNotification> {
        self.inner.projects_changed.subscribe()
    }

    /// Tell clients the project list changed. Each notification carries the whole
    /// list, so a client that misses one catches up with the next.
    pub fn publish_projects(&self) {
        match self.inner.store.projects_list() {
            // No receivers just means no client is connected.
            Ok(projects) => {
                let _ = self.inner.projects_changed.send(methods::ProjectsChangedNotification { projects });
            }
            Err(error) => tracing::warn!(%error, "could not read projects to announce a change"),
        }
    }

    /// Read a project's repository identity in the background and announce it when it changed
    /// (design §4.4). A project that is just being created does not wait for git.
    pub fn spawn_repo_identity(&self, id: ProjectId) {
        let Ok(runtime) = tokio::runtime::Handle::try_current() else { return };
        let this = self.clone();
        runtime.spawn(async move {
            let Ok(Some(project)) = this.inner.store.project_get(id) else { return };
            if crate::network::repo_identity::refresh(&this.inner.store, &project).await {
                this.publish_projects();
            }
        });
    }

    // ---- threads ----

    pub async fn resume_external_session(&self, params: methods::SessionsResumeParams) -> Result<Thread> {
        let settings = self.inner.settings.get();
        let source_project =
            params.project_id.map(|id| self.inner.store.project_get(id)?.ok_or_else(|| anyhow!("Project not found"))).transpose()?;
        let raw_provider = settings.providers.get(&params.provider).cloned().unwrap_or_default();
        let instance = crate::provider_accounts::resolve(&raw_provider, source_project.as_ref().map(|project| project.path.as_str()), None);
        let store = &self.inner.store;
        let owners = store.session_thread_owners(params.provider, &instance, &[&params.session_id])?;
        let existing = owners.get(&params.session_id).map(|id| store.thread_get(*id)).transpose()?.flatten();
        if let Some(mut thread) = existing {
            if is_free_chat_project(thread.project_id) {
                self.validate_free_chat_cwd(&thread)?;
            }
            if thread.status == ThreadStatus::Archived {
                thread.status = ThreadStatus::Idle;
                self.inner.store.thread_upsert(&thread)?;
                thread = self.update_thread(thread)?;
            }
            return Ok(thread);
        }
        let _gate = self.inner.harness_gates.get(&params.provider).ok_or_else(|| anyhow!("Harness unavailable"))?.lock.read().await;
        let driver = self.inner.drivers.get(params.provider).ok_or_else(|| anyhow!("Harness unavailable"))?;
        let provider = crate::settings::provider_settings(&settings, params.provider, source_project.as_ref().map(|p| p.path.as_str()));
        let context = koko_drivers::ProbeContext {
            binary: provider.binary.map(PathBuf::from),
            cwd: source_project.as_ref().map(|p| PathBuf::from(&p.path)),
            env: provider.env,
        };
        let imported_profile =
            if params.provider == ProviderKind::Omp { Some(koko_drivers::omp_profile::resolve(&context.env)?) } else { None };
        let history = driver.read_session(&context, &params.session_id).await?;
        let session = &history.session;
        if session.provider != params.provider || session.id != params.session_id {
            return Err(anyhow!("The harness returned a different session. Refresh the session list and try again."));
        }
        let cwd = PathBuf::from(&session.cwd);
        if !cwd.is_absolute() || !cwd.is_dir() {
            return Err(anyhow!(
                "The session folder is unavailable: {}. Restore it or move the session in its harness, then try again.",
                session.cwd
            ));
        }
        // A session in a chat folder resumes as a free chat; one claiming
        // the free-chat root but resolving outside it is refused there.
        let project = match self.free_chat_project_for_path(&cwd)? {
            Some(project) => project,
            None => self.add_project(session.cwd.clone(), None, None)?,
        };
        let (mut thread, _created) = self
            .adopt_session_history(
                AdoptSession { project, instance, history, imported_profile, updated_at: Utc::now(), announce_history: true },
                &settings,
            )
            .await?;
        if thread.status == ThreadStatus::Archived {
            thread.status = ThreadStatus::Idle;
            self.inner.store.thread_upsert(&thread)?;
            thread = self.update_thread(thread)?;
        }
        Ok(thread)
    }

    /// Turn a native session's history into a Koko thread of `project`, in one store
    /// transaction. `created` is false when the session was already imported (the
    /// existing thread comes back untouched). Starts no turn and sends no prompt.
    pub(crate) async fn adopt_session_history(&self, adopt: AdoptSession, settings: &Settings) -> Result<(Thread, bool)> {
        let AdoptSession { mut project, instance, history, imported_profile, updated_at, announce_history } = adopt;
        let session = history.session;
        // A session in a chat folder is a free chat whatever project the
        // caller grouped it under; a claimed free chat outside the root,
        // or a path escaping it, is refused.
        match self.classify_free_chat_path(Path::new(&session.cwd))? {
            Some(_) => project = self.ensure_free_chat_project()?,
            None if is_free_chat_project(project.id) => {
                return Err(anyhow!(
                    "The session folder {} is outside the free-chat folder, so it cannot resume as a free chat.",
                    session.cwd
                ));
            }
            None => {}
        }
        // A session in a group folder joins the group like a local chat: every member. Its cwd stays the
        // session's own spelling, which the harness resumes by.
        let members = if project.kind == ProjectKind::Group {
            self.group_local_members(&project, &std::collections::BTreeMap::new()).await?
        } else {
            Vec::new()
        };
        let permission_mode = if session.id.starts_with("cursor-sdk:") || session.provider == ProviderKind::Muse {
            default_provider_permission(session.provider, settings.default_permission_mode)
        } else {
            settings.default_permission_mode
        };
        self.validate_mode(
            &ProviderInstance { kind: session.provider, instance: instance.clone() },
            Some(session.id.as_str()),
            permission_mode,
        )?;
        let now = Utc::now();
        let thread = Thread {
            roots: Vec::new(),
            id: Uuid::now_v7(),
            project_id: project.id,
            title: if session.title.trim().is_empty() { DEFAULT_TITLE.into() } else { session.title },
            model: session.model,
            effort: None,
            provider: ProviderInstance { kind: session.provider, instance: instance.clone() },
            permission_mode,
            status: ThreadStatus::Idle,
            worktree: None,
            cwd: session.cwd,
            provider_session_id: Some(session.id),
            pinned: false,
            created_at: history.events.first().map_or(now, |event| event.at),
            updated_at,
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
            members,
            forked_from: None,
        };
        let store = self.inner.store.clone();
        let sender = self.inner.events.clone();
        let (thread, events) = tokio::task::spawn_blocking(move || {
            store.thread_import_publishing(thread, history.events, |events| {
                // A bulk import of hundreds of chats would otherwise stream every past turn to every window, mark each
                // thread unread on its last `turn_completed`, and can overflow the broadcast's byte budget (`events.lagged`).
                let last = events.len().saturating_sub(1);
                for (index, event) in events.iter().enumerate() {
                    if announce_history || index == 0 || index == last {
                        let _ = sender.send(event.clone());
                    }
                }
            })
        })
        .await??;
        if events.is_empty() {
            // Another import adopted this session first.
            return Ok((thread, false));
        }
        // Imported native ids belong to the discovery account, even if global
        // defaults change later or the session cwd uses a different project.
        self.inner.store.meta_set(&format!("account_override:{}", thread.id), &instance)?;
        self.save_account_binding(&thread)?;
        if let Some(profile) = imported_profile {
            self.inner.store.meta_set(&format!("omp_profile:{}", thread.id), &profile)?;
        }
        Ok((thread, true))
    }

    /// Shrink the harness-update send wait so tests reach the refusal quickly.
    #[cfg(test)]
    pub(crate) fn set_harness_wait_for_test(&self, ms: u64) {
        self.inner.harness_wait_ms.store(ms, std::sync::atomic::Ordering::Relaxed);
    }

    /// Whether a harness update currently holds `kind`'s gate.
    fn harness_updating(&self, kind: ProviderKind) -> bool {
        self.inner.harness_gates.get(&kind).is_some_and(|gate| gate.lock.try_read().is_err())
    }

    /// Hold back harness updates while a helper process of `kind` reads sessions.
    pub(crate) async fn harness_read_gate(&self, kind: ProviderKind) -> Option<tokio::sync::OwnedRwLockReadGuard<()>> {
        Some(self.inner.harness_gates.get(&kind)?.lock.clone().read_owned().await)
    }

    /// Cursor is Grok Build now, so a new chat that still asks for Cursor (a saved schedule, an older app, an
    /// agent) runs on Grok Build with the same model. It stays on Cursor's own engine while this machine has no
    /// signed-in Grok Build that lists that model. Chats already on Cursor never move.
    fn unify_cursor(&self, params: &mut methods::ThreadsCreateParams) -> Result<()> {
        if params.provider.kind != ProviderKind::Cursor {
            return Ok(());
        }
        let project_id = params.project_id.unwrap_or(FREE_CHAT_PROJECT_ID);
        let Some((statuses, _)) = self.inner.provider_catalogs.last_known(&project_id.to_string()) else { return Ok(()) };
        // Signed out, Grok lists only its automatic pick.
        let grok = statuses.iter().find(|status| status.kind == ProviderKind::GrokBuild && status.available && status.models.len() > 1);
        let Some(grok) = grok else { return Ok(()) };
        let settings = self.inner.settings.get();
        let configured = settings.providers.get(&ProviderKind::Cursor).and_then(|provider| provider.model.clone());
        let wanted = params.model.clone().or(configured);
        let model = wanted.as_deref().map(|model| koko_drivers::grok::from_cursor_model(model, &grok.models));
        if model == Some(None) {
            return Ok(());
        }
        let model = model.flatten();
        let project = self.inner.store.project_get(project_id)?.map(|project| project.path);
        let provider = settings.providers.get(&ProviderKind::GrokBuild).cloned().unwrap_or_default();
        let instance = crate::provider_accounts::resolve(&provider, project.as_deref(), None);
        // An effort the model lacks there would refuse the chat; its default runs instead.
        let entry = grok.models.iter().find(|entry| {
            model.as_deref().is_none_or(|model| entry.id == model || entry.variants.iter().any(|variant| variant.id == model))
        });
        params.effort = params.effort.take().filter(|effort| entry.is_some_and(|entry| entry.efforts.contains(effort)));
        params.provider = ProviderInstance { kind: ProviderKind::GrokBuild, instance };
        params.model = model;
        Ok(())
    }

    pub async fn create_thread(&self, mut params: methods::ThreadsCreateParams) -> Result<Thread> {
        self.unify_cursor(&mut params)?;
        if let Some(message) = &params.message {
            self.ensure_attachments_here(message)?;
        }
        let Some(id) = params.thread_id else { return self.create_thread_with_id(params, Uuid::now_v7()).await };
        self.with_client_thread_id(id, async {
            match self.client_thread(id, params.project_id.unwrap_or(FREE_CHAT_PROJECT_ID))? {
                Some(existing) => self.finish_client_create(existing, params.message, params.message_id).await,
                None => self.create_thread_with_id(params, id).await,
            }
        })
        .await
    }

    /// Run `work` for a client-chosen thread id with other calls for that id held back, so a
    /// repeat that arrives while the first is still creating the thread waits and then finds it.
    async fn with_client_thread_id<T>(&self, id: ThreadId, work: impl Future<Output = Result<T>>) -> Result<T> {
        if id.is_nil() {
            return Err(anyhow!("thread_id must be a UUID other than the nil UUID"));
        }
        let lock = self.inner.client_thread_ids.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).entry(id).or_default().clone();
        let guard = lock.clone().lock_owned().await;
        let result = work.await;
        drop(guard);
        drop(lock);
        let mut locks = self.inner.client_thread_ids.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if locks.get(&id).is_some_and(|lock| Arc::strong_count(lock) == 1) {
            locks.remove(&id);
        }
        result
    }

    /// The thread an earlier create with this client id made, if any. An id that belongs to
    /// another kind of thread, or to one in another project, is refused rather than reused.
    pub(crate) fn client_thread(&self, id: ThreadId, project_id: ProjectId) -> Result<Option<Thread>> {
        let Some(existing) = self.inner.store.thread_get(id)? else { return Ok(None) };
        if existing.project_id != project_id
            || existing.subagent.is_some()
            || existing.delegation.is_some()
            || existing.parent_thread_id.is_some()
        {
            return Err(anyhow!("thread_id already belongs to a different thread. Start the chat with a new id."));
        }
        if existing.status == ThreadStatus::Archived {
            return Err(anyhow!("This chat was archived. Start a new chat instead."));
        }
        Ok(Some(existing))
    }

    /// A repeated create: the thread exists, so only the first message may still be missing. With
    /// its client id the send is answered from the first delivery when there was one; without it,
    /// the message goes only to a thread that has never started a turn.
    async fn finish_client_create(&self, thread: Thread, message: Option<UserMessage>, message_id: Option<MessageId>) -> Result<Thread> {
        let Some(message) = message else { return Ok(thread) };
        match message_id {
            Some(message_id) => {
                self.send_with_id(thread.id, message_id, message, false, true, None).await?;
            }
            None => {
                let started = self
                    .inner
                    .store
                    .events_for_thread(thread.id)?
                    .iter()
                    .any(|event| matches!(event.payload, EventPayload::TurnStarted { .. }));
                if !started {
                    self.send(thread.id, message).await?;
                }
            }
        }
        Ok(self.inner.store.thread_get(thread.id)?.unwrap_or(thread))
    }

    async fn create_thread_with_id(&self, params: methods::ThreadsCreateParams, id: ThreadId) -> Result<Thread> {
        let free_chat = params.project_id.is_none_or(is_free_chat_project);
        let mut project = match params.project_id {
            Some(project_id) => self.inner.store.project_get(project_id)?.ok_or_else(|| anyhow!("project not found"))?,
            None => self.ensure_free_chat_project()?,
        };
        let settings = self.inner.settings.get();
        let permission_mode =
            params.permission_mode.unwrap_or_else(|| default_provider_permission(params.provider.kind, settings.default_permission_mode));
        // Before anything is created: enforce driver permission mode support without silent escalation.
        self.validate_mode(&params.provider, None, permission_mode)?;
        let configured_model = settings.providers.get(&params.provider.kind).and_then(|provider| provider.model.clone());
        let selected_model = params.model.as_deref().or(configured_model.as_deref());
        self.validate_provider_selection(project.id, &params.provider, selected_model, params.effort.as_deref()).await?;
        // A first message with images for a text-only model stops before
        // the thread (or its worktree) exists, so the draft can switch
        // model and retry as the same new chat.
        if let Some(message) = &params.message {
            let target = SessionTarget {
                provider: params.provider.clone(),
                model: selected_model.map(str::to_string),
                effort: params.effort.clone(),
            };
            if let Some(refusal) = self.image_refusal(project.id, &target, message).await {
                return Err(refusal.into());
            }
            if let Some(refusal) = self.audio_refusal(project.id, &target, message).await {
                return Err(refusal.into());
            }
        }
        if free_chat && (params.use_worktree == Some(true) || params.base_branch.is_some()) {
            return Err(anyhow!("free chats cannot use a worktree or branch"));
        }
        let use_worktree =
            if free_chat { false } else { params.use_worktree.or(project.worktrees_default).unwrap_or(settings.worktrees_default) };
        let group = project.kind == ProjectKind::Group;
        // The thread's additional folders, settled before any worktree exists (#997).
        let mut roots = if free_chat {
            if params.roots.as_ref().is_some_and(|roots| !roots.is_empty()) {
                return Err(anyhow!("free chats cannot use additional folders"));
            }
            Vec::new()
        } else {
            thread_roots::snapshot(
                &project,
                params.roots.as_deref(),
                if use_worktree { thread_roots::Isolation::OwnWorktrees } else { thread_roots::Isolation::Shared },
                params.provider.kind,
                permission_mode,
            )?
        };
        if use_worktree && !project.is_git && !group {
            // Re-probe a stale cached flag before refusing (see `project_path_is_git`);
            // a folder `git init`-ed after registration must still support worktrees.
            if project_path_is_git(&project.path) {
                project.is_git = true;
                project.updated_at = Utc::now();
                self.inner.store.project_update(&project)?;
                self.publish_projects();
            } else {
                return Err(anyhow!(
                    "This project is not a git repository, so it can't use a worktree. Run git init in it, or start the chat without a worktree."
                ));
            }
        }
        let now = Utc::now();
        // A composer create remembers the picked base branch and starts a
        // worktree from its newest commit; every other create (agents,
        // schedules, handoffs) chooses its starting commit as before.
        let fresh = params.fresh_base && !free_chat;
        let fetch_base = settings.fetch_base_branch;
        let picked = params.base_branch.clone().map(|b| b.trim().to_string()).filter(|b| !b.is_empty());
        // Explicit picks to remember once the chat exists: (member, branch).
        let mut remember: Vec<(Option<String>, String)> = Vec::new();
        let mut members = Vec::new();
        let worktree = if group {
            // `base_branch` is the primary's when the map does not name it.
            let mut bases: std::collections::BTreeMap<String, String> = params
                .base_branches
                .clone()
                .unwrap_or_default()
                .into_iter()
                .map(|(path, branch)| (path, branch.trim().to_string()))
                .filter(|(_, branch)| !branch.is_empty())
                .collect();
            if let (Some(branch), Some(primary)) = (picked.clone(), project.members.first()) {
                bases.entry(primary.path.clone()).or_insert(branch);
            }
            if fresh {
                remember = bases.iter().map(|(path, branch)| (Some(path.clone()), branch.clone())).collect();
                if use_worktree {
                    // Members with no pick open on their remembered branch.
                    for member in &project.members {
                        if !bases.contains_key(&member.path) {
                            let dir = group_git::member_dir(Path::new(&project.path), &member.path);
                            if let Some(branch) = self.remembered_base(&project, Some(&member.path), &dir).await {
                                bases.insert(member.path.clone(), branch);
                            }
                        }
                    }
                }
            }
            if use_worktree {
                let selected = group_git::select_members(&project, params.members.as_deref())?;
                let (worktree, snapshot) =
                    self.create_group_workspace(&project, id, selected, &bases, None, fresh.then_some(fetch_base)).await?;
                members = snapshot;
                Some(worktree)
            } else {
                members = self.group_local_members(&project, &bases).await?;
                None
            }
        } else if use_worktree {
            let base_branch = match (&picked, fresh) {
                (Some(branch), _) => Some(branch.clone()),
                (None, true) => self.remembered_base(&project, None, Path::new(&project.path)).await,
                (None, false) => None,
            };
            if fresh && let Some(branch) = &picked {
                remember.push((None, branch.clone()));
            }
            Some(self.create_worktree(&project, id, base_branch.as_deref(), fresh.then_some(fetch_base)).await?)
        } else {
            // A local chat opens on the remembered branch too, switching the
            // checkout as an explicit pick would; no fetch moves it.
            let base_branch = match (&picked, fresh) {
                (Some(branch), _) => Some(branch.clone()),
                (None, true) => self.remembered_base(&project, None, Path::new(&project.path)).await,
                (None, false) => None,
            };
            if fresh && let Some(branch) = &picked {
                remember.push((None, branch.clone()));
            }
            if let Some(branch) = base_branch.as_deref() {
                let repo = Repo::new(&project.path);
                if repo.current_branch().await.as_deref() != Some(branch)
                    && let Err(error) = repo.switch(branch).await
                {
                    tracing::warn!(project = %project.name, %branch, error = %format!("{error:#}"), "could not switch the checkout for a new chat");
                    return Err(branch_switch::BranchSwitchFailed::new(&project.name, branch, error).into());
                }
            }
            None
        };
        for (member, branch) in &remember {
            self.remember_base(&project, member.as_deref(), branch);
        }
        // Until the thread row below commits, a cancellation removes the
        // worktree again instead of orphaning it (#597).
        let mut worktree_guard = match &worktree {
            Some(worktree) => Some(self.guard_created_worktree(id, Path::new(&project.path), worktree, &members).await),
            None => None,
        };
        // An isolated chat works in its own worktree of each read-write Git folder too.
        if let Some(worktree) = &worktree {
            self.create_root_worktrees(&project, id, Path::new(&worktree.path), &mut roots).await?;
        }
        // A free chat gets its own folder under the shared root, so its
        // files are invisible to every other free chat.
        let cwd = if free_chat {
            self.create_free_chat_folder(&project, id)?.to_string_lossy().into_owned()
        } else {
            worktree.as_ref().map(|w| w.path.clone()).unwrap_or_else(|| project.path.clone())
        };
        // A local thread records the branch it starts on, so a later resume
        // after the checkout switched branches can be named first (#199).
        // Worktree and group threads carry their own branch state.
        let branch = if worktree.is_none() && members.is_empty() && !free_chat { Repo::new(&cwd).current_branch().await } else { None };
        let thread = Thread {
            roots,
            id,
            project_id: project.id,
            title: params.title.clone().unwrap_or_else(|| DEFAULT_TITLE.to_string()),
            model: params.model.or(configured_model),
            effort: params.effort,
            permission_mode,
            provider: params.provider,
            status: ThreadStatus::Idle,
            worktree,
            cwd,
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
            snoozed_until: None,
            snoozed_indefinitely: false,
            snooze_woke_at: None,
            last_turn_attention: None,
            recap: None,
            problem: None,
            archived_with: None,
            diff_layout: None,
            interaction_mode: params.interaction_mode.unwrap_or_default(),
            branch,
            tags: Vec::new(),
            latest_reply_preview: None,
            next_turn_target: None,
            quoted_from: params.quoted_from.clone(),
            comparison_group_id: params
                .comparison_group_id
                .as_deref()
                .map(str::trim)
                .filter(|id| !id.is_empty() && id.chars().count() <= 64)
                .map(str::to_string),
            read_only: false,
            subagent: None,
            delegation: None,
            members,
            forked_from: None,
        };
        self.inner.store.thread_upsert(&thread)?;
        if let Some(guard) = &mut worktree_guard {
            guard.disarm();
        }
        if params.pin_account || thread.provider.instance != "default" {
            self.inner.store.meta_set(&format!("account_override:{}", thread.id), &thread.provider.instance)?;
        }

        let ev = self.emit(thread.id, None, EventPayload::ThreadCreated { thread: thread.clone() })?;
        let mut thread = Thread { last_seq: ev.seq, ..thread };
        self.inner.store.thread_upsert(&thread)?;
        // A prewarm that predicted a different start than the row that
        // landed is released now; an identical one waits for the first
        // turn to adopt it.
        self.discard_mismatched_prewarm(&thread).await;
        if let Some(message) = params.message {
            let retryable = params.message_id.is_some();
            self.send_with_id(thread.id, params.message_id.unwrap_or_else(Uuid::now_v7), message, false, retryable, None).await?;
            thread = self.inner.store.thread_get(thread.id)?.unwrap_or(thread);
        }
        Ok(thread)
    }

    /// The hidden project free chats run in, created on first use (a free chat, or `skills.list` before any).
    pub(crate) fn ensure_free_chat_project(&self) -> Result<Project> {
        if let Some(project) = self.inner.store.project_get(FREE_CHAT_PROJECT_ID)? {
            std::fs::create_dir_all(&project.path)?;
            return Ok(project);
        }
        let path = self.inner.paths.root.join("free-chat");
        std::fs::create_dir_all(&path)?;
        let now = Utc::now();
        let project = Project {
            repo: None,
            repos: Vec::new(),
            id: FREE_CHAT_PROJECT_ID,
            name: "Free chats".into(),
            path: path.to_string_lossy().into_owned(),
            is_git: false,
            worktrees_default: Some(false),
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
        match self.inner.store.project_insert(&project) {
            Ok(()) => {
                self.publish_projects();
                Ok(project)
            }
            Err(error) => self.inner.store.project_get(FREE_CHAT_PROJECT_ID)?.ok_or(error),
        }
    }

    /// `<worktrees>/<project label>/<id>`. The label is only for people browsing the
    /// folder: it is one sanitized path component, and ownership checks go through
    /// `is_managed_worktree`, so renaming a project never orphans its worktrees.
    pub(crate) fn worktree_dir(&self, project: &Project, id: &str) -> PathBuf {
        self.inner.paths.worktrees.join(worktree_label(&project.name)).join(id)
    }

    /// True for a folder `worktree_dir` could have made for `id`, under any project label.
    pub(crate) fn is_managed_worktree(&self, path: &Path, id: &str) -> bool {
        path.file_name().is_some_and(|name| name == id)
            && path.parent().and_then(Path::parent) == Some(self.inner.paths.worktrees.as_path())
    }

    /// `fresh` is the fetch setting for a composer create: the base branch
    /// is fetched (bounded, outside any repository lock, never failing
    /// creation) and the worktree forks from its newest commit. `None`
    /// forks from `base` exactly as given, as agents and forks choose.
    async fn create_worktree(
        &self,
        project: &Project,
        thread_id: ThreadId,
        base: Option<&str>,
        fresh: Option<bool>,
    ) -> Result<WorktreeInfo> {
        let unique = thread_id.to_string();
        let branch = format!("koko/{unique}");
        let dir = self.worktree_dir(project, &unique);
        // Progress is written before the fresh fetch or any checkout, and
        // the forwarder's drop clears it on failure or cancellation.
        let progress = self.workspace_progress(thread_id, 1);
        progress.announce(0, None, Some(project.name.clone()), if fresh == Some(true) { "fetching" } else { "preparing" });
        std::fs::create_dir_all(dir.parent().unwrap())?;
        let repo = Repo::new(&project.path);
        let start = match fresh {
            Some(fetch) => base_branch::fresh_start(Path::new(&project.path), base, fetch).await,
            None => base.map(str::to_string),
        };
        // An explicitly requested base that cannot be resolved (after any
        // fresh fetch) fails before anything is made, never by silently
        // starting from another branch.
        if let Some(base) = base
            && match start.as_deref() {
                Some(start) => repo.rev_parse(start).await.is_err(),
                None => true,
            }
        {
            progress.finish(0);
            return Err(anyhow!(
                "The base branch \"{base}\" could not be resolved in {}. Check the branch name, then start the chat again.",
                project.name
            ));
        }
        // A cancelled earlier attempt at this id may still be settling, or
        // may have left its folder and branch behind; both are reclaimed so
        // the retry creates exactly one worktree (#597).
        self.reclaim_unreferenced_worktree(thread_id, Path::new(&project.path), &dir, &branch).await;
        let (had_branch, had_dir) = (repo.rev_parse(&format!("refs/heads/{branch}")).await.is_ok(), dir.exists());
        // The source commit the new branch will point at; rollback undoes
        // the branch only while it still points there.
        let source = repo.rev_parse(start.as_deref().unwrap_or("HEAD")).await.ok();
        // Dropping this future from here on removes what it made.
        let mut guard = worktree_create::WorktreeCreateGuard::arm(
            self,
            thread_id,
            vec![(
                PathBuf::from(&project.path),
                (!had_dir).then(|| dir.clone()),
                (!had_branch).then(|| branch.clone()),
                (!had_branch).then(|| source.clone()).flatten(),
            )],
            None,
        );
        let added = self.worktree_add_reported(&progress, &repo, &dir, &branch, start.as_deref()).await;
        if added.is_ok() {
            self.seed_worktree(project, thread_id, Path::new(&project.path), &dir, &progress).await;
        }
        if let Err(error) = added {
            // `git worktree add` can fail after making the branch and folder (a checkout hook, LFS, a full
            // disk). Undo what this call made, so Retry with the same thread id can start again.
            if !had_dir && dir.exists() {
                let _ = repo.worktree_remove(&dir, true).await;
                let _ = std::fs::remove_dir_all(&dir);
                let _ = repo.worktree_forget_missing(&dir).await;
            }
            if !had_branch && let Some(source) = &source {
                repo.delete_created_branch(&branch, source, Some(&dir)).await;
            }
            progress.finish(0);
            guard.disarm();
            return Err(error);
        }
        progress.finish(1);
        guard.disarm();
        Ok(WorktreeInfo { path: dir.to_string_lossy().to_string(), branch })
    }

    pub fn update_thread_fields(&self, params: methods::ThreadsUpdateParams) -> Result<Thread> {
        self.update_thread_fields_from(params, thread_rename::TitleOrigin::Generated)
    }

    /// `threads.update` with who set the title: a title the person typed arms
    /// the guard that stops an agent silently replacing it (#416); a
    /// regenerated title clears it.
    fn update_thread_fields_from(&self, params: methods::ThreadsUpdateParams, title_origin: thread_rename::TitleOrigin) -> Result<Thread> {
        let mut t = self.inner.store.thread_get(params.thread_id)?.ok_or_else(|| anyhow!("thread not found"))?;
        if t.subagent.is_some() {
            return Err(subagents::subagent_thread_refused(&self.inner.store, &t));
        }
        if t.inbound.is_some() {
            return Err(inbound::record_thread_refused(&t));
        }
        // Pinning, snoozing, waking and the interaction mode are organizing like a tag edit: they
        // publish quietly, keeping `updated_at`, so Undo restores the exact
        // prior place in the lists.
        let only_quiet = params.title.is_none()
            && params.permission_mode.is_none()
            && params.model.is_none()
            && params.effort.is_none()
            && params.keep_out_of_older.is_none()
            && !params.settle
            && !params.move_out_of_older
            && !params.promote_side_chat;
        let title_set = params.title.as_deref().is_some_and(|title| !title.trim().is_empty());
        if let Some(title) = params.title {
            t.title = title;
        }
        if let Some(p) = params.pinned {
            t.pinned = p;
            // The quiet publish re-reads the row, so the pin lands in the store
            // first (a thread upsert writes `pinned` and nothing organizing).
            if only_quiet {
                self.inner.store.thread_upsert(&t)?;
            }
        }
        self.update_older_fields(&t, params.keep_out_of_older, params.settle, params.move_out_of_older, t.pinned)?;
        if let Some(m) = params.permission_mode {
            t.permission_mode = m;
        }
        if let Some(m) = params.model {
            t.model = Some(m);
        }
        if let Some(effort) = params.effort {
            t.effort = Some(effort);
        }
        if let Some(layout) = params.diff_layout {
            self.inner.store.thread_set_diff_layout(t.id, layout)?;
        }
        if let Some(tags) = params.tags {
            self.inner.store.thread_set_tags(t.id, &normalize_thread_tags(&tags))?;
        }
        self.update_snooze_fields(&t, params.snoozed_until, params.snooze_indefinitely, params.snooze_client_now)?;
        if let Some(mode) = params.interaction_mode {
            self.inner.store.thread_set_interaction_mode(t.id, mode)?;
            t.interaction_mode = mode;
        }
        if params.promote_side_chat {
            // Promotion is one way: the conversation keeps its fork lineage,
            // but it stops listing and navigating as a side chat.
            if let Some(lineage) = &mut t.forked_from {
                lineage.side_chat = Some(false);
            }
        }
        // A layout choice or a tag edit alone is organizing, not activity: publish it
        // without bringing the thread to the top of its list or restarting its
        // Older clock (the Older sweep's quiet publish, `older.rs`).
        if only_quiet {
            return self.publish_thread_quietly(t.id);
        }
        let thread_id = t.id;
        let updated = self.update_thread(t)?;
        if title_set {
            self.inner.store.thread_set_title_by_hand(thread_id, title_origin == thread_rename::TitleOrigin::ByHand)?;
        }
        Ok(updated)
    }

    /// Publish a thread row as stored, keeping its `updated_at`: for changes the
    /// person made to how the thread reads, not to the thread itself.
    fn publish_thread_quietly(&self, thread_id: ThreadId) -> Result<Thread> {
        let _updates = self.inner.thread_updates.lock().map_err(|_| anyhow!("thread update lock poisoned"))?;
        let mut thread = self.inner.store.thread_get(thread_id)?.ok_or_else(|| anyhow!("thread not found"))?;
        let event = self.emit(thread.id, None, EventPayload::ThreadUpdated { thread: thread.clone() })?;
        thread.last_seq = event.seq;
        self.inner.store.thread_upsert(&thread)?;
        Ok(thread)
    }

    /// Archive a thread for cleanup (a schedule's sessions being deleted, a
    /// run that never started rolled back): every agent it delegated work to
    /// goes with it, running children stopped first, delegated worktrees
    /// removed when safe. A person's archive is `archive_thread`
    /// (`archive_cascade.rs`), which leaves active children alone.
    pub async fn archive_thread_for_cleanup(&self, thread_id: ThreadId) -> Result<()> {
        self.inner.store.thread_get(thread_id)?.ok_or_else(|| anyhow!("thread not found"))?;
        self.discard_prewarm(thread_id, "thread archived").await;
        // The parent goes first (flagged, then archived with its session closed) so
        // it cannot delegate more; then the cascade, rescanned until nothing runs.
        let _stopping = self.delegation_flag_stopping(thread_id);
        self.delegation_creation_barrier(thread_id).await;
        let _ = self.cancel_account_wait(thread_id, "Stopped waiting for the limit to reset.");
        self.delegation_mark_cancelled(thread_id, true)?;
        self.archive_single(thread_id).await?;
        self.delegation_stop_descendants(thread_id).await;
        let descendants = self.delegation_descendants(thread_id)?;
        for descendant in &descendants {
            if descendant.status != ThreadStatus::Archived
                && let Err(error) = self.archive_single(descendant.id).await
            {
                tracing::warn!(thread_id = %descendant.id, %error, "could not archive a delegated agent");
            }
        }
        for id in descendants.iter().map(|descendant| descendant.id).chain([thread_id]) {
            self.delegation_cleanup_on_archive(id).await;
        }
        self.cleanup_eligible_worktrees().await;
        Ok(())
    }

    async fn archive_single(&self, thread_id: ThreadId) -> Result<()> {
        // A record thread's open turn closes exactly once here, even when Stop already closed it.
        if self.inner.store.thread_get(thread_id)?.is_some_and(|thread| thread.inbound.is_some()) {
            self.inbound_stop(thread_id).await;
        }
        {
            let _command = self.inner.commands.lock().map_err(|_| anyhow!("command lock poisoned"))?;
            // Archiving ends any snooze: an unarchived thread comes back awake.
            self.inner.store.thread_wake_snooze(thread_id, None)?;
            let mut t = self.inner.store.thread_get(thread_id)?.ok_or_else(|| anyhow!("thread not found"))?;
            // Archiving a project's Coordinator frees its slot: a new one can be created.
            t.coordinator_project_id = None;
            t.status = ThreadStatus::Archived;
            t.archived_with = None;
            self.update_thread(t)?;
            // A single archive is not part of a parent's batch (#457); the
            // cascade re-marks the children it takes after this returns.
            self.inner.store.thread_set_archived_with(thread_id, None)?;
            self.inner.previews.revoke_thread(thread_id);
            self.emit(thread_id, None, EventPayload::ThreadArchived)?;
            self.subagents_archive_below(thread_id)?;
            self.inner.idle_compactions.cancel(thread_id);
            self.inner.background_compactions.cancel(thread_id, BackgroundCompactionDiscard::SessionChanged);
            self.settled_archive(thread_id);
        }
        // Machines this thread ran tools on archive their inbound threads for it.
        self.archive_forwarded(thread_id);
        self.inner.browser.close(thread_id).await;
        let retained = self.close_retained_sessions(thread_id).await;
        if let Some(live) = self.inner.sessions.lock().await.remove(&thread_id) {
            live.mark_released();
            self.revoke_native_session(&live);
            let _ = live.session.close().await;
        }
        // Archiving is terminal for the session: a request nobody can answer
        // any more must stop counting as needing attention on every watcher,
        // subscribed or not, instead of resurrecting the archived thread in
        // activity lists. Released after the close so a denial cannot let
        // the agent carry on in a session that is going away.
        self.release_pending_requests(thread_id, "thread archived").await?;
        retained
    }

    pub async fn send(&self, thread_id: ThreadId, message: UserMessage) -> Result<(TurnId, MessageId)> {
        let (turn_id, message_id, _admission) = self.send_with_id(thread_id, Uuid::now_v7(), message, false, false, None).await?;
        Ok((turn_id, message_id))
    }

    pub async fn send_client_message(&self, params: methods::ThreadsSendParams) -> Result<methods::ThreadsSendResult> {
        let mentions = thread_pals::extract_pal_mentions(&params);
        if !mentions.is_empty() && self.pals().link_of(params.thread_id).is_none() {
            return self.send_thread_pal_mentions(params, mentions).await;
        }
        let retryable = params.message_id.is_some();
        let message_id = params.message_id.unwrap_or_else(Uuid::now_v7);
        // An account that is not usable on this machine fails before anything starts, naming one to use instead. A
        // borrowed account whose last borrow failed borrows once more first, so a stale failure never refuses it.
        self.retry_borrow_before_send(params.thread_id).await;
        // A pending next-turn pick that died since it was chosen queues the
        // message with guidance instead of failing it (#496); that decision
        // sits in `send_with_id`, so the fast account refusal stands aside.
        let pending_pick = self
            .inner
            .store
            .thread_get(params.thread_id)
            .ok()
            .flatten()
            .is_some_and(|thread| thread.coordinator_project_id.is_none() && self.has_pending_next_turn(&thread).unwrap_or(false));
        if !pending_pick {
            self.ensure_account_available(params.thread_id)?;
        }
        self.ensure_attachments_here(&params.message)?;
        self.inner.browser.user_spoke(params.thread_id);
        let (turn_id, message_id, admission) =
            self.send_with_id(params.thread_id, message_id, params.message, false, retryable, params.interaction_mode).await?;
        Ok(methods::ThreadsSendResult { turn_id, message_id, queued: admission == Admission::Queued, pal_consultation_ids: Vec::new() })
    }

    /// Returns the turn the message started (nil when it was queued) and how it was taken.
    /// An ordinary message: after a request-too-large rejection it continues on a
    /// fresh session with a text handoff instead of resending the oversized
    /// history (`oversized.rs`).
    async fn send_with_id(
        &self,
        thread_id: ThreadId,
        message_id: MessageId,
        message: UserMessage,
        queued: bool,
        retryable: bool,
        interaction_override: Option<InteractionMode>,
    ) -> Result<(TurnId, MessageId, Admission)> {
        self.send_with_id_recovering(
            thread_id,
            message_id,
            message,
            SendOptions { queued, retryable, interaction_override, recover_oversized: true },
        )
        .await
    }

    /// `send_with_id`, with `recover_oversized` off for an explicit retry of
    /// the same turn (`regenerate`), which keeps its existing meaning and is
    /// never silently converted into a handoff.
    async fn send_with_id_recovering(
        &self,
        thread_id: ThreadId,
        message_id: MessageId,
        mut message: UserMessage,
        options: SendOptions,
    ) -> Result<(TurnId, MessageId, Admission)> {
        let SendOptions { queued, retryable, interaction_override, recover_oversized } = options;
        // Drain epoch (#305): captured as the send arrives and checked where
        // work is created, so a send admitted before a drain cannot create
        // work after it starts. Queued dispatch is the daemon's own work: it
        // checks admission is open instead, and holds while draining.
        let drain_epoch = self.inner.drain.epoch();
        // Revocation generations as the send arrives (#720): a provider or
        // account withdrawn and restored while this send is admitted still
        // counts as withdrawn for it, the way a queued message stamped
        // before the withdrawal stays refused.
        let revocations_at_entry = self.revocation_snapshot();
        // The daemon-wide workspace lock serializes worktree and checkout operations across threads. A send needs it only
        // when it may restore or work inside a managed worktree, or apply a permission change; otherwise another thread's
        // worktree removal or PR checkout would hold this message back for its whole git run. The thread's own admission
        // gate still orders the send against operations on this thread. Lock order stays workspace, then admission.
        // A new message is the thread's next step: a wait for a limit reset no longer applies.
        self.cancel_account_wait(thread_id, "Stopped waiting: a new message was sent.")?;
        let mut _workspace = None;
        // A direct send waits for a running harness update instead of failing:
        // the wait holds no thread or workspace lock, announces itself as a
        // typed waiting event keyed by the message id, and ends with the
        // matching ended event on every exit. A failed update, or giving up
        // after the deadline, refuses the send with a typed problem and no
        // turn started, so it stays retryable under its id. Queued sends
        // keep the quick refusal; the queue worker holds them by their
        // queued target and retries when the update ends.
        let harness_deadline = tokio::time::Instant::now()
            + std::time::Duration::from_millis(self.inner.harness_wait_ms.load(std::sync::atomic::Ordering::Relaxed));
        let mut wait_announcer = AgentUpdateWaitAnnouncer { orchestrator: self.clone(), thread_id, message_id, waiting: None };
        let (_admission, current, mut selected_target, mut selected_mode, _harness) = loop {
            let admission = self.session_admission(thread_id).await.lock_owned().await;
            let current = self.inner.store.thread_get(thread_id)?.ok_or_else(|| anyhow!("Thread not found."))?;
            let current = self.migrate_cursor_model(current)?;
            if current.subagent.is_some() {
                return Err(subagents::subagent_thread_refused(&self.inner.store, &current));
            }
            if current.inbound.is_some() {
                return Err(inbound::record_thread_refused(&current));
            }
            if let Some(moved) = &current.moved {
                return Err(anyhow!(move_thread::moved_message(moved)));
            }
            self.ensure_pal_model(thread_id)?;
            // A Pal runs its own chosen model: a target saved with the
            // message, or one the chat was opened with, never overrides it.
            let selected_target = if self.pal_target(thread_id).is_some() {
                self.thread_target(thread_id)?.target
            } else if queued {
                self.inner
                    .store
                    .meta_get(&format!("queue_target:{message_id}"))?
                    .map(|s| serde_json::from_str(&s))
                    .transpose()?
                    .unwrap_or(self.thread_target(thread_id)?.target)
            } else {
                self.inner
                    .store
                    .meta_get(&format!("quota_target:{message_id}"))?
                    .or(self.inner.store.meta_get(&format!("steer_target:{message_id}"))?)
                    .map(|saved| serde_json::from_str(&saved))
                    .transpose()?
                    .unwrap_or(self.thread_target(thread_id)?.target)
            };
            let selected_mode = if queued {
                self.inner
                    .store
                    .meta_get(&format!("queue_permission:{message_id}"))?
                    .map(|saved| serde_json::from_str(&saved))
                    .transpose()?
            } else {
                self.inner
                    .store
                    .meta_get(&format!("steer_permission:{message_id}"))?
                    .map(|saved| serde_json::from_str(&saved))
                    .transpose()?
                    .or(self.pending_permission_for(&current, &selected_target.provider)?)
            };
            let changes_permission = selected_target.provider == current.provider
                && !matches!(current.status, ThreadStatus::Running | ThreadStatus::AwaitingApproval)
                && selected_mode.is_some_and(|mode| mode != current.permission_mode);
            if _workspace.is_none() && (changes_permission || self.send_needs_workspace(&current)) {
                drop(admission);
                _workspace = Some(self.inner.workspace_ops.lock().await);
                continue;
            }
            let kind = selected_target.provider.kind;
            let gate = self.inner.harness_gates.get(&kind).cloned().ok_or_else(|| anyhow!("Harness unavailable"))?;
            match gate.lock.clone().try_read_owned() {
                Ok(guard) => {
                    // A wait that ended without the gate opening for this
                    // send (the target changed while waiting) still ends.
                    if let Some((waited_kind, AgentUpdateWaitOutcome::Failed)) = wait_announcer.end_recorded() {
                        return Err(AgentUpdateRefused::Failed { kind: waited_kind }.into());
                    }
                    break (admission, current, selected_target, selected_mode, guard);
                }
                Err(_) if queued => {
                    return Err(anyhow!("This agent is updating. Try sending again after the update finishes."));
                }
                Err(_) => {
                    wait_announcer.begin(kind, gate.clone(), gate.updating_generation().unwrap_or(0));
                    drop(admission);
                    _workspace = None;
                    let remaining = harness_deadline.saturating_duration_since(tokio::time::Instant::now());
                    if remaining.is_zero() {
                        wait_announcer.end(AgentUpdateWaitOutcome::TimedOut);
                        return Err(AgentUpdateRefused::TimedOut { kind }.into());
                    }
                    match tokio::time::timeout(remaining, gate.lock.clone().read_owned()).await {
                        // The update ended; its recorded outcome decides the
                        // send while the read side is still held, then loop
                        // to re-read the thread and target under a fresh guard.
                        Ok(_guard) => {
                            if let Some((waited_kind, AgentUpdateWaitOutcome::Failed)) = wait_announcer.end_recorded() {
                                return Err(AgentUpdateRefused::Failed { kind: waited_kind }.into());
                            }
                            continue;
                        }
                        Err(_) => {
                            wait_announcer.end(AgentUpdateWaitOutcome::TimedOut);
                            return Err(AgentUpdateRefused::TimedOut { kind }.into());
                        }
                    }
                }
            }
        };
        // Revalidate the target at send time (#496): a pick that died since
        // it was chosen (provider disabled, account deleted, signed out or
        // disconnected, effort no longer offered) sends nothing and leaves
        // the thread on its current model. A queued message created before
        // its target was withdrawn stays refused even after a re-enable
        // (#720). A queued message held either way retries against the
        // thread's current target, so picking another model or account
        // releases it in place; a direct send with a pending pick queues
        // with guidance instead of failing.
        let held = match self.send_target_usable(&current, &selected_target).await {
            Err(unavailable) => Some(unavailable),
            Ok(()) if queued => self.queued_revoked(message_id, &selected_target),
            Ok(()) => None,
        };
        if let Some(unavailable) = held {
            let mut released = false;
            if queued
                && let Ok(state) = self.thread_target(thread_id)
                && state.target != selected_target
                && !self.harness_updating(state.target.provider.kind)
                && self.queued_revoked(message_id, &state.target).is_none()
                && self.send_target_usable(&current, &state.target).await.is_ok()
            {
                selected_mode = self.pending_permission_for(&current, &state.target.provider)?;
                selected_target = state.target;
                released = true;
            }
            if !released {
                let queue_instead = !queued
                    && !is_compact_message(&message)
                    && current.coordinator_project_id.is_none()
                    && self.has_pending_next_turn(&current).unwrap_or(false);
                if !queue_instead {
                    return Err(unavailable.into());
                }
                self.inner.drain.admit(drain_epoch)?;
                self.resolve_attachments(&mut message);
                if let Some((stored_thread_id, turn_id, stored_message)) = self.inner.store.turn_started_receipt(thread_id, message_id)? {
                    if stored_thread_id != thread_id || stored_message != self.stored_shape(&message)? {
                        return Err(anyhow!("message_id already belongs to a different thread or message"));
                    }
                    return Ok((turn_id, message_id, Admission::Replayed));
                }
                if let Some(waiting) = self.inner.store.queue_receipt(message_id)? {
                    anyhow::ensure!(
                        waiting.thread_id == thread_id
                            && serde_json::to_value(&waiting.message)? == serde_json::to_value(self.stored_shape(&message)?)?,
                        "message_id already belongs to a different thread or message"
                    );
                    if self.inner.store.queue_is_pending(message_id)? {
                        return Ok((Uuid::nil(), message_id, Admission::Queued));
                    }
                }
                self.enqueue(methods::QueuedMessage { id: message_id, thread_id, message, paused: false })?;
                return Ok((Uuid::nil(), message_id, Admission::Queued));
            }
        }
        // Image capability of the selected target, resolved before the
        // command gate: the catalog read is async, the gate is not. A queued
        // message held by a text-only queued target retries against the
        // thread's current target (same agent, so the harness gate above
        // still covers it), so switching model releases it in place.
        let (mut image_capability, mut image_model_label) = self.image_capability(current.project_id, &selected_target).await;
        let (mut audio_capability, mut audio_model_label) = self.audio_capability(current.project_id, &selected_target).await;
        let held_by = |image: Option<bool>, audio: Option<bool>, message: &UserMessage| {
            (image == Some(false) && image_capability::image_parts(message).0 > 0)
                || (audio == Some(false) && audio_capability::audio_parts(message).0 > 0)
        };
        // A switch also carries the attachments of turns that were never
        // answered; they pass the same capability checks as a fresh
        // attachment, so a model that cannot take one refuses by name
        // before anything is persisted.
        let mut carried = self.switch_carried_attachments(&current, &selected_target, &message);
        let effective = |message: &UserMessage, carried: &[ContentPart]| UserMessage {
            parts: message.parts.iter().cloned().chain(carried.iter().cloned()).collect(),
        };
        if queued
            && held_by(image_capability, audio_capability, &effective(&message, &carried))
            && let Ok(state) = self.thread_target(thread_id)
            && state.target.provider.kind == selected_target.provider.kind
            && state.target != selected_target
        {
            let (capability, label) = self.image_capability(current.project_id, &state.target).await;
            let (audio, audio_label) = self.audio_capability(current.project_id, &state.target).await;
            let released_carried = self.switch_carried_attachments(&current, &state.target, &message);
            if !held_by(capability, audio, &effective(&message, &released_carried)) {
                selected_target = state.target;
                image_capability = capability;
                image_model_label = label;
                audio_capability = audio;
                audio_model_label = audio_label;
                carried = released_carried;
            }
        }
        // An armed harness switch executes on this send (#218): the current
        // harness writes its handoff first (or Koko derives one), under the
        // admission gate so the arm cannot change underneath it. A compact
        // request is not a switch send, and a message the target cannot take
        // (an image for a text-only model) refuses before any handoff turn.
        if !is_compact_message(&message) && !held_by(image_capability, audio_capability, &effective(&message, &carried)) {
            // Boxed: the send future is already deep (schedules and relays
            // recurse through it), and the handoff future must not grow it.
            Box::pin(self.prepare_harness_switch(&current, &selected_target, selected_mode)).await?;
        }
        self.restore_worktree_if_cleaned(&current).await?;
        // The branch this send resumes on, read before the command gate (the
        // gate is a plain mutex and git is async). Applied only once the send
        // is admitted below, so a refused send records nothing (#199).
        let resume_branch =
            if current.worktree.is_none() && current.members.is_empty() { Repo::new(&current.cwd).current_branch().await } else { None };
        if selected_target.provider == current.provider
            && !matches!(current.status, ThreadStatus::Running | ThreadStatus::AwaitingApproval)
            && let Some(mode) = selected_mode
            && mode != current.permission_mode
        {
            self.apply_permission_admitted(thread_id, mode).await?;
        }
        let kind = selected_target.provider.kind;
        let _command = self.inner.commands.lock().map_err(|_| anyhow!("command lock poisoned"))?;
        if queued {
            // Read under the command gate: the user may have edited this item
            // since the queue worker selected it.
            message = self
                .inner
                .store
                .queue_list(Some(thread_id))?
                .into_iter()
                .find(|item| item.id == message_id)
                .ok_or_else(|| anyhow!("queued message was removed"))?
                .message;
        }
        // Names for a possible image refusal, before resolving turns named
        // attachments into anonymous inline images.
        let message_images = image_capability::image_parts(&effective(&message, &carried));
        self.resolve_attachments(&mut message);
        if retryable
            && let Some((stored_thread_id, turn_id, stored_message)) = self.inner.store.turn_started_receipt(thread_id, message_id)?
        {
            if stored_thread_id != thread_id || stored_message != self.stored_shape(&message)? {
                return Err(anyhow!("message_id already belongs to a different thread or message"));
            }
            return Ok((turn_id, message_id, Admission::Replayed));
        }
        // Likewise for a message that already joined a running turn.
        if retryable
            && !queued
            && let Some((stored_thread_id, turn_id, stored_message)) = self.inner.store.steering_receipt(message_id)?
        {
            if stored_thread_id != thread_id || stored_message != self.stored_shape(&message)? {
                return Err(anyhow!("message_id already belongs to a different thread or message"));
            }
            return Ok((turn_id, message_id, Admission::Replayed));
        }
        let mut thread = self.inner.store.thread_get(thread_id)?.ok_or_else(|| anyhow!("thread not found"))?;
        // A send queued during a context refresh and retried with its id before
        // the queue drains is the same message: it stays queued, once.
        if !queued && let Some(waiting) = self.inner.store.queue_receipt(message_id)? {
            anyhow::ensure!(
                waiting.thread_id == thread_id
                    && serde_json::to_value(&waiting.message)? == serde_json::to_value(self.stored_shape(&message)?)?,
                "message_id already belongs to a different thread or message"
            );
            if self.inner.store.queue_is_pending(message_id)? {
                return Ok((Uuid::nil(), message_id, Admission::Queued));
            }
        }
        // The drain epoch check, under the command gate and before any queue
        // row or turn is created. Replays above create nothing and pass.
        if queued {
            self.inner.drain.refuse_if_closed()?;
        } else {
            self.inner.drain.admit(drain_epoch)?;
        }
        // While a Coordinator's context is refreshed, a message waits in its
        // queue and starts the first turn of the fresh session.
        if self.is_rotating(thread_id) {
            if queued {
                return Err(ThreadBusy.into());
            }
            if is_compact_message(&message) {
                return Err(anyhow!(
                    "Koko is refreshing this Coordinator's context into a fresh session. Compact later if you still need to."
                ));
            }
            self.enqueue_admitted(methods::QueuedMessage { id: message_id, thread_id, message, paused: false })?;
            return Ok((Uuid::nil(), message_id, Admission::Queued));
        }
        if queued && thread.status != ThreadStatus::Idle {
            return Err(anyhow!("thread is no longer idle"));
        }
        // The queue worker has claimed the head and its turn is still
        // connecting: a direct send here would start ahead of the message
        // already waiting. It queues behind it instead, in order.
        if !queued
            && self
                .inner
                .queue_claims
                .lock()
                .map_err(|_| anyhow!("queue claim lock poisoned"))?
                .get(&thread_id)
                .is_some_and(|claimed| *claimed != message_id)
        {
            self.enqueue_admitted(methods::QueuedMessage { id: message_id, thread_id, message, paused: false })?;
            return Ok((Uuid::nil(), message_id, Admission::Queued));
        }
        if matches!(thread.status, ThreadStatus::Running | ThreadStatus::AwaitingApproval) {
            return Err(ThreadBusy.into());
        }
        if thread.status == ThreadStatus::Archived {
            return Err(anyhow!("This chat is archived. Start a new chat to keep working."));
        }
        if thread.delegation.as_ref().is_some_and(|info| info.worktree_state == Some(WorktreeState::Removed)) {
            return Err(delegation::worktree_removed_error());
        }
        // A model known to be text-only stops image attachments here, before
        // the message is persisted or sent upstream: the draft (or the
        // queued follow-up at the head of its queue) survives a model
        // switch, and one retry sends it. Unknown capability never blocks.
        if image_capability == Some(false) {
            let (image_count, images, mixed) = message_images.clone();
            if image_count > 0 {
                return Err(image_capability::ImageInputRefused { model: image_model_label.clone(), images, image_count, mixed }.into());
            }
        }
        // The same stop for audio a model is known not to hear (#412):
        // before persistence, naming the recording, so the draft (or the
        // queued head) survives a model switch. Unknown capability falls
        // back to a visible file reference instead of blocking.
        if audio_capability == Some(false) {
            let (audio_count, files, mixed) = audio_capability::audio_parts(&effective(&message, &carried));
            if audio_count > 0 {
                return Err(audio_capability::AudioInputRefused { model: audio_model_label.clone(), files, audio_count, mixed }.into());
            }
        }

        if is_compact_message(&message) {
            // A generic ACP agent compacts when its latest advertised commands
            // include `compact`; the driver sends that command, and one that
            // advertised none keeps the unsupported explanation below.
            let advertised = kind == ProviderKind::Acp
                && self.inner.store.provider_commands_latest(thread_id)?.iter().any(|command| command.name == "compact");
            if !advertised
                && !matches!(
                    kind,
                    ProviderKind::Codex
                        | ProviderKind::Pi
                        | ProviderKind::Omp
                        | ProviderKind::Opencode
                        | ProviderKind::Cursor
                        | ProviderKind::ClaudeCode
                        | ProviderKind::GrokBuild
                        | ProviderKind::Muse
                )
            {
                return Err(anyhow!("This harness does not expose manual compaction. Automatic compaction remains available."));
            }
            if thread.provider_session_id.is_none() {
                return Err(anyhow!("Send a message before compacting this conversation."));
            }
            if self.inner.store.runtime_tasks_for_thread(thread_id)?.iter().any(|task| task.status.is_active()) {
                return Err(anyhow!("Wait for agents and background tasks to finish before compacting."));
            }
        }
        if let Some(mode) = selected_mode {
            thread.permission_mode = mode;
        }
        self.admit_target(&mut thread, selected_target.clone())?;
        let turn_id = Uuid::now_v7();
        self.inner.store.meta_set(&format!("turn_target:{turn_id}"), &serde_json::to_string(&thread.provider)?)?;
        // The revocation generations this turn was created under (#720):
        // a queued message keeps its queueing stamp, a direct send the
        // generations as it arrived. The write check before the request
        // is sent refuses if either moved since.
        let stamp = if queued {
            self.queued_stamp(message_id).unwrap_or_else(|| Self::stamp_from_snapshot(&revocations_at_entry, &thread.provider))
        } else {
            Self::stamp_from_snapshot(&revocations_at_entry, &thread.provider)
        };
        self.inner.store.meta_set(&format!("turn_revoked:{turn_id}"), &Self::encode_stamp(stamp))?;
        self.record_turn_settings(&thread, turn_id)?;
        if thread.title == DEFAULT_TITLE {
            thread.title = title_from_message(&message);
        }
        thread.status = ThreadStatus::Running;
        // Sending resumes the thread on the checkout's current branch: record
        // it before publishing, so the notice clears and the next switch is
        // measured from here. A detached or non-git checkout records nothing.
        if let Some(branch) = resume_branch {
            self.inner.store.thread_set_branch(thread.id, Some(&branch))?;
            thread.branch = Some(branch);
        }
        // Any new turn brings a thread back from Older.
        self.older_turn_started(&mut thread)?;
        self.schedule_turn_starting(&thread, turn_id, message_id)?;
        let thread = self.update_thread(thread)?;
        // The turn's interaction mode (#111): a per-turn override wins over
        // the thread's persisted mode and does not change it. Pinned in meta
        // so a mode change mid-turn steers the next turn, not this one; the
        // approval gate and the provider copy both read it from here.
        let interaction_mode = interaction_override.unwrap_or(thread.interaction_mode);
        self.inner.store.meta_set(&format!("turn_interaction:{turn_id}"), interaction_mode.as_str())?;
        // Register the starting turn before clients can see it running: Stop
        // before the provider spawns, or before the message is delivered,
        // ends it here instead of finding no session to interrupt (`resend.rs`).
        let starting = self.begin_resend(thread.id, turn_id, resend::ResendReason::Starting);
        self.emit(thread.id, Some(turn_id), EventPayload::TurnStarted { message_id, message: message.clone(), interaction_mode })?;
        // This send used the pending next-turn pick, so its record is spent
        // (#496); a newer pick made while the message waited stays stored.
        self.consume_pending_target(thread_id, &selected_target)?;
        // The user is back (or Koko compacts now): a compaction planned for the idle thread is moot.
        self.inner.idle_compactions.cancel(thread_id);
        if selected_mode.is_some() && self.pending_permission_for(&thread, &thread.provider)? == selected_mode {
            self.inner.store.meta_set_many(&[
                (&format!("pending_permission:{thread_id}"), ""),
                (&format!("pending_permission_target:{thread_id}"), ""),
            ])?;
        }
        // A new turn is the lifecycle boundary, including messages forwarded through
        // an inbound proxy on another machine (whose sender id differs from the parent).
        if thread.delegation.is_some() {
            self.delegation_reopen(thread.id)?;
        }
        self.messaging_turn_started(thread.id, turn_id, message_id);

        // The user's intent is persisted and broadcast, so the call returns now
        // and clients navigate and render immediately. Spawning the harness,
        // taking the checkpoint and delivering the message can take a second or
        // more; that runs in the background and reports failures as events.
        let this = self.clone();
        tokio::spawn(async move {
            if let Err(e) = this.start_turn(thread, turn_id, message_id, message, recover_oversized, starting).await {
                tracing::warn!(turn_id = %turn_id, error = %e, "failed to start turn");
            }
        });
        Ok((turn_id, message_id, Admission::Started))
    }

    /// Whether a send must hold the daemon-wide workspace lock: its worktree folder is missing (restored under the lock), or
    /// it runs inside a managed worktree that another thread's removal or checkout could change underneath it.
    fn send_needs_workspace(&self, thread: &Thread) -> bool {
        thread.worktree.as_ref().is_some_and(|worktree| !std::path::Path::new(&worktree.path).exists())
            || std::path::Path::new(&thread.cwd).starts_with(&self.inner.paths.worktrees)
    }

    pub fn enqueue(&self, message: methods::QueuedMessage) -> Result<()> {
        self.ensure_attachments_here(&message.message)?;
        let _command = self.inner.commands.lock().map_err(|_| anyhow!("command lock poisoned"))?;
        self.enqueue_admitted(message)
    }

    /// `enqueue` for a caller that holds the command gate.
    fn enqueue_admitted(&self, message: methods::QueuedMessage) -> Result<()> {
        let thread = self.inner.store.thread_get(message.thread_id)?.ok_or_else(|| anyhow!("thread not found"))?;
        if thread.inbound.is_some() {
            return Err(inbound::record_thread_refused(&thread));
        }
        if let Some(reason) = undeliverable_reason(&thread) {
            return Err(anyhow!(reason));
        }
        if thread.status == ThreadStatus::Archived {
            return Err(anyhow!("This chat is archived. Start a new chat to keep working."));
        }
        if let Some(receipt) = self.inner.store.queue_receipt(message.id)? {
            // The paused flag is not part of the message's identity: a
            // retry of the same send (a failed bubble retried, a queue.add
            // whose answer was lost) neither errors on a pause set since
            // nor clears it. Only `queue.set_paused` changes the flag on
            // a row that is still queued.
            let shaped =
                methods::QueuedMessage { message: self.stored_shape(&message.message)?, paused: receipt.paused, ..message.clone() };
            if serde_json::to_value(receipt)? != serde_json::to_value(&shaped)? {
                return Err(anyhow!("message id already belongs to another request"));
            }
            return Ok(());
        }
        let target = self.thread_target(message.thread_id)?.target;
        let stored = self.inner.store.thread_get(message.thread_id)?.ok_or_else(|| anyhow!("Thread not found."))?;
        let mode = self.pending_permission_for(&stored, &target.provider)?.unwrap_or(stored.permission_mode);
        let mut receiving = stored.clone();
        receiving.provider_session_id = self.compatible_native_session(&stored, &target.provider)?;
        receiving.provider = target.provider.clone();
        self.validate_permission_recorded(&stored, &receiving, mode)?;
        self.inner.store.meta_set_many(&[
            (&format!("queue_target:{}", message.id), &serde_json::to_string(&target)?),
            (&format!("queue_permission:{}", message.id), &serde_json::to_string(&mode)?),
            // Created under these revocation generations (#720): if the
            // target is withdrawn before dispatch, this row stays refused
            // even after a re-enable, until another target releases it.
            (&format!("queue_revoked:{}", message.id), &Self::encode_stamp(self.revocation_stamp(&target.provider))),
        ])?;
        self.schedule_message_queued(&stored, message.id);
        self.emit(message.thread_id, None, EventPayload::MessageQueued { message })?;
        Ok(())
    }

    pub fn remove_queued(&self, thread_id: ThreadId, id: MessageId) -> Result<()> {
        let _command = self.inner.commands.lock().map_err(|_| anyhow!("command lock poisoned"))?;
        self.ensure_not_joining(thread_id, id)?;
        let queued = self.inner.store.queue_list(Some(thread_id))?;
        if !queued.iter().any(|message| message.id == id) {
            return Err(anyhow!("follow-up has already started or was removed; refresh the thread"));
        }
        self.emit(thread_id, None, EventPayload::MessageRemoved { message_id: id })?;
        // Emptying the queue clears a pause on it (`queue_hold.rs`): what
        // is queued later is new work, not the paused follow-ups.
        if queued.len() == 1 {
            self.acknowledge_queue_hold(thread_id);
        }
        // Cancelling clears the message and any edit lock on it, so later
        // queued messages proceed in order even if the editor vanished.
        if let Ok(mut locks) = self.inner.queue_edit_locks.lock() {
            locks.remove(&(thread_id, id));
        }
        self.inner.queue_wakeup.notify_one();
        self.messaging_queue_removed(thread_id, id);
        self.schedule_queued_removed(thread_id, id);
        Ok(())
    }

    pub fn update_queued(&self, mut message: methods::QueuedMessage) -> Result<()> {
        let _command = self.inner.commands.lock().map_err(|_| anyhow!("command lock poisoned"))?;
        self.ensure_not_joining(message.thread_id, message.id)?;
        let Some(existing) = self.inner.store.queue_list(Some(message.thread_id))?.into_iter().find(|item| item.id == message.id) else {
            return Err(anyhow!("This follow-up has already started or was removed. Send a new message instead."));
        };
        // An edit never pauses or unpauses: the row keeps the flag it had,
        // whatever the editing client sent (an older client sends none).
        message.paused = existing.paused;
        let (thread_id, id) = (message.thread_id, message.id);
        self.emit(message.thread_id, None, EventPayload::MessageQueueUpdated { message })?;
        // Editing a row is a fresh decision to send it (#720).
        self.restamp_queued(thread_id, Some(id));
        Ok(())
    }

    /// Pause or resume one queued follow-up. The flag rides on the row
    /// itself, so it survives restart, moves with the row, and is the same
    /// on every client reading the queue. Idempotent; a row already
    /// claimed for dispatch refuses, so a pause cannot land after the
    /// send it meant to hold. Either change wakes the queue worker:
    /// resuming may dispatch this row, pausing may let later rows pass.
    pub fn set_queued_paused(&self, thread_id: ThreadId, id: MessageId, paused: bool) -> Result<()> {
        let _command = self.inner.commands.lock().map_err(|_| anyhow!("command lock poisoned"))?;
        let Some(mut item) = self.inner.store.queue_list(Some(thread_id))?.into_iter().find(|item| item.id == id) else {
            return Err(anyhow!("This follow-up has already started or was removed. Send a new message instead."));
        };
        if item.paused == paused {
            return Ok(());
        }
        let claimed = self.inner.queue_claims.lock().map_err(|_| anyhow!("queue claim lock poisoned"))?.get(&thread_id).copied();
        if claimed == Some(id) {
            return Err(anyhow!("This follow-up is already sending; it can no longer be paused."));
        }
        item.paused = paused;
        self.emit(thread_id, None, EventPayload::MessageQueueUpdated { message: item })?;
        if !paused {
            // Unpausing a row is a fresh decision to send it (#720).
            self.restamp_queued(thread_id, Some(id));
        }
        self.inner.queue_wakeup.notify_one();
        Ok(())
    }

    /// Move one queued follow-up one position, past the neighbor it names.
    /// The move resolves against the queue as it stands under the command
    /// gate: a vanished row, a neighbor that is no longer adjacent, or the
    /// dispatch boundary (the head the queue worker has claimed) refuses
    /// with a typed problem so the client re-reads the queue instead of
    /// misplacing the row. The messages themselves never change, and a move
    /// sends, steers, and unpauses nothing.
    pub fn move_queued(&self, thread_id: ThreadId, id: MessageId, anchor_id: MessageId) -> Result<()> {
        let _command = self.inner.commands.lock().map_err(|_| anyhow!("command lock poisoned"))?;
        let queued = self.inner.store.queue_list(Some(thread_id))?;
        let position = |wanted: MessageId| queued.iter().position(|item| item.id == wanted);
        let (Some(moved), Some(anchor)) = (position(id), position(anchor_id)) else {
            return Err(QueueMoveRefused::Gone.into());
        };
        if moved.abs_diff(anchor) != 1 {
            return Err(QueueMoveRefused::Stale.into());
        }
        let claimed = self.inner.queue_claims.lock().map_err(|_| anyhow!("queue claim lock poisoned"))?.get(&thread_id).copied();
        if claimed == Some(id) || claimed == Some(anchor_id) {
            return Err(QueueMoveRefused::Boundary.into());
        }
        if self.queue_edit_held(thread_id, id) || self.queue_edit_held(thread_id, anchor_id) {
            return Err(QueueMoveRefused::Editing.into());
        }
        self.emit(thread_id, None, EventPayload::MessageQueueMoved { message_id: id, anchor_id })?;
        Ok(())
    }

    /// Merge one queued follow-up into the one directly before it. The
    /// merge resolves against the queue as it stands under the command
    /// gate, re-validating the whole queue before applying: a vanished row,
    /// rows that stopped being adjacent in this order, the dispatch
    /// boundary (the head the queue worker has claimed), a relayed source,
    /// or dispatch settings that differ refuse with a typed problem so the
    /// client re-reads the queue instead of folding the wrong rows. The
    /// merged message keeps the first row's id, position, and dispatch
    /// settings, and stays editable before it sends.
    pub fn merge_queued(&self, thread_id: ThreadId, id: MessageId, into_id: MessageId) -> Result<()> {
        let _command = self.inner.commands.lock().map_err(|_| anyhow!("command lock poisoned"))?;
        let queued = self.inner.store.queue_list(Some(thread_id))?;
        let position = |wanted: MessageId| queued.iter().position(|item| item.id == wanted);
        let (Some(into_at), Some(at)) = (position(into_id), position(id)) else {
            return Err(QueueMergeRefused::Gone.into());
        };
        if at != into_at + 1 {
            return Err(QueueMergeRefused::Stale.into());
        }
        let claimed = self.inner.queue_claims.lock().map_err(|_| anyhow!("queue claim lock poisoned"))?.get(&thread_id).copied();
        if claimed == Some(id) || claimed == Some(into_id) {
            return Err(QueueMergeRefused::Boundary.into());
        }
        if self.queue_edit_held(thread_id, id) || self.queue_edit_held(thread_id, into_id) {
            return Err(QueueMergeRefused::Editing.into());
        }
        let (into, item) = (&queued[into_at], &queued[at]);
        // A merge never unpauses a paused follow-up or pauses an
        // unpaused one: rows that disagree refuse, and the person
        // resumes (or pauses) first. Rows that agree keep that state.
        if into.paused != item.paused || !mergeable_source(&into.message) || !mergeable_source(&item.message) {
            return Err(QueueMergeRefused::Incompatible.into());
        }
        // Dispatch settings recorded when each row queued; a row queued
        // before they were recorded falls back to the thread's current ones,
        // the same fallback dispatch itself uses.
        let thread = self.inner.store.thread_get(thread_id)?.ok_or_else(|| anyhow!("thread not found"))?;
        let target_of = |message_id: MessageId| -> Result<SessionTarget> {
            match self.inner.store.meta_get(&format!("queue_target:{message_id}"))? {
                Some(saved) => Ok(serde_json::from_str(&saved)?),
                None => Ok(self.thread_target(thread_id)?.target),
            }
        };
        let permission_of = |message_id: MessageId| -> Result<PermissionMode> {
            match self.inner.store.meta_get(&format!("queue_permission:{message_id}"))? {
                Some(saved) => Ok(serde_json::from_str(&saved)?),
                None => Ok(thread.permission_mode),
            }
        };
        if target_of(into_id)? != target_of(id)? || permission_of(into_id)? != permission_of(id)? {
            return Err(QueueMergeRefused::Incompatible.into());
        }
        let message = methods::QueuedMessage {
            id: into_id,
            thread_id,
            message: UserMessage { parts: merged_parts(&into.message, &item.message) },
            paused: into.paused,
        };
        self.emit(thread_id, None, EventPayload::MessageQueueMerged { message, merged_id: id })?;
        Ok(())
    }

    /// Whether a live edit lock holds this queued row.
    fn queue_edit_held(&self, thread_id: ThreadId, id: MessageId) -> bool {
        self.inner
            .queue_edit_locks
            .lock()
            .map(|mut locks| locks.get_mut(&(thread_id, id)).is_some_and(|state| state.held(Instant::now())))
            .unwrap_or(false)
    }

    /// Take or renew `holder`'s edit lock on a queued follow-up, returning
    /// the queue version for the confirmed receipt. Several devices may
    /// hold the same row; dispatch resumes only when the last one releases
    /// (or its lease lapses). A row already claimed for dispatch refuses,
    /// so an editor never opens on a message that is already sending.
    pub fn lock_queued_edit(&self, holder: &str, thread_id: ThreadId, id: MessageId, session_id: Uuid) -> Result<String> {
        let _command = self.inner.commands.lock().map_err(|_| anyhow!("command lock poisoned"))?;
        if !self.inner.store.queue_list(Some(thread_id))?.iter().any(|item| item.id == id) {
            return Err(anyhow!("This follow-up has already started or was removed. Send a new message instead."));
        }
        let claimed = self.inner.queue_claims.lock().map_err(|_| anyhow!("queue claim lock poisoned"))?.get(&thread_id).copied();
        if claimed == Some(id) {
            return Err(anyhow!("The next follow-up is already sending; refresh the queue and try again"));
        }
        let now = Instant::now();
        let mut locks = self.inner.queue_edit_locks.lock().map_err(|_| anyhow!("queue edit lock poisoned"))?;
        let state = locks
            .entry((thread_id, id))
            .or_insert_with(|| QueueEditState { queue_version: Uuid::now_v7().to_string(), holders: Vec::new() });
        state.prune(now);
        if state.holders.iter().any(|held| held.session_id == session_id && held.holder != holder) {
            return Err(anyhow!("That edit session belongs to another device"));
        }
        match state.holders.iter_mut().find(|held| held.session_id == session_id && held.holder == holder) {
            Some(held) => held.expires_at = now + QUEUE_EDIT_LOCK_LEASE,
            None => state.holders.push(QueueEditHolder { holder: holder.to_string(), session_id, expires_at: now + QUEUE_EDIT_LOCK_LEASE }),
        }
        Ok(state.queue_version.clone())
    }

    /// Release one edit session's lock. Only an exact match of holder,
    /// thread, message, session, and queue version releases anything; a
    /// stale receipt (another device, an older queue incarnation, a queue
    /// that moved to another machine) changes nothing and answers false.
    /// Releasing the last holder wakes the queue worker at once.
    pub fn unlock_queued_edit(&self, holder: &str, thread_id: ThreadId, id: MessageId, session_id: Uuid, queue_version: &str) -> bool {
        let released = self
            .inner
            .queue_edit_locks
            .lock()
            .map(|mut locks| {
                let Some(state) = locks.get_mut(&(thread_id, id)) else { return false };
                if state.queue_version != queue_version {
                    return false;
                }
                state.prune(Instant::now());
                let before = state.holders.len();
                state.holders.retain(|held| !(held.holder == holder && held.session_id == session_id));
                state.holders.len() != before
            })
            .unwrap_or(false);
        if released && !self.queue_edit_held(thread_id, id) {
            self.inner.queue_wakeup.notify_one();
        }
        released
    }

    /// Claim a thread's next dispatchable follow-up: under the command
    /// gate, so a reorder and a claim can never interleave. Paused rows
    /// are skipped, so later unpaused follow-ups send in their relative
    /// order around them. Returns the claimed id, or `None` when the
    /// snapshot's candidate is no longer next (the queue changed; the
    /// next worker pass takes the new head).
    fn claim_queue_head(&self, thread_id: ThreadId, candidate: MessageId) -> Result<Option<MessageId>> {
        let _command = self.inner.commands.lock().map_err(|_| anyhow!("command lock poisoned"))?;
        let head = self.inner.store.queue_list(Some(thread_id))?.into_iter().find(|item| !item.paused).map(|item| item.id);
        if head != Some(candidate) {
            return Ok(None);
        }
        // An edit in progress holds the head: the message must not send
        // half-edited, and everything behind it keeps its order.
        if self.queue_edit_held(thread_id, candidate) {
            return Ok(None);
        }
        self.inner.queue_claims.lock().map_err(|_| anyhow!("queue claim lock poisoned"))?.insert(thread_id, candidate);
        Ok(Some(candidate))
    }

    fn release_queue_claim(&self, thread_id: ThreadId, id: MessageId) {
        if let Ok(mut claims) = self.inner.queue_claims.lock()
            && claims.get(&thread_id) == Some(&id)
        {
            claims.remove(&thread_id);
        }
    }

    /// Deliver new user input within the current native turn. The turn gate also
    /// serializes retries, so a lost RPC reply does not send the prompt twice.
    /// Test shorthand for an unnamed client steer; the RPC path is `steer_named`.
    #[cfg(test)]
    pub async fn steer(&self, params: methods::QueuedMessage) -> Result<methods::ThreadsSendResult> {
        self.steer_named(methods::ThreadsSteerParams {
            id: params.id,
            thread_id: params.thread_id,
            message: params.message,
            expected_turn_id: None,
        })
        .await
    }

    /// `steer` for a client call, which may name the turn it intends to join
    /// (`expected_turn_id`): a named steer is refused before it is recorded
    /// when that turn is no longer running, so the client can queue the
    /// message in its own order instead of it jumping ahead as a follow-up.
    pub async fn steer_named(&self, params: methods::ThreadsSteerParams) -> Result<methods::ThreadsSendResult> {
        // A steer is new input: during a drain it is refused retryably while
        // the turn it would steer finishes (#305).
        self.inner.drain.refuse_if_closed()?;
        self.ensure_attachments_here(&params.message)?;
        self.inner.browser.user_spoke(params.thread_id);
        let expected_turn_id = params.expected_turn_id;
        self.steer_from(params.queued_message(), SteerSource::Client, expected_turn_id).await
    }

    /// The refusal a named steer gets when `expected` is not the turn running
    /// now, checked against the live session's turn. `None` when it is.
    async fn named_turn_refusal(&self, thread_id: ThreadId, expected: TurnId) -> Option<SteerTurnEnded> {
        let refused = Some(SteerTurnEnded { expected_turn_id: expected });
        let Some(live) = self.inner.sessions.lock().await.get(&thread_id).cloned() else {
            return refused;
        };
        let turn = live.turn.lock().await;
        match turn.as_ref().filter(|turn| !turn.completed && turn.internal.is_none()) {
            Some(active) if active.id == expected => None,
            _ => refused,
        }
    }

    /// When a running session declines a live steer (`DriverError::SteerFallback`),
    /// deliver the message as an ordinary follow-up: start the next turn if the
    /// previous one already finished, or queue it for `drain_queues` while busy.
    async fn fallback_steer_to_followup(&self, message: methods::QueuedMessage) -> Result<methods::ThreadsSendResult> {
        match self.send_with_id(message.thread_id, message.id, message.message.clone(), false, true, None).await {
            Ok((turn_id, message_id, Admission::Queued)) => {
                Ok(methods::ThreadsSendResult { turn_id, message_id, queued: true, pal_consultation_ids: Vec::new() })
            }
            Ok((turn_id, message_id, _)) => {
                Ok(methods::ThreadsSendResult { turn_id, message_id, queued: false, pal_consultation_ids: Vec::new() })
            }
            Err(error) if error.downcast_ref::<ThreadBusy>().is_some() => {
                self.enqueue(message.clone())?;
                Ok(methods::ThreadsSendResult {
                    turn_id: Uuid::nil(),
                    message_id: message.id,
                    queued: true,
                    pal_consultation_ids: Vec::new(),
                })
            }
            Err(error) => Err(error),
        }
    }

    pub(super) async fn steer_from(
        &self,
        mut params: methods::QueuedMessage,
        source: SteerSource,
        expected_turn_id: Option<TurnId>,
    ) -> Result<methods::ThreadsSendResult> {
        self.ensure_not_subagent(params.thread_id)?;
        self.ensure_not_inbound(params.thread_id)?;
        anyhow::ensure!(!self.is_rotating(params.thread_id), rotation::ROTATING_STEER_ERROR);
        self.resolve_attachments(&mut params.message);
        let receipt = || -> Result<Option<methods::ThreadsSendResult>> {
            if let Some((thread, turn_id, message)) =
                self.inner.store.steering_receipt(params.id)?.or(self.inner.store.turn_started_receipt(params.thread_id, params.id)?)
            {
                if thread != params.thread_id
                    || serde_json::to_value(message)? != serde_json::to_value(self.stored_shape(&params.message)?)?
                {
                    return Err(anyhow!("Message id already belongs to another request."));
                }
                return Ok(Some(methods::ThreadsSendResult {
                    turn_id,
                    message_id: params.id,
                    queued: false,
                    pal_consultation_ids: Vec::new(),
                }));
            }
            if let Some(waiting) = self.inner.store.queue_receipt(params.id)? {
                if waiting.thread_id != params.thread_id
                    || serde_json::to_value(&waiting.message)? != serde_json::to_value(self.stored_shape(&params.message)?)?
                {
                    return Err(anyhow!("Message id already belongs to another request."));
                }
                if source != SteerSource::Queue && self.inner.store.queue_is_pending(params.id)? {
                    return Ok(Some(methods::ThreadsSendResult {
                        turn_id: Uuid::nil(),
                        message_id: params.id,
                        queued: true,
                        pal_consultation_ids: Vec::new(),
                    }));
                }
                if let Some((thread, turn_id, _)) = self.inner.store.turn_started_receipt(params.thread_id, params.id)?
                    && thread == params.thread_id
                {
                    return Ok(Some(methods::ThreadsSendResult {
                        turn_id,
                        message_id: params.id,
                        queued: false,
                        pal_consultation_ids: Vec::new(),
                    }));
                }
            }
            Ok(None)
        };
        if let Some(result) = receipt()? {
            return Ok(result);
        }
        // A named steer is checked before anything is recorded for it, so a
        // refusal leaves the message free to queue under the same id. The
        // delivery checks under the steer gate below re-check it, since the
        // turn can end while this call waits.
        if let Some(expected) = expected_turn_id
            && let Some(refusal) = self.named_turn_refusal(params.thread_id, expected).await
        {
            return Err(refusal.into());
        }
        let thread = self.inner.store.thread_get(params.thread_id)?.ok_or_else(|| anyhow!("Thread not found."))?;
        let target = {
            let _command = self.inner.commands.lock().map_err(|_| anyhow!("command lock poisoned"))?;
            let saved = self.inner.store.meta_get(&format!("steer_request:{}", params.id))?;
            if let Some(saved) = saved {
                let original: methods::ThreadsSteerParams = serde_json::from_str(&saved)?;
                let request = methods::ThreadsSteerParams {
                    id: params.id,
                    thread_id: params.thread_id,
                    message: params.message.clone(),
                    expected_turn_id,
                };
                anyhow::ensure!(
                    serde_json::to_value(&original)? == serde_json::to_value(&request)?,
                    "Message id already belongs to another steering request."
                );
                serde_json::from_str(
                    &self
                        .inner
                        .store
                        .meta_get(&format!("steer_target:{}", params.id))?
                        .ok_or_else(|| anyhow!("The admitted steering target is missing. Send a new message."))?,
                )?
            } else {
                let target = self.thread_target(thread.id)?.target;
                if self.target_differs(&thread, &target)? {
                    // A named steer joins the turn it named or not at all:
                    // restarting that turn on the new target is not joining
                    // it, so it is refused and the client queues it in order.
                    if let Some(expected) = expected_turn_id {
                        return Err(SteerTurnEnded { expected_turn_id: expected }.into());
                    }
                    // Restarting the turn on the new target is the user's call;
                    // Koko's own deliveries wait for that turn in the queue.
                    anyhow::ensure!(
                        source == SteerSource::Client,
                        "This thread switches model or account on its next turn, so the message waits for that turn."
                    );
                    let mode = self.pending_permission_for(&thread, &target.provider)?.unwrap_or(thread.permission_mode);
                    let mut receiving = thread.clone();
                    receiving.provider_session_id = self.compatible_native_session(&thread, &target.provider)?;
                    receiving.provider = target.provider.clone();
                    self.validate_permission_recorded(&thread, &receiving, mode)?;
                    self.inner.store.meta_set_many(&[
                        (
                            &format!("steer_request:{}", params.id),
                            &serde_json::to_string(&methods::ThreadsSteerParams {
                                id: params.id,
                                thread_id: params.thread_id,
                                message: params.message.clone(),
                                expected_turn_id,
                            })?,
                        ),
                        (&format!("steer_target:{}", params.id), &serde_json::to_string(&target)?),
                        (&format!("steer_permission:{}", params.id), &serde_json::to_string(&mode)?),
                    ])?;
                }
                target
            }
        };
        // A steer writes to the account at once, so a withdrawn target
        // refuses it here (#720); the turn itself is being interrupted.
        if let Some(reason) = self.revoked_reason(&target.provider) {
            return Err(anyhow!(reason));
        }
        // Images for a text-only model stop before the turn is interrupted
        // or anything is delivered; the message stays where it was.
        if let Some(refusal) = self.image_refusal(thread.project_id, &target, &params.message).await {
            return Err(refusal.into());
        }
        if let Some(refusal) = self.audio_refusal(thread.project_id, &target, &params.message).await {
            return Err(refusal.into());
        }
        if self.target_differs(&thread, &target)? {
            if matches!(thread.status, ThreadStatus::Running | ThreadStatus::AwaitingApproval) {
                tracing::info!(
                    thread_id = %thread.id,
                    from = ?(&thread.provider, &thread.model, &thread.effort),
                    to = ?(&target.provider, &target.model, &target.effort),
                    "steering message restarts the turn on its new target"
                );
                // Only this thread's turn restarts; what it delegated keeps running.
                self.interrupt_turn(thread.id, "a steering message switches model or account").await?;
            }
            for _ in 0..100 {
                if self
                    .inner
                    .store
                    .thread_get(thread.id)?
                    .is_some_and(|t| !matches!(t.status, ThreadStatus::Running | ThreadStatus::AwaitingApproval))
                {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
            return self
                .send_client_message(methods::ThreadsSendParams {
                    thread_id: thread.id,
                    message: params.message,
                    message_id: Some(params.id),
                    interaction_mode: None,
                    pal_mentions: Vec::new(),
                    reply_to_consultation_id: None,
                })
                .await;
        }
        if !matches!(thread.status, ThreadStatus::Running | ThreadStatus::AwaitingApproval) {
            if let Some(expected) = expected_turn_id {
                return Err(SteerTurnEnded { expected_turn_id: expected }.into());
            }
            return Err(anyhow!("This turn has ended. Send your message to start the next turn."));
        }
        let live = match self.inner.sessions.lock().await.get(&params.thread_id).cloned() {
            Some(live) => live,
            None => {
                if let Some(expected) = expected_turn_id {
                    return Err(SteerTurnEnded { expected_turn_id: expected }.into());
                }
                return Err(anyhow!("The agent is still starting. Try steering again in a moment, or queue this message."));
            }
        };
        let _steer_gate = live.steers.gate.lock().await;
        if !live.session.steer_may_pend() {
            let mut turn = live.turn.lock().await;
            if let Some(result) = receipt()? {
                return Ok(result);
            }
            // A handoff turn is Koko's own, and a refresh that began meanwhile
            // (checked again under the turn lock) refuses steering.
            let active = turn.as_ref().filter(|turn| !turn.completed && turn.internal.is_none());
            let Some(active) = active.filter(|active| expected_turn_id.is_none_or(|expected| active.id == expected)) else {
                if let Some(expected) = expected_turn_id {
                    return Err(SteerTurnEnded { expected_turn_id: expected }.into());
                }
                return Err(anyhow!("This turn has ended. Send your message to start the next turn."));
            };
            anyhow::ensure!(!self.is_rotating(params.thread_id), rotation::ROTATING_STEER_ERROR);
            anyhow::ensure!(
                source != SteerSource::Queue || !self.turn_is_stopping(&live, params.thread_id, active.id, active.response_id)?,
                "The turn is stopping, so the message stays queued."
            );
            live.touch();
            let active_id = active.id;
            let provider_message = self.provider_message_for(&thread, &params.message, &live).await;
            let pal_context = self.pending_pal_context_for_primary(thread.id).unwrap_or_else(|error| {
                tracing::warn!(thread_id = %thread.id, %error, "could not read Pal consultation context");
                None
            });
            let provider_message = match &pal_context {
                Some((context, _)) => lead::with_brief_update(&provider_message, context),
                None => provider_message,
            };
            // The turn waits for its login to refresh (`expired_login.rs`): real input arriving now is
            // held and sent in place of the synthetic continuation, never into the expired login.
            if let Some(wait) = turn.as_mut().and_then(|turn| turn.login_recovery.as_mut()) {
                // Held input is requeued under its id, which a queued row has used already.
                anyhow::ensure!(source != SteerSource::Queue, "The turn is waiting for a sign in, so the message stays queued.");
                wait.user_messages.push((params.id, params.message.clone(), provider_message));
                self.emit(
                    params.thread_id,
                    Some(active_id),
                    EventPayload::MessageSteered { message_id: params.id, message: params.message },
                )?;
                if let Some((_, max_seq)) = pal_context {
                    self.mark_pal_context_seen_by_primary(thread.id, max_seq);
                }
                return Ok(methods::ThreadsSendResult {
                    turn_id: active_id,
                    message_id: params.id,
                    queued: false,
                    pal_consultation_ids: Vec::new(),
                });
            }
            let steer_id = params.id.to_string();
            let steer = live.session.steer(&steer_id, &provider_message);
            // Stop needs the turn lock held here, so the queue's own steer is bounded.
            let answer = if source == SteerSource::Queue {
                tokio::time::timeout(QUEUE_STEER_TIMEOUT, steer).await.map_err(|_| SteerTimedOut)?
            } else {
                steer.await
            };
            match answer {
                Ok(()) => {
                    if let Some((_, max_seq)) = pal_context {
                        self.mark_pal_context_seen_by_primary(thread.id, max_seq);
                    }
                    self.emit(
                        params.thread_id,
                        Some(active_id),
                        EventPayload::MessageSteered { message_id: params.id, message: params.message },
                    )?;
                    return Ok(methods::ThreadsSendResult {
                        turn_id: active_id,
                        message_id: params.id,
                        queued: false,
                        pal_consultation_ids: Vec::new(),
                    });
                }
                Err(koko_drivers::DriverError::SteerFallback) if source == SteerSource::Client => {
                    drop(turn);
                    // A named steer the provider will not take into its turn
                    // is refused, never delivered as a follow-up ahead of
                    // the client's queued order.
                    if let Some(expected) = expected_turn_id {
                        return Err(SteerTurnEnded { expected_turn_id: expected }.into());
                    }
                    return self.fallback_steer_to_followup(params).await;
                }
                Err(error) => return Err(error.into()),
            }
        }
        if let Some(result) = receipt()? {
            return Ok(result);
        }
        if let Some(result) = self.pending_steer_receipt(&live, &params)? {
            return Ok(result);
        }
        let active_id = {
            let turn = live.turn.lock().await;
            // A handoff turn is Koko's own, and a refresh that began meanwhile
            // (checked again under the turn lock) refuses steering.
            let active = turn.as_ref().filter(|turn| !turn.completed && turn.internal.is_none());
            let Some(active) = active.filter(|active| expected_turn_id.is_none_or(|expected| active.id == expected)) else {
                if let Some(expected) = expected_turn_id {
                    return Err(SteerTurnEnded { expected_turn_id: expected }.into());
                }
                return Err(anyhow!("This turn has ended. Send your message to start the next turn."));
            };
            anyhow::ensure!(!self.is_rotating(params.thread_id), rotation::ROTATING_STEER_ERROR);
            live.touch();
            active.id
        };
        let provider_message = self.provider_message_for(&thread, &params.message, &live).await;
        let pal_context = self.pending_pal_context_for_primary(thread.id).unwrap_or_else(|error| {
            tracing::warn!(thread_id = %thread.id, %error, "could not read Pal consultation context");
            None
        });
        let provider_message = match &pal_context {
            Some((context, _)) => lead::with_brief_update(&provider_message, context),
            None => provider_message,
        };
        // Delivery re-checks a named steer before handing it to the provider:
        // the turn may have ended (and another begun) while the provider
        // message was being built, and nothing is recorded yet.
        if let Some(expected) = expected_turn_id
            && let Some(refusal) = self.named_turn_refusal(params.thread_id, expected).await
        {
            return Err(refusal.into());
        }
        let steer_id = params.id.to_string();
        let seq = live.steers.next_seq.fetch_add(1, Ordering::Relaxed);
        live.steers.pending.lock().unwrap_or_else(|poison| poison.into_inner()).insert(
            params.id,
            PendingSteer {
                seq,
                turn_id: active_id,
                message: params.clone(),
                emit_message_steered: true,
                state: PendingSteerState::Submitting,
            },
        );
        let delivered_result =
            methods::ThreadsSendResult { turn_id: active_id, message_id: params.id, queued: false, pal_consultation_ids: Vec::new() };
        match live.session.steer(&steer_id, &provider_message).await {
            Ok(()) => {
                if let Some((_, max_seq)) = pal_context {
                    self.mark_pal_context_seen_by_primary(thread.id, max_seq);
                }
                if live.session.take_pending_steer(&steer_id) {
                    let mut pending = live.steers.pending.lock().unwrap_or_else(|poison| poison.into_inner());
                    match pending.get_mut(&params.id).map(|entry| entry.state) {
                        Some(PendingSteerState::AlreadyHandled(outcome)) => {
                            pending.remove(&params.id);
                            let queued = outcome == koko_drivers::SteerOutcome::RevertToFollowup;
                            Ok(methods::ThreadsSendResult {
                                turn_id: if queued { Uuid::nil() } else { active_id },
                                message_id: params.id,
                                queued,
                                pal_consultation_ids: Vec::new(),
                            })
                        }
                        Some(PendingSteerState::Submitting | PendingSteerState::Pending) => {
                            if let Some(entry) = pending.get_mut(&params.id) {
                                entry.state = PendingSteerState::Pending;
                            }
                            Ok(delivered_result)
                        }
                        Some(PendingSteerState::Drained { turn_fails }) => {
                            // The provider stopped before it could settle this steer;
                            // only a settlement it already reported counts as delivered.
                            let entry = pending.remove(&params.id).expect("entry checked above");
                            drop(pending);
                            let delivered = live.session.take_settled_steer(&steer_id) == Some(koko_drivers::SteerOutcome::Delivered);
                            if self.finish_drained_steer(params.thread_id, entry, delivered, turn_fails)? {
                                Ok(delivered_result)
                            } else {
                                self.drained_steer_result(&params, receipt)
                            }
                        }
                        None => {
                            drop(pending);
                            self.drained_steer_result(&params, receipt)
                        }
                    }
                } else {
                    let removed = live.steers.pending.lock().unwrap_or_else(|poison| poison.into_inner()).remove(&params.id);
                    match removed.as_ref().map(|entry| entry.state) {
                        Some(PendingSteerState::Submitting | PendingSteerState::Pending) => {
                            self.emit(
                                params.thread_id,
                                Some(active_id),
                                EventPayload::MessageSteered { message_id: params.id, message: params.message },
                            )?;
                            Ok(delivered_result)
                        }
                        Some(PendingSteerState::Drained { turn_fails }) => {
                            // The host confirmed delivery just before it stopped.
                            self.finish_drained_steer(params.thread_id, removed.expect("entry checked above"), true, turn_fails)?;
                            Ok(delivered_result)
                        }
                        Some(PendingSteerState::AlreadyHandled(outcome)) => {
                            let queued = outcome == koko_drivers::SteerOutcome::RevertToFollowup;
                            Ok(methods::ThreadsSendResult {
                                turn_id: if queued { Uuid::nil() } else { active_id },
                                message_id: params.id,
                                queued,
                                pal_consultation_ids: Vec::new(),
                            })
                        }
                        None => self.drained_steer_result(&params, receipt),
                    }
                }
            }
            Err(koko_drivers::DriverError::SteerFallback) if source == SteerSource::Client => {
                let removed = live.steers.pending.lock().unwrap_or_else(|poison| poison.into_inner()).remove(&params.id);
                if removed.is_none()
                    && let Some(result) = receipt()?
                {
                    return Ok(result);
                }
                // As above: a named steer is refused for the client to
                // requeue in order, unless a settlement already recorded it
                // (a revert appends it behind the queue, which is in order).
                if let Some(expected) = expected_turn_id {
                    if let Some(result) = receipt()? {
                        return Ok(result);
                    }
                    return Err(SteerTurnEnded { expected_turn_id: expected }.into());
                }
                self.fallback_steer_to_followup(params).await
            }
            Err(error) => {
                let removed = live.steers.pending.lock().unwrap_or_else(|poison| poison.into_inner()).remove(&params.id);
                if let Some(entry) = removed {
                    if let PendingSteerState::Drained { turn_fails } = entry.state {
                        // The exit drain left this steer to its result: the provider
                        // never took it, so it waits in the queue instead.
                        self.finish_drained_steer(params.thread_id, entry, false, turn_fails)?;
                        return self.drained_steer_result(&params, receipt);
                    }
                } else if let Some(result) = receipt()? {
                    return Ok(result);
                }
                Err(error.into())
            }
        }
    }

    /// Settles a steer the exit drain left to its `steer()` result
    /// (`PendingSteerState::Drained`): records it as steered when the provider
    /// took it, otherwise queues it once. Returns whether it was delivered.
    fn finish_drained_steer(&self, thread_id: ThreadId, entry: PendingSteer, delivered: bool, turn_fails: bool) -> Result<bool> {
        if delivered {
            if entry.emit_message_steered && self.inner.store.steering_receipt(entry.message.id)?.is_none() {
                self.emit(
                    thread_id,
                    Some(entry.turn_id),
                    EventPayload::MessageSteered { message_id: entry.message.id, message: entry.message.message },
                )?;
            }
            return Ok(true);
        }
        self.queue_unconfirmed_steers(thread_id, Some(entry.turn_id), vec![(entry.turn_id, entry.message)], turn_fails);
        Ok(false)
    }

    fn drained_steer_result(
        &self,
        params: &methods::QueuedMessage,
        receipt: impl FnOnce() -> Result<Option<methods::ThreadsSendResult>>,
    ) -> Result<methods::ThreadsSendResult> {
        if let Some(result) = receipt()? {
            return Ok(result);
        }
        Err(anyhow!(
            "{} stopped before it confirmed your message. Send it again if you still need it.",
            self.provider_name(params.thread_id).unwrap_or("The agent")
        ))
    }

    fn pending_steer_receipt(&self, live: &LiveSession, params: &methods::QueuedMessage) -> Result<Option<methods::ThreadsSendResult>> {
        let pending = live.steers.pending.lock().unwrap_or_else(|poison| poison.into_inner());
        let Some(entry) = pending.get(&params.id) else {
            return Ok(None);
        };
        if entry.message.thread_id != params.thread_id
            || serde_json::to_value(self.stored_shape(&entry.message.message)?)?
                != serde_json::to_value(self.stored_shape(&params.message)?)?
        {
            return Err(anyhow!("Message id already belongs to another request."));
        }
        Ok(Some(methods::ThreadsSendResult {
            turn_id: entry.turn_id,
            message_id: params.id,
            queued: false,
            pal_consultation_ids: Vec::new(),
        }))
    }

    fn settle_pending_steer(
        &self,
        thread_id: ThreadId,
        live: &Arc<LiveSession>,
        steer_id: &str,
        outcome: koko_drivers::SteerOutcome,
    ) -> Result<()> {
        let Ok(message_id) = Uuid::parse_str(steer_id) else {
            return Ok(());
        };
        let entry = {
            let mut pending = live.steers.pending.lock().unwrap_or_else(|poison| poison.into_inner());
            let Some(existing) = pending.get_mut(&message_id) else {
                return Ok(());
            };
            match existing.state {
                PendingSteerState::Pending => {
                    pending.remove(&message_id).map(|entry| (entry.turn_id, entry.message, entry.emit_message_steered))
                }
                PendingSteerState::Submitting | PendingSteerState::Drained { .. } => {
                    existing.state = PendingSteerState::AlreadyHandled(outcome);
                    Some((existing.turn_id, existing.message.clone(), existing.emit_message_steered))
                }
                PendingSteerState::AlreadyHandled(_) => None,
            }
        };
        let Some((turn_id, queued, emit_message_steered)) = entry else {
            return Ok(());
        };
        match outcome {
            koko_drivers::SteerOutcome::Delivered => {
                if emit_message_steered && self.inner.store.steering_receipt(queued.id)?.is_none() {
                    self.emit(thread_id, Some(turn_id), EventPayload::MessageSteered { message_id: queued.id, message: queued.message })?;
                }
            }
            koko_drivers::SteerOutcome::RevertToFollowup => {
                if self.inner.store.steering_receipt(queued.id)?.is_none()
                    && self.inner.store.queue_receipt(queued.id)?.is_none()
                    && self.inner.store.turn_started_receipt(thread_id, queued.id)?.is_none()
                {
                    self.messaging_steer_reverted(thread_id, turn_id, queued.id);
                    self.schedule_steer_reverted(queued.id);
                    if let Err(error) = self.enqueue(queued) {
                        tracing::warn!(%thread_id, %error, "reverted pending steer could not be queued as a follow-up");
                        self.emit_steer_queue_failed_notice(thread_id, Some(turn_id), 1);
                    }
                }
            }
        }
        Ok(())
    }

    /// The turn settled badly (failed, stopped, or the provider exited) with a
    /// steer still unanswered. A steer that already returned pending and
    /// never settled is queued here, unless the driver saw it delivered. A steer
    /// whose `steer()` call is still in flight is left to that call's result
    /// (`PendingSteerState::Drained`), so it is never both delivered and queued.
    /// `turn_fails` says the turn ends Failed. Either way the queue pauses
    /// once the turn settles (`queue_hold.rs`) until the person resumes it,
    /// sends manually, or empties it; the wording below says which.
    fn drain_pending_steers(
        &self,
        thread_id: ThreadId,
        live: &Arc<LiveSession>,
        turn_id: Option<TurnId>,
        turn_fails: bool,
        only_turn: Option<TurnId>,
    ) -> Result<()> {
        let mut drained: Vec<PendingSteer> = Vec::new();
        {
            let mut pending = live.steers.pending.lock().unwrap_or_else(|poison| poison.into_inner());
            // A settled turn cancels only its own unanswered steers: a stale
            // failure must never cancel a newer turn's delivery (#197).
            let unsettled: Vec<MessageId> = pending
                .iter()
                .filter(|(_, entry)| entry.state == PendingSteerState::Pending && only_turn.is_none_or(|turn| entry.turn_id == turn))
                .map(|(id, _)| *id)
                .collect();
            for id in unsettled {
                drained.extend(pending.remove(&id));
            }
            for entry in pending.values_mut() {
                if entry.state == PendingSteerState::Submitting && only_turn.is_none_or(|turn| entry.turn_id == turn) {
                    entry.state = PendingSteerState::Drained { turn_fails };
                }
            }
        }
        drained.sort_by_key(|entry| entry.seq);
        let mut unconfirmed = Vec::new();
        for entry in drained {
            if live.session.take_settled_steer(&entry.message.id.to_string()) == Some(koko_drivers::SteerOutcome::Delivered) {
                // Settled before the provider stopped; its event is still buffered.
                if let Err(error) = self.finish_drained_steer(thread_id, entry, true, turn_fails) {
                    tracing::warn!(%thread_id, %error, "failed to record a delivered steer after provider exit");
                }
            } else {
                unconfirmed.push((entry.turn_id, entry.message));
            }
        }
        self.queue_unconfirmed_steers(thread_id, turn_id, unconfirmed, turn_fails);
        Ok(())
    }

    /// Queues steers the provider never confirmed, each at most once, with one notice.
    fn queue_unconfirmed_steers(
        &self,
        thread_id: ThreadId,
        notice_turn: Option<TurnId>,
        messages: Vec<(TurnId, methods::QueuedMessage)>,
        _turn_fails: bool,
    ) {
        let mut queued_count = 0usize;
        let mut failed_count = 0usize;
        for (steered_turn, message) in messages {
            let handled = (|| -> Result<bool> {
                Ok(self.inner.store.steering_receipt(message.id)?.is_some()
                    || self.inner.store.queue_receipt(message.id)?.is_some()
                    || self.inner.store.turn_started_receipt(thread_id, message.id)?.is_some())
            })();
            match handled {
                Ok(true) => continue,
                Ok(false) => {}
                Err(error) => {
                    tracing::warn!(%thread_id, %error, "could not check an unconfirmed steer after provider exit");
                    failed_count += 1;
                    continue;
                }
            }
            self.messaging_steer_reverted(thread_id, steered_turn, message.id);
            self.schedule_steer_reverted(message.id);
            match self.enqueue(message) {
                Ok(()) => queued_count += 1,
                Err(error) => {
                    tracing::warn!(%thread_id, %error, "pending steer could not be queued after provider exit");
                    failed_count += 1;
                }
            }
        }
        if queued_count > 0 {
            let provider = self.provider_name(thread_id).unwrap_or("The agent");
            // The queue pauses once this turn settles (`queue_hold.rs`), so
            // the notice names the resume, not a send that will not happen.
            let text = if queued_count == 1 {
                format!("{provider} stopped before it confirmed your message. It's queued and paused; resume it when you're ready.")
            } else {
                format!("{provider} stopped before it confirmed your messages. They're queued and paused; resume them when you're ready.")
            };
            if let Err(error) = self.emit(
                thread_id,
                notice_turn,
                EventPayload::ProviderNotice { level: NoticeLevel::Warning, text, data: None, problem: None },
            ) {
                tracing::warn!(%thread_id, %error, "failed to emit notice for queued pending steers after exit");
            }
        }
        if failed_count > 0 {
            self.emit_steer_queue_failed_notice(thread_id, notice_turn, failed_count);
        }
    }

    fn emit_steer_queue_failed_notice(&self, thread_id: ThreadId, turn_id: Option<TurnId>, count: usize) {
        let text = if count == 1 {
            "Your message wasn't sent because it couldn't be queued for the next turn. Send it again if you still need it."
        } else {
            "Your messages weren't sent because they couldn't be queued for the next turn. Send them again if you still need them."
        };
        if let Err(error) = self.emit(
            thread_id,
            turn_id,
            EventPayload::ProviderNotice { level: NoticeLevel::Warning, text: text.into(), data: None, problem: None },
        ) {
            tracing::warn!(%thread_id, %error, "failed to emit notice for unqueued steer");
        }
    }

    /// One daemon-owned worker consumes accepted follow-ups, independently of clients.
    /// A stopped, failed, or usage-limited turn pauses its queue (`queue_hold.rs`)
    /// until the user resumes it, sends manually, or empties it.
    ///
    /// Returns whether a follow-up is still waiting on a busy thread, so the
    /// worker knows to check back soon.
    ///
    /// Background work never holds the queue. A dev server, monitor or native
    /// subagent can outlive the turn that started it by hours; once that turn
    /// has ended, a follow-up starts the next turn exactly as a direct send
    /// would, and the tasks keep running on the same session.
    fn drop_undeliverable_queued(&self, thread_id: ThreadId, message_id: MessageId, reason: &str) -> Result<()> {
        let _command = self.inner.commands.lock().map_err(|_| anyhow!("command lock poisoned"))?;
        if !self.inner.store.queue_list(Some(thread_id))?.iter().any(|item| item.id == message_id) {
            return Ok(());
        }
        self.emit(thread_id, None, EventPayload::MessageRemoved { message_id })?;
        self.schedule_queued_removed(thread_id, message_id);
        if !self.messaging_queue_failed(thread_id, message_id) {
            let _ = self.emit(
                thread_id,
                None,
                EventPayload::ProviderNotice {
                    level: NoticeLevel::Warning,
                    text: format!("Could not send queued message: {reason}"),
                    data: None,
                    problem: None,
                },
            );
        }
        tracing::warn!(%thread_id, %message_id, %reason, "dropped undeliverable queued message");
        Ok(())
    }

    /// The agent a queued follow-up was aimed at when it was queued, which
    /// may differ from the thread's current agent. Rows queued before the
    /// target was recorded fall back to the thread's agent.
    fn queued_target_kind(&self, message_id: MessageId, thread: &Thread) -> ProviderKind {
        self.inner
            .store
            .meta_get(&format!("queue_target:{message_id}"))
            .ok()
            .flatten()
            .and_then(|saved| serde_json::from_str::<SessionTarget>(&saved).ok())
            .map_or(thread.provider.kind, |target| target.provider.kind)
    }

    pub async fn drain_queues(&self) -> Result<bool> {
        // During a drain queued follow-ups hold in place (#305): they are a
        // blocker category, and deferral or the restart resumes them intact.
        if self.inner.drain.is_draining() {
            return Ok(!self.inner.store.queue_list(None)?.is_empty());
        }
        let mut waiting = false;
        // One hold reading per thread per pass (`queue_hold.rs`): a paused
        // queue does not poll; resume, a manual send, or emptying wakes us.
        let mut holds: HashMap<ThreadId, queue_hold::QueueHoldState> = HashMap::new();
        for queued in self.inner.store.queue_list(None)? {
            // A paused follow-up is skipped, never dropped and never
            // polled: later unpaused rows dispatch around it, and
            // resuming it wakes this worker. It does not count as
            // waiting, so an all-paused queue does not spin the worker.
            if queued.paused {
                continue;
            }
            // A row of this thread is being handed to the running turn; nothing
            // else moves until that settles.
            if self.queue_joining(queued.thread_id).is_some() {
                waiting = true;
                continue;
            }
            let Some(mut thread) = self.inner.store.thread_get(queued.thread_id)? else { continue };
            if thread.status == ThreadStatus::Archived {
                continue;
            }
            if let Some(reason) = undeliverable_reason(&thread) {
                if let Err(error) = self.drop_undeliverable_queued(thread.id, queued.id, &reason) {
                    tracing::warn!(thread_id = %thread.id, message_id = %queued.id, %error, "could not drop undeliverable queued message");
                }
                continue;
            }
            if self.is_rotating(thread.id) {
                waiting = true;
                continue;
            }
            // Held like a paused row, so nothing polls: choosing the model wakes this worker.
            if self.ensure_pal_model(thread.id).is_err() {
                continue;
            }
            if matches!(thread.status, ThreadStatus::Idle | ThreadStatus::Failed) {
                let state = match holds.get(&thread.id) {
                    Some(state) => state.clone(),
                    None => {
                        let state = self.queue_hold_state(&thread)?;
                        holds.insert(thread.id, state.clone());
                        state
                    }
                };
                match state {
                    // Paused after a stopped, failed, or limited turn: the
                    // person resumes, sends manually, or empties the queue.
                    queue_hold::QueueHoldState::Held(_) => continue,
                    // Acknowledged: a failed thread returns to Idle so its
                    // queue can dispatch (resume already did this; emptying
                    // then queueing again lands here).
                    queue_hold::QueueHoldState::Acknowledged if thread.status == ThreadStatus::Failed => {
                        thread.status = ThreadStatus::Idle;
                        thread = self.update_thread(thread)?;
                    }
                    queue_hold::QueueHoldState::Acknowledged => {}
                    // A failed thread with no settlement to acknowledge
                    // keeps its queue, as before.
                    queue_hold::QueueHoldState::None if thread.status == ThreadStatus::Failed => continue,
                    queue_hold::QueueHoldState::None => {}
                }
            }
            if thread.status != ThreadStatus::Idle {
                waiting |= matches!(thread.status, ThreadStatus::Running | ThreadStatus::AwaitingApproval);
                if let Err(error) = self.pal_join_queued(&thread, queued) {
                    tracing::warn!(thread_id = %thread.id, %error, "a Pal's queued message could not join the running turn");
                }
                continue;
            }
            // A harness update holds its gate's write side; the queued send
            // stays queued until the agent it was aimed at (its queued
            // target, which may differ from the thread's current agent)
            // finishes updating. The gate wakes this worker when it ends;
            // the short timer is only a safety net.
            if self.harness_updating(self.queued_target_kind(queued.id, &thread)) {
                waiting = true;
                continue;
            }
            // Claim the head before the pre-send work: while the claim stands,
            // a reorder crossing this row refuses instead of silently losing
            // to the send already under way. A candidate that is no longer
            // the head was reordered away; the next pass takes the new head.
            let Some(claimed) = self.claim_queue_head(thread.id, queued.id)? else {
                waiting = true;
                continue;
            };
            self.schedule_before_queued_send(thread.id, claimed).await;
            if let Err(error) = self.send_with_id(thread.id, claimed, queued.message, true, false, None).await {
                // Held at the head because its model cannot see its images,
                // or because its target died since the pick (#496): keep
                // checking back so a model switch, a reconnect, or a settings
                // declaration releases it without a resend.
                if error.downcast_ref::<image_capability::ImageInputRefused>().is_some()
                    || error.downcast_ref::<audio_capability::AudioInputRefused>().is_some()
                    || error.downcast_ref::<accounts::TargetUnavailable>().is_some()
                {
                    waiting = true;
                } else {
                    tracing::debug!(%error, "queue changed before dispatch");
                }
            }
            self.release_queue_claim(thread.id, claimed);
        }
        Ok(waiting)
    }

    /// Bring up the session, snapshot the tree and hand the message to the agent.
    /// Failures mark the thread failed and are surfaced as `TurnFailed`.
    /// Whether this thread's delegation was cancelled, so a turn still
    /// starting must not deliver its message.
    fn delegation_cancelled(&self, thread_id: ThreadId) -> bool {
        self.inner
            .store
            .thread_get(thread_id)
            .ok()
            .flatten()
            .and_then(|thread| thread.delegation)
            .is_some_and(|info| info.status == DelegationStatus::Cancelled)
    }

    async fn start_turn(
        &self,
        thread: Thread,
        turn_id: TurnId,
        message_id: MessageId,
        message: UserMessage,
        recover_oversized: bool,
        starting: resend::ResendGuard,
    ) -> Result<()> {
        // A compact request is not an ordinary message: it works on the
        // session that holds the history, oversized or not.
        let thread =
            if recover_oversized && !is_compact_message(&message) { self.recover_oversized_history(thread, turn_id).await } else { thread };
        let entry = starting.entry().clone();
        self.start_turn_with(thread, turn_id, message_id, message, std::time::Instant::now(), Some(entry)).await
    }

    /// [`Self::start_turn`], for a turn sent again on a new session when `resend` is set: the turn is only sent
    /// if nothing (a Stop) ended it while the session started (`resend.rs`).
    async fn start_turn_with(
        &self,
        thread: Thread,
        turn_id: TurnId,
        message_id: MessageId,
        message: UserMessage,
        startup_started: std::time::Instant,
        resend: Option<Arc<resend::ResendEntry>>,
    ) -> Result<()> {
        let resend = resend.filter(|entry| entry.turn_id() == turn_id);
        if resend.is_none() {
            // A turn still waiting for its new session is not this thread's turn any more.
            self.supersede_resend(thread.id, turn_id);
        }
        let resend_ended = || resend.as_ref().is_some_and(|entry| !entry.is_pending());
        // Labs: a compacted copy prepared in the background takes over here, before the session starts.
        let thread = self.switch_to_background_copy(thread, turn_id, &message).await;
        // A native session whose transcript is gone can't be resumed: start fresh with the conversation so far.
        let thread = self.check_native_transcript(thread, turn_id).await;
        self.prepare_for_mentioned_tools(&thread, &message).await;
        let startup_guard = SessionStartupGuard::new(self.clone(), thread.id, turn_id);
        let (live, session_reused, prewarm_outcome) = match self.ensure_session_reporting(&thread, Some(turn_id)).await {
            Ok(live) => live,
            Err(error) => {
                // A resent turn that Stop already ended has nothing left to fail.
                if let Some(entry) = &resend
                    && !entry.claim(resend::ResendOutcome::Ended)
                {
                    return Ok(());
                }
                // The whole chain: "start claude: program not found", not just the outermost context.
                let (text, problem) = (crate::problem::detail(&error), crate::problem::turn_problem(thread.provider.kind, &error));
                self.emit(
                    thread.id,
                    Some(turn_id),
                    EventPayload::TurnFailed { error: text.clone(), problem, usage: None, cost_usd: None },
                )?;
                let thread_id = thread.id;
                let mut failed = thread;
                // Cancelled while starting: the cancellation stands.
                failed.status = if self.delegation_cancelled(thread_id) { ThreadStatus::Idle } else { ThreadStatus::Failed };
                self.update_thread(failed)?;
                self.delegation_turn_finished(thread_id, turn_id, delegation::TurnOutcome::Failed(text));
                return Err(error);
            }
        };
        // Stop came while the new session started: the turn already ended, nothing is sent.
        if resend_ended() {
            // A cancelled agent's started session is still interrupted, so it
            // does not sit live under a cancelled delegation.
            if self.delegation_cancelled(thread.id)
                && let Err(error) = self.interrupt_with_grace(thread.id, Duration::from_secs(5)).await
            {
                tracing::debug!(thread_id = %thread.id, %error, "could not interrupt an agent cancelled while starting");
            }
            return Ok(());
        }
        live.touch();
        {
            let mut breaker = live.compaction_breaker.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            breaker.note_model(thread.model.as_deref());
            // A resent turn is the same user message, not a new one. A
            // compaction request does not re-arm a tripped breaker either:
            // only an ordinary new message does (#1048).
            if resend.is_none() && !is_compact_message(&message) {
                breaker.note_user_message();
            }
        }
        if self.inner.store.thread_get(thread.id)?.is_some_and(|current| current.status == ThreadStatus::Archived) {
            // Remove only this exact session: a replacement a racing start
            // installed must not be evicted. Register the barrier under the
            // sessions lock and close in the background, so a close that
            // never finishes cannot hang this send.
            let barrier = {
                let mut sessions = self.inner.sessions.lock().await;
                let barrier = self.begin_release(thread.id);
                if sessions.get(&thread.id).is_some_and(|current| Arc::ptr_eq(current, &live)) {
                    sessions.remove(&thread.id);
                }
                live.mark_released();
                self.revoke_native_session(&live);
                barrier
            };
            live.turn_ready.notify_one();
            self.spawn_released_close(thread.id, vec![live], barrier, "session archived during startup did not close cleanly", None);
            return Err(anyhow!("thread was archived during session startup"));
        }
        tracing::info!(
            target: "koko::turn_startup",
            thread_id = %thread.id,
            turn_id = %turn_id,
            provider = %thread.provider.kind,
            session_reused,
            prewarm = prewarm_outcome.label(),
            prewarm_age_ms = prewarm_outcome.age_ms(),
            prewarm_miss_reason = prewarm_outcome.miss_reason(),
            phase = "session_ready",
            elapsed_ms = startup_started.elapsed().as_millis() as u64,
        );
        {
            let mut turn = live.turn.lock().await;
            if resend_ended() {
                return Ok(());
            }
            live.continuation.lock().await.take();
            *live.steers.starting.lock().unwrap_or_else(|poison| poison.into_inner()) = Some(turn_id);
            *turn = Some(ActiveTurn {
                response_id: Uuid::now_v7(),
                id: turn_id,
                started: std::time::Instant::now(),
                startup_started,
                provider: thread.provider.kind,
                session_reused,
                first_event_observed: false,
                messages: HashMap::new(),
                active_messages: HashMap::new(),
                terminal_message_id: None,
                completed: false,
                pending_completion: None,
                internal: None,
                rotation_seed: None,
                login_recovery: None,
                login_recovery_attempted: false,
                network_edge_attempts: 0,
                tool_loop: Default::default(),
                progress_watch: turn_watchdog::ProgressWatch::new(turn_watchdog::limit_now(
                    thread.provider.kind,
                    self.inner.settings.get().acp_idle_limit,
                )),
            });
        }
        live.turn_ready.notify_one();
        *live.last_turn_id.lock().await = Some(turn_id);
        // Stop ended the resent turn while it took its place: there is nothing to snapshot or send.
        if resend_ended() {
            Self::leave_resent_turn(turn_id, &live).await;
            return Ok(());
        }
        // A delegated agent cancelled while its provider was starting: the
        // stop interrupted a session that did not exist yet, so end this
        // turn here instead of delivering the brief under a cancelled
        // delegation and leaving it running.
        if self.delegation_cancelled(thread.id) {
            if let Err(error) = self.interrupt_with_grace(thread.id, Duration::from_secs(5)).await {
                tracing::debug!(thread_id = %thread.id, %error, "could not interrupt an agent cancelled while starting");
            }
            return Ok(());
        }
        let checkpoint_started = std::time::Instant::now();
        self.checkpoint(&thread, turn_id, "before").await;
        if !group_git::is_group(&thread) {
            self.record_upstream(&thread, turn_id).await;
        }
        tracing::info!(
            target: "koko::turn_startup",
            thread_id = %thread.id,
            turn_id = %turn_id,
            provider = %thread.provider.kind,
            session_reused,
            prewarm = prewarm_outcome.label(),
            prewarm_age_ms = prewarm_outcome.age_ms(),
            prewarm_miss_reason = prewarm_outcome.miss_reason(),
            phase = "checkpoint_ready",
            phase_ms = checkpoint_started.elapsed().as_millis() as u64,
            elapsed_ms = startup_started.elapsed().as_millis() as u64,
        );

        let mut workspace_transition = None;
        // The pre-delivery snapshot a successful send may mark checked for
        // checkout notices, set only when the check ran and found none
        // pending. A notice appended while the provider starts sits above
        // this sequence, so marking it can never skip that notice.
        let mut workspace_checked_through = None;
        // Cancelled during the checkpoint: nothing is delivered.
        if self.delegation_cancelled(thread.id) {
            if let Err(error) = self.interrupt_with_grace(thread.id, Duration::from_secs(5)).await {
                tracing::debug!(thread_id = %thread.id, %error, "could not interrupt an agent cancelled while starting");
            }
            return Ok(());
        }
        let delivery = if is_compact_message(&message) {
            if !self.commit_resent_turn(turn_id, &live, resend.as_ref()).await {
                return Ok(());
            }
            // Permission is re-checked immediately before the request is
            // written (#720): a revocation during startup stops it here.
            if let Some(reason) = self.turn_revoked(&thread, turn_id) {
                Err(koko_drivers::DriverError::Other(anyhow!(reason)))
            } else {
                live.session.set_acp_idle_limit(self.inner.settings.get().acp_idle_limit);
                let compacted = live.session.compact().await;
                if compacted.is_ok() {
                    self.identity_forget(thread.id);
                }
                compacted
            }
        } else {
            match self.portable_message(&thread, &message).and_then(|portable| self.workspace_transition_message(&thread, &portable)) {
                Ok((workspace_message, transition)) => {
                    workspace_transition = transition;
                    if transition.is_none() {
                        workspace_checked_through = Some(thread.last_seq);
                    }
                    // A brief the user changed since this Coordinator's session began
                    // rides in front of the next message, in the provider's copy only.
                    let brief_update = self.lead_brief_update(&thread, &live).await.unwrap_or_else(|error| {
                        tracing::warn!(thread_id = %thread.id, %error, "could not check the project brief for changes");
                        None
                    });
                    // The same goes for a change to the Coordinator's settings.
                    let settings_update = self.lead_settings_update(&thread, &live).await.unwrap_or_else(|error| {
                        tracing::warn!(thread_id = %thread.id, %error, "could not check the Coordinator settings for changes");
                        None
                    });
                    // Code that changed since the Coordinator last looked, also provider-only.
                    let change_report = self.lead_change_report(&thread).await.unwrap_or_else(|error| {
                        tracing::warn!(thread_id = %thread.id, %error, "could not check the project's git for changes");
                        None
                    });
                    // A setup kickoff is a row for clients; the provider gets the script.
                    let kickoff = self.setup_provider_message(&thread, &workspace_message).unwrap_or_else(|error| {
                        tracing::warn!(thread_id = %thread.id, %error, "could not prepare the setup kickoff");
                        None
                    });
                    // A handoff the user corrected after the fresh session already read it.
                    let handoff_correction = self.handoff_correction(&thread).unwrap_or_else(|error| {
                        tracing::warn!(thread_id = %thread.id, %error, "could not check the handoff for corrections");
                        None
                    });
                    // The first message after a context refresh starts with the handoff
                    // and the facts Koko carried, in the provider's copy only.
                    let seed = self.rotation_seed(thread.id).unwrap_or_else(|error| {
                        tracing::warn!(thread_id = %thread.id, %error, "could not read the context refresh seed");
                        None
                    });
                    // The model and effort line this session has not been
                    // told yet rides in front, provider copy only.
                    let identity_update = self.identity_update(&thread, &live);
                    let provider_message = self.provider_message_for(&thread, kickoff.as_ref().unwrap_or(&workspace_message), &live).await;
                    // Plan/Debug steering (#111) rides in front of the
                    // provider's copy only; the transcript keeps the
                    // person's own words, and `turn_started` records the mode.
                    let provider_message = match self.turn_interaction_mode(turn_id, &thread).instruction() {
                        Some(instruction) => lead::with_brief_update(&provider_message, instruction),
                        None => provider_message,
                    };
                    // The thread's persistent goal (#114) rides in front of
                    // every turn while active, for every harness, read fresh
                    // from the store so compaction, a harness switch and a
                    // restart all keep it. Provider copy only: the
                    // transcript keeps the person's own words, and a paused
                    // goal is withheld until resumed.
                    let goal_instruction = self.thread_goal_instruction(thread.id).unwrap_or_else(|error| {
                        tracing::warn!(thread_id = %thread.id, %error, "could not read the thread goal");
                        None
                    });
                    let provider_message = match &goal_instruction {
                        Some(instruction) => lead::with_brief_update(&provider_message, instruction),
                        None => provider_message,
                    };
                    // Replies from Pals the user consulted in this regular thread
                    // since the primary agent's last turn ride once in front of
                    // the provider copy as attributed conversation context.
                    let pal_context = self.pending_pal_context_for_primary(thread.id).unwrap_or_else(|error| {
                        tracing::warn!(thread_id = %thread.id, %error, "could not read Pal consultation context");
                        None
                    });
                    let provider_message = match &pal_context {
                        Some((context, _)) => lead::with_brief_update(&provider_message, context),
                        None => provider_message,
                    };
                    let updates: Vec<&str> = [
                        identity_update.as_deref(),
                        brief_update.as_ref().map(|(_, text)| text.as_str()),
                        settings_update.as_ref().map(|(_, text)| text.as_str()),
                        // The rotation marked the seed's heads seen, so this holds only
                        // what changed after the refresh: it rides along with the seed.
                        change_report.as_ref().map(|report| report.text.as_str()),
                        handoff_correction.as_ref().map(|(_, text)| text.as_str()),
                    ]
                    .into_iter()
                    .flatten()
                    .collect();
                    let provider_message = if updates.is_empty() {
                        provider_message
                    } else {
                        lead::with_brief_update(&provider_message, &updates.join("\n\n"))
                    };
                    let provider_message = match &seed {
                        Some(seed) => lead::with_brief_update(&provider_message, &seed.text),
                        None => provider_message,
                    };
                    // After a switch to a compacted copy: the exchanges the copy's summary lacks.
                    let provider_message = match self.background_tail(thread.id, turn_id) {
                        Some(tail) => lead::with_brief_update(&provider_message, &tail),
                        None => provider_message,
                    };
                    if let Some(seed) = &seed
                        && let Some(turn) = live.turn.lock().await.as_mut().filter(|turn| turn.id == turn_id)
                    {
                        turn.rotation_seed = Some(seed.clone());
                    }
                    if !self.commit_resent_turn(turn_id, &live, resend.as_ref()).await {
                        return Ok(());
                    }
                    // Permission is re-checked immediately before the
                    // request is written (#720): a revocation during
                    // startup, or one already restored, stops it here and
                    // no further request goes to that account.
                    let sent = if self.delegation_cancelled(thread.id) {
                        // Cancelled during the pre-delivery work: the brief
                        // is not written to the provider.
                        Err(koko_drivers::DriverError::Other(anyhow!("the agent was cancelled while starting")))
                    } else if let Some(reason) = self.turn_revoked(&thread, turn_id) {
                        Err(koko_drivers::DriverError::Other(anyhow!(reason)))
                    } else {
                        // The idle bound in force as this turn is sent; a later change is the next turn's.
                        live.session.set_acp_idle_limit(self.inner.settings.get().acp_idle_limit);
                        // A harness with a native plan mode runs a Plan turn in
                        // it; other turns restore the mode Koko selected, and a
                        // native plan selected independently is preserved.
                        if let Err(error) = live.session.set_interaction_mode(self.turn_interaction_mode(turn_id, &thread)).await {
                            tracing::warn!(thread_id = %thread.id, %error, "could not select the provider session's native mode for this turn");
                        }
                        live.session.send_message(&message_id.to_string(), &provider_message).await
                    };
                    if sent.is_ok() {
                        *live.steers.starting.lock().unwrap_or_else(|poison| poison.into_inner()) = None;
                        // Follow-ups that waited for it can join now.
                        self.inner.queue_wakeup.notify_one();
                        if let Some(line) = &identity_update {
                            self.identity_seen(&thread, &live, line);
                        }
                        if let Some((revision, _)) = brief_update {
                            self.lead_brief_seen(&live, revision).await;
                        }
                        if let Some((settings, _)) = settings_update {
                            self.lead_settings_seen(&live, settings).await;
                        }
                        if let Some(report) = change_report {
                            self.lead_change_seen(&thread, report).await;
                        }
                        if let Some((seq, _)) = handoff_correction
                            && let Err(error) = self.handoff_correction_seen(thread.id, seq)
                        {
                            tracing::warn!(thread_id = %thread.id, %error, "could not record the handoff correction");
                        }
                        if let Some((_, max_seq)) = pal_context {
                            self.mark_pal_context_seen_by_primary(thread.id, max_seq);
                        }
                    }
                    sent
                }
                Err(error) => {
                    // A resent turn that Stop already ended has nothing left to fail.
                    if let Some(entry) = &resend
                        && !entry.claim(resend::ResendOutcome::Ended)
                    {
                        Self::leave_resent_turn(turn_id, &live).await;
                        return Ok(());
                    }
                    Err(koko_drivers::DriverError::Other(error))
                }
            }
        };
        if let Some(entry) = &resend
            && self.resend_delivered(thread.id, entry, delivery.is_ok())
        {
            // Stop came while the message was on its way: there is a turn to
            // interrupt now. Scoped to this turn's response, so a turn that
            // already settled and a newer one that started are left alone.
            let response_id = live.turn.lock().await.as_ref().filter(|turn| turn.id == turn_id).map(|turn| turn.response_id);
            if let Some(response_id) = response_id {
                let (this, thread_id) = (self.clone(), thread.id);
                tokio::spawn(async move {
                    if let Err(error) = this.interrupt_response_with_grace(thread_id, Duration::from_secs(5), Some(response_id)).await {
                        tracing::debug!(%thread_id, %error, "the delivered turn had nothing left to stop");
                    }
                });
            }
        }
        if let Err(e) = delivery {
            if live.stop_cleanup.load(Ordering::Relaxed) {
                // Stop closed the process while the message was on its way and already ended the turn.
                return Ok(());
            }
            if self.delegation_cancelled(thread.id) {
                // Cancelled while starting: the cancellation stands, not a
                // start failure, and the turn ends interrupted.
                if let Err(error) = self.interrupt_with_grace(thread.id, Duration::from_secs(5)).await {
                    tracing::debug!(thread_id = %thread.id, %error, "could not interrupt an agent cancelled while starting");
                }
                return Ok(());
            }
            let (text, problem) = crate::problem::driver_failure(thread.provider.kind, &e);
            *live.turn.lock().await = None;
            // The message could not even be delivered on a broken model
            // catalog: retire that process so a manual retry rebuilds.
            if model_catalog::is_catalog_failure(thread.provider.kind, &text, problem.as_ref()) {
                self.retire_catalog_broken(thread.id, &live).await;
            }
            self.emit(thread.id, Some(turn_id), EventPayload::TurnFailed { error: text.clone(), problem, usage: None, cost_usd: None })?;
            let thread_id = thread.id;
            let mut t = thread;
            t.status = ThreadStatus::Failed;
            self.update_thread(t)?;
            if let Err(error) = self.drain_pending_steers(thread_id, &live, Some(turn_id), true, Some(turn_id)) {
                tracing::warn!(%thread_id, %error, "failed to drain pending steers after delivery failed");
            }
            self.delegation_turn_finished(thread_id, turn_id, delegation::TurnOutcome::Failed(text));
            return Err(e.into());
        }
        startup_guard.complete(live.provider_ready.load(Ordering::Acquire));
        if !is_compact_message(&message) {
            self.inner
                .store
                .meta_set_many(&[(&format!("handoff:{}", thread.id), ""), (&format!("handoff_attachments:{}", thread.id), "")])?;
            // The rejected-tool note rode that handoff only; it is gone now.
            self.inner.store.meta_set(&oversized::rejected_tool_key(thread.id), "")?;
            self.switch_context_delivered(thread.id)?;
            if let Some(sequence) = workspace_transition {
                self.workspace_transition_delivered(thread.id, sequence)?;
            } else if let Some(through) = workspace_checked_through {
                self.mark_workspace_transition_checked(thread.id, through)?;
            }
        }
        tracing::info!(
            target: "koko::turn_startup",
            thread_id = %thread.id,
            turn_id = %turn_id,
            provider = %thread.provider.kind,
            session_reused,
            prewarm = prewarm_outcome.label(),
            prewarm_age_ms = prewarm_outcome.age_ms(),
            prewarm_miss_reason = prewarm_outcome.miss_reason(),
            phase = "prompt_sent",
            elapsed_ms = startup_started.elapsed().as_millis() as u64,
        );
        Ok(())
    }

    /// A resent turn is about to reach its new session: claim it (`resend.rs`). `false` when Stop ended it
    /// meanwhile; the turn then gives up its place in the session and nothing is sent.
    async fn commit_resent_turn(&self, turn_id: TurnId, live: &Arc<LiveSession>, resend: Option<&Arc<resend::ResendEntry>>) -> bool {
        let Some(entry) = resend else { return true };
        if self.resend_commit(entry) {
            return true;
        }
        Self::leave_resent_turn(turn_id, live).await;
        false
    }

    /// A resent turn that Stop ended gives up its place in the new session.
    async fn leave_resent_turn(turn_id: TurnId, live: &Arc<LiveSession>) {
        let mut turn = live.turn.lock().await;
        if turn.as_ref().is_some_and(|turn| turn.id == turn_id) {
            *turn = None;
        }
    }

    /// Whether a stop sent from a view of the thread that held events up to `seen_through` was meant for
    /// a round a session clear has since ended (#869): the thread's newest clear came after everything the
    /// sender saw. A stop sent with no view (`None`) is never stale. A thread cleared before this was
    /// recorded has no record and reads as never cleared, which keeps today's behavior.
    pub fn stop_is_stale(&self, thread_id: ThreadId, seen_through: Option<koko_protocol::EventSeq>) -> Result<bool> {
        let Some(seen) = seen_through else { return Ok(false) };
        let cleared = self
            .inner
            .store
            .meta_get(&format!("{LAST_CLEAR_PREFIX}{thread_id}"))?
            .and_then(|value| value.parse::<koko_protocol::EventSeq>().ok())
            .unwrap_or(0);
        Ok(cleared > seen)
    }

    /// A client Stop (`threads.interrupt`): refuse a stale one (see `stop_is_stale`), else stop the
    /// thread. The thread's admission gate is held across the check and the stop, the same gate a
    /// clear and a send take, so no clear and no new round can land between the check and the
    /// interrupt and be stopped by a stop meant for the round before them. Returns false when the
    /// stop was refused as stale and nothing was stopped.
    pub async fn stop_thread_if_current(
        &self,
        thread_id: ThreadId,
        seen_through: Option<koko_protocol::EventSeq>,
        cause: &str,
    ) -> Result<bool> {
        let admission = self.session_admission(thread_id).await;
        let _admission = admission.lock().await;
        if self.stop_is_stale(thread_id, seen_through)? {
            return Ok(false);
        }
        self.stop_thread(thread_id, cause).await?;
        Ok(true)
    }

    /// Stop a thread's turn and everything it delegated (user Stop, Lineage Stop).
    /// `cause` names who asked, for `daemon.log`.
    pub async fn stop_thread(&self, thread_id: ThreadId, cause: &str) -> Result<()> {
        tracing::info!(%thread_id, cause, "stopping the thread and its delegated agents");
        // A thread waiting for a limit to reset has nothing running: Stop ends the wait.
        // A delegated child in that wait still settles here, with its held
        // quota classification, so its source gets the receipt exactly
        // once instead of waiting on a child that will never resume.
        if self.cancel_account_wait(thread_id, "Stopped waiting for the limit to reset.")?
            && self
                .inner
                .store
                .thread_get(thread_id)?
                .is_some_and(|thread| !matches!(thread.status, ThreadStatus::Running | ThreadStatus::AwaitingApproval))
        {
            let _stopping = self.delegation_flag_stopping(thread_id);
            self.delegation_mark_cancelled(thread_id, true)?;
            self.delegation_stop_descendants(thread_id).await;
            return Ok(());
        }
        // Interrupting a subagent thread stops that subagent, not its parent.
        if self.inner.store.thread_get(thread_id)?.is_some_and(|thread| thread.subagent.is_some()) {
            self.stop_runtime_task(thread_id, "").await?;
            return Ok(());
        }
        // A record thread has no agent to interrupt: stopping it closes its open turn at once,
        // exactly once, with its cards declined.
        if self.inner.store.thread_get(thread_id)?.is_some_and(|thread| thread.inbound.is_some()) {
            self.inbound_stop(thread_id).await;
            return Ok(());
        }
        self.pal_record_stop(thread_id);
        // The thread is flagged (it cannot delegate any more) and interrupted
        // first, and the cascade over what it delegated runs alongside; a
        // delegated child stopped directly (Lineage Stop) is cancelled and its
        // parent told.
        self.delegation_stop(thread_id, true).await
    }

    /// The compaction breaker tripped (#1048): surface the actionable error
    /// on the turn and, when a turn is still running, end it instead of
    /// letting the harness compact again. The interrupt runs beside the
    /// event pump, which holds the turn lock while handling the notice.
    fn compaction_breaker_tripped(&self, thread_id: ThreadId, turn_id: Option<TurnId>, error: String, interrupt: bool) -> Result<()> {
        tracing::warn!(%thread_id, "repeated compactions did not shrink the context; ending the turn");
        self.emit(thread_id, turn_id, EventPayload::ProviderNotice { level: NoticeLevel::Error, text: error, data: None, problem: None })?;
        if interrupt {
            let this = self.clone();
            tokio::spawn(async move {
                if let Err(error) = this.interrupt_turn(thread_id, "compaction is not shrinking the context").await {
                    tracing::debug!(%thread_id, %error, "the compaction-breaker turn had nothing left to stop");
                }
            });
        }
        Ok(())
    }

    /// Interrupt only this thread's own turn, for a switch of model, account or
    /// permissions. Its delegated agents keep running.
    pub(super) async fn interrupt_turn(&self, thread_id: ThreadId, cause: &str) -> Result<()> {
        tracing::info!(%thread_id, cause, "interrupting the thread's turn");
        self.interrupt_with_grace(thread_id, Duration::from_secs(5)).await
    }

    async fn interrupt_with_grace(&self, thread_id: ThreadId, grace: Duration) -> Result<()> {
        self.interrupt_response_with_grace(thread_id, grace, None).await
    }

    /// Interrupt, but only the response named by `expected`: a guard that
    /// decided to stop a turn (the tool-loop guard) must never land on the
    /// next user turn if the looping one settled on its own meanwhile.
    /// Boxed because the tool-loop guard spawns this from inside the event
    /// pump, and a forced interrupt settles through that same pump: the
    /// unboxed futures would form a cycle.
    fn interrupt_response_with_grace<'a>(
        &'a self,
        thread_id: ThreadId,
        grace: Duration,
        expected: Option<Uuid>,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<()>> + Send + 'a>> {
        Box::pin(self.interrupt_response_inner(thread_id, grace, expected))
    }

    async fn interrupt_response_inner(&self, thread_id: ThreadId, grace: Duration, expected: Option<Uuid>) -> Result<()> {
        // A record thread's inert session never finishes interrupting on its own: close its turn
        // directly instead of waiting out the grace and force-closing it.
        if self.inner.store.thread_get(thread_id)?.is_some_and(|thread| thread.inbound.is_some()) {
            self.inbound_stop(thread_id).await;
            return Ok(());
        }
        // A turn moving to a new session (`resend.rs`) ends here, whether or not the new session is up yet.
        // A response-scoped interrupt skips these: they belong to a turn that
        // already settled, not to the response it named. A starting turn that
        // already holds its place in a live session is interrupted normally
        // instead, with a retry on delivery if this interrupt is lost.
        if expected.is_none() {
            let registered = match self.inner.resends.get(thread_id) {
                Some(entry) if entry.reason() == resend::ResendReason::Starting && entry.is_pending() => {
                    let live = self.inner.sessions.lock().await.get(&thread_id).cloned();
                    match live {
                        Some(live) if live.turn.lock().await.as_ref().is_some_and(|turn| turn.id == entry.turn_id()) => {
                            entry.request_stop();
                            true
                        }
                        _ => false,
                    }
                }
                _ => false,
            };
            if !registered && self.stop_resend(thread_id) {
                return Ok(());
            }
        }
        // A turn waiting for its login to refresh (`expired_login.rs`) ends here too, settling the
        // failed attempt's retained usage and cost.
        if expected.is_none() && self.stop_login_recovery(thread_id).await {
            return Ok(());
        }
        let Some(live) = self.inner.sessions.lock().await.get(&thread_id).cloned() else {
            // The session is already gone (closed or killed elsewhere) but a
            // request it raised still counts as needing attention. Nobody can
            // answer it without a session, so Stop releases it at once and
            // the thread rests idle instead of waiting forever.
            if self.release_pending_requests(thread_id, "turn ended").await? > 0 {
                if let Some(mut thread) = self.inner.store.thread_get(thread_id)?
                    && thread.status == ThreadStatus::AwaitingApproval
                {
                    thread.status = ThreadStatus::Idle;
                    self.update_thread(thread)?;
                }
                return Ok(());
            }
            return Err(anyhow!("thread has no live session"));
        };
        let response_id = {
            let turn = live.turn.lock().await;
            let response_id = turn.as_ref().map(|turn| turn.response_id);
            if expected.is_some() && response_id != expected {
                return Ok(());
            }
            *live.steers.interrupted.lock().unwrap_or_else(|poison| poison.into_inner()) = response_id;
            response_id
        };
        // A failed turn registers its resend while it holds `live.turn`: one that did while Stop waited for
        // the lock has no turn left here, and ends through the resend instead.
        if response_id.is_none() && self.stop_resend(thread_id) {
            return Ok(());
        }
        live.touch();
        let this = self.clone();
        // The RPC connection may disappear while stopping. Cleanup still owns
        // the deadline, including a provider that never acknowledges interrupt.
        tokio::spawn(async move {
            let stopped = async {
                live.session.interrupt().await?;
                loop {
                    if live.is_released()
                        || live.turn.lock().await.as_ref().map(|turn| turn.response_id) != response_id
                        || (response_id.is_none() && !live.tasks.lock().await.values().any(|task| task.status.is_active()))
                    {
                        return Ok::<_, koko_drivers::DriverError>(());
                    }
                    tokio::time::sleep(Duration::from_millis(25)).await;
                }
            };
            if !matches!(tokio::time::timeout(grace, stopped).await, Ok(Ok(()))) {
                tracing::info!(%thread_id, grace_ms = grace.as_millis() as u64, "provider did not finish interrupting in time; closing its session");
                this.force_interrupt(thread_id, &live, response_id).await?;
            }
            Ok::<_, anyhow::Error>(())
        })
        .await??;
        Ok(())
    }

    async fn force_interrupt(&self, thread_id: ThreadId, live: &Arc<LiveSession>, response_id: Option<Uuid>) -> Result<()> {
        let (done, waiting) = {
            let mut sessions = self.inner.sessions.lock().await;
            let turn = live.turn.lock().await;
            if !sessions.get(&thread_id).is_some_and(|current| Arc::ptr_eq(current, live))
                || live.is_released()
                || turn.as_ref().map(|turn| turn.response_id) != response_id
            {
                return Ok(());
            }
            let barrier = self.begin_release(thread_id);
            live.mark_released();
            live.stop_cleanup.store(true, Ordering::Relaxed);
            sessions.remove(&thread_id);
            self.revoke_native_session(live);
            barrier
        };
        let result = async {
            // close() terminates the owned process tree if graceful EOF fails.
            // Keep the resume barrier until both process and turn are settled.
            // The turn is settled even when closing or restoring tasks fails: nothing
            // else will (the pump and a failed delivery leave it to this cleanup).
            let closed = live.session.close().await;
            if let Err(error) = self.drain_pending_steers(thread_id, live, None, false, None) {
                tracing::warn!(%thread_id, %error, "failed to drain pending steers during forced interrupt");
            }
            live.continuation.lock().await.take();
            let restored = self.restore_active_runtime_tasks(thread_id, live).await;
            self.interrupt_runtime_tasks(thread_id, live, "Stopped because the provider did not finish interrupting").await;
            self.process_driver_event(
                thread_id,
                live,
                DriverEvent::TurnCompleted {
                    stop_reason: StopReason::Interrupted,
                    usage: Usage::default(),
                    cost_usd: None,
                    duration_ms: 0,
                    anchors: TurnAnchors::default(),
                    partial: false,
                },
                true,
            )
            .await?;
            self.emit(
                thread_id,
                None,
                EventPayload::ProviderNotice {
                    level: NoticeLevel::Warning,
                    text: "The agent did not finish stopping, so Koko closed its process. Send a message to resume the conversation."
                        .into(),
                    data: None,
                    problem: None,
                },
            )?;
            closed?;
            restored
        }
        .await;
        self.finish_release(thread_id, &waiting);
        drop(done);
        result
    }

    pub async fn stop_runtime_task(&self, thread_id: ThreadId, task_id: &str) -> Result<RuntimeTask> {
        let (thread_id, task_id) = self.resolve_task_control(thread_id, task_id)?;
        let task_id = task_id.as_str();
        let live = self.task_session(thread_id, task_id).await?;
        let task = live
            .tasks
            .lock()
            .await
            .get(task_id)
            .cloned()
            .ok_or_else(|| anyhow!("this task is not attached to the live provider session"))?;
        if !task.status.is_active() {
            return Err(anyhow!("this task has already finished"));
        }
        if !task.capabilities.stop {
            return Err(anyhow!("{} does not expose a targeted stop control for this task", self.provider_name(thread_id)?));
        }
        live.touch();
        live.session.stop_runtime_task(&self.native_runtime_task(&live, &task).await).await?;
        self.apply_runtime_task_update(
            thread_id,
            &live,
            DriverRuntimeTaskUpdate::status(task.id.clone(), RuntimeTaskStatus::Stopping),
            RuntimeTaskUpdateKind::Progress,
        )
        .await?
        .ok_or_else(|| anyhow!("task not found"))
    }

    pub async fn background_runtime_task(&self, thread_id: ThreadId, task_id: &str) -> Result<RuntimeTask> {
        let (thread_id, task_id) = self.resolve_task_control(thread_id, task_id)?;
        let task_id = task_id.as_str();
        let live = self.task_session(thread_id, task_id).await?;
        let task = live
            .tasks
            .lock()
            .await
            .get(task_id)
            .cloned()
            .ok_or_else(|| anyhow!("this task is not attached to the live provider session"))?;
        if !task.status.is_active() {
            return Err(anyhow!("this task has already finished"));
        }
        if !task.capabilities.background {
            return Err(anyhow!("{} cannot move this task to the background", self.provider_name(thread_id)?));
        }
        live.touch();
        live.session.background_runtime_task(&self.native_runtime_task(&live, &task).await).await?;
        self.apply_runtime_task_update(
            thread_id,
            &live,
            DriverRuntimeTaskUpdate {
                id: task.id.clone(),
                backgrounded: Some(true),
                capabilities: Some(RuntimeTaskCapabilities { stop: task.capabilities.stop, background: false }),
                ..Default::default()
            },
            RuntimeTaskUpdateKind::Progress,
        )
        .await?
        .ok_or_else(|| anyhow!("task not found"))
    }

    fn provider_name(&self, thread_id: ThreadId) -> Result<&'static str> {
        Ok(self.inner.store.thread_get(thread_id)?.ok_or_else(|| anyhow!("thread not found"))?.provider.kind.display_name())
    }

    /// Async questions are ordinary user input, not provider permission responses.
    /// Serialize submissions so two clients cannot answer the same question twice.
    pub async fn answer_questions(&self, params: methods::ThreadsAnswerParams) -> Result<()> {
        // A person answering cancels a running drain (#305): someone is here,
        // so the restart or update waits and admission resumes.
        self.inner.drain.cancel_for_interaction();
        self.ensure_not_subagent(params.thread_id)?;
        let _answer = self.inner.question_answers.lock().await;
        let events = self.inner.store.events_for_thread(params.thread_id)?;
        if let Some(previous) = events.iter().find_map(|event| match &event.payload {
            EventPayload::AsyncQuestionsAnswered { request_id, answers, .. } if request_id == &params.request_id => Some(answers),
            _ => None,
        }) {
            return if previous == &params.answers {
                Ok(())
            } else {
                Err(anyhow!("This question has already been answered. Send a new message to change your answer."))
            };
        }
        let request = koko_store::project_pending_questions(&events)
            .into_iter()
            .find(|r| r.id == params.request_id)
            .ok_or_else(|| anyhow!("Question not found. Refresh the conversation and try again."))?;
        if request.questions.len() != params.answers.len() || params.answers.iter().any(|a| a.trim().is_empty()) {
            return Err(anyhow!("Answer each question before submitting."));
        }
        let message = UserMessage::text(
            request
                .questions
                .iter()
                .zip(&params.answers)
                .map(|(question, answer)| format!("{}\nAnswer: {}", question.title, answer.trim()))
                .collect::<Vec<_>>()
                .join("\n\n"),
        );
        let thread = self.inner.store.thread_get(params.thread_id)?.ok_or_else(|| anyhow!("thread not found"))?;
        if thread.status == ThreadStatus::Archived {
            return Err(anyhow!("Unarchive this conversation before answering."));
        }
        let message_id = Uuid::now_v7();
        let turn_id = if matches!(thread.status, ThreadStatus::Running | ThreadStatus::AwaitingApproval) {
            anyhow::ensure!(!self.is_rotating(params.thread_id), rotation::ROTATING_STEER_ERROR);
            let live = self
                .inner
                .sessions
                .lock()
                .await
                .get(&params.thread_id)
                .cloned()
                .ok_or_else(|| anyhow!("The agent is starting. Submit your answer again in a moment."))?;
            let _steer_gate = live.steers.gate.lock().await;
            if !live.session.steer_may_pend() {
                let turn = live.turn.lock().await;
                // A handoff turn is Koko's own: an answer never steers into it.
                let active = turn
                    .as_ref()
                    .filter(|turn| !turn.completed && turn.internal.is_none())
                    .ok_or_else(|| anyhow!("The turn just ended. Submit your answer again to continue the conversation."))?;
                anyhow::ensure!(!self.is_rotating(params.thread_id), rotation::ROTATING_STEER_ERROR);
                live.touch();
                let active_id = active.id;
                let provider_message = self.provider_message_for(&thread, &message, &live).await;
                match live.session.steer(&message_id.to_string(), &provider_message).await {
                    Ok(()) => Some(active_id),
                    Err(koko_drivers::DriverError::SteerFallback) => {
                        drop(turn);
                        let fallback = self
                            .fallback_steer_to_followup(methods::QueuedMessage {
                                id: message_id,
                                thread_id: params.thread_id,
                                message: message.clone(),
                                paused: false,
                            })
                            .await?;
                        (!fallback.queued).then_some(fallback.turn_id)
                    }
                    Err(error) => return Err(error.into()),
                }
            } else {
                let active_id = {
                    let turn = live.turn.lock().await;
                    // A handoff turn is Koko's own: an answer never steers into it.
                    let active = turn
                        .as_ref()
                        .filter(|turn| !turn.completed && turn.internal.is_none())
                        .ok_or_else(|| anyhow!("The turn just ended. Submit your answer again to continue the conversation."))?;
                    anyhow::ensure!(!self.is_rotating(params.thread_id), rotation::ROTATING_STEER_ERROR);
                    live.touch();
                    active.id
                };
                let provider_message = self.provider_message_for(&thread, &message, &live).await;
                let steer_id = message_id.to_string();
                let queued =
                    methods::QueuedMessage { id: message_id, thread_id: params.thread_id, message: message.clone(), paused: false };
                let seq = live.steers.next_seq.fetch_add(1, Ordering::Relaxed);
                live.steers.pending.lock().unwrap_or_else(|poison| poison.into_inner()).insert(
                    message_id,
                    PendingSteer {
                        seq,
                        turn_id: active_id,
                        message: queued.clone(),
                        emit_message_steered: false,
                        state: PendingSteerState::Submitting,
                    },
                );
                let drained_answer_turn = || -> Result<Option<TurnId>> {
                    if let Some((_, turn_id, _)) = self.inner.store.turn_started_receipt(params.thread_id, message_id)? {
                        return Ok(Some(turn_id));
                    }
                    if self.inner.store.queue_receipt(message_id)?.is_some() {
                        return Ok(None);
                    }
                    Err(anyhow!(
                        "{} stopped before it confirmed your answer. Submit it again.",
                        self.provider_name(params.thread_id).unwrap_or("The agent")
                    ))
                };
                match live.session.steer(&steer_id, &provider_message).await {
                    Ok(()) => {
                        if live.session.take_pending_steer(&steer_id) {
                            let mut pending = live.steers.pending.lock().unwrap_or_else(|poison| poison.into_inner());
                            match pending.get_mut(&message_id).map(|entry| entry.state) {
                                Some(PendingSteerState::AlreadyHandled(koko_drivers::SteerOutcome::RevertToFollowup)) => {
                                    pending.remove(&message_id);
                                    None
                                }
                                Some(PendingSteerState::AlreadyHandled(koko_drivers::SteerOutcome::Delivered)) => {
                                    pending.remove(&message_id);
                                    Some(active_id)
                                }
                                Some(PendingSteerState::Submitting | PendingSteerState::Pending) => {
                                    if let Some(entry) = pending.get_mut(&message_id) {
                                        entry.state = PendingSteerState::Pending;
                                    }
                                    Some(active_id)
                                }
                                Some(PendingSteerState::Drained { turn_fails }) => {
                                    let entry = pending.remove(&message_id).expect("entry checked above");
                                    drop(pending);
                                    let delivered =
                                        live.session.take_settled_steer(&steer_id) == Some(koko_drivers::SteerOutcome::Delivered);
                                    if self.finish_drained_steer(params.thread_id, entry, delivered, turn_fails)? {
                                        Some(active_id)
                                    } else {
                                        drained_answer_turn()?
                                    }
                                }
                                None => {
                                    drop(pending);
                                    drained_answer_turn()?
                                }
                            }
                        } else {
                            let removed = live.steers.pending.lock().unwrap_or_else(|poison| poison.into_inner()).remove(&message_id);
                            match removed.map(|entry| entry.state) {
                                Some(PendingSteerState::Submitting | PendingSteerState::Pending | PendingSteerState::Drained { .. })
                                | Some(PendingSteerState::AlreadyHandled(koko_drivers::SteerOutcome::Delivered)) => Some(active_id),
                                Some(PendingSteerState::AlreadyHandled(koko_drivers::SteerOutcome::RevertToFollowup)) => None,
                                None => drained_answer_turn()?,
                            }
                        }
                    }
                    Err(koko_drivers::DriverError::SteerFallback) => {
                        let removed = live.steers.pending.lock().unwrap_or_else(|poison| poison.into_inner()).remove(&message_id);
                        if removed.is_none() && self.inner.store.queue_receipt(message_id)?.is_some() {
                            None
                        } else {
                            let fallback = self.fallback_steer_to_followup(queued).await?;
                            (!fallback.queued).then_some(fallback.turn_id)
                        }
                    }
                    Err(error) => {
                        let removed = live.steers.pending.lock().unwrap_or_else(|poison| poison.into_inner()).remove(&message_id);
                        match removed {
                            Some(entry) => {
                                let PendingSteerState::Drained { turn_fails } = entry.state else { return Err(error.into()) };
                                // The exit drain left this answer to its result: queue it once.
                                self.finish_drained_steer(params.thread_id, entry, false, turn_fails)?;
                                if self.inner.store.queue_receipt(message_id)?.is_none() {
                                    return Err(error.into());
                                }
                                None
                            }
                            None if self.inner.store.queue_receipt(message_id)?.is_some() => None,
                            None => return Err(error.into()),
                        }
                    }
                }
            }
        } else {
            // Queued during a context refresh: the answer has no turn until it starts one.
            match self.send_with_id(params.thread_id, message_id, message.clone(), false, false, None).await? {
                (_, _, Admission::Queued) => None,
                (turn_id, ..) => Some(turn_id),
            }
        };
        self.emit(
            params.thread_id,
            turn_id,
            EventPayload::AsyncQuestionsAnswered { request_id: params.request_id.clone(), answers: params.answers, message_id, message },
        )?;
        if let Some(live) = self.inner.sessions.lock().await.get(&params.thread_id).cloned()
            && let Some(turn) = live.turn.lock().await.as_mut()
        {
            turn.progress_watch.question_answered(&params.request_id);
        }
        Ok(())
    }

    pub async fn respond_approval(&self, approval_id: ApprovalId, decision: ApprovalDecision) -> Result<ApprovalOutcome> {
        self.respond_approval_as(approval_id, decision, None).await
    }

    /// The lock that serializes answers to one card. Entries no caller
    /// holds are dropped, as with `checkpoint_lock`, so the map tracks
    /// cards being answered rather than every card ever raised.
    fn approval_lock(&self, approval_id: ApprovalId) -> Arc<Mutex<()>> {
        let mut locks = self.inner.approval_locks.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        locks.retain(|id, lock| *id == approval_id || Arc::strong_count(lock) > 1);
        locks.entry(approval_id).or_default().clone()
    }

    /// Whether a settler other than an answering surface has claimed this
    /// card: a daemon card with its decision already set, or a card in
    /// neither the daemon map nor the provider-pending map (claimed by a
    /// withdrawal, a turn end, a timeout, or a daemon finish, each of
    /// which records its decision next). A card a surface can see is
    /// always in one of the two maps until a settler claims it.
    async fn approval_claimed_elsewhere(&self, live: &LiveSession, approval_id: ApprovalId) -> bool {
        {
            let approvals = live.daemon_approvals.lock().await;
            if let Some(entry) = approvals.get(&approval_id) {
                return entry.decision.borrow().is_some();
            }
        }
        !live.pending.lock().await.contains_key(&approval_id)
    }

    /// Answer a request. `answered_by` names a delegating agent answering for the user.
    /// A `koko_answers` response (normalized answers, attachments included) is turned
    /// into the harness's own response first.
    ///
    /// Answers to one card run one at a time under its lock, so concurrent
    /// surfaces settle it exactly once: the first answer that lands is the
    /// decision, and a later one changes nothing and reports
    /// [`ApprovalOutcome::AlreadySettled`] rather than an error, whatever
    /// decision it carried. An answer that fails to deliver settles
    /// nothing, and the next surface may still answer.
    pub(super) async fn respond_approval_as(
        &self,
        approval_id: ApprovalId,
        decision: ApprovalDecision,
        answered_by: Option<RequestAnswerer>,
    ) -> Result<ApprovalOutcome> {
        if answered_by.is_none() {
            // A person answering cancels a running drain (#305).
            self.inner.drain.cancel_for_interaction();
        }
        let _answering = self.approval_lock(approval_id).lock_owned().await;
        let (approval, resolved) = self.inner.store.approval_get(approval_id)?.ok_or_else(|| anyhow!("approval not found"))?;
        if resolved {
            return Ok(ApprovalOutcome::AlreadySettled);
        }
        self.check_answer_floor(&approval)?;
        let live =
            self.inner.sessions.lock().await.get(&approval.thread_id).cloned().ok_or_else(|| anyhow!("thread has no live session"))?;
        if self.approval_claimed_elsewhere(&live, approval_id).await {
            return Ok(ApprovalOutcome::AlreadySettled);
        }
        let decision = match self.native_answer(&approval, decision).and_then(|decision| {
            // A Plan read approves once, whatever a client sends: a
            // remembered grant would widen the turn (and later turns) past
            // the one call the person saw, so AllowAlways is recorded and
            // delivered as AllowOnce.
            let decision = if decision == ApprovalDecision::AllowAlways
                && approval.input.get(PLAN_READ_ONCE).and_then(serde_json::Value::as_bool) == Some(true)
            {
                ApprovalDecision::AllowOnce
            } else {
                decision
            };
            approval.validate_decision(&decision).map_err(|message| anyhow!(message))?;
            Ok(decision)
        }) {
            Ok(decision) => decision,
            Err(error) => {
                // Another settler claimed the card while this answer was
                // being read: it is already settled, not an error.
                let settled = self.inner.store.approval_get(approval_id)?.is_some_and(|(_, resolved)| resolved)
                    || self.approval_claimed_elsewhere(&live, approval_id).await;
                if settled {
                    return Ok(ApprovalOutcome::AlreadySettled);
                }
                return Err(error);
            }
        };
        // A daemon-owned card settles in the daemon: claim the recorded
        // decision and hand it to the waiting tool under the same lock the
        // daemon's own settlers claim through, so exactly one decision is
        // ever recorded or delivered.
        let daemon_settled = {
            let approvals = live.daemon_approvals.lock().await;
            match approvals.get(&approval_id) {
                Some(entry) if entry.decision.borrow().is_some() => return Ok(ApprovalOutcome::AlreadySettled),
                Some(entry) => {
                    if !self.inner.store.approval_resolve(approval_id, &decision)? {
                        return Ok(ApprovalOutcome::AlreadySettled);
                    }
                    entry.decision.send_replace(Some(decision.clone()));
                    true
                }
                None => false,
            }
        };
        if daemon_settled {
            live.touch();
            self.emit(approval.thread_id, Some(approval.turn_id), EventPayload::ApprovalResolved { approval_id, decision, answered_by })?;
            self.restore_running_after_approval(approval.thread_id, &live).await?;
            self.inbound_retire_if_idle(approval.thread_id).await;
            return Ok(ApprovalOutcome::Settled);
        }
        // Claim the card first: the flip below reads the active turn, and
        // holding `pending` across that would invert the event pump's lock
        // order (turn, then pending). A failed delivery puts it back. No
        // pending entry means another settler claimed it first.
        let Some(request_id) = live.pending.lock().await.remove(&approval_id) else {
            return Ok(ApprovalOutcome::AlreadySettled);
        };
        live.touch();
        // Approving the provider's own plan prompt inside the plan turn
        // that asked it leaves Plan before the answer is delivered, so the
        // implementation that follows in the same turn is not refused by
        // the Plan gate. A stale card, a refine or cancel, another form,
        // or an agent answering for the person flips nothing.
        let plan_flip = match self.begin_plan_approval_flip(&approval, &decision, answered_by.as_ref(), &live).await {
            Ok(flip) => flip,
            Err(error) => {
                live.pending.lock().await.insert(approval_id, request_id);
                return Err(error);
            }
        };
        let provider_decision = self.provider_decision(&approval, &decision, answered_by.as_ref());
        if let Err(error) = live.session.respond_permission(&request_id, provider_decision.as_ref().unwrap_or(&decision)).await {
            if let Some(flip) = &plan_flip {
                self.rollback_plan_approval_flip(&approval, flip);
            }
            live.pending.lock().await.insert(approval_id, request_id);
            return Err(error.into());
        }
        // The recorded decision is claimed exactly once; only the settler
        // that claims it announces the resolution.
        let settled = self.inner.store.approval_resolve(approval_id, &decision)?;
        if settled {
            self.emit(approval.thread_id, Some(approval.turn_id), EventPayload::ApprovalResolved { approval_id, decision, answered_by })?;
        }
        if let Some(flip) = &plan_flip {
            self.finish_plan_approval_flip(&approval, flip, &live).await?;
        }
        self.restore_running_after_approval(approval.thread_id, &live).await?;
        self.inbound_retire_if_idle(approval.thread_id).await;
        Ok(if settled { ApprovalOutcome::Settled } else { ApprovalOutcome::AlreadySettled })
    }

    /// A plan approval in flight: what it changed, so a failed delivery
    /// can put Plan back before anyone was told.
    async fn begin_plan_approval_flip(
        &self,
        approval: &ApprovalRequest,
        decision: &ApprovalDecision,
        answered_by: Option<&RequestAnswerer>,
        live: &LiveSession,
    ) -> Result<Option<PlanApprovalFlip>> {
        if answered_by.is_some() || !approval.is_plan_approval(decision) {
            return Ok(None);
        }
        let active = live.turn.lock().await.as_ref().is_some_and(|turn| turn.id == approval.turn_id && !turn.completed);
        if !active {
            return Ok(None);
        }
        let thread = self.inner.store.thread_get(approval.thread_id)?.ok_or_else(|| anyhow!("thread vanished"))?;
        if self.turn_interaction_mode(approval.turn_id, &thread) != InteractionMode::Plan {
            return Ok(None);
        }
        let thread_was_plan = thread.interaction_mode == InteractionMode::Plan;
        self.inner.store.meta_set(&format!("turn_interaction:{}", approval.turn_id), InteractionMode::Default.as_str())?;
        if thread_was_plan {
            self.inner.store.thread_set_interaction_mode(approval.thread_id, InteractionMode::Default)?;
        }
        Ok(Some(PlanApprovalFlip { thread_was_plan }))
    }

    fn rollback_plan_approval_flip(&self, approval: &ApprovalRequest, flip: &PlanApprovalFlip) {
        let _ = self.inner.store.meta_set(&format!("turn_interaction:{}", approval.turn_id), InteractionMode::Plan.as_str());
        if flip.thread_was_plan {
            let _ = self.inner.store.thread_set_interaction_mode(approval.thread_id, InteractionMode::Plan);
        }
    }

    /// Tell clients the daemon left Plan, with the reason only it issues,
    /// and publish the thread row when its own mode moved. The provider
    /// session follows to Default best-effort: it already left its native
    /// plan mode on the approval, and the daemon gate no longer refuses.
    async fn finish_plan_approval_flip(&self, approval: &ApprovalRequest, flip: &PlanApprovalFlip, live: &LiveSession) -> Result<()> {
        self.emit(
            approval.thread_id,
            Some(approval.turn_id),
            EventPayload::InteractionModeChanged { mode: InteractionMode::Default, reason: InteractionModeChangeReason::PlanApproved },
        )?;
        if flip.thread_was_plan {
            self.publish_thread_quietly(approval.thread_id)?;
        }
        if let Err(error) = live.session.set_interaction_mode(InteractionMode::Default).await {
            tracing::warn!(thread_id = %approval.thread_id, %error, "could not move the provider session out of its native plan mode");
        }
        Ok(())
    }

    /// The provider's copy of a person's answer, when it differs from what Koko records: Claude reads the
    /// reason a user gives for declining as a reply of theirs. An agent answering for the user, and the reasons
    /// Koko gives itself, go unchanged; a declined form takes no reason.
    fn provider_decision(
        &self,
        approval: &ApprovalRequest,
        decision: &ApprovalDecision,
        answered_by: Option<&RequestAnswerer>,
    ) -> Option<ApprovalDecision> {
        let ApprovalDecision::Deny { reason: Some(reason) } = decision else { return None };
        let thread = self.inner.store.thread_get(approval.thread_id).ok().flatten()?;
        if thread.provider.kind != ProviderKind::ClaudeCode {
            return None;
        }
        // Declining a form is an explicit no whatever the reason says; MCP has no field for the reason, and
        // Claude Code would read one as Koko cancelling the form.
        if approval.tool_name == "mcp_elicitation" {
            return Some(ApprovalDecision::Deny { reason: None });
        }
        if answered_by.is_some() || reason.trim().is_empty() {
            return None;
        }
        // A cause Koko or the system recorded (timed out, auto-blocked, host
        // released, unattended run) is not the user's reply; it goes unchanged
        // and the driver words it as the ended approval it is.
        if koko_drivers::approval_end_message(Some(reason)).is_some() {
            return None;
        }
        Some(ApprovalDecision::Deny { reason: Some(koko_drivers::claude::user_decline_feedback(reason)) })
    }

    /// The harness's own response for normalized answers (`{"koko_answers": [...]}`); any other decision unchanged.
    fn native_answer(&self, approval: &ApprovalRequest, decision: ApprovalDecision) -> Result<ApprovalDecision> {
        let ApprovalDecision::Submit { response } = &decision else { return Ok(decision) };
        let Some(answers) = response.get(NORMALIZED_ANSWERS_KEY) else { return Ok(decision) };
        let answers: Vec<UserInputAnswer> =
            serde_json::from_value(answers.clone()).map_err(|_| anyhow!("The answers could not be read. Answer the question again."))?;
        let response =
            encode_answers(approval, &answers, |attachment| self.attachment_path(attachment)).map_err(|message| anyhow!(message))?;
        Ok(ApprovalDecision::Submit { response })
    }

    /// Where an answer's attachment is on disk: an uploaded asset, or a file the user chose.
    fn attachment_path(&self, attachment: &UserInputAttachment) -> Option<String> {
        if !matches!(attachment.kind.as_str(), "image" | "file" | "window") {
            return None;
        }
        if let Some(id) = attachment.asset_id {
            return self.asset_file(id).map(|path| path.to_string_lossy().into_owned());
        }
        let path = std::path::Path::new(attachment.path.as_deref()?);
        (path.is_absolute() && path.exists()).then(|| path.to_string_lossy().into_owned())
    }

    /// An uploaded asset's file on this machine, for an agent to read with its own tools.
    fn asset_file(&self, id: AssetId) -> Option<std::path::PathBuf> {
        let info = self.inner.store.asset_get(id).ok().flatten()?;
        let path = self.inner.paths.assets.join(id.to_string());
        if !path.is_file() {
            return None;
        }
        // Agents tell a file's kind by its extension (Claude's Read does), and assets are stored by id alone: hand over a
        // hard link named `<id>.<ext>` beside it.
        let named = asset_extension(&info.name, &info.media_type).map(|ext| self.inner.paths.assets.join(format!("{id}.{ext}")));
        Some(named.filter(|named| named.is_file() || std::fs::hard_link(&path, named).is_ok()).unwrap_or(path))
    }

    async fn restore_running_after_approval(&self, thread_id: ThreadId, live: &LiveSession) -> Result<()> {
        let daemon_waiting = live.daemon_approvals.lock().await.values().any(|entry| entry.decision.borrow().is_none());
        if live.pending.lock().await.is_empty()
            && !daemon_waiting
            && let Some(mut t) = self.inner.store.thread_get(thread_id)?
            && t.status == ThreadStatus::AwaitingApproval
        {
            t.status = ThreadStatus::Running;
            self.update_thread(t)?;
        }
        Ok(())
    }

    /// Refuse an answer to a computer or browser use consent card that arrives inside its answer floor (#219): the card stays
    /// open, and the error says when it can be answered. Every answerer is held to it, whatever the decision.
    fn check_answer_floor(&self, approval: &ApprovalRequest) -> Result<()> {
        if ![crate::computer::APPROVAL_TOOL, crate::browser_use::APPROVAL_TOOL].contains(&approval.tool_name.as_str()) {
            return Ok(());
        }
        let floor = chrono::Duration::milliseconds(self.inner.computer_answer_floor_ms.load(Ordering::Relaxed) as i64);
        let answerable_at = approval.created_at + floor;
        let early = answerable_at - Utc::now();
        if early > chrono::Duration::zero() {
            return Err(anyhow!(
                "This card can't be answered yet: cards like this ignore answers for their first {} ms, so a stray click can't approve them. Answer again in {} ms.",
                floor.num_milliseconds(),
                early.num_milliseconds().max(1)
            ));
        }
        Ok(())
    }

    /// Ask the user, through a normal approval card, to let this chat control
    /// an app. A retry of the same request in the same turn reuses the card
    /// and its answer.
    async fn ask_computer_consent(
        &self,
        thread_id: ThreadId,
        turn_id: TurnId,
        live: &Arc<LiveSession>,
        request: crate::computer::ConsentRequest,
    ) -> Result<crate::computer::ConsentAnswer> {
        use crate::computer::{ConsentAnswer, Mode};
        let key = format!("{}:{:?}", request.app_id.as_deref().unwrap_or(&request.app.to_lowercase()), request.mode);
        let foreground = request.mode == Mode::Foreground;
        let input = serde_json::json!({
            "app": request.app,
            // `bundle_id` is the older name for the same value.
            "bundle_id": request.app_id,
            "app_id": request.app_id,
            "mode": if foreground { "foreground" } else { "background" },
            "action": request.first_action,
        });
        let summary = if foreground {
            format!("Let this chat use your cursor and keyboard in {}", request.app)
        } else {
            format!("Let this chat control {} in the background", request.app)
        };
        let (_, answer) =
            self.ask_daemon_approval(thread_id, turn_id, live, key, crate::computer::APPROVAL_TOOL, input, summary, None).await?;
        Ok(match answer {
            DaemonAnswer::Decided(ApprovalDecision::AllowAlways) => ConsentAnswer::Session,
            DaemonAnswer::Decided(ApprovalDecision::Submit { response })
                if response.get("scope").and_then(serde_json::Value::as_str) == Some("always") =>
            {
                ConsentAnswer::Always
            }
            DaemonAnswer::Decided(ApprovalDecision::Deny { reason }) => match koko_drivers::approval_end_message(reason.as_deref()) {
                Some(message) => ConsentAnswer::Ended(message.into()),
                None => ConsentAnswer::Denied(reason),
            },
            DaemonAnswer::Decided(_) => ConsentAnswer::Turn,
            DaemonAnswer::TurnEnded => {
                ConsentAnswer::Ended(koko_drivers::approval_end_message(Some("turn ended")).expect("turn ended is a fixed cause").into())
            }
            DaemonAnswer::Pending => ConsentAnswer::Pending,
        })
    }

    /// Open (or, for a retry with the same `key` in the same turn, reuse) a
    /// daemon-owned approval card and wait for the answer. The card resolves in
    /// the daemon, not the provider, and keeps its answer until the turn ends.
    /// A card another `operation` consumed (see [`Self::consume_daemon_approval`])
    /// is not reused. Returns the card's id with the answer.
    #[allow(clippy::too_many_arguments)]
    async fn ask_daemon_approval(
        &self,
        thread_id: ThreadId,
        turn_id: TurnId,
        live: &Arc<LiveSession>,
        key: String,
        tool_name: &str,
        input: serde_json::Value,
        summary: String,
        operation: Option<Uuid>,
    ) -> Result<(ApprovalId, DaemonAnswer)> {
        self.ask_daemon_approval_within(thread_id, turn_id, live, key, tool_name, input, summary, operation, crate::computer::CONSENT_WAIT)
            .await
    }

    /// [`Self::ask_daemon_approval`] with its own wait before the answer is `Pending`.
    #[allow(clippy::too_many_arguments)]
    async fn ask_daemon_approval_within(
        &self,
        thread_id: ThreadId,
        turn_id: TurnId,
        live: &Arc<LiveSession>,
        key: String,
        tool_name: &str,
        input: serde_json::Value,
        summary: String,
        operation: Option<Uuid>,
        wait: Duration,
    ) -> Result<(ApprovalId, DaemonAnswer)> {
        let (card, mut receiver) = self.open_daemon_card(thread_id, turn_id, live, key, tool_name, input, summary, operation).await?;
        let decision = tokio::time::timeout(wait, receiver.wait_for(Option::is_some)).await;
        let answer = match decision {
            Ok(Ok(decision)) => match decision.clone() {
                Some(decision) => DaemonAnswer::Decided(decision),
                None => DaemonAnswer::Pending,
            },
            Ok(Err(_)) => DaemonAnswer::TurnEnded,
            Err(_) => DaemonAnswer::Pending,
        };
        Ok((card, answer))
    }

    /// Raise a daemon-owned approval card (or, for a retry with the same `key`
    /// in the same turn, find the one already open) without waiting for it.
    /// The receiver holds the decision once there is one. Resolve a card the
    /// daemon answers itself with [`Self::finish_daemon_card`].
    #[allow(clippy::too_many_arguments)]
    async fn open_daemon_card(
        &self,
        thread_id: ThreadId,
        turn_id: TurnId,
        live: &Arc<LiveSession>,
        key: String,
        tool_name: &str,
        input: serde_json::Value,
        summary: String,
        operation: Option<Uuid>,
    ) -> Result<(ApprovalId, tokio::sync::watch::Receiver<Option<ApprovalDecision>>)> {
        let mut approvals = live.daemon_approvals.lock().await;
        let reusable = approvals
            .iter()
            .find(|(_, entry)| entry.turn_id == turn_id && entry.key == key && entry.consumed_by.is_none_or(|by| Some(by) == operation));
        if let Some((id, entry)) = reusable {
            return Ok((*id, entry.decision.subscribe()));
        }
        let approval = ApprovalRequest {
            id: Uuid::now_v7(),
            thread_id,
            turn_id,
            tool_call_id: None,
            tool_name: tool_name.into(),
            input,
            summary,
            suggestions: Vec::new(),
            created_at: Utc::now(),
            questions: Vec::new(),
        }
        .with_questions();
        let (sender, receiver) = tokio::sync::watch::channel(None);
        let card = approval.id;
        approvals.insert(card, DaemonApproval { turn_id, key, decision: sender, consumed_by: None });
        drop(approvals);
        if let Some(turn) = live.turn.lock().await.as_mut() {
            turn.active_messages.remove(&EventOrigin::Root);
        }
        self.inner.store.approval_insert(&approval)?;
        self.emit(thread_id, Some(turn_id), EventPayload::ApprovalRequested { approval })?;
        let mut t = self.inner.store.thread_get(thread_id)?.ok_or_else(|| anyhow!("thread vanished"))?;
        if t.status != ThreadStatus::AwaitingApproval {
            t.status = ThreadStatus::AwaitingApproval;
            self.update_thread(t)?;
        }
        Ok((card, receiver))
    }

    /// The daemon answers its own card (a sign-in that finished, a deadline
    /// that ran out). False when the user answered first: that answer stands.
    async fn finish_daemon_card(
        &self,
        thread_id: ThreadId,
        turn_id: TurnId,
        live: &LiveSession,
        card: ApprovalId,
        decision: ApprovalDecision,
    ) -> Result<bool> {
        let Some(entry) = live.daemon_approvals.lock().await.remove(&card) else { return Ok(false) };
        if entry.decision.borrow().is_some() {
            return Ok(false);
        }
        // Claim the recorded decision exactly once; only the settler that
        // claims it announces the resolution. The waiting tool is told
        // either way, so it never hangs on a card another settler closed.
        let settled = self.inner.store.approval_resolve(card, &decision)?;
        entry.decision.send_replace(Some(decision.clone()));
        if settled {
            self.emit(thread_id, Some(turn_id), EventPayload::ApprovalResolved { approval_id: card, decision, answered_by: None })?;
        }
        self.restore_running_after_approval(thread_id, live).await?;
        Ok(settled)
    }

    /// Spend a card's one-time answer on `operation`. False when another
    /// operation already spent it; a retry of the same operation may spend it again.
    async fn consume_daemon_approval(&self, live: &LiveSession, card: ApprovalId, operation: Uuid) -> Result<bool> {
        let mut approvals = live.daemon_approvals.lock().await;
        let entry = approvals.get_mut(&card).ok_or_else(|| anyhow!("The turn ended before this change was made. Nothing was saved."))?;
        Ok(match entry.consumed_by {
            None => {
                entry.consumed_by = Some(operation);
                true
            }
            Some(by) => by == operation,
        })
    }

    /// Release every request `thread_id` still waits on: the terminal-session
    /// counterpart of answering one. Each card is denied with `reason`,
    /// recorded resolved, and announced with `approval_resolved` so watchers
    /// clear its needs-attention state at once whether or not they follow
    /// the thread. A live session's waiters are woken with the same denial;
    /// a card whose session is already gone is released from the store
    /// alone. Returns how many requests were released. Call only once the
    /// session is ending (archive, or a stop with no session left): a
    /// request that is still answerable elsewhere must not be released.
    async fn release_pending_requests(&self, thread_id: ThreadId, reason: &str) -> Result<usize> {
        let waiting: Vec<ApprovalRequest> =
            self.inner.store.approvals_pending(Some(thread_id))?.into_iter().filter(|approval| approval.thread_id == thread_id).collect();
        if waiting.is_empty() {
            return Ok(0);
        }
        let live = self.inner.sessions.lock().await.get(&thread_id).cloned();
        let mut released = 0;
        for approval in waiting {
            // Another path may have answered it while this release ran.
            if self.inner.store.approval_get(approval.id)?.is_none_or(|(_, resolved)| resolved) {
                continue;
            }
            let decision = ApprovalDecision::Deny { reason: Some(reason.into()) };
            if let Some(live) = &live {
                if let Some(entry) = live.daemon_approvals.lock().await.remove(&approval.id)
                    && entry.decision.borrow().is_none()
                {
                    entry.decision.send_replace(Some(decision.clone()));
                }
                if let Some(provider_id) = live.pending.lock().await.remove(&approval.id) {
                    let _ = live.session.respond_permission(&provider_id, &decision).await;
                }
            }
            self.inner.store.approval_resolve(approval.id, &decision)?;
            self.emit(
                thread_id,
                Some(approval.turn_id),
                EventPayload::ApprovalResolved { approval_id: approval.id, decision, answered_by: None },
            )?;
            released += 1;
        }
        Ok(released)
    }

    async fn resolve_finished_requests(&self, thread_id: ThreadId, turn_id: TurnId, live: &LiveSession) -> Result<()> {
        let finished: Vec<(ApprovalId, DaemonApproval)> = {
            let mut approvals = live.daemon_approvals.lock().await;
            let ids = approvals.iter().filter(|(_, entry)| entry.turn_id == turn_id).map(|(id, _)| *id).collect::<Vec<_>>();
            ids.into_iter().filter_map(|id| approvals.remove(&id).map(|entry| (id, entry))).collect()
        };
        for (id, entry) in finished {
            if entry.decision.borrow().is_some() {
                continue;
            }
            let decision = ApprovalDecision::Deny { reason: Some("turn ended".into()) };
            let settled = self.inner.store.approval_resolve(id, &decision)?;
            entry.decision.send_replace(Some(decision.clone()));
            if settled {
                self.emit(thread_id, Some(turn_id), EventPayload::ApprovalResolved { approval_id: id, decision, answered_by: None })?;
            }
        }
        let mut pending = live.pending.lock().await;
        let ids = pending.keys().copied().collect::<Vec<_>>();
        for id in ids {
            let Some((request, resolved)) = self.inner.store.approval_get(id)? else { continue };
            if request.turn_id != turn_id || resolved {
                continue;
            }
            let decision = ApprovalDecision::Deny { reason: Some("turn ended".into()) };
            if let Some(provider_id) = pending.remove(&id) {
                let _ = live.session.respond_permission(&provider_id, &decision).await;
            }
            if self.inner.store.approval_resolve(id, &decision)? {
                self.emit(thread_id, Some(turn_id), EventPayload::ApprovalResolved { approval_id: id, decision, answered_by: None })?;
            }
        }
        Ok(())
    }

    /// Per-thread lock around snapshots and everything that rewrites the thread's files under them (revert, PR checkout,
    /// worktree and delegated worktree removal). Lock order: `workspace_ops`, then the thread's admission gate, then this lock. Nothing that holds
    /// it waits on admission or `workspace_ops`: the "before" snapshot runs in the spawned turn start after admission is
    /// released, and the "after" snapshot in its own task. The turn-end path waits on it while holding no other lock.
    ///
    /// Entries no caller holds are dropped here, so the map tracks threads with a snapshot in flight rather than every
    /// thread the daemon has ever snapshotted. Every clone is taken under the map's lock, so a strong count of one seen
    /// under it means no task holds or waits on that lock, and a later caller safely gets a fresh one.
    fn checkpoint_lock(&self, thread_id: ThreadId) -> Arc<Mutex<()>> {
        let mut locks = self.inner.checkpoint_locks.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        locks.retain(|id, lock| *id == thread_id || Arc::strong_count(lock) > 1);
        locks.entry(thread_id).or_default().clone()
    }

    /// Snapshot the working tree for a turn. Silently skipped for non-git projects.
    ///
    /// The "before" snapshot holds up the turn's start, so it runs under the baseline budget: past it the snapshot is
    /// dropped (stopping git and removing its temporary index), nothing is recorded for the turn, and the thread says
    /// so. The budget starts once the lock is held, so waiting for the previous turn's "after" snapshot is not counted.
    async fn checkpoint(&self, thread: &Thread, turn_id: TurnId, which: &str) {
        let _checkpoint = self.checkpoint_lock(thread.id).lock_owned().await;
        if which != "before" {
            return self.checkpoint_locked(thread, turn_id, which).await;
        }
        let budget = Duration::from_millis(self.inner.checkpoint_baseline_budget_ms.load(Ordering::Relaxed));
        if tokio::time::timeout(budget, self.checkpoint_locked(thread, turn_id, which)).await.is_err() {
            tracing::warn!(thread_id = %thread.id, %turn_id, budget_ms = budget.as_millis() as u64, "checkpoint baseline over budget, skipped");
            self.announce_baseline_over_budget(thread.id, turn_id, budget);
        }
    }

    /// A warning in the thread that this turn started without a baseline because the snapshot ran past its budget.
    fn announce_baseline_over_budget(&self, thread_id: ThreadId, turn_id: TurnId, budget: Duration) {
        let text = format!(
            "No checkpoint for this turn, so its changes can't be undone or diffed here. Saving the folder took longer than {} seconds, so the turn started without it. The next turn tries again.",
            budget.as_secs().max(1)
        );
        if let Err(error) = self.emit(
            thread_id,
            Some(turn_id),
            EventPayload::ProviderNotice { level: NoticeLevel::Warning, text, data: None, problem: None },
        ) {
            tracing::warn!(%thread_id, %error, "failed to announce a skipped checkpoint");
        }
    }

    /// Take a turn's "after" snapshot without holding up its end: hashing a
    /// large tree can take minutes, and clients show the turn as working
    /// until `TurnCompleted`. The lock is taken here, before the turn ends,
    /// so the next turn's "before" snapshot and a revert wait for this one.
    /// Link the pull requests a turn created or pushed to (`pull_links`), off the turn's end.
    fn spawn_pull_links(&self, thread: &Thread, turn_id: TurnId) {
        let this = self.clone();
        let thread = thread.clone();
        tokio::spawn(async move { this.link_turn_pull_requests(&thread, turn_id, "gh").await });
    }

    async fn checkpoint_after_turn(&self, thread: &Thread, turn_id: TurnId) {
        let checkpoint = self.checkpoint_lock(thread.id).lock_owned().await;
        let this = self.clone();
        let thread = thread.clone();
        tokio::spawn(async move {
            this.checkpoint_locked(&thread, turn_id, "after").await;
            drop(checkpoint);
        });
    }

    /// A warning in the thread that this turn has no checkpoint, with git's reason. Git's messages are read untranslated
    /// so absence is recognised on every install, which is why the reason may be in English.
    fn announce_skipped_checkpoint(&self, thread_id: ThreadId, turn_id: TurnId, state: &RepoState) {
        let reason = match state {
            RepoState::Failed(reason) => reason.clone(),
            RepoState::Unsafe(message) => message.clone(),
            RepoState::GitUnavailable(kind) => Repo::git_unavailable(*kind).to_string(),
            RepoState::Repo | RepoState::NotRepo | RepoState::Missing => return,
        };
        let text =
            format!("No checkpoint for this turn, so its changes can't be undone or diffed here. Git could not read the folder: {reason}");
        if let Err(error) = self.emit(
            thread_id,
            Some(turn_id),
            EventPayload::ProviderNotice { level: NoticeLevel::Warning, text, data: None, problem: None },
        ) {
            tracing::warn!(%thread_id, %error, "failed to announce a skipped checkpoint");
        }
    }

    async fn checkpoint_locked(&self, thread: &Thread, turn_id: TurnId, which: &str) {
        if which != "before" {
            // The snapshot below only covers the thread's own folder; say so
            // when the turn's tool records show edits somewhere else.
            self.record_outside_edits(thread, turn_id);
        }
        if group_git::is_group(thread) {
            return self.group_checkpoint_locked(thread, turn_id, which).await;
        }
        let repo = Repo::new(&thread.cwd);
        match Repo::probe(std::path::Path::new(&thread.cwd)).await {
            RepoState::Repo => {}
            // Not a repository, by git's own answer, or a folder that is gone: there is nothing to checkpoint.
            RepoState::NotRepo | RepoState::Missing => return,
            // Git could not answer (#415): the turn goes on, but say why it has no undo or diff instead of skipping
            // quietly. Only the baseline is announced; a skipped "after" snapshot follows from it.
            state => {
                if which == "before" {
                    self.announce_skipped_checkpoint(thread.id, turn_id, &state);
                }
                return;
            }
        }
        let commit = match repo.snapshot(&format!("koko checkpoint {which} for turn {turn_id}")).await {
            Ok(c) => c,
            Err(e) => {
                tracing::warn!(thread_id = %thread.id, %e, "checkpoint failed");
                return;
            }
        };
        let _ = repo.update_ref(&checkpoint_ref(&thread.id.to_string(), &turn_id.to_string(), which), &commit).await;
        let checkpoint = match which {
            "before" => Checkpoint {
                thread_id: thread.id,
                turn_id,
                before: commit,
                after: None,
                provider_turn_id: None,
                provider_turn_end: None,
                created_at: Utc::now(),
                repos: Vec::new(),
                incomplete: false,
            },
            _ => match self.inner.store.checkpoint_get(thread.id, turn_id) {
                Ok(Some(mut c)) => {
                    c.after = Some(commit);
                    c
                }
                _ => return,
            },
        };
        if let Err(e) = self.inner.store.checkpoint_upsert(&checkpoint) {
            tracing::warn!(%e, "store checkpoint");
            return;
        }
        let _ = self.emit(thread.id, Some(turn_id), EventPayload::CheckpointUpdated { checkpoint });
    }

    /// Kick off a background title generation for threads still carrying the derived title.
    fn maybe_generate_title(&self, thread: &Thread) {
        if !self.inner.settings.get().generate_titles {
            return;
        }
        // A task's run keeps the task's title.
        if self.inner.task_threads.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).contains(&thread.id) {
            return;
        }
        let Ok((first, turns)) = self.inner.store.first_turn_message_and_count(thread.id) else { return };
        let Some(first) = first else { return };
        if turns != 1 || thread.title != title_from_message(&first) {
            return;
        }
        let this = self.clone();
        let thread = thread.clone();
        // Beside turn startup, never in its way, and inside one short total
        // budget shared by every candidate and retry: a hanging helper
        // delays the title by at most the budget, not the turn, and the
        // plain derived title stays when it expires (#297). A title the
        // person explicitly regenerates is not budgeted this way; it may
        // wait for the generator's own timeout.
        tokio::spawn(async move {
            match this.generate_title_within(&thread, &first, Some(FIRST_TITLE_BUDGET)).await {
                Ok(Some(title)) => {
                    // The person may have renamed the thread while the model
                    // answered: a hand-set title is never overwritten.
                    let hand_set = this.inner.store.thread_title_set_by_hand(thread.id).unwrap_or(true);
                    if !hand_set && let Ok(Some(mut t)) = this.inner.store.thread_get(thread.id) {
                        t.title = title;
                        let _ = this.update_thread(t);
                    }
                }
                Ok(None) => {}
                Err(e) => tracing::debug!(thread_id = %thread.id, %e, "title generation skipped"),
            }
        });
    }

    pub async fn generate_title(&self, thread: &Thread, first: &UserMessage) -> Result<Option<String>> {
        self.generate_title_within(thread, first, None).await
    }

    async fn generate_title_within(&self, thread: &Thread, first: &UserMessage, budget: Option<Duration>) -> Result<Option<String>> {
        let prompt = format!(
            "Write a title for a coding session that starts with the request below. Reply with the title only, with no label or preface such as \"Title:\": at most 6 words, sentence case, no quotes, no trailing period.\n\nRequest:\n{}",
            first.plain_text().chars().take(1500).collect::<String>()
        );
        match self
            .one_shot_title_path(thread, methods::HelperTextFeature::ThreadTitles, &prompt, budget, |text| {
                let title = clean_title(text);
                (!title.is_empty()).then_some(title)
            })
            .await
        {
            Ok(title) => Ok(Some(title)),
            Err(e) => {
                tracing::debug!(%e, "title generation skipped");
                Ok(None)
            }
        }
    }

    /// Ask a model for a short prompt answer through the title-generation
    /// path: the configured title provider first, then the thread's own
    /// provider, then Claude Code and Codex, each under `one_shot_env`'s
    /// account rules. `clean` judges each answer; an answer it rejects moves
    /// on to the next provider. Shared by titles and thread recaps.
    pub(crate) async fn one_shot_title_path(
        &self,
        thread: &Thread,
        feature: methods::HelperTextFeature,
        prompt: &str,
        budget: Option<Duration>,
        clean: impl Fn(&str) -> Option<String>,
    ) -> Result<String> {
        let settings = self.inner.settings.get();
        let mut kinds = vec![thread.provider.kind];
        if let Some(k) = settings.title_provider {
            kinds.insert(0, k);
        }
        kinds.push(ProviderKind::ClaudeCode);
        kinds.push(ProviderKind::Codex);
        self.one_shot_chain(thread, HelperChain { feature, configured: settings.title_provider, budget }, kinds, prompt, clean).await
    }

    /// Run one helper request down its candidate chain, recording health from
    /// the real attempts (#297): a disabled configured provider is a
    /// configuration failure that surfaces at once, a paused candidate is
    /// skipped with its reason, and a chain that fully fails names every
    /// candidate's reason instead of failing opaquely. `configured` is the
    /// provider the person explicitly chose for this, when there is one;
    /// plain fallbacks being unavailable is not a failure worth surfacing.
    async fn one_shot_chain(
        &self,
        thread: &Thread,
        chain: HelperChain,
        kinds: Vec<ProviderKind>,
        prompt: &str,
        clean: impl Fn(&str) -> Option<String>,
    ) -> Result<String> {
        let HelperChain { feature, configured, budget } = chain;
        // One deadline for the whole chain when budgeted: candidates and
        // their internal retries share it, so a hang cannot restart the
        // clock per candidate (#297).
        let deadline = budget.map(|budget| (tokio::time::Instant::now() + budget, budget));
        let health = &self.inner.helper_health;
        health.note_account(&format!("{}:{}", thread.provider.kind.as_str(), thread.provider.instance));
        let settings = self.inner.settings.get();
        let cwd = PathBuf::from(&thread.cwd);
        let mut seen = std::collections::HashSet::new();
        let mut reasons: Vec<String> = Vec::new();
        let mut failed_before: Vec<ProviderKind> = Vec::new();
        for kind in kinds {
            if !seen.insert(kind) {
                continue;
            }
            let name = kind.display_name();
            if settings.disabled_providers.contains(&kind) {
                let reason = format!("{name} is disabled in Settings");
                if configured == Some(kind) {
                    health.record_failure(kind, methods::HelperFailureKind::Configuration, reason.clone(), feature);
                    failed_before.push(kind);
                }
                reasons.push(reason);
                continue;
            }
            if let Some(reason) = health.paused_reason(kind) {
                reasons.push(format!("{name} is {reason}"));
                failed_before.push(kind);
                continue;
            }
            let Some(driver) = self.inner.drivers.get(kind) else {
                reasons.push(format!("{name} is not available on this machine"));
                continue;
            };
            let Some(env) = self.one_shot_env(thread, kind) else {
                reasons.push(format!("{name} cannot generate for this thread's account"));
                continue;
            };
            if let Some((deadline, budget)) = deadline
                && tokio::time::Instant::now() >= deadline
            {
                reasons.push(format!("the {}s helper budget ran out", budget.as_secs()));
                break;
            }
            let binary = self.binary_for(kind);
            let attempt = async {
                let _harness = self.inner.harness_gates[&kind].lock.read().await;
                driver.one_shot(&cwd, prompt, binary.as_ref(), &env).await
            };
            let outcome = match within_helper_budget(deadline, attempt).await {
                Some(outcome) => outcome,
                None => {
                    // Deadline-cancelled, so health never counts it: the
                    // hang is bounded here, and a candidate that also
                    // fails on its own records that failure then.
                    let budget = deadline.map(|(_, budget)| budget.as_secs()).unwrap_or_default();
                    tracing::warn!(%kind, budget_secs = budget, "helper candidate hit the title budget");
                    reasons.push(format!("{name} did not answer within the {budget}s helper budget"));
                    break;
                }
            };
            match outcome {
                Ok(text) => match clean(&text) {
                    Some(cleaned) => {
                        health.record_success(kind, &failed_before);
                        return Ok(cleaned);
                    }
                    None => {
                        let reason = format!("{name} returned no usable text");
                        health.record_failure(kind, methods::HelperFailureKind::Runtime, reason.clone(), feature);
                        failed_before.push(kind);
                        reasons.push(reason);
                    }
                },
                Err(koko_drivers::DriverError::Unsupported(_)) => {
                    let reason = format!("{name} cannot generate text");
                    if configured == Some(kind) {
                        health.record_failure(kind, methods::HelperFailureKind::Configuration, reason.clone(), feature);
                        failed_before.push(kind);
                    }
                    reasons.push(reason);
                }
                Err(e) => {
                    tracing::debug!(%kind, %e, "helper provider failed");
                    let reason = format!("{name}: {e}");
                    health.record_failure(kind, crate::helper_health::classify(&e), reason.clone(), feature);
                    failed_before.push(kind);
                    reasons.push(reason);
                }
            }
        }
        Err(anyhow!("{} could not be generated: {}", feature.label(), reasons.join("; ")))
    }

    /// The environment a one-shot helper call on behalf of `thread` runs with, or `None` when that harness
    /// must not be used for it. A helper never falls back to this machine's own login for a thread that
    /// has another account: the thread's account (a named account's own home, never the default one)
    /// is the only one its prompt may go to. A login borrowed through the broker lives only in the
    /// session's handle, so such a thread gets no model helper and keeps its plain title.
    pub(crate) fn one_shot_env(&self, thread: &Thread, kind: ProviderKind) -> Option<std::collections::BTreeMap<String, String>> {
        let settings = self.inner.settings.get();
        if settings.disabled_providers.contains(&kind) {
            return None;
        }
        let borrowed = self.login_broker().is_some_and(|broker| broker.binding(thread.provider.kind, &thread.provider.instance).is_some());
        if kind == thread.provider.kind {
            return if borrowed { None } else { self.account_environment(thread).ok() };
        }
        if borrowed || thread.provider.instance != "default" {
            return None;
        }
        let provider = settings.providers.get(&kind).cloned().unwrap_or_default();
        crate::provider_accounts::environment(&provider, kind, "default").ok()
    }

    /// Ask a model for a short prompt answer using the thread's provider, falling back to others.
    async fn one_shot_any(&self, thread: &Thread, feature: methods::HelperTextFeature, prompt: &str) -> Result<String> {
        let kinds = vec![thread.provider.kind, ProviderKind::ClaudeCode, ProviderKind::Codex];
        self.one_shot_chain(thread, HelperChain { feature, configured: None, budget: None }, kinds, prompt, |text| {
            let text = text.trim();
            (!text.is_empty()).then(|| text.to_string())
        })
        .await
    }

    /// The diff a generated commit message may describe (#109): staged only
    /// when the commit will be staged only, so unstaged work never leaks
    /// into the message. The staged state rides along so a change during
    /// generation discards the text instead of describing the wrong set.
    pub(super) async fn commit_message_diff(
        repo: &Repo,
        exclude: &[String],
        include_unstaged: bool,
    ) -> Result<(String, Option<(String, String)>)> {
        if include_unstaged {
            let snapshot = repo.snapshot_excluding("koko commit message", exclude).await?;
            let head = repo.head().await.unwrap_or_default();
            if head.is_empty() {
                return Ok((String::new(), None));
            }
            let diff = repo.diff(&head, &snapshot).await?;
            return Ok((commit_message_prompt_diff(&diff.patch, diff.patch_truncated), None));
        }
        let staged = (repo.head().await.unwrap_or_default(), repo.index_tree().await?);
        let diff = repo.diff_uncommitted(true, None, COMMIT_MESSAGE_DIFF_LIMIT).await?;
        Ok((commit_message_prompt_diff(&diff.patch, diff.patch_truncated), Some(staged)))
    }

    pub(super) async fn ensure_staged_unchanged(repo: &Repo, staged: Option<&(String, String)>) -> Result<()> {
        let Some(staged) = staged else { return Ok(()) };
        let now = (repo.head().await.unwrap_or_default(), repo.index_tree().await?);
        if now != *staged {
            return Err(anyhow!("Staged files changed during generation. Retry"));
        }
        Ok(())
    }

    pub async fn generate_commit_message(&self, thread: &Thread, include_unstaged: bool) -> Result<String> {
        let repo = Repo::new(&thread.cwd);
        let (diff, staged) = Self::commit_message_diff(&repo, &[], include_unstaged).await?;
        let style = writing_style::instruction(
            &self.inner.settings.get().source_control,
            std::path::Path::new(&thread.cwd),
            writing_style::StyleTarget::Commit,
        )
        .await;
        let prompt = format!(
            "Write a git commit message for the diff below. First line: imperative, under 60 characters. Then a blank line and one to three short sentences explaining why. Reply with the message only.\n\nWriting style (wording only; the format above still applies):\n{style}\n\nDiff:\n{}",
            diff
        );
        let text = self.one_shot_any(thread, methods::HelperTextFeature::CommitMessages, &prompt).await?;
        Self::ensure_staged_unchanged(&repo, staged.as_ref()).await?;
        Ok(text.trim().trim_matches('`').trim().to_string())
    }

    pub async fn generate_pr_text(&self, thread: &Thread, base: &str) -> Result<(String, String)> {
        let diff = crate::github::diff_against_base(std::path::Path::new(&thread.cwd), base).await.unwrap_or_default();
        let style = writing_style::instruction(
            &self.inner.settings.get().source_control,
            std::path::Path::new(&thread.cwd),
            writing_style::StyleTarget::PullRequest,
        )
        .await;
        let prompt = format!(
            "Write a pull request title and description for the diff below. Format exactly as:\nTITLE: <under 70 characters>\nBODY:\n<markdown with a short summary and a bullet list of changes>\n\nWriting style (wording only; the format above still applies):\n{style}\n\nThread request: {}\n\nDiff:\n{}",
            thread.title,
            diff.chars().take(24000).collect::<String>()
        );
        let text = self.one_shot_any(thread, methods::HelperTextFeature::PullRequestText, &prompt).await?;
        let mut title = thread.title.clone();
        let mut body = String::new();
        let mut in_body = false;
        for line in text.lines() {
            if let Some(t) = line.strip_prefix("TITLE:") {
                title = t.trim().to_string();
            } else if line.trim_start().starts_with("BODY:") {
                in_body = true;
            } else if in_body {
                body.push_str(line);
                body.push('\n');
            }
        }
        if body.trim().is_empty() {
            body = text;
        }
        Ok((title, body.trim().to_string()))
    }

    /// Turn uploaded image attachments into inline images so drivers can send them.
    /// The message as an event stores it: large images as references (#298).
    /// A retried request is compared with what was stored in this shape.
    pub(crate) fn stored_shape(&self, message: &UserMessage) -> Result<UserMessage> {
        let mut shaped = message.clone();
        self.inner.store.externalize_message(&mut shaped)?;
        Ok(shaped)
    }

    /// Make a message ready for a provider: uploaded images and images stored
    /// outside the event log are inlined as base64.
    fn resolve_attachments(&self, message: &mut UserMessage) {
        use base64::Engine;
        if message.parts.iter().any(|part| matches!(part, ContentPart::Media { .. }))
            && let Err(error) = self.inner.store.inline_message(message)
        {
            tracing::warn!(%error, "a stored image could not be read back for the agent");
        }
        for part in message.parts.iter_mut() {
            // An image is validated by its bytes, not its name (#535): the
            // real format wins, and an empty, corrupt or pointer file
            // becomes a readable text error instead of an image block the
            // provider rejects and history keeps carrying.
            if let ContentPart::Attachment { asset_id, name, media_type, .. } = part
                && image_validation::claims_image(name, media_type)
                && let Ok(bytes) = std::fs::read(self.inner.paths.assets.join(asset_id.to_string()))
            {
                *part = validated_image_part(Some(name), bytes);
                continue;
            }
            if let ContentPart::Image { media_type, data } = part
                && image_validation::claims_image("", media_type)
            {
                *part = match base64::engine::general_purpose::STANDARD.decode(data.trim()) {
                    Ok(bytes) => validated_image_part(None, bytes),
                    Err(_) => ContentPart::Text { text: image_validation::error_text(None, image_validation::ImageProblem::Corrupt) },
                };
                continue;
            }
            // Audio is classified by content, not by the name it arrived
            // with (#412): a confirmed recording is stored with its real
            // media type and, where the header carries it, its duration,
            // so the transcript can name both. It stays an attachment in
            // the stored message; native delivery inlines it only into
            // the provider's copy.
            if let ContentPart::Attachment { asset_id, media_type, duration_ms, .. } = part
                && let Some(head) = self.asset_head(*asset_id)
                && let Some(format) = audio_capability::sniff_audio(&head)
            {
                *media_type = format.media_type.to_string();
                if duration_ms.is_none() {
                    *duration_ms = format.duration_ms;
                }
            }
        }
    }

    /// The first bytes of an upload, enough to sniff its format.
    fn asset_head(&self, asset_id: AssetId) -> Option<Vec<u8>> {
        use std::io::Read;
        let mut file = std::fs::File::open(self.inner.paths.assets.join(asset_id.to_string())).ok()?;
        let mut head = vec![0u8; 64 * 1024];
        let read = file.read(&mut head).ok()?;
        head.truncate(read);
        Some(head)
    }

    #[cfg(test)]
    pub async fn diff(&self, thread_id: ThreadId, source: DiffSource, include_patch: bool, path: Option<&str>) -> Result<Diff> {
        let thread = self.inner.store.thread_get(thread_id)?.ok_or_else(|| anyhow!("thread not found"))?;
        self.diff_in(&thread, source, include_patch, path).await
    }

    /// The thread diff in a thread already narrowed to one of its folders (#997): the
    /// folder's checkout is `thread.cwd`, so a commit source reads that folder.
    pub async fn diff_in(&self, thread: &Thread, source: DiffSource, include_patch: bool, path: Option<&str>) -> Result<Diff> {
        let thread_id = thread.id;
        if group_git::is_group(thread) {
            let turn_id = match &source {
                DiffSource::Thread => None,
                DiffSource::Turn { turn_id } => Some(*turn_id),
                _ => return Err(anyhow!("this diff source is not available for group threads yet")),
            };
            return group_git::group_diff(&self.inner.store, thread, turn_id, include_patch, path, group_git::DiffCaps::UNLIMITED_FILES)
                .await;
        }
        let repo = Repo::new(&thread.cwd);
        if !Repo::check(std::path::Path::new(&thread.cwd)).await? {
            return Err(anyhow!("project is not a git repository"));
        }
        // The empty tree: the parent of a root commit, and the base of a repo with no commits yet.
        const EMPTY_TREE: &str = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
        let (from, to, base) = match &source {
            DiffSource::Turn { turn_id } => {
                let c = self.inner.store.checkpoint_get(thread_id, *turn_id)?.ok_or_else(|| anyhow!("no checkpoint for that turn"))?;
                let to = match c.after {
                    Some(a) => a,
                    None => repo.snapshot("koko diff (in progress)").await?,
                };
                (c.before, to, None)
            }
            DiffSource::Thread => {
                let first = self
                    .inner
                    .store
                    .checkpoints_for_thread(thread_id)?
                    .into_iter()
                    .next()
                    .ok_or_else(|| anyhow!("thread has no checkpoints yet"))?;
                (first.before, repo.snapshot("koko diff (now)").await?, None)
            }
            DiffSource::Uncommitted => {
                let from = repo.head().await.unwrap_or_else(|| EMPTY_TREE.to_string());
                (from, repo.snapshot("koko diff (uncommitted)").await?, None)
            }
            DiffSource::Staged => {
                let from = repo.head().await.unwrap_or_else(|| EMPTY_TREE.to_string());
                (from, repo.index_tree().await?, None)
            }
            DiffSource::Branch { base } => {
                let base_name = match base {
                    Some(name) => name.clone(),
                    None => repo.default_branch().await.unwrap_or_else(|| "main".to_string()),
                };
                // Compare against the remote counterpart while the local
                // base is only behind it, so commits that merely arrived on
                // the base are not this branch's work; a local base with
                // unpushed or diverged commits stays the comparison.
                let base_ref = repo.comparison_base(&base_name).await.ok_or_else(|| anyhow!("base branch {base_name} not found"))?;
                let head = repo.head().await.ok_or_else(|| anyhow!("branch has no commits yet"))?;
                let from = repo.merge_base(&base_ref, &head).await?;
                (from, repo.snapshot("koko diff (branch)").await?, Some(base_name))
            }
            DiffSource::Commit { commit } => {
                let to = repo.rev_parse(commit).await.map_err(|_| anyhow!("commit {commit} not found"))?;
                let from = repo.rev_parse(&format!("{to}^")).await.unwrap_or_else(|_| EMPTY_TREE.to_string());
                (from, to, None)
            }
        };
        let mut diff = repo.diff_with_options(&from, &to, include_patch, path).await?;
        diff.base = base;
        if let Some(head) = diff.head.as_mut() {
            head.expect_branch(thread.worktree.as_ref().map(|w| w.branch.as_str()));
        }
        Ok(diff)
    }

    /// One page of a thread's commit history for the desktop graph:
    /// branch lanes, refs, and search, read-only. Paging and search run
    /// over a streamed walk, so a large repository never loads whole.
    #[cfg(test)]
    pub async fn git_log(&self, params: GitLogParams) -> Result<GitLogResult> {
        let thread = self.inner.store.thread_get(params.thread_id)?.ok_or_else(|| anyhow!("thread not found"))?;
        self.git_log_in(&params, &thread).await
    }

    /// Commit history in a thread already narrowed to one of its folders (#997).
    pub async fn git_log_in(&self, params: &GitLogParams, thread: &Thread) -> Result<GitLogResult> {
        let repo = Repo::new(&thread.cwd);
        if !Repo::check(std::path::Path::new(&thread.cwd)).await? {
            return Err(anyhow!("project is not a git repository"));
        }
        let limit = params.limit.unwrap_or(30).clamp(1, 1000) as usize;
        let offset = params.offset.unwrap_or(0).min(1_000_000) as usize;
        let query: String = params.query.as_deref().unwrap_or("").trim().chars().take(200).collect();
        let (page, branch) = tokio::try_join!(repo.history(limit, offset, params.all_branches, &query), async {
            Ok::<_, anyhow::Error>(repo.current_branch().await)
        })?;
        let lanes = |values: Vec<usize>| values.into_iter().map(|lane| lane as u32).collect();
        Ok(GitLogResult {
            commits: page
                .entries
                .into_iter()
                .map(|row| GitLogEntry {
                    hash: row.entry.hash,
                    author: row.entry.author,
                    date: row.entry.date,
                    subject: row.entry.subject,
                    parents: row.entry.parents,
                    refs: row.entry.refs,
                    message: row.entry.message,
                    lane: row.lane as u32,
                    incoming: lanes(row.incoming),
                    through: lanes(row.through),
                    outgoing: lanes(row.outgoing),
                    lane_count: row.lane_count as u32,
                    is_head: row.is_head,
                })
                .collect(),
            branch,
            has_more: page.has_more,
        })
    }

    /// Rewind the thread to before `turn_id`: the conversation always, and
    /// the working tree too when `restore_files` is set. The result carries
    /// the rewound turn's message so clients can offer it back for editing.
    pub async fn revert(&self, thread_id: ThreadId, turn_id: TurnId, restore_files: bool) -> Result<methods::ThreadsRevertResult> {
        self.ensure_not_subagent(thread_id)?;
        self.ensure_revertible(thread_id)?;
        // A group rewind rewrites several repositories: once, under the daemon-wide workspace lock.
        let group = self.inner.store.thread_get(thread_id)?.is_some_and(|t| group_git::is_group(&t));
        let _workspace = if group { Some(self.inner.workspace_ops.lock().await) } else { None };
        let admission = self.session_admission(thread_id).await;
        let _admission = admission.lock().await;
        // Validate the target before the checkpoint lock: a turn that cannot
        // be rewound at all (an earlier Pi session) refuses with its own
        // reason even while a snapshot is still being written.
        let events = self.inner.store.events_for_thread(thread_id)?;
        let all = self.inner.store.checkpoints_for_thread(thread_id)?;
        // Turn order comes from the log, so turns without a checkpoint (a
        // non-git project, a failed snapshot) can still rewind the conversation.
        // A checkpointed turn whose start event is missing (an imported or
        // repaired log) orders by its checkpoints instead.
        let mut order = turn_order(&events);
        if !order.contains(&turn_id) {
            if all.iter().any(|c| c.turn_id == turn_id) {
                order = all.iter().map(|c| c.turn_id).collect();
            } else {
                return Err(anyhow!("That turn is not in this thread."));
            }
        }
        let idx = order.iter().position(|turn| *turn == turn_id).unwrap();
        let previous_turn = idx.checked_sub(1).map(|previous| order[previous]);
        // The turns this rewind removes, recorded on the rewind event itself
        // and in the pump's recent set before the session closes, so output
        // still in flight for one of them is skipped, never resurrected.
        let removed_turn_ids: Vec<TurnId> = order[idx..].to_vec();
        let target = all.iter().find(|c| c.turn_id == turn_id).cloned();
        let previous = previous_turn.and_then(|turn| all.iter().find(|c| c.turn_id == turn).cloned());
        // Before anything is restored: a Pi turn from a session the thread left cannot be forked.
        if let Some(position) = all.iter().position(|c| c.turn_id == turn_id) {
            crate::pi_sessions::ensure_rewindable(&self.inner.store, thread_id, &all, position)?;
        }
        // A finished turn's "after" snapshot may still be running, for minutes on a large tree. Refuse
        // with the reason instead of queueing behind it: the person can rewind again when it lands.
        let checkpoint = self
            .checkpoint_lock(thread_id)
            .try_lock_owned()
            .map_err(|_| anyhow!("A checkpoint is still being written for this thread. Wait a moment, then rewind again."))?;
        // Under both locks nothing can start a turn or a snapshot, so check again what the wait may have changed.
        let thread = self.ensure_revertible(thread_id)?;
        let mut commit = String::new();
        if restore_files {
            let Some(c) = &target else {
                return Err(anyhow!(
                    "There's no checkpoint for this turn, so Koko can't restore its files. Rewind the conversation only instead."
                ));
            };
            if group_git::is_group(&thread) {
                self.group_restore(&thread, c).await?;
            } else {
                self.ensure_folder_not_shared(&thread).await?;
                Repo::new(&thread.cwd).restore(&c.before).await?;
            }
            commit = c.before.clone();
        }
        drop(checkpoint);
        self.record_removed_turns(thread_id, &removed_turn_ids);
        // A settled removed turn must not resume from its continuation buffer.
        {
            let sessions = self.inner.sessions.lock().await;
            if let Some(live) = sessions.get(&thread_id) {
                let mut continuation = live.continuation.lock().await;
                if continuation.as_ref().is_some_and(|turn| removed_turn_ids.contains(&turn.id)) {
                    *continuation = None;
                }
            }
        }
        {
            let retained = self.inner.retained_sessions.lock().await;
            for ((owner, _), (_, live)) in retained.iter() {
                if *owner == thread_id {
                    let mut continuation = live.continuation.lock().await;
                    if continuation.as_ref().is_some_and(|turn| removed_turn_ids.contains(&turn.id)) {
                        *continuation = None;
                    }
                }
            }
        }
        // The rewound turns' apps are gone, and the forked conversation may not hold what the others were sent.
        self.inner.store.mcp_app_context_drop(thread_id, turn_id)?;
        self.inner.store.mcp_app_context_forget_delivery(thread_id)?;

        if let Some(live) = self.inner.sessions.lock().await.remove(&thread_id) {
            live.mark_released();
            self.revoke_native_session(&live);
            let _ = live.session.close().await;
        }

        // Conversation rewind: the next session forks the provider conversation, keeping
        // turns before `turn_id`. Providers that cannot fork start a fresh session seeded
        // with the kept history instead. If this is the first turn, start over fresh.
        // Update the current record: a background title or binding change may have written it since.
        let mut t = self.inner.store.thread_get(thread_id)?.unwrap_or(thread);
        let driver_supports_fork = self.inner.drivers.get(t.provider.kind).is_some_and(|d| d.supports_fork());
        let anchors = |c: &Checkpoint| TurnAnchors { turn_id: c.provider_turn_id.clone(), previous_end: c.provider_turn_end.clone() };
        let fork_point = match (&target, &previous) {
            (Some(c), Some(p)) if driver_supports_fork && fork_cut_anchor(t.provider.kind, Some(p), Some(c)) => {
                Some(RewindPoint { drop_from: anchors(c), keep_through: Some(anchors(p)) })
            }
            _ => None,
        };
        // A `/clear` after the target turn replaced the session it ran in: go back to that session, or start
        // fresh when the target was the first turn after a clear.
        let mut resumed = false;
        let fresh_after_clear = match session_clear::session_for_rewind(&events, turn_id, previous_turn) {
            session_clear::ClearedRewind::Unaffected => false,
            session_clear::ClearedRewind::Fresh => {
                self.leave_current_session(&t)?;
                true
            }
            session_clear::ClearedRewind::Resume { session_id, provider } => {
                self.leave_current_session(&t)?;
                // A session of another account can't be resumed on this one; the portable handoff carries it.
                t.provider_session_id = if provider == t.provider { session_id } else { None };
                resumed = t.provider_session_id.is_some();
                self.save_account_binding(&t)?;
                false
            }
        };
        self.rewind_turn_settings(thread_id, previous_turn)?;
        let conversation = if fresh_after_clear {
            t.provider_session_id = None;
            self.save_account_binding(&t)?;
            self.inner.store.meta_set(&format!("handoff:{thread_id}"), "")?;
            RewindConversation::FreshSession
        } else if idx == 0 || t.provider_session_id.is_none() {
            t.provider_session_id = None;
            self.save_account_binding(&t)?;
            self.set_rewind_handoff(thread_id, turn_id)?;
            RewindConversation::FreshSession
        } else if let Some(point) = fork_point {
            self.inner.pending_rewinds.lock().await.insert(thread_id, point);
            RewindConversation::Forked
        } else if t.provider.kind == ProviderKind::Antigravity {
            self.prepare_antigravity_rewind(&mut t, turn_id)?;
            RewindConversation::FreshSession
        } else if resumed {
            // The session this turn ran in comes back (a rewind before a
            // `/clear`), but without fork anchors it cannot drop the turn:
            // keep it, and say so honestly instead of claiming a rewind.
            RewindConversation::Unchanged
        } else {
            // The provider cannot drop turns from its conversation: a fresh
            // session takes the kept turns through the portable handoff.
            t.provider_session_id = None;
            self.save_account_binding(&t)?;
            self.set_rewind_handoff(thread_id, turn_id)?;
            RewindConversation::FreshSession
        };
        self.emit(
            thread_id,
            Some(turn_id),
            EventPayload::WorkspaceReverted {
                to_turn_id: turn_id,
                commit: commit.clone(),
                files_restored: restore_files,
                conversation,
                removed_turn_ids,
            },
        )?;
        self.reset_background_compaction(thread_id, None, BackgroundCompactionDiscard::Reverted)?;
        // Drop the checkpoints and events' effect of turns from `turn_id` on: keep the log
        // (history is append-only) but mark the thread so the transcript shows the cut.
        t.status = ThreadStatus::Idle;
        self.update_thread(t)?;
        let message = self.inner.store.turn_started_message(thread_id, turn_id)?.map(|(_, message)| message);
        Ok(methods::ThreadsRevertResult {
            commit,
            conversation_rewound: conversation != RewindConversation::Unchanged,
            conversation,
            files_restored: restore_files,
            message,
        })
    }

    /// Refuse a file restore while another running thread or live session
    /// shares this thread's folder: restoring would pull files from under it.
    async fn ensure_folder_not_shared(&self, thread: &Thread) -> Result<()> {
        let sessions = self.inner.sessions.lock().await;
        for other in self.inner.store.threads_list(None, false)? {
            if other.id == thread.id || !same_folder(&other.cwd, &thread.cwd) {
                continue;
            }
            if matches!(other.status, ThreadStatus::Running | ThreadStatus::AwaitingApproval) || sessions.contains_key(&other.id) {
                return Err(anyhow!(
                    "Another thread is using this folder right now, so Koko can't restore files. Rewind the conversation only, or wait for that thread to finish."
                ));
            }
        }
        Ok(())
    }

    /// Re-send the thread's latest user turn exactly as sent, appending a
    /// new turn. A second call while that regeneration is still running
    /// returns it instead of sending again.
    pub async fn regenerate(&self, thread_id: ThreadId) -> Result<methods::ThreadsRegenerateResult> {
        let thread = self.inner.store.thread_get(thread_id)?.ok_or_else(|| anyhow!("thread not found"))?;
        {
            let mut regenerating = self.inner.regenerating.lock().await;
            if let Some(&(turn_id, message_id, session_restarted)) = regenerating.get(&thread_id) {
                let events = self.inner.store.events_for_thread(thread_id)?;
                let latest = turn_order(&events).last().copied();
                if matches!(thread.status, ThreadStatus::Running | ThreadStatus::AwaitingApproval) && latest == Some(turn_id) {
                    return Ok(methods::ThreadsRegenerateResult { turn_id, message_id, session_restarted });
                }
                regenerating.remove(&thread_id);
            }
        }
        if matches!(thread.status, ThreadStatus::Running | ThreadStatus::AwaitingApproval) {
            return Err(anyhow!("This thread is still working. Regenerate when the reply finishes."));
        }
        let events = self.inner.store.events_for_thread(thread_id)?;
        let through = events.last().map_or(0, |event| event.seq);
        let live = antigravity_rules::events_without_reverted(&events, through);
        let Some(source_turn) = turn_order(&live).last().copied() else {
            return Err(anyhow!("There's no message to regenerate yet. Send one first."));
        };
        let (_, message) = self
            .inner
            .store
            .turn_started_message(thread_id, source_turn)?
            .ok_or_else(|| anyhow!("There's no message to regenerate yet. Send one first."))?;
        let session_restarted = !self.inner.sessions.lock().await.contains_key(&thread_id)
            && !self.inner.retained_sessions.lock().await.keys().any(|(id, _)| *id == thread_id);
        if session_restarted {
            // Surfaced before the new turn starts, on the turn it follows.
            self.emit(
                thread_id,
                Some(source_turn),
                EventPayload::ProviderNotice {
                    level: NoticeLevel::Info,
                    text: "Koko restarted the session for this reply.".into(),
                    data: None,
                    problem: None,
                },
            )?;
        }
        // An explicit retry sends the same turn again as it was: even after a
        // request-too-large rejection it is not converted into a handoff.
        let (turn_id, message_id, admission) = self
            .send_with_id_recovering(
                thread_id,
                Uuid::now_v7(),
                message,
                SendOptions { queued: false, retryable: false, interaction_override: None, recover_oversized: false },
            )
            .await?;
        if admission == Admission::Started {
            self.inner.regenerating.lock().await.insert(thread_id, (turn_id, message_id, session_restarted));
        }
        Ok(methods::ThreadsRegenerateResult { turn_id, message_id, session_restarted })
    }

    /// The thread, if nothing is running in it that a rewind would pull the files from under.
    fn ensure_revertible(&self, thread_id: ThreadId) -> Result<Thread> {
        let thread = self.inner.store.thread_get(thread_id)?.ok_or_else(|| anyhow!("thread not found"))?;
        if matches!(thread.status, ThreadStatus::Running | ThreadStatus::AwaitingApproval) {
            return Err(anyhow!("thread is busy; interrupt it first"));
        }
        if self.inner.store.runtime_tasks_for_thread(thread_id)?.iter().any(|task| task.status.is_active()) {
            return Err(anyhow!("background work is active; stop it before rewinding"));
        }
        // Queued follow-ups, including ones queued from another device that
        // this client has not seen, must survive an edit-from-here: a rewind
        // would leave them to dispatch into the rewound conversation, ahead
        // of the edited message. Refuse here, where the daemon sees the
        // whole queue, and let the person handle the queue first (#197).
        if !self.inner.store.queue_list(Some(thread_id))?.is_empty() {
            return Err(anyhow!("Queued follow-ups are waiting in this thread. Handle the queue first, then edit."));
        }
        Ok(thread)
    }

    /// `@Computer` and `@Browser`: warm the driver or the browser, and in a chat whose process started before the tools
    /// were available, close the idle process so this turn resumes with them.
    /// The thread is already Running for this turn, so only the process's own
    /// work counts as busy.
    async fn prepare_for_mentioned_tools(&self, thread: &Thread, message: &UserMessage) {
        let mentions = (crate::computer::ComputerUse::mentions(message), crate::browser_use::BrowserUse::mentions(message));
        if mentions == (false, false) {
            return;
        }
        let Ok(restrictions) = self.native_tool_restrictions(thread) else { return };
        let computer = mentions.0 && self.computer_tools_offered(thread, &restrictions);
        let browser = mentions.1 && self.browser_tools_offered(thread, &restrictions);
        if computer {
            self.inner.computer.prewarm();
        }
        if browser && self.inner.browser.locally_offerable() {
            self.inner.browser.prewarm();
        }
        let (live, barrier) = {
            let mut sessions = self.inner.sessions.lock().await;
            let Some(live) = sessions.get(&thread.id).cloned() else { return };
            let missing = (computer && !live.computer_tools) || (browser && !live.browser_tools);
            if !missing
                || live.turn.lock().await.is_some()
                || live.tasks.lock().await.values().any(|task| task.status.is_active())
                || !live.pending.lock().await.is_empty()
            {
                return;
            }
            // Barrier under the sessions lock, before removal: the spawn in
            // `ensure_session` waits on it (bounded by `RELEASE_WAIT`)
            // instead of this pre-delivery step hanging on a close that
            // never finishes.
            let barrier = self.begin_release(thread.id);
            sessions.remove(&thread.id);
            live.mark_released();
            self.revoke_native_session(&live);
            (live, barrier)
        };
        self.spawn_released_close(
            thread.id,
            vec![live],
            barrier,
            "closing a session without the mentioned tools failed",
            Some(SessionReleaseReason::Manual),
        );
    }

    async fn ensure_session(&self, thread: &Thread) -> Result<(Arc<LiveSession>, bool)> {
        let (live, reused, _) = self.ensure_session_reporting(thread, None).await?;
        Ok((live, reused))
    }

    /// [`Self::ensure_session`], also reporting how a prewarmed draft
    /// session (`prewarm.rs`) related to this start, for the turn-startup
    /// timing log. When `startup_turn` is set, emits transient
    /// `threads.session_progress` notifications only if this call actually
    /// waits for a provider process to start or wake up.
    async fn ensure_session_reporting(
        &self,
        thread: &Thread,
        startup_turn: Option<TurnId>,
    ) -> Result<(Arc<LiveSession>, bool, prewarm::PrewarmOutcome)> {
        let migrated = self.migrate_cursor_model(thread.clone())?;
        let thread = &migrated;
        let mut prewarm_outcome = prewarm::PrewarmOutcome::None;
        let expected = self.session_identity(thread)?;
        let current = self.inner.sessions.lock().await.get(&thread.id).cloned();
        // A released session still in the map (its close failed, or a late
        // cleanup has not removed it) must never be reused: sending into it
        // would quarantine the thread behind a dead process. Evict only that
        // exact session, never a replacement a racing start installed.
        let current = match current {
            Some(live) if live.is_released() => {
                let mut sessions = self.inner.sessions.lock().await;
                if sessions.get(&thread.id).is_some_and(|current| Arc::ptr_eq(current, &live)) {
                    sessions.remove(&thread.id);
                }
                None
            }
            current => current,
        };
        if let Some(live) = current {
            let identity = self.inner.store.meta_get(&format!("live_identity:{}", thread.id))?;
            // A process on a broken model catalog fails every turn the same
            // way: retire it (background work keeps it retained) and rebuild.
            if !live.catalog_broken.load(Ordering::Relaxed) {
                if identity.as_deref().is_none_or(|identity| identity == expected) {
                    return Ok((live, true, prewarm_outcome));
                }
                if self.switch_live_target(thread, &live, identity.as_deref()).await? {
                    return Ok((live, true, prewarm_outcome));
                }
            }
            self.retire_or_close_session(thread.id, live, identity.unwrap_or_default()).await?;
        }
        // A retained process on a broken catalog stays retained for its
        // background work; it is never handed a turn again.
        let retained = {
            let mut retained = self.inner.retained_sessions.lock().await;
            let key = (thread.id, LiveSession::retained_identity(&expected, thread.provider.kind, thread.provider_session_id.as_deref()));
            match retained.get(&key) {
                Some((_, live)) if live.catalog_broken.load(Ordering::Relaxed) => None,
                _ => retained.remove(&key),
            }
        };
        if let Some((owner, live)) = retained {
            if owner == thread.provider && !live.is_released() {
                live.retained.store(false, Ordering::Relaxed);
                self.inner.sessions.lock().await.insert(thread.id, live.clone());
                let recorded = (|| -> Result<()> {
                    self.inner.store.meta_set_many(&[
                        (&format!("live_fingerprint:{}", thread.id), &self.environment_fingerprint(thread)?),
                        (&format!("live_identity:{}", thread.id), &expected),
                        (&format!("live_owner:{}", thread.id), &serde_json::to_string(&thread.provider)?),
                    ])?;
                    self.record_live_target(thread)
                })();
                if let Err(error) = recorded {
                    // Do not leave a half-recorded session installed: the next
                    // send starts clean instead of reusing it under a stale
                    // identity. Claim it and register the barrier under the
                    // sessions lock, close in the background, and return the
                    // store error at once instead of hanging on the close.
                    let barrier = {
                        let mut sessions = self.inner.sessions.lock().await;
                        let barrier = self.begin_release(thread.id);
                        if sessions.get(&thread.id).is_some_and(|current| Arc::ptr_eq(current, &live)) {
                            sessions.remove(&thread.id);
                        }
                        live.mark_released();
                        self.revoke_native_session(&live);
                        barrier
                    };
                    self.spawn_released_close(thread.id, vec![live], barrier, "half-recorded retained session did not close cleanly", None);
                    return Err(error);
                }
                return Ok((live, true, prewarm_outcome));
            }
            // A retained process that will not close must not hang this
            // send forever: it is already out of the map, so register the
            // barrier and close in the background. The spawn below waits
            // on the barrier, bounded by `RELEASE_WAIT`, and fails with a
            // clear reason instead of starting beside the hung process.
            let barrier = self.begin_release(thread.id);
            live.mark_released();
            self.revoke_native_session(&live);
            self.spawn_released_close(thread.id, vec![live], barrier, "retained session did not close cleanly", None);
        }
        let waiting = self.releasing().get(&thread.id).cloned().unwrap_or_default();
        // A prewarmed draft session (`prewarm.rs`) is adopted only for the
        // first turn it predicted: no native session to resume, no rewind
        // to fork, and a start identical to the prediction. Anything else
        // discards it and starts normally below.
        if waiting.is_empty() && thread.provider_session_id.is_none() && !self.inner.pending_rewinds.lock().await.contains_key(&thread.id) {
            let (adopted, outcome) = self.adopt_prewarm(thread, startup_turn).await;
            prewarm_outcome = outcome;
            if let Some(live) = adopted {
                return Ok((live, true, prewarm_outcome));
            }
        } else if !waiting.is_empty() {
            if let Some(turn_id) = startup_turn {
                let phase = if thread.provider_session_id.is_some() {
                    methods::SessionStartupPhase::Waking
                } else {
                    methods::SessionStartupPhase::Starting
                };
                self.begin_session_startup(thread, turn_id, phase);
            }
            // Bounded: a close that never finishes must fail this turn with a
            // clear reason instead of hanging every later send behind it.
            Self::wait_for_release(waiting, RELEASE_WAIT).await?;
            if thread.provider_session_id.is_none() && !self.inner.pending_rewinds.lock().await.contains_key(&thread.id) {
                let (adopted, outcome) = self.adopt_prewarm(thread, startup_turn).await;
                prewarm_outcome = outcome;
                if let Some(live) = adopted {
                    return Ok((live, true, prewarm_outcome));
                }
            } else if self.inner.prewarms.lock().await.contains_key(&thread.id) {
                let this = self.clone();
                let thread_id = thread.id;
                tokio::spawn(async move { this.discard_prewarm(thread_id, "the thread already has a session").await });
            }
        } else if self.inner.prewarms.lock().await.contains_key(&thread.id) {
            let this = self.clone();
            let thread_id = thread.id;
            tokio::spawn(async move { this.discard_prewarm(thread_id, "the thread already has a session").await });
        }
        if let Some(turn_id) = startup_turn {
            let phase = if thread.provider_session_id.is_some() {
                methods::SessionStartupPhase::Waking
            } else {
                methods::SessionStartupPhase::Starting
            };
            self.begin_session_startup(thread, turn_id, phase);
        }
        let rewind = self.inner.pending_rewinds.lock().await.remove(&thread.id);
        let rewinding = rewind.is_some();
        let native_fork = rewinding
            && thread.forked_from.as_ref().is_some_and(|lineage| lineage.conversation == ForkConversation::Native)
            && self.inner.store.meta_get(&format!("fork_native:{}", thread.id)).ok().flatten().as_deref() == Some("1");
        match self.spawn_session_retrying(thread, rewind).await {
            Ok(live) => {
                if native_fork {
                    let _ = self.inner.store.meta_set(&format!("fork_native:{}", thread.id), "");
                }
                Ok((live, false, prewarm_outcome))
            }
            Err(error) if native_fork => {
                // The provider could not fork its session at the boundary.
                // The fork keeps its copied transcript and continues from it
                // instead of failing the send; the lineage says so.
                let mut fallback = thread.clone();
                fallback.provider_session_id = None;
                if let Some(lineage) = &mut fallback.forked_from {
                    lineage.conversation = ForkConversation::Reconstructed;
                }
                self.inner.store.meta_set(&format!("fork_native:{}", thread.id), "")?;
                if let Some(handoff) = self.inner.store.meta_get(&format!("fork_handoff:{}", thread.id))? {
                    self.inner.store.meta_set(&format!("handoff:{}", thread.id), &handoff)?;
                }
                let fallback = self.update_thread(fallback)?;
                self.save_account_binding(&fallback)?;
                self.emit(
                    thread.id,
                    None,
                    EventPayload::ProviderNotice {
                        text: "The provider couldn't fork its session, so this thread continues from the copied transcript.".into(),
                        level: NoticeLevel::Info,
                        data: None,
                        problem: None,
                    },
                )?;
                self.spawn_session_retrying(&fallback, None).await.map(|live| (live, false, prewarm_outcome)).map_err(|_| error)
            }
            // Muse can't cut a conversation after it was compacted. A fresh session takes the kept turns instead.
            Err(error)
                if rewinding
                    && thread.provider.kind == ProviderKind::Muse
                    && matches!(error.downcast_ref(), Some(koko_drivers::DriverError::Unsupported(_))) =>
            {
                let events = self.inner.store.events_for_thread(thread.id)?;
                let Some(to_turn_id) = events.iter().rev().find_map(|event| match &event.payload {
                    EventPayload::WorkspaceReverted { to_turn_id, .. } => Some(*to_turn_id),
                    _ => None,
                }) else {
                    return Err(error);
                };
                let mut fallback = thread.clone();
                fallback.provider_session_id = None;
                self.set_rewind_handoff(thread.id, to_turn_id)?;
                let fallback = self.update_thread(fallback)?;
                self.save_account_binding(&fallback)?;
                self.emit(
                    thread.id,
                    None,
                    EventPayload::ProviderNotice {
                        text: "Muse Code couldn't go back in its own conversation, so it continues from a copy of the messages before this point."
                            .into(),
                        level: NoticeLevel::Info,
                        data: None,
                        problem: None,
                    },
                )?;
                self.spawn_session_retrying(&fallback, None).await.map(|live| (live, false, prewarm_outcome)).map_err(|_| error)
            }
            Err(error) => Err(error),
        }
    }

    /// Register a close barrier for `thread_id`. The returned receiver is
    /// the barrier's identity: hand it to [`Self::finish_release`] once the
    /// process is closed, then drop the sender to wake waiting sends.
    /// Barriers accumulate instead of replacing each other, so overlapping
    /// releases each hold the next spawn until their own close lands.
    pub(super) fn begin_release(&self, thread_id: ThreadId) -> (tokio::sync::watch::Sender<()>, tokio::sync::watch::Receiver<()>) {
        let (done, waiting) = tokio::sync::watch::channel(());
        self.releasing().entry(thread_id).or_default().push(waiting.clone());
        (done, waiting)
    }

    /// The barrier map, locked briefly: registering and clearing a barrier
    /// never waits, so callers can do it under the sessions or command lock
    /// without holding either across an await.
    fn releasing(&self) -> std::sync::MutexGuard<'_, HashMap<ThreadId, Vec<tokio::sync::watch::Receiver<()>>>> {
        self.inner.releasing.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Clear only the barrier `waiting` identifies; a newer release of the
    /// same thread keeps holding its own barrier.
    pub(super) fn finish_release(&self, thread_id: ThreadId, waiting: &tokio::sync::watch::Receiver<()>) {
        let mut releasing = self.releasing();
        if let Some(barriers) = releasing.get_mut(&thread_id) {
            barriers.retain(|barrier| !barrier.same_channel(waiting));
            if barriers.is_empty() {
                releasing.remove(&thread_id);
            }
        }
    }

    /// Close already-removed sessions in the background under a barrier the
    /// caller registered with [`Self::begin_release`] while claiming them.
    /// Pre-delivery steps (a computer-tools restart, a background-copy
    /// switch) must not hang on a close that never finishes: the next
    /// spawn waits on the barrier in `ensure_session`, bounded by
    /// `RELEASE_WAIT`, and fails that send with a clear reason instead.
    /// The barrier clears only once every close has actually finished, so
    /// a slow close still holds the next writer until it lands.
    fn spawn_released_close(
        &self,
        thread_id: ThreadId,
        lives: Vec<Arc<LiveSession>>,
        barrier: (tokio::sync::watch::Sender<()>, tokio::sync::watch::Receiver<()>),
        context: &'static str,
        released_reason: Option<SessionReleaseReason>,
    ) {
        let (done, waiting) = barrier;
        let this = self.clone();
        tokio::spawn(async move {
            let closes = lives.iter().map(|live| live.session.close());
            for result in futures::future::join_all(closes).await {
                if let Err(error) = result {
                    tracing::debug!(%error, %thread_id, "{context}");
                }
            }
            if let Some(reason) = released_reason {
                let _ = this.emit(thread_id, None, EventPayload::ProviderSessionReleased { reason });
            }
            this.finish_release(thread_id, &waiting);
            drop(done);
        });
    }

    /// Wait for every previous session's close barrier, bounded by `limit`
    /// for the whole wait, not per barrier.
    async fn wait_for_release(waiting: Vec<tokio::sync::watch::Receiver<()>>, limit: Duration) -> Result<()> {
        let waits = waiting.into_iter().map(|mut barrier| async move {
            let _ = barrier.changed().await;
        });
        match tokio::time::timeout(limit, futures::future::join_all(waits)).await {
            Ok(_) => Ok(()),
            Err(_) => Err(anyhow!("The previous agent process for this thread is still closing. Send your message again in a moment.")),
        }
    }

    /// Start a session, retrying a transient start failure with backoff so a
    /// provider that dies or breaks its handshake at startup does not fail
    /// the waiting turn on the first attempt. Deterministic failures (a
    /// missing binary, an explained problem) surface at once, and the final
    /// error is the last attempt's, unchanged.
    async fn spawn_session_retrying(&self, thread: &Thread, rewind: Option<RewindPoint>) -> Result<Arc<LiveSession>> {
        let mut attempt = 0;
        loop {
            match self.spawn_session(thread, rewind.clone()).await {
                Ok(live) => return Ok(live),
                Err(error) => {
                    let transient = error.downcast_ref::<koko_drivers::DriverError>().is_some_and(|error| error.is_transient_start());
                    if !transient || attempt + 1 >= SPAWN_ATTEMPTS {
                        return Err(error);
                    }
                    let backoff = spawn_backoff(attempt);
                    tracing::warn!(
                        thread_id = %thread.id,
                        attempt = attempt + 1,
                        backoff_ms = backoff.as_millis() as u64,
                        %error,
                        "provider failed to start; retrying after backoff"
                    );
                    tokio::time::sleep(backoff).await;
                    attempt += 1;
                }
            }
        }
    }

    async fn spawn_session(&self, thread: &Thread, rewind: Option<RewindPoint>) -> Result<Arc<LiveSession>> {
        let detached = self.spawn_detached(thread, rewind, true).await?;
        self.install_session(thread, detached).await
    }

    /// Spawn a session without installing it: no live-session record, no
    /// entry in the session map, and no event pump, so provider events wait
    /// in the driver's channel. A prewarmed draft session (`prewarm.rs`)
    /// sits detached until its first turn adopts it through
    /// [`Self::install_session`]; `announce` is false there, because a
    /// notice has no thread to land in yet.
    async fn spawn_detached(&self, thread: &Thread, rewind: Option<RewindPoint>, announce: bool) -> Result<DetachedSession> {
        let driver = self
            .inner
            .drivers
            .get(thread.provider.kind)
            .ok_or_else(|| anyhow!("provider {} is not available in this build", thread.provider.kind))?;
        let project = self.inner.store.project_get(thread.project_id)?.ok_or_else(|| anyhow!("Project not found"))?;
        // A free chat starts only in its own folder (or the legacy shared
        // root); a folder escaping the root is refused before any spawn.
        let session_cwd =
            if is_free_chat_project(thread.project_id) { self.validate_free_chat_cwd(thread)? } else { PathBuf::from(&thread.cwd) };
        let mut provider_settings =
            crate::settings::provider_settings(&self.inner.settings.get(), thread.provider.kind, Some(&project.path));
        provider_settings.env = self.account_environment(thread)?;
        // An account that signs in through the login broker (S4) borrows its login for this session.
        let borrowed_handle = self.borrowed_login(thread, &mut provider_settings.env).await?;
        let mut profile_binding = None;
        if thread.provider.kind == ProviderKind::Omp && thread.provider.instance == "default" {
            // A resumed chat must keep the profile that owns its native session,
            // even after project defaults change or the daemon releases it at idle.
            let key = format!("omp_profile:{}", thread.id);
            let profile = match self.inner.store.meta_get(&key)? {
                Some(profile) => profile,
                None => koko_drivers::omp_profile::resolve(&provider_settings.env)?,
            };
            provider_settings.env.insert("OMP_PROFILE".into(), profile.clone());
            profile_binding = Some((key, profile));
        }
        // Only the folders the project still holds, never wider than the thread was given (#997).
        let roots = thread_roots::effective(thread, &project);
        if let Some(refusal) = thread_roots::launch_refusal(thread.provider.kind, thread.permission_mode, &roots) {
            return Err(anyhow!(refusal));
        }
        let additional_dirs = roots
            .iter()
            .map(|root| koko_drivers::AdditionalDir {
                path: PathBuf::from(&root.effective_path),
                writable: root.access == koko_protocol::RootAccess::ReadWrite,
            })
            .collect();
        let session_instance_id = Uuid::now_v7();
        let restrictions = self.native_tool_restrictions(thread)?;
        if thread.coordinator_project_id.is_some() {
            self.refresh_project_map(thread.project_id).await;
            self.record_first_session_heads(thread).await;
        }
        if !is_free_chat_project(thread.project_id) {
            // The notes index states which notes may be outdated; check them off the runtime first.
            self.warm_stale_flags(thread.project_id).await;
        }
        let instructions = self.session_instructions(thread)?;
        let brief_revision = instructions.as_ref().map(|instructions| instructions.brief_revision);
        let lead_settings = instructions.as_ref().and_then(|instructions| instructions.lead_settings.clone());
        let coordinator_instructions = instructions.map(|instructions| instructions.text);
        let computer_tools = self.computer_tools_offered(thread, &restrictions);
        let browser_tools = self.browser_tools_offered(thread, &restrictions);
        // Antigravity reaches the gateway through the one global `koko` MCP entry (`koko
        // mcp-bridge`), which reads this session's endpoint and credential from the environment
        // of each turn. Without that entry, or with the setting off, it gets no tools and no
        // gateway session; its guide is then rendered from an empty tool list so it never
        // describes a tool `agy` cannot call. The driver puts the guide at the top of the
        // conversation's first prompt either way.
        let antigravity_tools = if thread.provider.kind == ProviderKind::Antigravity && self.inner.native_tools.is_some() {
            self.antigravity_tools_ready(thread, announce).await
        } else {
            false
        };
        // MCP gateway servers in this thread's scope (#201), started now. Their tools follow Koko's own
        // in the session's list; a server that does not start is left out rather than delaying the turn.
        let gateway_tools = if self.inner.native_tools.is_some() && thread.provider.kind != ProviderKind::Antigravity {
            let (tools, failed) = self.inner.mcp_gateway.session_start(thread, crate::mcp_gateway::MAX_SESSION_TOOLS).await;
            // Say which servers the session started without, in the thread, instead of only in the
            // log. A prewarm has no thread row to carry it; the real first turn starts again and says it.
            if announce
                && let Some(text) = crate::mcp_gateway::left_out_notice(&failed)
                && let Err(error) = self.emit(
                    thread.id,
                    None,
                    EventPayload::ProviderNotice { level: NoticeLevel::Warning, text, data: None, problem: None },
                )
            {
                tracing::warn!(thread_id = %thread.id, %error, "could not record which MCP servers a session started without");
            }
            tools
        } else {
            Vec::new()
        };
        let native_tool_bridge = if thread.provider.kind == ProviderKind::Antigravity && !antigravity_tools {
            let guide = self.agent_guide(thread, &[], &restrictions);
            (guide.is_some() || coordinator_instructions.is_some()).then(|| koko_drivers::NativeToolBridge {
                stdio_command: None,
                server_name: "koko".into(),
                endpoint: None,
                authorization: None,
                coordinator_instructions: coordinator_instructions.clone(),
                guide,
                tools: Vec::new(),
                restrictions: restrictions.clone(),
            })
        } else {
            self.inner
                .native_tools
                .as_ref()
                .map(|gateway| {
                    let mut tools = crate::app_tools::native_tool_definitions();
                    // Privacy permissions are a macOS thing.
                    tools.retain(|tool| cfg!(target_os = "macos") || tool.name != PERMISSION_REQUEST_TOOL);
                    if thread.coordinator_project_id.is_some() {
                        // Only the project Coordinator is offered the git tool.
                        tools.push(crate::lead_git::tool_definition());
                    }
                    if self.computer_available(thread) {
                        tools.extend(crate::computer::ComputerUse::tool_definitions());
                    }
                    if self.browser_available(thread) {
                        tools.extend(crate::browser_use::BrowserUse::tool_definitions());
                    }
                    if thread.coordinator_project_id.is_some() {
                        tools.extend(lead_proposals::tool_definitions());
                    }
                    if self.inner.pals.link_of(thread.id).is_some_and(|(pal_id, _)| self.inner.pals.memory_enabled(pal_id)) {
                        tools.push(crate::pal_memory::tool_definition());
                    }
                    self.offer_machine_tools(thread, &mut tools);
                    let guide = self.agent_guide(thread, &tools, &restrictions);
                    let room = crate::mcp_gateway::MAX_SESSION_TOOLS.saturating_sub(tools.len());
                    tools.extend(gateway_tools.into_iter().take(room));
                    gateway.register_coordinator(thread.id, session_instance_id, tools, restrictions, coordinator_instructions, guide)
                })
                .transpose()?
        };
        // Claude Code gives up on an MCP tool call after about a minute, which would end a
        // sign-in, a permission request or a question with a deadline while the user is
        // still deciding. The daemon bounds every call itself (the longest waits are a few
        // hours), so leave the limit to it unless the user set their own. Newer Claude Code
        // also aborts a call with no progress for 5 min; the `timeout` of Koko's own server
        // entry (`claude.rs`) lifts that for Koko alone. `CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT`
        // stays unset: it would let every other MCP server of the user hang a turn for hours.
        if thread.provider.kind == ProviderKind::ClaudeCode && !provider_settings.env.contains_key("MCP_TOOL_TIMEOUT") {
            provider_settings.env.insert("MCP_TOOL_TIMEOUT".into(), "21600000".into());
        }
        // A delegated child is its own Claude session, so Claude Code would give it the main
        // conversation's cache length (one hour on a subscription, which costs more to write).
        // Give it the user's `subagentPromptCacheTtl` instead, as a native subagent would get;
        // an explicit `CLAUDE_CODE_PROMPT_CACHE_TTL` on the account still wins.
        if thread.provider.kind == ProviderKind::ClaudeCode
            && thread.delegation.is_some()
            && let Some(ttl) = koko_drivers::claude_context::delegated_child_cache_ttl(
                &provider_settings.env.iter().map(|(key, value)| (key.clone(), value.clone())).collect(),
                std::path::Path::new(&thread.cwd),
            )
        {
            provider_settings.env.insert(koko_drivers::claude_context::CACHE_TTL_ENV.into(), ttl.into());
        }
        // Commands in the session can ask for a password through a private card.
        // Codex runs commands in a sandbox that can't reach the daemon outside
        // Full access, so it only gets the helper there.
        // Every process the session starts carries its thread, so Koko can find what a thread left running even
        // after it daemonized (`settle`).
        provider_settings.env.insert(crate::settle::THREAD_MARKER.into(), thread.id.to_string());
        let askpass_allowed = thread.provider.kind != ProviderKind::Codex || thread.permission_mode == PermissionMode::FullAccess;
        if askpass_allowed && let Some(env) = self.askpass_env(thread.id, session_instance_id) {
            provider_settings.env.extend(env);
        }
        // A page a command opens waits in the thread for the user (`browser_open.rs`), under the same
        // limit: outside Full access Codex's sandbox can't reach the daemon, and the page stays in its output.
        if askpass_allowed
            && let Some(env) = self.browser_env(thread.id, session_instance_id, provider_settings.env.get("PATH").map(String::as_str))
        {
            provider_settings.env.extend(env);
        }
        // Cursor, Antigravity and Grok Build have no system channel: the block rides in the conversation, once.
        let resume_lacks_instructions = match &thread.provider_session_id {
            Some(id) if carries_instructions_in_conversation(thread.provider.kind) && rewind.is_none() => {
                self.inner.store.meta_get(&instructions_key(id))?.is_none()
            }
            _ => false,
        };
        let instructions_unconfirmed = carries_instructions_in_conversation(thread.provider.kind)
            && (thread.provider_session_id.is_none() || resume_lacks_instructions)
            && native_tool_bridge.as_ref().is_some_and(|bridge| bridge.provider_instructions().is_some());
        // Whether this spawn's instructions carry the model and effort line
        // to the agent: a system channel always, a conversation channel only
        // when the block goes into this conversation for the first time.
        let instructions_carry_identity = native_tool_bridge.as_ref().is_some_and(|bridge| bridge.provider_instructions().is_some())
            && (!carries_instructions_in_conversation(thread.provider.kind)
                || thread.provider_session_id.is_none()
                || resume_lacks_instructions);
        // Cursor's account host reuses the daemon catalog; old entries lacking
        // native max-mode metadata deliberately fall back to one SDK discovery.
        if thread.provider.kind == ProviderKind::Cursor
            && let Some((statuses, _)) = self.inner.provider_catalogs.last_known(&thread.project_id.to_string())
            && let Some(status) = statuses.iter().find(|status| status.kind == ProviderKind::Cursor)
        {
            let settings = self.inner.settings.get();
            let provider = settings.providers.get(&ProviderKind::Cursor).cloned().unwrap_or_default();
            if thread.provider.instance == crate::provider_accounts::resolve(&provider, Some(&project.path), None) {
                provider_settings.env.insert("KOKO_CURSOR_CATALOG".into(), serde_json::to_string(&status.models)?);
            }
        }
        // Codex allows only one writer per native conversation. When a local
        // process still owns it for background work, fork the saved history
        // under a new native ID while keeping the same Koko thread.
        let fork_for_background = rewind.is_none()
            && thread.provider.kind == ProviderKind::Codex
            && thread.provider_session_id.is_some()
            && self.inner.retained_sessions.lock().await.iter().any(|((id, _), (owner, live))| {
                *id == thread.id
                    && owner.kind == ProviderKind::Codex
                    && *live.native_session_id.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) == thread.provider_session_id
            });
        let fork = rewind.is_some() || fork_for_background;
        let config = SessionConfig {
            cwd: session_cwd,
            model: thread.model.clone(),
            effort: thread.effort.clone(),
            permission_mode: thread.permission_mode,
            resume_session_id: thread.provider_session_id.clone(),
            resume_lacks_instructions,
            fork,
            rewind,
            binary: provider_settings.binary.map(PathBuf::from),
            env: provider_settings.env.into_iter().collect(),
            native_tool_bridge,
            compaction: self.compaction_launch(&thread.provider),
            additional_dirs,
        };
        let spawned = driver.spawn(config).await;
        // The drivers resolved the lent login's handle while spawning; nothing needs it afterwards.
        if let Some(handle) = &borrowed_handle {
            koko_drivers::login_lend::unregister(handle);
        }
        let SpawnedSession { session, events } = match spawned {
            Ok(spawned) => spawned,
            Err(error) => {
                if let Some(gateway) = &self.inner.native_tools {
                    gateway.revoke(session_instance_id);
                }
                return Err(error.into());
            }
        };
        let live = Arc::new(LiveSession {
            session_instance_id,
            native_session_id: std::sync::Mutex::new(if fork { None } else { thread.provider_session_id.clone() }),
            session,
            computer_tools,
            browser_tools,
            last_activity: std::sync::Mutex::new(SessionActivityTime::now()),
            released: AtomicBool::new(false),
            provider_ready: AtomicBool::new(false),
            retained: AtomicBool::new(false),
            catalog_broken: AtomicBool::new(false),
            stop_cleanup: AtomicBool::new(false),
            turn: Mutex::new(None),
            continuation: Mutex::new(None),
            turn_ready: tokio::sync::Notify::new(),
            last_turn_id: Mutex::new(None),
            tasks: Mutex::new(HashMap::new()),
            task_aliases: Mutex::new(HashMap::new()),
            deferred_checkpoints: Mutex::new(HashSet::new()),
            pending: Mutex::new(HashMap::new()),
            daemon_approvals: Mutex::new(HashMap::new()),
            app_tool_requests: Mutex::new(HashSet::new()),
            app_tool_permits: Arc::new(Semaphore::new(crate::app_tools::MAX_CONCURRENT_REQUESTS)),
            mcp_context_offered: Default::default(),
            brief_revision: Mutex::new(None),
            lead_settings: Mutex::new(None),
            context_usage: std::sync::Mutex::new(None),
            compaction_breaker: Default::default(),
            instructions_unconfirmed: AtomicBool::new(instructions_unconfirmed),
            steers: SteerTracker::default(),
            pump_health: Default::default(),
        });
        // A failed executable launch must not pin a profile before a session
        // exists. If pinning fails, close in the background under a barrier
        // and return the store error at once instead of hanging on a close
        // that never finishes.
        if let Some((key, profile)) = profile_binding
            && let Err(error) = self.inner.store.meta_set(&key, &profile)
        {
            if let Some(gateway) = &self.inner.native_tools {
                gateway.revoke(session_instance_id);
            }
            let barrier = self.begin_release(thread.id);
            live.mark_released();
            self.revoke_native_session(&live);
            self.spawn_released_close(thread.id, vec![live], barrier, "unpinned session did not close cleanly", None);
            return Err(error);
        }
        Ok(DetachedSession { live, events, brief_revision, lead_settings, instructions_carry_identity })
    }

    /// Install a detached session as `thread`'s live session: record its
    /// identity, enter it in the session map, and start its event pump.
    /// Buffered provider events (a prewarm's session binding) are pumped in
    /// order from here, exactly as a session spawned for the turn would
    /// deliver them.
    async fn install_session(&self, thread: &Thread, detached: DetachedSession) -> Result<Arc<LiveSession>> {
        let DetachedSession { live, events, brief_revision, lead_settings, instructions_carry_identity } = detached;
        self.identity_spawned(thread, &live, instructions_carry_identity);
        // Seed the pump's recent-removed set from the stored log, so output
        // a resumed session replays for a rewound turn is still recognised
        // after a daemon restart. Best effort: the transcript fold over the
        // stored log remains the durable guard.
        match self.inner.store.removed_turn_ids_for_thread(thread.id) {
            Ok(removed) if !removed.is_empty() => self.record_removed_turns(thread.id, &removed),
            Ok(_) => {}
            Err(error) => tracing::warn!(thread_id = %thread.id, %error, "could not seed rewound turns for this session"),
        }
        let recorded = (|| -> Result<()> {
            self.inner.store.meta_set_many(&[
                (&format!("live_fingerprint:{}", thread.id), &self.environment_fingerprint(thread)?),
                (&format!("live_identity:{}", thread.id), &self.session_identity(thread)?),
                (&format!("live_owner:{}", thread.id), &serde_json::to_string(&thread.provider)?),
            ])?;
            self.record_live_target(thread)
        })();
        if let Err(error) = recorded {
            // The process exists but was never installed: close it instead of
            // leaking an orphan that holds the conversation's writer lock and
            // quarantines every later send. Close in the background under a
            // barrier and return the store error at once, so a close that
            // never finishes cannot hang this send.
            let barrier = self.begin_release(thread.id);
            live.mark_released();
            self.revoke_native_session(&live);
            self.spawn_released_close(thread.id, vec![live], barrier, "unrecorded session did not close cleanly", None);
            return Err(error);
        }
        *live.brief_revision.lock().await = brief_revision;
        *live.lead_settings.lock().await = lead_settings;
        self.inner.sessions.lock().await.insert(thread.id, live.clone());
        let this = self.clone();
        let thread_id = thread.id;
        let pump_live = live.clone();
        tokio::spawn(async move { this.pump(thread_id, pump_live, events).await });
        Ok(live)
    }

    /// The askpass variables for one session, when the daemon can be reached
    /// over loopback and the bundled CLI is known.
    fn askpass_env(&self, thread_id: ThreadId, session_instance_id: Uuid) -> Option<std::collections::BTreeMap<String, String>> {
        let gateway = self.inner.native_tools.as_ref()?;
        let cli = crate::askpass::find_cli()?;
        let script = crate::askpass::install_script(&self.inner.paths.root, &cli).ok()?;
        let (url, token) = gateway.register_askpass(thread_id, session_instance_id)?;
        Some(crate::askpass::session_env(&script, &url, &token))
    }

    /// The browser-handoff variables for one session (`crate::browser_open`), when the daemon can be
    /// reached over loopback and the bundled CLI is known.
    fn browser_env(
        &self,
        thread_id: ThreadId,
        session_instance_id: Uuid,
        path: Option<&str>,
    ) -> Option<std::collections::BTreeMap<String, String>> {
        let gateway = self.inner.native_tools.as_ref()?;
        let cli = crate::askpass::find_cli()?;
        let dir = crate::browser_open::install_openers(&self.inner.paths.root, &cli).ok()?;
        let (url, token) = gateway.register_browser(thread_id, session_instance_id)?;
        Some(crate::browser_open::session_env(&dir, &url, &token, path))
    }

    /// A machine that is in a network with others can run tools there (design §6.3). A thread another
    /// machine started never can: it would be a second hop.
    #[inline(never)]
    fn offer_machine_tools(&self, thread: &Thread, tools: &mut Vec<koko_drivers::NativeToolDefinition>) {
        if !fork_machine::second_hop(thread) && self.remote_hub().is_some_and(|hub| !hub.targets().is_empty()) {
            crate::network::forward::offer_machine_args(tools);
            tools.push(crate::network::forward::machines_tool_definition());
            tools.push(crate::network::forward::add_to_machine_tool_definition());
        }
    }

    /// Names of the other machines where computer use is ready: online, not
    /// paused, and listing `computer.use.v1`. Empty for a thread another machine
    /// started, which may not reach a third one.
    fn computer_machines(&self, thread: &Thread) -> Vec<String> {
        self.machines_with(thread, koko_protocol::features::COMPUTER_USE_V1)
    }

    fn machines_with(&self, thread: &Thread, feature: &str) -> Vec<String> {
        let Some(hub) = self.remote_hub() else { return Vec::new() };
        let may_forward = !fork_machine::second_hop(thread) && thread.inbound.is_none();
        crate::network::forward::ready_machines(&hub.targets(), feature, may_forward)
    }

    /// The computer tools belong in this thread's sessions: this machine's are
    /// offerable, or a machine of the network has them ready and this thread may
    /// reach it.
    fn computer_available(&self, thread: &Thread) -> bool {
        self.inner.computer.offered_to(thread.provider.kind)
            || (crate::computer::ComputerUse::offered_for_remote(thread.provider.kind) && !self.computer_machines(thread).is_empty())
    }

    /// Whether a session spawned now would expose the computer-use tools.
    fn computer_tools_offered(&self, thread: &Thread, restrictions: &koko_drivers::NativeToolRestrictions) -> bool {
        self.inner.native_tools.is_some() && self.computer_available(thread) && restrictions_allow(restrictions, "koko_computer_act")
    }

    /// Whether a session spawned now would expose the browser tools.
    fn browser_tools_offered(&self, thread: &Thread, restrictions: &koko_drivers::NativeToolRestrictions) -> bool {
        self.inner.native_tools.is_some() && self.browser_available(thread) && restrictions_allow(restrictions, "koko_browser_open")
    }

    /// Whether an Antigravity session can use Koko's tools: the setting is on and the
    /// `koko` entry in `agy`'s MCP servers is present and Koko's (re-added when it
    /// is missing or points at a command that is gone). When it cannot, the thread says why.
    async fn antigravity_tools_ready(&self, thread: &Thread, announce: bool) -> bool {
        let settings = self.inner.settings.get();
        if !settings.antigravity.koko_tools {
            return false;
        }
        match crate::antigravity_mcp::turn_on(&settings).await {
            Ok(()) => true,
            Err(error) => {
                // A prewarm has no thread row to carry the notice; the real
                // first turn re-checks and announces there if it still fails.
                if !announce {
                    tracing::debug!(thread_id = %thread.id, %error, "Antigravity tools are not ready for a prewarmed session");
                    return false;
                }
                let _ = self.emit(
                    thread.id,
                    None,
                    EventPayload::ProviderNotice {
                        level: NoticeLevel::Warning,
                        text: format!("Antigravity is running without Koko's tools. {error}"),
                        data: None,
                        problem: None,
                    },
                );
                false
            }
        }
    }

    /// The "Working in Koko" guide for a session with these tools, ending
    /// with the model and effort line. Turning "Tell agents about Koko" off
    /// drops the guide; the line still rides, so the agent can always say
    /// which model and effort it is running at.
    fn agent_guide(
        &self,
        thread: &Thread,
        tools: &[koko_drivers::NativeToolDefinition],
        restrictions: &koko_drivers::NativeToolRestrictions,
    ) -> Option<String> {
        let selected = self.admitted_selection(thread).ok().flatten();
        let line = model_identity::identity_line(thread, selected.as_ref());
        if !self.inner.settings.get().tell_agents_about_koko {
            return Some(line);
        }
        let names = tools.iter().map(|tool| tool.name.as_str()).filter(|name| restrictions.permits(name));
        let guide = crate::agent_guide::render(&crate::agent_guide::GuideTools::from_names(names));
        tracing::debug!(version = crate::agent_guide::GUIDE_VERSION, bytes = guide.len(), "attaching the Koko guide to a new session");
        Some(format!("{guide}\n\n{line}"))
    }

    /// Whether another live or retained session still owns this task id.
    /// That session is the one to report on it, so a reused native id in
    /// this session must alias apart instead of adopting its task.
    async fn runtime_task_owned_elsewhere(&self, thread_id: ThreadId, live: &Arc<LiveSession>, task_id: &str) -> bool {
        let mut owners = Vec::new();
        if let Some(current) = self.inner.sessions.lock().await.get(&thread_id).cloned()
            && !Arc::ptr_eq(&current, live)
        {
            owners.push(current);
        }
        owners.extend(
            self.inner
                .retained_sessions
                .lock()
                .await
                .iter()
                .filter(|((owner, _), (_, session))| *owner == thread_id && !Arc::ptr_eq(session, live))
                .map(|(_, (_, session))| session.clone()),
        );
        for owner in owners {
            if owner.tasks.lock().await.contains_key(task_id) {
                return true;
            }
        }
        false
    }

    async fn persist_runtime_task_start(
        &self,
        thread_id: ThreadId,
        live: &Arc<LiveSession>,
        turn_id: Option<TurnId>,
        mut incoming: DriverRuntimeTask,
    ) -> Result<RuntimeTask> {
        let raw_id = incoming.id.clone();
        let alias = live.task_aliases.lock().await.get(&raw_id).cloned();
        if let Some(alias) = alias {
            incoming.id = alias;
        } else if !live.tasks.lock().await.contains_key(&raw_id)
            && let Some(stored) = self.inner.store.runtime_tasks_for_thread(thread_id)?.into_iter().find(|task| task.id == raw_id)
        {
            if self.runtime_task_owned_elsewhere(thread_id, live, &raw_id).await
                || (!stored.status.is_active() && incoming.status.is_active())
            {
                // A finished task whose id starts again is new work reusing
                // the native id, not a re-announce of the finished child.
                incoming.id = format!("native:{}:{raw_id}", live.session_instance_id);
                live.task_aliases.lock().await.insert(raw_id, incoming.id.clone());
            } else {
                // A replacement session re-announcing a child start is the
                // same child the session before it started. Reconcile the
                // stored task so the start merges onto its original turn
                // instead of aliasing to a second task under the newest turn.
                live.tasks.lock().await.entry(stored.id.clone()).or_insert(stored);
            }
        }
        if let Some(parent) = incoming.parent_id.as_mut() {
            let existing = live.task_aliases.lock().await.get(parent).cloned();
            if let Some(alias) = existing {
                *parent = alias;
            } else if !live.tasks.lock().await.contains_key(parent)
                && self.inner.store.runtime_tasks_for_thread(thread_id)?.iter().any(|task| task.id == *parent)
                && self.runtime_task_owned_elsewhere(thread_id, live, parent).await
            {
                // Native child rosters can precede their parent's start frame.
                // Reserve the owning parent's alias before linking the child.
                // A parent no other session owns is the stored task itself,
                // so the child links to it directly.
                let alias = format!("native:{}:{parent}", live.session_instance_id);
                live.task_aliases.lock().await.insert(parent.clone(), alias.clone());
                *parent = alias;
            }
        }
        let origin_turn_id = match turn_id.or(*live.last_turn_id.lock().await) {
            Some(turn_id) => turn_id,
            None => self
                .inner
                .store
                .events_for_thread(thread_id)?
                .iter()
                .rev()
                .find_map(|event| matches!(event.payload, EventPayload::TurnStarted { .. }).then_some(event.turn_id).flatten())
                .ok_or_else(|| anyhow!("provider reported a task before the thread had a turn"))?,
        };
        let now = Utc::now();
        let mut tasks = live.tasks.lock().await;
        let (task, started) = match tasks.get(&incoming.id) {
            Some(existing) => {
                let mut task = existing.clone();
                task.kind = incoming.kind;
                // Provider retries and aggregate rosters can replay a start
                // after terminal evidence. Runtime task state is monotonic.
                if task.status.is_active() || !incoming.status.is_active() {
                    task.status = incoming.status;
                }
                task.title = incoming.title;
                task.detail = incoming.detail.or(task.detail);
                task.provider_type = incoming.provider_type.or(task.provider_type);
                task.parent_id = incoming.parent_id.or(task.parent_id);
                task.tool_call_id = incoming.tool_call_id.or(task.tool_call_id);
                task.provider_thread_id = incoming.provider_thread_id.or(task.provider_thread_id);
                task.model = incoming.model.or(task.model);
                task.effort = incoming.effort.or(task.effort);
                task.backgrounded |= incoming.backgrounded;
                task.last_tool_name = incoming.last_tool_name.or(task.last_tool_name);
                task.usage = incoming.usage.or(task.usage);
                merge_task_stats(&mut task.stats, incoming.stats);
                task.capabilities = if task.status.is_active() { incoming.capabilities } else { RuntimeTaskCapabilities::default() };
                task.updated_at = now;
                if !task.status.is_active() {
                    task.completed_at.get_or_insert(now);
                }
                (task, false)
            }
            None => (
                RuntimeTask {
                    id: incoming.id,
                    thread_id,
                    origin_turn_id,
                    started_seq: 0,
                    updated_seq: 0,
                    kind: incoming.kind,
                    status: incoming.status,
                    title: incoming.title,
                    detail: incoming.detail,
                    provider_type: incoming.provider_type,
                    parent_id: incoming.parent_id,
                    tool_call_id: incoming.tool_call_id,
                    provider_thread_id: incoming.provider_thread_id,
                    model: incoming.model,
                    effort: incoming.effort,
                    backgrounded: incoming.backgrounded,
                    last_tool_name: incoming.last_tool_name,
                    usage: incoming.usage,
                    stats: incoming.stats,
                    capabilities: incoming.capabilities,
                    started_at: now,
                    updated_at: now,
                    completed_at: (!incoming.status.is_active()).then_some(now),
                },
                true,
            ),
        };
        tasks.insert(task.id.clone(), task.clone());
        drop(tasks);
        let payload = if started {
            EventPayload::RuntimeTaskStarted { task: task.clone() }
        } else if task.status.is_active() {
            EventPayload::RuntimeTaskUpdated { task: task.clone() }
        } else {
            EventPayload::RuntimeTaskCompleted { task: task.clone() }
        };
        let emitted = self.emit(thread_id, Some(task.origin_turn_id), payload)?;
        let task = match emitted.payload {
            EventPayload::RuntimeTaskStarted { task }
            | EventPayload::RuntimeTaskUpdated { task }
            | EventPayload::RuntimeTaskCompleted { task } => task,
            _ => unreachable!("runtime task emission changed payload kind"),
        };
        live.tasks.lock().await.insert(task.id.clone(), task.clone());
        if let Err(error) = self.subagent_sync(thread_id, &task, Some(live.session_instance_id)) {
            tracing::warn!(%thread_id, task_id = %task.id, %error, "could not update the subagent thread");
        }
        if !task.status.is_active() {
            self.finish_deferred_checkpoint(thread_id, live, task.origin_turn_id).await?;
        }
        Ok(task)
    }

    async fn apply_runtime_task_update(
        &self,
        thread_id: ThreadId,
        live: &Arc<LiveSession>,
        mut update: DriverRuntimeTaskUpdate,
        kind: RuntimeTaskUpdateKind,
    ) -> Result<Option<RuntimeTask>> {
        if let Some(alias) = live.task_aliases.lock().await.get(&update.id).cloned() {
            update.id = alias;
        }
        if !live.tasks.lock().await.contains_key(&update.id) {
            // A replacement session can report on a child the session before
            // it started: a live task finishing, or a stopped one resuming.
            // Reconcile the stored task onto this session so the update lands
            // on its original turn instead of vanishing. A task another live
            // session still owns is that session's to report on, so a reused
            // native id never adopts the retained owner's task.
            if !self.runtime_task_owned_elsewhere(thread_id, live, &update.id).await
                && let Some(stored) = self.inner.store.runtime_tasks_for_thread(thread_id)?.into_iter().find(|task| task.id == update.id)
            {
                live.tasks.lock().await.entry(stored.id.clone()).or_insert(stored);
            }
        }
        let mut tasks = live.tasks.lock().await;
        let Some(task) = tasks.get_mut(&update.id) else {
            tracing::debug!(thread_id = %thread_id, task_id = %update.id, "provider updated an unknown runtime task");
            return Ok(None);
        };
        let completed = kind == RuntimeTaskUpdateKind::Complete;
        let resumed = kind == RuntimeTaskUpdateKind::Resume;
        let next_status = match (update.status, completed) {
            (Some(status), true) if status.is_active() => RuntimeTaskStatus::Completed,
            (Some(status), _) => status,
            (None, true) => RuntimeTaskStatus::Completed,
            (None, false) => task.status,
        };
        if resumed || task.status.is_active() || !next_status.is_active() {
            task.status = next_status;
        }
        if let Some(title) = update.title {
            task.title = title;
        }
        if let Some(model) = update.model {
            task.model = Some(model);
        }
        if let Some(effort) = update.effort {
            task.effort = Some(effort);
        }
        if let Some(detail) = update.detail {
            task.detail = Some(detail);
        }
        if let Some(backgrounded) = update.backgrounded {
            task.backgrounded = backgrounded;
        }
        if let Some(last_tool_name) = update.last_tool_name {
            task.last_tool_name = Some(last_tool_name);
        }
        if let Some(usage) = update.usage {
            task.usage = Some(usage);
        }
        if let Some(stats) = update.stats {
            merge_task_stats(&mut task.stats, stats);
        }
        if let Some(capabilities) = update.capabilities {
            task.capabilities = capabilities;
        }
        task.updated_at = Utc::now();
        if resumed {
            task.completed_at = None;
        } else if completed || !task.status.is_active() {
            task.completed_at = Some(task.updated_at);
            task.capabilities = RuntimeTaskCapabilities::default();
        }
        let task = task.clone();
        drop(tasks);
        let payload = if resumed {
            EventPayload::RuntimeTaskStarted { task: task.clone() }
        } else if completed || !task.status.is_active() {
            EventPayload::RuntimeTaskCompleted { task: task.clone() }
        } else {
            EventPayload::RuntimeTaskUpdated { task: task.clone() }
        };
        let emitted = self.emit(thread_id, Some(task.origin_turn_id), payload)?;
        let task = match emitted.payload {
            EventPayload::RuntimeTaskStarted { task }
            | EventPayload::RuntimeTaskUpdated { task }
            | EventPayload::RuntimeTaskCompleted { task } => task,
            _ => unreachable!("runtime task emission changed payload kind"),
        };
        live.tasks.lock().await.insert(task.id.clone(), task.clone());
        if let Err(error) = self.subagent_sync(thread_id, &task, Some(live.session_instance_id)) {
            tracing::warn!(%thread_id, task_id = %task.id, %error, "could not update the subagent thread");
        }
        if !resumed && (completed || !task.status.is_active()) {
            self.finish_deferred_checkpoint(thread_id, live, task.origin_turn_id).await?;
        }
        Ok(Some(task))
    }

    async fn finish_deferred_checkpoint(&self, thread_id: ThreadId, live: &Arc<LiveSession>, turn_id: TurnId) -> Result<()> {
        let any_active = live.tasks.lock().await.values().any(|task| task.origin_turn_id == turn_id && task.status.is_active());
        if any_active || !live.deferred_checkpoints.lock().await.remove(&turn_id) {
            return Ok(());
        }
        if let Some(thread) = self.inner.store.thread_get(thread_id)? {
            self.checkpoint_after_turn(&thread, turn_id).await;
        }
        Ok(())
    }

    async fn interrupt_runtime_tasks(&self, thread_id: ThreadId, live: &Arc<LiveSession>, detail: &str) {
        self.end_runtime_tasks(thread_id, live, RuntimeTaskStatus::Interrupted, detail).await;
    }

    async fn end_runtime_tasks(&self, thread_id: ThreadId, live: &Arc<LiveSession>, status: RuntimeTaskStatus, detail: &str) {
        let ids = live.tasks.lock().await.values().filter(|task| task.status.is_active()).map(|task| task.id.clone()).collect::<Vec<_>>();
        for id in ids {
            let _ = self
                .apply_runtime_task_update(
                    thread_id,
                    live,
                    DriverRuntimeTaskUpdate { id, status: Some(status), detail: Some(detail.into()), ..Default::default() },
                    RuntimeTaskUpdateKind::Complete,
                )
                .await;
        }
    }

    /// Only call while retiring the current session behind the resume barrier.
    /// A prior broken transport may have left durable work absent from the
    /// current handle's task map. Include it in the same terminal projection.
    async fn restore_active_runtime_tasks(&self, thread_id: ThreadId, live: &Arc<LiveSession>) -> Result<()> {
        let stored = self.inner.store.runtime_tasks_for_thread(thread_id)?;
        let owners = self.inner.retained_sessions.lock().await.values().map(|(_, owner)| owner.clone()).collect::<Vec<_>>();
        let mut retained_ids = HashSet::new();
        for owner in owners {
            retained_ids.extend(owner.tasks.lock().await.keys().cloned());
        }
        let mut tasks = live.tasks.lock().await;
        for task in stored.into_iter().filter(|task| task.status.is_active() && !retained_ids.contains(&task.id)) {
            tasks.entry(task.id.clone()).or_insert(task);
        }
        Ok(())
    }

    /// Surface a pump health transition in the thread, once per
    /// transition. Best effort: the notice travels the same event path
    /// whose failure it reports, so a failed notice is only logged and
    /// never counted as another quarantined provider event.
    fn note_pump_transition(&self, thread_id: ThreadId, transition: event_pump::PumpTransition) {
        let (level, text) = match transition {
            event_pump::PumpTransition::Degraded => (
                NoticeLevel::Warning,
                "Some agent output could not be saved. The session is still running and Koko keeps retrying; a few updates may be missing.",
            ),
            event_pump::PumpTransition::Recovered => (NoticeLevel::Info, "Agent output is saving again."),
        };
        if let Err(error) = self.emit(thread_id, None, EventPayload::ProviderNotice { level, text: text.into(), data: None, problem: None })
        {
            tracing::warn!(%thread_id, %error, "could not record the event-pump health notice");
        }
    }

    /// Translate driver events into thread events until the provider exits.
    async fn pump(self, thread_id: ThreadId, live: Arc<LiveSession>, events: tokio::sync::mpsc::Receiver<DriverEvent>) {
        // The pump loop quarantines a failed event and keeps draining
        // admitted events in order (#149); Exited is terminal even when
        // the public driver handle retains a sender, because waiting for
        // channel EOF would keep that handle (and its background tasks)
        // alive forever, notably with Pi/OMP.
        let watchdog = tokio::spawn(self.clone().watch_turn_progress(thread_id, live.clone(), turn_watchdog::TICK));
        let exit = event_pump::run_event_pump(
            events,
            &live.pump_health,
            |event| {
                let this = self.clone();
                let live = live.clone();
                async move { this.handle_driver_event(thread_id, &live, event).await }
            },
            |identity, cause, count| {
                let this = self.clone();
                async move { this.inner.store.provider_event_quarantine_record(thread_id, &identity, count, &cause) }
            },
            |transition| self.note_pump_transition(thread_id, transition),
        )
        .await;
        watchdog.abort();
        let exit_error = exit.exit_error;
        let exit_code = exit.exit_code;
        // Whether the daemon closed this session on purpose, captured before
        // the cleanup below marks every retiring session released: only a
        // session already released here was closed deliberately, the rest
        // exited on their own.
        let released_before_exit = live.is_released();
        self.inner.retained_sessions.lock().await.retain(|_, (_, current)| !Arc::ptr_eq(current, &live));
        // An idle session retired for an update must not remove its replacement.
        let cleanup_barrier = {
            let mut sessions = self.inner.sessions.lock().await;
            // Forced interruption owns task and turn settlement. Other exits
            // (including shutdown/archive) still need the cleanup below.
            if live.stop_cleanup.load(Ordering::Relaxed) {
                if sessions.get(&thread_id).is_none_or(|current| Arc::ptr_eq(current, &live)) {
                    self.finish_session_startup(thread_id, None);
                }
                return;
            }
            if sessions.get(&thread_id).is_some_and(|current| Arc::ptr_eq(current, &live)) {
                let barrier = self.begin_release(thread_id);
                live.mark_released();
                sessions.remove(&thread_id);
                self.revoke_native_session(&live);
                self.finish_session_startup(thread_id, None);
                Some(barrier)
            } else {
                None
            }
        };
        if cleanup_barrier.is_some()
            && let Err(error) = self.restore_active_runtime_tasks(thread_id, &live).await
        {
            tracing::error!(%thread_id, %error, "failed to recover tasks from the exited provider");
        }
        if let Err(error) = self.drain_pending_steers(thread_id, &live, None, true, None) {
            tracing::warn!(%thread_id, %error, "failed to drain pending steers on provider exit");
        }
        let shutting_down = self.shutting_down();
        // Something outside Koko stopped the process with SIGTERM (a suspend,
        // an external supervisor): the conversation is intact and the next
        // message resumes it, so the turn ends interrupted, never failed
        // (#1083). A session Koko closed itself is not this, and neither is
        // a daemon shutdown, which has its own interrupted wording.
        let sigterm_exit = !released_before_exit && !shutting_down && self.is_sigterm_exit(thread_id, exit_code, exit_error.as_deref());
        // Tool calls this exit left with no result, for the turn error.
        let mut unknown_tools = 0;
        if !shutting_down {
            // The agent process is gone while the daemon stays up: its native
            // subagents and tool calls end failed, with the exit wording. A
            // session the daemon closed on purpose (archive, idle release),
            // or one an external SIGTERM stopped, ends them interrupted
            // instead: nobody crashed.
            let (status, detail, tool_wording, result_unknown) = if released_before_exit || sigterm_exit {
                (
                    RuntimeTaskStatus::Interrupted,
                    "The agent session ended before this work finished.",
                    "The agent ended before finishing this tool call.",
                    false,
                )
            } else {
                (RuntimeTaskStatus::Failed, open_work::AGENT_EXITED, open_work::AGENT_EXITED_TOOL, true)
            };
            match self.close_open_tool_calls(thread_id, None, false, tool_wording, result_unknown) {
                Ok(closed) if result_unknown => unknown_tools = closed,
                Ok(_) => {}
                Err(error) => {
                    tracing::warn!(%thread_id, %error, "could not close tool calls the exited agent left open");
                }
            }
            self.end_runtime_tasks(thread_id, &live, status, detail).await;
        }
        let (turn, resend) = {
            let mut turn_guard = live.turn.lock().await;
            let turn = turn_guard.take();
            // Registered while `live.turn` is held, like a failed turn's (`process_driver_event`).
            let resend = match (&turn, exit_error.as_deref()) {
                // A SIGTERM's stderr tail naming a missing conversation does
                // not make it one: the signal is the cause, and the
                // conversation resumes as it is.
                (Some(turn), Some(error)) if !sigterm_exit && !turn.completed && turn.internal.is_none() => {
                    self.plan_missing_conversation(thread_id, &live, turn.id, error, true)
                }
                _ => None,
            };
            (turn, resend)
        };
        if let Some(plan) = resend.filter(|_| !shutting_down) {
            self.run_resend(thread_id, &live, plan).await;
        } else if let Some(mut turn) = turn.filter(|t| !t.completed) {
            // A handoff turn is invisible: its rotation goes on without a handoff.
            if let Some(internal) = turn.internal.as_mut() {
                internal.finish(Err("The session exited before it wrote a handoff.".into()));
            } else if shutting_down {
                // A turn waiting on a login refresh (or the shared
                // network-edge retry) keeps its held input and retained
                // accounting through the shutdown ending (`expired_login.rs`).
                let (usage, cost_usd) = self.settle_retained_login_wait(thread_id, &mut turn);
                self.interrupt_turn_for_shutdown(thread_id, turn.id, usage, cost_usd).await;
            } else if sigterm_exit {
                let (usage, cost_usd) = self.settle_retained_login_wait(thread_id, &mut turn);
                self.interrupt_exited_turn(thread_id, &live, turn.id, usage, cost_usd).await;
            } else if !self.fail_retained_login_recovery(thread_id, &mut turn) {
                self.fail_exited_turn(thread_id, &live, turn.id, turn.pending_completion.take(), exit_error.as_deref(), unknown_tools)
                    .await;
            }
        } else if let Some(error) = exit_error.as_deref().filter(|_| !shutting_down && !sigterm_exit) {
            // No turn was waiting, but the next one would resume the same missing conversation.
            self.forget_conversation_after_exit(thread_id, error);
        }
        if let Some((done, waiting)) = cleanup_barrier {
            self.finish_release(thread_id, &waiting);
            drop(done);
        }
    }

    /// What a harness that stopped by itself means for the person, with
    /// `cause` (its stderr, an exit code) as the details only. `lost_turn`:
    /// it stopped in the middle of the person's turn.
    fn exited_problem(&self, thread_id: ThreadId, cause: Option<&str>, lost_turn: bool) -> koko_protocol::rpc::Problem {
        let kind = self.inner.store.thread_get(thread_id).ok().flatten().map(|thread| thread.provider.kind);
        match kind {
            Some(kind) => koko_drivers::failure::exited_problem(kind, cause, lost_turn),
            None => koko_protocol::rpc::Problem::new(koko_protocol::rpc::ProblemKind::Internal, cause.unwrap_or_default()).with_copy(
                "The agent stopped unexpectedly",
                "Send your message again. If it keeps happening, copy the details and report them.",
            ),
        }
    }

    /// Whether this exit is an external SIGTERM (#1083), read against the
    /// thread's own harness so another harness's words cannot name it.
    fn is_sigterm_exit(&self, thread_id: ThreadId, code: Option<i32>, error: Option<&str>) -> bool {
        match self.inner.store.thread_get(thread_id).ok().flatten() {
            Some(thread) => koko_drivers::failure::is_external_sigterm_exit(thread.provider.kind, code, error),
            None => code == Some(143),
        }
    }

    /// What an error notice from the thread's harness means, when Koko can name it.
    fn notice_problem(&self, thread_id: ThreadId, level: NoticeLevel, text: &str) -> Option<koko_protocol::rpc::Problem> {
        if level != NoticeLevel::Error {
            return None;
        }
        let kind = self.inner.store.thread_get(thread_id).ok().flatten()?.provider.kind;
        koko_drivers::failure::classify(kind, text)
    }

    /// The daemon is stopping in the middle of a turn: the turn ends as
    /// interrupted (never a guessed failure), its root tool calls close as
    /// failed, and its subagents are left for the next start to record as
    /// outcome unknown.
    async fn interrupt_turn_for_shutdown(&self, thread_id: ThreadId, turn_id: TurnId, usage: Usage, cost_usd: Option<f64>) {
        self.pal_release_queue_after_host_stop(thread_id, turn_id);
        let _ = self.close_open_tool_calls(thread_id, Some(turn_id), true, "The daemon stopped before this tool call finished.", true);
        let _ = self.emit(
            thread_id,
            Some(turn_id),
            EventPayload::TurnCompleted {
                stop_reason: StopReason::Interrupted,
                usage,
                cost_usd,
                duration_ms: 0,
                terminal_message_id: None,
                quiet: false,
            },
        );
        let _ = self.emit(
            thread_id,
            Some(turn_id),
            EventPayload::ProviderNotice {
                level: NoticeLevel::Warning,
                text: format!(
                    "Koko's daemon on {} stopped, so this turn was interrupted. Send a message to continue.",
                    crate::rpc::hostname()
                ),
                data: None,
                problem: None,
            },
        );
        if let Ok(Some(mut t)) = self.inner.store.thread_get(thread_id)
            && matches!(t.status, ThreadStatus::Running | ThreadStatus::AwaitingApproval)
        {
            t.status = ThreadStatus::Idle;
            let _ = self.update_thread(t);
        }
        self.delegation_turn_finished(
            thread_id,
            turn_id,
            delegation::TurnOutcome::Completed { stop_reason: StopReason::Interrupted, terminal_message_id: None },
        );
    }

    /// An external SIGTERM stopped the provider in the middle of a user's
    /// turn (#1083): the turn ends interrupted with a note that it will
    /// resume, no problem is published, and the thread goes idle with its
    /// conversation kept, so the next message starts a clean session on
    /// the same conversation. The pump has already closed the turn's open
    /// tool calls and subagents as interrupted.
    async fn interrupt_exited_turn(
        &self,
        thread_id: ThreadId,
        live: &Arc<LiveSession>,
        turn_id: TurnId,
        usage: Usage,
        cost_usd: Option<f64>,
    ) {
        let _ = self.resolve_finished_requests(thread_id, turn_id, live).await;
        let name = self
            .inner
            .store
            .thread_get(thread_id)
            .ok()
            .flatten()
            .map(|thread| koko_drivers::failure::label(thread.provider.kind))
            .unwrap_or("The agent");
        let _ = self.emit(
            thread_id,
            Some(turn_id),
            EventPayload::TurnCompleted {
                stop_reason: StopReason::Interrupted,
                usage,
                cost_usd,
                duration_ms: 0,
                terminal_message_id: None,
                quiet: false,
            },
        );
        let _ = self.emit(
            thread_id,
            Some(turn_id),
            EventPayload::ProviderNotice {
                level: NoticeLevel::Warning,
                text: format!(
                    "{name} stopped, so this turn was interrupted. Send a message to continue; it will resume the same conversation."
                ),
                data: None,
                problem: None,
            },
        );
        if let Ok(Some(mut t)) = self.inner.store.thread_get(thread_id)
            && matches!(t.status, ThreadStatus::Running | ThreadStatus::AwaitingApproval)
        {
            t.status = ThreadStatus::Idle;
            let _ = self.update_thread(t);
        }
        self.delegation_turn_finished(
            thread_id,
            turn_id,
            delegation::TurnOutcome::Completed { stop_reason: StopReason::Interrupted, terminal_message_id: None },
        );
    }

    /// The turn error sentence for tool calls left with no result, or
    /// `None` when every call returned. `exited` names the agent exit as
    /// the cause; a plain turn failure only states the unknown outcome.
    fn unknown_tools_sentence(unknown_tools: usize, exited: bool) -> Option<String> {
        match (unknown_tools, exited) {
            (0, _) => None,
            (1, true) => Some("The agent exited before 1 tool call returned, so its outcome is unknown. Check it before retrying.".into()),
            (n, true) => {
                Some(format!("The agent exited before {n} tool calls returned, so their outcome is unknown. Check them before retrying."))
            }
            (1, false) => Some("1 tool call never returned a result, so its outcome is unknown. Check it before retrying.".into()),
            (n, false) => Some(format!("{n} tool calls never returned a result, so their outcome is unknown. Check them before retrying.")),
        }
    }

    /// The provider exited in the middle of a user's turn.
    async fn fail_exited_turn(
        &self,
        thread_id: ThreadId,
        live: &Arc<LiveSession>,
        turn_id: TurnId,
        carried: Option<PendingTurnCompletion>,
        cause: Option<&str>,
        unknown_tools: usize,
    ) {
        let _ = self.resolve_finished_requests(thread_id, turn_id, live).await;
        let mut text = match cause {
            Some(cause) => format!("provider exited before finishing the turn: {cause}"),
            None => "provider exited before finishing the turn".to_string(),
        };
        if let Some(sentence) = Self::unknown_tools_sentence(unknown_tools, true) {
            text = format!("{text} {sentence}");
        }
        // Always a problem: without one, clients would show `text`, the
        // harness's raw stderr, as the failure itself. Read the problem
        // from the harness's own words, not the prefixed `text`: a signal
        // exit names itself at the start of its exit text, and that is
        // what gives SIGKILL its low-memory guidance (#1083).
        let mut problem = self.exited_problem(thread_id, Some(cause.unwrap_or(&text)), true);
        if let Some(sentence) = Self::unknown_tools_sentence(unknown_tools, true) {
            problem.hint = Some(match problem.hint.take() {
                Some(hint) => format!("{sentence} {hint}"),
                None => sentence,
            });
        }
        let problem = Some(problem);
        // Figures an earlier attempt of this turn reported settle here,
        // on the row and on the failure alike.
        let (usage, cost_usd) = self.record_failed_accounting(thread_id, turn_id, carried, None);
        let _ = self.emit(thread_id, Some(turn_id), EventPayload::TurnFailed { error: text.clone(), problem, usage, cost_usd });
        if let Ok(Some(mut t)) = self.inner.store.thread_get(thread_id) {
            t.status = ThreadStatus::Failed;
            let _ = self.update_thread(t);
        }
        // The Exited drain usually took these; one submitted after it still
        // settles here instead of waiting on the dead session (#197).
        if let Err(error) = self.drain_pending_steers(thread_id, live, Some(turn_id), true, Some(turn_id)) {
            tracing::warn!(%thread_id, %error, "failed to drain pending steers after the provider exited");
        }
        self.delegation_turn_finished(thread_id, turn_id, delegation::TurnOutcome::Failed(text));
    }

    async fn owns_app_tool_turn(&self, thread_id: ThreadId, live: &Arc<LiveSession>, expected_turn: Option<TurnId>) -> Option<TurnId> {
        if live.is_released() || live.stop_cleanup.load(Ordering::Relaxed) {
            return None;
        }
        let current = self.inner.sessions.lock().await.get(&thread_id).cloned();
        if !current.as_ref().is_some_and(|current| Arc::ptr_eq(current, live)) {
            return None;
        }
        let turn = live.turn.lock().await;
        // A handoff turn has no tools: it only writes text.
        turn.as_ref()
            .filter(|turn| !turn.completed && turn.internal.is_none() && expected_turn.is_none_or(|expected| expected == turn.id))
            .map(|turn| turn.id)
    }

    async fn queue_app_tool_request(
        &self,
        thread_id: ThreadId,
        live: Arc<LiveSession>,
        request_id: String,
        name: String,
        arguments: serde_json::Value,
    ) {
        if request_id.is_empty() || request_id.len() > 128 {
            if request_id.len() <= 512 {
                reject_app_tool_request(live, request_id, "invalid app tool request id");
            }
            return;
        }
        if name.is_empty() || name.len() > 64 || !name.bytes().all(|byte| byte.is_ascii_lowercase() || byte == b'_') {
            reject_app_tool_request(live, request_id, "invalid app tool name");
            return;
        }
        if serde_json::to_vec(&arguments).map_or(true, |encoded| encoded.len() > crate::app_tools::argument_limit(&name)) {
            reject_app_tool_request(live, request_id, "tool arguments exceed the size limit for this tool");
            return;
        }
        let Some(turn_id) = self.owns_app_tool_turn(thread_id, &live, None).await else {
            reject_app_tool_request(live, request_id, "app tool request has no active owning turn");
            return;
        };
        {
            let mut requests = live.app_tool_requests.lock().await;
            if !requests.insert(request_id.clone()) {
                drop(requests);
                reject_app_tool_request(live, request_id, "duplicate app tool request id");
                return;
            }
        }
        let permit = match live.app_tool_permits.clone().try_acquire_owned() {
            Ok(permit) => permit,
            Err(_) => {
                live.app_tool_requests.lock().await.remove(&request_id);
                reject_app_tool_request(live, request_id, "too many concurrent app tool requests");
                return;
            }
        };

        let this = self.clone();
        tokio::spawn(async move {
            let mut result = if this.owns_app_tool_turn(thread_id, &live, Some(turn_id)).await.is_none() {
                Err("app tool request is stale".to_string())
            } else {
                let timeout = if let Some(budget) = crate::secrets::call_budget(&name, &arguments)
                    .or_else(|| crate::lead_git::call_budget(&name, &arguments))
                    .or_else(|| crate::visuals::call_budget(&name, &arguments))
                    .or_else(|| crate::pick::call_budget(&name, &arguments))
                    .or_else(|| request_call_budget(&name, &arguments))
                    .or_else(|| crate::browser_use::BrowserUse::call_budget(&name, &arguments))
                {
                    budget
                } else if delegation::BLOCKING_TOOLS.contains(&name.as_str())
                    || (name == "koko_thread_send" && arguments.get("wait_for_reply").and_then(serde_json::Value::as_bool) == Some(true))
                    || matches!(name.as_str(), "koko_html_preview" | "koko_html_publish")
                    || crate::computer::ComputerUse::is_tool(&name)
                    || crate::browser_use::BrowserUse::is_tool(&name)
                    || agent_items::WRITE_TOOLS.contains(&name.as_str())
                {
                    Duration::from_secs(65)
                } else {
                    crate::app_tools::REQUEST_TIMEOUT
                };
                match tokio::time::timeout(
                    timeout,
                    this.execute_native_app_tool_call(thread_id, live.session_instance_id, &request_id, &name, arguments),
                )
                .await
                {
                    Ok(Ok(value)) => Ok(value),
                    Ok(Err(error)) => Err(bounded_app_tool_error(error.to_string())),
                    Err(_) => Err("app tool request timed out".to_string()),
                }
            };
            if this.owns_app_tool_turn(thread_id, &live, Some(turn_id)).await.is_none() {
                result = Err("app tool request expired because its owning turn ended".to_string());
            }
            let response = tokio::time::timeout(Duration::from_secs(5), live.session.respond_app_tool(&request_id, result)).await;
            if let Ok(Err(error)) = response {
                tracing::debug!(%thread_id, %request_id, %error, "failed to return app tool result");
            }
            live.app_tool_requests.lock().await.remove(&request_id);
            drop(permit);
        });
    }

    async fn handle_driver_event(&self, thread_id: ThreadId, live: &Arc<LiveSession>, ev: DriverEvent) -> Result<()> {
        if live.retained.load(Ordering::Relaxed) {
            return self.handle_retained_event(thread_id, live, ev).await;
        }
        match ev {
            DriverEvent::AppToolRequest { request_id, name, arguments } => {
                if let Some(turn) = live.turn.lock().await.as_mut() {
                    turn.progress_watch.progressed();
                }
                self.queue_app_tool_request(thread_id, live.clone(), request_id, name, arguments).await;
                Ok(())
            }
            DriverEvent::McpAppFound { tool_call_id, server, tool, resource_uri } => {
                self.capture_mcp_app(thread_id, live.clone(), tool_call_id, server, tool, resource_uri);
                Ok(())
            }
            event => self.process_driver_event(thread_id, live, event, false).await,
        }
    }

    async fn process_driver_event(&self, thread_id: ThreadId, live: &Arc<LiveSession>, ev: DriverEvent, retiring: bool) -> Result<()> {
        live.touch();
        if let DriverEvent::SubagentMessageDelivered { task_id, message_id } = &ev {
            self.acknowledge_subagent_message(thread_id, live.session_instance_id, task_id, message_id)?;
            return Ok(());
        }
        if let DriverEvent::SteerSettled { steer_id, outcome } = &ev {
            // A steer already recorded as sent has no pending entry; Claude can still withdraw it.
            let pending = steer_id
                .parse::<MessageId>()
                .is_ok_and(|id| live.steers.pending.lock().unwrap_or_else(|poison| poison.into_inner()).contains_key(&id));
            match steer_id.parse::<MessageId>() {
                Ok(id) if !pending && *outcome == koko_drivers::SteerOutcome::RevertToFollowup && !live.session.steer_may_pend() => {
                    self.requeue_withdrawn_steer(thread_id, id)?;
                }
                _ => self.settle_pending_steer(thread_id, live, steer_id, *outcome)?,
            }
            return Ok(());
        }
        // A subagent's own prose and tool calls belong to its child thread and
        // never reach the parent's log or its turn bookkeeping.
        if live.stop_cleanup.load(Ordering::Relaxed) && !retiring {
            return Ok(());
        }
        // Assistant output for a turn a rewind removed, still in flight in
        // this session's pump when the rewind committed: skip it before it
        // touches any buffer, and move on so later events still land. The
        // turn it would be attributed to is the active turn, else the
        // settled turn it would resume, else the last turn (unscoped output
        // folds onto it). A replacement turn on a new session attributes to
        // itself and is never matched, even reusing the provider item id.
        if rewind_guard::is_obsolete_assistant_event(&ev) {
            let candidate = match live.turn.lock().await.as_ref().map(|turn| turn.id) {
                Some(turn_id) => Some(turn_id),
                None => match live.continuation.lock().await.as_ref().map(|turn| turn.id) {
                    Some(turn_id) => Some(turn_id),
                    None => *live.last_turn_id.lock().await,
                },
            };
            if self.turn_was_removed(thread_id, candidate) {
                let mut continuation = live.continuation.lock().await;
                if continuation.as_ref().is_some_and(|turn| self.turn_was_removed(thread_id, Some(turn.id))) {
                    *continuation = None;
                }
                return Ok(());
            }
        }
        let Some(ev) = self.subagent_take_event(thread_id, ev)? else { return Ok(()) };
        // An update to the call that launched a background task is not a new
        // root response: it must never reopen the settled turn that launched
        // it. The report that follows starts the response instead.
        let launching_call_update = match &ev {
            DriverEvent::ToolStarted(call) if call.parent_id.is_none() => {
                live.tasks.lock().await.values().any(|task| task.tool_call_id.as_deref() == Some(call.id.as_str()))
            }
            _ => false,
        };
        let starts_response = match &ev {
            DriverEvent::ResponseStarted => true,
            DriverEvent::TextDelta { origin, .. }
            | DriverEvent::ThinkingDelta { origin, .. }
            | DriverEvent::MessageCompleted { origin, .. }
            | DriverEvent::ImageReceived { origin, .. } => origin.is_root(),
            DriverEvent::ToolStarted(call) => call.parent_id.is_none() && !launching_call_update,
            _ => false,
        };
        let mut turn_guard = loop {
            let mut guard = live.turn.lock().await;
            if live.stop_cleanup.load(Ordering::Relaxed) && !retiring {
                return Ok(());
            }
            let mut waiting_for_start = false;
            if starts_response && guard.is_none() && !live.is_released() {
                let mut continuation = live.continuation.lock().await;
                // Serialize the decision to resume with send_with_id's decision
                // to accept user input. No await while holding the command lock.
                let _command = self.inner.commands.lock().map_err(|_| anyhow!("command lock poisoned"))?;
                if let Some(mut thread) = self.inner.store.thread_get(thread_id)? {
                    waiting_for_start = thread.status == ThreadStatus::Running;
                    if resumes_settled_turns(thread.provider.kind)
                        && thread.status == ThreadStatus::Idle
                        && let Some(mut turn) = continuation.take()
                    {
                        turn.completed = false;
                        turn.response_id = Uuid::now_v7();
                        turn.progress_watch.reopen();
                        // This response's elapsed time counts from the report
                        // that reopened it, never across the idle wait before
                        // it. Usage and cost stay cumulative for accounting.
                        turn.started = std::time::Instant::now();
                        if let Some(pending) = turn.pending_completion.as_mut() {
                            pending.duration_ms = 0;
                        }
                        turn.messages.clear();
                        turn.active_messages.clear();
                        turn.terminal_message_id = None;
                        self.emit(thread_id, Some(turn.id), EventPayload::TurnResumed)?;
                        thread.status = ThreadStatus::Running;
                        self.update_thread(thread)?;
                        *guard = Some(turn);
                    }
                }
            }
            // A user request is persisted before async startup installs its
            // ActiveTurn. Buffer provider output during that gap, rather than
            // reopening the old turn or emitting unscoped transcript events.
            if waiting_for_start {
                drop(guard);
                live.turn_ready.notified().await;
                continue;
            }
            break guard;
        };
        if launching_call_update && turn_guard.is_none() {
            return Ok(());
        }
        // A handoff turn keeps its text and drops everything a transcript would show.
        let internal = turn_guard.as_ref().is_some_and(|turn| turn.internal.is_some());
        let ev = if internal {
            match rotation::internal_turn_event(&mut turn_guard, ev) {
                rotation::InternalEvent::Consumed => return Ok(()),
                rotation::InternalEvent::Interrupt => {
                    // The waiting rotation interrupts the provider and goes on without a handoff.
                    tracing::warn!(%thread_id, "the Coordinator started work while writing its handoff");
                    return Ok(());
                }
                rotation::InternalEvent::Pass(DriverEvent::PermissionRequest { request_id, .. }) => {
                    drop(turn_guard);
                    let deny = ApprovalDecision::Deny { reason: Some("Koko is collecting a handoff; tools are not available.".into()) };
                    let _ = live.session.respond_permission(&request_id, &deny).await;
                    return Ok(());
                }
                rotation::InternalEvent::Pass(ev) => ev,
            }
        } else {
            ev
        };
        let turn_id = if internal { None } else { turn_guard.as_ref().map(|t| t.id) };
        let last_turn_id = *live.last_turn_id.lock().await;
        let response_event = matches!(
            &ev,
            DriverEvent::ImageReceived { .. }
                | DriverEvent::TextDelta { .. }
                | DriverEvent::ThinkingDelta { .. }
                | DriverEvent::MessageCompleted { .. }
                | DriverEvent::ToolStarted(_)
                | DriverEvent::PermissionRequest { .. }
                | DriverEvent::TurnCompleted { .. }
                | DriverEvent::TurnFailed { .. }
        );
        if matches!(&ev, DriverEvent::SessionBound { .. } | DriverEvent::ResponseStarted) || response_event {
            live.provider_ready.store(true, Ordering::Release);
            self.mark_session_provider_ready(thread_id);
        }
        if response_event
            && let Some(turn) = turn_guard.as_mut()
            && !turn.first_event_observed
        {
            turn.first_event_observed = true;
            tracing::info!(
                target: "koko::turn_startup",
                thread_id = %thread_id,
                turn_id = %turn.id,
                provider = %turn.provider,
                session_reused = turn.session_reused,
                phase = "first_provider_event",
                elapsed_ms = turn.startup_started.elapsed().as_millis() as u64,
            );
        }
        if let Some(turn) = turn_guard.as_mut() {
            turn.progress_watch.note_event(&ev);
        }
        match ev {
            DriverEvent::SubagentMessageDelivered { .. } | DriverEvent::SteerSettled { .. } => {
                unreachable!("handled before root turn bookkeeping")
            }
            // Consumed by `subagent_take_event` before this point.
            DriverEvent::SubagentPrompt { .. } | DriverEvent::SubagentOnly { .. } => {}
            DriverEvent::ResponseStarted => {}
            DriverEvent::ResponseBoundary => {
                if let Some(turn) = turn_guard.as_mut() {
                    turn.active_messages.remove(&EventOrigin::Root);
                }
            }
            DriverEvent::SessionBound { session_id, model } => {
                *live.native_session_id.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(session_id.clone());
                let mut t = self.inner.store.thread_get(thread_id)?.ok_or_else(|| anyhow!("thread vanished"))?;
                let changed = t.provider_session_id.as_deref() != Some(&session_id) || (model.is_some() && t.model != model);
                t.provider_session_id = Some(session_id.clone());
                if let Some(m) = model.clone() {
                    let admitted = self.admitted_selection(&t)?;
                    t.model = Some(m);
                    // The selection (`opus`) still describes the row's canonical model.
                    if let Some(selected) = admitted {
                        self.record_admitted(&t, &selected)?;
                    }
                }
                if let Some(mut selected) = self.stored_target(&t)?
                    && selected.provider == t.provider
                    && selected.model.is_none()
                    && model.is_some()
                {
                    selected.model = t.model.clone();
                    self.inner.store.meta_set(&format!("target:{thread_id}"), &serde_json::to_string(&selected)?)?;
                }
                // Native canonical model reports belong to this live binding and must
                // not look like a user-requested reconfiguration on the next send.
                self.inner.store.meta_set(&format!("live_identity:{thread_id}"), &self.session_identity(&t)?)?;
                self.record_live_target(&t)?;
                if let Some(model) = &model {
                    self.note_bound_model(&t, turn_id.or(last_turn_id), model)?;
                }
                if changed {
                    self.update_thread(t)?;
                }
                self.emit(thread_id, turn_id, EventPayload::ProviderSessionBound { session_id, model })?;
            }
            DriverEvent::ImageReceived { id, origin, source } => {
                if source.len() <= 70_000_000 {
                    self.emit(thread_id, turn_id, EventPayload::ImageReceived { id, origin, source, media: None })?;
                }
            }
            DriverEvent::TextDelta { message_id, origin, delta } => {
                // Second check in the serialized write path, under the gate
                // that recording a removal takes: a rewind that committed
                // after the pump check still wins over this write.
                let _gate = self.inner.rewind_gate.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
                if origin.is_root() && self.turn_was_removed(thread_id, turn_id.or(last_turn_id)) {
                    return Ok(());
                }
                let id = map_message_delta(&mut turn_guard, &origin, &message_id);
                self.emit(thread_id, turn_id, EventPayload::AssistantTextDelta { message_id: id, origin, delta })?;
            }
            DriverEvent::ThinkingDelta { message_id, origin, delta } => {
                let _gate = self.inner.rewind_gate.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
                if origin.is_root() && self.turn_was_removed(thread_id, turn_id.or(last_turn_id)) {
                    return Ok(());
                }
                let id = map_message_delta(&mut turn_guard, &origin, &message_id);
                self.emit(thread_id, turn_id, EventPayload::AssistantThinkingDelta { message_id: id, origin, delta })?;
            }
            DriverEvent::ThinkingCompleted { message_id, origin } => {
                // Close the reasoning of the message it streamed into. It never
                // opens a message: a late signal after completion has nothing to close.
                let id = turn_guard.as_ref().and_then(|turn| {
                    let active = turn.active_messages.get(&origin)?;
                    (turn.messages.get(&(origin.clone(), message_id)) == Some(active)).then_some(*active)
                });
                if let Some(id) = id {
                    self.emit(thread_id, turn_id, EventPayload::AssistantThinkingCompleted { message_id: id, origin })?;
                }
            }
            DriverEvent::AsyncQuestions(request) => {
                let events = self.inner.store.events_for_thread(thread_id)?;
                if !events.iter().any(|event| matches!(&event.payload, EventPayload::AsyncQuestionsRequested { request: previous } if previous.id == request.id)) {
                    self.emit(thread_id, turn_id, EventPayload::AsyncQuestionsRequested { request })?;
                }
            }
            DriverEvent::MessageCompleted { message_id, origin, text, thinking } => {
                // A late completion for a removed turn must not empty or
                // reconcile the replacement reply that reused its item id.
                let _gate = self.inner.rewind_gate.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
                if origin.is_root() && self.turn_was_removed(thread_id, turn_id.or(last_turn_id)) {
                    return Ok(());
                }
                let id = map_message_completion(&mut turn_guard, &origin, &message_id);
                if origin.is_root()
                    && !text.trim().is_empty()
                    && let Some(turn) = turn_guard.as_mut()
                {
                    turn.terminal_message_id = Some(id);
                }
                self.emit(thread_id, turn_id, EventPayload::AssistantMessageCompleted { message_id: id, origin, text, thinking })?;
            }
            DriverEvent::ToolStarted(call) => {
                let owner = if let Some(parent_id) = call.parent_id.as_deref() {
                    live.tasks
                        .lock()
                        .await
                        .values()
                        .find(|task| task.id == parent_id || task.tool_call_id.as_deref() == Some(parent_id))
                        .cloned()
                } else {
                    None
                };
                let origin = owner.as_ref().map_or(EventOrigin::Root, |task| EventOrigin::Agent {
                    task_id: task.id.clone(),
                    provider_thread_id: task.provider_thread_id.clone(),
                });
                self.emit(thread_id, turn_id, EventPayload::ToolCallStarted { call: call.clone(), origin })?;
                if !internal
                    && !launching_call_update
                    && let Some(turn) = turn_guard.as_mut()
                {
                    turn.tool_loop.started(&call);
                }
                // The same call also belongs to the subagent that made it, and the
                // prompt of a launching call becomes that subagent's first message.
                if let Some(parent_id) = call.parent_id.as_deref() {
                    self.subagent_mirror_tool_started(thread_id, parent_id, &call)?;
                }
                if let Some(prompt) = json_text(&call.input, &["prompt"])
                    && generic_runtime_task(&call).is_some_and(|task| task.kind == RuntimeTaskKind::Agent)
                {
                    self.subagent_remember_prompt(thread_id, &call.id, &prompt);
                }
                if let Some(task) = owner {
                    let _ = self
                        .apply_runtime_task_update(
                            thread_id,
                            live,
                            DriverRuntimeTaskUpdate {
                                id: task.id,
                                status: Some(RuntimeTaskStatus::Running),
                                last_tool_name: Some(call.name.clone()),
                                ..Default::default()
                            },
                            RuntimeTaskUpdateKind::Progress,
                        )
                        .await?;
                }
                let provider = self.inner.store.thread_get(thread_id)?.ok_or_else(|| anyhow!("thread vanished"))?.provider.kind;
                self.guard_tool_started(thread_id, provider, &call);
                if let Some(task) = generic_runtime_task_for_provider(provider, &call) {
                    self.persist_runtime_task_start(thread_id, live, turn_id, task).await?;
                }
            }
            DriverEvent::ToolOutputDelta { tool_call_id, delta } => {
                // Preview screenshots belong only to the transient tool transport.
                // A provider may echo its MCP content as a JSON output stream.
                if self.inner.store.tool_call_name(thread_id, &tool_call_id)?.as_deref().is_some_and(crate::visuals::is_preview_tool) {
                    return Ok(());
                }
                if self.subagent_holds_call(thread_id, &tool_call_id) {
                    self.subagent_mirror_tool_event(
                        thread_id,
                        &tool_call_id,
                        DriverEvent::ToolOutputDelta { tool_call_id: tool_call_id.clone(), delta: delta.clone() },
                    )?;
                }
                self.emit(thread_id, turn_id, EventPayload::ToolCallOutputDelta { tool_call_id, delta })?;
            }
            DriverEvent::ToolCompleted { tool_call_id, output, is_error } => {
                let name = self.inner.store.tool_call_name(thread_id, &tool_call_id)?;
                let output = if name.as_deref().is_some_and(crate::visuals::is_preview_tool) {
                    let media = self.inner.store.media_dir().cloned();
                    tokio::task::spawn_blocking(move || crate::visuals::preview_output(output, media.as_ref())).await?
                } else {
                    output
                };
                if self.subagent_holds_call(thread_id, &tool_call_id) {
                    self.subagent_mirror_tool_event(
                        thread_id,
                        &tool_call_id,
                        DriverEvent::ToolCompleted { tool_call_id: tool_call_id.clone(), output: output.clone(), is_error },
                    )?;
                }
                self.emit(
                    thread_id,
                    turn_id,
                    EventPayload::ToolCallCompleted {
                        tool_call_id: tool_call_id.clone(),
                        output: output.clone(),
                        output_omitted: false,
                        stream_recoverable: false,
                        is_error,
                        result_unknown: false,
                    },
                )?;
                // A stable loop of repeated calls ends the turn here, with
                // the explanation in the thread before the interrupt lands.
                // The interrupt runs beside the pump (this event holds the
                // turn lock it needs) and names this response, so it can
                // never stop a later user turn instead.
                if !internal
                    && let Some(turn) = turn_guard.as_mut()
                    && let Some(report) = turn.tool_loop.completed(&tool_call_id, &output, is_error)
                {
                    let response_id = turn.response_id;
                    tracing::warn!(%thread_id, period = report.period, cycles = report.cycles, calls = ?report.names, "stopping a turn that looped on repeated tool calls");
                    self.emit(
                        thread_id,
                        turn_id,
                        EventPayload::ProviderNotice { level: NoticeLevel::Warning, text: report.explanation(), data: None, problem: None },
                    )?;
                    let this = self.clone();
                    tokio::spawn(async move {
                        if let Err(error) = this.interrupt_response_with_grace(thread_id, Duration::from_secs(5), Some(response_id)).await {
                            tracing::warn!(%thread_id, %error, "could not stop the looping turn");
                        }
                    });
                }
                let provider = self.inner.store.thread_get(thread_id)?.ok_or_else(|| anyhow!("thread vanished"))?.provider.kind;
                if provider == ProviderKind::Cursor {
                    self.guard_tool_completed(thread_id, &tool_call_id, &output);
                }
                if matches!(provider, ProviderKind::Opencode | ProviderKind::Pi | ProviderKind::Cursor) {
                    let task_id = live
                        .tasks
                        .lock()
                        .await
                        .values()
                        .find(|task| task.tool_call_id.as_deref() == Some(&tool_call_id) && task.provider_thread_id.is_none())
                        .map(|task| task.id.clone());
                    if let Some(task_id) = task_id {
                        let detached = output_indicates_running(&output);
                        let status = if is_error { RuntimeTaskStatus::Failed } else { RuntimeTaskStatus::Completed };
                        let detail = detached.then(|| "Detached; this provider does not expose ongoing lifecycle updates".to_string());
                        let _ = self
                            .apply_runtime_task_update(
                                thread_id,
                                live,
                                DriverRuntimeTaskUpdate {
                                    id: task_id,
                                    status: Some(status),
                                    detail,
                                    backgrounded: detached.then_some(true),
                                    ..Default::default()
                                },
                                RuntimeTaskUpdateKind::Complete,
                            )
                            .await?;
                    }
                }
            }
            DriverEvent::RuntimeTaskStarted(task) => {
                self.persist_runtime_task_start(thread_id, live, turn_id, task).await?;
            }
            DriverEvent::RuntimeTaskResumed(update) => {
                let _ = self.apply_runtime_task_update(thread_id, live, update, RuntimeTaskUpdateKind::Resume).await?;
            }
            DriverEvent::RuntimeTaskUpdated(update) => {
                let _ = self.apply_runtime_task_update(thread_id, live, update, RuntimeTaskUpdateKind::Progress).await?;
            }
            DriverEvent::RuntimeTaskCompleted(update) => {
                let _ = self.apply_runtime_task_update(thread_id, live, update, RuntimeTaskUpdateKind::Complete).await?;
            }
            DriverEvent::PermissionRequest { request_id, tool_call_id, tool_name, input, summary, suggestions } => {
                // Full access never asks for a permission. Harnesses can still
                // request one under their bypass mode (Claude Code's built-in
                // safety checks, for one), so allow it here and record that.
                // Questions and forms keep asking.
                let thread = self.inner.store.thread_get(thread_id)?.ok_or_else(|| anyhow!("thread vanished"))?;
                // Plan mode (#111) refuses approval-gated mutations itself,
                // whatever the permission mode: the instruction steers, this
                // gate enforces. Questions and forms still ask, so the agent
                // can clarify the plan. A request the harness shape proves
                // read-only (see `plan_read_only`) asks once instead of
                // being refused, so a plan turn can inspect what it plans
                // about; everything else, commands included, stays refused
                // without a card. The refusal is recorded like any resolved
                // approval, with the reason the agent reads.
                // A recursive delete of a root, system, home or workspace folder (#746) always asks: the card names
                // the resolved target, and Full access never answers it for the person.
                let catastrophic =
                    (!asks_user(&tool_name)).then(|| self.catastrophic_target(&thread, tool_call_id.as_deref(), &input)).flatten();
                let summary = match &catastrophic {
                    Some(target) => koko_drivers::catastrophic::confirmation_reason(target),
                    None => summary,
                };
                // Work a Plan turn left behind is still that turn's.
                let plan_turn = turn_id
                    .or(last_turn_id)
                    .filter(|turn| !asks_user(&tool_name) && !self.turn_interaction_mode(*turn, &thread).allows_mutation());
                let plan_read = plan_turn.is_some() && plan_read_only(thread.provider.kind, &tool_name, &input);
                if let Some(turn_id) = plan_turn
                    && !plan_read
                {
                    let approval = ApprovalRequest {
                        id: Uuid::now_v7(),
                        thread_id,
                        turn_id,
                        tool_call_id,
                        tool_name,
                        input,
                        summary,
                        suggestions,
                        created_at: Utc::now(),
                        questions: Vec::new(),
                    }
                    .with_questions();
                    let decision = ApprovalDecision::Deny {
                        reason: Some(format!(
                            "Plan mode: {} is refused. This turn only inspects and proposes a plan; do not mutate, finish with the proposed plan instead.",
                            approval.tool_name
                        )),
                    };
                    drop(turn_guard);
                    self.inner.store.approval_insert(&approval)?;
                    self.emit(thread_id, Some(turn_id), EventPayload::ApprovalRequested { approval: approval.clone() })?;
                    if let Err(error) = live.session.respond_permission(&request_id, &decision).await {
                        tracing::warn!(%thread_id, %error, "could not refuse a Plan mode permission request");
                    }
                    if self.inner.store.approval_resolve(approval.id, &decision)? {
                        self.emit(
                            thread_id,
                            Some(turn_id),
                            EventPayload::ApprovalResolved { approval_id: approval.id, decision, answered_by: None },
                        )?;
                    }
                    return Ok(());
                }
                // A Plan read asks even in Full access: approving it is a
                // one-time choice, never the mode answering for the person.
                if !asks_user(&tool_name) && !plan_read && catastrophic.is_none() && self.allows_without_asking(&thread)? {
                    let anchor = match turn_id {
                        Some(turn_id) => Some(turn_id),
                        None => *live.last_turn_id.lock().await,
                    };
                    drop(turn_guard);
                    if let Err(error) = live.session.respond_permission(&request_id, &ApprovalDecision::AllowOnce).await {
                        tracing::warn!(%thread_id, %error, "could not allow a Full access permission request");
                        return Ok(());
                    }
                    if let Some(turn_id) = anchor {
                        let approval = ApprovalRequest {
                            id: Uuid::now_v7(),
                            thread_id,
                            turn_id,
                            tool_call_id,
                            tool_name,
                            input,
                            summary,
                            suggestions,
                            created_at: Utc::now(),
                            questions: Vec::new(),
                        };
                        self.emit(thread_id, Some(turn_id), EventPayload::ApprovalAutoAllowed { approval })?;
                    }
                    return Ok(());
                }
                let Some(turn_id) = turn_id else {
                    tracing::warn!("permission request outside a turn; denying");
                    drop(turn_guard);
                    let _ = live
                        .session
                        .respond_permission(&request_id, &ApprovalDecision::Deny { reason: Some("no active turn".into()) })
                        .await;
                    return Ok(());
                };
                if let Some(turn) = turn_guard.as_mut() {
                    // A blocking pause is a real assistant-message boundary.
                    // Resumed prose gets a new logical identity even when the
                    // provider reuses its raw item id.
                    turn.active_messages.remove(&EventOrigin::Root);
                }
                // A Plan read carries no remembered grant: the harness's
                // permission suggestions are dropped, its allow-always
                // options are not presented, and the marker tells clients
                // (and `respond_approval_as`) this card approves once only.
                let (input, suggestions) = if plan_read { (plan_read_once_input(input), Vec::new()) } else { (input, suggestions) };
                let approval = ApprovalRequest {
                    id: Uuid::now_v7(),
                    thread_id,
                    turn_id,
                    tool_call_id,
                    tool_name,
                    input,
                    summary,
                    suggestions,
                    created_at: Utc::now(),
                    questions: Vec::new(),
                }
                .with_questions();
                self.inner.store.approval_insert(&approval)?;
                live.pending.lock().await.insert(approval.id, request_id);
                let event = if approval.is_user_input() {
                    EventPayload::UserInputRequested { approval }
                } else {
                    EventPayload::ApprovalRequested { approval }
                };
                self.emit(thread_id, Some(turn_id), event)?;
                let mut t = self.inner.store.thread_get(thread_id)?.ok_or_else(|| anyhow!("thread vanished"))?;
                if t.status != ThreadStatus::AwaitingApproval {
                    t.status = ThreadStatus::AwaitingApproval;
                    self.update_thread(t)?;
                }
            }
            DriverEvent::PermissionWithdrawn { request_id, cause } => {
                let mut pending = live.pending.lock().await;
                if let Some((approval_id, _)) = pending.iter().find(|(_, r)| **r == request_id).map(|(a, r)| (*a, r.clone())) {
                    pending.remove(&approval_id);
                    // Keep the true cause (a timeout nobody confirmed is not a decline).
                    let decision = ApprovalDecision::Deny { reason: Some(cause.unwrap_or_else(|| "withdrawn by provider".into())) };
                    if self.inner.store.approval_resolve(approval_id, &decision)? {
                        self.emit(thread_id, turn_id, EventPayload::ApprovalResolved { approval_id, decision, answered_by: None })?;
                    }
                    if pending.is_empty()
                        && let Some(mut thread) = self.inner.store.thread_get(thread_id)?
                        && thread.status == ThreadStatus::AwaitingApproval
                    {
                        thread.status = ThreadStatus::Running;
                        self.update_thread(thread)?;
                    }
                }
            }
            DriverEvent::AppToolRequest { .. } => {
                unreachable!("app tool requests are dispatched outside the sequential event pump")
            }
            // Captured outside the pump (`handle_driver_event`); a retained session's app is not kept.
            DriverEvent::McpAppFound { .. } => {}
            DriverEvent::TurnCompleted { stop_reason, usage, cost_usd, duration_ms, anchors, partial } => {
                if turn_guard.is_none() {
                    // A late report for a settled turn (a background subagent
                    // or compaction finishing after the foreground result):
                    // its tokens update that turn's row, never the next turn.
                    let mut continuation = live.continuation.lock().await;
                    if let Some(settled) = continuation.as_mut()
                        && let Some(mut completion) = settled.pending_completion.take()
                    {
                        completion.merge(stop_reason, usage, cost_usd, duration_ms, anchors, partial);
                        let (delta_usage, delta_cost, delta_duration) = completion.unrecorded();
                        completion.mark_recorded();
                        let turn_id = settled.id;
                        settled.pending_completion = Some(completion.clone());
                        drop(continuation);
                        drop(turn_guard);
                        if let Ok(Some(thread)) = self.inner.store.thread_get(thread_id)
                            && let Err(error) = self.inner.store.usage_add(&TurnUsageRow {
                                turn_id,
                                thread_id,
                                provider: thread.provider.kind,
                                model: thread.model.clone(),
                                usage: delta_usage,
                                cost_usd: delta_cost,
                                duration_ms: delta_duration,
                                at: Utc::now(),
                                partial: completion.partial,
                            })
                        {
                            tracing::warn!(%thread_id, %turn_id, %error, "could not record a late usage report");
                        }
                    }
                    return Ok(());
                }
                let Some(turn) = turn_guard.as_mut() else { return Ok(()) };
                // A foreground result settles this response even while a
                // background subagent it launched is still running, the same
                // way a finished background command's turn settles. The
                // subagent's report later reopens the turn as its own
                // response segment; a report that lands while this turn is
                // still working simply stays inside it.
                let had_pending_completion = turn.pending_completion.is_some();
                let mut completion = turn.pending_completion.take().unwrap_or(PendingTurnCompletion {
                    stop_reason,
                    usage: Usage::default(),
                    cost_usd: None,
                    duration_ms: 0,
                    anchors: TurnAnchors::default(),
                    partial: false,
                    recorded_usage: Usage::default(),
                    recorded_cost_usd: None,
                    recorded_duration_ms: 0,
                });
                completion.merge(stop_reason, usage, cost_usd, duration_ms, anchors, partial);
                if !had_pending_completion {
                    // `completion` began empty above; merge supplied this event.
                    completion.duration_ms =
                        if completion.duration_ms == 0 { turn.started.elapsed().as_millis() as u64 } else { completion.duration_ms };
                } else {
                    // A resumed segment's duration was reset when the report
                    // reopened it, so this is that response's own wall time,
                    // excluding the idle wait before the report.
                    completion.duration_ms = completion.duration_ms.max(turn.started.elapsed().as_millis() as u64);
                }
                // Only the unrecorded delta lands on the row: a resent
                // turn's failed attempt already recorded its tokens there.
                let (delta_usage, delta_cost, delta_duration) = completion.unrecorded();
                completion.mark_recorded();
                // Retain cumulative accounting when this settled turn is
                // reopened by a background task's report later.
                turn.pending_completion = Some(completion.clone());
                let PendingTurnCompletion { stop_reason, usage, cost_usd, duration_ms, anchors, partial, .. } = completion;
                if (anchors.turn_id.is_some() || anchors.previous_end.is_some())
                    && let Ok(Some(mut c)) = self.inner.store.checkpoint_get(thread_id, turn.id)
                {
                    c.provider_turn_id = anchors.turn_id.clone();
                    c.provider_turn_end = anchors.previous_end.clone();
                    let _ = self.inner.store.checkpoint_upsert(&c);
                }
                turn.completed = true;
                let terminal_message_id = turn.terminal_message_id;
                let turn_id = turn.id;
                // The fresh session has read its seed: the next turn goes without it.
                if let Some(seed) = turn.rotation_seed.take()
                    && let Err(error) = self.rotation_seed_sent(thread_id, &seed)
                {
                    tracing::warn!(%thread_id, %error, "could not clear the context refresh seed");
                }
                turn.messages.clear();
                turn.active_messages.clear();
                let settled = turn_guard.take();
                if settled.as_ref().is_some_and(|turn| resumes_settled_turns(turn.provider)) && stop_reason == StopReason::Completed {
                    *live.continuation.lock().await = settled;
                }
                drop(turn_guard);
                self.resolve_finished_requests(thread_id, turn_id, live).await?;
                // A turn ending with root tool calls still open closes them in
                // the same session; calls that launched background work still
                // running are spared.
                let tool_wording = match stop_reason {
                    StopReason::Interrupted => "Stopped before this tool call finished.",
                    StopReason::Completed => "The agent ended its turn before this tool call finished.",
                    _ => "The turn ended before this tool call finished.",
                };
                self.close_turn_tool_calls(thread_id, live, turn_id, tool_wording, stop_reason != StopReason::Interrupted).await?;
                let mut t = self.inner.store.thread_get(thread_id)?.ok_or_else(|| anyhow!("thread vanished"))?;
                self.inner.store.usage_add(&TurnUsageRow {
                    turn_id,
                    thread_id,
                    provider: t.provider.kind,
                    model: t.model.clone(),
                    usage: delta_usage,
                    cost_usd: delta_cost,
                    duration_ms: delta_duration,
                    at: Utc::now(),
                    partial,
                })?;
                let has_active_tasks =
                    live.tasks.lock().await.values().any(|task| task.origin_turn_id == turn_id && task.status.is_active());
                if has_active_tasks {
                    live.deferred_checkpoints.lock().await.insert(turn_id);
                } else {
                    self.checkpoint_after_turn(&t, turn_id).await;
                }
                self.spawn_pull_links(&t, turn_id);
                if let Some(prompt_cache) = self.estimated_prompt_cache(&t) {
                    let usage = ProviderUsage { prompt_cache: Some(prompt_cache), ..Default::default() };
                    self.emit(thread_id, Some(turn_id), EventPayload::ProviderUsageUpdated { usage })?;
                }
                // Judge a compaction this turn left pending before the turn
                // closes, so a trip lands as this turn's error (#1048).
                if let Some(error) = live.compaction_breaker.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).note_turn_settled() {
                    self.compaction_breaker_tripped(thread_id, Some(turn_id), error, false)?;
                }
                self.emit(
                    thread_id,
                    Some(turn_id),
                    EventPayload::TurnCompleted { stop_reason, usage, cost_usd, duration_ms, terminal_message_id, quiet: false },
                )?;
                self.inner.usage.turn_finished(t.provider.kind);
                t.status = ThreadStatus::Idle;
                let t = self.update_thread(t)?;
                // A stopped or errored turn cancels its own unanswered steers
                // in the same step that settles it (#197): they queue paused
                // behind the hold this settlement just created, instead of
                // waiting forever on a delivery that will never be confirmed.
                if matches!(stop_reason, StopReason::Interrupted | StopReason::Error)
                    && let Err(error) = self.drain_pending_steers(thread_id, live, Some(turn_id), false, Some(turn_id))
                {
                    tracing::warn!(%thread_id, %error, "failed to drain pending steers after the turn stopped");
                }
                self.save_account_binding(&t)?;
                if stop_reason == StopReason::Completed {
                    if let Err(error) = self.record_background_anchor(&t, turn_id, &anchors) {
                        tracing::warn!(%thread_id, %error, "could not record where a background compaction may cut");
                    }
                    self.consider_background_compaction(thread_id, None);
                }
                self.mcp_context_turn_ended(&t, live, t.provider.kind != ProviderKind::ClaudeCode || stop_reason == StopReason::Completed);
                if live.session.instructions_delivered().unwrap_or(true)
                    && live.instructions_unconfirmed.swap(false, Ordering::SeqCst)
                    && let Some(session_id) = &t.provider_session_id
                {
                    self.inner.store.meta_set(&instructions_key(session_id), "1")?;
                }
                let this = self.clone();
                tokio::spawn(async move {
                    if let Err(error) = this.apply_pending_permission(thread_id, false).await {
                        tracing::warn!(%error, "pending permission change was not applied");
                    }
                });
                self.maybe_generate_title(&t);
                if stop_reason == StopReason::Completed {
                    // A clean finish after the pause lifted ends the
                    // stagger: waiting delegates launch now (#918).
                    self.clear_limit_pause(&t);
                }
                self.delegation_turn_finished(thread_id, turn_id, delegation::TurnOutcome::Completed { stop_reason, terminal_message_id });
                if t.coordinator_project_id.is_some() {
                    self.rotate_if_over_budget(thread_id, live.clone());
                }
                self.schedule_idle_compaction(thread_id);
                self.after_settled_turn(thread_id);
            }
            DriverEvent::TurnFailed { error, problem, accounting } => {
                if turn_guard.is_none() {
                    // A late failure report for a settled turn updates that
                    // turn's row instead of landing on the next turn.
                    let settled = live.continuation.lock().await.take();
                    if let Some(mut settled) = settled {
                        let carried = settled.pending_completion.take();
                        drop(turn_guard);
                        self.record_failed_accounting(thread_id, settled.id, carried, accounting);
                    }
                    return Ok(());
                }
                let Some(turn) = turn_guard.as_mut() else { return Ok(()) };
                // A temporary network-edge block wearing an auth label: retry the turn in place, never
                // refresh or re-borrow a login that is fine (`network_edge.rs`).
                if !retiring && self.plan_network_edge_retry(thread_id, live, turn, &error, &accounting) {
                    return Ok(());
                }
                // The turn's own stored login token may have expired: hold the turn open while Claude Code
                // refreshes it, then continue in place once (`expired_login.rs`). A lent login is excluded
                // there and recovered by the resend below instead.
                if !retiring && self.plan_expired_login_recovery(thread_id, live, turn, &error, &problem, &accounting) {
                    return Ok(());
                }
                // A login another machine lent was rejected (the broker rotated it): borrow again, resume and
                // send the message once more instead of failing the turn. Or Claude Code no longer has the
                // conversation this session resumed, or the provider rejected one tool call in its history:
                // continue on a fresh one. The resend is registered while
                // `live.turn` is held, so a Stop waiting for it finds the resend, and carried out after it is
                // released: it takes `sessions`, which `force_interrupt` takes first.
                let resend = turn
                    .internal
                    .is_none()
                    .then(|| {
                        (!retiring)
                            .then(|| {
                                self.plan_login_recovery(thread_id, live, turn.id, &error)
                                    .or_else(|| self.plan_missing_conversation(thread_id, live, turn.id, &error, false))
                            })
                            .flatten()
                            .or_else(|| self.plan_antigravity_signature(thread_id, live, turn.id, retiring, &error, problem.as_ref()))
                            .or_else(|| self.plan_rejected_tool_call(thread_id, live, turn.id, retiring, &error, problem.as_ref()))
                            .or_else(|| self.plan_catalog_rebuild(thread_id, live, turn.id, retiring, &error, problem.as_ref()))
                    })
                    .flatten();
                if let Some(plan) = resend {
                    // The failed attempt's accounting settles now; the resent turn records its own.
                    self.record_failed_accounting(thread_id, turn.id, turn.pending_completion.take(), accounting);
                    *turn_guard = None;
                    drop(turn_guard);
                    self.run_resend(thread_id, live, plan).await;
                    return Ok(());
                }
                turn.completed = true;
                let turn_id = turn.id;
                let carried = turn.pending_completion.take();
                *turn_guard = None;
                drop(turn_guard);
                // A catalog failure that stands (rebuilds spent) retires the
                // broken process, so a manual retry or follow-up rebuilds
                // instead of failing instantly on the same process.
                let catalog_broken = !retiring
                    && !live.is_released()
                    && self
                        .inner
                        .store
                        .thread_get(thread_id)
                        .ok()
                        .flatten()
                        .is_some_and(|thread| model_catalog::is_catalog_failure(thread.provider.kind, &error, problem.as_ref()));
                if catalog_broken {
                    self.retire_catalog_broken(thread_id, live).await;
                }
                self.resolve_finished_requests(thread_id, turn_id, live).await?;
                let tool_wording = if self.shutting_down() {
                    "The daemon stopped before this tool call finished."
                } else {
                    "The turn failed before this tool call finished."
                };
                let unknown_tools = self.close_turn_tool_calls(thread_id, live, turn_id, tool_wording, true).await?;
                let mut t = self.inner.store.thread_get(thread_id)?.ok_or_else(|| anyhow!("thread vanished"))?;
                let has_active_tasks =
                    live.tasks.lock().await.values().any(|task| task.origin_turn_id == turn_id && task.status.is_active());
                if has_active_tasks {
                    live.deferred_checkpoints.lock().await.insert(turn_id);
                } else {
                    self.checkpoint_after_turn(&t, turn_id).await;
                }
                self.spawn_pull_links(&t, turn_id);
                if self.shutting_down() {
                    self.pal_release_queue_after_host_stop(thread_id, turn_id);
                    let (usage, cost_usd) = self.record_failed_accounting(thread_id, turn_id, carried, accounting);
                    tracing::info!(%thread_id, %error, "the daemon is stopping; the turn ends as interrupted");
                    self.emit(
                        thread_id,
                        Some(turn_id),
                        EventPayload::TurnCompleted {
                            stop_reason: StopReason::Interrupted,
                            usage: usage.unwrap_or_default(),
                            cost_usd,
                            duration_ms: 0,
                            terminal_message_id: None,
                            quiet: false,
                        },
                    )?;
                    self.emit(
                        thread_id,
                        Some(turn_id),
                        EventPayload::ProviderNotice {
                            level: NoticeLevel::Warning,
                            text: format!(
                                "Koko's daemon on {} stopped, so this turn was interrupted. Send a message to continue.",
                                crate::rpc::hostname()
                            ),
                            data: None,
                            problem: None,
                        },
                    )?;
                    t.status = ThreadStatus::Idle;
                    self.update_thread(t)?;
                    self.delegation_turn_finished(
                        thread_id,
                        turn_id,
                        delegation::TurnOutcome::Completed { stop_reason: StopReason::Interrupted, terminal_message_id: None },
                    );
                    return Ok(());
                }
                // A driver that couldn't name the cause (or an event from a harness that doesn't try) gets a second reading
                // by the thread's own harness.
                let mut problem = if koko_drivers::failure::is_network_edge_block(&error) {
                    // Still blocked after the retries (or never labelled for
                    // one): a named temporary block, never a sign-out.
                    Some(koko_drivers::failure::network_edge_problem(t.provider.kind, &error))
                } else if catalog_broken {
                    Some(koko_drivers::failure::model_catalog_problem(t.provider.kind, &error))
                } else {
                    problem.or_else(|| koko_drivers::failure::classify(t.provider.kind, &error))
                };
                let (usage, cost_usd) = self.record_failed_accounting(thread_id, turn_id, carried, accounting);
                self.mcp_context_turn_ended(&t, live, false);
                if let Some(trip) = live.compaction_breaker.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).note_turn_settled() {
                    self.compaction_breaker_tripped(thread_id, Some(turn_id), trip, false)?;
                }
                // Tools this failure left with no result are marked result
                // unknown on their rows; the turn error says so too.
                let error = match Self::unknown_tools_sentence(unknown_tools, false) {
                    Some(sentence) => {
                        if let Some(problem) = problem.as_mut() {
                            problem.hint = Some(match problem.hint.take() {
                                Some(hint) => format!("{sentence} {hint}"),
                                None => sentence.clone(),
                            });
                        }
                        format!("{error} {sentence}")
                    }
                    None => error,
                };
                // A limit failure pauses new delegate launches for this
                // account and model until its retry time (#918). This turn
                // and foreground turns are not held by it.
                self.note_limit_signal(&t, &error, problem.as_ref());
                self.emit(thread_id, Some(turn_id), EventPayload::TurnFailed { error: error.clone(), problem, usage, cost_usd })?;
                // A failed turn may have hit a plan limit.
                self.inner.usage.turn_finished(t.provider.kind);
                t.status = ThreadStatus::Failed;
                let t = self.update_thread(t)?;
                // Same step, same reason as a stopped turn (#197): this
                // turn's unanswered steers queue paused, never wait behind
                // a delivery the failed turn will never confirm. A late
                // failure for a settled turn returns above and drains
                // nothing, so a newer turn's steers are untouched.
                if let Err(error) = self.drain_pending_steers(thread_id, live, Some(turn_id), true, Some(turn_id)) {
                    tracing::warn!(%thread_id, %error, "failed to drain pending steers after the turn failed");
                }
                if live.session.instructions_delivered() == Some(true)
                    && live.instructions_unconfirmed.swap(false, Ordering::SeqCst)
                    && let Some(session_id) = &t.provider_session_id
                {
                    self.inner.store.meta_set(&instructions_key(session_id), "1")?;
                }
                self.delegation_turn_finished(thread_id, turn_id, delegation::TurnOutcome::Failed(error));
                self.after_settled_turn(thread_id);
            }
            DriverEvent::SessionMetadata { title, effort } => {
                let mut thread = self.inner.store.thread_get(thread_id)?.ok_or_else(|| anyhow!("thread vanished"))?;
                if let Some(title) = title {
                    thread.title = title;
                }
                if let Some(effort) = effort {
                    thread.effort = Some(effort);
                }
                self.update_thread(thread)?;
            }
            // Every session start reports its full list (often ~150 KB); store it only when it changed (#298).
            DriverEvent::CommandsUpdated(commands) => {
                if self.inner.store.provider_commands_changed(thread_id, &commands)? {
                    self.emit(thread_id, turn_id, EventPayload::ProviderCommandsUpdated { commands })?;
                }
            }
            DriverEvent::UsageUpdated(usage) => {
                if let Some(context) = &usage.context {
                    live.compaction_breaker.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).note_usage(context.used_tokens);
                    *live.context_usage.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(context.clone());
                    self.consider_background_compaction(thread_id, Some(context.clone()));
                }
                if let Some(context) = &usage.context
                    && let Some(thread) = self.inner.store.thread_get(thread_id)?
                {
                    self.inner.store.meta_set(
                        &format!(
                            "model_context:{}:{}:{}",
                            thread.provider.kind,
                            thread.provider.instance,
                            thread.model.as_deref().unwrap_or("default")
                        ),
                        &context.window_tokens.to_string(),
                    )?;
                }
                // Plan limits are account-wide: every client's limits view
                // updates, not only this thread's.
                if let Some(limits) = usage.limits.as_deref()
                    && let Some(thread) = self.inner.store.thread_get(thread_id)?
                {
                    let admitted = self.inner.store.meta_get(&format!("live_fingerprint:{thread_id}"))?;
                    if admitted
                        .as_deref()
                        .is_none_or(|identity| self.environment_fingerprint(&thread).is_ok_and(|current| current == identity))
                    {
                        self.inner.usage.observe_account(&thread.provider, limits);
                    }
                    // A full window with a known reset pauses delegate
                    // launches for this account and model (#918).
                    self.note_usage_limit(&thread, limits);
                    self.inner.store.meta_set(
                        &format!("account_usage:{}:{}", thread.provider.kind, thread.provider.instance),
                        &serde_json::to_string(&usage)?,
                    )?;
                }
                self.emit(thread_id, turn_id, EventPayload::ProviderUsageUpdated { usage })?;
            }
            DriverEvent::Notice { level, text, data } => {
                self.adopt_restricted_substitute(thread_id, turn_id.or(last_turn_id), &text, data.as_ref())?;
                crate::pi_sessions::note_switch(&self.inner.store, thread_id, turn_id, data.as_ref())?;
                self.note_catastrophic_call(data.as_ref());
                // The conversation now starts from a summary that may have dropped the apps' notes: send them again.
                if text.starts_with(koko_drivers::mcp_apps::CONTEXT_COMPACTED) {
                    self.inner.store.mcp_app_context_forget_delivery(thread_id)?;
                    live.mcp_context_offered.lock().unwrap_or_else(|poison| poison.into_inner()).take();
                }
                let problem = self.notice_problem(thread_id, level, &text);
                // A finished compaction: judge it against the waterline it
                // started from (#1048). Cursor words its notice differently.
                let compacted = background_compaction::is_compacted_notice(&text) || text == "Cursor compacted the conversation";
                let trip = compacted
                    .then(|| {
                        let tokens = |key: &str| data.as_ref().and_then(|data| data.get(key)).and_then(serde_json::Value::as_u64);
                        live.compaction_breaker
                            .lock()
                            .unwrap_or_else(|poisoned| poisoned.into_inner())
                            .note_compacted(tokens("pre_tokens"), tokens("post_tokens"))
                    })
                    .flatten();
                // A limit notice mid-turn (a retrying overload, say) pauses
                // new delegate launches from the same signal (#918).
                if let Ok(Some(thread)) = self.inner.store.thread_get(thread_id) {
                    self.note_limit_signal(&thread, &text, problem.as_ref());
                }
                self.emit(thread_id, turn_id, EventPayload::ProviderNotice { level, text, data, problem })?;
                if let Some(error) = trip {
                    self.compaction_breaker_tripped(thread_id, turn_id, error, turn_id.is_some())?;
                }
            }
            DriverEvent::Exited { code, error } => {
                // A failed drain must not skip the rest of exit handling.
                if let Err(error) = self.drain_pending_steers(thread_id, live, turn_id, true, None) {
                    tracing::warn!(%thread_id, %error, "failed to drain pending steers on provider exit");
                }
                // A user's turn the exit ends settles with this same headline
                // (`fail_exited_turn`, or the interrupted note for an external
                // SIGTERM): one is enough. `turn_guard` holds the turn lock
                // already.
                let fails_turn = !live.stop_cleanup.load(Ordering::Relaxed)
                    && turn_guard.as_ref().is_some_and(|turn| !turn.completed && turn.internal.is_none());
                // An external SIGTERM publishes no error problem (#1083):
                // mid-turn the pump ends the turn interrupted with its note,
                // and between turns nothing was lost.
                let sigterm_exit = !live.is_released() && self.is_sigterm_exit(thread_id, code, error.as_deref());
                // A conversation Claude Code no longer has is taken over when the pump ends (a fresh session,
                // or the turn's failure); its exit is no row of its own.
                if let Some(error) = error.filter(|error| {
                    !live.is_released()
                        && !fails_turn
                        && !sigterm_exit
                        && !self.shutting_down()
                        && !self.is_missing_conversation(thread_id, error)
                }) {
                    // The headline says what happened; the harness's own words
                    // (a stderr tail) and the exit code are only its details.
                    let problem = self.exited_problem(thread_id, Some(&exit_detail(code, &error)), false);
                    self.emit(
                        thread_id,
                        turn_id,
                        EventPayload::ProviderNotice {
                            level: NoticeLevel::Error,
                            text: problem.title.clone().unwrap_or_else(|| "The agent stopped unexpectedly".into()),
                            data: None,
                            problem: Some(problem),
                        },
                    )?;
                }
            }
        }
        Ok(())
    }
}

/// A harness's last words as it exited, with the exit code when they leave it out.
fn exit_detail(code: Option<i32>, error: &str) -> String {
    match code {
        Some(code) if !error.contains(&format!("code {code}")) => format!("Exit code {code}\n{error}"),
        _ => error.to_string(),
    }
}

fn reject_app_tool_request(live: Arc<LiveSession>, request_id: String, reason: &'static str) {
    tokio::spawn(async move {
        let _ = tokio::time::timeout(Duration::from_secs(2), live.session.respond_app_tool(&request_id, Err(reason.to_string()))).await;
    });
}

fn bounded_app_tool_error(mut error: String) -> String {
    const MAX_ERROR_BYTES: usize = 4096;
    koko_store::text::truncate_bytes(&mut error, MAX_ERROR_BYTES);
    error
}

fn map_message_delta(turn: &mut Option<ActiveTurn>, origin: &EventOrigin, provider_id: &str) -> MessageId {
    let Some(turn) = turn.as_mut() else { return Uuid::now_v7() };
    if let Some(active) = turn.active_messages.get(origin).copied() {
        turn.messages.insert((origin.clone(), provider_id.to_string()), active);
        return active;
    }

    // A new delta after completion opens a fresh logical message, even if the
    // provider reused a raw id from an earlier message.
    let id = Uuid::now_v7();
    turn.messages.insert((origin.clone(), provider_id.to_string()), id);
    turn.active_messages.insert(origin.clone(), id);
    id
}

fn map_message_completion(turn: &mut Option<ActiveTurn>, origin: &EventOrigin, provider_id: &str) -> MessageId {
    let Some(turn) = turn.as_mut() else { return Uuid::now_v7() };
    let key = (origin.clone(), provider_id.to_string());
    let id = turn.active_messages.remove(origin).or_else(|| turn.messages.get(&key).copied()).unwrap_or_else(Uuid::now_v7);
    turn.messages.insert(key, id);
    id
}

fn merge_task_stats(current: &mut RuntimeTaskStats, update: RuntimeTaskStats) {
    if update.token_count.is_some() {
        current.token_count = update.token_count;
    }
    if update.tool_uses.is_some() {
        current.tool_uses = update.tool_uses;
    }
    if update.duration_ms.is_some() {
        current.duration_ms = update.duration_ms;
    }
    if update.cpu_percent.is_some() {
        current.cpu_percent = update.cpu_percent;
    }
    if update.rss_kb.is_some() {
        current.rss_kb = update.rss_kb;
    }
}

// Cursor SDK cannot implement a human approval mode. New threads without an
// explicit mode use its sandboxed policy; explicit unsupported choices still
// fail at the driver boundary, never silently gain permissions.
fn default_provider_permission(provider: ProviderKind, mode: PermissionMode) -> PermissionMode {
    if provider == ProviderKind::Cursor && !matches!(mode, PermissionMode::Auto | PermissionMode::FullAccess) {
        PermissionMode::Auto
    } else if provider == ProviderKind::Muse && mode == PermissionMode::Supervised {
        // Muse never asks before an edit: Allow edits still asks before each command.
        PermissionMode::AcceptEdits
    } else {
        mode
    }
}

fn generic_runtime_task(call: &ToolCall) -> Option<DriverRuntimeTask> {
    let normalized = call.name.chars().filter(|char| char.is_ascii_alphanumeric()).flat_map(char::to_lowercase).collect::<String>();
    let title_hint = json_text(&call.input, &["title"]).unwrap_or_default();
    let normalized_title = title_hint.chars().filter(|char| char.is_ascii_alphanumeric()).flat_map(char::to_lowercase).collect::<String>();
    let explicit_background = json_bool(&call.input, &["background", "run_in_background", "runInBackground", "detach", "detached"])
        || json_false(&call.input, &["blocking"]);
    let agent_tool = matches!(
        normalized.as_str(),
        "task" | "agent" | "spawnagent" | "subagent" | "delegate" | "delegation" | "launchagent" | "callagent" | "runagent"
    ) || normalized.contains("subagent")
        || normalized.ends_with("spawnagent");
    let ambiguous_agent_tool = matches!(normalized.as_str(), "other" | "tool")
        && ["task", "agent", "subagent", "delegate", "spawnagent"].iter().any(|prefix| normalized_title.starts_with(prefix));
    let kind = if agent_tool || ambiguous_agent_tool {
        RuntimeTaskKind::Agent
    } else if matches!(normalized.as_str(), "monitor" | "monitortask" | "monitormcp") {
        RuntimeTaskKind::Monitor
    } else if explicit_background
        && matches!(normalized.as_str(), "bash" | "shell" | "execute" | "exec" | "command" | "runcommand" | "terminal")
    {
        RuntimeTaskKind::Process
    } else {
        return None;
    };
    let title = json_text(&call.input, &["description", "title", "prompt", "command", "task"])
        .map(|text| text.lines().next().unwrap_or(&text).chars().take(120).collect())
        .unwrap_or_else(|| match kind {
            RuntimeTaskKind::Agent => "Subagent".into(),
            RuntimeTaskKind::Process => "Background process".into(),
            RuntimeTaskKind::Monitor => "Monitor".into(),
        });
    Some(DriverRuntimeTask {
        id: format!("tool:{}", call.id),
        kind,
        status: RuntimeTaskStatus::Running,
        title,
        detail: None,
        provider_type: Some(call.name.clone()),
        parent_id: call.parent_id.clone(),
        tool_call_id: Some(call.id.clone()),
        provider_thread_id: None,
        model: None,
        effort: None,
        backgrounded: explicit_background,
        last_tool_name: None,
        usage: None,
        stats: RuntimeTaskStats::default(),
        capabilities: RuntimeTaskCapabilities::default(),
    })
}

fn generic_runtime_task_for_provider(provider: ProviderKind, call: &ToolCall) -> Option<DriverRuntimeTask> {
    // SDK events already carry the native task lifecycle and nested ownership.
    // Legacy Cursor ACP chats still need the conservative tool-only fallback.
    if provider == ProviderKind::Cursor && call.id.starts_with("cursor-sdk:") {
        return None;
    }
    let task = generic_runtime_task(call)?;
    match provider {
        // These harnesses expose first-class lifecycle channels. Mixing a
        // guessed tool row with the native identity duplicates batched/nested
        // children and can finish them at the wrong edge.
        ProviderKind::ClaudeCode | ProviderKind::Codex | ProviderKind::Omp => None,
        // Antigravity's subagent calls stay tool cards: no guessed task rows or child threads.
        ProviderKind::Antigravity => None,
        ProviderKind::GrokBuild | ProviderKind::Muse => None,
        // The generic ACP contract has no subagents (T3 Code), so no guessed ones either.
        ProviderKind::Acp => None,
        ProviderKind::Opencode if task.kind == RuntimeTaskKind::Agent => None,
        // pi and Cursor currently expose only tool-scoped observation through
        // the protocols Koko drives. OpenCode still uses the conservative
        // path for background process/monitor tools.
        ProviderKind::Opencode | ProviderKind::Pi | ProviderKind::Cursor => Some(task),
    }
}

fn json_bool(value: &serde_json::Value, keys: &[&str]) -> bool {
    keys.iter().any(|key| value.get(*key).and_then(serde_json::Value::as_bool) == Some(true))
        || ["raw", "args", "input"].iter().any(|key| value.get(*key).is_some_and(|nested| json_bool(nested, keys)))
}

fn json_false(value: &serde_json::Value, keys: &[&str]) -> bool {
    keys.iter().any(|key| value.get(*key).and_then(serde_json::Value::as_bool) == Some(false))
        || ["raw", "args", "input"].iter().any(|key| value.get(*key).is_some_and(|nested| json_false(nested, keys)))
}

fn json_text(value: &serde_json::Value, keys: &[&str]) -> Option<String> {
    keys.iter()
        .find_map(|key| value.get(*key).and_then(serde_json::Value::as_str).map(str::to_string))
        .or_else(|| ["raw", "args", "input"].iter().find_map(|key| value.get(*key).and_then(|nested| json_text(nested, keys))))
}

fn output_indicates_running(output: &serde_json::Value) -> bool {
    if let Some(object) = output.as_object() {
        if json_bool(output, &["background", "backgrounded", "running", "is_running"]) {
            return true;
        }
        if object
            .get("status")
            .and_then(serde_json::Value::as_str)
            .is_some_and(|status| matches!(status, "running" | "in_progress" | "backgrounded" | "pending"))
        {
            return true;
        }
    }
    output
        .as_str()
        .map(str::to_ascii_lowercase)
        .is_some_and(|text| text.contains("running in background") || text.contains("background task") || text.contains("process id"))
}

use titles::clean_title;
pub use titles::title_from_message;

pub(crate) use archive_cascade::{ARCHIVE_NEW_ACTIVITY_SUBJECT, ArchiveNewActivity};
pub(crate) use askpass::PromptReply;
pub(crate) use groups::{member_dir, pr_repo_dir, probe_member};
/// What `koko askpass` gets back for a prompt.
pub(crate) use picker_refusals::PickerRefused;
pub(crate) use session_clear::{ClearRefused, cleared_sessions_by_thread};

/// The wait budget of the summoned-card tools (sign-in, question, permission, terminal).
pub(crate) fn request_call_budget(name: &str, arguments: &serde_json::Value) -> Option<Duration> {
    login_request::call_budget(name)
        .or_else(|| request_tools::call_budget(name, arguments))
        .or_else(|| provision::call_budget(name, arguments))
}

/// The summoned-card tools offered to agent sessions.
pub(crate) fn child_question_tool_definitions() -> Vec<koko_drivers::NativeToolDefinition> {
    child_questions::tool_definitions()
}

pub(crate) fn request_tool_definitions() -> Vec<koko_drivers::NativeToolDefinition> {
    let mut tools = vec![login_request::tool_definition()];
    tools.extend(request_tools::tool_definitions());
    tools
}

fn is_compact_message(message: &UserMessage) -> bool {
    matches!(message.parts.as_slice(), [koko_protocol::ContentPart::Text { text }] if text.trim() == "/compact")
}

/// One portable path component for a project's worktree folder: characters Windows forbids or
/// treats specially (`<>:"/\\|?*`, control characters) become '-', trailing dots and spaces go,
/// reserved device names (`CON`, `NUL`, `COM1`…) get a prefix, at most 64 characters.
pub(crate) fn worktree_label(name: &str) -> String {
    let sanitized: String = name
        .chars()
        .map(|c| if matches!(c, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*') || c.is_control() { '-' } else { c })
        .collect();
    let label: String = koko_store::text::grapheme_prefix(&sanitized, 64).to_string();
    let label = label.trim().trim_end_matches(['.', ' ']);
    if label.is_empty() {
        return "project".into();
    }
    let stem = label.split('.').next().unwrap_or(label).trim_end().to_ascii_uppercase();
    let reserved = matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || (stem.len() == 4 && (stem.starts_with("COM") || stem.starts_with("LPT")) && stem.as_bytes()[3].is_ascii_digit());
    if reserved { format!("_{label}") } else { label.to_string() }
}

#[cfg(test)]
mod tests {
    #[test]
    fn bounded_app_tool_error_never_splits_a_cluster() {
        use super::bounded_app_tool_error;
        // Flag, ZWJ family, skin tone, combining mark: each straddles the
        // 4096-byte cap and must be dropped whole, never split.
        for cluster in
            ["\u{1F1EF}\u{1F1F5}", "\u{1F468}\u{200D}\u{1F469}\u{200D}\u{1F467}\u{200D}\u{1F466}", "\u{1F44D}\u{1F3FD}", "e\u{0301}"]
        {
            let pad = "a".repeat(4095);
            let bounded = bounded_app_tool_error(format!("{pad}{cluster}tail"));
            assert!(bounded.len() <= 4096, "byte budget holds");
            assert_eq!(bounded, pad, "cluster {cluster:?} must not be split");
        }
        assert_eq!(bounded_app_tool_error("short".to_string()), "short");
    }

    #[test]
    fn message_pins_pin_unpin_and_refuse_unknown_messages() {
        use koko_protocol::methods::MessagePinRole;
        let fixture = Fixture::new();
        let thread = fixture.thread(ThreadStatus::Idle);
        let turn_id = Uuid::now_v7();
        let user_id = Uuid::now_v7();
        let answer_id = Uuid::now_v7();
        fixture
            .store
            .event_append(
                thread.id,
                Some(turn_id),
                EventPayload::TurnStarted {
                    message_id: user_id,
                    message: UserMessage::text("Keep this decision"),
                    interaction_mode: Default::default(),
                },
            )
            .unwrap();
        fixture
            .store
            .event_append(
                thread.id,
                Some(turn_id),
                EventPayload::AssistantMessageCompleted {
                    message_id: answer_id,
                    origin: Default::default(),
                    text: "**Decision:** ship the small version first.".into(),
                    thinking: None,
                },
            )
            .unwrap();

        // Pinning captures role and preview from the log; order is transcript order.
        let pins = fixture.orchestrator.set_message_pin(thread.id, answer_id, true).unwrap();
        assert_eq!(pins.len(), 1);
        assert_eq!(pins[0].role, MessagePinRole::Assistant);
        assert_eq!(pins[0].preview, "Decision: ship the small version first.");
        let pins = fixture.orchestrator.set_message_pin(thread.id, user_id, true).unwrap();
        assert_eq!(pins.iter().map(|pin| pin.message_id).collect::<Vec<_>>(), vec![user_id, answer_id]);
        assert_eq!(pins[0].preview, "Keep this decision");
        // Idempotent both ways, and persisted in the store.
        assert_eq!(fixture.orchestrator.set_message_pin(thread.id, user_id, true).unwrap().len(), 2);
        assert_eq!(fixture.store.message_pins(thread.id).unwrap().len(), 2);
        let pins = fixture.orchestrator.set_message_pin(thread.id, user_id, false).unwrap();
        assert_eq!(pins.len(), 1);
        assert_eq!(fixture.orchestrator.set_message_pin(thread.id, user_id, false).unwrap().len(), 1);
        // A message that is not in this thread cannot be pinned.
        let error = fixture.orchestrator.set_message_pin(thread.id, Uuid::now_v7(), true).unwrap_err().to_string();
        assert!(error.contains("not in this thread"), "{error}");
    }

    #[tokio::test]
    async fn disabled_provider_cannot_be_selected_until_reenabled() {
        let fixture = Fixture::new();
        let thread = fixture.thread_with_provider(ThreadStatus::Idle, ProviderKind::Opencode);
        let mut settings = fixture.orchestrator.inner.settings.get();
        settings.disabled_providers.insert(thread.provider.kind);
        fixture.orchestrator.inner.settings.set(settings.clone()).unwrap();
        let select = || fixture.orchestrator.validate_provider_selection(thread.project_id, &thread.provider, None, None);
        let error = select().await.unwrap_err().to_string();
        assert!(error.contains("OpenCode is disabled"), "{error}");
        settings.disabled_providers.clear();
        fixture.orchestrator.inner.settings.set(settings).unwrap();
        select().await.unwrap();
    }

    #[tokio::test]
    async fn effort_selection_validates_against_the_model_s_own_list() {
        let fixture = Fixture::new();
        let thread = fixture.thread_with_provider(ThreadStatus::Idle, ProviderKind::Opencode);
        let model = |id: &str, efforts: Vec<&str>| ProviderModel {
            id: id.into(),
            display_name: id.into(),
            resolved_id: None,
            description: None,
            provider: None,
            efforts: efforts.into_iter().map(String::from).collect(),
            efforts_reported: false,
            default_effort: None,
            is_default: false,
            parameters: Vec::new(),
            variants: Vec::new(),
            image_input: None,
            audio_input: None,
        };
        let status = ProviderStatus {
            kind: ProviderKind::Opencode,
            display_name: "OpenCode".into(),
            available: true,
            binary_path: None,
            version: None,
            unavailable_reason: None,
            supported_permission_modes: PermissionMode::ALL.to_vec(),
            supports_fork: true,
            supports_model_switch: true,
            supports_effort_switch: true,
            supported_efforts: vec![],
            models: vec![model("p/m-with", vec!["low", "high"]), model("p/m-without", vec![])],
            instances: vec!["default".into()],
        };
        let cache_key =
            serde_json::to_string(&(Some(thread.project_id), Some(&thread.cwd), &fixture.orchestrator.inner.settings.get().providers))
                .unwrap();
        fixture.orchestrator.inner.provider_catalogs.get_or_refresh(cache_key.clone(), false, || async { vec![status.clone()] }).await;
        let instance = thread.provider.clone();
        let validate = |model: &'static str, effort: Option<&'static str>| {
            fixture.orchestrator.validate_provider_selection(thread.project_id, &instance, Some(model), effort)
        };
        assert!(validate("p/m-with", Some("low")).await.is_ok());
        assert!(validate("p/m-with", Some("xhigh")).await.is_err());
        let error = validate("p/m-without", Some("high")).await.unwrap_err().to_string();
        assert!(error.contains("has no effort levels"), "{error}");
        assert!(validate("p/m-without", None).await.is_ok());
        let legacy = status_models_with_global_list();
        fixture.orchestrator.inner.provider_catalogs.get_or_refresh(cache_key, true, || async { vec![legacy.clone()] }).await;
        assert!(validate("p/m-without", Some("high")).await.is_ok());
        assert!(validate("p/m-without", Some("low")).await.is_err());
    }

    #[tokio::test]
    async fn a_drain_refuses_new_sends_and_holds_the_queue_until_it_defers() {
        let fixture = Fixture::new();
        let thread = fixture.thread(ThreadStatus::Idle);
        fixture.store.thread_upsert(&thread).unwrap();
        let queued =
            methods::QueuedMessage { id: Uuid::now_v7(), thread_id: thread.id, message: UserMessage::text("queued before"), paused: false };
        fixture.orchestrator.enqueue(queued.clone()).unwrap();

        // The drain closes admission: a new send is refused retryably and
        // creates neither a turn nor a queue row, and the queued follow-up
        // holds instead of dispatching.
        let gate = fixture.orchestrator.drain_gate();
        let epoch = gate.begin("an update");
        let message_id = Uuid::now_v7();
        let send = || {
            fixture.orchestrator.send_client_message(methods::ThreadsSendParams {
                thread_id: thread.id,
                message: UserMessage::text("during the drain"),
                message_id: Some(message_id),
                interaction_mode: None,
                pal_mentions: Vec::new(),
                reply_to_consultation_id: None,
            })
        };
        let error = send().await.unwrap_err();
        assert!(error.downcast_ref::<crate::drain::DrainRefused>().is_some(), "{error:#}");
        assert!(fixture.orchestrator.drain_queues().await.unwrap(), "the held queue reports waiting");
        assert_eq!(fixture.store.queue_list(Some(thread.id)).unwrap().len(), 1, "nothing lost, nothing added");
        assert!(
            !fixture
                .store
                .events_for_thread(thread.id)
                .unwrap()
                .iter()
                .any(|event| matches!(event.payload, EventPayload::TurnStarted { .. })),
            "no turn started during the drain"
        );

        // Deferral resumes admission: the queue dispatches and the refused
        // send retries under its id exactly once.
        gate.defer(epoch);
        fixture.orchestrator.drain_queues().await.unwrap();
        assert!(fixture.store.queue_list(Some(thread.id)).unwrap().is_empty(), "the held follow-up dispatched after deferral");
        for _ in 0..100 {
            if fixture.store.thread_get(thread.id).unwrap().unwrap().status != ThreadStatus::Running {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        let mut idle = fixture.store.thread_get(thread.id).unwrap().unwrap();
        idle.status = ThreadStatus::Idle;
        fixture.store.thread_upsert(&idle).unwrap();
        send().await.unwrap();
        send().await.unwrap();
        let started = fixture
            .store
            .events_for_thread(thread.id)
            .unwrap()
            .iter()
            .filter(|event| matches!(event.payload, EventPayload::TurnStarted { message_id: started_id, .. } if started_id == message_id))
            .count();
        assert_eq!(started, 1, "the retry created the turn once, its repeat replayed");
    }

    #[tokio::test]
    async fn image_attachments_stop_before_a_text_only_model_and_release_on_switch() {
        let fixture = Fixture::new();
        let mut thread = fixture.thread_with_provider(ThreadStatus::Idle, ProviderKind::Opencode);
        thread.model = Some("p/texty".into());
        fixture.store.thread_upsert(&thread).unwrap();
        let model = |id: &str, image_input: Option<bool>| ProviderModel {
            id: id.into(),
            display_name: id.into(),
            resolved_id: None,
            description: None,
            provider: None,
            efforts: Vec::new(),
            efforts_reported: false,
            default_effort: None,
            is_default: false,
            parameters: Vec::new(),
            variants: Vec::new(),
            image_input,
            audio_input: None,
        };
        let status = ProviderStatus {
            kind: ProviderKind::Opencode,
            display_name: "OpenCode".into(),
            available: true,
            binary_path: None,
            version: None,
            unavailable_reason: None,
            supported_permission_modes: PermissionMode::ALL.to_vec(),
            supports_fork: true,
            supports_model_switch: true,
            supports_effort_switch: true,
            supported_efforts: vec![],
            models: vec![model("p/texty", Some(false)), model("p/vision", Some(true)), model("p/mystery", None)],
            instances: vec!["default".into()],
        };
        let cache_key =
            serde_json::to_string(&(Some(thread.project_id), Some(&thread.cwd), &fixture.orchestrator.inner.settings.get().providers))
                .unwrap();
        fixture.orchestrator.inner.provider_catalogs.get_or_refresh(cache_key, false, || async { vec![status] }).await;
        let image_message = || UserMessage {
            parts: vec![
                ContentPart::Text { text: "look at this".into() },
                ContentPart::Image {
                    media_type: "image/png".into(),
                    data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGNgAAIAAAUAAXpeqz8AAAAASUVORK5CYII=".into(),
                },
            ],
        };
        let turns_started = |fixture: &Fixture| {
            fixture
                .store
                .events_for_thread(thread.id)
                .unwrap()
                .iter()
                .filter(|event| matches!(event.payload, EventPayload::TurnStarted { .. }))
                .count()
        };

        // Direct send: refused before anything is persisted.
        let message_id = Uuid::now_v7();
        let error = fixture
            .orchestrator
            .send_client_message(methods::ThreadsSendParams {
                thread_id: thread.id,
                message: image_message(),
                message_id: Some(message_id),
                interaction_mode: None,
                pal_mentions: Vec::new(),
                reply_to_consultation_id: None,
            })
            .await
            .unwrap_err();
        assert!(error.downcast_ref::<super::image_capability::ImageInputRefused>().is_some(), "{error:#}");
        let problem = crate::problem::problem_from(&error);
        assert_eq!(problem.subject.as_deref(), Some(super::image_capability::MODEL_IMAGE_INPUT_SUBJECT));
        assert_eq!(turns_started(&fixture), 0);
        assert_eq!(fixture.store.thread_get(thread.id).unwrap().unwrap().status, ThreadStatus::Idle);

        // Queued: held at the head with a reason, then released by a model switch.
        let queued_id = Uuid::now_v7();
        fixture
            .orchestrator
            .enqueue(methods::QueuedMessage { id: queued_id, thread_id: thread.id, message: image_message(), paused: false })
            .unwrap();
        assert!(fixture.orchestrator.drain_queues().await.unwrap(), "held head reports waiting");
        let queued = fixture.store.queue_list(Some(thread.id)).unwrap();
        assert_eq!(queued.len(), 1);
        let blocked = fixture.orchestrator.queue_blocked(&queued).await;
        assert_eq!(blocked.len(), 1);
        assert!(blocked[0].reason.contains("can't see images"), "{}", blocked[0].reason);
        thread.model = Some("p/vision".into());
        fixture.store.thread_upsert(&thread).unwrap();
        fixture.orchestrator.drain_queues().await.unwrap();
        assert!(fixture.store.queue_list(Some(thread.id)).unwrap().is_empty(), "switch released the queued image");
        assert_eq!(turns_started(&fixture), 1);

        // Declaring support in settings lets the same direct message send,
        // and a retry under its id does not duplicate it.
        let mut settings = fixture.orchestrator.inner.settings.get();
        settings.providers.entry(ProviderKind::Opencode).or_default().model_image_input.insert("p/texty".into(), true);
        fixture.orchestrator.inner.settings.set(settings).unwrap();
        // The released turn has no driver behind it and settles on its own;
        // wait for that before sending again.
        for _ in 0..100 {
            if fixture.store.thread_get(thread.id).unwrap().unwrap().status != ThreadStatus::Running {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        thread.model = Some("p/texty".into());
        thread.status = ThreadStatus::Idle;
        fixture.store.thread_upsert(&thread).unwrap();
        let send = || {
            fixture.orchestrator.send_client_message(methods::ThreadsSendParams {
                thread_id: thread.id,
                message: image_message(),
                message_id: Some(message_id),
                interaction_mode: None,
                pal_mentions: Vec::new(),
                reply_to_consultation_id: None,
            })
        };
        send().await.unwrap();
        send().await.unwrap();
        assert_eq!(turns_started(&fixture), 2, "one turn for the released message, none for its retry");
    }

    #[tokio::test]
    async fn audio_attachments_stop_before_a_deaf_model_and_release_on_switch() {
        let fixture = Fixture::new();
        let mut thread = fixture.thread_with_provider(ThreadStatus::Idle, ProviderKind::Opencode);
        thread.model = Some("p/deaf".into());
        fixture.store.thread_upsert(&thread).unwrap();
        let model = |id: &str, audio_input: Option<bool>| ProviderModel {
            id: id.into(),
            display_name: id.into(),
            resolved_id: None,
            description: None,
            provider: None,
            efforts: Vec::new(),
            efforts_reported: false,
            default_effort: None,
            is_default: false,
            parameters: Vec::new(),
            variants: Vec::new(),
            image_input: None,
            audio_input,
        };
        let status = ProviderStatus {
            kind: ProviderKind::Opencode,
            display_name: "OpenCode".into(),
            available: true,
            binary_path: None,
            version: None,
            unavailable_reason: None,
            supported_permission_modes: PermissionMode::ALL.to_vec(),
            supports_fork: true,
            supports_model_switch: true,
            supports_effort_switch: true,
            supported_efforts: vec![],
            models: vec![model("p/deaf", Some(false)), model("p/hearing", Some(true)), model("p/mystery", None)],
            instances: vec!["default".into()],
        };
        let cache_key =
            serde_json::to_string(&(Some(thread.project_id), Some(&thread.cwd), &fixture.orchestrator.inner.settings.get().providers))
                .unwrap();
        fixture.orchestrator.inner.provider_catalogs.get_or_refresh(cache_key, false, || async { vec![status] }).await;
        let audio_message = || UserMessage {
            parts: vec![
                ContentPart::Text { text: "listen to this".into() },
                ContentPart::Audio {
                    media_type: "audio/wav".into(),
                    data: "UklGRg==".into(),
                    name: Some("note.wav".into()),
                    duration_ms: Some(2000),
                },
            ],
        };
        let turns_started = |fixture: &Fixture| {
            fixture
                .store
                .events_for_thread(thread.id)
                .unwrap()
                .iter()
                .filter(|event| matches!(event.payload, EventPayload::TurnStarted { .. }))
                .count()
        };

        // Direct send: refused before anything is persisted, naming the file.
        let error = fixture
            .orchestrator
            .send_client_message(methods::ThreadsSendParams {
                thread_id: thread.id,
                message: audio_message(),
                message_id: Some(Uuid::now_v7()),
                interaction_mode: None,
                pal_mentions: Vec::new(),
                reply_to_consultation_id: None,
            })
            .await
            .unwrap_err();
        assert!(error.downcast_ref::<super::audio_capability::AudioInputRefused>().is_some(), "{error:#}");
        assert!(error.to_string().contains("note.wav"), "{error:#}");
        let problem = crate::problem::problem_from(&error);
        assert_eq!(problem.subject.as_deref(), Some(super::audio_capability::MODEL_AUDIO_INPUT_SUBJECT));
        assert_eq!(turns_started(&fixture), 0);

        // Queued: held at the head with a reason, released by a model switch.
        let queued_id = Uuid::now_v7();
        fixture
            .orchestrator
            .enqueue(methods::QueuedMessage { id: queued_id, thread_id: thread.id, message: audio_message(), paused: false })
            .unwrap();
        assert!(fixture.orchestrator.drain_queues().await.unwrap(), "held head reports waiting");
        let queued = fixture.store.queue_list(Some(thread.id)).unwrap();
        assert_eq!(queued.len(), 1);
        let blocked = fixture.orchestrator.queue_blocked(&queued).await;
        assert_eq!(blocked.len(), 1);
        assert!(blocked[0].reason.contains("can't hear audio"), "{}", blocked[0].reason);
        thread.model = Some("p/hearing".into());
        fixture.store.thread_upsert(&thread).unwrap();
        fixture.orchestrator.drain_queues().await.unwrap();
        assert!(fixture.store.queue_list(Some(thread.id)).unwrap().is_empty(), "switch released the queued recording");
        assert_eq!(turns_started(&fixture), 1);
    }

    #[tokio::test]
    async fn picker_refusals_remember_definitive_refusals_only() {
        let fixture = Fixture::new();
        let thread = fixture.thread_with_provider(ThreadStatus::Idle, ProviderKind::Opencode);
        let status = ProviderStatus {
            kind: ProviderKind::Opencode,
            display_name: "OpenCode".into(),
            available: true,
            binary_path: None,
            version: Some("1.0".into()),
            unavailable_reason: None,
            supported_permission_modes: PermissionMode::ALL.to_vec(),
            supports_fork: true,
            supports_model_switch: true,
            supports_effort_switch: true,
            supported_efforts: vec![],
            models: vec![ProviderModel {
                id: "p/m".into(),
                display_name: "p/m".into(),
                resolved_id: None,
                description: None,
                provider: None,
                efforts: vec!["low".into(), "high".into()],
                efforts_reported: false,
                default_effort: None,
                is_default: false,
                parameters: Vec::new(),
                variants: Vec::new(),
                image_input: None,
                audio_input: None,
            }],
            instances: vec!["default".into()],
        };
        let cache_key =
            serde_json::to_string(&(Some(thread.project_id), Some(&thread.cwd), &fixture.orchestrator.inner.settings.get().providers))
                .unwrap();
        fixture.orchestrator.inner.provider_catalogs.get_or_refresh(cache_key, false, || async { vec![status.clone()] }).await;
        fixture.orchestrator.inner.provider_catalogs.remember(&thread.project_id.to_string(), &[status]);
        let refusals = || {
            fixture
                .orchestrator
                .picker_refusals(methods::PickerRefusalsParams {
                    provider: thread.provider.clone(),
                    project_id: Some(thread.project_id),
                    session_id: None,
                })
                .unwrap()
        };
        // A definitive effort refusal is typed and remembered.
        let error = fixture
            .orchestrator
            .validate_provider_selection(thread.project_id, &thread.provider, Some("p/m"), Some("xhigh"))
            .await
            .unwrap_err();
        let problem = crate::problem::problem_from(&error);
        assert_eq!((problem.kind, problem.subject.as_deref()), (koko_protocol::rpc::ProblemKind::InvalidInput, Some("effort")));
        assert_eq!(refusals().efforts, vec![methods::RefusedEffort { model: Some("p/m".into()), effort: Some("xhigh".into()) }]);
        // Another configuration has its own memory.
        let other = fixture
            .orchestrator
            .picker_refusals(methods::PickerRefusalsParams {
                provider: ProviderInstance { kind: ProviderKind::Opencode, instance: "work".into() },
                project_id: Some(thread.project_id),
                session_id: None,
            })
            .unwrap();
        assert!(other.efforts.is_empty());
        // A mode the agent refuses outright is remembered; applying a mode clears only its own entry.
        let pi = ProviderInstance::default_for(ProviderKind::Pi);
        assert!(fixture.orchestrator.validate_mode(&pi, None, PermissionMode::Auto).is_err());
        let pi_refusals = fixture
            .orchestrator
            .picker_refusals(methods::PickerRefusalsParams { provider: pi.clone(), project_id: Some(thread.project_id), session_id: None })
            .unwrap();
        assert_eq!(pi_refusals.modes, vec![PermissionMode::Auto]);
        fixture.orchestrator.validate_mode(&pi, None, PermissionMode::Supervised).unwrap();
        // An uncertain refusal (the agent could not start) is never remembered.
        let driver = std::sync::Arc::new(ScriptedAgyDriver::antigravity(vec![]));
        driver.modes(Some(koko_drivers::antigravity::acp_failed_problem()));
        let mut drivers = DriverRegistry::default();
        drivers.register(driver.clone());
        let agy = Fixture::with_drivers(drivers);
        let agy_provider = ProviderInstance::default_for(ProviderKind::Antigravity);
        assert!(agy.orchestrator.validate_mode(&agy_provider, None, PermissionMode::Auto).is_err());
        let agy_refusals = agy
            .orchestrator
            .picker_refusals(methods::PickerRefusalsParams {
                provider: agy_provider.clone(),
                project_id: Some(agy.project.id),
                session_id: None,
            })
            .unwrap();
        assert!(agy_refusals.modes.is_empty(), "an uncertain outcome must not be remembered");
        // A definitive Antigravity refusal (update needed) is remembered.
        driver.modes(Some(koko_drivers::antigravity::needs_update_problem()));
        assert!(agy.orchestrator.validate_mode(&agy_provider, None, PermissionMode::Auto).is_err());
        let agy_refusals = agy
            .orchestrator
            .picker_refusals(methods::PickerRefusalsParams { provider: agy_provider, project_id: Some(agy.project.id), session_id: None })
            .unwrap();
        assert_eq!(agy_refusals.modes, vec![PermissionMode::Auto]);
    }

    fn status_models_with_global_list() -> ProviderStatus {
        ProviderStatus {
            kind: ProviderKind::Opencode,
            display_name: "OpenCode".into(),
            available: true,
            binary_path: None,
            version: None,
            unavailable_reason: None,
            supported_permission_modes: PermissionMode::ALL.to_vec(),
            supports_fork: true,
            supports_model_switch: true,
            supports_effort_switch: true,
            supported_efforts: vec!["high".into()],
            models: vec![ProviderModel {
                id: "p/m-without".into(),
                display_name: "p/m-without".into(),
                resolved_id: None,
                description: None,
                provider: None,
                efforts: vec![],
                efforts_reported: false,
                default_effort: None,
                is_default: false,
                parameters: Vec::new(),
                variants: Vec::new(),
                image_input: None,
                audio_input: None,
            }],
            instances: vec!["default".into()],
        }
    }

    /// The first-title budget is one deadline for the whole chain (#297):
    /// a candidate that hangs past it is cancelled at the deadline, and
    /// an unbudgeted attempt (explicit regeneration) waits for its own
    /// generator timeout instead.
    #[tokio::test(start_paused = true)]
    async fn a_hanging_helper_attempt_is_cancelled_at_the_shared_deadline() {
        use super::{FIRST_TITLE_BUDGET, within_helper_budget};
        assert_eq!(FIRST_TITLE_BUDGET, Duration::from_secs(30), "tens of seconds, not minutes");
        let deadline = Some((tokio::time::Instant::now() + FIRST_TITLE_BUDGET, FIRST_TITLE_BUDGET));
        let hung = within_helper_budget(deadline, async {
            tokio::time::sleep(Duration::from_secs(600)).await;
            "too late"
        })
        .await;
        assert_eq!(hung, None, "the shared deadline cancels the hang");
        let fresh = Some((tokio::time::Instant::now() + FIRST_TITLE_BUDGET, FIRST_TITLE_BUDGET));
        let quick = within_helper_budget(fresh, async { "a title" }).await;
        assert_eq!(quick, Some("a title"));
        let unbudgeted = within_helper_budget(None, async {
            tokio::time::sleep(Duration::from_secs(600)).await;
            "waited"
        })
        .await;
        assert_eq!(unbudgeted, Some("waited"), "no budget, no cancellation");
    }

    #[test]
    fn a_generated_title_loses_talk_about_the_title_and_keeps_sentence_case() {
        use super::clean_title;
        assert_eq!(clean_title("Titles the session: check main green across OSes"), "Check main green across OSes");
        assert_eq!(clean_title("Title: **Fix login redirect**"), "Fix login redirect");
        assert_eq!(clean_title("Here's a title: fix the flaky test."), "Fix the flaky test");
        assert_eq!(clean_title("\"fix the Windows build\""), "Fix the Windows build");
        assert_eq!(clean_title("Fix iOS crash on launch"), "Fix iOS crash on launch");
        // A colon that is part of the title stays.
        assert_eq!(clean_title("Session tokens: rotate on login"), "Session tokens: rotate on login");
        assert_eq!(clean_title("Title:"), "Title:");
        assert_eq!(clean_title("one two three four five six seven eight nine ten eleven twelve thirteen"), "");
    }

    use std::collections::{HashMap, HashSet};
    use std::path::PathBuf;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::time::{Duration, Instant, SystemTime};

    use super::{
        AGENT_UPDATE_FAILED_SUBJECT, AGENT_UPDATE_TIMED_OUT_SUBJECT, ActiveTurn, AgentUpdateRefused, ApprovalOutcome, LiveSession,
        Orchestrator, SessionActivityTime, SteerTracker, generic_runtime_task, generic_runtime_task_for_provider, output_indicates_running,
    };
    use crate::config::Paths;
    use crate::settings::SettingsStore;
    use koko_drivers::registry::DriverRegistry;
    use koko_drivers::{AgentSession, DriverEvent, DriverRuntimeTask, DriverRuntimeTaskUpdate, TurnAnchors};
    use koko_protocol::methods::DiffSource;
    use koko_protocol::*;
    use koko_store::Store;
    use serde_json::json;
    use tokio::sync::{Mutex, Semaphore};
    use uuid::Uuid;

    type AppToolResponse = (String, std::result::Result<serde_json::Value, String>);
    type CapturedAppToolResponses = Arc<Mutex<Vec<AppToolResponse>>>;

    #[derive(Default)]
    struct TestSession {
        closes: Arc<AtomicUsize>,
        messages: Arc<Mutex<Vec<UserMessage>>>,
        app_tool_responses: CapturedAppToolResponses,
        hang_interrupt: bool,
        interrupts: Arc<AtomicUsize>,
        broken_interrupt: bool,
        /// `close()` fails, as one whose process could not be ended would.
        broken_close: bool,
        /// `close()` waits for this release, as a process that hangs while
        /// closing would. `close_entered` fires once the close starts.
        close_release: Option<Arc<tokio::sync::Notify>>,
        close_entered: Option<Arc<tokio::sync::Notify>>,
        reject_permission: bool,
        steer_fallback: bool,
        steer_may_pend: bool,
        steer_pending: bool,
        /// `steer()` fails after `steer_release`, as a host that died mid-call does.
        steer_error: bool,
        pending_steers: std::sync::Mutex<HashSet<String>>,
        /// Settlements the driver has seen, whose events may still be buffered.
        settled_steers: Arc<std::sync::Mutex<HashMap<String, koko_drivers::SteerOutcome>>>,
        send_notify: Option<Arc<tokio::sync::Notify>>,
        steer_entered: Option<Arc<tokio::sync::Notify>>,
        steer_release: Option<Arc<tokio::sync::Notify>>,
        stopped_tasks: Arc<Mutex<Vec<String>>>,
        /// What the session was told to do with each permission request.
        permission_responses: Arc<Mutex<Vec<ApprovalDecision>>>,
        /// Live model and effort changes, in order (`model:sonnet`, `effort:low`).
        target_changes: Arc<std::sync::Mutex<Vec<String>>>,
        /// Refuse live model and effort changes, as an older Claude Code would.
        reject_target: bool,
        /// `send_message` fails once this many sends have succeeded, as a
        /// provider that died between the login refresh and the continuation.
        send_fails_after: Option<usize>,
        sends: Arc<AtomicUsize>,
    }

    #[async_trait::async_trait]
    impl AgentSession for TestSession {
        async fn send_subagent_message(&self, _task_id: &str, _message_id: &str, _message: &UserMessage) -> koko_drivers::Result<()> {
            Ok(())
        }

        async fn stop_runtime_task(&self, task: &RuntimeTask) -> koko_drivers::Result<()> {
            self.stopped_tasks.lock().await.push(task.id.clone());
            Ok(())
        }

        async fn send_message(&self, _message_id: &str, message: &UserMessage) -> koko_drivers::Result<()> {
            if let Some(after) = self.send_fails_after
                && self.sends.fetch_add(1, Ordering::SeqCst) >= after
            {
                return Err(koko_drivers::DriverError::ProcessExited("fixture provider died".into()));
            }
            self.messages.lock().await.push(message.clone());
            if let Some(notify) = &self.send_notify {
                notify.notify_one();
            }
            Ok(())
        }

        async fn steer(&self, message_id: &str, message: &UserMessage) -> koko_drivers::Result<()> {
            if let Some(entered) = &self.steer_entered {
                entered.notify_one();
            }
            if let Some(release) = &self.steer_release {
                release.notified().await;
            }
            if self.steer_fallback {
                return Err(koko_drivers::DriverError::SteerFallback);
            }
            if self.steer_error {
                return Err(koko_drivers::DriverError::ProcessExited("Cursor host stopped".into()));
            }
            if self.steer_pending {
                self.pending_steers.lock().unwrap().insert(message_id.to_string());
                self.messages.lock().await.push(message.clone());
                return Ok(());
            }
            self.messages.lock().await.push(message.clone());
            Ok(())
        }

        fn steer_may_pend(&self) -> bool {
            self.steer_may_pend || self.steer_pending
        }

        fn take_pending_steer(&self, message_id: &str) -> bool {
            self.pending_steers.lock().unwrap().remove(message_id)
        }

        fn take_settled_steer(&self, message_id: &str) -> Option<koko_drivers::SteerOutcome> {
            self.settled_steers.lock().unwrap().remove(message_id)
        }

        async fn interrupt(&self) -> koko_drivers::Result<()> {
            self.interrupts.fetch_add(1, Ordering::SeqCst);
            if self.broken_interrupt {
                return Err(std::io::Error::from(std::io::ErrorKind::BrokenPipe).into());
            }
            if self.hang_interrupt {
                std::future::pending::<()>().await;
            }
            Ok(())
        }

        async fn set_permission_mode(&self, _mode: PermissionMode) -> koko_drivers::Result<()> {
            if self.reject_permission {
                return Err(koko_drivers::DriverError::Unsupported("fixture rejects permissions".into()));
            }
            Ok(())
        }

        async fn set_model(&self, model: &str) -> koko_drivers::Result<()> {
            if self.reject_target {
                return Err(koko_drivers::DriverError::Protocol(format!("set_model: Model '{model}' not found")));
            }
            self.target_changes.lock().unwrap().push(format!("model:{model}"));
            Ok(())
        }

        async fn set_effort(&self, effort: &str) -> koko_drivers::Result<()> {
            if self.reject_target {
                return Err(koko_drivers::DriverError::Unsupported("fixture keeps its effort".into()));
            }
            self.target_changes.lock().unwrap().push(format!("effort:{effort}"));
            Ok(())
        }

        async fn respond_permission(&self, _request_id: &str, decision: &ApprovalDecision) -> koko_drivers::Result<()> {
            self.permission_responses.lock().await.push(decision.clone());
            Ok(())
        }

        async fn respond_app_tool(
            &self,
            request_id: &str,
            result: std::result::Result<serde_json::Value, String>,
        ) -> koko_drivers::Result<()> {
            self.app_tool_responses.lock().await.push((request_id.to_string(), result));
            Ok(())
        }

        async fn close(&self) -> koko_drivers::Result<()> {
            self.closes.fetch_add(1, Ordering::SeqCst);
            if let Some(entered) = &self.close_entered {
                entered.notify_one();
            }
            if let Some(release) = &self.close_release {
                release.notified().await;
            }
            if self.broken_close {
                return Err(std::io::Error::from(std::io::ErrorKind::BrokenPipe).into());
            }
            Ok(())
        }
    }

    #[test]
    fn classifies_native_and_acp_style_subagent_tools() {
        let native = generic_runtime_task(&ToolCall {
            id: "one".into(),
            name: "spawn_agent".into(),
            input: json!({ "description": "Audit the protocol" }),
            parent_id: None,
        })
        .unwrap();
        assert_eq!(native.kind, RuntimeTaskKind::Agent);
        assert_eq!(native.title, "Audit the protocol");

        let acp = generic_runtime_task(&ToolCall {
            id: "two".into(),
            name: "other".into(),
            input: json!({ "title": "Task: inspect tests", "raw": {} }),
            parent_id: None,
        })
        .unwrap();
        assert_eq!(acp.kind, RuntimeTaskKind::Agent);
        assert_eq!(acp.title, "Task: inspect tests");
    }

    #[test]
    fn requires_an_explicit_background_signal_for_generic_shells() {
        let foreground = ToolCall { id: "one".into(), name: "shell".into(), input: json!({ "command": "cargo test" }), parent_id: None };
        assert!(generic_runtime_task(&foreground).is_none());

        let background = generic_runtime_task(&ToolCall {
            id: "two".into(),
            name: "execute".into(),
            input: json!({ "title": "Run dev server", "raw": { "blocking": false } }),
            parent_id: None,
        })
        .unwrap();
        assert_eq!(background.kind, RuntimeTaskKind::Process);
        assert!(background.backgrounded);
        assert!(!background.capabilities.stop);
    }

    #[test]
    fn a_new_cursor_chat_runs_on_grok_build_only_when_it_lists_the_model() {
        use base64::Engine;
        let fixture = Fixture::new();
        let ask = |model: Option<&str>, effort: Option<&str>| -> methods::ThreadsCreateParams {
            let provider = json!({ "kind": "cursor", "instance": "work" });
            let params = json!({ "project_id": fixture.project.id, "provider": provider, "model": model, "effort": effort });
            let mut params = serde_json::from_value(params).unwrap();
            fixture.orchestrator.unify_cursor(&mut params).unwrap();
            params
        };
        let catalog = |available: bool, models: serde_json::Value| {
            let status = json!({
                "kind": "grok-build", "display_name": "Grok Build", "available": available, "supported_permission_modes": ["auto"],
                "supports_fork": false, "supports_model_switch": true, "models": models, "instances": ["default"],
            });
            let status: ProviderStatus = serde_json::from_value(status).unwrap();
            fixture.orchestrator.inner.provider_catalogs.remember(&fixture.project.id.to_string(), &[status]);
        };
        let auto = json!({ "id": "default", "display_name": "Auto" });
        let grok = json!({
            "id": "grok-4.7", "display_name": "Grok 4.7", "efforts": ["low", "high"],
            "parameters": [{ "id": "fast", "label": "Speed", "default": "false",
                "values": [{ "value": "false", "label": "Standard" }, { "value": "true", "label": "Fast" }] }],
            "variants": [{ "id": "grok-4.7", "params": { "fast": "false" } }, { "id": "grok-4.7[fast=true]", "params": { "fast": "true" } }],
        });

        // Nothing known, not installed, or signed out (only its automatic pick is listed): Cursor's own engine runs it.
        assert_eq!(ask(None, None).provider.kind, ProviderKind::Cursor);
        catalog(false, json!([auto, grok]));
        assert_eq!(ask(None, None).provider.kind, ProviderKind::Cursor);
        catalog(true, json!([auto]));
        assert_eq!(ask(None, None).provider.kind, ProviderKind::Cursor);

        catalog(true, json!([auto, grok]));
        let selection = json!({ "id": "grok-4.7", "params": [{ "id": "fast", "value": "true" }] });
        let encoded = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(selection.to_string());
        let moved = ask(Some(&format!("cursor-model:{encoded}")), Some("low"));
        assert_eq!(moved.provider, ProviderInstance::default_for(ProviderKind::GrokBuild), "not the Cursor account's id");
        assert_eq!((moved.model.as_deref(), moved.effort.as_deref()), (Some("grok-4.7[fast=true]"), Some("low")));
        // An effort it lacks there falls to the model's default instead of refusing the chat.
        assert_eq!(ask(Some("grok-4.7"), Some("max")).effort, None);
        // A model Grok Build does not list is never swapped for another one.
        let kept = ask(Some("gone-1"), Some("low"));
        assert_eq!(
            (kept.provider.kind, kept.model.as_deref(), kept.effort.as_deref()),
            (ProviderKind::Cursor, Some("gone-1"), Some("low"))
        );
    }

    #[test]
    fn cursor_legacy_model_migration_uses_only_the_cached_account_and_preserves_past_events() {
        use base64::Engine;
        let fixture = Fixture::new();
        let mut thread = fixture.thread_with_provider(ThreadStatus::Idle, ProviderKind::Cursor);
        thread.model = Some("cursor-grok-4.5-high".into());
        fixture.store.thread_upsert(&thread).unwrap();
        fixture
            .orchestrator
            .emit(
                thread.id,
                None,
                EventPayload::TurnFailed {
                    error: "original old model cursor-grok-4.5-high".into(),
                    problem: None,
                    usage: None,
                    cost_usd: None,
                },
            )
            .unwrap();
        let before = fixture.store.events_for_thread(thread.id).unwrap();
        // No discovery or mutation if this daemon has no cached catalog.
        assert_eq!(fixture.orchestrator.migrate_cursor_model(thread.clone()).unwrap().model, thread.model);
        let encoded = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(
            serde_json::to_vec(&json!({"id":"grok-4.5","params":[],"effortParam":"effort","effortValues":["low","high"]})).unwrap(),
        );
        let model: ProviderModel = serde_json::from_value(
            json!({"id":format!("cursor-model:{encoded}"),"resolved_id":"grok-4.5","display_name":"Grok 4.5","efforts":["low","high"]}),
        )
        .unwrap();
        let status = ProviderStatus {
            kind: ProviderKind::Cursor,
            display_name: "Cursor".into(),
            available: true,
            binary_path: None,
            version: None,
            unavailable_reason: None,
            supported_permission_modes: vec![PermissionMode::Auto],
            supports_fork: false,
            supports_model_switch: true,
            supports_effort_switch: true,
            supported_efforts: vec!["high".into()],
            models: vec![model],
            instances: vec!["default".into()],
        };
        fixture.orchestrator.inner.provider_catalogs.remember(&thread.project_id.to_string(), &[status]);
        let mut other_account = thread.clone();
        other_account.provider.instance = "work".into();
        assert_eq!(fixture.orchestrator.migrate_cursor_model(other_account).unwrap().model, thread.model);
        let migrated = fixture.orchestrator.migrate_cursor_model(thread).unwrap();
        assert!(migrated.model.as_deref().unwrap().starts_with("cursor-model:"));
        assert_eq!(migrated.effort.as_deref(), Some("high"));
        let after = fixture.store.events_for_thread(migrated.id).unwrap();
        assert_eq!(serde_json::to_value(&after[..before.len()]).unwrap(), serde_json::to_value(&before).unwrap());
        assert_eq!(after.len(), before.len() + 1);
        let repeated = fixture.orchestrator.migrate_cursor_model(migrated).unwrap();
        assert_eq!(fixture.store.events_for_thread(repeated.id).unwrap().len(), after.len());
    }

    #[tokio::test]
    async fn project_git_refresh_checks_all_batches_and_preserves_order() {
        let fixture = Fixture::new();
        let mut repositories = Vec::new();
        for index in 0..18 {
            let directory = fixture.root.join(format!("project-{index}"));
            std::fs::create_dir_all(&directory).unwrap();
            if index % 3 == 0 {
                assert!(tokio::process::Command::new("git").arg("init").arg("--quiet").arg(&directory).status().await.unwrap().success());
            }
            let mut project = fixture.orchestrator.add_project(directory.to_string_lossy().into_owned(), None, None).unwrap();
            if index % 3 == 0 {
                repositories.push(project.id);
            }
            // Every flag is deliberately stale, in both directions.
            project.is_git = index % 3 != 0;
            fixture.store.project_update(&project).unwrap();
        }
        let before = fixture.store.projects_list().unwrap();
        let refreshed = fixture.orchestrator.refresh_projects_git().await.unwrap();
        assert_eq!(
            before.iter().map(|project| project.id).collect::<Vec<_>>(),
            refreshed.iter().map(|project| project.id).collect::<Vec<_>>()
        );
        for project in refreshed {
            assert_eq!(project.is_git, repositories.contains(&project.id));
            assert_eq!(fixture.store.project_get(project.id).unwrap().unwrap().is_git, project.is_git);
        }
    }

    #[tokio::test]
    async fn add_project_self_heals_is_git_after_a_later_git_init() {
        let root = std::env::temp_dir().join(format!("koko-isgit-test-{}", Uuid::now_v7()));
        std::fs::create_dir_all(&root).unwrap();
        let paths = Paths::resolve(Some(root.join(".kyb"))).unwrap();
        let settings = SettingsStore::load(&paths.settings).unwrap();
        let store = Store::open_in_memory().unwrap();
        let (events_tx, _) = crate::bounded_broadcast::channel(32, 8 * 1024 * 1024);
        let orchestrator = Orchestrator::new(store.clone(), DriverRegistry::default(), events_tx, paths, settings);

        let workspace = root.join("workspace");
        std::fs::create_dir_all(&workspace).unwrap();
        let path = workspace.to_string_lossy().into_owned();

        // Registered before `git init`: the cached flag is false.
        let first = orchestrator.add_project(path.clone(), None, None).unwrap();
        assert!(!first.is_git, "fixture folder has no .git yet");

        // The user runs `git init` afterwards.
        std::fs::create_dir_all(workspace.join(".git")).unwrap();

        // Re-adding the same path re-probes, flips the flag, and persists it, so
        // edit/integration spawns are no longer permanently blocked (issue #26).
        let healed = orchestrator.add_project(path.clone(), None, None).unwrap();
        assert_eq!(healed.id, first.id, "same project record, not a duplicate");
        assert!(healed.is_git, "cached is_git self-heals to true");
        let stored = store.project_get(first.id).unwrap().unwrap();
        assert!(stored.is_git, "corrected flag is persisted to the store");

        let _ = std::fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn listing_projects_reads_the_identity_a_repository_gained_after_it_was_added() {
        let root = std::env::temp_dir().join(format!("koko-identity-test-{}", Uuid::now_v7()));
        std::fs::create_dir_all(&root).unwrap();
        let paths = Paths::resolve(Some(root.join(".kyb"))).unwrap();
        let settings = SettingsStore::load(&paths.settings).unwrap();
        let store = Store::open_in_memory().unwrap();
        let (events_tx, _) = crate::bounded_broadcast::channel(32, 8 * 1024 * 1024);
        let orchestrator = Orchestrator::new(store.clone(), DriverRegistry::default(), events_tx, paths, settings);
        let workspace = root.join("workspace");
        std::fs::create_dir_all(&workspace).unwrap();
        let git = |args: &[&str]| {
            let out = std::process::Command::new("git")
                .arg("-C")
                .arg(&workspace)
                .args(["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false"])
                .args(args)
                .output()
                .unwrap();
            assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
        };
        git(&["init", "-q", "-b", "main"]);

        // Added before the first commit: a repository without an identity.
        let project = orchestrator.add_project(workspace.to_string_lossy().into_owned(), None, None).unwrap();
        assert!(project.is_git);
        std::fs::write(workspace.join("file.txt"), "one").unwrap();
        git(&["add", "file.txt"]);
        git(&["commit", "-q", "-m", "one"]);
        store.project_set_repo_identity(project.id, None).unwrap();

        orchestrator.refresh_projects_git().await.unwrap();
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        while store.project_get(project.id).unwrap().unwrap().repo.is_none() {
            assert!(std::time::Instant::now() < deadline, "the list never read the new identity");
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        let _ = std::fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn free_chats_each_get_their_own_hidden_folder() {
        let root = std::env::temp_dir().join(format!("koko-free-chat-test-{}", Uuid::now_v7()));
        let paths = Paths::resolve(Some(root.clone())).unwrap();
        let settings = SettingsStore::load(&paths.settings).unwrap();
        let store = Store::open_in_memory().unwrap();
        let (events_tx, _) = crate::bounded_broadcast::channel(32, 8 * 1024 * 1024);
        let orchestrator = Orchestrator::new(store.clone(), DriverRegistry::default(), events_tx, paths, settings);

        let thread = orchestrator
            .create_thread(methods::ThreadsCreateParams {
                roots: None,
                pin_account: false,
                project_id: None,
                provider: ProviderInstance::default_for(ProviderKind::Codex),
                model: None,
                effort: None,
                permission_mode: None,
                use_worktree: None,
                base_branch: None,
                title: Some("Free chat".into()),
                message: None,
                thread_id: None,
                message_id: None,
                members: None,
                base_branches: None,
                quoted_from: None,
                comparison_group_id: None,
                fresh_base: false,
                interaction_mode: None,
            })
            .await
            .unwrap();

        assert_eq!(thread.project_id, FREE_CHAT_PROJECT_ID);
        assert_eq!(PathBuf::from(&thread.cwd), root.join("free-chat").join(thread.id.to_string()));
        assert!(PathBuf::from(&thread.cwd).is_dir());
        assert!(store.projects_list().unwrap().is_empty(), "the neutral workspace is not a user project");
        assert!(store.project_get(FREE_CHAT_PROJECT_ID).unwrap().is_some());
        assert!(store.project_delete(FREE_CHAT_PROJECT_ID).is_err());

        // A second free chat gets its own folder and cannot see the first
        // chat's files through its working directory.
        std::fs::write(PathBuf::from(&thread.cwd).join("experiment.txt"), "one").unwrap();
        let second = orchestrator
            .create_thread(methods::ThreadsCreateParams {
                roots: None,
                pin_account: false,
                project_id: None,
                provider: ProviderInstance::default_for(ProviderKind::Codex),
                model: None,
                effort: None,
                permission_mode: None,
                use_worktree: None,
                base_branch: None,
                title: Some("Another free chat".into()),
                message: None,
                thread_id: None,
                message_id: None,
                members: None,
                base_branches: None,
                quoted_from: None,
                comparison_group_id: None,
                fresh_base: false,
                interaction_mode: None,
            })
            .await
            .unwrap();
        assert_eq!(PathBuf::from(&second.cwd), root.join("free-chat").join(second.id.to_string()));
        assert!(!PathBuf::from(&second.cwd).join("experiment.txt").exists());

        // A chat folder is never resolved as belonging to a project, and a
        // legacy chat in the shared root still validates.
        assert!(orchestrator.add_project(thread.cwd.clone(), None, None).is_err());
        let mut legacy = thread.clone();
        legacy.cwd = root.join("free-chat").to_string_lossy().into_owned();
        assert!(orchestrator.validate_free_chat_cwd(&legacy).is_ok());
        let mut escaped = thread.clone();
        escaped.cwd = root.to_string_lossy().into_owned();
        assert!(orchestrator.validate_free_chat_cwd(&escaped).is_err());

        // Deleting a chat removes its folder and nothing outside it; the
        // other chat and the shared root stay.
        #[cfg(unix)]
        std::os::unix::fs::symlink(&root, PathBuf::from(&thread.cwd).join("linked")).unwrap();
        orchestrator.delete_thread(thread.id).await.unwrap();
        assert!(!PathBuf::from(&thread.cwd).exists(), "the deleted chat's folder is gone");
        assert!(root.join("free-chat").is_dir(), "the shared root stays");
        assert!(PathBuf::from(&second.cwd).is_dir(), "the other chat's folder stays");
        assert!(root.join("settings.json").exists() || root.is_dir(), "a symlink inside was not followed");

        let rejected = orchestrator
            .create_thread(methods::ThreadsCreateParams {
                roots: None,
                pin_account: false,
                project_id: None,
                provider: ProviderInstance::default_for(ProviderKind::Codex),
                model: None,
                effort: None,
                permission_mode: None,
                use_worktree: Some(true),
                base_branch: None,
                title: None,
                message: None,
                thread_id: None,
                message_id: None,
                members: None,
                base_branches: None,
                quoted_from: None,
                comparison_group_id: None,
                fresh_base: false,
                interaction_mode: None,
            })
            .await;
        assert!(rejected.is_err());

        let _ = std::fs::remove_dir_all(&root);
    }

    fn turns_started(store: &Store, thread_id: ThreadId) -> usize {
        store.events_for_thread(thread_id).unwrap().iter().filter(|event| matches!(event.payload, EventPayload::TurnStarted { .. })).count()
    }

    fn client_create(fixture: &Fixture, thread_id: ThreadId, message_id: Option<MessageId>, text: &str) -> methods::ThreadsCreateParams {
        methods::ThreadsCreateParams {
            roots: None,
            pin_account: false,
            project_id: Some(fixture.project.id),
            provider: ProviderInstance::default_for(ProviderKind::Codex),
            model: None,
            effort: None,
            permission_mode: None,
            use_worktree: Some(false),
            base_branch: None,
            title: None,
            message: Some(UserMessage::text(text)),
            thread_id: Some(thread_id),
            message_id,
            members: None,
            base_branches: None,
            quoted_from: None,
            comparison_group_id: None,
            fresh_base: false,
            interaction_mode: None,
        }
    }

    #[tokio::test]
    async fn create_with_a_client_thread_id_is_idempotent() {
        let fixture = Fixture::new();
        let (thread_id, message_id) = (Uuid::now_v7(), Uuid::now_v7());
        let first = fixture.orchestrator.create_thread(client_create(&fixture, thread_id, Some(message_id), "hello")).await.unwrap();
        assert_eq!(first.id, thread_id, "the daemon uses the client's id");
        let repeat = fixture.orchestrator.create_thread(client_create(&fixture, thread_id, Some(message_id), "hello")).await.unwrap();
        assert_eq!(repeat.id, thread_id);
        assert_eq!(fixture.store.threads_list(None, true).unwrap().len(), 1, "never a second row");
        assert_eq!(turns_started(&fixture.store, thread_id), 1, "the accepted message is not sent again");

        // Without a message id, a repeat sends only to a thread that never started a turn.
        fixture.orchestrator.create_thread(client_create(&fixture, thread_id, None, "hello")).await.unwrap();
        assert_eq!(turns_started(&fixture.store, thread_id), 1);

        let other_message = fixture.orchestrator.create_thread(client_create(&fixture, thread_id, Some(message_id), "changed")).await;
        assert!(other_message.unwrap_err().to_string().contains("already belongs"));
        let mut elsewhere = client_create(&fixture, thread_id, Some(Uuid::now_v7()), "hello");
        elsewhere.project_id = None;
        assert!(fixture.orchestrator.create_thread(elsewhere).await.unwrap_err().to_string().contains("different thread"));
        let nil = fixture.orchestrator.create_thread(client_create(&fixture, Uuid::nil(), None, "hello")).await;
        assert!(nil.is_err());
    }

    #[tokio::test]
    async fn retrying_a_create_whose_message_failed_reuses_the_thread() {
        let fixture = Fixture::new();
        let (thread_id, message_id) = (Uuid::now_v7(), Uuid::now_v7());
        // The thread is created, then its first message is refused (the harness is updating). The send waits
        // for the update first, so shrink its budget to reach the refusal.
        fixture.orchestrator.inner.harness_wait_ms.store(150, std::sync::atomic::Ordering::Relaxed);
        let gate = fixture.orchestrator.hold_harness_gate_for_test(ProviderKind::Codex).await;
        let failed = fixture.orchestrator.create_thread(client_create(&fixture, thread_id, Some(message_id), "hello")).await;
        assert!(failed.unwrap_err().to_string().contains("updating"));
        drop(gate);
        assert!(fixture.store.thread_get(thread_id).unwrap().is_some());
        assert_eq!(turns_started(&fixture.store, thread_id), 0);

        let retried = fixture.orchestrator.create_thread(client_create(&fixture, thread_id, Some(message_id), "hello")).await.unwrap();
        assert_eq!(retried.id, thread_id);
        assert_eq!(fixture.store.threads_list(None, true).unwrap().len(), 1, "the retry fills the same row");
        assert_eq!(turns_started(&fixture.store, thread_id), 1);
    }

    fn agent_update_waits(store: &Store, thread_id: ThreadId) -> Vec<(String, Option<AgentUpdateWaitOutcome>)> {
        store
            .events_for_thread(thread_id)
            .unwrap()
            .iter()
            .filter_map(|event| match &event.payload {
                EventPayload::SendWaitingForAgentUpdate { .. } => Some(("waiting".into(), None)),
                EventPayload::SendAgentUpdateWaitEnded { outcome, .. } => Some(("ended".into(), Some(*outcome))),
                EventPayload::TurnStarted { .. } => Some(("turn".into(), None)),
                _ => None,
            })
            .collect()
    }

    async fn wait_for_agent_update_waiting(store: &Store, thread_id: ThreadId, message_id: MessageId) {
        for _ in 0..200 {
            if store
                .events_for_thread(thread_id)
                .unwrap()
                .iter()
                .any(|event| matches!(&event.payload, EventPayload::SendWaitingForAgentUpdate { message_id: id, .. } if *id == message_id))
            {
                return;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        panic!("the waiting send never announced itself");
    }

    #[tokio::test]
    async fn a_send_waiting_through_a_successful_update_sends_once() {
        let fixture = Fixture::new();
        let thread = fixture.thread(ThreadStatus::Idle);
        let message_id = Uuid::now_v7();
        let mut gate = fixture.orchestrator.hold_harness_gate_for_test(ProviderKind::ClaudeCode).await;
        let orchestrator = fixture.orchestrator.clone();
        let sending = tokio::spawn(async move {
            orchestrator
                .send_client_message(methods::ThreadsSendParams {
                    thread_id: thread.id,
                    message: UserMessage::text("after the update"),
                    message_id: Some(message_id),
                    interaction_mode: None,
                    pal_mentions: Vec::new(),
                    reply_to_consultation_id: None,
                })
                .await
        });
        wait_for_agent_update_waiting(&fixture.store, thread.id, message_id).await;
        assert!(!sending.is_finished(), "the send waits instead of failing");
        gate.finish(AgentUpdateWaitOutcome::Succeeded);
        drop(gate);
        sending.await.unwrap().unwrap();
        assert_eq!(
            agent_update_waits(&fixture.store, thread.id),
            [("waiting".into(), None), ("ended".into(), Some(AgentUpdateWaitOutcome::Succeeded)), ("turn".into(), None),],
            "waiting precedes the wait, ended follows it, then the turn starts"
        );
    }

    #[tokio::test]
    async fn a_send_waiting_through_a_failed_update_fails_typed_and_retries_under_the_same_id() {
        let fixture = Fixture::new();
        let thread = fixture.thread(ThreadStatus::Idle);
        let message_id = Uuid::now_v7();
        let params = methods::ThreadsSendParams {
            thread_id: thread.id,
            message: UserMessage::text("do not launch"),
            message_id: Some(message_id),
            interaction_mode: None,
            pal_mentions: Vec::new(),
            reply_to_consultation_id: None,
        };
        let mut gate = fixture.orchestrator.hold_harness_gate_for_test(ProviderKind::ClaudeCode).await;
        let orchestrator = fixture.orchestrator.clone();
        let sending_params = params.clone();
        let sending = tokio::spawn(async move { orchestrator.send_client_message(sending_params).await });
        wait_for_agent_update_waiting(&fixture.store, thread.id, message_id).await;
        gate.finish(AgentUpdateWaitOutcome::Failed);
        drop(gate);
        let error = sending.await.unwrap().unwrap_err();
        assert!(
            matches!(error.downcast_ref::<AgentUpdateRefused>(), Some(AgentUpdateRefused::Failed { kind: ProviderKind::ClaudeCode })),
            "{error}"
        );
        let problem = crate::problem::problem_from(&error);
        assert_eq!(problem.subject.as_deref(), Some(AGENT_UPDATE_FAILED_SUBJECT));
        assert_eq!(problem.title.as_deref(), Some("Claude Code update failed"));
        assert!(problem.hint.as_deref().unwrap().contains("not sent"), "{problem:?}");
        assert!(problem.retryable);
        assert_eq!(turns_started(&fixture.store, thread.id), 0, "no turn starts after a failed update");
        assert_eq!(
            agent_update_waits(&fixture.store, thread.id),
            [("waiting".into(), None), ("ended".into(), Some(AgentUpdateWaitOutcome::Failed))]
        );
        // The same message id retries cleanly and sends exactly once.
        fixture.orchestrator.send_client_message(params.clone()).await.unwrap();
        fixture.orchestrator.send_client_message(params).await.unwrap();
        assert_eq!(turns_started(&fixture.store, thread.id), 1);
    }

    #[tokio::test]
    async fn a_send_waiting_past_its_bound_fails_typed_and_retries_under_the_same_id() {
        let fixture = Fixture::new();
        let thread = fixture.thread(ThreadStatus::Idle);
        let message_id = Uuid::now_v7();
        let params = methods::ThreadsSendParams {
            thread_id: thread.id,
            message: UserMessage::text("still updating"),
            message_id: Some(message_id),
            interaction_mode: None,
            pal_mentions: Vec::new(),
            reply_to_consultation_id: None,
        };
        fixture.orchestrator.inner.harness_wait_ms.store(150, std::sync::atomic::Ordering::Relaxed);
        let gate = fixture.orchestrator.hold_harness_gate_for_test(ProviderKind::ClaudeCode).await;
        let error = fixture.orchestrator.send_client_message(params.clone()).await.unwrap_err();
        assert!(
            matches!(error.downcast_ref::<AgentUpdateRefused>(), Some(AgentUpdateRefused::TimedOut { kind: ProviderKind::ClaudeCode })),
            "{error}"
        );
        let problem = crate::problem::problem_from(&error);
        assert_eq!(problem.subject.as_deref(), Some(AGENT_UPDATE_TIMED_OUT_SUBJECT));
        assert!(problem.title.is_some() && problem.hint.is_some() && problem.retryable, "{problem:?}");
        assert_eq!(turns_started(&fixture.store, thread.id), 0);
        assert_eq!(
            agent_update_waits(&fixture.store, thread.id),
            [("waiting".into(), None), ("ended".into(), Some(AgentUpdateWaitOutcome::TimedOut))]
        );
        drop(gate);
        fixture.orchestrator.send_client_message(params.clone()).await.unwrap();
        fixture.orchestrator.send_client_message(params).await.unwrap();
        assert_eq!(turns_started(&fixture.store, thread.id), 1, "the retry sends once");
    }

    #[tokio::test]
    async fn a_queued_follow_up_waits_for_its_queued_target_and_wakes_when_that_update_ends() {
        let fixture = Fixture::new();
        // The thread's current agent is Claude Code; the follow-up was aimed at Codex.
        let thread = fixture.thread(ThreadStatus::Idle);
        let aim_at_codex = |id: MessageId| {
            let target = SessionTarget { provider: ProviderInstance::default_for(ProviderKind::Codex), model: None, effort: None };
            fixture.store.meta_set(&format!("queue_target:{id}"), &serde_json::to_string(&target).unwrap()).unwrap();
        };
        // Claude Code updating does not hold a follow-up aimed at Codex.
        let first = Uuid::now_v7();
        fixture
            .orchestrator
            .enqueue(methods::QueuedMessage { id: first, thread_id: thread.id, message: UserMessage::text("for codex"), paused: false })
            .unwrap();
        aim_at_codex(first);
        let claude_gate = fixture.orchestrator.hold_harness_gate_for_test(ProviderKind::ClaudeCode).await;
        fixture.orchestrator.drain_queues().await.unwrap();
        assert_eq!(turns_started(&fixture.store, thread.id), 1, "the thread's current agent updating does not hold it");
        drop(claude_gate);

        // Codex updating holds it, and the queue worker wakes when that ends.
        let thread = fixture.thread(ThreadStatus::Idle);
        let second = Uuid::now_v7();
        fixture
            .orchestrator
            .enqueue(methods::QueuedMessage {
                id: second,
                thread_id: thread.id,
                message: UserMessage::text("also for codex"),
                paused: false,
            })
            .unwrap();
        aim_at_codex(second);
        let mut codex_gate = fixture.orchestrator.hold_harness_gate_for_test(ProviderKind::Codex).await;
        assert!(fixture.orchestrator.drain_queues().await.unwrap(), "held follow-up reports waiting");
        assert_eq!(turns_started(&fixture.store, thread.id), 0, "its queued target updating holds it");
        let orchestrator = fixture.orchestrator.clone();
        let woken = tokio::spawn(async move { orchestrator.queue_changed().await });
        tokio::task::yield_now().await;
        codex_gate.finish(AgentUpdateWaitOutcome::Succeeded);
        drop(codex_gate);
        tokio::time::timeout(std::time::Duration::from_secs(1), woken).await.expect("the update ending wakes the queue worker").unwrap();
        fixture.orchestrator.drain_queues().await.unwrap();
        assert_eq!(turns_started(&fixture.store, thread.id), 1, "it dispatches promptly after the update");
    }

    #[test]
    fn recognizes_detached_results_without_claiming_native_lifecycle() {
        assert!(output_indicates_running(&json!({ "status": "in_progress" })));
        assert!(output_indicates_running(&json!("Process ID 42 is running in background")));
        assert!(!output_indicates_running(&json!({ "status": "completed" })));
    }

    #[test]
    fn runtime_fallback_matrix_preserves_native_harness_channels() {
        let agent =
            ToolCall { id: "agent-1".into(), name: "task".into(), input: json!({ "description": "Inspect parity" }), parent_id: None };

        assert!(generic_runtime_task_for_provider(ProviderKind::ClaudeCode, &agent).is_none());
        assert!(generic_runtime_task_for_provider(ProviderKind::Codex, &agent).is_none());
        assert!(generic_runtime_task_for_provider(ProviderKind::Opencode, &agent).is_none());
        assert!(generic_runtime_task_for_provider(ProviderKind::Omp, &agent).is_none());
        assert!(generic_runtime_task_for_provider(ProviderKind::Pi, &agent).is_some());
        assert!(generic_runtime_task_for_provider(ProviderKind::Cursor, &agent).is_some());
        let sdk_agent = ToolCall { id: "cursor-sdk:r1:tool:agent-1".into(), ..agent };
        assert!(generic_runtime_task_for_provider(ProviderKind::Cursor, &sdk_agent).is_none());
    }

    #[test]
    fn cursor_sdk_defaults_to_its_sandboxed_policy_without_changing_other_providers() {
        use super::default_provider_permission;
        assert_eq!(default_provider_permission(ProviderKind::Cursor, PermissionMode::Supervised), PermissionMode::Auto);
        assert_eq!(default_provider_permission(ProviderKind::Cursor, PermissionMode::AcceptEdits), PermissionMode::Auto);
        assert_eq!(default_provider_permission(ProviderKind::Cursor, PermissionMode::FullAccess), PermissionMode::FullAccess);
        assert_eq!(default_provider_permission(ProviderKind::ClaudeCode, PermissionMode::Supervised), PermissionMode::Supervised);
        assert_eq!(default_provider_permission(ProviderKind::Muse, PermissionMode::Supervised), PermissionMode::AcceptEdits);
        assert_eq!(default_provider_permission(ProviderKind::Muse, PermissionMode::Auto), PermissionMode::Auto);
    }

    #[tokio::test]
    async fn claude_background_agent_report_opens_its_own_segment() {
        assert_claude_background_continuation(RuntimeTaskKind::Agent).await;
    }

    #[tokio::test]
    async fn claude_background_process_leaves_the_composer_ready_for_normal_send() {
        assert_claude_background_continuation(RuntimeTaskKind::Process).await;
    }

    #[tokio::test]
    async fn claude_monitor_resumes_without_holding_the_foreground_open() {
        assert_claude_background_continuation(RuntimeTaskKind::Monitor).await;
    }

    async fn assert_claude_background_continuation(kind: RuntimeTaskKind) {
        let root = std::env::temp_dir().join(format!("koko-orchestrator-test-{}", Uuid::now_v7()));
        let paths = Paths::resolve(Some(root.clone())).unwrap();
        let settings = SettingsStore::load(&paths.settings).unwrap();
        let store = Store::open_in_memory().unwrap();
        let now = chrono::Utc::now();
        let project = Project {
            repo: None,
            repos: Vec::new(),
            id: Uuid::now_v7(),
            name: "fixture".into(),
            path: root.to_string_lossy().into_owned(),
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
        let thread = Thread {
            roots: Vec::new(),
            id: Uuid::now_v7(),
            project_id: project.id,
            title: "Fixture".into(),
            provider: ProviderInstance::default_for(ProviderKind::ClaudeCode),
            model: None,
            effort: None,
            permission_mode: PermissionMode::Supervised,
            status: ThreadStatus::Running,
            worktree: None,
            cwd: project.path.clone(),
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
        store.thread_upsert(&thread).unwrap();
        let (events_tx, _) = crate::bounded_broadcast::channel(32, 8 * 1024 * 1024);
        let orchestrator = Orchestrator::new(store.clone(), DriverRegistry::default(), events_tx, paths, settings);
        let turn_id = Uuid::now_v7();
        orchestrator
            .emit(
                thread.id,
                Some(turn_id),
                EventPayload::TurnStarted {
                    message_id: Uuid::now_v7(),
                    message: UserMessage::text("test"),
                    interaction_mode: Default::default(),
                },
            )
            .unwrap();
        let task = RuntimeTask {
            id: "agent-1".into(),
            thread_id: thread.id,
            origin_turn_id: turn_id,
            started_seq: 2,
            updated_seq: 2,
            kind,
            status: RuntimeTaskStatus::Running,
            title: "Explore".into(),
            detail: None,
            provider_type: Some("local_agent".into()),
            parent_id: None,
            tool_call_id: Some("launch-call".into()),
            provider_thread_id: None,
            model: None,
            effort: None,
            backgrounded: true,
            last_tool_name: None,
            usage: None,
            stats: RuntimeTaskStats::default(),
            capabilities: RuntimeTaskCapabilities::default(),
            started_at: now,
            updated_at: now,
            completed_at: None,
        };
        let live = Arc::new(LiveSession {
            session_instance_id: Uuid::now_v7(),
            native_session_id: Default::default(),
            session: Box::new(TestSession::default()),
            computer_tools: false,
            browser_tools: false,
            last_activity: std::sync::Mutex::new(SessionActivityTime::now()),
            released: AtomicBool::new(false),
            provider_ready: AtomicBool::new(false),
            retained: AtomicBool::new(false),
            catalog_broken: AtomicBool::new(false),
            stop_cleanup: AtomicBool::new(false),
            turn: Mutex::new(Some(ActiveTurn {
                response_id: Uuid::now_v7(),
                id: turn_id,
                started: std::time::Instant::now(),
                startup_started: std::time::Instant::now(),
                provider: ProviderKind::ClaudeCode,
                session_reused: false,
                first_event_observed: false,
                messages: HashMap::new(),
                active_messages: HashMap::new(),
                terminal_message_id: None,
                completed: false,
                pending_completion: None,
                internal: None,
                rotation_seed: None,
                login_recovery: None,
                login_recovery_attempted: false,
                network_edge_attempts: 0,
                tool_loop: Default::default(),
                progress_watch: Default::default(),
            })),
            continuation: Mutex::new(None),
            turn_ready: tokio::sync::Notify::new(),
            last_turn_id: Mutex::new(Some(turn_id)),
            tasks: Mutex::new(HashMap::from([(task.id.clone(), task)])),
            task_aliases: Mutex::new(HashMap::new()),
            deferred_checkpoints: Mutex::new(HashSet::new()),
            pending: Mutex::new(HashMap::new()),
            daemon_approvals: Mutex::new(HashMap::new()),
            app_tool_requests: Mutex::new(HashSet::new()),
            app_tool_permits: Arc::new(Semaphore::new(crate::app_tools::MAX_CONCURRENT_REQUESTS)),
            mcp_context_offered: Default::default(),
            brief_revision: Mutex::new(None),
            lead_settings: Mutex::new(None),
            context_usage: std::sync::Mutex::new(None),
            compaction_breaker: Default::default(),
            instructions_unconfirmed: AtomicBool::new(false),
            steers: SteerTracker::default(),
            pump_health: Default::default(),
        });
        orchestrator
            .handle_driver_event(
                thread.id,
                &live,
                DriverEvent::TextDelta { message_id: "provider-holding".into(), origin: EventOrigin::Root, delta: "Holding.".into() },
            )
            .await
            .unwrap();
        orchestrator
            .handle_driver_event(
                thread.id,
                &live,
                DriverEvent::MessageCompleted {
                    message_id: "provider-holding".into(),
                    origin: EventOrigin::Root,
                    text: "Holding.".into(),
                    thinking: None,
                },
            )
            .await
            .unwrap();
        let first_usage = Usage { input_tokens: 1, output_tokens: 2, cache_read_tokens: 0, cache_write_tokens: 0, ..Usage::default() };
        orchestrator
            .handle_driver_event(
                thread.id,
                &live,
                DriverEvent::TurnCompleted {
                    stop_reason: StopReason::Completed,
                    usage: first_usage,
                    cost_usd: Some(0.1),
                    duration_ms: 5,
                    anchors: TurnAnchors::default(),
                    partial: false,
                },
            )
            .await
            .unwrap();
        // Every background kind settles the foreground response; the report
        // later opens its own segment instead of folding into this one.
        assert!(live.turn.lock().await.is_none(), "background work may outlive the foreground request");
        assert_eq!(store.thread_get(thread.id).unwrap().unwrap().status, ThreadStatus::Idle);
        assert_eq!(
            store
                .events_for_thread(thread.id)
                .unwrap()
                .iter()
                .filter(|event| matches!(event.payload, EventPayload::TurnCompleted { .. }))
                .count(),
            1
        );
        // An update to the launching call arriving before the report must
        // never mark the settled turn as working again.
        orchestrator
            .handle_driver_event(
                thread.id,
                &live,
                DriverEvent::ToolStarted(ToolCall { id: "launch-call".into(), name: "Agent".into(), input: json!({}), parent_id: None }),
            )
            .await
            .unwrap();
        assert_eq!(store.thread_get(thread.id).unwrap().unwrap().status, ThreadStatus::Idle);
        assert!(
            !store
                .events_for_thread(thread.id)
                .unwrap()
                .iter()
                .any(|event| matches!(event.payload, EventPayload::TurnResumed | EventPayload::ToolCallStarted { .. })),
            "a launching-call update neither resumes the turn nor duplicates the call"
        );

        orchestrator
            .handle_driver_event(
                thread.id,
                &live,
                DriverEvent::RuntimeTaskCompleted(DriverRuntimeTaskUpdate::status("agent-1", RuntimeTaskStatus::Completed)),
            )
            .await
            .unwrap();
        if kind == RuntimeTaskKind::Agent {
            // A report can start another wave of work. Each wave is its own
            // segment: it resumes, settles, and leaves the thread idle.
            for wave in 2..=3 {
                orchestrator.handle_driver_event(thread.id, &live, DriverEvent::ResponseStarted).await.unwrap();
                let task = DriverRuntimeTask {
                    id: format!("task-{wave}"),
                    kind,
                    status: RuntimeTaskStatus::Running,
                    title: "Follow-up work".into(),
                    detail: None,
                    provider_type: None,
                    parent_id: None,
                    tool_call_id: None,
                    provider_thread_id: None,
                    model: None,
                    effort: None,
                    backgrounded: true,
                    last_tool_name: None,
                    usage: None,
                    stats: RuntimeTaskStats::default(),
                    capabilities: RuntimeTaskCapabilities::default(),
                };
                orchestrator.handle_driver_event(thread.id, &live, DriverEvent::RuntimeTaskStarted(task)).await.unwrap();
                orchestrator
                    .handle_driver_event(
                        thread.id,
                        &live,
                        DriverEvent::TurnCompleted {
                            stop_reason: StopReason::Completed,
                            usage: Usage::default(),
                            cost_usd: None,
                            duration_ms: 1,
                            anchors: TurnAnchors::default(),
                            partial: false,
                        },
                    )
                    .await
                    .unwrap();
                orchestrator
                    .handle_driver_event(
                        thread.id,
                        &live,
                        DriverEvent::RuntimeTaskCompleted(DriverRuntimeTaskUpdate::status(
                            format!("task-{wave}"),
                            RuntimeTaskStatus::Completed,
                        )),
                    )
                    .await
                    .unwrap();
                assert_eq!(store.thread_get(thread.id).unwrap().unwrap().status, ThreadStatus::Idle);
            }
        }
        orchestrator.handle_driver_event(thread.id, &live, DriverEvent::ResponseStarted).await.unwrap();
        assert_eq!(store.thread_get(thread.id).unwrap().unwrap().status, ThreadStatus::Running);
        assert!(!orchestrator.session_parked(thread.id, &live).await.unwrap());
        let resumed =
            store.events_for_thread(thread.id).unwrap().iter().filter(|event| matches!(event.payload, EventPayload::TurnResumed)).count();
        assert_eq!(resumed, if kind == RuntimeTaskKind::Agent { 3 } else { 1 });
        assert!(
            orchestrator.send(thread.id, UserMessage::text("continue?")).await.is_err(),
            "manual input must not replace a running continuation"
        );
        let queued = methods::QueuedMessage {
            id: Uuid::now_v7(),
            thread_id: thread.id,
            message: UserMessage::text("after the continuation"),
            paused: false,
        };
        orchestrator.enqueue(queued.clone()).unwrap();
        assert!(orchestrator.drain_queues().await.unwrap());
        assert_eq!(store.queue_list(None).unwrap().len(), 1);
        orchestrator.remove_queued(thread.id, queued.id).unwrap();
        orchestrator
            .handle_driver_event(
                thread.id,
                &live,
                DriverEvent::TextDelta { message_id: "provider-fragment-1".into(), origin: EventOrigin::Root, delta: "Final ".into() },
            )
            .await
            .unwrap();
        orchestrator
            .handle_driver_event(
                thread.id,
                &live,
                DriverEvent::TextDelta { message_id: "provider-fragment-2".into(), origin: EventOrigin::Root, delta: "answer".into() },
            )
            .await
            .unwrap();
        orchestrator
            .handle_driver_event(
                thread.id,
                &live,
                DriverEvent::MessageCompleted {
                    message_id: "provider-completion".into(),
                    origin: EventOrigin::Root,
                    text: "Final answer".into(),
                    thinking: None,
                },
            )
            .await
            .unwrap();
        orchestrator
            .handle_driver_event(
                thread.id,
                &live,
                DriverEvent::TurnCompleted {
                    stop_reason: StopReason::Completed,
                    usage: Usage { input_tokens: 3, output_tokens: 4, cache_read_tokens: 0, cache_write_tokens: 0, ..Usage::default() },
                    cost_usd: Some(0.2),
                    duration_ms: 7,
                    anchors: TurnAnchors::default(),
                    partial: false,
                },
            )
            .await
            .unwrap();

        let events = store.events_for_thread(thread.id).unwrap();
        let response_events = events
            .iter()
            .filter(|event| {
                matches!(event.payload, EventPayload::AssistantTextDelta { .. } | EventPayload::AssistantMessageCompleted { .. })
            })
            .collect::<Vec<_>>();
        assert_eq!(response_events.len(), 5);
        assert!(response_events.iter().all(|event| event.turn_id == Some(turn_id)));
        let message_ids = response_events
            .iter()
            .filter_map(|event| match event.payload {
                EventPayload::AssistantTextDelta { message_id, .. } | EventPayload::AssistantMessageCompleted { message_id, .. } => {
                    Some(message_id)
                }
                _ => None,
            })
            .collect::<Vec<_>>();
        assert_eq!(message_ids[0], message_ids[1]);
        assert!(message_ids[2..].windows(2).all(|pair| pair[0] == pair[1]));
        assert_ne!(message_ids[1], message_ids[2]);
        let completed = events
            .iter()
            .filter_map(|event| match &event.payload {
                EventPayload::TurnCompleted { usage, cost_usd, duration_ms, terminal_message_id, .. } => {
                    Some((usage, cost_usd, terminal_message_id, duration_ms))
                }
                _ => None,
            })
            .collect::<Vec<_>>();
        let segment_count = if kind == RuntimeTaskKind::Agent { 4 } else { 2 };
        assert_eq!(completed.len(), segment_count);
        let completed = &completed[completed.len() - 1..];
        assert_eq!(completed[0].0.input_tokens, 4);
        assert_eq!(completed[0].0.output_tokens, 6);
        assert!((completed[0].1.unwrap_or_default() - 0.3).abs() < f64::EPSILON);
        assert_eq!(*completed[0].2, Some(message_ids[2]));
        assert!(*completed[0].3 < 1_000, "the late segment's duration excludes the idle wait, got {}", completed[0].3);
        assert!(live.turn.lock().await.is_none());
        let projected = koko_store::project_transcript(&events);
        assert_eq!(
            projected.iter().filter(|entry| matches!(entry, TranscriptEntry::TurnSummary { .. })).count(),
            segment_count,
            "each segment keeps its own summary on reload"
        );
        assert_eq!(projected.iter().filter(|entry| matches!(entry, TranscriptEntry::User { .. })).count(), 1);
        assert_eq!(store.thread_get(thread.id).unwrap().unwrap().status, ThreadStatus::Idle);

        orchestrator.inner.sessions.lock().await.insert(thread.id, live.clone());
        let follow_up =
            methods::QueuedMessage { id: Uuid::now_v7(), thread_id: thread.id, message: UserMessage::text("next"), paused: false };
        orchestrator.enqueue(follow_up.clone()).unwrap();
        orchestrator.drain_queues().await.unwrap();
        assert!(store.queue_list(None).unwrap().is_empty());
        assert!(
            store
                .events_for_thread(thread.id)
                .unwrap()
                .iter()
                .any(|event| matches!(event.payload, EventPayload::TurnStarted { message_id, .. } if message_id == follow_up.id))
        );
        let pending = methods::QueuedMessage { id: Uuid::now_v7(), ..follow_up };
        orchestrator.enqueue(pending).unwrap();
        let mut late_completion = store.thread_get(thread.id).unwrap().unwrap();
        orchestrator.archive_thread(thread.id).await.unwrap();
        late_completion.status = ThreadStatus::Idle;
        orchestrator.update_thread(late_completion).unwrap();
        orchestrator.drain_queues().await.unwrap();
        assert_eq!(store.thread_get(thread.id).unwrap().unwrap().status, ThreadStatus::Archived);
        assert!(store.queue_list(None).unwrap().is_empty());
        orchestrator.shutdown().await;

        std::fs::remove_dir_all(root).unwrap();
    }

    struct Fixture {
        root: std::path::PathBuf,
        store: Store,
        orchestrator: Orchestrator,
        project: Project,
    }

    impl Fixture {
        fn new() -> Self {
            Self::with_drivers(DriverRegistry::default())
        }

        fn with_drivers(drivers: DriverRegistry) -> Self {
            Self::with_drivers_and_gateway(drivers, None)
        }

        fn with_drivers_and_gateway(drivers: DriverRegistry, gateway: Option<crate::native_tools_mcp::NativeToolsGateway>) -> Self {
            Self::build(drivers, gateway, false)
        }

        /// A fixture whose database is a real SQLite file (and WAL) under its data directory.
        fn on_disk() -> Self {
            Self::build(DriverRegistry::default(), None, true)
        }

        fn build(drivers: DriverRegistry, gateway: Option<crate::native_tools_mcp::NativeToolsGateway>, on_disk: bool) -> Self {
            let root = std::env::temp_dir().join(format!("koko-orchestrator-test-{}", Uuid::now_v7()));
            let paths = Paths::resolve(Some(root.clone())).unwrap();
            let settings = SettingsStore::load(&paths.settings).unwrap();
            // Koko tools for Antigravity are on by default, and turning them on runs this machine's
            // real `agy mcp add`. Tests start with them off; a test that needs them on stubs `agy`.
            let mut initial = settings.get();
            initial.antigravity.koko_tools = false;
            settings.set(initial).unwrap();
            // Large media goes to the data folder's `assets/`, as in the daemon (#298).
            let store = if on_disk {
                Store::open(&root.join("state.sqlite")).unwrap()
            } else {
                Store::open_in_memory().unwrap().with_media_dir(paths.assets.clone())
            };
            let now = chrono::Utc::now();
            let project = Project {
                repo: None,
                repos: Vec::new(),
                id: Uuid::now_v7(),
                name: "fixture".into(),
                path: root.to_string_lossy().into_owned(),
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
            let (events_tx, _) = crate::bounded_broadcast::channel(64, 8 * 1024 * 1024);
            let mut orchestrator = Orchestrator::new(store.clone(), drivers, events_tx, paths, settings);
            if let Some(gateway) = gateway {
                orchestrator = orchestrator.with_native_tools(gateway);
            }
            Self { root, store, orchestrator, project }
        }

        fn thread(&self, status: ThreadStatus) -> Thread {
            self.thread_with_provider(status, ProviderKind::ClaudeCode)
        }

        fn thread_with_provider(&self, status: ThreadStatus, provider: ProviderKind) -> Thread {
            let now = chrono::Utc::now();
            let thread = Thread {
                roots: Vec::new(),
                id: Uuid::now_v7(),
                project_id: self.project.id,
                title: "Fixture".into(),
                provider: ProviderInstance::default_for(provider),
                model: None,
                effort: None,
                permission_mode: PermissionMode::Supervised,
                status,
                worktree: None,
                cwd: self.project.path.clone(),
                provider_session_id: Some("provider-session".into()),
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
            self.store.thread_upsert(&thread).unwrap();
            thread
        }

        /// Attach a parked session whose last activity was `last_activity`.
        async fn park(&self, thread: &Thread, last_activity: Instant) -> (Arc<LiveSession>, Arc<AtomicUsize>) {
            let (live, closes, _) = self.park_recording(thread, last_activity).await;
            (live, closes)
        }

        async fn park_recording(
            &self,
            thread: &Thread,
            last_activity: Instant,
        ) -> (Arc<LiveSession>, Arc<AtomicUsize>, Arc<Mutex<Vec<UserMessage>>>) {
            self.park_recording_session(thread, last_activity, TestSession::default()).await
        }

        /// `park_recording` around a session the caller shaped (for example
        /// one whose sends start failing partway through a recovery).
        async fn park_recording_session(
            &self,
            thread: &Thread,
            last_activity: Instant,
            session: TestSession,
        ) -> (Arc<LiveSession>, Arc<AtomicUsize>, Arc<Mutex<Vec<UserMessage>>>) {
            let closes = session.closes.clone();
            let messages = session.messages.clone();
            let live = Arc::new(LiveSession {
                session_instance_id: Uuid::now_v7(),
                native_session_id: std::sync::Mutex::new(thread.provider_session_id.clone()),
                session: Box::new(session),
                computer_tools: false,
                browser_tools: false,
                last_activity: std::sync::Mutex::new(SessionActivityTime { monotonic: last_activity, wall: SystemTime::now() }),
                released: AtomicBool::new(false),
                provider_ready: AtomicBool::new(false),
                retained: AtomicBool::new(false),
                catalog_broken: AtomicBool::new(false),
                stop_cleanup: AtomicBool::new(false),
                turn: Mutex::new(None),
                continuation: Mutex::new(None),
                turn_ready: tokio::sync::Notify::new(),
                last_turn_id: Mutex::new(None),
                tasks: Mutex::new(HashMap::new()),
                task_aliases: Mutex::new(HashMap::new()),
                deferred_checkpoints: Mutex::new(HashSet::new()),
                pending: Mutex::new(HashMap::new()),
                daemon_approvals: Mutex::new(HashMap::new()),
                app_tool_requests: Mutex::new(HashSet::new()),
                app_tool_permits: Arc::new(Semaphore::new(crate::app_tools::MAX_CONCURRENT_REQUESTS)),
                mcp_context_offered: Default::default(),
                brief_revision: Mutex::new(None),
                lead_settings: Mutex::new(None),
                context_usage: std::sync::Mutex::new(None),
                compaction_breaker: Default::default(),
                instructions_unconfirmed: AtomicBool::new(false),
                steers: SteerTracker::default(),
                pump_health: Default::default(),
            });
            // A parked session stands in for a spawned one, whose
            // instructions already carried the model and effort line.
            self.orchestrator.identity_spawned(thread, &live, true);
            self.orchestrator.inner.sessions.lock().await.insert(thread.id, live.clone());
            (live, closes, messages)
        }

        async fn active_app_tool_session(&self, thread: &Thread) -> (Arc<LiveSession>, CapturedAppToolResponses) {
            let responses = Arc::new(Mutex::new(Vec::new()));
            let live = self.active_session(thread, TestSession { app_tool_responses: responses.clone(), ..Default::default() }).await;
            (live, responses)
        }

        /// A live session around `session` with an active turn.
        async fn active_session(&self, thread: &Thread, session: TestSession) -> Arc<LiveSession> {
            let live = Arc::new(LiveSession {
                session_instance_id: Uuid::now_v7(),
                native_session_id: std::sync::Mutex::new(thread.provider_session_id.clone()),
                session: Box::new(session),
                computer_tools: false,
                browser_tools: false,
                last_activity: std::sync::Mutex::new(SessionActivityTime::now()),
                released: AtomicBool::new(false),
                provider_ready: AtomicBool::new(false),
                retained: AtomicBool::new(false),
                catalog_broken: AtomicBool::new(false),
                stop_cleanup: AtomicBool::new(false),
                turn: Mutex::new(None),
                continuation: Mutex::new(None),
                turn_ready: tokio::sync::Notify::new(),
                last_turn_id: Mutex::new(None),
                tasks: Mutex::new(HashMap::new()),
                task_aliases: Mutex::new(HashMap::new()),
                deferred_checkpoints: Mutex::new(HashSet::new()),
                pending: Mutex::new(HashMap::new()),
                daemon_approvals: Mutex::new(HashMap::new()),
                app_tool_requests: Mutex::new(HashSet::new()),
                app_tool_permits: Arc::new(Semaphore::new(crate::app_tools::MAX_CONCURRENT_REQUESTS)),
                mcp_context_offered: Default::default(),
                brief_revision: Mutex::new(None),
                lead_settings: Mutex::new(None),
                context_usage: std::sync::Mutex::new(None),
                compaction_breaker: Default::default(),
                instructions_unconfirmed: AtomicBool::new(false),
                steers: SteerTracker::default(),
                pump_health: Default::default(),
            });
            self.orchestrator.identity_spawned(thread, &live, true);
            self.orchestrator.inner.sessions.lock().await.insert(thread.id, live.clone());
            self.orchestrator.send(thread.id, UserMessage::text("inspect workspace")).await.unwrap();
            live.turn_ready.notified().await;
            live
        }

        async fn has_session(&self, thread: &Thread) -> bool {
            self.orchestrator.inner.sessions.lock().await.contains_key(&thread.id)
        }

        fn release_events(&self, thread: &Thread) -> Vec<SessionReleaseReason> {
            self.store
                .events_for_thread(thread.id)
                .unwrap()
                .iter()
                .filter_map(|event| match event.payload {
                    EventPayload::ProviderSessionReleased { reason } => Some(reason),
                    _ => None,
                })
                .collect()
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.root);
        }
    }

    fn completed_response(stop_reason: StopReason) -> DriverEvent {
        DriverEvent::TurnCompleted {
            stop_reason,
            usage: Usage::default(),
            cost_usd: Some(0.0),
            duration_ms: 1,
            anchors: TurnAnchors::default(),
            partial: false,
        }
    }

    #[tokio::test]
    async fn computer_consent_resolves_in_the_daemon_and_is_reused_on_retry() {
        use crate::computer::{ConsentAnswer, ConsentRequest, Mode};
        let fixture = Fixture::new();
        fixture.orchestrator.inner.computer_answer_floor_ms.store(0, Ordering::Relaxed);
        let thread = fixture.thread(ThreadStatus::Idle);
        let (live, _) = fixture.active_app_tool_session(&thread).await;
        let turn_id = live.turn.lock().await.as_ref().unwrap().id;
        let request = || ConsentRequest {
            app: "Notes".into(),
            app_id: Some("com.apple.Notes".into()),
            mode: Mode::Background,
            first_action: "press @1".into(),
        };
        let asking = {
            let (orchestrator, live, thread_id) = (fixture.orchestrator.clone(), live.clone(), thread.id);
            tokio::spawn(async move { orchestrator.ask_computer_consent(thread_id, turn_id, &live, request()).await })
        };
        let approval_id = loop {
            if let Some(id) = live.daemon_approvals.lock().await.keys().next().copied() {
                break id;
            }
            tokio::task::yield_now().await;
        };
        assert_eq!(fixture.store.thread_get(thread.id).unwrap().unwrap().status, ThreadStatus::AwaitingApproval);
        tokio::time::timeout(Duration::from_secs(2), fixture.orchestrator.respond_approval(approval_id, ApprovalDecision::AllowAlways))
            .await
            .expect("answering a daemon approval must not deadlock")
            .unwrap();
        assert_eq!(asking.await.unwrap().unwrap(), ConsentAnswer::Session);
        assert_eq!(fixture.store.thread_get(thread.id).unwrap().unwrap().status, ThreadStatus::Running);
        // A retry in the same turn reuses the answer instead of opening a new card.
        let retry =
            tokio::time::timeout(Duration::from_secs(2), fixture.orchestrator.ask_computer_consent(thread.id, turn_id, &live, request()))
                .await
                .unwrap()
                .unwrap();
        assert_eq!(retry, ConsentAnswer::Session);
        assert_eq!(live.daemon_approvals.lock().await.len(), 1);
        assert_eq!(
            fixture.orchestrator.respond_approval(approval_id, ApprovalDecision::AllowOnce).await.unwrap(),
            ApprovalOutcome::AlreadySettled
        );
        fixture.orchestrator.resolve_finished_requests(thread.id, turn_id, &live).await.unwrap();
        assert!(live.daemon_approvals.lock().await.is_empty());
    }

    #[tokio::test]
    async fn a_computer_consent_card_ignores_answers_inside_its_answer_floor() {
        use crate::computer::{ConsentAnswer, ConsentRequest, Mode};
        let fixture = Fixture::new();
        fixture.orchestrator.inner.computer_answer_floor_ms.store(60_000, Ordering::Relaxed);
        let thread = fixture.thread(ThreadStatus::Idle);
        let (live, _) = fixture.active_app_tool_session(&thread).await;
        let turn_id = live.turn.lock().await.as_ref().unwrap().id;
        let asking = {
            let (orchestrator, live, thread_id) = (fixture.orchestrator.clone(), live.clone(), thread.id);
            tokio::spawn(async move {
                let request = ConsentRequest { app: "Notes".into(), app_id: None, mode: Mode::Foreground, first_action: "click @2".into() };
                orchestrator.ask_computer_consent(thread_id, turn_id, &live, request).await
            })
        };
        let approval_id = loop {
            if let Some(id) = live.daemon_approvals.lock().await.keys().next().copied() {
                break id;
            }
            tokio::task::yield_now().await;
        };
        // A click landing as the card appears is refused, whatever it chooses, and nothing is queued.
        for decision in [ApprovalDecision::AllowOnce, ApprovalDecision::Deny { reason: None }] {
            let error = fixture.orchestrator.respond_approval(approval_id, decision).await.unwrap_err().to_string();
            assert!(error.contains("can't be answered yet") && error.contains("60000 ms"), "{error}");
        }
        assert!(!asking.is_finished());
        assert_eq!(fixture.store.approvals_pending(Some(thread.id)).unwrap().len(), 1, "the card stays open");
        assert_eq!(fixture.store.thread_get(thread.id).unwrap().unwrap().status, ThreadStatus::AwaitingApproval);
        // Once the floor has passed, the same answer settles it.
        fixture.orchestrator.inner.computer_answer_floor_ms.store(0, Ordering::Relaxed);
        assert_eq!(
            fixture.orchestrator.respond_approval(approval_id, ApprovalDecision::AllowOnce).await.unwrap(),
            ApprovalOutcome::Settled
        );
        assert_eq!(asking.await.unwrap().unwrap(), ConsentAnswer::Turn);
    }

    /// The open card of the daemon's own questions, once there is one that `skip` does not name.
    async fn next_card(live: &LiveSession, skip: &[ApprovalId]) -> ApprovalId {
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                if let Some(id) = live.daemon_approvals.lock().await.keys().find(|id| !skip.contains(id)).copied() {
                    break id;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("a card")
    }

    #[tokio::test]
    async fn browser_consent_cards_carry_the_site_and_the_live_view_settles_a_hand_over() {
        use crate::browser_use::{APPROVAL_TOOL, Ask, ConsentRequest};
        use crate::computer::ConsentAnswer;
        use koko_protocol::methods::BrowserCommand;
        let fixture = Fixture::new();
        fixture.orchestrator.inner.computer_answer_floor_ms.store(0, Ordering::Relaxed);
        let thread = fixture.thread(ThreadStatus::Idle);
        let (live, _) = fixture.active_app_tool_session(&thread).await;
        let turn_id = live.turn.lock().await.as_ref().unwrap().id;
        let ask = |ask: Ask, key: &str, action: &str| {
            let request = ConsentRequest { ask, site: "example.com".into(), on_network: false, action: action.into(), key: key.into() };
            let (orchestrator, live, thread_id) = (fixture.orchestrator.clone(), live.clone(), thread.id);
            tokio::spawn(async move { orchestrator.ask_browser_consent(thread_id, turn_id, &live, request).await })
        };
        let asking = ask(Ask::Site, "example.com", "Open example.com");
        let site_card = next_card(&live, &[]).await;
        let shown = fixture.store.approvals_pending(Some(thread.id)).unwrap().remove(0);
        assert_eq!((shown.tool_name.as_str(), shown.summary.as_str()), (APPROVAL_TOOL, "Let this chat open example.com"));
        assert_eq!(shown.input, json!({ "ask": "site", "site": "example.com", "on_network": false, "action": "Open example.com" }));
        fixture
            .orchestrator
            .respond_approval(site_card, ApprovalDecision::Submit { response: json!({ "scope": "always" }) })
            .await
            .unwrap();
        assert_eq!(asking.await.unwrap().unwrap(), ConsentAnswer::Always);

        // Taking control from the live view is the answer to "your turn"; stopping there declines it.
        let asking = ask(Ask::HandOver, "one", "Sign in");
        let first = next_card(&live, &[site_card]).await;
        fixture.orchestrator.settle_hand_over(thread.id, ApprovalDecision::AllowOnce).await.unwrap();
        assert_eq!(asking.await.unwrap().unwrap(), ConsentAnswer::Turn);
        let asking = ask(Ask::HandOver, "two", "Sign in again");
        next_card(&live, &[site_card, first]).await;
        assert!(fixture.orchestrator.browser_command(thread.id, BrowserCommand::Take).await.is_err(), "there is no browser to take");
        fixture.orchestrator.settle_hand_over(thread.id, ApprovalDecision::Deny { reason: None }).await.unwrap();
        assert!(matches!(asking.await.unwrap().unwrap(), ConsentAnswer::Denied(_)));
        assert!(fixture.store.approvals_pending(Some(thread.id)).unwrap().is_empty());

        // A question whose call ended, because the user took control or pressed Stop, leaves with it.
        let asking = ask(Ask::Act, "press", "Press “Send”");
        tokio::time::timeout(Duration::from_secs(5), async {
            while fixture.store.approvals_pending(Some(thread.id)).unwrap().is_empty() {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("a card");
        asking.abort();
        tokio::time::timeout(Duration::from_secs(5), async {
            while !fixture.store.approvals_pending(Some(thread.id)).unwrap().is_empty() {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("the card goes with its call");
    }

    #[tokio::test]
    async fn a_page_password_is_a_private_card_whose_answer_is_never_stored() {
        use crate::browser_use::{SecretAnswer, SecretAsk, SecretKind};
        let fixture = Fixture::on_disk();
        let (thread, live) = fixture.tool_thread(PermissionMode::FullAccess).await;
        let turn_id = live.turn.lock().await.as_ref().unwrap().id;
        let token = format!("zq{}", Uuid::new_v4().simple());
        let ask = || {
            let request = SecretAsk {
                kind: SecretKind::Password,
                host: "bank.example".into(),
                embedded_in: None,
                field: "Password".into(),
                unencrypted: false,
                submits: true,
                attempt: 1,
            };
            let (orchestrator, live, thread_id) = (fixture.orchestrator.clone(), live.clone(), thread.id);
            tokio::spawn(async move { orchestrator.ask_browser_secret(thread_id, turn_id, &live, request).await })
        };
        let asking = ask();
        let card = secret_card(&live).await;
        let (request, _) = fixture.store.approval_get(card).unwrap().unwrap();
        assert_eq!((request.tool_name.as_str(), request.summary.as_str()), (PROMPT_REQUEST_TOOL, "Type your password for bank.example"));
        assert_eq!(
            (&request.input["purpose"], &request.input["host"], &request.input["submits"]),
            (&json!("web_password"), &json!("bank.example"), &json!(true))
        );
        // Full access does not answer it, and a plain yes is no answer.
        assert!(!asking.is_finished());
        assert!(fixture.orchestrator.respond_approval(card, ApprovalDecision::AllowOnce).await.is_err());
        fixture.orchestrator.respond_approval(card, ApprovalDecision::Submit { response: json!({ "secret": token }) }).await.unwrap();
        assert!(matches!(asking.await.unwrap().unwrap(), SecretAnswer::Typed(typed) if *typed == token));
        assert_eq!(resolved_decisions(&fixture, &thread), [ApprovalDecision::Submit { response: json!({ "secret": REDACTED_SECRET }) }]);
        assert!(live.daemon_approvals.lock().await.is_empty(), "no copy stays with the turn");
        assert!(files_containing(&fixture.root, &token).is_empty(), "the password is never written anywhere");

        let asking = ask();
        let card = secret_card(&live).await;
        fixture.orchestrator.respond_approval(card, ApprovalDecision::Deny { reason: None }).await.unwrap();
        assert!(matches!(asking.await.unwrap().unwrap(), SecretAnswer::Declined(_)));
        // The user took control: the call is dropped, and its card goes with it.
        let asking = ask();
        secret_card(&live).await;
        asking.abort();
        tokio::time::timeout(Duration::from_secs(5), async {
            while !fixture.store.approvals_pending(Some(thread.id)).unwrap().is_empty() {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("the card goes away");
        assert!(live.daemon_approvals.lock().await.is_empty());
    }

    #[tokio::test]
    async fn browser_tools_are_offered_only_where_they_work_and_reach_only_the_threads_files() {
        let fixture = Fixture::new();
        let (thread, live) = fixture.tool_thread(PermissionMode::FullAccess).await;
        assert!(!fixture.orchestrator.browser_available(&thread), "off until the user turns it on");
        let error =
            fixture.tool(&thread, &live, "one", "koko_browser_open", json!({ "address": "example.com" })).await.unwrap_err().to_string();
        assert!(error.contains("Settings"), "{error}");
        let error = fixture.tool(&thread, &live, "two", "koko_browser_nothing", json!({})).await.unwrap_err().to_string();
        assert!(!error.is_empty());
    }

    impl Fixture {
        /// A thread in `mode` with an active turn, ready for native tool calls.
        async fn tool_thread(&self, mode: PermissionMode) -> (Thread, Arc<LiveSession>) {
            let mut thread = self.thread(ThreadStatus::Idle);
            thread.permission_mode = mode;
            self.store.thread_upsert(&thread).unwrap();
            let (live, _) = self.active_app_tool_session(&thread).await;
            (thread, live)
        }

        async fn tool(
            &self,
            thread: &Thread,
            live: &LiveSession,
            call: &str,
            name: &str,
            args: serde_json::Value,
        ) -> anyhow::Result<serde_json::Value> {
            self.orchestrator.execute_native_app_tool_call(thread.id, live.session_instance_id, call, name, args).await
        }
    }

    #[tokio::test]
    async fn agents_edit_only_their_own_notes_and_tasks_and_never_close_tasks() {
        let fixture = Fixture::new();
        let (thread, live) = fixture.tool_thread(PermissionMode::FullAccess).await;
        let notes_changed = fixture.orchestrator.subscribe_notes();
        let mut tasks_changed = fixture.orchestrator.subscribe_tasks();

        // The user's note: append only.
        let user_note = fixture
            .orchestrator
            .note_create(methods::NotesCreateParams {
                scope: methods::NoteScope::Project,
                project_id: Some(fixture.project.id),
                title: Some("Plan".into()),
                body: Some("Ship it".into()),
                project_role: None,
                category: None,
            })
            .unwrap();
        let error = fixture
            .tool(&thread, &live, "u1", "koko_note_update", json!({"note_id": user_note.summary.id, "body": "mine now"}))
            .await
            .unwrap_err();
        assert!(error.to_string().contains("only append"), "{error}");
        let appended = fixture
            .tool(&thread, &live, "a1", "koko_note_append", json!({"note_id": user_note.summary.id, "text": "Found the bug."}))
            .await
            .unwrap();
        assert_eq!((appended["action"].clone(), appended["agent_editable"].clone()), (json!("appended"), json!(false)));
        assert_eq!(fixture.store.note_get(user_note.summary.id).unwrap().unwrap().body, "Ship it\n\nFound the bug.");
        // Without a note id the thread's own note is created and appended to.
        fixture.tool(&thread, &live, "a2", "koko_note_append", json!({"text": "First"})).await.unwrap();
        fixture.tool(&thread, &live, "a3", "koko_note_append", json!({"text": "Second"})).await.unwrap();
        assert_eq!(fixture.store.note_for_thread(thread.id).unwrap().unwrap().body, "First\n\nSecond");

        // An agent's note: fully editable, attributed, linked.
        let created = fixture.tool(&thread, &live, "c1", "koko_note_create", json!({"title": "Findings", "body": "one"})).await.unwrap();
        let note_id: Uuid = serde_json::from_value(created["id"].clone()).unwrap();
        assert_eq!(created["link"], json!(format!("koko://note/{note_id}")));
        assert_eq!(created["markdown"], json!(format!("[Findings](koko://note/{note_id})")));
        assert_eq!(created["created_by_thread"], json!(thread.id));
        assert_eq!(created["scope"], json!("project"));
        // Replacing text needs the revision it was based on.
        let error =
            fixture.tool(&thread, &live, "u2-blind", "koko_note_update", json!({"note_id": note_id, "body": "blind"})).await.unwrap_err();
        assert!(error.to_string().contains("Pass expected_revision") && error.to_string().contains("koko_note_read"), "{error}");
        let revision = created["revision"].as_i64().unwrap();
        let error = fixture
            .tool(
                &thread,
                &live,
                "u2-stale",
                "koko_note_update",
                json!({"note_id": note_id, "body": "stale", "expected_revision": revision - 1}),
            )
            .await
            .unwrap_err();
        assert!(error.to_string().contains("changed since you read it"), "{error}");
        assert_eq!(fixture.store.note_get(note_id).unwrap().unwrap().body, "one", "a rejected update writes nothing");
        fixture
            .tool(
                &thread,
                &live,
                "u2",
                "koko_note_update",
                json!({"note_id": note_id, "title": "Findings v2", "body": "two", "expected_revision": revision}),
            )
            .await
            .unwrap();
        let note = fixture.store.note_get(note_id).unwrap().unwrap();
        assert_eq!((note.summary.title.as_str(), note.body.as_str()), ("Findings v2", "two"));
        assert!(notes_changed.len() >= 4, "every write is published");

        // The user's task: append, check, priority; no title, no close, no review without a run.
        let user_task = fixture
            .orchestrator
            .task_item_create(methods::TaskItemsCreateParams {
                scope: methods::TaskScope::Project,
                project_id: Some(fixture.project.id),
                title: "Fix login".into(),
                body: Some("Redirect.\n\n- [ ] Lands on home\n- [ ] Has a test\n".into()),
                status: Some(methods::TaskStatus::Todo),
                priority: None,
                note_ids: None,
                source: None,
            })
            .unwrap();
        while tasks_changed.try_recv().is_ok() {}
        let error =
            fixture.tool(&thread, &live, "t1", "koko_task_update", json!({"task": user_task.key, "title": "Mine"})).await.unwrap_err();
        assert!(error.to_string().contains("cannot replace its title"), "{error}");
        for status in ["done", "canceled"] {
            let error = fixture
                .tool(&thread, &live, status, "koko_task_update", json!({"task": user_task.key, "status": status}))
                .await
                .unwrap_err();
            assert!(error.to_string().contains("Only the user closes a task"), "{error}");
        }
        let error = fixture
            .tool(&thread, &live, "t2", "koko_task_update", json!({"task": user_task.key, "status": "needs_review"}))
            .await
            .unwrap_err();
        assert!(error.to_string().contains("Claim it with koko_task_claim first"), "{error}");
        let updated = fixture
            .tool(
                &thread,
                &live,
                "t3",
                "koko_task_update",
                json!({"task": user_task.key, "append": "Safari only.", "check": [1], "priority": 2}),
            )
            .await
            .unwrap();
        assert_eq!((updated["criteria_done"].clone(), updated["priority"].clone()), (json!(1), json!(2)));
        assert_eq!(updated["markdown"], json!(format!("[{} {}](koko://task/{})", user_task.key, user_task.title, user_task.id)));
        let task = fixture.store.task_item_get(user_task.id).unwrap().unwrap();
        assert_eq!(task.body, "Redirect.\n\nSafari only.\n\n- [x] Lands on home\n- [ ] Has a test\n");
        assert!(tasks_changed.try_recv().is_ok(), "the update is published");

        // Claiming links this chat as the run; then it may hand the task over for review.
        let claimed = fixture.tool(&thread, &live, "k1", "koko_task_claim", json!({"task": user_task.key})).await.unwrap();
        assert_eq!((claimed["action"].clone(), claimed["status"].clone()), (json!("claimed"), json!("running")));
        let task = fixture.store.task_item_get(user_task.id).unwrap().unwrap();
        assert_eq!(task.runs.last().map(|run| run.thread_id), Some(thread.id));
        let context = fixture.tool(&thread, &live, "ctx", "koko_thread_context", json!({})).await.unwrap();
        assert_eq!(context["task"]["key"], json!(user_task.key), "the context names the task this chat runs");
        let reviewed = fixture
            .tool(
                &thread,
                &live,
                "t4",
                "koko_task_update",
                json!({"task": format!("koko://task/{}", user_task.id), "status": "needs_review"}),
            )
            .await
            .unwrap();
        assert_eq!(reviewed["status"], json!("needs_review"));
        // Another chat cannot claim a task whose run is live.
        let (other, other_live) = fixture.tool_thread(PermissionMode::FullAccess).await;
        let second = fixture
            .orchestrator
            .task_item_create(methods::TaskItemsCreateParams {
                scope: methods::TaskScope::Global,
                project_id: None,
                title: "Busy".into(),
                body: None,
                status: None,
                priority: None,
                note_ids: None,
                source: None,
            })
            .unwrap();
        fixture.tool(&other, &other_live, "k2", "koko_task_claim", json!({"task": second.key})).await.unwrap();
        let error = fixture.tool(&thread, &live, "k3", "koko_task_claim", json!({"task": second.key})).await.unwrap_err();
        assert!(error.to_string().contains("already has a run in progress in another chat"), "{error}");

        // An agent's task lands in the Inbox, attributed, and is fully editable.
        let filed = fixture
            .tool(
                &thread,
                &live,
                "n1",
                "koko_task_create",
                json!({"title": "Flaky test", "description": "Seen twice.", "criteria": ["Passes 20 runs"], "priority": 3}),
            )
            .await
            .unwrap();
        assert_eq!((filed["status"].clone(), filed["created_by_thread"].clone()), (json!("inbox"), json!(thread.id)));
        let filed_id: Uuid = serde_json::from_value(filed["id"].clone()).unwrap();
        assert_eq!(fixture.store.task_item_get(filed_id).unwrap().unwrap().body, "Seen twice.\n\n- [ ] Passes 20 runs\n");
        fixture.tool(&thread, &live, "n2", "koko_task_update", json!({"task": filed["key"], "title": "Flaky login test"})).await.unwrap();
        // A retried call returns the first result instead of filing twice.
        let retried = fixture
            .tool(
                &thread,
                &live,
                "n1",
                "koko_task_create",
                json!({"title": "Flaky test", "description": "Seen twice.", "criteria": ["Passes 20 runs"], "priority": 3}),
            )
            .await
            .unwrap();
        assert_eq!(retried["id"], filed["id"]);
        let reads = fixture.tool(&thread, &live, "r1", "koko_tasks_list", json!({"query": "flaky"})).await.unwrap();
        assert_eq!(reads["tasks"].as_array().unwrap().len(), 1);
        let read = fixture.tool(&thread, &live, "r2", "koko_task_read", json!({"task": user_task.key})).await.unwrap();
        assert_eq!(read["criteria"][0], json!({"number": 1, "text": "Lands on home", "checked": true}));
        let search = fixture.tool(&thread, &live, "r3", "koko_notes_search", json!({"query": "findings"})).await.unwrap();
        assert_eq!(search["notes"][0]["id"], json!(note_id));

        // The daemon stops a turn after ten filed tasks.
        for index in 1..super::agent_items::MAX_TASK_CREATES_PER_TURN {
            fixture
                .tool(&thread, &live, &format!("cap{index}"), "koko_task_create", json!({"title": format!("Follow-up {index}")}))
                .await
                .unwrap();
        }
        let error = fixture.tool(&thread, &live, "cap-over", "koko_task_create", json!({"title": "One too many"})).await.unwrap_err();
        assert!(error.to_string().contains("ask the user"), "{error}");
    }

    #[tokio::test]
    async fn supervised_note_and_task_writes_ask_and_remember_allow_for_this_thread() {
        let fixture = Fixture::new();
        let (thread, live) = fixture.tool_thread(PermissionMode::Supervised).await;
        // Reads never ask.
        fixture.tool(&thread, &live, "list", "koko_tasks_list", json!({})).await.unwrap();
        assert!(live.daemon_approvals.lock().await.is_empty());

        let creating = {
            let (orchestrator, thread_id, session) = (fixture.orchestrator.clone(), thread.id, live.session_instance_id);
            tokio::spawn(async move {
                orchestrator
                    .execute_native_app_tool_call(thread_id, session, "c1", "koko_task_create", json!({"title": "Fix flaky login test"}))
                    .await
            })
        };
        let approval_id = loop {
            if let Some(id) = live.daemon_approvals.lock().await.keys().next().copied() {
                break id;
            }
            tokio::task::yield_now().await;
        };
        let (request, _) = fixture.store.approval_get(approval_id).unwrap().unwrap();
        assert_eq!(request.tool_name, "koko_notes_tasks");
        assert_eq!(request.summary, "Create task 'Fix flaky login test' in fixture");
        assert_eq!((request.input["action"].clone(), request.input["tool"].clone()), (json!("create_task"), json!("koko_task_create")));
        assert!(fixture.store.task_items_list().unwrap().is_empty(), "nothing is filed before the user answers");
        fixture.orchestrator.respond_approval(approval_id, ApprovalDecision::AllowAlways).await.unwrap();
        let created = creating.await.unwrap().unwrap();
        assert_eq!(created["title"], json!("Fix flaky login test"));
        // "Allow for this thread" covers later writes without another card.
        fixture.tool(&thread, &live, "c2", "koko_note_append", json!({"text": "noted"})).await.unwrap();
        assert_eq!(live.daemon_approvals.lock().await.len(), 1);

        // A denial in another supervised thread is reported and writes nothing.
        let (other, other_live) = fixture.tool_thread(PermissionMode::AcceptEdits).await;
        let denied = {
            let (orchestrator, thread_id, session) = (fixture.orchestrator.clone(), other.id, other_live.session_instance_id);
            tokio::spawn(async move {
                orchestrator
                    .execute_native_app_tool_call(thread_id, session, "d1", "koko_note_create", json!({"title": "Nope", "body": ""}))
                    .await
            })
        };
        let approval_id = loop {
            if let Some(id) = other_live.daemon_approvals.lock().await.keys().next().copied() {
                break id;
            }
            tokio::task::yield_now().await;
        };
        fixture.orchestrator.respond_approval(approval_id, ApprovalDecision::Deny { reason: None }).await.unwrap();
        let error = denied.await.unwrap().unwrap_err();
        assert!(error.to_string().contains("The user declined"), "{error}");
        assert!(fixture.store.notes_list().unwrap().iter().all(|note| note.title != "Nope"));
    }

    impl Fixture {
        fn user_task(&self, title: &str, status: methods::TaskStatus) -> methods::TaskItem {
            let task = self
                .orchestrator
                .task_item_create(methods::TaskItemsCreateParams {
                    scope: methods::TaskScope::Project,
                    project_id: Some(self.project.id),
                    title: title.into(),
                    body: None,
                    status: Some(methods::TaskStatus::Todo),
                    priority: None,
                    note_ids: None,
                    source: None,
                })
                .unwrap();
            if status != methods::TaskStatus::Todo {
                self.store.task_item_set_status(task.id, status, None).unwrap();
            }
            self.store.task_item_get(task.id).unwrap().unwrap()
        }

        /// The first daemon approval card of `live` that is not in `seen`.
        async fn next_card(&self, live: &LiveSession, seen: &[ApprovalId]) -> ApprovalId {
            tokio::time::timeout(Duration::from_secs(5), async {
                loop {
                    if let Some(id) = live.daemon_approvals.lock().await.keys().find(|id| !seen.contains(id)).copied() {
                        break id;
                    }
                    tokio::task::yield_now().await;
                }
            })
            .await
            .expect("an approval card opens")
        }

        fn spawn_tool(
            &self,
            thread: &Thread,
            live: &LiveSession,
            call: &str,
            name: &'static str,
            args: serde_json::Value,
        ) -> tokio::task::JoinHandle<anyhow::Result<serde_json::Value>> {
            let (orchestrator, thread_id, session, call) =
                (self.orchestrator.clone(), thread.id, live.session_instance_id, call.to_owned());
            tokio::spawn(async move { orchestrator.execute_native_app_tool_call(thread_id, session, &call, name, args).await })
        }
    }

    #[tokio::test]
    async fn agent_status_changes_never_reopen_pull_back_or_hand_over_a_stale_run() {
        use methods::TaskStatus;
        let fixture = Fixture::new();
        let (thread, live) = fixture.tool_thread(PermissionMode::FullAccess).await;
        // Inbox and To do only move between each other.
        let inbox = fixture.user_task("Triage", TaskStatus::Inbox);
        let moved = fixture.tool(&thread, &live, "m1", "koko_task_update", json!({"task": inbox.key, "status": "todo"})).await.unwrap();
        assert_eq!(moved["status"], json!("todo"));
        // Closed, running and in-review tasks are never moved back.
        for status in [TaskStatus::Done, TaskStatus::Canceled, TaskStatus::Running, TaskStatus::NeedsReview] {
            let task = fixture.user_task("Settled", status);
            for target in ["inbox", "todo"] {
                let error = fixture
                    .tool(&thread, &live, &format!("{status:?}-{target}"), "koko_task_update", json!({"task": task.key, "status": target}))
                    .await
                    .unwrap_err();
                assert!(error.to_string().contains("only between Inbox and To do"), "{status:?} -> {target}: {error}");
                assert_eq!(fixture.store.task_item_get(task.id).unwrap().unwrap().status, status);
            }
        }

        // The handover needs the task Running...
        let task = fixture.user_task("Fix login", TaskStatus::Todo);
        fixture.tool(&thread, &live, "k1", "koko_task_claim", json!({"task": task.key})).await.unwrap();
        fixture.store.task_item_set_status(task.id, TaskStatus::Todo, None).unwrap();
        let error =
            fixture.tool(&thread, &live, "h1", "koko_task_update", json!({"task": task.key, "status": "needs_review"})).await.unwrap_err();
        assert!(error.to_string().contains("not Running"), "{error}");
        assert_eq!(fixture.store.task_item_get(task.id).unwrap().unwrap().status, TaskStatus::Todo);

        // ...and this chat's run to be the latest one.
        let (newer, _) = fixture.tool_thread(PermissionMode::FullAccess).await;
        fixture.store.task_run_start(task.id, newer.id, &newer.provider, None, &[]).unwrap();
        let error =
            fixture.tool(&thread, &live, "h2", "koko_task_update", json!({"task": task.key, "status": "needs_review"})).await.unwrap_err();
        assert!(error.to_string().contains("newer run"), "{error}");
        assert_eq!(fixture.store.task_item_get(task.id).unwrap().unwrap().status, TaskStatus::Running);
    }

    #[tokio::test]
    async fn one_chat_claims_several_tasks_and_hands_them_over_together_or_one_by_one() {
        let fixture = Fixture::new();
        let (thread, live) = fixture.tool_thread(PermissionMode::FullAccess).await;
        let (a, b, c) = (
            fixture.user_task("First", methods::TaskStatus::Todo),
            fixture.user_task("Second", methods::TaskStatus::Todo),
            fixture.user_task("Third", methods::TaskStatus::Todo),
        );
        let status = |task: &methods::TaskItem| fixture.store.task_item_get(task.id).unwrap().unwrap().status;

        // A list claims every task, and the chat is the run of each.
        let claimed = fixture.tool(&thread, &live, "m1", "koko_task_claim", json!({"tasks": [a.key, b.key]})).await.unwrap();
        assert_eq!(claimed["claimed"].as_array().unwrap().len(), 2);
        for task in [&a, &b] {
            let current = fixture.store.task_item_get(task.id).unwrap().unwrap();
            assert_eq!((current.status, current.runs.last().map(|run| run.thread_id)), (methods::TaskStatus::Running, Some(thread.id)));
        }
        // A later claim in the same chat adds a third task; claiming again is idempotent.
        fixture.tool(&thread, &live, "m2", "koko_task_claim", json!({"task": c.key})).await.unwrap();
        fixture.tool(&thread, &live, "m3", "koko_task_claim", json!({"tasks": [c.key, a.key]})).await.unwrap();
        assert_eq!(fixture.store.task_runs_for_thread(thread.id).unwrap().len(), 3);
        assert_eq!(fixture.store.task_item_get(a.id).unwrap().unwrap().runs.len(), 1, "no second run");

        // One task is handed over early; claiming another reopens only the claimed one.
        let reviewed =
            fixture.tool(&thread, &live, "m4", "koko_task_update", json!({"task": a.key, "status": "needs_review"})).await.unwrap();
        assert_eq!(reviewed["status"], json!("needs_review"));
        assert_eq!(
            (status(&a), status(&b), status(&c)),
            (methods::TaskStatus::NeedsReview, methods::TaskStatus::Running, methods::TaskStatus::Running)
        );
        fixture.tool(&thread, &live, "m5", "koko_task_update", json!({"task": b.key, "status": "needs_review"})).await.unwrap();
        fixture.tool(&thread, &live, "m6", "koko_task_claim", json!({"task": c.key})).await.unwrap();
        assert_eq!(
            (status(&a), status(&b), status(&c)),
            (methods::TaskStatus::NeedsReview, methods::TaskStatus::NeedsReview, methods::TaskStatus::Running)
        );
        // Reopening one task leaves the others' handover alone; reclaiming it comes back Running.
        fixture.tool(&thread, &live, "m7", "koko_task_claim", json!({"task": b.key})).await.unwrap();
        assert_eq!((status(&a), status(&b)), (methods::TaskStatus::NeedsReview, methods::TaskStatus::Running));

        // The turn's end moves the tasks still Running, and only those, to Needs review.
        let turn = live.turn.lock().await.as_ref().map(|turn| turn.id);
        fixture
            .orchestrator
            .emit(
                thread.id,
                turn,
                EventPayload::TurnCompleted {
                    stop_reason: StopReason::Completed,
                    usage: Usage::default(),
                    cost_usd: None,
                    duration_ms: 1,
                    terminal_message_id: None,
                    quiet: false,
                },
            )
            .unwrap();
        for task in [&a, &b, &c] {
            assert_eq!(status(task), methods::TaskStatus::NeedsReview, "{}", task.key);
        }
    }

    #[tokio::test]
    async fn a_list_claim_is_all_or_none_and_refuses_closed_or_busy_tasks() {
        let fixture = Fixture::new();
        let (thread, live) = fixture.tool_thread(PermissionMode::FullAccess).await;
        let (other, other_live) = fixture.tool_thread(PermissionMode::FullAccess).await;
        let (a, busy, closed) = (
            fixture.user_task("Free", methods::TaskStatus::Todo),
            fixture.user_task("Busy", methods::TaskStatus::Todo),
            fixture.user_task("Closed", methods::TaskStatus::Done),
        );
        fixture.tool(&other, &other_live, "o1", "koko_task_claim", json!({"task": busy.key})).await.unwrap();

        let error = fixture.tool(&thread, &live, "l1", "koko_task_claim", json!({"tasks": [a.key, busy.key]})).await.unwrap_err();
        assert!(error.to_string().contains("already has a run in progress in another chat"), "{error}");
        let error = fixture.tool(&thread, &live, "l2", "koko_task_claim", json!({"tasks": [a.key, closed.key]})).await.unwrap_err();
        assert!(error.to_string().contains("closed"), "{error}");
        let error = fixture.tool(&thread, &live, "l3", "koko_task_claim", json!({"task": a.key, "tasks": [a.key]})).await.unwrap_err();
        assert!(error.to_string().contains("either task or tasks"), "{error}");
        let keys: Vec<String> = (0..11).map(|_| a.key.clone()).collect();
        let error = fixture.tool(&thread, &live, "l4", "koko_task_claim", json!({"tasks": keys})).await.unwrap_err();
        assert!(error.to_string().contains("at most 10"), "{error}");
        let free = fixture.store.task_item_get(a.id).unwrap().unwrap();
        assert!(free.runs.is_empty() && free.status == methods::TaskStatus::Todo, "nothing was claimed");
        assert!(fixture.store.task_runs_for_thread(thread.id).unwrap().is_empty());
    }

    #[tokio::test]
    async fn parallel_task_creates_stop_at_the_cap_even_while_cards_are_open() {
        let fixture = Fixture::new();
        let cap = super::agent_items::MAX_TASK_CREATES_PER_TURN as usize;
        // Full access: parallel calls race straight to the store.
        let (thread, live) = fixture.tool_thread(PermissionMode::FullAccess).await;
        let calls: Vec<_> = (0..cap + 5)
            .map(|index| {
                fixture.spawn_tool(&thread, &live, &format!("p{index}"), "koko_task_create", json!({"title": format!("Task {index}")}))
            })
            .collect();
        let mut filed = 0;
        for call in calls {
            match call.await.unwrap() {
                Ok(_) => filed += 1,
                Err(error) => assert!(error.to_string().contains("the most allowed"), "{error}"),
            }
        }
        assert_eq!(filed, cap);
        assert_eq!(fixture.store.task_items_list().unwrap().len(), cap);

        // Supervised: creates waiting on a card hold their slot, so no eleventh card opens.
        let (thread, live) = fixture.tool_thread(PermissionMode::Supervised).await;
        let calls: Vec<_> = (0..cap + 2)
            .map(|index| {
                fixture.spawn_tool(&thread, &live, &format!("s{index}"), "koko_task_create", json!({"title": format!("Card {index}")}))
            })
            .collect();
        let mut cards = Vec::new();
        while cards.len() < cap {
            cards.push(fixture.next_card(&live, &cards).await);
        }
        for card in &cards {
            fixture.orchestrator.respond_approval(*card, ApprovalDecision::AllowOnce).await.unwrap();
        }
        let mut filed = 0;
        for call in calls {
            if call.await.unwrap().is_ok() {
                filed += 1;
            }
        }
        assert_eq!(filed, cap);
        assert_eq!(live.daemon_approvals.lock().await.len(), cap, "the calls over the cap never asked");
    }

    #[tokio::test]
    async fn allow_once_covers_one_write_and_only_its_retry() {
        let fixture = Fixture::new();
        let (thread, live) = fixture.tool_thread(PermissionMode::Supervised).await;
        let append = json!({"text": "Same line"});
        let first = fixture.spawn_tool(&thread, &live, "a1", "koko_note_append", append.clone());
        let card = fixture.next_card(&live, &[]).await;
        fixture.orchestrator.respond_approval(card, ApprovalDecision::AllowOnce).await.unwrap();
        let written = first.await.unwrap().unwrap();
        // A retry of the same call returns its receipt without asking.
        let retried = fixture.tool(&thread, &live, "a1", "koko_note_append", append.clone()).await.unwrap();
        assert_eq!(retried, written);
        assert_eq!(live.daemon_approvals.lock().await.len(), 1);
        // An identical second write needs its own answer.
        let second = fixture.spawn_tool(&thread, &live, "a2", "koko_note_append", append.clone());
        let second_card = fixture.next_card(&live, &[card]).await;
        assert!(!second.is_finished(), "the second write waits for the user");
        fixture.orchestrator.respond_approval(second_card, ApprovalDecision::AllowOnce).await.unwrap();
        second.await.unwrap().unwrap();
        assert_eq!(fixture.store.note_for_thread(thread.id).unwrap().unwrap().body, "Same line\n\nSame line");

        // Two identical calls waiting on one card: the answer covers one of them.
        let both = [
            fixture.spawn_tool(&thread, &live, "b1", "koko_note_append", json!({"text": "Twin"})),
            fixture.spawn_tool(&thread, &live, "b2", "koko_note_append", json!({"text": "Twin"})),
        ];
        let shared = fixture.next_card(&live, &[card, second_card]).await;
        // Let both calls reach the card before it is answered.
        for _ in 0..50 {
            tokio::task::yield_now().await;
        }
        fixture.orchestrator.respond_approval(shared, ApprovalDecision::AllowOnce).await.unwrap();
        let again = fixture.next_card(&live, &[card, second_card, shared]).await;
        fixture.orchestrator.respond_approval(again, ApprovalDecision::AllowOnce).await.unwrap();
        for call in both {
            call.await.unwrap().unwrap();
        }
        assert_eq!(fixture.store.note_for_thread(thread.id).unwrap().unwrap().body, "Same line\n\nSame line\n\nTwin\n\nTwin");
        assert_eq!(live.daemon_approvals.lock().await.len(), 4);
    }

    #[tokio::test]
    async fn thread_context_starts_catalog_refresh_without_waiting_for_probes() {
        let fixture = Fixture::new();
        let thread = fixture.thread(ThreadStatus::Idle);
        let (live, _) = fixture.active_app_tool_session(&thread).await;
        let first = fixture
            .orchestrator
            .execute_native_app_tool_call(thread.id, live.session_instance_id, "context-before-catalog", "koko_thread_context", json!({}))
            .await
            .unwrap();
        assert_eq!(first["provider_catalog_state"], "loading");
        assert_eq!(first["providers"].as_array().unwrap().len(), ProviderKind::ALL.len());

        let cached = tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                let value = fixture
                    .orchestrator
                    .execute_native_app_tool_call(
                        thread.id,
                        live.session_instance_id,
                        "context-after-catalog",
                        "koko_thread_context",
                        json!({}),
                    )
                    .await
                    .unwrap();
                if value["provider_catalog_state"] == "cached" {
                    break value;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        assert_eq!(cached["providers"].as_array().unwrap().len(), ProviderKind::ALL.len());
        assert!(cached["providers"].as_array().unwrap().iter().all(|provider| provider["models"].is_array()));
    }

    /// Records the bridge each spawned session is given.
    struct BridgeCapture {
        kind: ProviderKind,
        bridges: Arc<std::sync::Mutex<Vec<Option<koko_drivers::NativeToolBridge>>>>,
    }

    #[async_trait::async_trait]
    impl koko_drivers::AgentDriver for BridgeCapture {
        fn kind(&self) -> ProviderKind {
            self.kind
        }

        async fn probe(&self, _binary: Option<&PathBuf>) -> ProviderStatus {
            ProviderStatus {
                kind: self.kind,
                display_name: "Capture".into(),
                available: true,
                binary_path: None,
                version: None,
                unavailable_reason: None,
                supported_permission_modes: PermissionMode::ALL.to_vec(),
                supports_fork: false,
                supports_model_switch: false,
                supports_effort_switch: false,
                supported_efforts: vec![],
                models: vec![],
                instances: vec![],
            }
        }

        async fn spawn(&self, config: koko_drivers::SessionConfig) -> koko_drivers::Result<koko_drivers::SpawnedSession> {
            self.bridges.lock().unwrap().push(config.native_tool_bridge);
            let (_tx, events) = tokio::sync::mpsc::channel(1);
            Ok(koko_drivers::SpawnedSession { session: Box::new(TestSession::default()), events })
        }
    }

    fn capture_fixture(kind: ProviderKind) -> (Fixture, Arc<std::sync::Mutex<Vec<Option<koko_drivers::NativeToolBridge>>>>) {
        let bridges = Arc::new(std::sync::Mutex::new(Vec::new()));
        let mut drivers = DriverRegistry::default();
        drivers.register(Arc::new(BridgeCapture { kind, bridges: bridges.clone() }));
        let gateway = crate::native_tools_mcp::NativeToolsGateway::default();
        (Fixture::with_drivers_and_gateway(drivers, Some(gateway)), bridges)
    }

    #[tokio::test]
    async fn every_new_session_receives_the_guide_for_its_own_tools_unless_turned_off() {
        let (fixture, bridges) = capture_fixture(ProviderKind::Codex);
        let thread = fixture.thread_with_provider(ThreadStatus::Idle, ProviderKind::Codex);
        let spawn = || async {
            let live = fixture.orchestrator.spawn_session(&thread, None).await.unwrap();
            fixture.orchestrator.revoke_native_session(&live);
            bridges.lock().unwrap().last().cloned().flatten().expect("bridge")
        };

        let first = spawn().await;
        let guide = first.guide().expect("an ordinary thread gets the guide").to_owned();
        assert_eq!(first.provider_instructions().as_deref(), Some(guide.as_str()), "no coordinator role on an ordinary thread");
        assert!(guide.starts_with("# Working in Koko") && guide.contains("## Notes and tasks"));
        assert!(guide.contains("Selected model for this turn: the default model"), "{guide}");
        assert!(guide.contains("Selected reasoning effort for this turn: the default effort"), "{guide}");
        assert!(!guide.contains("The user's Mac"), "Codex has no Koko computer tools");
        assert_eq!(spawn().await.guide(), Some(guide.as_str()), "respawn and resume keep the prefix byte-identical");

        let mut settings = fixture.orchestrator.inner.settings.get();
        settings.tell_agents_about_koko = false;
        fixture.orchestrator.inner.settings.set(settings).unwrap();
        let off = spawn().await;
        let off_guide = off.guide().expect("the model and effort line still rides");
        assert!(!off_guide.contains("# Working in Koko"), "{off_guide}");
        assert!(off_guide.contains("Selected model for this turn:"), "{off_guide}");
        assert_eq!(off.provider_instructions().as_deref(), Some(off_guide));
        assert!(off.tools().next().is_some(), "turning the guide off leaves the tools alone");
    }

    #[tokio::test]
    async fn preview_open_tool_reports_status_notifies_clients_and_archive_revokes_tickets() {
        let fixture = Fixture::new();
        // The fixture project is the data directory, which previews never serve.
        let work = std::env::temp_dir().join(format!("koko-preview-tool-{}", Uuid::now_v7()));
        std::fs::create_dir_all(&work).unwrap();
        let work = work.canonicalize().unwrap();
        std::fs::write(work.join("mock.html"), "<p>mock</p>").unwrap();
        let mut thread = fixture.thread_with_provider(ThreadStatus::Idle, ProviderKind::Pi);
        thread.cwd = work.to_string_lossy().into_owned();
        fixture.orchestrator.inner.store.thread_upsert(&thread).unwrap();
        let (live, _) = fixture.active_app_tool_session(&thread).await;
        let call = |id: &'static str, args: serde_json::Value| {
            fixture.orchestrator.execute_native_app_tool_call(thread.id, live.session_instance_id, id, "koko_preview_open", args)
        };
        // Nobody is listening yet.
        assert_eq!(call("p0", json!({"target": "mock.html"})).await.unwrap()["status"], "no_client");
        let mut clients = fixture.orchestrator.subscribe_preview_requests();
        let shown = call("p1", json!({"target": "mock.html", "title": "Mock"})).await.unwrap();
        assert_eq!(shown["status"], "shown");
        let note = clients.try_recv().unwrap();
        assert_eq!((note.thread_id, note.title.as_deref(), note.requested_by_agent), (thread.id, Some("Mock"), true));
        assert!(note.target.ends_with("mock.html") && std::path::Path::new(&note.target).is_absolute());
        assert_eq!(call("p2", json!({"target": "http://localhost:5173"})).await.unwrap()["status"], "shown");
        assert_eq!(call("p3", json!({"target": "https://example.com/docs"})).await.unwrap()["status"], "opens_in_browser");
        let error = call("p4", json!({"target": "mock.html", "thread_id": Uuid::now_v7()})).await.unwrap_err();
        assert!(error.to_string().contains("bound to the current thread"), "{error}");
        assert!(call("p5", json!({"target": "mock.html", "allow_folder": true})).await.is_err(), "agents cannot grant folders");
        // Archiving a thread revokes its preview tickets.
        let ticket =
            fixture.orchestrator.inner.previews.mint(crate::previews::tickets::TicketKind::Files { root: work.clone() }, thread.id, None);
        assert!(fixture.orchestrator.inner.previews.lookup(&ticket).is_some());
        fixture.orchestrator.archive_thread(thread.id).await.unwrap();
        assert!(fixture.orchestrator.inner.previews.lookup(&ticket).is_none());
        let _ = std::fs::remove_dir_all(&work);
    }

    #[tokio::test]
    async fn app_tool_request_roundtrips_through_the_event_pump() {
        let fixture = Fixture::new();
        std::fs::write(fixture.root.join("bridge.txt"), "through the daemon").unwrap();
        let thread = fixture.thread_with_provider(ThreadStatus::Idle, ProviderKind::Pi);
        let (live, responses) = fixture.active_app_tool_session(&thread).await;
        let (tx, rx) = tokio::sync::mpsc::channel(4);
        let pump = tokio::spawn(fixture.orchestrator.clone().pump(thread.id, live, rx));

        tx.send(DriverEvent::AppToolRequest {
            request_id: "request-1".into(),
            name: "koko_read_file".into(),
            arguments: json!({ "path": "bridge.txt" }),
        })
        .await
        .unwrap();

        tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                if !responses.lock().await.is_empty() {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        let response = responses.lock().await.pop().unwrap();
        assert_eq!(response.0, "request-1");
        assert_eq!(response.1.unwrap()["content"], "through the daemon");
        drop(tx);
        pump.abort();
    }

    #[tokio::test]
    async fn app_tool_request_from_a_replaced_session_is_rejected() {
        let fixture = Fixture::new();
        let thread = fixture.thread_with_provider(ThreadStatus::Idle, ProviderKind::Pi);
        let (stale, responses) = fixture.active_app_tool_session(&thread).await;
        let (replacement, _) = fixture.park(&thread, Instant::now()).await;
        assert!(!Arc::ptr_eq(&stale, &replacement));

        fixture
            .orchestrator
            .queue_app_tool_request(thread.id, stale, "stale-request".into(), "koko_thread_context".into(), json!({}))
            .await;
        tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                if !responses.lock().await.is_empty() {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        let (_, response) = responses.lock().await.pop().unwrap();
        assert!(response.unwrap_err().contains("no active owning turn"));
    }

    #[tokio::test]
    async fn app_tool_requests_have_a_per_session_concurrency_cap() {
        let fixture = Fixture::new();
        let thread = fixture.thread_with_provider(ThreadStatus::Idle, ProviderKind::Pi);
        let (live, responses) = fixture.active_app_tool_session(&thread).await;
        let mut permits = Vec::new();
        for _ in 0..crate::app_tools::MAX_CONCURRENT_REQUESTS {
            permits.push(live.app_tool_permits.clone().acquire_owned().await.unwrap());
        }

        fixture.orchestrator.queue_app_tool_request(thread.id, live, "over-cap".into(), "koko_thread_context".into(), json!({})).await;
        tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                if !responses.lock().await.is_empty() {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        let (_, response) = responses.lock().await.pop().unwrap();
        let error = response.unwrap_err();
        assert!(error.contains("too many concurrent"), "unexpected rejection: {error}");
        drop(permits);
    }

    #[tokio::test]
    async fn provider_exit_reaps_idle_background_work_without_waiting_for_sender_drop() {
        for code in [0, 1] {
            let fixture = Fixture::new();
            let thread = fixture.thread_with_provider(ThreadStatus::Idle, ProviderKind::Omp);
            let (live, _) = fixture.park(&thread, Instant::now()).await;
            fixture.orchestrator.send(thread.id, UserMessage::text("start background work")).await.unwrap();
            live.turn_ready.notified().await;
            let task = generic_runtime_task(&ToolCall {
                id: "bg_5".into(),
                name: "Bash".into(),
                input: json!({"command":"sleep 30", "run_in_background":true}),
                parent_id: None,
            })
            .unwrap();
            fixture.orchestrator.handle_driver_event(thread.id, &live, DriverEvent::RuntimeTaskStarted(task)).await.unwrap();
            // OMP's terminal result can leave provider-owned work alive.
            fixture.orchestrator.handle_driver_event(thread.id, &live, completed_response(StopReason::Completed)).await.unwrap();
            assert!(live.turn.lock().await.is_none());
            assert!(fixture.store.runtime_tasks_for_thread(thread.id).unwrap().iter().any(|task| task.status.is_active()));
            if code != 0 {
                live.tasks.lock().await.clear();
            }

            // Pi/OMP retain the sender in the public session handle even after
            // the reader emits Exited. EOF on this channel will never arrive.
            let (tx, rx) = tokio::sync::mpsc::channel(8);
            tx.send(DriverEvent::Exited { code: Some(code), error: (code != 0).then(|| "process died".into()) }).await.unwrap();
            tokio::time::timeout(Duration::from_secs(1), fixture.orchestrator.clone().pump(thread.id, live, rx))
                .await
                .expect("Exited must retire the session even while its sender is retained");
            assert!(!fixture.has_session(&thread).await);
            let tasks = fixture.store.runtime_tasks_for_thread(thread.id).unwrap();
            assert!(tasks.iter().all(|task| task.status == RuntimeTaskStatus::Failed && task.completed_at.is_some()));
            assert_eq!(fixture.store.thread_get(thread.id).unwrap().unwrap().status, ThreadStatus::Idle);
            drop(tx);
        }
    }

    #[tokio::test]
    async fn idle_interrupt_reconciles_unattached_tasks_on_broken_or_stalled_transport() {
        for hangs in [false, true] {
            let fixture = Fixture::new();
            let thread = fixture.thread_with_provider(ThreadStatus::Idle, ProviderKind::Omp);
            let (mut live, closes) = fixture.park(&thread, Instant::now()).await;
            fixture.orchestrator.inner.sessions.lock().await.remove(&thread.id);
            Arc::get_mut(&mut live).unwrap().session =
                Box::new(TestSession { closes: closes.clone(), hang_interrupt: hangs, broken_interrupt: !hangs, ..Default::default() });
            fixture.orchestrator.inner.sessions.lock().await.insert(thread.id, live.clone());
            fixture.orchestrator.send(thread.id, UserMessage::text("background process")).await.unwrap();
            live.turn_ready.notified().await;
            fixture.orchestrator.handle_driver_event(thread.id, &live, completed_response(StopReason::Completed)).await.unwrap();
            let task = generic_runtime_task(&ToolCall {
                id: "bg_5".into(),
                name: "Bash".into(),
                input: json!({"command":"sleep 30", "run_in_background":true}),
                parent_id: None,
            })
            .unwrap();
            fixture.orchestrator.handle_driver_event(thread.id, &live, DriverEvent::RuntimeTaskStarted(task)).await.unwrap();
            live.tasks.lock().await.clear();
            fixture.orchestrator.interrupt_with_grace(thread.id, Duration::from_millis(20)).await.unwrap();
            assert_eq!(closes.load(Ordering::SeqCst), 1);
            assert!(!fixture.has_session(&thread).await);
            assert_eq!(fixture.store.thread_get(thread.id).unwrap().unwrap().status, ThreadStatus::Idle);
            let tasks = fixture.store.runtime_tasks_for_thread(thread.id).unwrap();
            assert_eq!(tasks.len(), 1);
            assert_eq!(tasks[0].status, RuntimeTaskStatus::Interrupted);
            assert!(tasks[0].completed_at.is_some());
            assert!(fixture.orchestrator.releasing().is_empty());
        }
    }

    #[tokio::test]
    async fn checkpoint_locks_drop_idle_threads() {
        let fixture = Fixture::new();
        let (first, second) = (fixture.thread(ThreadStatus::Idle), fixture.thread(ThreadStatus::Idle));
        let held = fixture.orchestrator.checkpoint_lock(first.id).lock_owned().await;
        drop(fixture.orchestrator.checkpoint_lock(second.id));
        let count = || fixture.orchestrator.inner.checkpoint_locks.lock().unwrap().len();
        assert_eq!(count(), 2);
        // A held lock survives the next caller's pruning, and is the same lock the next caller for its thread gets.
        let again = fixture.orchestrator.checkpoint_lock(first.id);
        assert!(again.try_lock().is_err());
        assert_eq!(count(), 1);
        drop((held, again));
        drop(fixture.orchestrator.checkpoint_lock(second.id));
        assert_eq!(count(), 1);
    }

    #[tokio::test]
    async fn a_turn_looping_on_repeated_tool_calls_is_stopped_with_an_explanation() {
        let fixture = Fixture::new();
        let thread = fixture.thread(ThreadStatus::Idle);
        let interrupts = Arc::new(AtomicUsize::new(0));
        let live = fixture.active_session(&thread, TestSession { interrupts: interrupts.clone(), ..Default::default() }).await;
        let read = |seq: usize| {
            let id = format!("read-{seq}");
            [
                DriverEvent::ToolStarted(ToolCall {
                    id: id.clone(),
                    name: "Read".into(),
                    input: json!({ "file_path": "src/main.rs" }),
                    parent_id: None,
                }),
                DriverEvent::ToolCompleted { tool_call_id: id, output: json!("same contents"), is_error: false },
            ]
        };
        for seq in 0..5 {
            for event in read(seq) {
                fixture.orchestrator.handle_driver_event(thread.id, &live, event).await.unwrap();
            }
        }
        let notices: Vec<String> = fixture
            .store
            .events_for_thread(thread.id)
            .unwrap()
            .into_iter()
            .filter_map(|event| match event.payload {
                EventPayload::ProviderNotice { text, .. } => Some(text),
                _ => None,
            })
            .collect();
        assert!(
            notices.iter().any(|text| text.contains("looped") && text.contains("Read") && text.contains("Send a message to continue")),
            "{notices:?}"
        );
        // The interrupt is spawned beside the pump; wait for it to land.
        tokio::time::timeout(Duration::from_secs(2), async {
            while interrupts.load(Ordering::SeqCst) == 0 {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("the looping turn is interrupted");
        // The provider settles the interrupted turn, and the user can
        // immediately continue: a new turn counts from zero.
        fixture.orchestrator.handle_driver_event(thread.id, &live, completed_response(StopReason::Interrupted)).await.unwrap();
        assert_eq!(fixture.store.thread_get(thread.id).unwrap().unwrap().status, ThreadStatus::Idle);
        fixture.orchestrator.send(thread.id, UserMessage::text("try a different approach")).await.unwrap();
        live.turn_ready.notified().await;
        for seq in 10..14 {
            for event in read(seq) {
                fixture.orchestrator.handle_driver_event(thread.id, &live, event).await.unwrap();
            }
        }
        tokio::task::yield_now().await;
        assert_eq!(interrupts.load(Ordering::SeqCst), 1, "the new turn does not inherit the old count");
    }

    #[tokio::test]
    async fn a_silent_turn_fails_at_the_progress_budget_with_a_notice() {
        let fixture = Fixture::new();
        let thread = fixture.thread(ThreadStatus::Idle);
        let (live, _) = fixture.active_app_tool_session(&thread).await;
        // A test-sized budget instead of the generous default; the provider
        // then says nothing but housekeeping.
        live.turn.lock().await.as_mut().unwrap().progress_watch = super::turn_watchdog::ProgressWatch::new(Some(Duration::from_millis(50)));
        let watchdog = tokio::spawn(fixture.orchestrator.clone().watch_turn_progress(thread.id, live.clone(), Duration::from_millis(10)));
        fixture.orchestrator.process_driver_event(thread.id, &live, DriverEvent::CommandsUpdated(Vec::new()), false).await.unwrap();
        // Wait for the observable end: the failed turn in the thread log.
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        loop {
            let events = fixture.store.events_for_thread(thread.id).unwrap();
            if events.iter().any(|event| matches!(event.payload, EventPayload::TurnFailed { .. })) {
                let notice = events.iter().find_map(|event| match &event.payload {
                    EventPayload::ProviderNotice { text, .. } if text.contains("stopped responding") => Some(text.clone()),
                    _ => None,
                });
                assert!(notice.is_some_and(|text| text.contains("No progress for")), "the notice names the silence");
                break;
            }
            assert!(std::time::Instant::now() < deadline, "the silent turn never failed");
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        watchdog.abort();
        assert!(live.turn.lock().await.is_none(), "the turn is unwound");
        assert_eq!(fixture.store.thread_get(thread.id).unwrap().unwrap().status, ThreadStatus::Failed);
        assert!(fixture.has_session(&thread).await, "a session that answers the interrupt stays for the next message");
    }

    #[tokio::test]
    async fn a_silent_turn_whose_interrupt_fails_closes_the_session() {
        let fixture = Fixture::new();
        let thread = fixture.thread(ThreadStatus::Idle);
        let closes = Arc::new(AtomicUsize::new(0));
        let live =
            fixture.active_session(&thread, TestSession { closes: closes.clone(), broken_interrupt: true, ..Default::default() }).await;
        live.turn.lock().await.as_mut().unwrap().progress_watch = super::turn_watchdog::ProgressWatch::new(Some(Duration::from_millis(50)));
        let watchdog = tokio::spawn(fixture.orchestrator.clone().watch_turn_progress(thread.id, live.clone(), Duration::from_millis(10)));
        // Wait for the observable end: the failed turn, then the closed session.
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        loop {
            let events = fixture.store.events_for_thread(thread.id).unwrap();
            if events.iter().any(|event| matches!(event.payload, EventPayload::TurnFailed { .. }))
                && !fixture.has_session(&thread).await
                && closes.load(Ordering::SeqCst) == 1
            {
                break;
            }
            assert!(std::time::Instant::now() < deadline, "the silent session was never closed");
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        watchdog.abort();
        assert!(live.turn.lock().await.is_none(), "the turn is unwound");
        assert_eq!(fixture.store.thread_get(thread.id).unwrap().unwrap().status, ThreadStatus::Failed);
        assert!(fixture.orchestrator.releasing().is_empty(), "the close barrier cleared");
    }

    #[tokio::test]
    async fn interrupt_ack_without_a_result_must_settle_the_turn() {
        let fixture = Fixture::new();
        let thread = fixture.thread(ThreadStatus::Idle);
        let (live, closes) = fixture.park(&thread, Instant::now()).await;
        fixture.orchestrator.send(thread.id, UserMessage::text("wait for task output")).await.unwrap();
        live.turn_ready.notified().await;
        // The provider acknowledges interrupt but never emits a terminal event.
        fixture.orchestrator.interrupt_with_grace(thread.id, Duration::from_millis(50)).await.unwrap();
        tokio::time::timeout(Duration::from_secs(2), async {
            while fixture.store.thread_get(thread.id).unwrap().unwrap().status != ThreadStatus::Idle {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("an acknowledged stop must not leave the thread stuck running");
        assert_eq!(closes.load(Ordering::SeqCst), 1);
        assert!(live.turn.lock().await.is_none());
        assert!(!fixture.has_session(&thread).await);
        assert!(
            fixture
                .store
                .events_for_thread(thread.id)
                .unwrap()
                .iter()
                .any(|event| { matches!(event.payload, EventPayload::TurnCompleted { stop_reason: StopReason::Interrupted, .. }) })
        );
    }

    #[tokio::test]
    async fn a_baseline_git_cannot_take_is_announced_with_its_reason_and_a_plain_folder_stays_quiet() {
        let fixture = Fixture::new();
        let thread = fixture.thread(ThreadStatus::Idle);
        let notices = |fixture: &Fixture| {
            fixture
                .store
                .events_for_thread(thread.id)
                .unwrap()
                .into_iter()
                .filter_map(|event| match event.payload {
                    EventPayload::ProviderNotice { level: NoticeLevel::Warning, text, .. } if text.starts_with("No checkpoint") => {
                        Some(text)
                    }
                    _ => None,
                })
                .collect::<Vec<_>>()
        };
        // A plain folder is not a repository, by git's own answer: no checkpoint, and nothing to say.
        fixture.orchestrator.checkpoint_locked(&thread, Uuid::now_v7(), "before").await;
        assert!(notices(&fixture).is_empty());
        // A folder git cannot read (#415) is not "not a repository": the skipped baseline is announced with git's reason.
        std::fs::write(std::path::Path::new(&thread.cwd).join(".git"), "garbage\n").unwrap();
        fixture.orchestrator.checkpoint_locked(&thread, Uuid::now_v7(), "after").await;
        assert!(notices(&fixture).is_empty(), "only the baseline is announced");
        fixture.orchestrator.checkpoint_locked(&thread, Uuid::now_v7(), "before").await;
        let said = notices(&fixture);
        assert_eq!(said.len(), 1, "{said:?}");
        assert!(said[0].contains("invalid gitfile format"), "{said:?}");
    }

    #[tokio::test]
    async fn a_settled_turn_that_edited_outside_the_folder_is_marked_and_a_quiet_turn_is_not() {
        let fixture = Fixture::new();
        let thread = fixture.thread(ThreadStatus::Idle);
        let outside = std::env::temp_dir().join(format!("koko-outside-edits-other-{}", Uuid::now_v7()));
        std::fs::create_dir_all(&outside).unwrap();
        let markers = |fixture: &Fixture| {
            fixture
                .store
                .events_for_thread(thread.id)
                .unwrap()
                .into_iter()
                .filter_map(|event| match event.payload {
                    EventPayload::OutsideEditsDetected { edits } => Some((event.turn_id, edits)),
                    _ => None,
                })
                .collect::<Vec<_>>()
        };
        let edit = |turn_id: TurnId, id: &str, path: String| {
            fixture
                .orchestrator
                .emit(
                    thread.id,
                    Some(turn_id),
                    EventPayload::ToolCallStarted {
                        call: ToolCall {
                            id: id.into(),
                            name: "Edit".into(),
                            input: serde_json::json!({ "file_path": path }),
                            parent_id: None,
                        },
                        origin: Default::default(),
                    },
                )
                .unwrap();
            fixture
                .orchestrator
                .emit(
                    thread.id,
                    Some(turn_id),
                    EventPayload::ToolCallCompleted {
                        tool_call_id: id.into(),
                        output: serde_json::json!("ok"),
                        output_omitted: false,
                        stream_recoverable: false,
                        is_error: false,
                        result_unknown: false,
                    },
                )
                .unwrap();
        };

        // Outside only: settling marks the turn and names the folder, even
        // though this folder has no checkpoint diff to show a card from.
        let turn = Uuid::now_v7();
        edit(turn, "a", outside.join("a.rs").to_string_lossy().into_owned());
        fixture.orchestrator.checkpoint_locked(&thread, turn, "after").await;
        let said = markers(&fixture);
        assert_eq!(said.len(), 1, "{said:?}");
        assert_eq!(said[0].0, Some(turn));
        assert_eq!(said[0].1.files, 1);
        assert_eq!(said[0].1.folders.len(), 1);
        // Settling again says nothing twice.
        fixture.orchestrator.checkpoint_locked(&thread, turn, "after").await;
        assert_eq!(markers(&fixture).len(), 1);

        // In-folder only, and no edits at all: no marker.
        let turn = Uuid::now_v7();
        edit(turn, "b", "src/b.rs".into());
        fixture.orchestrator.checkpoint_locked(&thread, turn, "after").await;
        fixture.orchestrator.checkpoint_locked(&thread, Uuid::now_v7(), "after").await;
        assert_eq!(markers(&fixture).len(), 1);
        let _ = std::fs::remove_dir_all(&outside);
    }

    #[tokio::test]
    async fn a_baseline_over_its_budget_is_skipped_announced_and_leaves_no_temporary_index() {
        let fixture = Fixture::new();
        let git =
            |args: &[&str]| assert!(std::process::Command::new("git").arg("-C").arg(&fixture.root).args(args).status().unwrap().success());
        git(&["init", "-q"]);
        git(&["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "init"]);
        std::fs::write(fixture.root.join("work.txt"), "edit\n").unwrap();
        let thread = fixture.thread(ThreadStatus::Idle);
        let notices = || {
            fixture
                .store
                .events_for_thread(thread.id)
                .unwrap()
                .into_iter()
                .filter_map(|event| match event.payload {
                    EventPayload::ProviderNotice { level: NoticeLevel::Warning, text, .. } if text.starts_with("No checkpoint") => {
                        Some(text)
                    }
                    _ => None,
                })
                .collect::<Vec<_>>()
        };
        // No snapshot finishes in no time: git has to run first.
        fixture.orchestrator.inner.checkpoint_baseline_budget_ms.store(0, Ordering::Relaxed);
        let late = Uuid::now_v7();
        fixture.orchestrator.checkpoint(&thread, late, "before").await;
        assert!(fixture.store.checkpoint_get(thread.id, late).unwrap().is_none(), "no baseline is recorded for the turn");
        let said = notices();
        assert_eq!(said.len(), 1, "{said:?}");
        assert!(said[0].contains("took longer than") && said[0].contains("The next turn tries again."), "{said:?}");
        let leftovers = std::fs::read_dir(fixture.root.join(".git"))
            .unwrap()
            .filter_map(|entry| entry.ok()?.file_name().into_string().ok())
            .filter(|name| name.starts_with("koko-index-"))
            .collect::<Vec<_>>();
        assert!(leftovers.is_empty(), "the stopped snapshot's temporary index is removed: {leftovers:?}");
        // The turn's "after" snapshot has no baseline to complete, and adds nothing.
        fixture.orchestrator.checkpoint(&thread, late, "after").await;
        assert!(fixture.store.checkpoint_get(thread.id, late).unwrap().is_none());
        // With the budget back, the next turn gets its baseline and nothing more is said.
        fixture
            .orchestrator
            .inner
            .checkpoint_baseline_budget_ms
            .store(super::CHECKPOINT_BASELINE_BUDGET.as_millis() as u64, Ordering::Relaxed);
        let next = Uuid::now_v7();
        fixture.orchestrator.checkpoint(&thread, next, "before").await;
        assert!(fixture.store.checkpoint_get(thread.id, next).unwrap().is_some());
        assert_eq!(notices().len(), 1);
    }

    #[tokio::test]
    async fn a_turn_ends_before_its_after_checkpoint_and_the_next_snapshot_waits_for_it() {
        let fixture = Fixture::new();
        let git =
            |args: &[&str]| assert!(std::process::Command::new("git").arg("-C").arg(&fixture.root).args(args).status().unwrap().success());
        git(&["init", "-q"]);
        git(&["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "init"]);
        let thread = fixture.thread(ThreadStatus::Idle);
        let (live, _) = fixture.park(&thread, Instant::now()).await;
        let mut events = fixture.orchestrator.inner.events.subscribe();
        fixture.orchestrator.send(thread.id, UserMessage::text("edit a file")).await.unwrap();
        live.turn_ready.notified().await;
        let turn_id = live.turn.lock().await.as_ref().unwrap().id;
        // The before snapshot is taken once the turn is ready, and announced after it is stored.
        // Wait for that, however long git takes on a loaded runner, not against a short clock.
        while fixture.store.checkpoint_get(thread.id, turn_id).unwrap().is_none() {
            match tokio::time::timeout(Duration::from_secs(60), events.recv()).await.expect("the before checkpoint is announced") {
                Ok(_) | Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {}
                Err(error) => panic!("thread events ended: {error:?}"),
            }
        }
        std::fs::write(fixture.root.join("edited.txt"), "agent output\n").unwrap();

        // Hold the thread's checkpoint lock, as a slow snapshot of a large tree would.
        let slow = fixture.orchestrator.checkpoint_lock(thread.id).lock_owned().await;
        let ending = {
            let (orchestrator, live) = (fixture.orchestrator.clone(), live.clone());
            tokio::spawn(async move { orchestrator.handle_driver_event(thread.id, &live, completed_response(StopReason::Completed)).await })
        };
        tokio::time::sleep(Duration::from_millis(50)).await;
        // The turn has not ended while an earlier snapshot runs; the after
        // snapshot is queued behind it, never skipped.
        assert!(!ending.is_finished());
        drop(slow);
        tokio::time::timeout(Duration::from_secs(2), ending).await.unwrap().unwrap().unwrap();
        let ended = fixture.store.events_for_thread(thread.id).unwrap();
        let completed = ended.iter().find(|event| matches!(event.payload, EventPayload::TurnCompleted { .. })).expect("turn ended").seq;
        assert_eq!(fixture.store.thread_get(thread.id).unwrap().unwrap().status, ThreadStatus::Idle);

        // The after snapshot lands after the turn ended; wait for it to be
        // recorded (a revert refuses while a checkpoint is still being written).
        while fixture.store.checkpoint_get(thread.id, turn_id).unwrap().is_none_or(|c| c.after.is_none()) {
            match tokio::time::timeout(Duration::from_secs(60), events.recv()).await.expect("the after checkpoint is announced") {
                Ok(_) | Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {}
                Err(error) => panic!("thread events ended: {error:?}"),
            }
        }
        fixture.orchestrator.revert(thread.id, turn_id, true).await.unwrap();
        let events = fixture.store.events_for_thread(thread.id).unwrap();
        let after = events
            .iter()
            .find(|event| matches!(&event.payload, EventPayload::CheckpointUpdated { checkpoint } if checkpoint.after.is_some()))
            .expect("the after checkpoint is recorded");
        assert!(after.seq > completed, "the checkpoint follows the turn's end");
        let checkpoint = fixture.store.checkpoint_get(thread.id, turn_id).unwrap().unwrap();
        let shown = std::process::Command::new("git")
            .arg("-C")
            .arg(&fixture.root)
            .args(["show", &format!("{}:edited.txt", checkpoint.after.unwrap())])
            .output()
            .unwrap();
        assert_eq!(String::from_utf8_lossy(&shown.stdout), "agent output\n");
        assert!(!fixture.root.join("edited.txt").exists(), "the revert restored the snapshot taken before the turn");
    }

    #[tokio::test]
    async fn review_revert_refuses_while_a_checkpoint_is_being_written() {
        let fixture = Fixture::new();
        let git =
            |args: &[&str]| assert!(std::process::Command::new("git").arg("-C").arg(&fixture.root).args(args).status().unwrap().success());
        git(&["init", "-q"]);
        git(&["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "init"]);
        let thread = fixture.thread(ThreadStatus::Idle);
        let (live, _) = fixture.park(&thread, Instant::now()).await;
        let mut events = fixture.orchestrator.inner.events.subscribe();
        fixture.orchestrator.send(thread.id, UserMessage::text("edit a file")).await.unwrap();
        live.turn_ready.notified().await;
        let turn_id = live.turn.lock().await.as_ref().unwrap().id;
        // Wait for the before checkpoint's announcement, not against a short clock.
        while fixture.store.checkpoint_get(thread.id, turn_id).unwrap().is_none() {
            match tokio::time::timeout(Duration::from_secs(60), events.recv()).await.expect("the before checkpoint is announced") {
                Ok(_) | Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {}
                Err(error) => panic!("thread events ended: {error:?}"),
            }
        }
        fixture.orchestrator.handle_driver_event(thread.id, &live, completed_response(StopReason::Completed)).await.unwrap();
        // The after snapshot of a large tree is still running.
        let slow = fixture.orchestrator.checkpoint_lock(thread.id).lock_owned().await;
        // The rewind refuses with the reason instead of queueing behind the snapshot.
        let refused = fixture.orchestrator.revert(thread.id, turn_id, true).await.unwrap_err().to_string();
        assert!(refused.contains("checkpoint is still being written"), "{refused}");
        // Thread is Idle, so a new message (user, queue or another thread) starts a turn,
        // and the rewind still refuses under it.
        let next = fixture.orchestrator.send(thread.id, UserMessage::text("next")).await;
        assert!(next.is_ok(), "the send was not held back by the refused rewind");
        drop(slow);
        let refused = fixture.orchestrator.revert(thread.id, turn_id, true).await.unwrap_err().to_string();
        assert!(refused.contains("busy"), "{refused}");
        let status_after = fixture.store.thread_get(thread.id).unwrap().unwrap().status;
        assert_eq!(status_after, ThreadStatus::Running, "the refused rewinds left the new turn's record alone");
    }

    #[tokio::test]
    async fn interrupt_without_ack_survives_rpc_cancellation() {
        let fixture = Fixture::new();
        let thread = fixture.thread(ThreadStatus::Idle);
        let (mut live, closes) = fixture.park(&thread, Instant::now()).await;
        fixture.orchestrator.inner.sessions.lock().await.remove(&thread.id);
        Arc::get_mut(&mut live).unwrap().session =
            Box::new(TestSession { closes: closes.clone(), hang_interrupt: true, ..Default::default() });
        fixture.orchestrator.inner.sessions.lock().await.insert(thread.id, live.clone());
        fixture.orchestrator.send(thread.id, UserMessage::text("stuck provider")).await.unwrap();
        live.turn_ready.notified().await;
        let orchestrator = fixture.orchestrator.clone();
        let request = tokio::spawn(async move { orchestrator.interrupt_with_grace(thread.id, Duration::from_millis(50)).await });
        tokio::time::sleep(Duration::from_millis(10)).await;
        request.abort();
        tokio::time::timeout(Duration::from_secs(2), async {
            while fixture.store.thread_get(thread.id).unwrap().unwrap().status != ThreadStatus::Idle {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .unwrap();
        assert_eq!(closes.load(Ordering::SeqCst), 1);
        assert!(!fixture.has_session(&thread).await);
    }

    /// A forced stop whose `close()` fails still settles the turn: nothing else will, since the pump and a
    /// failed delivery both leave a forced stop's turn to it.
    #[tokio::test]
    async fn a_forced_stop_whose_close_fails_still_ends_the_turn() {
        let fixture = Fixture::new();
        let thread = fixture.thread(ThreadStatus::Idle);
        let (mut live, closes) = fixture.park(&thread, Instant::now()).await;
        fixture.orchestrator.inner.sessions.lock().await.remove(&thread.id);
        Arc::get_mut(&mut live).unwrap().session =
            Box::new(TestSession { closes: closes.clone(), hang_interrupt: true, broken_close: true, ..Default::default() });
        fixture.orchestrator.inner.sessions.lock().await.insert(thread.id, live.clone());
        fixture.orchestrator.send(thread.id, UserMessage::text("stuck provider")).await.unwrap();
        live.turn_ready.notified().await;
        let turn_id = live.turn.lock().await.as_ref().unwrap().id;

        let stopped = fixture.orchestrator.interrupt_with_grace(thread.id, Duration::from_millis(50)).await;
        assert!(stopped.is_err(), "the failed close is still reported");
        assert_eq!(closes.load(Ordering::SeqCst), 1);
        assert_eq!(fixture.store.thread_get(thread.id).unwrap().unwrap().status, ThreadStatus::Idle);
        assert!(live.turn.lock().await.is_none());
        assert!(!fixture.has_session(&thread).await);
        assert!(fixture.orchestrator.releasing().is_empty());
        let terminal: Vec<_> = fixture
            .store
            .events_for_thread(thread.id)
            .unwrap()
            .into_iter()
            .filter(|event| {
                event.turn_id == Some(turn_id)
                    && matches!(event.payload, EventPayload::TurnCompleted { .. } | EventPayload::TurnFailed { .. })
            })
            .collect();
        assert_eq!(terminal.len(), 1, "exactly one end for the turn");
        assert!(matches!(terminal[0].payload, EventPayload::TurnCompleted { stop_reason: StopReason::Interrupted, .. }));
    }

    #[tokio::test]
    async fn interrupt_deadline_does_not_close_a_new_continuation() {
        let fixture = Fixture::new();
        let thread = fixture.thread(ThreadStatus::Idle);
        let (live, closes) = fixture.park(&thread, Instant::now()).await;
        fixture.orchestrator.send(thread.id, UserMessage::text("monitor")).await.unwrap();
        live.turn_ready.notified().await;
        let old_response = live.turn.lock().await.as_ref().unwrap().response_id;
        let orchestrator = fixture.orchestrator.clone();
        let request = tokio::spawn(async move { orchestrator.interrupt_with_grace(thread.id, Duration::from_millis(50)).await });
        tokio::time::sleep(Duration::from_millis(10)).await;
        fixture.orchestrator.handle_driver_event(thread.id, &live, completed_response(StopReason::Completed)).await.unwrap();
        fixture.orchestrator.handle_driver_event(thread.id, &live, DriverEvent::ResponseStarted).await.unwrap();
        assert_ne!(live.turn.lock().await.as_ref().unwrap().response_id, old_response);
        request.await.unwrap().unwrap();
        // Also exercise a watchdog already entering its final claim.
        fixture.orchestrator.force_interrupt(thread.id, &live, Some(old_response)).await.unwrap();
        assert_eq!(closes.load(Ordering::SeqCst), 0);
        assert!(fixture.has_session(&thread).await);
        fixture.orchestrator.handle_driver_event(thread.id, &live, completed_response(StopReason::Interrupted)).await.unwrap();
        fixture.orchestrator.shutdown().await;
    }

    #[tokio::test]
    async fn interrupt_after_a_settled_segment_closes_background_work() {
        let fixture = Fixture::new();
        let thread = fixture.thread(ThreadStatus::Idle);
        let (live, closes) = fixture.park(&thread, Instant::now()).await;
        fixture.orchestrator.send(thread.id, UserMessage::text("wait for background work")).await.unwrap();
        live.turn_ready.notified().await;
        let task = generic_runtime_task(&ToolCall {
            id: "task-1".into(),
            name: "task".into(),
            input: json!({"description":"Explore"}),
            parent_id: None,
        })
        .unwrap();
        fixture.orchestrator.handle_driver_event(thread.id, &live, DriverEvent::RuntimeTaskStarted(task)).await.unwrap();
        fixture
            .orchestrator
            .handle_driver_event(
                thread.id,
                &live,
                DriverEvent::TurnCompleted {
                    stop_reason: StopReason::Completed,
                    usage: Usage { input_tokens: 42, ..Usage::default() },
                    cost_usd: Some(0.2),
                    duration_ms: 20,
                    anchors: TurnAnchors::default(),
                    partial: false,
                },
            )
            .await
            .unwrap();
        // The foreground segment settles with its accounting while the
        // subagent keeps running in the background.
        assert!(live.turn.lock().await.is_none());
        assert_eq!(fixture.store.thread_get(thread.id).unwrap().unwrap().status, ThreadStatus::Idle);
        fixture.orchestrator.interrupt_with_grace(thread.id, Duration::from_millis(50)).await.unwrap();
        assert_eq!(closes.load(Ordering::SeqCst), 1);
        assert_eq!(fixture.store.thread_get(thread.id).unwrap().unwrap().status, ThreadStatus::Idle);
        let events = fixture.store.events_for_thread(thread.id).unwrap();
        let terminal: Vec<_> = events
            .iter()
            .filter(|event| matches!(event.payload, EventPayload::TurnCompleted { .. } | EventPayload::TurnFailed { .. }))
            .collect();
        assert_eq!(terminal.len(), 1, "exactly one end for the settled segment");
        assert!(matches!(&terminal[0].payload,
            EventPayload::TurnCompleted { stop_reason: StopReason::Completed, usage, cost_usd: Some(cost), .. }
            if usage.input_tokens == 42 && (*cost - 0.2).abs() < 1e-10
        ));
        let count = events.len();
        fixture.orchestrator.handle_driver_event(thread.id, &live, DriverEvent::ResponseStarted).await.unwrap();
        fixture.orchestrator.handle_driver_event(thread.id, &live, completed_response(StopReason::Completed)).await.unwrap();
        assert_eq!(fixture.store.events_for_thread(thread.id).unwrap().len(), count, "retired output cannot reopen the turn");
    }
    #[tokio::test]
    async fn explicit_runtime_task_resume_reactivates_a_completed_agent() {
        let fixture = Fixture::new();
        let thread = fixture.thread(ThreadStatus::Idle);
        let (live, _) = fixture.park(&thread, Instant::now()).await;
        fixture.orchestrator.send(thread.id, UserMessage::text("delegate")).await.unwrap();
        live.turn_ready.notified().await;
        let task = DriverRuntimeTask {
            id: "agent-1".into(),
            kind: RuntimeTaskKind::Agent,
            status: RuntimeTaskStatus::Running,
            title: "Subagent".into(),
            detail: None,
            provider_type: Some("sub_agent".into()),
            parent_id: None,
            tool_call_id: None,
            provider_thread_id: Some("agent-1".into()),
            model: None,
            effort: None,
            backgrounded: true,
            last_tool_name: None,
            usage: None,
            stats: RuntimeTaskStats::default(),
            capabilities: RuntimeTaskCapabilities { stop: true, background: false },
        };
        fixture.orchestrator.handle_driver_event(thread.id, &live, DriverEvent::RuntimeTaskStarted(task)).await.unwrap();
        fixture
            .orchestrator
            .handle_driver_event(
                thread.id,
                &live,
                DriverEvent::RuntimeTaskCompleted(DriverRuntimeTaskUpdate::status("agent-1", RuntimeTaskStatus::Completed)),
            )
            .await
            .unwrap();
        assert_eq!(fixture.store.runtime_tasks_for_thread(thread.id).unwrap()[0].status, RuntimeTaskStatus::Completed);

        fixture
            .orchestrator
            .handle_driver_event(
                thread.id,
                &live,
                DriverEvent::RuntimeTaskResumed(DriverRuntimeTaskUpdate {
                    id: "agent-1".into(),
                    status: Some(RuntimeTaskStatus::Running),
                    capabilities: Some(RuntimeTaskCapabilities { stop: true, background: false }),
                    ..Default::default()
                }),
            )
            .await
            .unwrap();
        let resumed = fixture.store.runtime_tasks_for_thread(thread.id).unwrap();
        assert_eq!(resumed[0].status, RuntimeTaskStatus::Running);
        assert!(resumed[0].completed_at.is_none());
        assert!(matches!(
            fixture.store.events_for_thread(thread.id).unwrap().last().unwrap().payload,
            EventPayload::RuntimeTaskStarted { .. }
        ));
    }

    #[tokio::test]
    async fn omp_background_job_timeout_after_its_turn_completes_the_task_as_failed() {
        let fixture = Fixture::new();
        let thread = fixture.thread_with_provider(ThreadStatus::Idle, ProviderKind::Omp);
        let (live, _) = fixture.park(&thread, Instant::now()).await;
        fixture.orchestrator.send(thread.id, UserMessage::text("run the slow command")).await.unwrap();
        live.turn_ready.notified().await;
        let task = DriverRuntimeTask {
            id: "tool:call-1".into(),
            kind: RuntimeTaskKind::Process,
            status: RuntimeTaskStatus::Running,
            title: "sleep 30".into(),
            detail: None,
            provider_type: Some("bash".into()),
            parent_id: None,
            tool_call_id: Some("call-1".into()),
            provider_thread_id: Some("bg_2".into()),
            model: None,
            effort: None,
            backgrounded: true,
            last_tool_name: None,
            usage: None,
            stats: RuntimeTaskStats::default(),
            capabilities: RuntimeTaskCapabilities::default(),
        };
        fixture.orchestrator.handle_driver_event(thread.id, &live, DriverEvent::RuntimeTaskStarted(task)).await.unwrap();
        // Background work outlives the turn that started it.
        fixture.orchestrator.handle_driver_event(thread.id, &live, completed_response(StopReason::Completed)).await.unwrap();
        assert!(fixture.store.runtime_tasks_for_thread(thread.id).unwrap()[0].status.is_active());

        fixture
            .orchestrator
            .handle_driver_event(
                thread.id,
                &live,
                DriverEvent::RuntimeTaskCompleted(DriverRuntimeTaskUpdate {
                    detail: Some("Command timed out after 20 seconds".into()),
                    ..DriverRuntimeTaskUpdate::status("tool:call-1", RuntimeTaskStatus::Failed)
                }),
            )
            .await
            .unwrap();
        let tasks = fixture.store.runtime_tasks_for_thread(thread.id).unwrap();
        assert_eq!(tasks.len(), 1);
        assert_eq!(tasks[0].status, RuntimeTaskStatus::Failed);
        assert_eq!(tasks[0].title, "sleep 30");
        assert!(tasks[0].completed_at.is_some());
        assert!(tasks.iter().all(|task| !task.status.is_active()));
        assert!(matches!(
            &fixture.store.events_for_thread(thread.id).unwrap().last().unwrap().payload,
            EventPayload::RuntimeTaskCompleted { task } if task.status == RuntimeTaskStatus::Failed
        ));
    }

    #[tokio::test]
    async fn interrupt_fallback_resolves_approvals_and_active_tasks() {
        let fixture = Fixture::new();
        let thread = fixture.thread(ThreadStatus::Idle);
        let (live, _) = fixture.park(&thread, Instant::now()).await;
        fixture.orchestrator.send(thread.id, UserMessage::text("background work awaiting permission")).await.unwrap();
        live.turn_ready.notified().await;
        let task = generic_runtime_task(&ToolCall {
            id: "task-1".into(),
            name: "task".into(),
            input: json!({"description":"Explore"}),
            parent_id: None,
        })
        .unwrap();
        fixture.orchestrator.handle_driver_event(thread.id, &live, DriverEvent::RuntimeTaskStarted(task)).await.unwrap();
        fixture
            .orchestrator
            .handle_driver_event(
                thread.id,
                &live,
                DriverEvent::PermissionRequest {
                    request_id: "permission-1".into(),
                    tool_call_id: Some("tool-1".into()),
                    tool_name: "Bash".into(),
                    input: json!({"command":"sleep 30"}),
                    summary: "Allow this command".into(),
                    suggestions: vec![],
                },
            )
            .await
            .unwrap();
        assert_eq!(fixture.store.thread_get(thread.id).unwrap().unwrap().status, ThreadStatus::AwaitingApproval);
        let approval = *live.pending.lock().await.keys().next().unwrap();
        fixture.orchestrator.interrupt_with_grace(thread.id, Duration::from_millis(50)).await.unwrap();
        assert!(live.pending.lock().await.is_empty());
        assert!(fixture.store.approval_get(approval).unwrap().unwrap().1);
        assert!(live.tasks.lock().await.values().all(|task| task.status == RuntimeTaskStatus::Interrupted));
        assert_eq!(fixture.store.thread_get(thread.id).unwrap().unwrap().status, ThreadStatus::Idle);
        // The old pump must not report this deliberately closed turn as failed.
        let (tx, rx) = tokio::sync::mpsc::channel(1);
        drop(tx);
        fixture.orchestrator.clone().pump(thread.id, live, rx).await;
        assert!(
            !fixture
                .store
                .events_for_thread(thread.id)
                .unwrap()
                .iter()
                .any(|event| matches!(event.payload, EventPayload::TurnFailed { .. }))
        );
    }

    #[tokio::test]
    async fn steering_retries_preserve_the_running_turn_and_deliver_once() {
        let fixture = Fixture::new();
        let thread = fixture.thread(ThreadStatus::Idle);
        let (live, _, messages) = fixture.park_recording(&thread, Instant::now()).await;
        let (turn_id, _) = fixture.orchestrator.send(thread.id, UserMessage::text("initial request")).await.unwrap();
        live.turn_ready.notified().await;
        tokio::time::timeout(Duration::from_secs(2), async {
            while messages.lock().await.is_empty() {
                tokio::time::sleep(Duration::from_millis(1)).await;
            }
        })
        .await
        .unwrap();
        let prompt = methods::QueuedMessage {
            id: Uuid::now_v7(),
            thread_id: thread.id,
            message: UserMessage::text("Steer this turn"),
            paused: false,
        };
        let (first, retry) = tokio::join!(fixture.orchestrator.steer(prompt.clone()), fixture.orchestrator.steer(prompt.clone()));
        assert_eq!(first.unwrap().turn_id, turn_id);
        assert_eq!(retry.unwrap().message_id, prompt.id);
        assert_eq!(messages.lock().await.len(), 2);
        let events = fixture.store.events_for_thread(thread.id).unwrap();
        assert_eq!(events.iter().filter(|ev| matches!(ev.payload, EventPayload::TurnStarted { .. })).count(), 1);
        assert_eq!(events.iter().filter(|ev| matches!(ev.payload, EventPayload::MessageSteered { .. })).count(), 1);
        let transcript = koko_store::project_transcript(&events);
        assert_eq!(transcript.iter().filter(|entry| matches!(entry, TranscriptEntry::User { .. })).count(), 2);
        fixture.orchestrator.handle_driver_event(thread.id, &live, completed_response(StopReason::Completed)).await.unwrap();
        assert_eq!(fixture.orchestrator.steer(prompt.clone()).await.unwrap().turn_id, turn_id, "retry after completion is acknowledged");
        assert!(fixture.orchestrator.steer(methods::QueuedMessage { message: UserMessage::text("different"), ..prompt }).await.is_err());
        assert!(
            fixture
                .orchestrator
                .steer(methods::QueuedMessage {
                    id: Uuid::now_v7(),
                    thread_id: thread.id,
                    message: UserMessage::text("late"),
                    paused: false
                })
                .await
                .is_err()
        );
    }

    #[tokio::test]
    async fn named_steer_joins_its_turn_and_refuses_another_before_recording() {
        let fixture = Fixture::new();
        let thread = fixture.thread(ThreadStatus::Idle);
        let (live, _, messages) = fixture.park_recording(&thread, Instant::now()).await;
        let (turn_id, _) = fixture.orchestrator.send(thread.id, UserMessage::text("initial request")).await.unwrap();
        live.turn_ready.notified().await;
        tokio::time::timeout(Duration::from_secs(2), async {
            while messages.lock().await.is_empty() {
                tokio::time::sleep(Duration::from_millis(1)).await;
            }
        })
        .await
        .unwrap();
        // A follow-up already waiting in line, sent before the steer below.
        let queued =
            methods::QueuedMessage { id: Uuid::now_v7(), thread_id: thread.id, message: UserMessage::text("queued first"), paused: false };
        fixture.orchestrator.enqueue(queued.clone()).unwrap();

        let named = |id: MessageId, text: &str, expected_turn_id: TurnId| methods::ThreadsSteerParams {
            id,
            thread_id: thread.id,
            message: UserMessage::text(text),
            expected_turn_id: Some(expected_turn_id),
        };
        let accepted = fixture.orchestrator.steer_named(named(Uuid::now_v7(), "Steer this turn", turn_id)).await.unwrap();
        assert_eq!(accepted.turn_id, turn_id);
        assert!(!accepted.queued);

        // Naming a turn that is not the running one refuses before recording:
        // no steered event, no queue row, no follow-up turn ahead of the line.
        let refused_id = Uuid::now_v7();
        let error = fixture.orchestrator.steer_named(named(refused_id, "too late", Uuid::now_v7())).await.unwrap_err();
        assert!(error.downcast_ref::<super::SteerTurnEnded>().is_some(), "{error:#}");
        let events = fixture.store.events_for_thread(thread.id).unwrap();
        assert!(
            !events.iter().any(|ev| matches!(&ev.payload, EventPayload::MessageSteered { message_id, .. } if *message_id == refused_id)),
            "a refused named steer is not recorded"
        );
        assert_eq!(fixture.store.queue_list(Some(thread.id)).unwrap().iter().map(|m| m.id).collect::<Vec<_>>(), vec![queued.id]);

        // The client queues the same id behind the waiting follow-up, in order.
        fixture
            .orchestrator
            .enqueue(methods::QueuedMessage { id: refused_id, thread_id: thread.id, message: UserMessage::text("too late"), paused: false })
            .unwrap();
        assert_eq!(
            fixture.store.queue_list(Some(thread.id)).unwrap().iter().map(|m| m.id).collect::<Vec<_>>(),
            vec![queued.id, refused_id]
        );
    }

    #[tokio::test]
    async fn named_steer_refuses_after_its_turn_ended_and_provider_decline() {
        // The named turn already ended.
        let fixture = Fixture::new();
        let thread = fixture.thread(ThreadStatus::Idle);
        let (live, _, _) = fixture.park_recording(&thread, Instant::now()).await;
        let (turn_id, _) = fixture.orchestrator.send(thread.id, UserMessage::text("initial request")).await.unwrap();
        live.turn_ready.notified().await;
        fixture.orchestrator.handle_driver_event(thread.id, &live, completed_response(StopReason::Completed)).await.unwrap();
        let late_id = Uuid::now_v7();
        let error = fixture
            .orchestrator
            .steer_named(methods::ThreadsSteerParams {
                id: late_id,
                thread_id: thread.id,
                message: UserMessage::text("too late"),
                expected_turn_id: Some(turn_id),
            })
            .await
            .unwrap_err();
        assert!(error.downcast_ref::<super::SteerTurnEnded>().is_some(), "{error:#}");
        assert!(fixture.store.queue_list(Some(thread.id)).unwrap().is_empty(), "nothing is recorded for a refused steer");
        // The same id can queue right after, as the client does on refusal.
        fixture
            .orchestrator
            .enqueue(methods::QueuedMessage { id: late_id, thread_id: thread.id, message: UserMessage::text("too late"), paused: false })
            .unwrap();
        assert_eq!(fixture.store.queue_list(Some(thread.id)).unwrap().len(), 1);

        // The provider declines a named steer into its running turn: a
        // validation refusal, not a follow-up delivered ahead of the queue.
        let fixture = Fixture::new();
        let thread = fixture.thread(ThreadStatus::Idle);
        let messages = Arc::new(Mutex::new(Vec::new()));
        let live = fixture
            .active_session(
                &thread,
                TestSession { messages: messages.clone(), steer_fallback: true, steer_may_pend: true, ..Default::default() },
            )
            .await;
        let turn_id = live.turn.lock().await.as_ref().unwrap().id;
        let declined_id = Uuid::now_v7();
        let error = fixture
            .orchestrator
            .steer_named(methods::ThreadsSteerParams {
                id: declined_id,
                thread_id: thread.id,
                message: UserMessage::text("join this turn"),
                expected_turn_id: Some(turn_id),
            })
            .await
            .unwrap_err();
        assert!(error.downcast_ref::<super::SteerTurnEnded>().is_some(), "{error:#}");
        assert!(fixture.store.queue_list(Some(thread.id)).unwrap().is_empty());
        assert!(messages.lock().await.is_empty(), "the declined steer never reached the provider as a message");
    }

    #[tokio::test]
    async fn steer_fallback_queues_followup_and_delivers_on_next_turn() {
        assert!(super::delegation::harness_supports_steer(ProviderKind::Cursor));
        // agy acp takes a message inside a running turn; its -p fallback answers with this same queued path.
        assert!(super::delegation::harness_supports_steer(ProviderKind::Antigravity));
        let fixture = Fixture::new();
        let thread = fixture.thread(ThreadStatus::Idle);
        let messages = Arc::new(Mutex::new(Vec::new()));
        let live = Arc::new(LiveSession {
            session_instance_id: Uuid::now_v7(),
            native_session_id: Default::default(),
            session: Box::new(TestSession { messages: messages.clone(), steer_fallback: true, ..Default::default() }),
            computer_tools: false,
            browser_tools: false,
            last_activity: std::sync::Mutex::new(SessionActivityTime::now()),
            released: AtomicBool::new(false),
            provider_ready: AtomicBool::new(false),
            retained: AtomicBool::new(false),
            catalog_broken: AtomicBool::new(false),
            stop_cleanup: AtomicBool::new(false),
            turn: Mutex::new(None),
            continuation: Mutex::new(None),
            turn_ready: tokio::sync::Notify::new(),
            last_turn_id: Mutex::new(None),
            tasks: Mutex::new(HashMap::new()),
            task_aliases: Mutex::new(HashMap::new()),
            deferred_checkpoints: Mutex::new(HashSet::new()),
            pending: Mutex::new(HashMap::new()),
            daemon_approvals: Mutex::new(HashMap::new()),
            app_tool_requests: Mutex::new(HashSet::new()),
            app_tool_permits: Arc::new(Semaphore::new(crate::app_tools::MAX_CONCURRENT_REQUESTS)),
            mcp_context_offered: Default::default(),
            brief_revision: Mutex::new(None),
            lead_settings: Mutex::new(None),
            context_usage: std::sync::Mutex::new(None),
            compaction_breaker: Default::default(),
            instructions_unconfirmed: AtomicBool::new(false),
            steers: SteerTracker::default(),
            pump_health: Default::default(),
        });
        fixture.orchestrator.inner.sessions.lock().await.insert(thread.id, live.clone());

        fixture.orchestrator.send(thread.id, UserMessage::text("initial request")).await.unwrap();
        live.turn_ready.notified().await;
        tokio::time::timeout(Duration::from_secs(2), async {
            while messages.lock().await.is_empty() {
                tokio::time::sleep(Duration::from_millis(1)).await;
            }
        })
        .await
        .unwrap();

        let prompt = methods::QueuedMessage {
            id: Uuid::now_v7(),
            thread_id: thread.id,
            message: UserMessage::text("Follow up please"),
            paused: false,
        };
        let first = fixture.orchestrator.steer(prompt.clone()).await.unwrap();
        assert!(first.queued, "declined steer must fall back to a queued follow-up");
        assert_eq!(first.message_id, prompt.id);

        // Retrying the same steer id while queued stays idempotent; a different body is rejected.
        let retry = fixture.orchestrator.steer(prompt.clone()).await.unwrap();
        assert!(retry.queued);
        assert_eq!(retry.message_id, prompt.id);
        assert!(
            fixture.orchestrator.steer(methods::QueuedMessage { message: UserMessage::text("other"), ..prompt.clone() }).await.is_err()
        );

        // Koko-originated steers still surface Err so messaging/delegation use their own queue fallback.
        assert!(
            fixture
                .orchestrator
                .steer_from(
                    methods::QueuedMessage {
                        id: Uuid::now_v7(),
                        thread_id: thread.id,
                        message: UserMessage::text("internal"),
                        paused: false
                    },
                    super::SteerSource::Koko,
                    None,
                )
                .await
                .is_err()
        );

        let queue = fixture.store.queue_list(Some(thread.id)).unwrap();
        assert_eq!(queue.len(), 1);
        assert_eq!(queue[0].id, prompt.id);

        // Once the active turn completes, draining queues delivers the follow-up on the next turn.
        fixture.orchestrator.handle_driver_event(thread.id, &live, completed_response(StopReason::Completed)).await.unwrap();
        fixture.orchestrator.drain_queues().await.unwrap();
        live.turn_ready.notified().await;
        tokio::time::timeout(Duration::from_secs(2), async {
            while messages.lock().await.len() < 2 {
                tokio::time::sleep(Duration::from_millis(1)).await;
            }
        })
        .await
        .unwrap();
        assert_eq!(messages.lock().await[1].plain_text(), "Follow up please");
        assert!(fixture.store.queue_list(Some(thread.id)).unwrap().is_empty());
    }

    #[tokio::test]
    async fn answer_questions_falls_back_to_followup_when_steer_is_declined() {
        let fixture = Fixture::new();
        let thread = fixture.thread(ThreadStatus::Idle);
        let messages = Arc::new(Mutex::new(Vec::new()));
        let live = Arc::new(LiveSession {
            session_instance_id: Uuid::now_v7(),
            native_session_id: Default::default(),
            session: Box::new(TestSession { messages: messages.clone(), steer_fallback: true, ..Default::default() }),
            computer_tools: false,
            browser_tools: false,
            last_activity: std::sync::Mutex::new(SessionActivityTime::now()),
            released: AtomicBool::new(false),
            provider_ready: AtomicBool::new(false),
            retained: AtomicBool::new(false),
            catalog_broken: AtomicBool::new(false),
            stop_cleanup: AtomicBool::new(false),
            turn: Mutex::new(None),
            continuation: Mutex::new(None),
            turn_ready: tokio::sync::Notify::new(),
            last_turn_id: Mutex::new(None),
            tasks: Mutex::new(HashMap::new()),
            task_aliases: Mutex::new(HashMap::new()),
            deferred_checkpoints: Mutex::new(HashSet::new()),
            pending: Mutex::new(HashMap::new()),
            daemon_approvals: Mutex::new(HashMap::new()),
            app_tool_requests: Mutex::new(HashSet::new()),
            app_tool_permits: Arc::new(Semaphore::new(crate::app_tools::MAX_CONCURRENT_REQUESTS)),
            mcp_context_offered: Default::default(),
            brief_revision: Mutex::new(None),
            lead_settings: Mutex::new(None),
            context_usage: std::sync::Mutex::new(None),
            compaction_breaker: Default::default(),
            instructions_unconfirmed: AtomicBool::new(false),
            steers: SteerTracker::default(),
            pump_health: Default::default(),
        });
        fixture.orchestrator.inner.sessions.lock().await.insert(thread.id, live.clone());

        fixture.orchestrator.send(thread.id, UserMessage::text("initial request")).await.unwrap();
        live.turn_ready.notified().await;
        tokio::time::timeout(Duration::from_secs(2), async {
            while messages.lock().await.is_empty() {
                tokio::time::sleep(Duration::from_millis(1)).await;
            }
        })
        .await
        .unwrap();

        let request = AsyncQuestionRequest {
            id: "q-fallback".into(),
            questions: vec![AsyncQuestion { title: "Continue?".into(), options: vec!["Yes".into(), "No".into()] }],
        };
        fixture.orchestrator.handle_driver_event(thread.id, &live, DriverEvent::AsyncQuestions(request)).await.unwrap();
        fixture
            .orchestrator
            .answer_questions(methods::ThreadsAnswerParams {
                thread_id: thread.id,
                request_id: "q-fallback".into(),
                answers: vec!["Yes".into()],
            })
            .await
            .unwrap();

        let events = fixture.store.events_for_thread(thread.id).unwrap();
        assert!(koko_store::project_pending_questions(&events).is_empty());
        assert_eq!(fixture.store.queue_list(Some(thread.id)).unwrap().len(), 1);

        fixture.orchestrator.handle_driver_event(thread.id, &live, completed_response(StopReason::Completed)).await.unwrap();
        fixture.orchestrator.drain_queues().await.unwrap();
        live.turn_ready.notified().await;
        tokio::time::timeout(Duration::from_secs(2), async {
            while messages.lock().await.len() < 2 {
                tokio::time::sleep(Duration::from_millis(1)).await;
            }
        })
        .await
        .unwrap();
        assert!(messages.lock().await[1].plain_text().contains("Answer: Yes"));
    }

    #[tokio::test]
    async fn pending_steer_delivers_once_on_late_complete_delivered_and_queues_nothing() {
        let fixture = Fixture::new();
        let thread = fixture.thread(ThreadStatus::Idle);
        let messages = Arc::new(Mutex::new(Vec::new()));
        let send_notify = Arc::new(tokio::sync::Notify::new());
        let live = fixture
            .active_session(
                &thread,
                TestSession {
                    messages: messages.clone(),
                    steer_pending: true,
                    send_notify: Some(send_notify.clone()),
                    ..Default::default()
                },
            )
            .await;
        // Wait for the initial send_message call using the event notify (no sleeps).
        tokio::time::timeout(Duration::from_secs(2), async {
            while messages.lock().await.is_empty() {
                send_notify.notified().await;
            }
        })
        .await
        .unwrap();

        let prompt = methods::QueuedMessage {
            id: Uuid::now_v7(),
            thread_id: thread.id,
            message: UserMessage::text("Check edge case"),
            paused: false,
        };
        let accepted = fixture.orchestrator.steer(prompt.clone()).await.unwrap();
        assert!(!accepted.queued);
        assert_eq!(accepted.message_id, prompt.id);

        // Retrying while pending is idempotent and does not submit to the driver a second time.
        let retry = fixture.orchestrator.steer(prompt.clone()).await.unwrap();
        assert_eq!(retry.turn_id, accepted.turn_id);
        assert_eq!(messages.lock().await.len(), 2, "initial send + one steer call");
        assert!(fixture.store.queue_list(Some(thread.id)).unwrap().is_empty());
        assert!(fixture.store.steering_receipt(prompt.id).unwrap().is_none());

        // Late complete_delivered records MessageSteered once and queues nothing.
        fixture
            .orchestrator
            .handle_driver_event(
                thread.id,
                &live,
                DriverEvent::SteerSettled { steer_id: prompt.id.to_string(), outcome: koko_drivers::SteerOutcome::Delivered },
            )
            .await
            .unwrap();
        let events = fixture.store.events_for_thread(thread.id).unwrap();
        let steered: Vec<_> = events
            .iter()
            .filter(|e| matches!(&e.payload, EventPayload::MessageSteered { message_id, .. } if *message_id == prompt.id))
            .collect();
        assert_eq!(steered.len(), 1);
        assert!(fixture.store.queue_list(Some(thread.id)).unwrap().is_empty());

        // Completing the turn and draining queues sends nothing further.
        fixture.orchestrator.handle_driver_event(thread.id, &live, completed_response(StopReason::Completed)).await.unwrap();
        fixture.orchestrator.drain_queues().await.unwrap();
        assert_eq!(messages.lock().await.len(), 2);
    }

    #[tokio::test]
    async fn pending_steer_queues_once_on_late_revert_to_followup_and_delivers_next_turn() {
        let fixture = Fixture::new();
        let thread = fixture.thread(ThreadStatus::Idle);
        let messages = Arc::new(Mutex::new(Vec::new()));
        let send_notify = Arc::new(tokio::sync::Notify::new());
        let live = fixture
            .active_session(
                &thread,
                TestSession {
                    messages: messages.clone(),
                    steer_pending: true,
                    send_notify: Some(send_notify.clone()),
                    ..Default::default()
                },
            )
            .await;
        tokio::time::timeout(Duration::from_secs(2), async {
            while messages.lock().await.is_empty() {
                send_notify.notified().await;
            }
        })
        .await
        .unwrap();

        let prompt = methods::QueuedMessage {
            id: Uuid::now_v7(),
            thread_id: thread.id,
            message: UserMessage::text("Run tests next"),
            paused: false,
        };
        let accepted = fixture.orchestrator.steer(prompt.clone()).await.unwrap();
        assert!(!accepted.queued);

        // Host emits SteerSettled(RevertToFollowup) before run_completed.
        fixture
            .orchestrator
            .handle_driver_event(
                thread.id,
                &live,
                DriverEvent::SteerSettled { steer_id: prompt.id.to_string(), outcome: koko_drivers::SteerOutcome::RevertToFollowup },
            )
            .await
            .unwrap();
        assert!(fixture.store.steering_receipt(prompt.id).unwrap().is_none(), "reverted steer must not record MessageSteered");
        let queue = fixture.store.queue_list(Some(thread.id)).unwrap();
        assert_eq!(queue.len(), 1);
        assert_eq!(queue[0].id, prompt.id);

        // Turn completes; drain_queues delivers the follow-up once on the next turn.
        fixture.orchestrator.handle_driver_event(thread.id, &live, completed_response(StopReason::Completed)).await.unwrap();
        fixture.orchestrator.drain_queues().await.unwrap();
        tokio::time::timeout(Duration::from_secs(2), live.turn_ready.notified()).await.unwrap();
        tokio::time::timeout(Duration::from_secs(2), async {
            while messages.lock().await.len() < 3 {
                send_notify.notified().await;
            }
        })
        .await
        .unwrap();
        let recorded = messages.lock().await;
        assert_eq!(recorded.len(), 3, "initial send + pending steer + single follow-up send");
        assert_eq!(recorded[2].plain_text(), "Run tests next");
        assert!(fixture.store.queue_list(Some(thread.id)).unwrap().is_empty());
    }

    #[tokio::test]
    async fn slow_steer_does_not_hold_turn_lock_or_duplicate_early_settlement() {
        let fixture = Fixture::new();
        let thread = fixture.thread(ThreadStatus::Idle);
        let messages = Arc::new(Mutex::new(Vec::new()));
        let steer_entered = Arc::new(tokio::sync::Notify::new());
        let steer_release = Arc::new(tokio::sync::Notify::new());
        let live = fixture
            .active_session(
                &thread,
                TestSession {
                    messages: messages.clone(),
                    steer_pending: true,
                    steer_entered: Some(steer_entered.clone()),
                    steer_release: Some(steer_release.clone()),
                    ..Default::default()
                },
            )
            .await;

        let prompt = methods::QueuedMessage {
            id: Uuid::now_v7(),
            thread_id: thread.id,
            message: UserMessage::text("While streaming"),
            paused: false,
        };
        let orchestrator = fixture.orchestrator.clone();
        let entered = steer_entered.notified();
        let steer_task = tokio::spawn({
            let prompt = prompt.clone();
            async move { orchestrator.steer(prompt).await }
        });
        tokio::time::timeout(Duration::from_secs(2), entered).await.unwrap();

        // While steer() is blocked inside the driver, live.turn is NOT held: streaming events land immediately.
        tokio::time::timeout(
            Duration::from_secs(2),
            fixture.orchestrator.handle_driver_event(
                thread.id,
                &live,
                DriverEvent::TextDelta { message_id: "m-stream".into(), origin: EventOrigin::Root, delta: "streaming live".into() },
            ),
        )
        .await
        .expect("streaming must not block on an in-flight steer")
        .unwrap();

        // Even if SteerSettled arrives before steer() finishes returning, it records MessageSteered once.
        fixture
            .orchestrator
            .handle_driver_event(
                thread.id,
                &live,
                DriverEvent::SteerSettled { steer_id: prompt.id.to_string(), outcome: koko_drivers::SteerOutcome::Delivered },
            )
            .await
            .unwrap();
        steer_release.notify_one();
        let result = tokio::time::timeout(Duration::from_secs(2), steer_task).await.unwrap().unwrap().unwrap();
        assert!(!result.queued);

        let events = fixture.store.events_for_thread(thread.id).unwrap();
        assert!(events.iter().any(|e| matches!(&e.payload, EventPayload::AssistantTextDelta { delta, .. } if delta == "streaming live")));
        let steered = events
            .iter()
            .filter(|e| matches!(&e.payload, EventPayload::MessageSteered { message_id, .. } if *message_id == prompt.id))
            .count();
        assert_eq!(steered, 1, "early SteerSettled + returning steer() must record MessageSteered once");
        assert!(fixture.store.queue_list(Some(thread.id)).unwrap().is_empty());
    }

    #[tokio::test]
    async fn non_pending_session_holds_turn_lock_across_steer_and_answer_questions() {
        let fixture = Fixture::new();
        let thread = fixture.thread(ThreadStatus::Idle);
        let messages = Arc::new(Mutex::new(Vec::new()));
        let steer_entered = Arc::new(tokio::sync::Notify::new());
        let steer_release = Arc::new(tokio::sync::Notify::new());
        let live = fixture
            .active_session(
                &thread,
                TestSession {
                    messages: messages.clone(),
                    steer_may_pend: false,
                    steer_pending: false,
                    steer_entered: Some(steer_entered.clone()),
                    steer_release: Some(steer_release.clone()),
                    ..Default::default()
                },
            )
            .await;

        let prompt =
            methods::QueuedMessage { id: Uuid::now_v7(), thread_id: thread.id, message: UserMessage::text("Steer Claude"), paused: false };
        let entered = steer_entered.notified();
        let steer_task = tokio::spawn({
            let orchestrator = fixture.orchestrator.clone();
            let prompt = prompt.clone();
            async move { orchestrator.steer(prompt).await }
        });
        tokio::time::timeout(Duration::from_secs(2), entered).await.unwrap();

        // Non-pending sessions keep holding `live.turn` across `session.steer()` so
        // `TurnCompleted` cannot race between reading `active.id` and writing stdin.
        assert!(live.turn.try_lock().is_err(), "non-pending steer must hold live.turn across session.steer");
        let complete_task = tokio::spawn({
            let orchestrator = fixture.orchestrator.clone();
            let live = live.clone();
            async move { orchestrator.handle_driver_event(thread.id, &live, completed_response(StopReason::Completed)).await }
        });
        tokio::task::yield_now().await;
        assert!(
            !fixture.store.events_for_thread(thread.id).unwrap().iter().any(|e| matches!(e.payload, EventPayload::TurnCompleted { .. })),
            "TurnCompleted must wait while non-pending steer holds live.turn"
        );

        steer_release.notify_one();
        let steered = tokio::time::timeout(Duration::from_secs(2), steer_task).await.unwrap().unwrap().unwrap();
        assert!(!steered.queued);
        tokio::time::timeout(Duration::from_secs(2), complete_task).await.unwrap().unwrap().unwrap();

        let events = fixture.store.events_for_thread(thread.id).unwrap();
        let steered_seq = events
            .iter()
            .find_map(|e| {
                matches!(&e.payload, EventPayload::MessageSteered { message_id, .. } if *message_id == prompt.id).then_some(e.seq)
            })
            .expect("expected MessageSteered");
        let completed_seq = events
            .iter()
            .find_map(|e| matches!(e.payload, EventPayload::TurnCompleted { .. }).then_some(e.seq))
            .expect("expected TurnCompleted");
        assert!(steered_seq < completed_seq, "MessageSteered must land before TurnCompleted");

        // Same guarantee for `answer_questions` on a non-pending session.
        let thread2 = fixture.thread(ThreadStatus::Idle);
        let steer_entered2 = Arc::new(tokio::sync::Notify::new());
        let steer_release2 = Arc::new(tokio::sync::Notify::new());
        let live2 = fixture
            .active_session(
                &thread2,
                TestSession {
                    steer_may_pend: false,
                    steer_pending: false,
                    steer_entered: Some(steer_entered2.clone()),
                    steer_release: Some(steer_release2.clone()),
                    ..Default::default()
                },
            )
            .await;
        fixture
            .orchestrator
            .handle_driver_event(
                thread2.id,
                &live2,
                DriverEvent::AsyncQuestions(AsyncQuestionRequest {
                    id: "q-lock".into(),
                    questions: vec![AsyncQuestion { title: "Proceed?".into(), options: vec!["Yes".into(), "No".into()] }],
                }),
            )
            .await
            .unwrap();
        let entered2 = steer_entered2.notified();
        let answer_task = tokio::spawn({
            let orchestrator = fixture.orchestrator.clone();
            async move {
                orchestrator
                    .answer_questions(methods::ThreadsAnswerParams {
                        thread_id: thread2.id,
                        request_id: "q-lock".into(),
                        answers: vec!["Yes".into()],
                    })
                    .await
            }
        });
        tokio::time::timeout(Duration::from_secs(2), entered2).await.unwrap();
        assert!(live2.turn.try_lock().is_err(), "non-pending answer_questions must hold live.turn across session.steer");
        steer_release2.notify_one();
        tokio::time::timeout(Duration::from_secs(2), answer_task).await.unwrap().unwrap().unwrap();
    }

    #[tokio::test]
    async fn exited_drains_pending_steers_into_queue_with_single_notice() {
        let fixture = Fixture::new();
        let thread = fixture.thread_with_provider(ThreadStatus::Idle, ProviderKind::Cursor);
        let messages = Arc::new(Mutex::new(Vec::new()));
        let send_notify = Arc::new(tokio::sync::Notify::new());
        let live = fixture
            .active_session(
                &thread,
                TestSession {
                    messages: messages.clone(),
                    steer_pending: true,
                    send_notify: Some(send_notify.clone()),
                    ..Default::default()
                },
            )
            .await;
        tokio::time::timeout(Duration::from_secs(2), async {
            while messages.lock().await.is_empty() {
                send_notify.notified().await;
            }
        })
        .await
        .unwrap();

        let first =
            methods::QueuedMessage { id: Uuid::now_v7(), thread_id: thread.id, message: UserMessage::text("First steer"), paused: false };
        let second =
            methods::QueuedMessage { id: Uuid::now_v7(), thread_id: thread.id, message: UserMessage::text("Second steer"), paused: false };
        fixture.orchestrator.steer(first.clone()).await.unwrap();
        fixture.orchestrator.steer(second.clone()).await.unwrap();

        fixture
            .orchestrator
            .handle_driver_event(thread.id, &live, DriverEvent::Exited { code: Some(1), error: Some("host crashed".into()) })
            .await
            .unwrap();

        let queue = fixture.store.queue_list(Some(thread.id)).unwrap();
        assert_eq!(queue.iter().map(|m| m.id).collect::<Vec<_>>(), vec![first.id, second.id]);
        let events = fixture.store.events_for_thread(thread.id).unwrap();
        let notices: Vec<&str> = events
            .iter()
            .filter_map(|e| match &e.payload {
                EventPayload::ProviderNotice { text, .. } if text.contains("stopped before it confirmed") => Some(text.as_str()),
                _ => None,
            })
            .collect();
        assert_eq!(
            notices,
            vec!["Cursor stopped before it confirmed your messages. They're queued and paused; resume them when you're ready."]
        );
    }

    /// A turn that fails or is stopped while a steer is still unanswered
    /// cancels that delivery in the same step (#197): the steer queues
    /// paused behind the hold, with one notice, instead of waiting forever
    /// on a confirmation the settled turn will never send. A drain naming
    /// another turn (a stale failure) leaves the delivery alone.
    #[tokio::test]
    async fn failed_or_stopped_turn_drains_its_pending_steers_into_the_paused_queue() {
        for failed in [true, false] {
            let fixture = Fixture::new();
            let thread = fixture.thread_with_provider(ThreadStatus::Idle, ProviderKind::Cursor);
            let messages = Arc::new(Mutex::new(Vec::new()));
            let send_notify = Arc::new(tokio::sync::Notify::new());
            let live = fixture
                .active_session(
                    &thread,
                    TestSession {
                        messages: messages.clone(),
                        steer_pending: true,
                        send_notify: Some(send_notify.clone()),
                        ..Default::default()
                    },
                )
                .await;
            tokio::time::timeout(Duration::from_secs(2), async {
                while messages.lock().await.is_empty() {
                    send_notify.notified().await;
                }
            })
            .await
            .unwrap();
            let prompt = methods::QueuedMessage {
                id: Uuid::now_v7(),
                thread_id: thread.id,
                message: UserMessage::text("Unanswered"),
                paused: false,
            };
            fixture.orchestrator.steer(prompt.clone()).await.unwrap();

            // A stale settlement naming another turn cancels nothing.
            fixture.orchestrator.drain_pending_steers(thread.id, &live, None, true, Some(Uuid::now_v7())).unwrap();
            assert!(fixture.store.queue_list(Some(thread.id)).unwrap().is_empty(), "failed={failed}: stale drain queued the steer");

            let event = if failed {
                DriverEvent::TurnFailed { error: "boom".into(), problem: None, accounting: None }
            } else {
                DriverEvent::TurnCompleted {
                    stop_reason: StopReason::Interrupted,
                    usage: Usage::default(),
                    cost_usd: None,
                    duration_ms: 1,
                    anchors: TurnAnchors::default(),
                    partial: false,
                }
            };
            fixture.orchestrator.handle_driver_event(thread.id, &live, event).await.unwrap();

            let queue = fixture.store.queue_list(Some(thread.id)).unwrap();
            assert_eq!(queue.iter().map(|m| m.id).collect::<Vec<_>>(), vec![prompt.id], "failed={failed}");
            let holds = fixture.orchestrator.queue_holds(&queue).unwrap();
            assert_eq!(holds.len(), 1, "failed={failed}: drained steer waits paused for Resume");
            assert_eq!(
                unconfirmed_steer_notices(&fixture, &thread),
                vec!["Cursor stopped before it confirmed your message. It's queued and paused; resume it when you're ready."],
                "failed={failed}"
            );
        }
    }

    fn unconfirmed_steer_notices(fixture: &Fixture, thread: &Thread) -> Vec<String> {
        fixture
            .store
            .events_for_thread(thread.id)
            .unwrap()
            .into_iter()
            .filter_map(|e| match e.payload {
                EventPayload::ProviderNotice { text, .. } if text.contains("stopped before it confirmed") => Some(text),
                _ => None,
            })
            .collect()
    }

    fn message_steered_count(fixture: &Fixture, thread: &Thread, id: MessageId) -> usize {
        fixture
            .store
            .events_for_thread(thread.id)
            .unwrap()
            .iter()
            .filter(|e| matches!(&e.payload, EventPayload::MessageSteered { message_id, .. } if *message_id == id))
            .count()
    }

    /// The host exits while `steer()` is still in flight (`Submitting`). The exit
    /// drain leaves the steer to that call's result, so it is delivered or queued
    /// exactly once, never both.
    #[tokio::test]
    async fn exited_leaves_submitting_steer_to_its_result_and_delivers_or_queues_once() {
        #[derive(Debug, Clone, Copy, PartialEq)]
        enum Late {
            Delivered,
            Pending,
            Failed,
        }
        for late in [Late::Delivered, Late::Pending, Late::Failed] {
            let fixture = Fixture::new();
            let thread = fixture.thread_with_provider(ThreadStatus::Idle, ProviderKind::Cursor);
            let steer_entered = Arc::new(tokio::sync::Notify::new());
            let steer_release = Arc::new(tokio::sync::Notify::new());
            let live = fixture
                .active_session(
                    &thread,
                    TestSession {
                        steer_may_pend: true,
                        steer_pending: late == Late::Pending,
                        steer_error: late == Late::Failed,
                        steer_entered: Some(steer_entered.clone()),
                        steer_release: Some(steer_release.clone()),
                        ..Default::default()
                    },
                )
                .await;
            let active_turn = live.turn.lock().await.as_ref().unwrap().id;

            let prompt =
                methods::QueuedMessage { id: Uuid::now_v7(), thread_id: thread.id, message: UserMessage::text("In flight"), paused: false };
            let entered = steer_entered.notified();
            let steer_task = tokio::spawn({
                let orchestrator = fixture.orchestrator.clone();
                let prompt = prompt.clone();
                async move { orchestrator.steer(prompt).await }
            });
            tokio::time::timeout(Duration::from_secs(2), entered).await.unwrap();

            // Host exits while the steer is still in `Submitting`: nothing is queued yet.
            fixture.orchestrator.handle_driver_event(thread.id, &live, DriverEvent::Exited { code: Some(1), error: None }).await.unwrap();
            assert!(fixture.store.queue_list(Some(thread.id)).unwrap().is_empty(), "{late:?}: drain must not queue a Submitting steer");
            assert!(unconfirmed_steer_notices(&fixture, &thread).is_empty());

            steer_release.notify_one();
            let result = tokio::time::timeout(Duration::from_secs(2), steer_task).await.unwrap().unwrap().unwrap();
            let queue = fixture.store.queue_list(Some(thread.id)).unwrap();
            if late == Late::Delivered {
                // `complete_delivered` then the host died: delivered once, nothing queued.
                assert!(!result.queued);
                assert_eq!(result.turn_id, active_turn);
                assert_eq!(message_steered_count(&fixture, &thread, prompt.id), 1);
                assert!(queue.is_empty());
                assert!(unconfirmed_steer_notices(&fixture, &thread).is_empty());
            } else {
                // Still pending, or the call failed: queued exactly once, never steered.
                assert!(result.queued, "{late:?}: drained steer must report queued: true");
                assert_eq!(result.turn_id, Uuid::nil());
                assert_eq!(message_steered_count(&fixture, &thread, prompt.id), 0);
                assert_eq!(queue.iter().map(|m| m.id).collect::<Vec<_>>(), vec![prompt.id]);
                assert_eq!(
                    unconfirmed_steer_notices(&fixture, &thread),
                    vec!["Cursor stopped before it confirmed your message. It's queued and paused; resume it when you're ready."]
                );
            }
        }
    }

    /// A forced interrupt closes the session before the pump reads its buffered
    /// `SteerSettled` events. A settlement the driver already saw wins over the drain.
    #[tokio::test]
    async fn force_interrupt_honours_buffered_steer_settlements() {
        let fixture = Fixture::new();
        let thread = fixture.thread_with_provider(ThreadStatus::Idle, ProviderKind::Cursor);
        let settled = Arc::new(std::sync::Mutex::new(HashMap::new()));
        let live = fixture
            .active_session(&thread, TestSession { steer_pending: true, settled_steers: settled.clone(), ..Default::default() })
            .await;

        let delivered = methods::QueuedMessage {
            id: Uuid::now_v7(),
            thread_id: thread.id,
            message: UserMessage::text("Already injected"),
            paused: false,
        };
        let unsettled =
            methods::QueuedMessage { id: Uuid::now_v7(), thread_id: thread.id, message: UserMessage::text("Never settled"), paused: false };
        assert!(!fixture.orchestrator.steer(delivered.clone()).await.unwrap().queued);
        assert!(!fixture.orchestrator.steer(unsettled.clone()).await.unwrap().queued);
        // The host reported `delivered` before it closed; the event is still buffered.
        settled.lock().unwrap().insert(delivered.id.to_string(), koko_drivers::SteerOutcome::Delivered);

        let response_id = live.turn.lock().await.as_ref().unwrap().response_id;
        fixture.orchestrator.force_interrupt(thread.id, &live, Some(response_id)).await.unwrap();

        assert_eq!(message_steered_count(&fixture, &thread, delivered.id), 1);
        assert_eq!(message_steered_count(&fixture, &thread, unsettled.id), 0);
        let queued: Vec<MessageId> = fixture.store.queue_list(Some(thread.id)).unwrap().iter().map(|m| m.id).collect();
        assert_eq!(queued, vec![unsettled.id], "only the unsettled steer is queued");
        // A stopped turn pauses its queue until resumed.
        assert_eq!(
            unconfirmed_steer_notices(&fixture, &thread),
            vec!["Cursor stopped before it confirmed your message. It's queued and paused; resume it when you're ready."]
        );

        // The pump then reads the buffered settlement: nothing changes.
        fixture
            .orchestrator
            .handle_driver_event(
                thread.id,
                &live,
                DriverEvent::SteerSettled { steer_id: delivered.id.to_string(), outcome: koko_drivers::SteerOutcome::Delivered },
            )
            .await
            .unwrap();
        assert_eq!(message_steered_count(&fixture, &thread, delivered.id), 1);
        let queued_after: Vec<MessageId> = fixture.store.queue_list(Some(thread.id)).unwrap().iter().map(|m| m.id).collect();
        assert_eq!(queued_after, vec![unsettled.id]);
    }

    /// A thread message steered in as Koko's own input reads `Steered`; when that
    /// pending steer reverts it is queued again, and the turn it starts delivers it.
    #[tokio::test]
    async fn reverted_koko_steer_marks_its_thread_message_queued() {
        let fixture = Fixture::new();
        let thread = fixture.thread_with_provider(ThreadStatus::Idle, ProviderKind::Cursor);
        let messages = Arc::new(Mutex::new(Vec::new()));
        let send_notify = Arc::new(tokio::sync::Notify::new());
        let live = fixture
            .active_session(
                &thread,
                TestSession {
                    messages: messages.clone(),
                    steer_pending: true,
                    send_notify: Some(send_notify.clone()),
                    ..Default::default()
                },
            )
            .await;

        let now = chrono::Utc::now();
        let record = ThreadMessageRecord {
            id: Uuid::now_v7(),
            operation_id: Uuid::now_v7(),
            from_thread_id: None,
            to_thread_id: thread.id,
            purpose: ThreadMessagePurpose::Message,
            reply_to: None,
            body: "Also check the docs".into(),
            delivery: ThreadMessageDelivery::Steer,
            state: ThreadMessageState::Held,
            held_reason: None,
            created_at: now,
            updated_at: now,
        };
        fixture.store.thread_message_insert(&record).unwrap();
        let queued = methods::QueuedMessage {
            id: record.id,
            thread_id: thread.id,
            message: UserMessage::text("Also check the docs"),
            paused: false,
        };
        let sent = fixture.orchestrator.steer_from(queued.clone(), super::SteerSource::Koko, None).await.unwrap();
        assert!(!sent.queued);
        // What `deliver_thread_message` records for a steer that returned as taken.
        fixture.orchestrator.message_transition(record.id, &[ThreadMessageState::Held], ThreadMessageState::Steered).unwrap();

        fixture
            .orchestrator
            .handle_driver_event(
                thread.id,
                &live,
                DriverEvent::SteerSettled { steer_id: record.id.to_string(), outcome: koko_drivers::SteerOutcome::RevertToFollowup },
            )
            .await
            .unwrap();
        assert_eq!(fixture.store.thread_message_get(record.id).unwrap().unwrap().state, ThreadMessageState::Queued);
        assert_eq!(fixture.store.queue_list(Some(thread.id)).unwrap().iter().map(|m| m.id).collect::<Vec<_>>(), vec![record.id]);

        fixture.orchestrator.handle_driver_event(thread.id, &live, completed_response(StopReason::Completed)).await.unwrap();
        fixture.orchestrator.drain_queues().await.unwrap();
        tokio::time::timeout(Duration::from_secs(2), live.turn_ready.notified()).await.unwrap();
        assert_eq!(fixture.store.thread_message_get(record.id).unwrap().unwrap().state, ThreadMessageState::Delivered);
    }

    #[tokio::test]
    async fn stop_cleanup_still_settles_pending_steers_and_pauses_the_queue_after_interrupted_turn() {
        let fixture = Fixture::new();
        let thread = fixture.thread(ThreadStatus::Idle);
        let messages = Arc::new(Mutex::new(Vec::new()));
        let send_notify = Arc::new(tokio::sync::Notify::new());
        let live = fixture
            .active_session(
                &thread,
                TestSession {
                    messages: messages.clone(),
                    steer_pending: true,
                    send_notify: Some(send_notify.clone()),
                    ..Default::default()
                },
            )
            .await;
        tokio::time::timeout(Duration::from_secs(2), async {
            while messages.lock().await.is_empty() {
                send_notify.notified().await;
            }
        })
        .await
        .unwrap();

        let delivered = methods::QueuedMessage {
            id: Uuid::now_v7(),
            thread_id: thread.id,
            message: UserMessage::text("Already injected"),
            paused: false,
        };
        let reverted = methods::QueuedMessage {
            id: Uuid::now_v7(),
            thread_id: thread.id,
            message: UserMessage::text("Run after stop"),
            paused: false,
        };
        fixture.orchestrator.steer(delivered.clone()).await.unwrap();
        fixture.orchestrator.steer(reverted.clone()).await.unwrap();

        // Simulate `force_interrupt` setting `stop_cleanup` while settlements arrive.
        live.stop_cleanup.store(true, Ordering::Relaxed);
        fixture
            .orchestrator
            .handle_driver_event(
                thread.id,
                &live,
                DriverEvent::SteerSettled { steer_id: delivered.id.to_string(), outcome: koko_drivers::SteerOutcome::Delivered },
            )
            .await
            .unwrap();
        fixture
            .orchestrator
            .handle_driver_event(
                thread.id,
                &live,
                DriverEvent::SteerSettled { steer_id: reverted.id.to_string(), outcome: koko_drivers::SteerOutcome::RevertToFollowup },
            )
            .await
            .unwrap();

        assert!(fixture.store.steering_receipt(delivered.id).unwrap().is_some(), "delivered steer must settle during stop_cleanup");
        assert!(fixture.store.steering_receipt(reverted.id).unwrap().is_none());
        let queue = fixture.store.queue_list(Some(thread.id)).unwrap();
        assert_eq!(queue.len(), 1);
        assert_eq!(queue[0].id, reverted.id);

        // User Stop transitions the interrupted turn to Idle and pauses the
        // queue (`queue_hold.rs`): the reverted steer waits for a resume.
        fixture.orchestrator.process_driver_event(thread.id, &live, completed_response(StopReason::Interrupted), true).await.unwrap();
        assert_eq!(fixture.store.thread_get(thread.id).unwrap().unwrap().status, ThreadStatus::Idle);
        fixture.orchestrator.drain_queues().await.unwrap();
        assert_eq!(fixture.store.queue_list(Some(thread.id)).unwrap().len(), 1, "the reverted steer did not fire after Stop");
        let holds = fixture.orchestrator.queue_holds(&fixture.store.queue_list(Some(thread.id)).unwrap()).unwrap();
        assert_eq!(holds.len(), 1);
        assert_eq!(holds[0].reason, methods::QueueHoldReason::Stopped);
        assert!(fixture.orchestrator.resume_queue(thread.id, holds[0].turn_id).unwrap());
        fixture.orchestrator.drain_queues().await.unwrap();
        tokio::time::timeout(Duration::from_secs(2), live.turn_ready.notified()).await.unwrap();
        tokio::time::timeout(Duration::from_secs(2), async {
            while messages.lock().await.len() < 4 {
                send_notify.notified().await;
            }
        })
        .await
        .unwrap();
        assert_eq!(messages.lock().await[3].plain_text(), "Run after stop");
        assert!(fixture.store.queue_list(Some(thread.id)).unwrap().is_empty());
    }

    #[tokio::test]
    async fn retrying_steer_after_async_revert_returns_queued_without_resending() {
        let fixture = Fixture::new();
        let thread = fixture.thread(ThreadStatus::Idle);
        let messages = Arc::new(Mutex::new(Vec::new()));
        let send_notify = Arc::new(tokio::sync::Notify::new());
        let live = fixture
            .active_session(
                &thread,
                TestSession {
                    messages: messages.clone(),
                    steer_pending: true,
                    send_notify: Some(send_notify.clone()),
                    ..Default::default()
                },
            )
            .await;
        tokio::time::timeout(Duration::from_secs(2), async {
            while messages.lock().await.is_empty() {
                send_notify.notified().await;
            }
        })
        .await
        .unwrap();

        let prompt = methods::QueuedMessage {
            id: Uuid::now_v7(),
            thread_id: thread.id,
            message: UserMessage::text("Retry after revert"),
            paused: false,
        };
        let initial = fixture.orchestrator.steer(prompt.clone()).await.unwrap();
        assert!(!initial.queued);

        // Revert enqueues the message while the thread is still Running.
        fixture
            .orchestrator
            .handle_driver_event(
                thread.id,
                &live,
                DriverEvent::SteerSettled { steer_id: prompt.id.to_string(), outcome: koko_drivers::SteerOutcome::RevertToFollowup },
            )
            .await
            .unwrap();
        assert_eq!(fixture.store.thread_get(thread.id).unwrap().unwrap().status, ThreadStatus::Running);

        // Client retries after a lost reply while the turn is still Running.
        let retry = fixture.orchestrator.steer(prompt.clone()).await.unwrap();
        assert!(retry.queued, "retry after revert must answer queued: true");
        assert_eq!(retry.turn_id, Uuid::nil());
        assert_eq!(retry.message_id, prompt.id);
        assert_eq!(messages.lock().await.len(), 2, "must not submit a second steer to the driver");
        assert!(
            fixture
                .orchestrator
                .steer(methods::QueuedMessage { message: UserMessage::text("different body"), ..prompt.clone() })
                .await
                .is_err()
        );
    }

    #[tokio::test]
    async fn reverted_pending_steer_enqueue_failure_emits_notice() {
        let fixture = Fixture::new();
        let thread = fixture.thread(ThreadStatus::Idle);
        let live = fixture.active_session(&thread, TestSession { steer_pending: true, ..Default::default() }).await;

        let prompt = methods::QueuedMessage {
            id: Uuid::now_v7(),
            thread_id: thread.id,
            message: UserMessage::text("Will fail enqueue"),
            paused: false,
        };
        fixture.orchestrator.steer(prompt.clone()).await.unwrap();

        // Archive the thread so `enqueue()` fails when the pending steer reverts.
        let mut archived = fixture.store.thread_get(thread.id).unwrap().unwrap();
        archived.status = ThreadStatus::Archived;
        fixture.store.thread_upsert(&archived).unwrap();

        fixture
            .orchestrator
            .handle_driver_event(
                thread.id,
                &live,
                DriverEvent::SteerSettled { steer_id: prompt.id.to_string(), outcome: koko_drivers::SteerOutcome::RevertToFollowup },
            )
            .await
            .unwrap();

        assert!(fixture.store.queue_list(Some(thread.id)).unwrap().is_empty());
        let events = fixture.store.events_for_thread(thread.id).unwrap();
        assert!(
            events.iter().any(|e| matches!(
                &e.payload,
                EventPayload::ProviderNotice { level: NoticeLevel::Warning, text, .. } if text.contains("wasn't sent")
            )),
            "failed enqueue on revert must emit an actionable warning notice"
        );
    }

    #[tokio::test]
    async fn reverted_pending_steer_queued_while_already_idle_wakes_and_drains() {
        let fixture = Fixture::new();
        let thread = fixture.thread(ThreadStatus::Idle);
        let messages = Arc::new(Mutex::new(Vec::new()));
        let send_notify = Arc::new(tokio::sync::Notify::new());
        let live = fixture
            .active_session(
                &thread,
                TestSession {
                    messages: messages.clone(),
                    steer_pending: true,
                    send_notify: Some(send_notify.clone()),
                    ..Default::default()
                },
            )
            .await;
        tokio::time::timeout(Duration::from_secs(2), async {
            while messages.lock().await.is_empty() {
                send_notify.notified().await;
            }
        })
        .await
        .unwrap();

        let prompt = methods::QueuedMessage {
            id: Uuid::now_v7(),
            thread_id: thread.id,
            message: UserMessage::text("Late revert while idle"),
            paused: false,
        };
        fixture.orchestrator.steer(prompt.clone()).await.unwrap();

        // Turn finishes FIRST, leaving the thread Idle before `SteerSettled` arrives.
        fixture.orchestrator.handle_driver_event(thread.id, &live, completed_response(StopReason::Completed)).await.unwrap();
        assert_eq!(fixture.store.thread_get(thread.id).unwrap().unwrap().status, ThreadStatus::Idle);

        let woken = tokio::spawn({
            let orchestrator = fixture.orchestrator.clone();
            async move { orchestrator.queue_changed().await }
        });
        tokio::task::yield_now().await;

        fixture
            .orchestrator
            .handle_driver_event(
                thread.id,
                &live,
                DriverEvent::SteerSettled { steer_id: prompt.id.to_string(), outcome: koko_drivers::SteerOutcome::RevertToFollowup },
            )
            .await
            .unwrap();

        tokio::time::timeout(Duration::from_secs(2), woken).await.expect("MessageQueued must wake the queue worker").unwrap();
        assert_eq!(fixture.store.queue_list(Some(thread.id)).unwrap().len(), 1);

        fixture.orchestrator.drain_queues().await.unwrap();
        tokio::time::timeout(Duration::from_secs(2), live.turn_ready.notified()).await.unwrap();
        tokio::time::timeout(Duration::from_secs(2), async {
            while messages.lock().await.len() < 3 {
                send_notify.notified().await;
            }
        })
        .await
        .unwrap();
        assert_eq!(messages.lock().await[2].plain_text(), "Late revert while idle");
        assert!(fixture.store.queue_list(Some(thread.id)).unwrap().is_empty());
    }

    #[tokio::test]
    async fn answer_questions_handles_pending_steer_delivered_and_reverted() {
        let fixture = Fixture::new();
        let thread = fixture.thread(ThreadStatus::Idle);
        let messages = Arc::new(Mutex::new(Vec::new()));
        let send_notify = Arc::new(tokio::sync::Notify::new());
        let live = fixture
            .active_session(
                &thread,
                TestSession {
                    messages: messages.clone(),
                    steer_pending: true,
                    send_notify: Some(send_notify.clone()),
                    ..Default::default()
                },
            )
            .await;
        tokio::time::timeout(Duration::from_secs(2), async {
            while messages.lock().await.is_empty() {
                send_notify.notified().await;
            }
        })
        .await
        .unwrap();

        // Case 1: pending answer settles as Delivered -> no MessageSteered, nothing queued.
        fixture
            .orchestrator
            .handle_driver_event(
                thread.id,
                &live,
                DriverEvent::AsyncQuestions(AsyncQuestionRequest {
                    id: "q-pending-deliv".into(),
                    questions: vec![AsyncQuestion { title: "Ship it?".into(), options: vec!["Yes".into(), "No".into()] }],
                }),
            )
            .await
            .unwrap();
        fixture
            .orchestrator
            .answer_questions(methods::ThreadsAnswerParams {
                thread_id: thread.id,
                request_id: "q-pending-deliv".into(),
                answers: vec!["Yes".into()],
            })
            .await
            .unwrap();
        let deliv_msg_id = fixture
            .store
            .events_for_thread(thread.id)
            .unwrap()
            .iter()
            .find_map(|e| match &e.payload {
                EventPayload::AsyncQuestionsAnswered { request_id, message_id, .. } if request_id == "q-pending-deliv" => Some(*message_id),
                _ => None,
            })
            .expect("expected AsyncQuestionsAnswered for q-pending-deliv");
        fixture
            .orchestrator
            .handle_driver_event(
                thread.id,
                &live,
                DriverEvent::SteerSettled { steer_id: deliv_msg_id.to_string(), outcome: koko_drivers::SteerOutcome::Delivered },
            )
            .await
            .unwrap();
        assert!(fixture.store.steering_receipt(deliv_msg_id).unwrap().is_none(), "answers must not emit MessageSteered");
        assert!(fixture.store.queue_list(Some(thread.id)).unwrap().is_empty());

        // Case 2: pending answer settles as RevertToFollowup -> queued and delivered on the next turn.
        fixture
            .orchestrator
            .handle_driver_event(
                thread.id,
                &live,
                DriverEvent::AsyncQuestions(AsyncQuestionRequest {
                    id: "q-pending-rev".into(),
                    questions: vec![AsyncQuestion { title: "Run lint?".into(), options: vec!["Always".into(), "Skip".into()] }],
                }),
            )
            .await
            .unwrap();
        fixture
            .orchestrator
            .answer_questions(methods::ThreadsAnswerParams {
                thread_id: thread.id,
                request_id: "q-pending-rev".into(),
                answers: vec!["Always".into()],
            })
            .await
            .unwrap();
        let rev_msg_id = fixture
            .store
            .events_for_thread(thread.id)
            .unwrap()
            .iter()
            .find_map(|e| match &e.payload {
                EventPayload::AsyncQuestionsAnswered { request_id, message_id, .. } if request_id == "q-pending-rev" => Some(*message_id),
                _ => None,
            })
            .expect("expected AsyncQuestionsAnswered for q-pending-rev");
        fixture
            .orchestrator
            .handle_driver_event(
                thread.id,
                &live,
                DriverEvent::SteerSettled { steer_id: rev_msg_id.to_string(), outcome: koko_drivers::SteerOutcome::RevertToFollowup },
            )
            .await
            .unwrap();
        let queue = fixture.store.queue_list(Some(thread.id)).unwrap();
        assert_eq!(queue.len(), 1);
        assert_eq!(queue[0].id, rev_msg_id);

        fixture.orchestrator.handle_driver_event(thread.id, &live, completed_response(StopReason::Completed)).await.unwrap();
        fixture.orchestrator.drain_queues().await.unwrap();
        tokio::time::timeout(Duration::from_secs(2), live.turn_ready.notified()).await.unwrap();
        tokio::time::timeout(Duration::from_secs(2), async {
            while messages.lock().await.len() < 4 {
                send_notify.notified().await;
            }
        })
        .await
        .unwrap();
        assert!(messages.lock().await[3].plain_text().contains("Answer: Always"));
        assert!(fixture.store.queue_list(Some(thread.id)).unwrap().is_empty());
    }

    #[tokio::test]
    async fn two_pending_steers_in_flight_settle_independently_out_of_order() {
        let fixture = Fixture::new();
        let thread = fixture.thread(ThreadStatus::Idle);
        let messages = Arc::new(Mutex::new(Vec::new()));
        let send_notify = Arc::new(tokio::sync::Notify::new());
        let live = fixture
            .active_session(
                &thread,
                TestSession {
                    messages: messages.clone(),
                    steer_pending: true,
                    send_notify: Some(send_notify.clone()),
                    ..Default::default()
                },
            )
            .await;
        tokio::time::timeout(Duration::from_secs(2), async {
            while messages.lock().await.is_empty() {
                send_notify.notified().await;
            }
        })
        .await
        .unwrap();

        let first =
            methods::QueuedMessage { id: Uuid::now_v7(), thread_id: thread.id, message: UserMessage::text("Steer one"), paused: false };
        let second =
            methods::QueuedMessage { id: Uuid::now_v7(), thread_id: thread.id, message: UserMessage::text("Steer two"), paused: false };
        assert!(!fixture.orchestrator.steer(first.clone()).await.unwrap().queued);
        assert!(!fixture.orchestrator.steer(second.clone()).await.unwrap().queued);

        // Settle the second steer first (reverted), then the first steer (delivered).
        fixture
            .orchestrator
            .handle_driver_event(
                thread.id,
                &live,
                DriverEvent::SteerSettled { steer_id: second.id.to_string(), outcome: koko_drivers::SteerOutcome::RevertToFollowup },
            )
            .await
            .unwrap();
        fixture
            .orchestrator
            .handle_driver_event(
                thread.id,
                &live,
                DriverEvent::SteerSettled { steer_id: first.id.to_string(), outcome: koko_drivers::SteerOutcome::Delivered },
            )
            .await
            .unwrap();

        assert!(fixture.store.steering_receipt(first.id).unwrap().is_some());
        assert!(fixture.store.steering_receipt(second.id).unwrap().is_none());
        let queue = fixture.store.queue_list(Some(thread.id)).unwrap();
        assert_eq!(queue.len(), 1);
        assert_eq!(queue[0].id, second.id);

        fixture.orchestrator.handle_driver_event(thread.id, &live, completed_response(StopReason::Completed)).await.unwrap();
        fixture.orchestrator.drain_queues().await.unwrap();
        tokio::time::timeout(Duration::from_secs(2), live.turn_ready.notified()).await.unwrap();
        tokio::time::timeout(Duration::from_secs(2), async {
            while messages.lock().await.len() < 4 {
                send_notify.notified().await;
            }
        })
        .await
        .unwrap();
        assert_eq!(messages.lock().await[3].plain_text(), "Steer two");
        assert!(fixture.store.queue_list(Some(thread.id)).unwrap().is_empty());
    }

    #[tokio::test]
    async fn queued_edits_keep_order_and_dispatch_the_latest_saved_prompt() {
        let fixture = Fixture::new();
        let thread = fixture.thread(ThreadStatus::Idle);
        let (live, _, messages) = fixture.park_recording(&thread, Instant::now()).await;
        let first =
            methods::QueuedMessage { id: Uuid::now_v7(), thread_id: thread.id, message: UserMessage::text("old prompt"), paused: false };
        let second = methods::QueuedMessage { id: Uuid::now_v7(), message: UserMessage::text("second"), ..first.clone() };
        fixture.orchestrator.enqueue(first.clone()).unwrap();
        fixture.orchestrator.enqueue(second.clone()).unwrap();
        let edited = methods::QueuedMessage { message: UserMessage::text("edited prompt"), ..first.clone() };
        fixture.orchestrator.update_queued(edited.clone()).unwrap();
        let queue = fixture.store.queue_list(Some(thread.id)).unwrap();
        assert_eq!(queue.iter().map(|item| item.id).collect::<Vec<_>>(), vec![first.id, second.id]);
        // Model a worker that selected the item immediately before it was edited.
        fixture.orchestrator.send_with_id(thread.id, first.id, first.message, true, false, None).await.unwrap();
        live.turn_ready.notified().await;
        tokio::time::timeout(Duration::from_secs(2), async {
            while messages.lock().await.is_empty() {
                tokio::time::sleep(Duration::from_millis(1)).await;
            }
        })
        .await
        .unwrap();
        assert_eq!(messages.lock().await[0].plain_text(), "edited prompt");
        assert!(fixture.store.events_for_thread(thread.id).unwrap().iter().any(|event| {
            matches!(&event.payload, EventPayload::TurnStarted { message, .. } if message.plain_text() == "edited prompt")
        }));
        assert!(fixture.orchestrator.update_queued(edited).is_err());
        assert_eq!(fixture.store.queue_list(Some(thread.id)).unwrap()[0].id, second.id);
    }

    #[tokio::test]
    async fn a_queued_edit_lock_holds_dispatch_until_the_last_holder_releases() {
        let fixture = Fixture::new();
        let thread = fixture.thread(ThreadStatus::Idle);
        let (live, _, messages) = fixture.park_recording(&thread, Instant::now()).await;
        let first = methods::QueuedMessage { id: Uuid::now_v7(), thread_id: thread.id, message: UserMessage::text("first"), paused: false };
        let second = methods::QueuedMessage { id: Uuid::now_v7(), message: UserMessage::text("second"), ..first.clone() };
        fixture.orchestrator.enqueue(first.clone()).unwrap();
        fixture.orchestrator.enqueue(second.clone()).unwrap();

        // The phone's confirmed lock holds the head, and everything behind it.
        let phone = Uuid::now_v7();
        let version = fixture.orchestrator.lock_queued_edit("device:phone", thread.id, first.id, phone).unwrap();
        assert!(fixture.orchestrator.drain_queues().await.unwrap(), "the locked head reports waiting");
        assert!(messages.lock().await.is_empty(), "nothing sends half-edited");
        assert_eq!(fixture.store.queue_list(Some(thread.id)).unwrap().len(), 2);

        // A stale unlock changes nothing: another device naming the phone's
        // session, the phone naming an older queue version, or the wrong thread.
        assert!(!fixture.orchestrator.unlock_queued_edit("device:tablet", thread.id, first.id, phone, &version));
        assert!(!fixture.orchestrator.unlock_queued_edit("device:phone", thread.id, first.id, phone, "older-version"));
        assert!(!fixture.orchestrator.unlock_queued_edit("device:phone", Uuid::now_v7(), first.id, phone, &version));
        assert!(fixture.orchestrator.queue_edit_held(thread.id, first.id));

        // Moving or merging under the edit refuses; the row stays editable
        // and removable, so a vanished editor never wedges the queue.
        assert!(fixture.orchestrator.move_queued(thread.id, second.id, first.id).is_err());
        assert!(fixture.orchestrator.merge_queued(thread.id, second.id, first.id).is_err());

        // A second holder keeps the hold after the phone's resent unlock
        // lands; only the last release frees dispatch.
        let tablet = Uuid::now_v7();
        assert_eq!(fixture.orchestrator.lock_queued_edit("device:tablet", thread.id, first.id, tablet).unwrap(), version);
        assert!(fixture.orchestrator.unlock_queued_edit("device:phone", thread.id, first.id, phone, &version));
        assert!(fixture.orchestrator.drain_queues().await.unwrap(), "one holder remains");
        assert!(messages.lock().await.is_empty());
        assert!(fixture.orchestrator.unlock_queued_edit("device:tablet", thread.id, first.id, tablet, &version));
        // The same unlock resent again is a harmless no-op.
        assert!(!fixture.orchestrator.unlock_queued_edit("device:tablet", thread.id, first.id, tablet, &version));

        // Both follow-ups now send once, in order.
        fixture.orchestrator.drain_queues().await.unwrap();
        live.turn_ready.notified().await;
        tokio::time::timeout(Duration::from_secs(2), async {
            while messages.lock().await.is_empty() {
                tokio::time::sleep(Duration::from_millis(1)).await;
            }
        })
        .await
        .unwrap();
        fixture.orchestrator.handle_driver_event(thread.id, &live, completed_response(StopReason::Completed)).await.unwrap();
        fixture.orchestrator.drain_queues().await.unwrap();
        live.turn_ready.notified().await;
        tokio::time::timeout(Duration::from_secs(2), async {
            while messages.lock().await.len() < 2 {
                tokio::time::sleep(Duration::from_millis(1)).await;
            }
        })
        .await
        .unwrap();
        assert_eq!(messages.lock().await.iter().map(|message| message.plain_text()).collect::<Vec<_>>(), vec!["first", "second"]);
        assert!(fixture.store.queue_list(Some(thread.id)).unwrap().is_empty());
    }

    #[tokio::test]
    async fn removing_a_locked_follow_up_clears_its_edit_lock() {
        let fixture = Fixture::new();
        let thread = fixture.thread(ThreadStatus::Running);
        let first = methods::QueuedMessage { id: Uuid::now_v7(), thread_id: thread.id, message: UserMessage::text("first"), paused: false };
        let second = methods::QueuedMessage { id: Uuid::now_v7(), message: UserMessage::text("second"), ..first.clone() };
        fixture.orchestrator.enqueue(first.clone()).unwrap();
        fixture.orchestrator.enqueue(second.clone()).unwrap();
        let session = Uuid::now_v7();
        let version = fixture.orchestrator.lock_queued_edit("device:phone", thread.id, first.id, session).unwrap();
        // Cancelling stays available under the lock and clears it, so the
        // next follow-up can proceed; the old receipt then matches nothing.
        fixture.orchestrator.remove_queued(thread.id, first.id).unwrap();
        assert!(!fixture.orchestrator.queue_edit_held(thread.id, first.id));
        assert!(!fixture.orchestrator.unlock_queued_edit("device:phone", thread.id, first.id, session, &version));
        assert_eq!(fixture.store.queue_list(Some(thread.id)).unwrap()[0].id, second.id);
    }

    #[tokio::test]
    async fn queue_move_reorders_and_drain_sends_the_new_head() {
        let fixture = Fixture::new();
        let thread = fixture.thread(ThreadStatus::Idle);
        let (live, _, messages) = fixture.park_recording(&thread, Instant::now()).await;
        let queued = |text: &str| methods::QueuedMessage {
            id: Uuid::now_v7(),
            thread_id: thread.id,
            message: UserMessage::text(text),
            paused: false,
        };
        let (first, second, third) = (queued("first"), queued("second"), queued("third"));
        for item in [&first, &second, &third] {
            fixture.orchestrator.enqueue(item.clone()).unwrap();
        }
        // Third crosses second, then first: two one-position moves.
        fixture.orchestrator.move_queued(thread.id, third.id, second.id).unwrap();
        fixture.orchestrator.move_queued(thread.id, third.id, first.id).unwrap();
        let queue = fixture.store.queue_list(Some(thread.id)).unwrap();
        assert_eq!(queue.iter().map(|item| item.id).collect::<Vec<_>>(), vec![third.id, first.id, second.id]);
        // A move sends nothing by itself.
        assert!(
            !fixture
                .store
                .events_for_thread(thread.id)
                .unwrap()
                .iter()
                .any(|event| matches!(event.payload, EventPayload::TurnStarted { .. }))
        );
        // The new head is what drains first.
        fixture.orchestrator.drain_queues().await.unwrap();
        live.turn_ready.notified().await;
        tokio::time::timeout(Duration::from_secs(2), async {
            while messages.lock().await.is_empty() {
                tokio::time::sleep(Duration::from_millis(1)).await;
            }
        })
        .await
        .unwrap();
        assert_eq!(messages.lock().await[0].plain_text(), "third");
        assert_eq!(
            fixture.store.queue_list(Some(thread.id)).unwrap().iter().map(|item| item.id).collect::<Vec<_>>(),
            vec![first.id, second.id]
        );
    }

    #[tokio::test]
    async fn queue_move_refuses_gone_stale_and_boundary_anchors() {
        use super::QueueMoveRefused;
        let fixture = Fixture::new();
        let thread = fixture.thread(ThreadStatus::Running);
        let queued = |text: &str| methods::QueuedMessage {
            id: Uuid::now_v7(),
            thread_id: thread.id,
            message: UserMessage::text(text),
            paused: false,
        };
        let (first, second, third) = (queued("first"), queued("second"), queued("third"));
        for item in [&first, &second, &third] {
            fixture.orchestrator.enqueue(item.clone()).unwrap();
        }
        let refused = |result: anyhow::Result<()>| result.unwrap_err().downcast::<QueueMoveRefused>().unwrap();
        let order = || fixture.store.queue_list(Some(thread.id)).unwrap().iter().map(|item| item.id).collect::<Vec<_>>();

        // A non-neighbor anchor is stale: the move would cross more than one row.
        assert_eq!(refused(fixture.orchestrator.move_queued(thread.id, first.id, third.id)), QueueMoveRefused::Stale);
        // Another client reorders first; this client's anchor is no longer adjacent.
        fixture.orchestrator.move_queued(thread.id, third.id, second.id).unwrap();
        assert_eq!(order(), vec![first.id, third.id, second.id]);
        assert_eq!(refused(fixture.orchestrator.move_queued(thread.id, second.id, first.id)), QueueMoveRefused::Stale);
        // A removed neighbor is gone, and so is a removed moved row.
        fixture.orchestrator.remove_queued(thread.id, third.id).unwrap();
        assert_eq!(refused(fixture.orchestrator.move_queued(thread.id, second.id, third.id)), QueueMoveRefused::Gone);
        assert_eq!(refused(fixture.orchestrator.move_queued(thread.id, third.id, second.id)), QueueMoveRefused::Gone);
        // Refusals never change the order.
        assert_eq!(order(), vec![first.id, second.id]);

        // The dispatch boundary: the claimed head cannot be crossed either way,
        // while moves below it proceed.
        let fourth = queued("fourth");
        fixture.orchestrator.enqueue(fourth.clone()).unwrap();
        assert_eq!(fixture.orchestrator.claim_queue_head(thread.id, first.id).unwrap(), Some(first.id));
        assert_eq!(refused(fixture.orchestrator.move_queued(thread.id, second.id, first.id)), QueueMoveRefused::Boundary);
        assert_eq!(refused(fixture.orchestrator.move_queued(thread.id, first.id, second.id)), QueueMoveRefused::Boundary);
        fixture.orchestrator.move_queued(thread.id, fourth.id, second.id).unwrap();
        assert_eq!(order(), vec![first.id, fourth.id, second.id]);
        // Once the dispatch settles, the head can move again.
        fixture.orchestrator.release_queue_claim(thread.id, first.id);
        fixture.orchestrator.move_queued(thread.id, fourth.id, first.id).unwrap();
        assert_eq!(order(), vec![fourth.id, first.id, second.id]);
    }

    #[tokio::test]
    async fn queue_merge_folds_adjacent_followups_keeping_order_and_attachments() {
        let fixture = Fixture::new();
        let thread = fixture.thread(ThreadStatus::Running);
        // Attachments queue only once their upload reached this machine.
        let assets = &fixture.orchestrator.inner.paths.assets;
        std::fs::create_dir_all(assets).unwrap();
        let attachment = |name: &str| {
            let id = Uuid::now_v7();
            std::fs::write(assets.join(id.to_string()), "png").unwrap();
            let info =
                methods::AssetInfo { id, name: name.into(), media_type: "image/png".into(), size: 3, created_at: chrono::Utc::now() };
            fixture.store.asset_insert(&info).unwrap();
            ContentPart::Attachment { asset_id: id, name: name.into(), media_type: "image/png".into(), size: 3, duration_ms: None }
        };
        let first = methods::QueuedMessage {
            id: Uuid::now_v7(),
            thread_id: thread.id,
            message: UserMessage { parts: vec![ContentPart::Text { text: "look at this".into() }, attachment("a.png")] },
            paused: false,
        };
        let second = methods::QueuedMessage {
            id: Uuid::now_v7(),
            thread_id: thread.id,
            message: UserMessage { parts: vec![attachment("b.png"), ContentPart::Text { text: "and this".into() }] },
            paused: false,
        };
        let third = methods::QueuedMessage { id: Uuid::now_v7(), thread_id: thread.id, message: UserMessage::text("third"), paused: false };
        for item in [&first, &second, &third] {
            fixture.orchestrator.enqueue(item.clone()).unwrap();
        }
        fixture.orchestrator.merge_queued(thread.id, second.id, first.id).unwrap();
        let queue = fixture.store.queue_list(Some(thread.id)).unwrap();
        // The merged row keeps the first position; the absorbed row is gone.
        assert_eq!(queue.iter().map(|item| item.id).collect::<Vec<_>>(), vec![first.id, third.id]);
        let names: Vec<String> = queue[0]
            .message
            .parts
            .iter()
            .map(|part| match part {
                ContentPart::Text { text } => format!("text:{text}"),
                ContentPart::Attachment { name, .. } => format!("file:{name}"),
                other => format!("other:{other:?}"),
            })
            .collect();
        // Parts stay in order: attachments keep their relative order and paragraph.
        assert_eq!(names, vec!["text:look at this", "file:a.png", "text:\n\n", "file:b.png", "text:and this"]);
        // The merged result stays editable in place.
        let edited = methods::QueuedMessage { message: UserMessage::text("both, edited"), ..queue[0].clone() };
        fixture.orchestrator.update_queued(edited).unwrap();
        assert_eq!(fixture.store.queue_list(Some(thread.id)).unwrap()[0].message.plain_text(), "both, edited");
    }

    #[tokio::test]
    async fn queue_merge_refuses_gone_stale_boundary_and_incompatible_rows() {
        use super::QueueMergeRefused;
        let fixture = Fixture::new();
        let thread = fixture.thread(ThreadStatus::Running);
        let queued = |text: &str| methods::QueuedMessage {
            id: Uuid::now_v7(),
            thread_id: thread.id,
            message: UserMessage::text(text),
            paused: false,
        };
        let (first, second, third) = (queued("first"), queued("second"), queued("third"));
        for item in [&first, &second, &third] {
            fixture.orchestrator.enqueue(item.clone()).unwrap();
        }
        let refused = |result: anyhow::Result<()>| result.unwrap_err().downcast::<QueueMergeRefused>().unwrap();
        let order = || fixture.store.queue_list(Some(thread.id)).unwrap().iter().map(|item| item.id).collect::<Vec<_>>();

        // Adjacent only, in this order: skipping a row, or folding backwards, is stale.
        assert_eq!(refused(fixture.orchestrator.merge_queued(thread.id, third.id, first.id)), QueueMergeRefused::Stale);
        assert_eq!(refused(fixture.orchestrator.merge_queued(thread.id, first.id, second.id)), QueueMergeRefused::Stale);
        assert_eq!(refused(fixture.orchestrator.merge_queued(thread.id, second.id, second.id)), QueueMergeRefused::Stale);
        // A removed row is gone, on either side.
        fixture.orchestrator.remove_queued(thread.id, third.id).unwrap();
        assert_eq!(refused(fixture.orchestrator.merge_queued(thread.id, third.id, second.id)), QueueMergeRefused::Gone);
        assert_eq!(refused(fixture.orchestrator.merge_queued(thread.id, second.id, third.id)), QueueMergeRefused::Gone);
        assert_eq!(order(), vec![first.id, second.id]);

        // Different dispatch settings refuse: the second row was queued for
        // another permission mode than the first.
        fixture
            .store
            .meta_set(&format!("queue_permission:{}", second.id), &serde_json::to_string(&PermissionMode::FullAccess).unwrap())
            .unwrap();
        assert_eq!(refused(fixture.orchestrator.merge_queued(thread.id, second.id, first.id)), QueueMergeRefused::Incompatible);
        fixture
            .store
            .meta_set(
                &format!("queue_permission:{}", second.id),
                &fixture.store.meta_get(&format!("queue_permission:{}", first.id)).unwrap().unwrap(),
            )
            .unwrap();

        // A relayed source refuses on either side.
        let relayed = methods::QueuedMessage {
            id: Uuid::now_v7(),
            thread_id: thread.id,
            message: UserMessage {
                parts: vec![ContentPart::ThreadMessage {
                    message_id: Uuid::now_v7(),
                    from_thread_id: None,
                    from_title: "Koko".into(),
                    purpose: ThreadMessagePurpose::Message,
                    reply_to: None,
                    body: "relayed".into(),
                }],
            },
            paused: false,
        };
        fixture.orchestrator.enqueue(relayed.clone()).unwrap();
        assert_eq!(refused(fixture.orchestrator.merge_queued(thread.id, relayed.id, second.id)), QueueMergeRefused::Incompatible);
        fixture.orchestrator.remove_queued(thread.id, relayed.id).unwrap();

        // The dispatch boundary: neither side of a merge may be the claimed
        // head already sending, while merges below it proceed.
        let fourth = queued("fourth");
        fixture.orchestrator.enqueue(fourth.clone()).unwrap();
        assert_eq!(fixture.orchestrator.claim_queue_head(thread.id, first.id).unwrap(), Some(first.id));
        assert_eq!(refused(fixture.orchestrator.merge_queued(thread.id, second.id, first.id)), QueueMergeRefused::Boundary);
        fixture.orchestrator.merge_queued(thread.id, fourth.id, second.id).unwrap();
        assert_eq!(order(), vec![first.id, second.id]);
        fixture.orchestrator.release_queue_claim(thread.id, first.id);
        fixture.orchestrator.merge_queued(thread.id, second.id, first.id).unwrap();
        assert_eq!(order(), vec![first.id]);
        assert_eq!(fixture.store.queue_list(Some(thread.id)).unwrap()[0].message.plain_text(), "first\n\nsecond\n\nfourth");
    }

    #[tokio::test]
    async fn a_direct_send_queues_behind_a_claimed_head_still_connecting() {
        // Delayed server updates across the turn boundary: the head is
        // claimed and its turn is connecting, but the thread still reads
        // idle. A follow-up sent now must stay in the queue, in order,
        // never start ahead of the message already waiting.
        let fixture = Fixture::new();
        let thread = fixture.thread(ThreadStatus::Idle);
        let waiting =
            methods::QueuedMessage { id: Uuid::now_v7(), thread_id: thread.id, message: UserMessage::text("waiting"), paused: false };
        fixture.orchestrator.enqueue(waiting.clone()).unwrap();
        assert_eq!(fixture.orchestrator.claim_queue_head(thread.id, waiting.id).unwrap(), Some(waiting.id));
        let receipt = fixture
            .orchestrator
            .send_client_message(methods::ThreadsSendParams {
                thread_id: thread.id,
                message: UserMessage::text("follow-up"),
                message_id: Some(Uuid::now_v7()),
                interaction_mode: None,
                pal_mentions: Vec::new(),
                reply_to_consultation_id: None,
            })
            .await
            .unwrap();
        assert!(receipt.queued, "the follow-up queues behind the connecting head");
        let queue = fixture.store.queue_list(Some(thread.id)).unwrap();
        assert_eq!(queue.iter().map(|item| item.message.plain_text()).collect::<Vec<_>>(), vec!["waiting", "follow-up"]);
        assert!(
            !fixture
                .store
                .events_for_thread(thread.id)
                .unwrap()
                .iter()
                .any(|event| matches!(event.payload, EventPayload::TurnStarted { .. })),
            "no turn started ahead of the waiting message"
        );
        fixture.orchestrator.release_queue_claim(thread.id, waiting.id);
    }

    #[tokio::test]
    async fn notes_are_per_thread_and_conflicting_saves_preserve_the_saved_text() {
        let fixture = Fixture::new();
        let a = fixture.thread(ThreadStatus::Running);
        let b = fixture.thread(ThreadStatus::Idle);
        let params =
            methods::ThreadNotesSetParams { thread_id: a.id, text: "Remember to test mobile\n☑ Notes".into(), expected_revision: 0 };
        let saved = fixture.orchestrator.set_notes(params.clone()).unwrap();
        assert_eq!(saved.revision, 1);
        assert_eq!(fixture.orchestrator.set_notes(params.clone()).unwrap(), saved, "retry is idempotent");
        assert!(fixture.orchestrator.set_notes(methods::ThreadNotesSetParams { text: "stale edit".into(), ..params }).is_err());
        assert_eq!(fixture.store.thread_notes(a.id).unwrap(), saved);
        assert_eq!(fixture.store.thread_notes(b.id).unwrap(), methods::ThreadNotes::default());
        let events = fixture.store.events_for_thread(a.id).unwrap();
        assert!(events.is_empty(), "notes are stored in the notes table, not as thread events");
        assert!(koko_store::project_transcript(&events).is_empty(), "notes are not prompts");
        let cleared = fixture
            .orchestrator
            .set_notes(methods::ThreadNotesSetParams { thread_id: a.id, text: String::new(), expected_revision: 1 })
            .unwrap();
        assert_eq!(cleared.text, "");
        assert_eq!(cleared.revision, 2);
        assert!(
            fixture
                .orchestrator
                .set_notes(methods::ThreadNotesSetParams { thread_id: a.id, text: "x".repeat(512 * 1024 + 1), expected_revision: 2 })
                .is_err()
        );
    }

    #[tokio::test]
    async fn legacy_notepad_shims_the_thread_note_and_clearing_a_missing_note_saves_nothing() {
        let fixture = Fixture::new();
        let thread = fixture.thread(ThreadStatus::Idle);
        let cleared = fixture
            .orchestrator
            .set_notes(methods::ThreadNotesSetParams { thread_id: thread.id, text: String::new(), expected_revision: 0 })
            .unwrap();
        assert_eq!(cleared, methods::ThreadNotes::default());
        assert!(fixture.store.note_for_thread(thread.id).unwrap().is_none());

        let saved = fixture
            .orchestrator
            .set_notes(methods::ThreadNotesSetParams { thread_id: thread.id, text: "legacy text".into(), expected_revision: 0 })
            .unwrap();
        let note = fixture.store.note_for_thread(thread.id).unwrap().unwrap();
        assert_eq!(
            (note.body.as_str(), note.summary.revision, note.summary.scope),
            ("legacy text", saved.revision, methods::NoteScope::Thread)
        );
        assert_eq!(note.summary.title, thread.title);
        assert!(
            fixture
                .orchestrator
                .set_notes(methods::ThreadNotesSetParams { thread_id: Uuid::now_v7(), text: "x".into(), expected_revision: 0 })
                .is_err()
        );
    }

    #[tokio::test]
    async fn note_changes_are_published_and_unchanged_saves_stay_quiet() {
        let fixture = Fixture::new();
        let mut changes = fixture.orchestrator.subscribe_notes();
        let note = fixture
            .orchestrator
            .note_create(methods::NotesCreateParams {
                scope: methods::NoteScope::Project,
                project_id: Some(fixture.project.id),
                title: Some("Plan".into()),
                body: Some("- [ ] ship".into()),
                project_role: None,
                category: None,
            })
            .unwrap();
        assert_eq!(changes.try_recv().unwrap().note.unwrap().id, note.summary.id);

        let update = |body: &str, expected_revision| methods::NotesUpdateParams {
            id: Some(note.summary.id),
            thread_id: None,
            expected_revision,
            title: None,
            body: Some(body.into()),
            category: None,
            clear_category: false,
        };
        fixture.orchestrator.note_update(update("- [ ] ship", 1)).unwrap();
        assert!(changes.try_recv().is_err(), "nothing changed, nothing published");
        let edited = fixture.orchestrator.note_update(update("- [x] ship", 1)).unwrap();
        assert_eq!(changes.try_recv().unwrap().note.unwrap().checklist, methods::NoteChecklist { done: 1, total: 1 });
        assert!(fixture.orchestrator.note_update(update("stale", 1)).is_err());
        assert!(changes.try_recv().is_err(), "a rejected save is not published");

        let both = methods::NotesUpdateParams { thread_id: Some(Uuid::now_v7()), ..update("x", edited.summary.revision) };
        assert!(fixture.orchestrator.note_update(both).is_err(), "exactly one of id and thread_id");
        fixture.orchestrator.note_delete(note.summary.id).unwrap();
        assert!(changes.try_recv().unwrap().note.unwrap().deleted_at.is_some());
        fixture.orchestrator.note_purge(note.summary.id).unwrap();
        assert_eq!(changes.try_recv().unwrap().purged_id, Some(note.summary.id));
    }

    #[tokio::test]
    async fn removing_a_project_moves_its_notes_to_recently_deleted_and_publishes_them() {
        let fixture = Fixture::new();
        let thread = fixture.thread(ThreadStatus::Idle);
        let page = fixture
            .orchestrator
            .note_create(methods::NotesCreateParams {
                scope: methods::NoteScope::Project,
                project_id: Some(fixture.project.id),
                title: Some("Plan".into()),
                body: None,
                project_role: None,
                category: None,
            })
            .unwrap();
        fixture
            .orchestrator
            .set_notes(methods::ThreadNotesSetParams { thread_id: thread.id, text: "thread note".into(), expected_revision: 0 })
            .unwrap();
        let mut changes = fixture.orchestrator.subscribe_notes();
        fixture.orchestrator.remove_project(fixture.project.id).unwrap();
        let mut deleted = [changes.try_recv().unwrap().note.unwrap(), changes.try_recv().unwrap().note.unwrap()];
        deleted.sort_by_key(|note| note.scope as u8);
        assert!(deleted.iter().all(|note| note.deleted_at.is_some()));
        assert_eq!(deleted[0].origin.as_deref(), Some("fixture"));
        assert_eq!(deleted[1].origin.as_deref(), Some(format!("fixture › {}", thread.title).as_str()));
        assert!(fixture.store.project_get(fixture.project.id).unwrap().is_none());
        assert!(fixture.store.note_get(page.summary.id).unwrap().is_some(), "the note outlives its project");
        assert!(fixture.orchestrator.remove_project(FREE_CHAT_PROJECT_ID).is_err());
    }

    #[tokio::test]
    async fn user_startup_wins_over_a_late_continuation_without_orphaning_output() {
        let fixture = Fixture::new();
        let thread = fixture.thread(ThreadStatus::Idle);
        let (live, _) = fixture.park(&thread, Instant::now()).await;
        let (first, _) = fixture.orchestrator.send(thread.id, UserMessage::text("first")).await.unwrap();
        live.turn_ready.notified().await;
        fixture.orchestrator.handle_driver_event(thread.id, &live, completed_response(StopReason::Completed)).await.unwrap();
        assert_eq!(live.continuation.lock().await.as_ref().unwrap().id, first);

        // Hold only session lookup: accepting user input is synchronous, but
        // start_turn cannot yet install the newly reserved turn.
        let sessions = fixture.orchestrator.inner.sessions.lock().await;
        let (second, _) = fixture.orchestrator.send(thread.id, UserMessage::text("second")).await.unwrap();
        let orchestrator = fixture.orchestrator.clone();
        let response_live = live.clone();
        let response = tokio::spawn(async move {
            orchestrator
                .handle_driver_event(
                    thread.id,
                    &response_live,
                    DriverEvent::TextDelta {
                        message_id: "late-response".into(),
                        origin: EventOrigin::Root,
                        delta: "Reading results".into(),
                    },
                )
                .await
        });
        tokio::time::sleep(Duration::from_millis(10)).await;
        assert!(!response.is_finished());
        drop(sessions);
        tokio::time::timeout(Duration::from_secs(2), response).await.unwrap().unwrap().unwrap();
        let events = fixture.store.events_for_thread(thread.id).unwrap();
        assert!(!events.iter().any(|event| matches!(event.payload, EventPayload::TurnResumed)));
        assert!(
            events.iter().any(|event| event.turn_id == Some(second) && matches!(event.payload, EventPayload::AssistantTextDelta { .. }))
        );
        assert_eq!(live.turn.lock().await.as_ref().unwrap().id, second);

        // A native automatic result before the queued user is consumed only
        // closes the root message boundary; it does not finish the user turn.
        fixture.orchestrator.handle_driver_event(thread.id, &live, DriverEvent::ResponseBoundary).await.unwrap();
        assert_eq!(live.turn.lock().await.as_ref().unwrap().id, second);
        assert!(live.turn.lock().await.as_ref().unwrap().active_messages.is_empty());
        fixture.orchestrator.handle_driver_event(thread.id, &live, completed_response(StopReason::Completed)).await.unwrap();
        assert_eq!(live.continuation.lock().await.as_ref().unwrap().id, second);
        fixture.orchestrator.shutdown().await;
    }

    #[tokio::test]
    async fn repeated_continuations_settle_and_interrupt_without_phantom_restarts() {
        let fixture = Fixture::new();
        let thread = fixture.thread(ThreadStatus::Idle);
        let (live, _) = fixture.park(&thread, Instant::now()).await;
        let (turn_id, _) = fixture.orchestrator.send(thread.id, UserMessage::text("monitor")).await.unwrap();
        live.turn_ready.notified().await;
        fixture.orchestrator.handle_driver_event(thread.id, &live, completed_response(StopReason::Completed)).await.unwrap();
        for _ in 0..2 {
            fixture.orchestrator.handle_driver_event(thread.id, &live, DriverEvent::ResponseStarted).await.unwrap();
            assert_eq!(live.turn.lock().await.as_ref().unwrap().id, turn_id);
            fixture.orchestrator.handle_driver_event(thread.id, &live, completed_response(StopReason::Completed)).await.unwrap();
        }
        fixture.orchestrator.handle_driver_event(thread.id, &live, DriverEvent::ResponseStarted).await.unwrap();
        fixture.orchestrator.handle_driver_event(thread.id, &live, completed_response(StopReason::Interrupted)).await.unwrap();
        assert!(live.turn.lock().await.is_none());
        assert!(live.continuation.lock().await.is_none());
        fixture.orchestrator.handle_driver_event(thread.id, &live, DriverEvent::ResponseStarted).await.unwrap();
        assert!(live.turn.lock().await.is_none());
        let entries = koko_store::project_transcript(&fixture.store.events_for_thread(thread.id).unwrap());
        assert_eq!(entries.iter().filter(|entry| matches!(entry, TranscriptEntry::TurnSummary { .. })).count(), 1);
        assert!(entries.iter().any(|entry| matches!(entry, TranscriptEntry::TurnSummary { stop_reason: StopReason::Interrupted, .. })));
        fixture.orchestrator.shutdown().await;
    }

    fn policy(session_idle_minutes: u32, max_idle_sessions: u32) -> BackgroundSettings {
        BackgroundSettings { session_idle_minutes, max_idle_sessions, ..BackgroundSettings::default() }
    }

    const MINUTE: Duration = Duration::from_secs(60);

    #[tokio::test]
    async fn every_provider_turn_receives_only_the_original_user_message() {
        let fixture = Fixture::new();
        let thread = fixture.thread(ThreadStatus::Idle);
        let (live, _, captured) = fixture.park_recording(&thread, Instant::now()).await;
        let messages = [
            UserMessage::text("hi"),
            UserMessage::text("hi 3"),
            UserMessage {
                parts: vec![
                    ContentPart::Text { text: "Review this screenshot".into() },
                    ContentPart::Image {
                        media_type: "image/png".into(),
                        data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGNgAAIAAAUAAXpeqz8AAAAASUVORK5CYII=".into(),
                    },
                ],
            },
        ];
        for (index, message) in messages.iter().enumerate() {
            fixture.orchestrator.send(thread.id, message.clone()).await.unwrap();
            let delivered = tokio::time::timeout(Duration::from_secs(3), async {
                loop {
                    if let Some(message) = captured.lock().await.get(index).cloned() {
                        break message;
                    }
                    tokio::time::sleep(Duration::from_millis(5)).await;
                }
            })
            .await
            .unwrap();
            assert_eq!(serde_json::to_value(delivered).unwrap(), serde_json::to_value(message).unwrap());
            fixture.orchestrator.handle_driver_event(thread.id, &live, completed_response(StopReason::Completed)).await.unwrap();
        }
        let events = fixture.store.events_for_thread(thread.id).unwrap();
        let stored: Vec<_> = events
            .iter()
            .filter_map(|event| match &event.payload {
                EventPayload::TurnStarted { message, .. } => Some(message),
                _ => None,
            })
            .collect();
        assert_eq!(serde_json::to_value(stored).unwrap(), serde_json::to_value(messages).unwrap());
        fixture.orchestrator.shutdown().await;
    }

    #[tokio::test]
    async fn async_answers_are_explicit_durable_and_do_not_replace_the_active_turn() {
        let fixture = Fixture::new();
        let thread = fixture.thread(ThreadStatus::Running);
        let (live, _) = fixture.park(&thread, Instant::now()).await;
        let turn_id = Uuid::now_v7();
        *live.turn.lock().await = Some(ActiveTurn {
            response_id: Uuid::now_v7(),
            id: turn_id,
            started: Instant::now(),
            startup_started: Instant::now(),
            provider: ProviderKind::Codex,
            session_reused: false,
            first_event_observed: false,
            messages: HashMap::new(),
            active_messages: HashMap::new(),
            terminal_message_id: None,
            completed: false,
            pending_completion: None,
            internal: None,
            rotation_seed: None,
            login_recovery: None,
            login_recovery_attempted: false,
            network_edge_attempts: 0,
            tool_loop: Default::default(),
            progress_watch: Default::default(),
        });
        fixture
            .orchestrator
            .emit(
                thread.id,
                Some(turn_id),
                EventPayload::TurnStarted {
                    message_id: Uuid::now_v7(),
                    message: UserMessage::text("original prompt"),
                    interaction_mode: Default::default(),
                },
            )
            .unwrap();
        let request = AsyncQuestionRequest {
            id: "question".into(),
            questions: vec![AsyncQuestion { title: "Window?".into(), options: vec!["Yes".into(), "No".into()] }],
        };
        fixture.orchestrator.handle_driver_event(thread.id, &live, DriverEvent::AsyncQuestions(request.clone())).await.unwrap();
        fixture.orchestrator.handle_driver_event(thread.id, &live, DriverEvent::AsyncQuestions(request)).await.unwrap();
        assert_eq!(fixture.store.thread_get(thread.id).unwrap().unwrap().status, ThreadStatus::Running);
        assert!(fixture.store.approvals_pending(Some(thread.id)).unwrap().is_empty());
        let mut params = methods::ThreadsAnswerParams { thread_id: thread.id, request_id: "question".into(), answers: vec![] };
        assert!(fixture.orchestrator.answer_questions(params.clone()).await.unwrap_err().to_string().contains("each question"));
        assert_eq!(koko_store::project_pending_questions(&fixture.store.events_for_thread(thread.id).unwrap()).len(), 1);
        params.answers = vec!["No, keep this window".into()];
        fixture.orchestrator.answer_questions(params.clone()).await.unwrap();
        fixture.orchestrator.answer_questions(params.clone()).await.unwrap();
        params.answers = vec!["Yes".into()];
        assert!(fixture.orchestrator.answer_questions(params).await.unwrap_err().to_string().contains("already been answered"));
        let events = fixture.store.events_for_thread(thread.id).unwrap();
        assert_eq!(events.iter().filter(|e| matches!(e.payload, EventPayload::AsyncQuestionsAnswered { .. })).count(), 1);
        assert_eq!(events.iter().filter(|e| matches!(e.payload, EventPayload::TurnStarted { .. })).count(), 1);
        assert!(koko_store::project_pending_questions(&events).is_empty());
        assert_eq!(live.turn.lock().await.as_ref().unwrap().id, turn_id);
        assert_eq!(koko_store::project_transcript(&events).iter().filter(|entry| matches!(entry, TranscriptEntry::User { .. })).count(), 2);
    }

    #[tokio::test]
    async fn async_answer_during_startup_stays_pending_and_does_not_start_another_turn() {
        let fixture = Fixture::new();
        let thread = fixture.thread(ThreadStatus::Running);
        let (live, _) = fixture.park(&thread, Instant::now()).await;
        fixture
            .orchestrator
            .handle_driver_event(
                thread.id,
                &live,
                DriverEvent::AsyncQuestions(AsyncQuestionRequest {
                    id: "question".into(),
                    questions: vec![AsyncQuestion { title: "Continue?".into(), options: vec![] }],
                }),
            )
            .await
            .unwrap();
        let result = fixture
            .orchestrator
            .answer_questions(methods::ThreadsAnswerParams {
                thread_id: thread.id,
                request_id: "question".into(),
                answers: vec!["Yes".into()],
            })
            .await;
        assert!(result.unwrap_err().to_string().contains("Submit your answer again"));
        let events = fixture.store.events_for_thread(thread.id).unwrap();
        assert_eq!(koko_store::project_pending_questions(&events).len(), 1);
        assert!(
            !events
                .iter()
                .any(|event| matches!(event.payload, EventPayload::AsyncQuestionsAnswered { .. } | EventPayload::TurnStarted { .. }))
        );
    }

    #[tokio::test]
    async fn async_question_survives_completion_and_idle_answer_starts_one_turn() {
        let fixture = Fixture::new();
        let thread = fixture.thread(ThreadStatus::Idle);
        let (live, _) = fixture.park(&thread, Instant::now()).await;
        let request = AsyncQuestionRequest {
            id: "question".into(),
            questions: vec![AsyncQuestion { title: "Constraints?".into(), options: vec![] }],
        };
        fixture.orchestrator.handle_driver_event(thread.id, &live, DriverEvent::AsyncQuestions(request)).await.unwrap();
        let params =
            methods::ThreadsAnswerParams { thread_id: thread.id, request_id: "question".into(), answers: vec!["Use scratch data".into()] };
        fixture.orchestrator.answer_questions(params.clone()).await.unwrap();
        fixture.orchestrator.answer_questions(params).await.unwrap();
        let events = fixture.store.events_for_thread(thread.id).unwrap();
        assert!(koko_store::project_pending_questions(&events).is_empty());
        assert_eq!(events.iter().filter(|e| matches!(e.payload, EventPayload::TurnStarted { .. })).count(), 1);
        assert_eq!(koko_store::project_transcript(&events).iter().filter(|entry| matches!(entry, TranscriptEntry::User { .. })).count(), 1);
    }

    #[tokio::test]
    async fn compaction_rejects_busy_unsupported_and_empty_conversations_without_writing_a_turn() {
        let fixture = Fixture::new();
        let mut thread = fixture.thread(ThreadStatus::Running);
        assert!(fixture.orchestrator.send(thread.id, UserMessage::text("/compact")).await.unwrap_err().to_string().contains("busy"));
        // A Grok thread that is already working (or already compacting) is busy.
        thread.provider = ProviderInstance::default_for(ProviderKind::GrokBuild);
        thread.permission_mode = PermissionMode::FullAccess;
        fixture.store.thread_upsert(&thread).unwrap();
        assert!(fixture.orchestrator.send(thread.id, UserMessage::text("/compact")).await.unwrap_err().to_string().contains("busy"));
        thread.status = ThreadStatus::Idle;
        thread.provider = ProviderInstance::default_for(ProviderKind::Acp);
        fixture.store.thread_upsert(&thread).unwrap();
        assert!(
            fixture.orchestrator.send(thread.id, UserMessage::text("/compact")).await.unwrap_err().to_string().contains("does not expose")
        );
        // An ACP agent that advertises a compact command passes the gate, and
        // withdrawing it mid-session closes the gate again without a turn.
        let commands = |names: &[&str]| {
            names.iter().map(|name| ProviderCommand { name: (*name).into(), description: String::new(), ..Default::default() }).collect()
        };
        fixture
            .orchestrator
            .emit(thread.id, None, EventPayload::ProviderCommandsUpdated { commands: commands(&["review", "compact"]) })
            .unwrap();
        assert!(fixture.orchestrator.send(thread.id, UserMessage::text("/compact")).await.is_ok());
        thread.id = Uuid::now_v7();
        fixture.store.thread_upsert(&thread).unwrap();
        fixture.orchestrator.emit(thread.id, None, EventPayload::ProviderCommandsUpdated { commands: commands(&["compact"]) }).unwrap();
        fixture.orchestrator.emit(thread.id, None, EventPayload::ProviderCommandsUpdated { commands: commands(&["review"]) }).unwrap();
        assert!(
            fixture.orchestrator.send(thread.id, UserMessage::text("/compact")).await.unwrap_err().to_string().contains("does not expose")
        );
        assert!(
            !fixture
                .store
                .events_for_thread(thread.id)
                .unwrap()
                .iter()
                .any(|event| matches!(event.payload, EventPayload::TurnStarted { .. }))
        );
        // An idle Grok thread passes the gate and starts the compaction turn.
        thread.id = Uuid::now_v7();
        thread.provider = ProviderInstance::default_for(ProviderKind::GrokBuild);
        fixture.store.thread_upsert(&thread).unwrap();
        assert!(fixture.orchestrator.send(thread.id, UserMessage::text("/compact")).await.is_ok());
        thread.id = Uuid::now_v7();
        thread.provider = ProviderInstance::default_for(ProviderKind::Codex);
        thread.provider_session_id = None;
        fixture.store.thread_upsert(&thread).unwrap();
        assert!(
            fixture.orchestrator.send(thread.id, UserMessage::text("/compact")).await.unwrap_err().to_string().contains("Send a message")
        );
        assert!(fixture.store.events_for_thread(thread.id).unwrap().is_empty());
    }

    #[tokio::test]
    async fn persisted_active_task_without_a_live_session_blocks_manual_compaction() {
        let fixture = Fixture::new();
        let thread = fixture.thread(ThreadStatus::Idle);
        assert!(!fixture.has_session(&thread).await);
        let now = chrono::Utc::now();
        fixture
            .orchestrator
            .emit(
                thread.id,
                None,
                EventPayload::RuntimeTaskStarted {
                    task: RuntimeTask {
                        id: "persisted-agent".into(),
                        thread_id: thread.id,
                        origin_turn_id: Uuid::now_v7(),
                        started_seq: 0,
                        updated_seq: 0,
                        kind: RuntimeTaskKind::Agent,
                        status: RuntimeTaskStatus::Running,
                        title: "Persisted agent".into(),
                        detail: None,
                        provider_type: None,
                        parent_id: None,
                        tool_call_id: None,
                        provider_thread_id: None,
                        model: None,
                        effort: None,
                        backgrounded: true,
                        last_tool_name: None,
                        usage: None,
                        stats: RuntimeTaskStats::default(),
                        capabilities: RuntimeTaskCapabilities::default(),
                        started_at: now,
                        updated_at: now,
                        completed_at: None,
                    },
                },
            )
            .unwrap();
        let error = fixture.orchestrator.send(thread.id, UserMessage::text("/compact")).await.unwrap_err();
        assert!(error.to_string().contains("Wait for agents and background tasks"), "{error}");
    }

    #[tokio::test]
    async fn manual_release_preserves_history_and_refuses_active_sessions() {
        let fixture = Fixture::new();
        let mut thread = fixture.thread(ThreadStatus::Running);
        let (_, closes) = fixture.park(&thread, Instant::now()).await;
        assert!(fixture.orchestrator.release_session(thread.id).await.is_err());
        assert_eq!(closes.load(Ordering::SeqCst), 0);
        thread.status = ThreadStatus::Idle;
        fixture.store.thread_upsert(&thread).unwrap();
        fixture.orchestrator.release_session(thread.id).await.unwrap();
        assert_eq!(closes.load(Ordering::SeqCst), 1);
        assert_eq!(fixture.store.thread_get(thread.id).unwrap().unwrap().provider_session_id, thread.provider_session_id);
        assert!(!fixture.has_session(&thread).await);
        assert!(fixture.orchestrator.release_session(thread.id).await.unwrap_err().to_string().contains("no live agent"));
    }

    #[tokio::test]
    async fn resume_waits_for_the_previous_writer_to_close() {
        let fixture = Fixture::new();
        let thread = fixture.thread(ThreadStatus::Idle);
        let (done, _waiting) = fixture.orchestrator.begin_release(thread.id);
        let orchestrator = fixture.orchestrator.clone();
        let resume = tokio::spawn(async move { orchestrator.ensure_session(&thread).await });
        tokio::time::sleep(Duration::from_millis(30)).await;
        assert!(!resume.is_finished(), "must not attempt a second writer during release");
        drop(done);
        let result = tokio::time::timeout(Duration::from_secs(1), resume).await.unwrap().unwrap();
        // This fixture has no drivers: getting this error proves spawn only ran
        // after the old writer's close barrier completed.
        assert!(result.is_err());
    }

    #[tokio::test]
    async fn overlapping_releases_each_hold_the_next_spawn() {
        let fixture = Fixture::new();
        let thread = fixture.thread(ThreadStatus::Idle);
        // Two closes overlap for one thread: finishing the first must not
        // clear the second's barrier, or a waiting send spawns a second
        // writer while that process is still closing.
        let (first_done, first_waiting) = fixture.orchestrator.begin_release(thread.id);
        let (second_done, second_waiting) = fixture.orchestrator.begin_release(thread.id);
        let orchestrator = fixture.orchestrator.clone();
        let waiting_thread = thread.clone();
        let resume = tokio::spawn(async move { orchestrator.ensure_session(&waiting_thread).await });
        fixture.orchestrator.finish_release(thread.id, &first_waiting);
        drop(first_done);
        tokio::time::sleep(Duration::from_millis(30)).await;
        assert!(!resume.is_finished(), "the second release still holds the spawn");
        fixture.orchestrator.finish_release(thread.id, &second_waiting);
        drop(second_done);
        let result = tokio::time::timeout(Duration::from_secs(1), resume).await.unwrap().unwrap();
        assert!(result.is_err(), "no drivers in this fixture: the spawn ran once both barriers cleared");
        assert!(fixture.orchestrator.releasing().is_empty());
    }

    #[tokio::test]
    async fn a_permission_respawn_never_evicts_a_replacement_session() {
        let fixture = Fixture::new();
        let thread = fixture.thread(ThreadStatus::Idle);
        let (stale, stale_closes) = fixture.park(&thread, Instant::now()).await;
        let (replacement, _) = fixture.park(&thread, Instant::now()).await;
        // The session this respawn meant to close is no longer the thread's
        // session: it must refuse instead of removing (and orphaning) the
        // replacement, then spawning a second writer beside it.
        let error = fixture.orchestrator.respawn_with_permission(&stale, &thread).await.unwrap_err();
        assert!(error.to_string().contains("changed while"), "{error}");
        assert_eq!(stale_closes.load(Ordering::SeqCst), 0, "the stale session was not closed by the refused respawn");
        let current = fixture.orchestrator.inner.sessions.lock().await.get(&thread.id).cloned().unwrap();
        assert!(Arc::ptr_eq(&current, &replacement), "the replacement stays installed");
        assert!(fixture.orchestrator.releasing().is_empty(), "no barrier is left behind");
    }

    #[test]
    fn spawn_backoff_grows_and_caps() {
        assert_eq!(super::spawn_backoff(0), Duration::from_millis(200));
        assert_eq!(super::spawn_backoff(1), Duration::from_millis(800));
        assert_eq!(super::spawn_backoff(2), Duration::from_millis(2_000));
        assert_eq!(super::spawn_backoff(9), Duration::from_millis(2_000));
    }

    #[test]
    fn only_transient_start_failures_retry() {
        use koko_drivers::DriverError;
        assert!(DriverError::ProcessExited("died".into()).is_transient_start());
        assert!(DriverError::Protocol("handshake".into()).is_transient_start());
        assert!(!DriverError::BinaryNotFound("agent".into()).is_transient_start());
        assert!(!DriverError::Unsupported("nope".into()).is_transient_start());
        assert!(!DriverError::Io(std::io::Error::from(std::io::ErrorKind::NotFound)).is_transient_start());
        assert!(DriverError::Io(std::io::Error::from(std::io::ErrorKind::ConnectionReset)).is_transient_start());
    }

    #[tokio::test]
    async fn a_release_that_never_finishes_fails_the_waiting_send_with_a_reason() {
        let (_done, waiting) = tokio::sync::watch::channel(());
        let error = Orchestrator::wait_for_release(vec![waiting], Duration::from_millis(20)).await.unwrap_err();
        assert!(error.to_string().contains("still closing"), "{error}");
        let (done, waiting) = tokio::sync::watch::channel(());
        drop(done);
        Orchestrator::wait_for_release(vec![waiting], Duration::from_secs(1)).await.unwrap();
    }

    #[tokio::test]
    async fn a_hanging_pre_delivery_close_holds_the_barrier_without_hanging_the_step() {
        // The computer-tools restart and the background-copy switch claim
        // their session, register the barrier, and hand the close to
        // `spawn_released_close`. A close that never finishes must not
        // hang that step, and the barrier must stay up so the next spawn
        // waits (bounded by `RELEASE_WAIT` in `ensure_session`) instead
        // of starting a second writer beside the hung process.
        let fixture = Fixture::new();
        let thread = fixture.thread(ThreadStatus::Idle);
        let close_release = Arc::new(tokio::sync::Notify::new());
        let close_entered = Arc::new(tokio::sync::Notify::new());
        let session =
            TestSession { close_release: Some(close_release.clone()), close_entered: Some(close_entered.clone()), ..Default::default() };
        let (live, closes, _) = fixture.park_recording_session(&thread, Instant::now(), session).await;
        let barrier = {
            let mut sessions = fixture.orchestrator.inner.sessions.lock().await;
            let barrier = fixture.orchestrator.begin_release(thread.id);
            sessions.remove(&thread.id);
            live.mark_released();
            barrier
        };
        // The step itself returns at once even though the close hangs: it
        // only spawns the close, it never awaits it.
        fixture.orchestrator.spawn_released_close(
            thread.id,
            vec![live],
            barrier,
            "closing a session without computer tools failed",
            Some(SessionReleaseReason::Manual),
        );
        tokio::time::timeout(Duration::from_secs(1), close_entered.notified()).await.expect("the hanging close started");
        assert_eq!(closes.load(Ordering::SeqCst), 1);
        assert!(!fixture.has_session(&thread).await, "the claimed session is out of the map");
        // The barrier is held while the close hangs, so a waiting send
        // fails bounded with a reason instead of hanging forever.
        let waiting = fixture.orchestrator.releasing().get(&thread.id).cloned().unwrap_or_default();
        assert_eq!(waiting.len(), 1, "one barrier holds the next spawn");
        let error = Orchestrator::wait_for_release(waiting, Duration::from_millis(20)).await.unwrap_err();
        assert!(error.to_string().contains("still closing"), "{error}");
        assert!(fixture.release_events(&thread).is_empty(), "no release is claimed before the close lands");
        // Once the close finally lands, the barrier clears and the
        // release is reported.
        close_release.notify_one();
        tokio::time::timeout(Duration::from_secs(1), async {
            while !fixture.orchestrator.releasing().is_empty() {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("the barrier clears once the close lands");
        assert_eq!(fixture.release_events(&thread), vec![SessionReleaseReason::Manual]);
    }

    #[tokio::test]
    async fn retiring_a_session_with_a_hanging_close_returns_promptly() {
        // The non-reusable retire path claims the session, registers the
        // barrier, and closes in the background: a close that never
        // finishes must not hang the retire with the session still
        // installed, and the barrier holds the next spawn (bounded)
        // until the close lands.
        let fixture = Fixture::new();
        let thread = fixture.thread(ThreadStatus::Idle);
        let close_release = Arc::new(tokio::sync::Notify::new());
        let close_entered = Arc::new(tokio::sync::Notify::new());
        let session =
            TestSession { close_release: Some(close_release.clone()), close_entered: Some(close_entered.clone()), ..Default::default() };
        let (live, closes, _) = fixture.park_recording_session(&thread, Instant::now(), session).await;
        tokio::time::timeout(Duration::from_secs(1), fixture.orchestrator.retire_or_close_session(thread.id, live, "old-identity".into()))
            .await
            .expect("retire returns without waiting for the hanging close")
            .unwrap();
        tokio::time::timeout(Duration::from_secs(1), close_entered.notified()).await.expect("the hanging close started");
        assert_eq!(closes.load(Ordering::SeqCst), 1);
        assert!(!fixture.has_session(&thread).await, "the retired session is out of the map");
        let waiting = fixture.orchestrator.releasing().get(&thread.id).cloned().unwrap_or_default();
        assert_eq!(waiting.len(), 1, "one barrier holds the next spawn");
        let error = Orchestrator::wait_for_release(waiting, Duration::from_millis(20)).await.unwrap_err();
        assert!(error.to_string().contains("still closing"), "{error}");
        close_release.notify_one();
        tokio::time::timeout(Duration::from_secs(1), async {
            while !fixture.orchestrator.releasing().is_empty() {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("the barrier clears once the close lands");
    }

    #[tokio::test]
    async fn a_released_session_is_never_reused() {
        let fixture = Fixture::new();
        let thread = fixture.thread(ThreadStatus::Idle);
        let (live, _) = fixture.park(&thread, Instant::now()).await;
        // Its close failed earlier, leaving it marked released in the map
        // under a matching identity: the next send must evict it and try a
        // fresh start (this fixture has no drivers, so the start error is
        // the proof), not send into the dead process.
        live.mark_released();
        let error = fixture.orchestrator.ensure_session(&thread).await.err().unwrap();
        assert!(error.to_string().contains("not available"), "{error}");
        assert!(!fixture.has_session(&thread).await, "the released session was evicted");
    }

    #[tokio::test]
    async fn idle_sessions_are_released_after_the_policy_window() {
        let fixture = Fixture::new();
        let thread = fixture.thread(ThreadStatus::Idle);
        let started = Instant::now();
        let (_, closes) = fixture.park(&thread, started).await;

        let early =
            fixture.orchestrator.release_idle_sessions_at(&policy(10, 0), false, started + 9 * MINUTE, SystemTime::now()).await.unwrap();
        assert!(early.is_empty());
        assert!(fixture.has_session(&thread).await);

        let released =
            fixture.orchestrator.release_idle_sessions_at(&policy(10, 0), false, started + 10 * MINUTE, SystemTime::now()).await.unwrap();
        assert_eq!(released, vec![super::SessionRelease { thread_id: thread.id, reason: SessionReleaseReason::Idle }]);
        assert_eq!(closes.load(Ordering::SeqCst), 1);
        assert!(!fixture.has_session(&thread).await);
        assert_eq!(fixture.release_events(&thread), vec![SessionReleaseReason::Idle]);
        // The thread itself is untouched: it resumes from the provider session on the next send.
        let stored = fixture.store.thread_get(thread.id).unwrap().unwrap();
        assert_eq!(stored.status, ThreadStatus::Idle);
        assert_eq!(stored.provider_session_id.as_deref(), Some("provider-session"));
    }

    #[tokio::test]
    async fn on_battery_every_parked_session_goes_after_a_short_grace() {
        let fixture = Fixture::new();
        let fresh = fixture.thread(ThreadStatus::Idle);
        let older = fixture.thread(ThreadStatus::Idle);
        let started = Instant::now();
        fixture.park(&fresh, started).await;
        let (_, closes) = fixture.park(&older, started - BackgroundSettings::BATTERY_SESSION_IDLE).await;

        // The generous policy would keep both; on battery the older one goes now.
        let released = fixture.orchestrator.release_idle_sessions_at(&policy(30, 4), true, started, SystemTime::now()).await.unwrap();
        assert_eq!(released, vec![super::SessionRelease { thread_id: older.id, reason: SessionReleaseReason::Power }]);
        assert_eq!(closes.load(Ordering::SeqCst), 1);
        assert!(fixture.has_session(&fresh).await, "a session inside the grace period is kept");
        assert_eq!(fixture.release_events(&older), vec![SessionReleaseReason::Power]);

        let released = fixture
            .orchestrator
            .release_idle_sessions_at(&policy(30, 4), true, started + BackgroundSettings::BATTERY_SESSION_IDLE, SystemTime::now())
            .await
            .unwrap();
        assert_eq!(released.len(), 1);
        assert!(!fixture.has_session(&fresh).await);
    }

    #[tokio::test]
    async fn sleeping_past_the_idle_deadline_releases_sessions_below_the_warm_cap() {
        let fixture = Fixture::new();
        let first = fixture.thread(ThreadStatus::Idle);
        let second = fixture.thread(ThreadStatus::Idle);
        let started = Instant::now();
        let (_, first_closes) = fixture.park(&first, started).await;
        let (_, second_closes) = fixture.park(&second, started).await;

        let before_deadline = SystemTime::now() + 9 * MINUTE;
        assert!(fixture.orchestrator.release_idle_sessions_at(&policy(10, 4), false, started, before_deadline).await.unwrap().is_empty());

        // macOS can suspend the monotonic clock while wall time advances.
        // Neither agent has accumulated ten minutes of awake time.
        let after_sleep = SystemTime::now() + 60 * MINUTE;
        let released = fixture.orchestrator.release_idle_sessions_at(&policy(10, 4), false, started + MINUTE, after_sleep).await.unwrap();
        assert_eq!(released.len(), 2, "the first sweep after an hour asleep must close both idle processes");
        assert_eq!(first_closes.load(Ordering::SeqCst), 1);
        assert_eq!(second_closes.load(Ordering::SeqCst), 1);
        assert_eq!(fixture.release_events(&first), vec![SessionReleaseReason::Idle]);
        assert_eq!(fixture.release_events(&second), vec![SessionReleaseReason::Idle]);
    }

    #[tokio::test]
    async fn reopening_and_subscribing_do_not_extend_an_idle_session() {
        use axum::{Router, routing::get};
        use koko_client::{Client, Endpoint};
        use koko_protocol::methods::*;

        let fixture = Fixture::new();
        let thread = fixture.thread(ThreadStatus::Idle);
        let started = Instant::now() - 11 * MINUTE;
        let (live, closes) = fixture.park(&thread, started).await;
        let last_activity = live.last_activity();
        let paths = Paths::resolve(Some(fixture.root.clone())).unwrap();
        let mut state = crate::state::AppState::initialize(&paths).unwrap();
        let inner = Arc::get_mut(&mut state.inner).unwrap();
        inner.store = fixture.store.clone();
        inner.orchestrator = fixture.orchestrator.clone();
        // Authentication uses the same in-memory store as the fixture.
        let bootstrap = crate::auth::ensure_bootstrap(&inner.store, &paths.token_file).unwrap();
        inner.bootstrap_token = bootstrap.token;
        inner.bootstrap_token_id = bootstrap.id;
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = Endpoint { url: format!("ws://{}/ws", listener.local_addr().unwrap()), token: state.bootstrap_token.clone() };
        let app = Router::new().route("/ws", get(crate::ws::upgrade)).with_state(state);
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let client = Client::connect(&endpoint).await.unwrap();
        client.call::<ThreadsGet>(ThreadsGetParams { thread_id: thread.id, ..Default::default() }).await.unwrap();
        client
            .call::<EventsSubscribe>(EventsSubscribeParams { thread_id: Some(thread.id), after_seq: None, ..Default::default() })
            .await
            .unwrap();
        client.call::<DaemonActivityMethod>(Empty {}).await.unwrap();
        server.abort();

        assert_eq!(live.last_activity(), last_activity, "reading or reconnecting must not refresh the process lifetime");
        let released = fixture.orchestrator.release_idle_sessions(&policy(10, 4), false).await.unwrap();
        assert_eq!(released.len(), 1);
        assert_eq!(closes.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn battery_idle_grace_counts_sleep_time() {
        let fixture = Fixture::new();
        let thread = fixture.thread(ThreadStatus::Idle);
        let started = Instant::now();
        let (live, closes) = fixture.park(&thread, started).await;
        let wall = live.last_activity().wall;
        let before = fixture
            .orchestrator
            .release_idle_sessions_at(&policy(30, 4), true, started, wall + MINUTE - Duration::from_secs(1))
            .await
            .unwrap();
        assert!(before.is_empty());
        let released = fixture.orchestrator.release_idle_sessions_at(&policy(30, 4), true, started, wall + MINUTE).await.unwrap();
        assert_eq!(released, vec![super::SessionRelease { thread_id: thread.id, reason: SessionReleaseReason::Power }]);
        assert_eq!(closes.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn backward_wall_clock_changes_do_not_extend_the_awake_idle_limit() {
        let fixture = Fixture::new();
        let thread = fixture.thread(ThreadStatus::Idle);
        let started = Instant::now();
        let (live, closes) = fixture.park(&thread, started).await;
        let wall = live.last_activity().wall - 60 * MINUTE;
        let early = fixture.orchestrator.release_idle_sessions_at(&policy(10, 4), false, started + 9 * MINUTE, wall).await.unwrap();
        assert!(early.is_empty());
        let released = fixture.orchestrator.release_idle_sessions_at(&policy(10, 4), false, started + 10 * MINUTE, wall).await.unwrap();
        assert_eq!(released.len(), 1);
        assert_eq!(closes.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn activity_during_idle_candidate_selection_keeps_the_session() {
        let fixture = Fixture::new();
        let thread = fixture.thread(ThreadStatus::Idle);
        let started = Instant::now() - 11 * MINUTE;
        let (live, closes) = fixture.park(&thread, started).await;
        let policy = policy(10, 4);
        let turn = live.turn.lock().await;
        let mut sweep = std::pin::pin!(fixture.orchestrator.release_idle_sessions(&policy, false));
        // Stop after snapshotting the map, before checking whether it is parked.
        assert!(futures::poll!(&mut sweep).is_pending());
        let sessions = fixture.orchestrator.inner.sessions.lock().await;
        drop(turn);
        // Finish candidate selection, but block the claim of that candidate.
        assert!(futures::poll!(&mut sweep).is_pending());
        live.touch();
        drop(sessions);
        assert!(sweep.await.unwrap().is_empty());
        assert_eq!(closes.load(Ordering::SeqCst), 0);
        assert!(fixture.has_session(&thread).await);
    }

    #[tokio::test]
    async fn a_failed_turn_keeps_the_drivers_problem_and_names_one_the_driver_could_not() {
        use koko_protocol::rpc::ProblemKind;
        let fixture = Fixture::new();
        let thread = fixture.thread(ThreadStatus::Idle);
        let (live, _) = fixture.park(&thread, Instant::now()).await;
        fixture.orchestrator.send(thread.id, UserMessage::text("hello")).await.unwrap();
        live.turn_ready.notified().await;
        // A text the thread's own harness recognizes is classified even when the driver did not.
        let raw = "Invalid API key · Please run /login".to_string();
        fixture
            .orchestrator
            .handle_driver_event(thread.id, &live, DriverEvent::TurnFailed { error: raw.clone(), problem: None, accounting: None })
            .await
            .unwrap();
        let events = fixture.store.events_for_thread(thread.id).unwrap();
        let failed = events.iter().find_map(|event| match &event.payload {
            EventPayload::TurnFailed { error, problem, .. } => Some((error.clone(), problem.clone())),
            _ => None,
        });
        let (error, problem) = failed.expect("the turn failed");
        assert_eq!(error, raw);
        let problem = problem.expect("a problem");
        assert_eq!((problem.kind, problem.subject.as_deref()), (ProblemKind::SignedOut, Some("claude")));
        assert_eq!(problem.detail.as_deref(), Some(raw.as_str()));
    }

    #[tokio::test]
    async fn an_error_notice_from_the_harness_carries_a_problem_and_a_warning_does_not() {
        let fixture = Fixture::new();
        let thread = fixture.thread(ThreadStatus::Idle);
        let (live, _) = fixture.park(&thread, Instant::now()).await;
        let notice = |level, text: &str| DriverEvent::Notice { level, text: text.into(), data: None };
        fixture
            .orchestrator
            .handle_driver_event(thread.id, &live, notice(NoticeLevel::Error, "API Error: 429 rate_limit_error"))
            .await
            .unwrap();
        fixture
            .orchestrator
            .handle_driver_event(thread.id, &live, notice(NoticeLevel::Warning, "API Error: 429 rate_limit_error"))
            .await
            .unwrap();
        let problems: Vec<_> = fixture
            .store
            .events_for_thread(thread.id)
            .unwrap()
            .into_iter()
            .filter_map(|event| match event.payload {
                EventPayload::ProviderNotice { level, problem, .. } => Some((level, problem.map(|problem| problem.subject))),
                _ => None,
            })
            .collect();
        assert_eq!(problems, vec![(NoticeLevel::Error, Some(Some("rate_limit".to_string()))), (NoticeLevel::Warning, None)]);
    }

    #[tokio::test]
    async fn a_restriction_notice_adopts_the_substitute_and_stays_visible() {
        let fixture = Fixture::new();
        let mut thread = fixture.thread(ThreadStatus::Idle);
        thread.model = Some("claude-opus-5-5".into());
        fixture.store.thread_upsert(&thread).unwrap();
        let selected = SessionTarget { provider: thread.provider.clone(), model: thread.model.clone(), effort: None };
        fixture.store.meta_set(&format!("target:{}", thread.id), &serde_json::to_string(&selected).unwrap()).unwrap();
        let (live, _) = fixture.park(&thread, Instant::now()).await;
        let notice = |text: &str| DriverEvent::Notice { level: NoticeLevel::Warning, text: text.into(), data: None };
        // Unparsable: names no substitute, model unchanged, turn unbroken.
        fixture
            .orchestrator
            .handle_driver_event(
                thread.id,
                &live,
                notice("This model is restricted by your organization. Using its default model instead."),
            )
            .await
            .unwrap();
        assert_eq!(fixture.store.thread_get(thread.id).unwrap().unwrap().model.as_deref(), Some("claude-opus-5-5"));
        fixture
            .orchestrator
            .handle_driver_event(
                thread.id,
                &live,
                notice("The model claude-opus-5-5 is restricted by your organization. Using claude-sonnet-4-5 instead."),
            )
            .await
            .unwrap();
        // Thread row (composer and header read it) and stored target (the
        // next session requests it) both name the substitute now.
        assert_eq!(fixture.store.thread_get(thread.id).unwrap().unwrap().model.as_deref(), Some("claude-sonnet-4-5"));
        let target: SessionTarget =
            serde_json::from_str(&fixture.store.meta_get(&format!("target:{}", thread.id)).unwrap().unwrap()).unwrap();
        assert_eq!(target.model.as_deref(), Some("claude-sonnet-4-5"));
        // Both notices stay in the transcript.
        let notices = fixture
            .store
            .events_for_thread(thread.id)
            .unwrap()
            .into_iter()
            .filter(|event| matches!(event.payload, EventPayload::ProviderNotice { .. }))
            .count();
        assert_eq!(notices, 2);
    }

    #[tokio::test]
    async fn an_agent_that_fails_because_the_daemon_is_stopping_ends_its_turn_as_interrupted() {
        let fixture = Fixture::new();
        let thread = fixture.thread(ThreadStatus::Idle);
        let (live, _) = fixture.park(&thread, Instant::now()).await;
        fixture.orchestrator.send(thread.id, UserMessage::text("long work")).await.unwrap();
        live.turn_ready.notified().await;
        fixture.orchestrator.begin_shutdown();
        let raw = "[ede_diagnostic] result_type=user stop_reason=tool_use".to_string();
        fixture
            .orchestrator
            .handle_driver_event(thread.id, &live, DriverEvent::TurnFailed { error: raw, problem: None, accounting: None })
            .await
            .unwrap();
        let events = fixture.store.events_for_thread(thread.id).unwrap();
        assert!(!events.iter().any(|event| matches!(event.payload, EventPayload::TurnFailed { .. })), "no raw failure");
        assert!(
            events.iter().any(|event| matches!(event.payload, EventPayload::TurnCompleted { stop_reason: StopReason::Interrupted, .. }))
        );
        assert!(events.iter().any(|event| matches!(&event.payload, EventPayload::ProviderNotice { text, .. } if text.contains("stopped, so this turn was interrupted"))));
        assert_eq!(fixture.store.thread_get(thread.id).unwrap().unwrap().status, ThreadStatus::Idle);
    }

    #[tokio::test]
    async fn failed_threads_release_like_idle_ones() {
        let fixture = Fixture::new();
        let thread = fixture.thread(ThreadStatus::Failed);
        let started = Instant::now();
        let (_, closes) = fixture.park(&thread, started).await;
        let released =
            fixture.orchestrator.release_idle_sessions_at(&policy(1, 0), false, started + MINUTE, SystemTime::now()).await.unwrap();
        assert_eq!(released.len(), 1);
        assert_eq!(closes.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn sessions_with_work_in_flight_are_never_released() {
        let fixture = Fixture::new();
        let started = Instant::now();
        let later = started + 60 * MINUTE;

        let running = fixture.thread(ThreadStatus::Running);
        let (_, running_closes) = fixture.park(&running, started).await;

        let approving = fixture.thread(ThreadStatus::AwaitingApproval);
        let (_, approving_closes) = fixture.park(&approving, started).await;

        let with_turn = fixture.thread(ThreadStatus::Idle);
        let (turn_live, turn_closes) = fixture.park(&with_turn, started).await;
        *turn_live.turn.lock().await = Some(ActiveTurn {
            response_id: Uuid::now_v7(),
            id: Uuid::now_v7(),
            started,
            startup_started: started,
            provider: ProviderKind::ClaudeCode,
            session_reused: false,
            first_event_observed: false,
            messages: HashMap::new(),
            active_messages: HashMap::new(),
            terminal_message_id: None,
            completed: false,
            pending_completion: None,
            internal: None,
            rotation_seed: None,
            login_recovery: None,
            login_recovery_attempted: false,
            network_edge_attempts: 0,
            tool_loop: Default::default(),
            progress_watch: Default::default(),
        });

        let with_task = fixture.thread(ThreadStatus::Idle);
        let (task_live, task_closes) = fixture.park(&with_task, started).await;
        let now = chrono::Utc::now();
        task_live.tasks.lock().await.insert(
            "agent-1".into(),
            RuntimeTask {
                id: "agent-1".into(),
                thread_id: with_task.id,
                origin_turn_id: Uuid::now_v7(),
                started_seq: 1,
                updated_seq: 1,
                kind: RuntimeTaskKind::Agent,
                status: RuntimeTaskStatus::Running,
                title: "Explore".into(),
                detail: None,
                provider_type: None,
                parent_id: None,
                tool_call_id: None,
                provider_thread_id: None,
                model: None,
                effort: None,
                backgrounded: true,
                last_tool_name: None,
                usage: None,
                stats: RuntimeTaskStats::default(),
                capabilities: RuntimeTaskCapabilities::default(),
                started_at: now,
                updated_at: now,
                completed_at: None,
            },
        );

        let with_approval = fixture.thread(ThreadStatus::Idle);
        let (approval_live, approval_closes) = fixture.park(&with_approval, started).await;
        approval_live.pending.lock().await.insert(Uuid::now_v7(), "req-1".into());

        for (monotonic, wall) in [(later, SystemTime::now()), (started, SystemTime::now() + 60 * MINUTE)] {
            let released = fixture.orchestrator.release_idle_sessions_at(&policy(1, 1), false, monotonic, wall).await.unwrap();
            assert!(released.is_empty(), "neither awake time nor sleep can expire active work");
        }
        for closes in [running_closes, approving_closes, turn_closes, task_closes, approval_closes] {
            assert_eq!(closes.load(Ordering::SeqCst), 0);
        }
        assert_eq!(fixture.orchestrator.inner.sessions.lock().await.len(), 5);
        let activity = fixture.orchestrator.session_activity().await.unwrap();
        assert_eq!(activity, super::SessionActivity { live: 5, idle: 0 });
    }

    #[tokio::test]
    async fn warm_cap_releases_the_least_recently_used_sessions_first() {
        let fixture = Fixture::new();
        let started = Instant::now();
        let oldest = fixture.thread(ThreadStatus::Idle);
        let middle = fixture.thread(ThreadStatus::Idle);
        let newest = fixture.thread(ThreadStatus::Idle);
        let (_, oldest_closes) = fixture.park(&oldest, started).await;
        let (_, middle_closes) = fixture.park(&middle, started + MINUTE).await;
        let (_, newest_closes) = fixture.park(&newest, started + 2 * MINUTE).await;

        let released =
            fixture.orchestrator.release_idle_sessions_at(&policy(30, 2), false, started + 3 * MINUTE, SystemTime::now()).await.unwrap();
        assert_eq!(released, vec![super::SessionRelease { thread_id: oldest.id, reason: SessionReleaseReason::Capacity }]);
        assert_eq!(oldest_closes.load(Ordering::SeqCst), 1);
        assert_eq!(middle_closes.load(Ordering::SeqCst), 0);
        assert_eq!(newest_closes.load(Ordering::SeqCst), 0);
        assert_eq!(fixture.release_events(&oldest), vec![SessionReleaseReason::Capacity]);

        // Expired sessions do not count against the cap; both rules apply in one pass.
        let released =
            fixture.orchestrator.release_idle_sessions_at(&policy(2, 1), false, started + 4 * MINUTE, SystemTime::now()).await.unwrap();
        let mut reasons: Vec<_> = released.iter().map(|r| (r.thread_id, r.reason)).collect();
        reasons.sort_by_key(|(thread_id, _)| *thread_id);
        let mut expected = vec![(middle.id, SessionReleaseReason::Idle), (newest.id, SessionReleaseReason::Idle)];
        expected.sort_by_key(|(thread_id, _)| *thread_id);
        assert_eq!(reasons, expected);
        assert!(fixture.orchestrator.inner.sessions.lock().await.is_empty());
    }

    #[tokio::test]
    async fn activity_resets_the_idle_window_and_zero_disables_the_limits() {
        let fixture = Fixture::new();
        let thread = fixture.thread(ThreadStatus::Idle);
        let started = Instant::now();
        let (live, closes) = fixture.park(&thread, started).await;

        live.last_activity.lock().unwrap().wall -= 60 * MINUTE;
        live.touch();
        let released =
            fixture.orchestrator.release_idle_sessions_at(&policy(10, 0), false, started + 10 * MINUTE, SystemTime::now()).await.unwrap();
        assert!(released.is_empty(), "a touch just now keeps the session warm");

        let far = started + 24 * 60 * MINUTE;
        let released =
            fixture.orchestrator.release_idle_sessions_at(&policy(0, 0), false, far, SystemTime::now() + 24 * 60 * MINUTE).await.unwrap();
        assert!(released.is_empty(), "zero disables both limits");
        assert_eq!(closes.load(Ordering::SeqCst), 0);
        assert!(fixture.has_session(&thread).await);
    }

    #[tokio::test]
    async fn released_processes_do_not_report_their_exit_as_a_failure() {
        let fixture = Fixture::new();
        let thread = fixture.thread(ThreadStatus::Idle);
        let (live, _) = fixture.park(&thread, Instant::now()).await;
        live.mark_released();
        fixture
            .orchestrator
            .handle_driver_event(thread.id, &live, DriverEvent::Exited { code: Some(1), error: Some("exit code 1".into()) })
            .await
            .unwrap();
        let notices = fixture
            .store
            .events_for_thread(thread.id)
            .unwrap()
            .iter()
            .filter(|event| matches!(event.payload, EventPayload::ProviderNotice { .. }))
            .count();
        assert_eq!(notices, 0);
    }

    /// Wait until `live` has a turn. The `Notified` future is enabled before
    /// the check, so a `notify_one` between the check and the wait still wakes it.
    async fn wait_for_turn(live: &LiveSession) {
        loop {
            let notified = live.turn_ready.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if live.turn.lock().await.is_some() {
                return;
            }
            notified.await;
        }
    }

    /// The error notices (text and problem) an exit left in a thread's log.
    type ExitNotices = Vec<(String, Option<koko_protocol::rpc::Problem>)>;

    /// The notices and failed turns an exit left in `thread`'s log.
    fn exit_events(fixture: &Fixture, thread: ThreadId) -> (ExitNotices, Vec<Option<koko_protocol::rpc::Problem>>) {
        let events = fixture.store.events_for_thread(thread).unwrap();
        let notices = events
            .iter()
            .filter_map(|event| match &event.payload {
                EventPayload::ProviderNotice { level: NoticeLevel::Error, text, problem, .. } => Some((text.clone(), problem.clone())),
                _ => None,
            })
            .collect();
        let failed = events
            .iter()
            .filter_map(|event| match &event.payload {
                EventPayload::TurnFailed { problem, .. } => Some(problem.clone()),
                _ => None,
            })
            .collect();
        (notices, failed)
    }

    /// An agent that exits mid-turn says so once, in plain words, on the failed
    /// turn; what it wrote on stderr and its exit code are only the details.
    #[tokio::test]
    async fn an_exit_mid_turn_is_one_headline_with_the_stderr_behind_details() {
        let fixture = Fixture::new();
        let thread = fixture.thread_with_provider(ThreadStatus::Idle, ProviderKind::Codex);
        let (live, _) = fixture.park(&thread, Instant::now()).await;
        fixture.orchestrator.send(thread.id, UserMessage::text("hello")).await.unwrap();
        wait_for_turn(&live).await;
        let stderr = "Error loading config.toml: unknown variant `fast` for key model_reasoning_effort";
        let (tx, rx) = tokio::sync::mpsc::channel(8);
        tx.send(DriverEvent::Exited { code: Some(1), error: Some(stderr.into()) }).await.unwrap();
        tokio::time::timeout(Duration::from_secs(5), fixture.orchestrator.clone().pump(thread.id, live, rx))
            .await
            .expect("Exited ends the pump");
        let (notices, failed) = exit_events(&fixture, thread.id);
        assert!(notices.is_empty(), "the failed turn already says Codex stopped: {notices:?}");
        let [Some(problem)] = failed.as_slice() else { panic!("the turn fails once, naming its problem: {failed:?}") };
        assert_eq!(problem.kind, koko_protocol::rpc::ProblemKind::Internal);
        assert_eq!(problem.title.as_deref(), Some("Codex stopped unexpectedly"));
        let detail = problem.detail.clone().unwrap_or_default();
        assert!(detail.contains(stderr) && detail.contains("Exit code 1"), "{detail}");
        drop(tx);
    }

    /// An agent that exits between turns lost nothing: a notice says so, with
    /// its stderr and exit code behind details.
    #[tokio::test]
    async fn an_exit_between_turns_is_a_notice_that_nothing_was_lost() {
        let fixture = Fixture::new();
        let thread = fixture.thread_with_provider(ThreadStatus::Idle, ProviderKind::Codex);
        let (live, _) = fixture.park(&thread, Instant::now()).await;
        let (tx, rx) = tokio::sync::mpsc::channel(8);
        tx.send(DriverEvent::Exited { code: Some(1), error: Some("panicked at codex-core".into()) }).await.unwrap();
        tokio::time::timeout(Duration::from_secs(5), fixture.orchestrator.clone().pump(thread.id, live, rx))
            .await
            .expect("Exited ends the pump");
        let (notices, failed) = exit_events(&fixture, thread.id);
        assert!(failed.is_empty());
        let [(text, Some(problem))] = notices.as_slice() else { panic!("one notice: {notices:?}") };
        assert_eq!(text, "Codex stopped unexpectedly");
        assert!(problem.hint.as_deref().unwrap_or_default().starts_with("Nothing was lost"));
        let detail = problem.detail.clone().unwrap_or_default();
        assert!(detail.contains("panicked at codex-core") && detail.contains("Exit code 1"), "{detail}");
        drop(tx);
    }

    /// An external SIGTERM mid-turn, by signal or by exit code 143, ends
    /// the turn interrupted with a will-resume note and no problem; the
    /// session exits and the conversation is kept for the next message
    /// (#1083). SIGKILL and crash signals keep their failure problem.
    #[tokio::test]
    async fn an_external_sigterm_mid_turn_ends_it_interrupted_not_failed() {
        for (code, error) in [(None, "Claude Code was stopped by SIGTERM"), (Some(143), "exit code 143"), (Some(143), "some stderr tail")] {
            let fixture = Fixture::new();
            let thread = fixture.thread(ThreadStatus::Idle);
            let (live, _) = fixture.park(&thread, Instant::now()).await;
            fixture.orchestrator.send(thread.id, UserMessage::text("hello")).await.unwrap();
            wait_for_turn(&live).await;
            let (tx, rx) = tokio::sync::mpsc::channel(8);
            tx.send(DriverEvent::Exited { code, error: Some(error.into()) }).await.unwrap();
            tokio::time::timeout(Duration::from_secs(5), fixture.orchestrator.clone().pump(thread.id, live, rx))
                .await
                .expect("Exited ends the pump");
            let (notices, failed) = exit_events(&fixture, thread.id);
            assert!(failed.is_empty(), "{error}: the turn is interrupted, not failed: {failed:?}");
            assert!(notices.is_empty(), "{error}: no error problem is published: {notices:?}");
            let events = fixture.store.events_for_thread(thread.id).unwrap();
            assert!(
                events
                    .iter()
                    .any(|event| matches!(&event.payload, EventPayload::TurnCompleted { stop_reason: StopReason::Interrupted, .. })),
                "{error}: the turn ends interrupted"
            );
            let notes: Vec<&str> = events
                .iter()
                .filter_map(|event| match &event.payload {
                    EventPayload::ProviderNotice { level: NoticeLevel::Warning, text, problem: None, .. } => Some(text.as_str()),
                    _ => None,
                })
                .collect();
            assert_eq!(
                notes,
                ["Claude Code stopped, so this turn was interrupted. Send a message to continue; it will resume the same conversation."],
                "{error}"
            );
            let stored = fixture.store.thread_get(thread.id).unwrap().unwrap();
            assert_eq!(stored.status, ThreadStatus::Idle, "{error}");
            assert_eq!(stored.provider_session_id.as_deref(), Some("provider-session"), "{error}: the conversation is kept");
            assert!(!fixture.has_session(&thread).await, "{error}: the next send starts a clean session");
            drop(tx);
        }
        // Between turns the same exit is silent: nothing was lost.
        let fixture = Fixture::new();
        let thread = fixture.thread(ThreadStatus::Idle);
        let (live, _) = fixture.park(&thread, Instant::now()).await;
        let (tx, rx) = tokio::sync::mpsc::channel(8);
        tx.send(DriverEvent::Exited { code: None, error: Some("Claude Code was stopped by SIGTERM".into()) }).await.unwrap();
        tokio::time::timeout(Duration::from_secs(5), fixture.orchestrator.clone().pump(thread.id, live, rx))
            .await
            .expect("Exited ends the pump");
        let (notices, failed) = exit_events(&fixture, thread.id);
        assert!(notices.is_empty() && failed.is_empty(), "{notices:?} {failed:?}");
        assert!(!fixture.has_session(&thread).await);
        drop(tx);
    }

    /// SIGKILL keeps its low-memory guidance and retry, and a crash signal
    /// keeps the stopped-unexpectedly problem (#1083).
    #[tokio::test]
    async fn sigkill_and_crash_exits_mid_turn_keep_their_problem() {
        for (error, memory) in [("Claude Code was stopped by SIGKILL", true), ("Claude Code was stopped by SIGSEGV", false)] {
            let fixture = Fixture::new();
            let thread = fixture.thread(ThreadStatus::Idle);
            let (live, _) = fixture.park(&thread, Instant::now()).await;
            fixture.orchestrator.send(thread.id, UserMessage::text("hello")).await.unwrap();
            wait_for_turn(&live).await;
            let (tx, rx) = tokio::sync::mpsc::channel(8);
            tx.send(DriverEvent::Exited { code: None, error: Some(error.into()) }).await.unwrap();
            tokio::time::timeout(Duration::from_secs(5), fixture.orchestrator.clone().pump(thread.id, live, rx))
                .await
                .expect("Exited ends the pump");
            let (notices, failed) = exit_events(&fixture, thread.id);
            assert!(notices.is_empty(), "{error}: {notices:?}");
            let [Some(problem)] = failed.as_slice() else { panic!("{error}: the turn fails once: {failed:?}") };
            assert_eq!(problem.title.as_deref(), Some("Claude Code stopped unexpectedly"), "{error}");
            assert_eq!(problem.hint.as_deref().unwrap_or_default().contains("low on memory"), memory, "{error}");
            assert_eq!(problem.action.as_ref().map(|action| action.id.as_str()), Some("retry"), "{error}");
            assert_eq!(fixture.store.thread_get(thread.id).unwrap().unwrap().status, ThreadStatus::Failed, "{error}");
            drop(tx);
        }
    }

    #[tokio::test]
    async fn queue_worker_is_woken_and_told_when_to_check_back() {
        let fixture = Fixture::new();
        let running = fixture.thread(ThreadStatus::Running);
        let failed = fixture.thread(ThreadStatus::Failed);

        let orchestrator = fixture.orchestrator.clone();
        let woken = tokio::spawn(async move { orchestrator.queue_changed().await });
        fixture
            .orchestrator
            .enqueue(methods::QueuedMessage {
                id: Uuid::now_v7(),
                thread_id: failed.id,
                message: UserMessage::text("later"),
                paused: false,
            })
            .unwrap();
        tokio::time::timeout(Duration::from_secs(1), woken).await.expect("enqueue wakes the queue worker").unwrap();

        assert!(!fixture.orchestrator.drain_queues().await.unwrap(), "a failed thread keeps its queue without polling");

        fixture
            .orchestrator
            .enqueue(methods::QueuedMessage {
                id: Uuid::now_v7(),
                thread_id: running.id,
                message: UserMessage::text("next"),
                paused: false,
            })
            .unwrap();
        assert!(fixture.orchestrator.drain_queues().await.unwrap(), "a busy thread's follow-up dispatches soon");
    }
    #[cfg(unix)]
    #[tokio::test]
    async fn omp_processes_inherit_project_profiles_and_resume_with_the_original_profile() {
        let fixture = Fixture::with_drivers(DriverRegistry::with_defaults());
        let binary = fixture.root.join("fake-omp");
        let capture = fixture.root.join("launches.jsonl");
        koko_protocol::process::write_executable(
            &binary,
            r#"#!/usr/bin/env python3
import json, os, sys
with open(os.environ['PROFILE_CAPTURE'], 'a') as f:
    f.write(json.dumps({'profile': os.environ.get('OMP_PROFILE'), 'cwd': os.getcwd(), 'args': sys.argv[1:]}) + '\n')
print(json.dumps({'type': 'ready'}), flush=True)
for line in sys.stdin:
    request = json.loads(line)
    data = {'sessionId': 'provider-session', 'isStreaming': False} if request['type'] == 'get_state' else {}
    print(json.dumps({'id': request.get('id'), 'type': 'response', 'command': request['type'], 'success': True, 'data': data}), flush=True)
"#,
        )
        .unwrap();
        let settings_store = &fixture.orchestrator.inner.settings;
        let mut settings = settings_store.get();
        let provider = settings.providers.entry(ProviderKind::Omp).or_default();
        provider.binary = Some(binary.display().to_string());
        provider.env.insert("PROFILE_CAPTURE".into(), capture.display().to_string());
        provider.env.insert("OMP_PROFILE".into(), "global".into());
        provider.project_profiles.insert(fixture.project.path.clone(), "work".into());
        settings_store.set(settings).unwrap();
        let mut thread = fixture.thread_with_provider(ThreadStatus::Idle, ProviderKind::Omp);
        let worktree = fixture.root.join("worktree");
        std::fs::create_dir(&worktree).unwrap();
        thread.cwd = worktree.display().to_string();
        thread.provider_session_id = None;
        let mut expected = vec!["work", "work", "new-profile"];
        for index in 0..3 {
            if index == 1 {
                thread.provider_session_id = Some("provider-session".into());
                let mut settings = settings_store.get();
                settings
                    .providers
                    .get_mut(&ProviderKind::Omp)
                    .unwrap()
                    .project_profiles
                    .insert(fixture.project.path.clone(), "new-profile".into());
                settings_store.set(settings).unwrap();
            }
            if index == 2 {
                thread = fixture.thread_with_provider(ThreadStatus::Idle, ProviderKind::Omp);
                thread.provider_session_id = None;
            }
            let live = fixture.orchestrator.spawn_session(&thread, None).await.unwrap();
            tokio::time::timeout(Duration::from_secs(5), async {
                loop {
                    if std::fs::read_to_string(&capture).unwrap_or_default().lines().count() > index {
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            })
            .await
            .unwrap();
            live.session.close().await.unwrap();
            let value: serde_json::Value =
                serde_json::from_str(std::fs::read_to_string(&capture).unwrap().lines().last().unwrap()).unwrap();
            assert_eq!(value["profile"], expected.remove(0));
            assert_eq!(std::fs::canonicalize(value["cwd"].as_str().unwrap()).unwrap(), std::fs::canonicalize(&thread.cwd).unwrap());
            assert_eq!(value["args"].as_array().unwrap().iter().any(|arg| arg == "--resume"), index == 1);
        }
    }

    fn agent_task(id: &str, tool_call_id: Option<&str>, parent_id: Option<&str>) -> DriverRuntimeTask {
        DriverRuntimeTask {
            id: id.into(),
            kind: RuntimeTaskKind::Agent,
            status: RuntimeTaskStatus::Running,
            title: format!("Task {id}"),
            detail: None,
            provider_type: Some("Explore".into()),
            parent_id: parent_id.map(str::to_string),
            tool_call_id: tool_call_id.map(str::to_string),
            provider_thread_id: None,
            model: Some("claude-haiku".into()),
            effort: None,
            backgrounded: false,
            last_tool_name: None,
            usage: None,
            stats: RuntimeTaskStats::default(),
            capabilities: RuntimeTaskCapabilities { stop: true, background: true },
        }
    }

    fn agent_text(task_id: &str, id: &str, text: &str) -> DriverEvent {
        DriverEvent::MessageCompleted {
            message_id: id.into(),
            origin: EventOrigin::Agent { task_id: task_id.into(), provider_thread_id: None },
            text: text.into(),
            thinking: None,
        }
    }

    fn child_of(fixture: &Fixture, root: ThreadId, task_id: &str) -> Thread {
        fixture.store.subagent_thread_find(root, task_id).unwrap().expect("a child thread for the task")
    }

    async fn subagent_fixture() -> (Fixture, Thread, Arc<LiveSession>) {
        let fixture = Fixture::new();
        let thread = fixture.thread(ThreadStatus::Idle);
        let (live, _) = fixture.park(&thread, Instant::now()).await;
        fixture.orchestrator.send(thread.id, UserMessage::text("delegate")).await.unwrap();
        live.turn_ready.notified().await;
        (fixture, thread, live)
    }

    #[tokio::test]
    async fn a_subagent_becomes_a_read_only_thread_fed_by_its_own_output() {
        let (fixture, thread, live) = subagent_fixture().await;
        let o = &fixture.orchestrator;
        let launch = ToolCall { id: "toolu_1".into(), name: "Agent".into(), input: json!({"prompt":"Read note.txt"}), parent_id: None };
        o.handle_driver_event(thread.id, &live, DriverEvent::ToolStarted(launch)).await.unwrap();
        o.handle_driver_event(thread.id, &live, DriverEvent::SubagentPrompt { task_id: "task-1".into(), prompt: "Read note.txt".into() })
            .await
            .unwrap();
        o.handle_driver_event(thread.id, &live, DriverEvent::RuntimeTaskStarted(agent_task("task-1", Some("toolu_1"), None)))
            .await
            .unwrap();
        let child = child_of(&fixture, thread.id, "task-1");
        assert_eq!(child.parent_thread_id, Some(thread.id));
        assert_eq!(child.status, ThreadStatus::Running);
        let info = child.subagent.clone().unwrap();
        assert_eq!(
            (info.root_thread_id, info.status, info.tool_call_id.as_deref()),
            (thread.id, RuntimeTaskStatus::Running, Some("toolu_1"))
        );
        assert_eq!(info.agent_type.as_deref(), Some("Explore"));
        assert!(info.transcript && info.capabilities.stop);

        // The subagent's tool call stays nested in the parent and is mirrored into the child.
        let read = ToolCall {
            id: "toolu_2".into(),
            name: "Read".into(),
            input: json!({"file_path":"note.txt"}),
            parent_id: Some("toolu_1".into()),
        };
        o.handle_driver_event(thread.id, &live, DriverEvent::ToolStarted(read)).await.unwrap();
        o.handle_driver_event(
            thread.id,
            &live,
            DriverEvent::ToolCompleted { tool_call_id: "toolu_2".into(), output: json!({"content":"hi"}), is_error: false },
        )
        .await
        .unwrap();
        o.handle_driver_event(thread.id, &live, agent_text("toolu_1", "msg-1", "The note says hello.\nMore detail.")).await.unwrap();
        o.handle_driver_event(
            thread.id,
            &live,
            DriverEvent::RuntimeTaskCompleted(DriverRuntimeTaskUpdate::status("task-1", RuntimeTaskStatus::Completed)),
        )
        .await
        .unwrap();

        let parent_events = fixture.store.events_for_thread(thread.id).unwrap();
        assert!(
            !parent_events.iter().any(|event| matches!(&event.payload, EventPayload::AssistantMessageCompleted { .. })),
            "child prose never reaches the parent transcript"
        );
        assert!(parent_events.iter().any(|event| matches!(&event.payload,
            EventPayload::ToolCallStarted { call, origin: EventOrigin::Agent { .. } } if call.id == "toolu_2" && call.parent_id.as_deref() == Some("toolu_1"))));
        assert!(
            parent_events.iter().any(|event| matches!(&event.payload, EventPayload::RuntimeTaskStarted { task } if task.id == "task-1"))
        );

        let events = fixture.store.events_for_thread(child.id).unwrap();
        let kinds: Vec<_> = events.iter().map(|event| event.payload.kind()).collect();
        assert_eq!(
            kinds,
            [
                "thread_created",
                "turn_started",
                "tool_call_started",
                "thread_updated",
                "tool_call_completed",
                "assistant_message_completed",
                "turn_completed",
                "thread_updated"
            ]
        );
        assert!(matches!(&events[1].payload, EventPayload::TurnStarted { message, .. } if message.plain_text() == "Read note.txt"));
        assert!(matches!(&events[2].payload,
            EventPayload::ToolCallStarted { call, origin: EventOrigin::Root } if call.parent_id.is_none() && call.name == "Read"));
        let message_id = match &events[5].payload {
            EventPayload::AssistantMessageCompleted { message_id, origin: EventOrigin::Root, .. } => *message_id,
            other => panic!("unexpected {other:?}"),
        };
        assert!(matches!(&events[6].payload,
            EventPayload::TurnCompleted { stop_reason: StopReason::Completed, terminal_message_id: Some(id), .. } if *id == message_id));
        let done = child_of(&fixture, thread.id, "task-1");
        assert_eq!(done.status, ThreadStatus::Idle);
        let info = done.subagent.unwrap();
        assert_eq!(info.result.as_deref(), Some("The note says hello."));
        assert!(info.progress.is_none() && info.completed_at.is_some());

        // The transcript projects like any other thread.
        let transcript = fixture.store.project_transcript_through(child.id, done.last_seq).unwrap();
        assert!(
            transcript
                .iter()
                .any(|entry| matches!(entry, TranscriptEntry::Assistant { text, .. } if text.starts_with("The note says hello")))
        );

        // Read-only.
        let rejected = o.send(child.id, UserMessage::text("hi")).await.unwrap_err().to_string();
        assert!(rejected.contains("read-only"), "{rejected}");
        assert!(
            o.update_thread_fields(methods::ThreadsUpdateParams {
                thread_id: child.id,
                title: Some("x".into()),
                pinned: None,
                permission_mode: None,
                model: None,
                effort: None,
                keep_out_of_older: None,
                diff_layout: None,
                tags: None,
                snoozed_until: None,
                snooze_indefinitely: None,
                snooze_client_now: None,
                move_out_of_older: false,
                settle: false,
                interaction_mode: None,
                promote_side_chat: false,
            })
            .is_err()
        );
        // Lists leave them to callers that ask.
        assert_eq!(fixture.store.subagent_children(thread.id).unwrap().len(), 1);
    }

    #[tokio::test]
    async fn subagent_output_waits_for_its_task_and_nested_agents_hang_below_their_parent() {
        let (fixture, thread, live) = subagent_fixture().await;
        let o = &fixture.orchestrator;
        // Output that arrives before the task starts is held, then delivered.
        o.handle_driver_event(thread.id, &live, agent_text("toolu_1", "early", "Early words")).await.unwrap();
        o.handle_driver_event(thread.id, &live, DriverEvent::RuntimeTaskStarted(agent_task("task-1", Some("toolu_1"), None)))
            .await
            .unwrap();
        let first = child_of(&fixture, thread.id, "task-1");
        assert!(fixture.store.events_for_thread(first.id).unwrap().iter().any(|event| matches!(&event.payload,
            EventPayload::AssistantMessageCompleted { text, .. } if text == "Early words")));

        // A tool call the first subagent makes launches a second one below it.
        let launch = ToolCall { id: "toolu_nested".into(), name: "Agent".into(), input: json!({}), parent_id: Some("toolu_1".into()) };
        o.handle_driver_event(thread.id, &live, DriverEvent::ToolStarted(launch)).await.unwrap();
        o.handle_driver_event(thread.id, &live, DriverEvent::RuntimeTaskStarted(agent_task("task-2", Some("toolu_nested"), None)))
            .await
            .unwrap();
        let second = child_of(&fixture, thread.id, "task-2");
        assert_eq!(second.parent_thread_id, Some(first.id));
        assert_eq!(second.subagent.as_ref().unwrap().root_thread_id, thread.id);
        // The first subagent's own thread shows the launch row.
        assert!(fixture.store.runtime_tasks_for_thread(first.id).unwrap().iter().any(|task| task.id == "task-2"));

        // Archiving the parent settles and archives the whole subtree.
        o.archive_thread(thread.id).await.unwrap();
        for id in [first.id, second.id] {
            assert_eq!(fixture.store.thread_get(id).unwrap().unwrap().status, ThreadStatus::Archived);
            assert!(fixture.store.events_for_thread(id).unwrap().iter().any(|event| matches!(event.payload, EventPayload::ThreadArchived)));
        }
    }

    #[tokio::test]
    async fn codex_style_subagent_output_goes_only_to_its_thread_and_the_prompt_may_arrive_late() {
        let fixture = Fixture::new();
        let thread = fixture.thread_with_provider(ThreadStatus::Idle, ProviderKind::Codex);
        let (live, _) = fixture.park(&thread, Instant::now()).await;
        let o = &fixture.orchestrator;
        o.send(thread.id, UserMessage::text("delegate")).await.unwrap();
        live.turn_ready.notified().await;
        let mut task = agent_task("child-thread", None, None);
        task.provider_thread_id = Some("child-thread".into());
        o.handle_driver_event(thread.id, &live, DriverEvent::RuntimeTaskStarted(task)).await.unwrap();
        // Codex can report the resolved settings after the first child event.
        for update in [
            DriverRuntimeTaskUpdate {
                id: "child-thread".into(),
                title: Some("Check tests".into()),
                model: Some("resolved".into()),
                ..Default::default()
            },
            DriverRuntimeTaskUpdate { id: "child-thread".into(), effort: Some("medium".into()), ..Default::default() },
        ] {
            o.handle_driver_event(thread.id, &live, DriverEvent::RuntimeTaskUpdated(update)).await.unwrap();
        }
        let child = child_of(&fixture, thread.id, "child-thread");
        assert_eq!(child.title, "Check tests");
        assert_eq!(child.model.as_deref(), Some("resolved"));
        assert_eq!(child.effort.as_deref(), Some("medium"));
        assert_eq!(child.subagent.as_ref().unwrap().status, RuntimeTaskStatus::Running);
        let wrap = |event| DriverEvent::SubagentOnly { task_id: "child-thread".into(), event: Box::new(event) };
        // The turn has not started: its first message is still unknown.
        assert!(
            !fixture
                .store
                .events_for_thread(child.id)
                .unwrap()
                .iter()
                .any(|event| matches!(event.payload, EventPayload::TurnStarted { .. }))
        );
        o.handle_driver_event(
            thread.id,
            &live,
            DriverEvent::SubagentPrompt { task_id: "child-thread".into(), prompt: "Review the diff".into() },
        )
        .await
        .unwrap();
        o.handle_driver_event(
            thread.id,
            &live,
            wrap(DriverEvent::ToolStarted(ToolCall {
                id: "cmd-1".into(),
                name: "shell".into(),
                input: json!({"command":"git diff"}),
                parent_id: None,
            })),
        )
        .await
        .unwrap();
        o.handle_driver_event(thread.id, &live, wrap(DriverEvent::ToolOutputDelta { tool_call_id: "cmd-1".into(), delta: "+line".into() }))
            .await
            .unwrap();
        o.handle_driver_event(
            thread.id,
            &live,
            wrap(DriverEvent::ToolCompleted { tool_call_id: "cmd-1".into(), output: json!({}), is_error: false }),
        )
        .await
        .unwrap();
        o.handle_driver_event(
            thread.id,
            &live,
            wrap(DriverEvent::ThinkingDelta { message_id: "r1".into(), origin: EventOrigin::Root, delta: "hmm".into() }),
        )
        .await
        .unwrap();
        o.handle_driver_event(
            thread.id,
            &live,
            wrap(DriverEvent::ThinkingCompleted { message_id: "r1".into(), origin: EventOrigin::Root }),
        )
        .await
        .unwrap();
        o.handle_driver_event(
            thread.id,
            &live,
            wrap(DriverEvent::TextDelta { message_id: "m1".into(), origin: EventOrigin::Root, delta: "Looks".into() }),
        )
        .await
        .unwrap();
        o.handle_driver_event(
            thread.id,
            &live,
            wrap(DriverEvent::MessageCompleted {
                message_id: "m1".into(),
                origin: EventOrigin::Root,
                text: "Looks fine".into(),
                thinking: None,
            }),
        )
        .await
        .unwrap();

        let events = fixture.store.events_for_thread(child.id).unwrap();
        let kinds: Vec<_> = events.iter().map(|event| event.payload.kind()).collect();
        assert_eq!(
            kinds,
            [
                "thread_created",
                "thread_updated", // model
                "thread_updated", // effort
                "turn_started",
                "tool_call_started",
                "tool_call_output_delta",
                "tool_call_completed",
                "assistant_thinking_delta",
                "assistant_thinking_completed",
                "assistant_text_delta",
                "assistant_message_completed"
            ]
        );
        // Reasoning, text and the final message share one logical message.
        let ids: HashSet<_> = events
            .iter()
            .filter_map(|event| match &event.payload {
                EventPayload::AssistantThinkingDelta { message_id, .. }
                | EventPayload::AssistantTextDelta { message_id, .. }
                | EventPayload::AssistantMessageCompleted { message_id, .. } => Some(*message_id),
                _ => None,
            })
            .collect();
        assert_eq!(ids.len(), 1);
        let parent = fixture.store.events_for_thread(thread.id).unwrap();
        assert!(!parent.iter().any(|event| matches!(
            &event.payload,
            EventPayload::ToolCallStarted { .. } | EventPayload::ToolCallOutputDelta { .. } | EventPayload::AssistantTextDelta { .. }
        )));
    }

    #[tokio::test]
    async fn subagent_prompt_after_output_is_recorded_once() {
        let (fixture, thread, live) = subagent_fixture().await;
        let o = &fixture.orchestrator;
        let task = agent_task("child", None, None);
        o.handle_driver_event(thread.id, &live, DriverEvent::RuntimeTaskStarted(task)).await.unwrap();
        let child = child_of(&fixture, thread.id, "child");
        let output = DriverEvent::TextDelta { message_id: "reply".into(), origin: EventOrigin::Root, delta: "Checking".into() };
        o.handle_driver_event(thread.id, &live, DriverEvent::SubagentOnly { task_id: "child".into(), event: Box::new(output) })
            .await
            .unwrap();
        for _ in 0..2 {
            o.handle_driver_event(
                thread.id,
                &live,
                DriverEvent::SubagentPrompt { task_id: "child".into(), prompt: "Review the diff".into() },
            )
            .await
            .unwrap();
        }
        let events = fixture.store.events_for_thread(child.id).unwrap();
        assert_eq!(events.iter().filter(|event| matches!(&event.payload, EventPayload::MessageSteered { message, .. } if message == &UserMessage::text("Review the diff"))).count(), 1);
    }

    #[tokio::test]
    async fn stopping_a_subagent_thread_stops_its_task_in_the_root_session() {
        let fixture = Fixture::new();
        let thread = fixture.thread(ThreadStatus::Idle);
        let stopped = Arc::new(Mutex::new(Vec::new()));
        let live = Arc::new(LiveSession {
            session_instance_id: Uuid::now_v7(),
            native_session_id: Default::default(),
            session: Box::new(TestSession { stopped_tasks: stopped.clone(), ..Default::default() }),
            computer_tools: false,
            browser_tools: false,
            last_activity: std::sync::Mutex::new(SessionActivityTime::now()),
            released: AtomicBool::new(false),
            provider_ready: AtomicBool::new(false),
            retained: AtomicBool::new(false),
            catalog_broken: AtomicBool::new(false),
            stop_cleanup: AtomicBool::new(false),
            turn: Mutex::new(None),
            continuation: Mutex::new(None),
            turn_ready: tokio::sync::Notify::new(),
            last_turn_id: Mutex::new(None),
            tasks: Mutex::new(HashMap::new()),
            task_aliases: Mutex::new(HashMap::new()),
            deferred_checkpoints: Mutex::new(HashSet::new()),
            pending: Mutex::new(HashMap::new()),
            daemon_approvals: Mutex::new(HashMap::new()),
            app_tool_requests: Mutex::new(HashSet::new()),
            app_tool_permits: Arc::new(Semaphore::new(crate::app_tools::MAX_CONCURRENT_REQUESTS)),
            mcp_context_offered: Default::default(),
            brief_revision: Mutex::new(None),
            lead_settings: Mutex::new(None),
            context_usage: std::sync::Mutex::new(None),
            compaction_breaker: Default::default(),
            instructions_unconfirmed: AtomicBool::new(false),
            steers: SteerTracker::default(),
            pump_health: Default::default(),
        });
        fixture.orchestrator.inner.sessions.lock().await.insert(thread.id, live.clone());
        fixture.orchestrator.send(thread.id, UserMessage::text("delegate")).await.unwrap();
        live.turn_ready.notified().await;
        let o = &fixture.orchestrator;
        o.handle_driver_event(thread.id, &live, DriverEvent::RuntimeTaskStarted(agent_task("task-1", Some("toolu_1"), None)))
            .await
            .unwrap();
        let child = child_of(&fixture, thread.id, "task-1");
        // Interrupting the child thread (or tasks.stop with its id) stops that subagent only.
        o.stop_thread(child.id, "test").await.unwrap();
        assert_eq!(*stopped.lock().await, ["task-1"]);
        assert_eq!(child_of(&fixture, thread.id, "task-1").subagent.unwrap().status, RuntimeTaskStatus::Stopping);
        o.handle_driver_event(
            thread.id,
            &live,
            DriverEvent::RuntimeTaskCompleted(DriverRuntimeTaskUpdate::status("task-1", RuntimeTaskStatus::Stopped)),
        )
        .await
        .unwrap();
        let done = child_of(&fixture, thread.id, "task-1");
        assert_eq!(done.status, ThreadStatus::Idle);
        assert!(
            fixture
                .store
                .events_for_thread(child.id)
                .unwrap()
                .iter()
                .any(|event| matches!(event.payload, EventPayload::TurnCompleted { stop_reason: StopReason::Interrupted, .. }))
        );
    }

    #[tokio::test]
    async fn a_daemon_restart_settles_running_subagent_threads() {
        let (fixture, thread, live) = subagent_fixture().await;
        fixture
            .orchestrator
            .handle_driver_event(thread.id, &live, DriverEvent::RuntimeTaskStarted(agent_task("task-1", None, None)))
            .await
            .unwrap();
        let child = child_of(&fixture, thread.id, "task-1");
        assert_eq!(child.status, ThreadStatus::Running);
        fixture.orchestrator.recover_after_restart().await.unwrap();
        let after = child_of(&fixture, thread.id, "task-1");
        assert_eq!(after.status, ThreadStatus::Idle);
        assert_eq!(after.subagent.unwrap().status, RuntimeTaskStatus::Interrupted);
        let kinds: Vec<_> = fixture.store.events_for_thread(child.id).unwrap().iter().map(|event| event.payload.kind()).collect();
        assert_eq!(kinds.iter().filter(|kind| **kind == "turn_completed").count(), 1);
        assert!(!kinds.contains(&"turn_failed"));
    }

    fn tool_completions(fixture: &Fixture, thread_id: ThreadId) -> Vec<(String, String, bool, bool)> {
        fixture
            .store
            .events_for_thread(thread_id)
            .unwrap()
            .into_iter()
            .filter_map(|event| match event.payload {
                EventPayload::ToolCallCompleted { tool_call_id, output, is_error, result_unknown, .. } => {
                    Some((tool_call_id, output.as_str().unwrap_or_default().to_string(), is_error, result_unknown))
                }
                _ => None,
            })
            .collect()
    }

    async fn subagent_with_open_tool() -> (Fixture, Thread, Arc<LiveSession>, Thread) {
        let (fixture, thread, live) = subagent_fixture().await;
        let o = &fixture.orchestrator;
        o.handle_driver_event(
            thread.id,
            &live,
            DriverEvent::ToolStarted(ToolCall { id: "launch-1".into(), name: "Agent".into(), input: json!({}), parent_id: None }),
        )
        .await
        .unwrap();
        o.handle_driver_event(thread.id, &live, DriverEvent::RuntimeTaskStarted(agent_task("task-1", Some("launch-1"), None)))
            .await
            .unwrap();
        o.handle_driver_event(
            thread.id,
            &live,
            DriverEvent::ToolStarted(ToolCall {
                id: "child-read".into(),
                name: "Read".into(),
                input: json!({"file_path": "note.txt"}),
                parent_id: Some("launch-1".into()),
            }),
        )
        .await
        .unwrap();
        let child = child_of(&fixture, thread.id, "task-1");
        (fixture, thread, live, child)
    }

    #[tokio::test]
    async fn a_daemon_restart_ends_open_tool_calls_as_unknown_and_checkpoints_unchanged_logs() {
        let (fixture, thread, live, child) = subagent_with_open_tool().await;
        fixture
            .orchestrator
            .handle_driver_event(
                thread.id,
                &live,
                DriverEvent::ToolStarted(ToolCall { id: "root-read".into(), name: "Read".into(), input: json!({}), parent_id: None }),
            )
            .await
            .unwrap();
        fixture.orchestrator.recover_after_restart().await.unwrap();

        let after = child_of(&fixture, thread.id, "task-1");
        assert_eq!(after.status, ThreadStatus::Idle);
        let info = after.subagent.unwrap();
        assert_eq!(info.status, RuntimeTaskStatus::Interrupted);
        assert_eq!(info.result.as_deref(), Some(super::open_work::RESTART_UNKNOWN));
        assert!(info.progress.is_none() && info.completed_at.is_some());
        let root_completions = tool_completions(&fixture, thread.id);
        for id in ["launch-1", "child-read", "root-read"] {
            assert!(
                root_completions.iter().any(|(call, output, is_error, unknown)| call == id
                    && *is_error
                    && output == super::open_work::RESTART_TOOL_UNKNOWN
                    && *unknown),
                "{id}: {root_completions:?}"
            );
        }
        assert!(tool_completions(&fixture, child.id).iter().any(|(call, output, is_error, unknown)| call == "child-read"
            && *is_error
            && *unknown
            && output == super::open_work::RESTART_TOOL_UNKNOWN));
        let tasks = fixture.store.runtime_tasks_for_thread(thread.id).unwrap();
        assert!(
            tasks
                .iter()
                .all(|task| task.status == RuntimeTaskStatus::Interrupted
                    && task.detail.as_deref() == Some(super::open_work::RESTART_UNKNOWN))
        );

        // A second start with unchanged logs appends nothing: the checkpoint
        // covers every log the first start reconciled.
        let counts = (fixture.store.events_for_thread(thread.id).unwrap().len(), fixture.store.events_for_thread(child.id).unwrap().len());
        fixture.orchestrator.recover_after_restart().await.unwrap();
        assert_eq!(
            counts,
            (fixture.store.events_for_thread(thread.id).unwrap().len(), fixture.store.events_for_thread(child.id).unwrap().len())
        );

        // A record that again claims live progress with no task behind it
        // invalidates its checkpoint and ends as unknown, not failed.
        let mut stale = child_of(&fixture, thread.id, "task-1");
        stale.status = ThreadStatus::Running;
        let info = stale.subagent.as_mut().unwrap();
        info.status = RuntimeTaskStatus::Running;
        info.progress = Some("Using Read".into());
        info.result = None;
        info.completed_at = None;
        fixture.store.thread_upsert(&stale).unwrap();
        fixture.orchestrator.recover_after_restart().await.unwrap();
        let settled = child_of(&fixture, thread.id, "task-1");
        assert_eq!(settled.status, ThreadStatus::Idle);
        let info = settled.subagent.unwrap();
        assert_eq!(info.status, RuntimeTaskStatus::Interrupted);
        assert_eq!(info.result.as_deref(), Some(super::open_work::RESTART_UNKNOWN));
        assert!(info.progress.is_none());
    }

    #[tokio::test]
    async fn a_child_settling_with_open_tool_calls_closes_them_in_the_same_session() {
        for (status, wording) in [
            (RuntimeTaskStatus::Completed, "The subagent finished before this tool call reported a result."),
            (RuntimeTaskStatus::Stopped, "Stopped before this tool call finished."),
        ] {
            let (fixture, thread, live, child) = subagent_with_open_tool().await;
            fixture
                .orchestrator
                .handle_driver_event(thread.id, &live, DriverEvent::RuntimeTaskCompleted(DriverRuntimeTaskUpdate::status("task-1", status)))
                .await
                .unwrap();
            let events = fixture.store.events_for_thread(child.id).unwrap();
            let completion = events.iter().position(|event| {
                matches!(&event.payload, EventPayload::ToolCallCompleted { tool_call_id, output, is_error: true, result_unknown: false, .. }
                    if tool_call_id == "child-read" && output.as_str() == Some(wording))
            });
            let turn_end = events.iter().position(|event| matches!(event.payload, EventPayload::TurnCompleted { .. }));
            assert!(completion.is_some() && completion < turn_end, "{status:?}: {events:?}");
            assert_eq!(child_of(&fixture, thread.id, "task-1").subagent.unwrap().status, status);
        }
    }

    #[tokio::test]
    async fn a_turn_ending_closes_its_open_root_tool_calls() {
        let (fixture, thread, live, _child) = subagent_with_open_tool().await;
        // The child settles first; a completed turn with the child still
        // running is held open for its background work instead of ending.
        fixture
            .orchestrator
            .handle_driver_event(
                thread.id,
                &live,
                DriverEvent::RuntimeTaskCompleted(DriverRuntimeTaskUpdate::status("task-1", RuntimeTaskStatus::Completed)),
            )
            .await
            .unwrap();
        fixture
            .orchestrator
            .handle_driver_event(
                thread.id,
                &live,
                DriverEvent::ToolStarted(ToolCall { id: "root-read".into(), name: "Read".into(), input: json!({}), parent_id: None }),
            )
            .await
            .unwrap();
        fixture.orchestrator.handle_driver_event(thread.id, &live, completed_response(StopReason::Completed)).await.unwrap();
        let completions = tool_completions(&fixture, thread.id);
        assert!(
            completions.iter().any(|(call, output, is_error, unknown)| call == "root-read"
                && *is_error
                && *unknown
                && output == "The agent ended its turn before this tool call finished."),
            "{completions:?}"
        );
        // The settled child's launch and nested copies close with the turn too.
        for id in ["launch-1", "child-read"] {
            assert!(completions.iter().any(|(call, _, is_error, _)| call == id && *is_error), "{id}: {completions:?}");
        }
    }

    #[tokio::test]
    async fn a_failed_turn_leaves_background_children_running() {
        let (fixture, thread, live, child) = subagent_with_open_tool().await;
        fixture
            .orchestrator
            .handle_driver_event(
                thread.id,
                &live,
                DriverEvent::ToolStarted(ToolCall { id: "root-read".into(), name: "Read".into(), input: json!({}), parent_id: None }),
            )
            .await
            .unwrap();
        // An auth error ends the turn; the process may still run its child.
        fixture
            .orchestrator
            .handle_driver_event(
                thread.id,
                &live,
                DriverEvent::TurnFailed { error: "not signed in".into(), problem: None, accounting: None },
            )
            .await
            .unwrap();
        assert_eq!(fixture.store.thread_get(thread.id).unwrap().unwrap().status, ThreadStatus::Failed);
        let child_after = child_of(&fixture, thread.id, "task-1");
        assert_eq!(child_after.status, ThreadStatus::Running);
        assert_eq!(child_after.subagent.unwrap().status, RuntimeTaskStatus::Running);
        assert!(tool_completions(&fixture, child.id).is_empty());
        let completions = tool_completions(&fixture, thread.id);
        assert!(completions.iter().any(|(call, _, is_error, _)| call == "root-read" && *is_error), "{completions:?}");
        assert!(!completions.iter().any(|(call, _, _, _)| call == "launch-1" || call == "child-read"), "{completions:?}");
    }

    #[tokio::test]
    async fn an_agent_exit_fails_its_native_subagents_and_tool_calls() {
        let (fixture, thread, live, child) = subagent_with_open_tool().await;
        let (tx, rx) = tokio::sync::mpsc::channel(8);
        tx.send(DriverEvent::Exited { code: Some(1), error: Some("process died".into()) }).await.unwrap();
        drop(tx);
        fixture.orchestrator.clone().pump(thread.id, live, rx).await;

        let after = child_of(&fixture, thread.id, "task-1");
        assert_eq!(after.status, ThreadStatus::Failed);
        let info = after.subagent.unwrap();
        assert_eq!(info.status, RuntimeTaskStatus::Failed);
        assert_eq!(info.result.as_deref(), Some(super::open_work::AGENT_EXITED));
        assert!(tool_completions(&fixture, child.id).iter().any(|(call, output, is_error, unknown)| call == "child-read"
            && *is_error
            && *unknown
            && output == super::open_work::AGENT_EXITED_TOOL));
        let tasks = fixture.store.runtime_tasks_for_thread(thread.id).unwrap();
        assert!(
            tasks
                .iter()
                .all(|task| task.status == RuntimeTaskStatus::Failed && task.detail.as_deref() == Some(super::open_work::AGENT_EXITED))
        );
        // The turn error names the exit and the unknown outcome.
        let failure = fixture.store.events_for_thread(thread.id).unwrap().into_iter().find_map(|event| match event.payload {
            EventPayload::TurnFailed { error, problem, .. } => Some((error, problem)),
            _ => None,
        });
        let (error, problem) = failure.expect("the exited turn failed");
        assert!(error.contains("The agent exited before") && error.contains("outcome is unknown"), "{error}");
        let hint = problem.and_then(|problem| problem.hint).unwrap_or_default();
        assert!(hint.contains("outcome is unknown"), "{hint}");
    }

    #[tokio::test]
    async fn a_full_shutdown_writes_no_guessed_settlement_for_the_next_start() {
        let (fixture, thread, live, child) = subagent_with_open_tool().await;
        fixture.orchestrator.begin_shutdown();
        let (tx, rx) = tokio::sync::mpsc::channel(8);
        tx.send(DriverEvent::Exited { code: Some(1), error: Some("stopped with the daemon".into()) }).await.unwrap();
        drop(tx);
        fixture.orchestrator.clone().pump(thread.id, live, rx).await;

        // The root turn ends as interrupted; the subagent record and its tool
        // call are untouched, so the next start records the unknown outcome.
        let root_events = fixture.store.events_for_thread(thread.id).unwrap();
        assert!(!root_events.iter().any(|event| matches!(event.payload, EventPayload::TurnFailed { .. })));
        assert!(
            root_events
                .iter()
                .any(|event| matches!(event.payload, EventPayload::TurnCompleted { stop_reason: StopReason::Interrupted, .. }))
        );
        let during = child_of(&fixture, thread.id, "task-1");
        assert_eq!(during.status, ThreadStatus::Running);
        assert_eq!(during.subagent.unwrap().status, RuntimeTaskStatus::Running);
        assert!(tool_completions(&fixture, child.id).is_empty());
        assert!(fixture.store.runtime_tasks_for_thread(thread.id).unwrap().iter().all(|task| task.status.is_active()));

        fixture.orchestrator.recover_after_restart().await.unwrap();
        let after = child_of(&fixture, thread.id, "task-1");
        assert_eq!(after.status, ThreadStatus::Idle);
        assert_eq!(after.subagent.unwrap().status, RuntimeTaskStatus::Interrupted);
        assert!(tool_completions(&fixture, child.id).iter().any(|(call, output, is_error, unknown)| call == "child-read"
            && *is_error
            && *unknown
            && output == super::open_work::RESTART_TOOL_UNKNOWN));
    }

    fn seed_raw_event(fixture: &Fixture, thread_id: ThreadId, kind: &str, payload: &str) {
        let conn = rusqlite::Connection::open(fixture.root.join("state.sqlite")).unwrap();
        conn.execute(
            "INSERT INTO events(thread_id, turn_id, at, kind, payload) VALUES (?1, ?2, '2026-10-01T00:00:00Z', ?3, ?4)",
            rusqlite::params![thread_id.to_string(), Uuid::now_v7().to_string(), kind, payload],
        )
        .unwrap();
    }

    fn raw_events(fixture: &Fixture, thread_id: ThreadId) -> Vec<(String, String)> {
        let conn = rusqlite::Connection::open(fixture.root.join("state.sqlite")).unwrap();
        let mut stmt = conn.prepare("SELECT kind, payload FROM events WHERE thread_id = ?1 ORDER BY seq").unwrap();
        stmt.query_map([thread_id.to_string()], |row| Ok((row.get(0)?, row.get(1)?))).unwrap().collect::<Result<Vec<_>, _>>().unwrap()
    }

    fn healthy_running_thread(fixture: &Fixture) -> Thread {
        let thread = fixture.thread(ThreadStatus::Running);
        fixture
            .orchestrator
            .emit(
                thread.id,
                Some(Uuid::now_v7()),
                EventPayload::TurnStarted {
                    message_id: Uuid::now_v7(),
                    message: UserMessage::text("hello"),
                    interaction_mode: Default::default(),
                },
            )
            .unwrap();
        thread
    }

    #[tokio::test]
    async fn a_damaged_running_thread_does_not_block_restart_recovery() {
        let fixture = Fixture::on_disk();
        let healthy = healthy_running_thread(&fixture);
        let damaged = fixture.thread(ThreadStatus::Running);
        seed_raw_event(&fixture, damaged.id, "provider_notice", r#"{"kind":"provider_notice"}"#);
        let before = raw_events(&fixture, damaged.id);

        fixture.orchestrator.recover_after_restart().await.unwrap();

        assert_eq!(fixture.store.thread_get(healthy.id).unwrap().unwrap().status, ThreadStatus::Idle);
        let healthy_kinds: Vec<_> = fixture.store.events_for_thread(healthy.id).unwrap().iter().map(|event| event.payload.kind()).collect();
        assert!(healthy_kinds.contains(&"turn_completed") && healthy_kinds.contains(&"provider_notice"), "{healthy_kinds:?}");
        let marked = fixture.store.thread_get(damaged.id).unwrap().unwrap();
        assert_eq!(marked.status, ThreadStatus::Failed);
        assert_eq!(marked.problem, Some(ThreadProblem::StoredEventUnreadable));
        assert_eq!(raw_events(&fixture, damaged.id), before, "damaged rows stay byte-identical");
        assert!(fixture.store.events_for_thread(damaged.id).is_err(), "nothing was silently dropped or rewritten");

        // A second start appends nothing to the damaged log either.
        fixture.orchestrator.recover_after_restart().await.unwrap();
        assert_eq!(raw_events(&fixture, damaged.id), before);
        let marked = fixture.store.thread_get(damaged.id).unwrap().unwrap();
        assert_eq!(marked.status, ThreadStatus::Failed);
        assert_eq!(marked.problem, Some(ThreadProblem::StoredEventUnreadable));
    }

    #[tokio::test]
    async fn a_damaged_record_thread_does_not_block_restart_recovery() {
        let fixture = Fixture::on_disk();
        let healthy = healthy_running_thread(&fixture);
        let mut record = fixture.thread(ThreadStatus::Idle);
        record.inbound = Some(Box::new(InboundInfo {
            machine_id: Uuid::now_v7().to_string(),
            thread_id: Uuid::now_v7(),
            title: "Parent on caller".into(),
        }));
        fixture.store.thread_upsert(&record).unwrap();
        seed_raw_event(&fixture, record.id, "provider_notice", r#"{"kind":"provider_notice"}"#);
        let before = raw_events(&fixture, record.id);

        fixture.orchestrator.recover_after_restart().await.unwrap();

        assert_eq!(fixture.store.thread_get(healthy.id).unwrap().unwrap().status, ThreadStatus::Idle);
        let marked = fixture.store.thread_get(record.id).unwrap().unwrap();
        assert_eq!(marked.status, ThreadStatus::Failed);
        assert_eq!(marked.problem, Some(ThreadProblem::StoredEventUnreadable));
        assert_eq!(raw_events(&fixture, record.id), before);
    }

    #[tokio::test]
    async fn damaged_idle_and_archived_threads_are_marked_by_the_whole_store_scan() {
        let fixture = Fixture::on_disk();
        let healthy = healthy_running_thread(&fixture);
        let idle = fixture.thread(ThreadStatus::Idle);
        seed_raw_event(&fixture, idle.id, "provider_notice", r#"{"kind":"provider_notice"}"#);
        let idle_before = raw_events(&fixture, idle.id);
        let archived = fixture.thread(ThreadStatus::Archived);
        seed_raw_event(&fixture, archived.id, "provider_notice", r#"{"kind":"provider_notice"}"#);
        let archived_before = raw_events(&fixture, archived.id);

        fixture.orchestrator.recover_after_restart().await.unwrap();

        assert_eq!(fixture.store.thread_get(healthy.id).unwrap().unwrap().status, ThreadStatus::Idle);
        let marked_idle = fixture.store.thread_get(idle.id).unwrap().unwrap();
        assert_eq!(marked_idle.status, ThreadStatus::Failed);
        assert_eq!(marked_idle.problem, Some(ThreadProblem::StoredEventUnreadable));
        assert_eq!(raw_events(&fixture, idle.id), idle_before);
        let marked_archived = fixture.store.thread_get(archived.id).unwrap().unwrap();
        assert_eq!(marked_archived.status, ThreadStatus::Archived, "archived stays archived");
        assert_eq!(marked_archived.problem, Some(ThreadProblem::StoredEventUnreadable));
        assert_eq!(raw_events(&fixture, archived.id), archived_before);
    }

    #[tokio::test]
    async fn damaged_threads_sealed_by_an_old_checkpoint_are_marked_then_heal() {
        let fixture = Fixture::on_disk();
        let idle = fixture.thread(ThreadStatus::Idle);
        seed_raw_event(&fixture, idle.id, "provider_notice", r#"{"kind":"provider_notice"}"#);
        let archived = fixture.thread(ThreadStatus::Archived);
        seed_raw_event(&fixture, archived.id, "provider_notice", r#"{"kind":"provider_notice"}"#);
        let kept_archived = fixture.thread(ThreadStatus::Archived);
        seed_raw_event(&fixture, kept_archived.id, "provider_notice", r#"{"kind":"provider_notice"}"#);
        // Seal the logs the way the old build did: a v1 checkpoint whose
        // fingerprint covers shape only, not whether payloads decode. The
        // first start on this build must validate them anyway.
        for thread in [&idle, &archived, &kept_archived] {
            let log = fixture.store.event_log_fingerprint(thread.id).unwrap();
            let fingerprint = format!("{log}|{:?}|-|-", thread.status);
            fixture.store.meta_set(&format!("open_work_reconcile:v1:{}", thread.id), &fingerprint).unwrap();
        }

        fixture.orchestrator.recover_after_restart().await.unwrap();

        let marked_idle = fixture.store.thread_get(idle.id).unwrap().unwrap();
        assert_eq!(marked_idle.status, ThreadStatus::Failed);
        assert_eq!(marked_idle.problem, Some(ThreadProblem::StoredEventUnreadable));
        let marked_archived = fixture.store.thread_get(archived.id).unwrap().unwrap();
        assert_eq!(marked_archived.status, ThreadStatus::Archived);
        assert_eq!(marked_archived.problem, Some(ThreadProblem::StoredEventUnreadable));

        // Unarchiving the marked thread leaves it Idle with the marker.
        // A later build that can decode the rows again must heal that
        // state too, instead of checkpointing the clean log with the
        // marker stuck on.
        assert!(fixture.store.thread_unarchive(archived.id, chrono::Utc::now()).unwrap());
        let unarchived = fixture.store.thread_get(archived.id).unwrap().unwrap();
        assert_eq!(unarchived.status, ThreadStatus::Idle);
        assert_eq!(unarchived.problem, Some(ThreadProblem::StoredEventUnreadable));

        // A later build that can decode the rows again heals all three on
        // the next start: markers cleared, idle and unarchived back to
        // Idle, the one left archived stays archived.
        let conn = rusqlite::Connection::open(fixture.root.join("state.sqlite")).unwrap();
        conn.execute(
            "UPDATE events SET payload = ?1 WHERE kind = 'provider_notice'",
            [r#"{"kind":"provider_notice","level":"info","text":"readable again"}"#],
        )
        .unwrap();
        drop(conn);
        fixture.orchestrator.recover_after_restart().await.unwrap();

        let healed_idle = fixture.store.thread_get(idle.id).unwrap().unwrap();
        assert_eq!(healed_idle.status, ThreadStatus::Idle);
        assert_eq!(healed_idle.problem, None);
        let healed_unarchived = fixture.store.thread_get(archived.id).unwrap().unwrap();
        assert_eq!(healed_unarchived.status, ThreadStatus::Idle);
        assert_eq!(healed_unarchived.problem, None);
        let healed_archived = fixture.store.thread_get(kept_archived.id).unwrap().unwrap();
        assert_eq!(healed_archived.status, ThreadStatus::Archived);
        assert_eq!(healed_archived.problem, None);
    }

    #[tokio::test]
    async fn a_malformed_tool_call_row_does_not_block_restart_recovery() {
        let fixture = Fixture::on_disk();
        let healthy = healthy_running_thread(&fixture);
        let damaged = fixture.thread(ThreadStatus::Running);
        // Expression indexes reject malformed JSON on insert; damage like
        // this arrives by corruption, so drop them to seed the row.
        let conn = rusqlite::Connection::open(fixture.root.join("state.sqlite")).unwrap();
        conn.execute_batch("DROP INDEX artifact_calls; DROP INDEX tool_start_identity;").unwrap();
        drop(conn);
        seed_raw_event(&fixture, damaged.id, "tool_call_started", "{not json");
        let before = raw_events(&fixture, damaged.id);

        fixture.orchestrator.recover_after_restart().await.unwrap();

        assert_eq!(fixture.store.thread_get(healthy.id).unwrap().unwrap().status, ThreadStatus::Idle);
        let marked = fixture.store.thread_get(damaged.id).unwrap().unwrap();
        assert_eq!(marked.status, ThreadStatus::Failed);
        assert_eq!(marked.problem, Some(ThreadProblem::StoredEventUnreadable));
        assert_eq!(raw_events(&fixture, damaged.id), before);
    }

    #[test]
    fn recovery_failure_summary_never_echoes_stored_content() {
        let sentinel = "sentinel-secret-value";
        let decode = serde_json::from_str::<EventPayload>(&format!(r#"{{"kind":"provider_notice","level":"{sentinel}"}}"#)).unwrap_err();
        let error = anyhow::Error::from(decode);
        assert!(super::is_decode_failure(&error));
        let summary = super::recovery_failure(&error);
        assert!(summary.contains("line") && summary.contains("column"), "{summary}");
        assert!(!summary.contains(sentinel), "{summary}");

        let other = anyhow::anyhow!("boom with {sentinel}");
        assert!(!super::is_decode_failure(&other));
        assert!(!super::recovery_failure(&other).contains(sentinel));
    }

    include!("orchestrator/antigravity_tests.rs");
    include!("orchestrator/stale_stop_tests.rs");
    include!("orchestrator/model_catalog_tests.rs");
    include!("orchestrator/acp_agent_tests.rs");
    include!("orchestrator/delegation_tests.rs");
    include!("orchestrator/remote_delegation_tests.rs");
    include!("orchestrator/provision_tests.rs");
    include!("orchestrator/inbound_tests.rs");
    include!("orchestrator/thread_rename_tests.rs");
    include!("orchestrator/fork_tests.rs");
    include!("orchestrator/move_tests.rs");
    include!("orchestrator/group_transfer_tests.rs");
    include!("orchestrator/federated_tools_tests.rs");
    include!("orchestrator/child_questions_tests.rs");
    include!("orchestrator/idle_compaction_flow_tests.rs");
    include!("orchestrator/background_compaction_flow_tests.rs");
    include!("orchestrator/secret_tests.rs");
    include!("orchestrator/pi_sessions_tests.rs");
    include!("orchestrator/request_tests.rs");
    include!("orchestrator/browser_open_tests.rs");
    include!("orchestrator/lead_git_tests.rs");
    include!("orchestrator/group_git_tests.rs");
    include!("orchestrator/diff_sources_tests.rs");
    include!("orchestrator/group_pr_tests.rs");
    include!("orchestrator/pull_links_tests.rs");
    include!("orchestrator/capabilities_tests.rs");
    include!("orchestrator/lead_tests.rs");
    include!("orchestrator/change_report_tests.rs");
    include!("orchestrator/lead_setup_tests.rs");
    include!("orchestrator/messaging_tests.rs");
    include!("orchestrator/account_tests.rs");
    include!("orchestrator/account_switch_tests.rs");
    include!("orchestrator/worktree_tests.rs");
    include!("orchestrator/schedules_tests.rs");
    include!("orchestrator/schedules_remote_tests.rs");
    include!("orchestrator/older_tests.rs");
    include!("orchestrator/project_clone_tests.rs");
    include!("orchestrator/turn_recap_tests.rs");
    include!("orchestrator/archive_cascade_tests.rs");
    include!("orchestrator/snooze_tests.rs");
    include!("orchestrator/pals_tests.rs");
    include!("orchestrator/pal_groups_tests.rs");
    include!("orchestrator/thread_pals_tests.rs");
    include!("orchestrator/pal_learning_tests.rs");
    include!("orchestrator/pal_transfer_tests.rs");
    include!("orchestrator/pal_channels_tests.rs");
    include!("orchestrator/diff_layout_tests.rs");
    include!("orchestrator/branch_notice_tests.rs");
    include!("orchestrator/tags_tests.rs");
    include!("orchestrator/subagent_messaging_tests.rs");
    include!("orchestrator/full_access_tests.rs");
    include!("orchestrator/interaction_mode_tests.rs");
    include!("orchestrator/goal_tests.rs");
    include!("orchestrator/groups_tests.rs");
    include!("orchestrator/project_map_tests.rs");
    include!("orchestrator/rotation_tests.rs");
    include!("orchestrator/media_tests.rs");
    include!("orchestrator/claude_session_tests.rs");
    include!("orchestrator/expired_login_tests.rs");
    include!("orchestrator/network_edge_tests.rs");
    include!("orchestrator/session_clear_tests.rs");
    include!("orchestrator/oversized_tests.rs");
    include!("orchestrator/rewind_tests.rs");
    include!("orchestrator/fork_turn_tests.rs");
    include!("orchestrator/recap_tests.rs");
    include!("orchestrator/harness_switch_tests.rs");
    include!("orchestrator/model_identity_tests.rs");
    include!("orchestrator/keep_awake_work_tests.rs");
    include!("orchestrator/queue_hold_tests.rs");
    include!("orchestrator/prewarm_tests.rs");
}
