//! Method dispatch. Handlers parse typed parameters and enforce resource guards through
//! `policy`; the connection layer checks method scopes before dispatch.

use koko_protocol::methods::*;
use koko_protocol::process::NoWindow;
use koko_protocol::*;
use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::Value;

use crate::policy::*;
use crate::problem::internal_rpc as internal;
use crate::state::AppState;
use crate::ws::ConnectionCtx;
use machine::{dispatch_part_17, dispatch_part_utilities};
use pal_channels::dispatch_part_pal_channels;
use pal_group_conversations::dispatch_part_pal_group_conversations;
use pal_learning::dispatch_part_pal_learning;
use pal_transfer::dispatch_part_pal_transfer;
use pals::dispatch_part_pals;

mod machine;
mod pal_channels;
mod pal_group_conversations;
mod pal_learning;
mod pal_transfer;
mod pals;

/// Dispatch with exactly-once semantics when the request carries a
/// command id: a resend replays the original outcome instead of running
/// the handler again. Authorization already ran in the connection layer,
/// so a replay never answers a caller who lost the scope.
pub async fn dispatch_with_command(
    state: &AppState,
    ctx: &ConnectionCtx,
    command_id: Option<&str>,
    method: &str,
    params: Value,
) -> Result<Value, RpcError> {
    if command_id.is_none() || !koko_protocol::is_mutating_method(method) {
        return dispatch(state, ctx, method, params).await;
    }
    crate::command_ledger::run(&state.store, &state.commands_in_flight, &ctx.principal, command_id, method, &params, || {
        dispatch(state, ctx, method, params.clone())
    })
    .await
}

/// Every RPC method's handler. The match below is one large future (each arm's await state is
/// laid out inline), so it lives on the heap: callers and tests keep a small stack frame.
pub async fn dispatch(state: &AppState, ctx: &ConnectionCtx, method: &str, params: Value) -> Result<Value, RpcError> {
    // Repo identity refresh publishes projects.changed. Resolve a newly identified clone before clients read its next projection.
    if matches!(method, ProjectsList::NAME | MachinesInfo::NAME) {
        crate::network::spaces::reconcile(state).await;
    }
    if matches!(method, NetworkAdd::NAME | NetworkJoin::NAME | NetworkMerge::NAME)
        || (method == NetworkSetEnabled::NAME && params.get("enabled").and_then(Value::as_bool) == Some(true))
    {
        let _guard = state.network.spaces_lock.lock().await;
        crate::network::spaces::prefer_local(state).map_err(RpcError::internal)?;
    }
    // Serialize user writes with replica ingestion; capture only fields touched by the mutation.
    let replicated = matches!(method, SpacesCreate::NAME | SpacesUpdate::NAME | SpacesDelete::NAME | SpacesReorder::NAME)
        || (method == ProjectsUpdate::NAME && params.get("space_id").is_some());
    if replicated {
        let _guard = state.network.spaces_lock.lock().await;
        crate::network::spaces::prepare(state).map_err(RpcError::internal)?;
        let before = state.store.spaces_list().map_err(RpcError::internal)?;
        let project = if method == ProjectsUpdate::NAME {
            params.get("project_id").cloned().and_then(|v| serde_json::from_value(v).ok())
        } else {
            None
        };
        let result = Box::pin(dispatch_method(state, ctx, method, params)).await?;
        crate::network::spaces::record(state, &before, project).map_err(RpcError::internal)?;
        return Ok(result);
    }
    Box::pin(dispatch_method(state, ctx, method, params)).await
}

/// Every RPC method's handler, in slices. One match over every method is one frame of well over
/// a megabyte in an unoptimized build (nothing is shared between arms), and a test thread has
/// two. Each part answers the methods it knows, and leaves the params in `slot` for the next part
/// when the method is not its own; the last part reports an unknown method.
async fn dispatch_method(state: &AppState, ctx: &ConnectionCtx, method: &str, params: Value) -> Result<Value, RpcError> {
    let mut slot = Some(params);
    macro_rules! try_parts {
        ($($part:ident),+ ; $last:ident) => {{
            $(
                let result = $part(state, ctx, method, &mut slot).await;
                if slot.is_none() {
                    return result;
                }
            )+
            $last(state, ctx, method, &mut slot).await
        }};
    }
    try_parts!(dispatch_part_1, dispatch_part_2, dispatch_part_3, dispatch_part_4, dispatch_part_5, dispatch_part_6, dispatch_part_7, dispatch_part_8, dispatch_part_9, dispatch_part_10, dispatch_part_11, dispatch_part_12, dispatch_part_13, dispatch_part_14, dispatch_part_15, dispatch_part_pals, dispatch_part_pal_channels, dispatch_part_pal_group_conversations, dispatch_part_pal_learning, dispatch_part_pal_transfer, dispatch_part_utilities, dispatch_part_16; dispatch_part_17)
}

async fn dispatch_part_1(state: &AppState, ctx: &ConnectionCtx, method: &str, slot: &mut Option<Value>) -> Result<Value, RpcError> {
    let params = slot.take().unwrap_or_default();
    match method {
        DaemonInfoMethod::NAME => {
            let info = DaemonInfo {
                version: env!("CARGO_PKG_VERSION").to_string(),
                protocol_version: PROTOCOL_VERSION,
                environment_id: state.environment_id.clone(),
                hostname: hostname(),
                os: std::env::consts::OS.to_string(),
                arch: std::env::consts::ARCH.to_string(),
                data_dir: state.paths.root.display().to_string(),
                scopes: ctx.principal.scopes.clone(),
                started_at: state.started_at,
                machine_id: state.environment_id.clone(),
                network_protocol: NETWORK_PROTOCOL,
                features: {
                    let mut features = state.network.features();
                    features.push(koko_protocol::features::ANTIGRAVITY_ACCOUNTS_V1.to_string());
                    features.push(koko_protocol::features::ACCOUNTS_SHARED_V1.to_string());
                    features.push(koko_protocol::features::SESSION_CLEAR_V1.to_string());
                    features.push(koko_protocol::features::THREAD_ASIDE_V1.to_string());
                    features.push(koko_protocol::features::THREAD_SUGGEST_REPLIES_V1.to_string());
                    features.push(koko_protocol::features::QUEUE_EDIT_LOCK_V1.to_string());
                    features.push(koko_protocol::features::QUEUE_HOLD_V1.to_string());
                    features.push(koko_protocol::features::QUEUE_PAUSE_V1.to_string());
                    features.push(koko_protocol::features::HARNESS_UPDATE_CONTROL_V1.to_string());
                    features.push(koko_protocol::features::PAL_QUEUE_JOIN_V1.to_string());
                    features.push(koko_protocol::features::TERMINAL_VISIBILITY_V1.to_string());
                    features.push(koko_protocol::features::ACCOUNT_WAIT_CONTINUE_V1.to_string());
                    features.push(koko_protocol::features::ACP_AGENTS_V1.to_string());
                    features.push(koko_protocol::features::FILES_THREAD_ROOT_V1.to_string());
                    features.push(koko_protocol::features::FILES_SEARCH_CONTENT_V1.to_string());
                    features.push(koko_protocol::features::PROJECT_ROOTS_V1.to_string());
                    features.push(koko_protocol::features::PROJECTS_CLONE_V1.to_string());
                    features.push(koko_protocol::features::PROJECT_ROOTS_FILES_V1.to_string());
                    features.push(koko_protocol::features::PROJECT_ROOTS_GIT_V1.to_string());
                    features.push(koko_protocol::features::PROJECT_ROOTS_LOCATE_V1.to_string());
                    features.push(koko_protocol::features::PROJECT_ROOTS_EXISTING_PROJECT_V1.to_string());
                    features.push(koko_protocol::features::PROJECT_ROOTS_PULL_REQUEST_V1.to_string());
                    features.push(koko_protocol::features::PROJECT_ROOTS_GIT_ACTIONS_V1.to_string());
                    features.push(koko_protocol::features::PROJECT_ROOTS_LOCATE_MAIN_V1.to_string());
                    features.push(koko_protocol::features::STORAGE_WORKTREES_V1.to_string());
                    features.push(koko_protocol::features::PROJECT_ROOTS_GIT_HISTORY_V1.to_string());
                    features.push(koko_protocol::features::TERMINALS_ACTIVITY_V1.to_string());
                    features.push(koko_protocol::features::GIT_PUSH_CANCEL_V1.to_string());
                    features.push(koko_protocol::features::GIT_SWITCH_BRANCH_V1.to_string());
                    features.push(koko_protocol::features::WORKTREE_MERGE_V1.to_string());
                    features.push(koko_protocol::features::COMMAND_ID_V1.to_string());
                    features.push(koko_protocol::features::THREAD_GOAL_V1.to_string());
                    features.push(koko_protocol::features::THREAD_SWARM_V1.to_string());
                    features.push(koko_protocol::features::THREAD_PAL_MENTIONS_V1.to_string());
                    features
                },
            };
            ok(info)
        }
        DaemonActivityMethod::NAME => ok(crate::maintenance::activity(state).await.map_err(internal)?),
        StorageStatsGet::NAME => ok(crate::storage::stats(state).await.map_err(internal)?),
        AssetsPin::NAME => {
            let p: AssetsPinParams = parse(params)?;
            // A draft holds a handful of attachments; cap the list so one
            // call cannot pin the whole store.
            if p.asset_ids.len() > 256 {
                return Err(RpcError::invalid_params("too many asset ids to pin"));
            }
            state.store.asset_pin(&p.asset_ids).map_err(internal)?;
            ok(Empty {})
        }
        StorageReclaim::NAME => ok(crate::storage::reclaim(state).await?),
        StorageWorktrees::NAME => {
            let p: StorageWorktreesParams = parse(params)?;
            if let Some(project_id) = p.project_id {
                require_project(&ctx.principal, project_id)?;
            }
            let allowed = ctx.principal.allowed_projects.as_deref();
            ok(crate::storage_worktrees::list(state, p.project_id, allowed).await.map_err(internal)?)
        }
        StorageWorktreesFree::NAME => {
            let p: StorageWorktreesFreeParams = parse(params)?;
            if let Some(project_id) = p.project_id {
                require_project(&ctx.principal, project_id)?;
            }
            let allowed = ctx.principal.allowed_projects.as_deref();
            ok(crate::storage_worktrees::free(state, p, allowed).await.map_err(bad)?)
        }
        DiagnosticsUnrecognized::NAME => ok(UnrecognizedEvents {
            entries: koko_drivers::diagnostics::unrecognized_snapshot()
                .into_iter()
                .map(|entry| UnrecognizedEventEntry {
                    harness: entry.harness,
                    native_type: entry.native_type,
                    count: entry.count,
                    first_seen: entry.first_seen,
                    last_seen: entry.last_seen,
                    samples: entry.samples,
                })
                .collect(),
            pumps: state.orchestrator.pump_health_diagnostics().await,
        }),
        DiagnosticsClear::NAME => {
            koko_drivers::diagnostics::clear_unrecognized();
            ok(Empty {})
        }
        DaemonShutdown::NAME => {
            if !crate::auth::is_bootstrap(state, &ctx.principal) {
                return Err(RpcError::new(codes::FORBIDDEN, "daemon shutdown requires the local bootstrap client"));
            }
            let shutdown = state.shutdown.clone();
            tokio::spawn(async move {
                // Let the response reach the desktop before closing every socket.
                tokio::time::sleep(std::time::Duration::from_millis(50)).await;
                shutdown.cancel();
            });
            ok(Empty {})
        }
        DaemonDrain::NAME => {
            if !crate::auth::is_bootstrap(state, &ctx.principal) {
                return Err(RpcError::new(codes::FORBIDDEN, "daemon drain requires the local bootstrap client"));
            }
            let p: DaemonDrainParams = parse_or_default(params)?;
            let timeout = p.timeout_ms.map(std::time::Duration::from_millis).unwrap_or(crate::drain::DEFAULT_TIMEOUT);
            ok(crate::drain::drain(state, p.reason.as_deref().unwrap_or("a restart"), timeout).await)
        }
        DaemonDrainCancel::NAME => {
            if !crate::auth::is_bootstrap(state, &ctx.principal) {
                return Err(RpcError::new(codes::FORBIDDEN, "daemon drain requires the local bootstrap client"));
            }
            ok(crate::drain::cancel(state).await)
        }
        SessionsList::NAME => {
            let p: SessionsListParams = parse(params)?;
            if let Some(id) = p.project_id {
                require_project(&ctx.principal, id)?;
            } else if ctx.principal.allowed_projects.is_some() {
                return Err(RpcError::forbidden("project access restricted"));
            }
            let cwd = match p.project_id {
                Some(id) => Some(std::path::PathBuf::from(
                    state.store.project_get(id).map_err(internal)?.ok_or_else(|| RpcError::not_found("project"))?.path,
                )),
                None => None,
            };
            let snapshot = state.settings.get();
            let raw_provider = snapshot.providers.get(&p.provider).cloned().unwrap_or_default();
            let instance = crate::provider_accounts::resolve(&raw_provider, cwd.as_deref().and_then(|path| path.to_str()), None);
            let settings = crate::settings::provider_settings(&snapshot, p.provider, cwd.as_deref().and_then(|p| p.to_str()));
            let context = koko_drivers::ProbeContext { binary: settings.binary.map(std::path::PathBuf::from), cwd, env: settings.env };
            let driver = state.drivers.get(p.provider).ok_or_else(|| RpcError::not_found("harness"))?;
            let mut result = state
                .session_picker
                .list(driver.as_ref(), &context, (p.project_id, &instance), p.cursor.as_deref(), p.query.as_deref().unwrap_or(""))
                .await
                .map_err(|e| bad(e.into()))?;
            if !result.sessions.is_empty() {
                let store = state.store.clone();
                result.sessions = tokio::task::spawn_blocking(move || {
                    crate::pi_sessions::mark_imported(&store, p.provider, &instance, &mut result.sessions)?;
                    Ok::<_, anyhow::Error>(result.sessions)
                })
                .await
                .map_err(internal)?
                .map_err(internal)?;
            }
            ok(result)
        }
        SessionsResume::NAME => {
            let p: SessionsResumeParams = parse(params)?;
            if let Some(id) = p.project_id {
                require_project(&ctx.principal, id)?;
            } else if ctx.principal.allowed_projects.is_some() {
                return Err(RpcError::forbidden("project access restricted"));
            }
            ok(state.orchestrator.resume_external_session(p).await.map_err(bad)?)
        }
        SessionsScanProjects::NAME => {
            if ctx.principal.allowed_projects.is_some() {
                return Err(RpcError::forbidden("project access restricted"));
            }
            ok(state.session_imports.start_scan(state, parse_or_default(params)?))
        }
        SessionsScanGet::NAME => {
            if ctx.principal.allowed_projects.is_some() {
                return Err(RpcError::forbidden("project access restricted"));
            }
            let p: SessionsScanRef = parse(params)?;
            ok(state.session_imports.scan_get(&p.scan_id).ok_or_else(|| RpcError::not_found("scan"))?)
        }
        SessionsScanCancel::NAME => {
            if ctx.principal.allowed_projects.is_some() {
                return Err(RpcError::forbidden("project access restricted"));
            }
            let p: SessionsScanRef = parse(params)?;
            ok(state.session_imports.scan_cancel(&p.scan_id).ok_or_else(|| RpcError::not_found("scan"))?)
        }
        SessionsImportAll::NAME => {
            if ctx.principal.allowed_projects.is_some() {
                return Err(RpcError::forbidden("project access restricted"));
            }
            ok(state.session_imports.start_import(state, parse(params)?).map_err(bad)?)
        }
        SessionsImportGet::NAME => {
            if ctx.principal.allowed_projects.is_some() {
                return Err(RpcError::forbidden("project access restricted"));
            }
            let p: SessionsImportRef = parse(params)?;
            ok(state.session_imports.import_get(&p.job_id).ok_or_else(|| RpcError::not_found("import job"))?)
        }
        _ => {
            *slot = Some(params);
            Err(RpcError::method_not_found(method))
        }
    }
}

async fn dispatch_part_2(state: &AppState, ctx: &ConnectionCtx, method: &str, slot: &mut Option<Value>) -> Result<Value, RpcError> {
    let params = slot.take().unwrap_or_default();
    match method {
        SessionsImportCancel::NAME => {
            if ctx.principal.allowed_projects.is_some() {
                return Err(RpcError::forbidden("project access restricted"));
            }
            let p: SessionsImportRef = parse(params)?;
            ok(state.session_imports.import_cancel(&p.job_id).ok_or_else(|| RpcError::not_found("import job"))?)
        }
        PickerRefusalsGet::NAME => {
            let p: PickerRefusalsParams = parse(params)?;
            ok(state.orchestrator.picker_refusals(p).map_err(bad)?)
        }
        ProvidersList::NAME => {
            let p: ProvidersListParams = parse_or_default(params)?;
            if let Some(project_id) = p.project_id {
                require_project(&ctx.principal, project_id)?;
            }
            let cwd = p
                .project_id
                .map(|project_id| {
                    state
                        .store
                        .project_get(project_id)
                        .map_err(internal)?
                        .map(|project| std::path::PathBuf::from(project.path))
                        .ok_or_else(|| RpcError::not_found("project"))
                })
                .transpose()?;
            let settings = state.settings.get();
            let coordinator_mcp_servers = [ProviderKind::ClaudeCode, ProviderKind::Opencode, ProviderKind::Pi, ProviderKind::Omp]
                .into_iter()
                .filter_map(|kind| {
                    let provider = crate::settings::provider_settings(&settings, kind, cwd.as_deref().and_then(|p| p.to_str()));
                    let mut names = std::collections::BTreeSet::new();
                    for instance in std::iter::once("default").chain(provider.accounts.keys().map(String::as_str)) {
                        let Ok(env) = crate::provider_accounts::environment(&provider, kind, instance) else { continue };
                        let context = koko_drivers::ProbeContext { binary: None, cwd: cwd.clone(), env };
                        names.extend(koko_drivers::coordinator_mcp::servers(kind, &context).into_keys());
                    }
                    let names: Vec<_> = names.into_iter().collect();
                    (!names.is_empty()).then_some((kind, names))
                })
                .collect();
            let answer = crate::network::machine_info::provider_statuses(state, p.project_id, cwd, p.force_refresh).await;
            let mut providers = answer.providers;
            // ACP agents once one is added: a client that offers them is new enough to read the `acp` kind.
            let acp = crate::acp_agents::harness_status(state);
            if !acp.instances.is_empty() {
                providers.push(acp);
            }
            // Apply the preference to the reply, not the probe cache, so toggling never needs a new probe.
            let settings = state.settings.get();
            for provider in &mut providers {
                if settings.disabled_providers.contains(&provider.kind) {
                    provider.available = false;
                    provider.unavailable_reason = Some("Disabled in Settings › Agent providers.".into());
                }
            }
            ok(ProvidersListResult { providers, coordinator_mcp_servers, checked_at: answer.checked_at, refreshing: answer.refreshing })
        }
        AccountsCreate::NAME => ok(crate::provider_accounts::create(state, parse(params)?).map_err(bad)?),
        AccountsSignIn::NAME => ok(crate::provider_accounts::sign_in(state, parse(params)?).map_err(provider_err)?),
        AccountsCatalog::NAME => {
            let p: AccountsCatalogParams = parse(params)?;
            if let Some(pid) = p.project_id {
                require_project(&ctx.principal, pid)?;
            }
            ok(crate::provider_accounts::catalog(state, p).await.map_err(provider_err)?)
        }
        AccountsUsage::NAME => ok(crate::provider_accounts::usage(state, parse(params)?).await.map_err(provider_err)?),
        AccountsList::NAME => ok(crate::provider_accounts::list(state, parse_or_default(params)?).await.map_err(bad)?),
        AccountsLoginStart::NAME => {
            let p: AccountLoginStartParams = parse(params)?;
            // Codex listens for its browser on one fixed port: a handoff still holding it here lets go first.
            if p.kind == ProviderKind::Codex && p.mode == AccountLoginMode::Browser {
                crate::login_handoff::release_port(crate::login_handoff::CODEX_CALLBACK_PORT).await;
            }
            ok(state.account_logins.start(state, p).await.map_err(bad)?)
        }
        AccountsLoginGet::NAME => {
            let p: AccountLoginIdParams = parse(params)?;
            let login = state.account_logins.get(&p.id).map_err(bad)?;
            ok(if ctx.principal.has(Scope::AccountsWrite) { login } else { crate::account_login::for_observer(login) })
        }
        AccountsLoginInput::NAME => {
            let p: AccountLoginInputParams = parse(params)?;
            ok(state.account_logins.input(&p.id, p.code).await.map_err(bad)?)
        }
        _ => {
            *slot = Some(params);
            Err(RpcError::method_not_found(method))
        }
    }
}

async fn dispatch_part_3(state: &AppState, ctx: &ConnectionCtx, method: &str, slot: &mut Option<Value>) -> Result<Value, RpcError> {
    let params = slot.take().unwrap_or_default();
    match method {
        AccountsLoginCancel::NAME => {
            let p: AccountLoginIdParams = parse(params)?;
            ok(state.account_logins.cancel(state, &p.id).await.map_err(bad)?)
        }
        AccountsLoginFinish::NAME => ok(state.account_logins.finish(state, parse(params)?).await.map_err(bad)?),
        AccountsLoginHandoff::NAME => ok(crate::login_handoff::start(state, parse(params)?).await?),
        RequestsLoginHandoff::NAME => ok(crate::login_handoff::start_request(state, parse(params)?).await?),
        BrowserHandoff::NAME => ok(crate::login_handoff::start_browser(state, parse(params)?).await?),
        ThreadsBrowserResolve::NAME => {
            let p: ThreadsBrowserResolveParams = parse(params)?;
            require_thread_project(state, &ctx.principal, p.thread_id)?;
            state.orchestrator.resolve_browser_open(p.thread_id, p.request_id, p.outcome, p.opened_on).map_err(bad)?;
            ok(Empty {})
        }
        ThreadsBrowserCallback::NAME => {
            let p: ThreadsBrowserCallbackParams = parse(params)?;
            require_thread_project(state, &ctx.principal, p.thread_id)?;
            ok(state.orchestrator.browser_pasted_callback(p.thread_id, p.request_id, &p.address).await.map_err(bad)?)
        }
        AccountsLoginHandoffCancel::NAME => {
            let p: AccountLoginHandoffCancelParams = parse(params)?;
            crate::login_handoff::cancel(&p.login_id).await;
            ok(Empty {})
        }
        AccountsUpdate::NAME => ok(crate::provider_accounts::update(state, parse(params)?).await.map_err(bad)?),
        AccountsSignOut::NAME => {
            let p: AccountsSignOutParams = parse(params)?;
            if p.instance == "default" && !crate::auth::is_bootstrap(state, &ctx.principal) {
                return Err(RpcError::new(codes::FORBIDDEN, "signing out the local terminal account requires the local bootstrap client"));
            }
            ok(crate::provider_accounts::sign_out(state, p).await.map_err(bad)?)
        }
        AccountsOffers::NAME => ok(crate::accounts_offers::offers(state)),
        AccountsRemove::NAME => {
            crate::provider_accounts::remove(state, parse(params)?).await.map_err(bad)?;
            ok(Empty {})
        }
        ThreadsTargetGet::NAME => {
            let p: ThreadsInterruptParams = parse(params)?;
            require_thread_project(state, &ctx.principal, p.thread_id)?;
            ok(state.orchestrator.thread_target_fresh(p.thread_id).await.map_err(bad)?)
        }
        ThreadsTargetSet::NAME => {
            let p: ThreadTargetParams = parse(params)?;
            require_thread_project(state, &ctx.principal, p.thread_id)?;
            ok(state.orchestrator.set_thread_target(p).await.map_err(bad)?)
        }
        ThreadsTargetLapseArmed::NAME => {
            let p: ThreadTargetLapseParams = parse(params)?;
            require_thread_project(state, &ctx.principal, p.thread_id)?;
            ok(state.orchestrator.lapse_armed_switch(p).await.map_err(bad)?)
        }
        ThreadsPermissionsApply::NAME => {
            let p: ThreadsInterruptParams = parse(params)?;
            require_thread_project(state, &ctx.principal, p.thread_id)?;
            ok(state.orchestrator.apply_pending_permission(p.thread_id, true).await.map_err(provider_err)?)
        }
        ThreadsSwitchContinue::NAME => {
            let p: ThreadsSwitchContinueParams = parse(params)?;
            require_thread_project(state, &ctx.principal, p.thread_id)?;
            ok(state.orchestrator.switch_continue(p).await.map_err(provider_err)?)
        }
        HarnessUpdatesList::NAME => ok(HarnessUpdatesResult { updates: state.harness_updates.list() }),
        HelperModelsHealth::NAME => ok(state.orchestrator.helper_health().snapshot()),
        HarnessUpdatesRun::NAME => {
            let p: HarnessUpdateParams = parse(params)?;
            // A disabled or unconfigured agent is refused here, and again
            // when a queued update actually starts (it may be disabled
            // while waiting); an update already running is refused too.
            let settings = state.settings.get();
            let binary = settings.providers.get(&p.kind).and_then(|config| config.binary.clone()).map(std::path::PathBuf::from);
            if settings.disabled_providers.contains(&p.kind) || (binary.is_none() && koko_drivers::binary::resolve(p.kind, None).is_err()) {
                return Err(bad(crate::orchestrator::AgentUpdateRefused::Disabled { kind: p.kind }.into()));
            }
            let record = state.harness_updates.request(&state.store, p.kind).map_err(|refused| bad(refused.into()))?;
            crate::harness_updates::spawn_tick(state);
            ok(record)
        }
        HarnessUpdatesCheck::NAME => {
            let unreachable = crate::harness_updates::check_now(state).await;
            ok(HarnessUpdatesCheckResult { updates: state.harness_updates.list(), unreachable })
        }
        HarnessUpdatesCancel::NAME => {
            let p: HarnessUpdateParams = parse(params)?;
            ok(state
                .harness_updates
                .cancel(&state.store, p.kind)
                .ok_or_else(|| bad(crate::orchestrator::AgentUpdateRefused::Disabled { kind: p.kind }.into()))?)
        }
        HarnessUpdatesRunAll::NAME => {
            let p: HarnessUpdatesRunAllParams = parse_or_default(params)?;
            ok(crate::network::harness_updates::run_all(state, &p.kinds).await)
        }
        DaemonUpdateStatusMethod::NAME => ok(state.daemon_updates.get()),
        DaemonUpdateCheck::NAME => ok(crate::self_update::check(state).await),
        DaemonUpdateRun::NAME => {
            // The desktop app's daemon updates by updating the app (ADE-125), the way "Update all machines" does.
            if state.desktop_managed.load(std::sync::atomic::Ordering::SeqCst) {
                crate::network::updates::start_self(state, None).await;
                return ok(state.daemon_updates.get());
            }
            let record = state.daemon_updates.request(&state.store);
            tokio::spawn(crate::self_update::tick(state.clone()));
            ok(record)
        }
        AppUpdaterAttach::NAME => {
            if !crate::auth::is_bootstrap(state, &ctx.principal) {
                return Err(RpcError::new(codes::FORBIDDEN, "Only the Koko app on this machine can update it"));
            }
            let p: AppUpdaterAttachParams = parse(params)?;
            state.app_updates.attach(crate::app_update::Attached {
                connection: ctx.id,
                version: p.version,
                can_install: p.can_install,
                reason: p.reason,
            });
            ok(Empty {})
        }
        AppUpdaterReport::NAME => {
            if !crate::auth::is_bootstrap(state, &ctx.principal) {
                return Err(RpcError::new(codes::FORBIDDEN, "Only the Koko app on this machine can update it"));
            }
            let p: AppUpdaterReportParams = parse(params)?;
            let restarting = matches!(p.phase, AppUpdatePhase::Restarting);
            crate::app_update::report(state, ctx.id, p);
            if restarting {
                // The app awaits this reply before closing the process and its peer sockets.
                state.network.broadcast_update().await;
            }
            ok(Empty {})
        }
        ProjectsList::NAME => {
            let p: ProjectsListParams = parse_or_default(params)?;
            let mut projects = if p.refresh_git == Some(false) {
                state.store.projects_list().map_err(internal)?
            } else {
                state.orchestrator.refresh_projects_git().await.map_err(internal)?
            };
            if ctx.principal.allowed_projects.is_some() {
                projects.retain(|project| ctx.principal.allows_project(project.id));
            }
            ok(ProjectsListResult { projects })
        }
        ProjectsBrowse::NAME => {
            if ctx.principal.allowed_projects.is_some() {
                return Err(RpcError::forbidden("project access restricted"));
            }
            let p: ProjectsBrowseParams = parse_or_default(params)?;
            ok(crate::files::browse_directories(p.path).await.map_err(bad)?)
        }
        ProjectsProvisionPlan::NAME => {
            let p: ProjectsProvisionPlanParams = parse(params)?;
            require_project(&ctx.principal, p.project_id)?;
            require_machine(state, &ctx.principal, &p.machine)?;
            ok(state.orchestrator.provision_plan(p.project_id, &p.machine, p.path).await?)
        }
        ProjectsProvision::NAME => {
            let p: ProjectsProvisionParams = parse(params)?;
            require_project(&ctx.principal, p.project_id)?;
            require_machine(state, &ctx.principal, &p.machine)?;
            ok(crate::network::provision::start(state, p).await?)
        }
        ProjectsProvisionStatusMethod::NAME => {
            let p: ProjectsProvisionStatusParams = parse(params)?;
            let status = crate::network::provision::status(state, p.operation_id)?;
            require_project(&ctx.principal, status.project_id)?;
            require_machine(state, &ctx.principal, &status.target)?;
            ok(status)
        }
        ProjectsAdd::NAME => {
            if ctx.principal.allowed_projects.is_some() {
                return Err(RpcError::forbidden("project access restricted"));
            }
            let p: ProjectsAddParams = parse(params)?;
            match p.kind.unwrap_or_default() {
                ProjectKind::Group => {
                    let members = p.members.ok_or_else(|| RpcError::new(codes::INVALID_PARAMS, "Select at least 2 repositories."))?;
                    ok(state.orchestrator.add_group_project(p.path, p.name, p.space_id, members)?)
                }
                ProjectKind::Single => {
                    if p.members.is_some() {
                        return Err(RpcError::new(codes::INVALID_PARAMS, "Only group projects have repositories."));
                    }
                    ok(state.orchestrator.add_project(p.path, p.name, p.space_id).map_err(bad)?)
                }
            }
        }
        // Clones add new projects, so a principal limited to some projects can neither start nor see them (#461).
        ProjectsCloneStart::NAME
        | ProjectsCloneList::NAME
        | ProjectsCloneCancel::NAME
        | ProjectsCloneRetry::NAME
        | ProjectsCloneDismiss::NAME
            if ctx.principal.allowed_projects.is_some() =>
        {
            Err(RpcError::forbidden("project access restricted"))
        }
        ProjectsCloneStart::NAME => ok(state.orchestrator.clone_start(parse(params)?).map_err(bad)?),
        ProjectsCloneList::NAME => {
            let _: ProjectsCloneListParams = parse(params)?;
            ok(ProjectsCloneListResult { clones: state.orchestrator.clone_list() })
        }
        ProjectsCloneCancel::NAME => {
            let p: ProjectsCloneRefParams = parse(params)?;
            state.orchestrator.clone_cancel(&p.clone_id).map_err(bad)?;
            ok(Empty {})
        }
        ProjectsCloneRetry::NAME => {
            let p: ProjectsCloneRetryParams = parse(params)?;
            ok(state.orchestrator.clone_retry(&p.clone_id, p.shallow).map_err(bad)?)
        }
        ProjectsCloneDismiss::NAME => {
            let p: ProjectsCloneRefParams = parse(params)?;
            state.orchestrator.clone_dismiss(&p.clone_id).map_err(bad)?;
            ok(Empty {})
        }
        ProjectsScanRepos::NAME => {
            if ctx.principal.allowed_projects.is_some() {
                return Err(RpcError::forbidden("project access restricted"));
            }
            let p: ProjectsScanReposParams = parse(params)?;
            ok(state.orchestrator.scan_repos(p).await?)
        }
        ProjectsMembersStatus::NAME => {
            let p: ProjectsMembersStatusParams = parse(params)?;
            require_project(&ctx.principal, p.project_id)?;
            let mut status = state.orchestrator.members_status(p.project_id).await?;
            status.pending = crate::network::group_sync::pending(state, p.project_id);
            ok(status)
        }
        ProjectsMembersRetry::NAME => {
            let p: ProjectsMembersRetryParams = parse(params)?;
            require_project(&ctx.principal, p.project_id)?;
            crate::network::group_sync::retry(state, p.project_id, p.copy_large, p.shallow).await?;
            ok(Empty {})
        }
        ProjectsMembersCancel::NAME => {
            let p: ProjectsMembersCancelParams = parse(params)?;
            require_project(&ctx.principal, p.project_id)?;
            crate::network::group_sync::cancel(state, p.project_id, &p.path);
            ok(Empty {})
        }
        ProjectsMembersDismiss::NAME => {
            let p: ProjectsMembersDismissParams = parse(params)?;
            require_project(&ctx.principal, p.project_id)?;
            crate::network::group_sync::dismiss(state, p.project_id, &p.path).await?;
            ok(Empty {})
        }
        ProjectsMap::NAME => {
            let p: ProjectsMapParams = parse(params)?;
            require_project(&ctx.principal, p.project_id)?;
            ok(state.orchestrator.projects_map(p).await.map_err(bad)?)
        }
        ProjectsInstructionsCreate::NAME => {
            let p: ProjectsInstructionsCreateParams = parse(params)?;
            require_project(&ctx.principal, p.project_id)?;
            ok(state.orchestrator.create_group_instructions(p.project_id)?)
        }
        ProjectsRootsPreview::NAME => {
            let p: ProjectsRootsPreviewParams = parse(params)?;
            require_project(&ctx.principal, p.project_id)?;
            // Previewing reads arbitrary folders on this machine, like `projects.browse`.
            if ctx.principal.allowed_projects.is_some() {
                return Err(RpcError::forbidden("project access restricted"));
            }
            ok(state.orchestrator.preview_project_roots(p).await?)
        }
        ProjectsRootsApply::NAME => {
            let p: ProjectsRootsApplyParams = parse(params)?;
            require_project(&ctx.principal, p.project_id)?;
            // Adding a folder widens what the project's agents may reach: never from a project-scoped device.
            if ctx.principal.allowed_projects.is_some() {
                return Err(RpcError::forbidden("project access restricted"));
            }
            ok(state.orchestrator.apply_project_roots(p).await?)
        }
        ProjectsLocateMain::NAME => {
            let p: ProjectsLocateMainParams = parse(params)?;
            require_project(&ctx.principal, p.project_id)?;
            // Rebinding the main folder widens what the project's agents may reach, like
            // `projects.roots.apply`: never from a project-scoped device.
            if ctx.principal.allowed_projects.is_some() {
                return Err(RpcError::forbidden("project access restricted"));
            }
            ok(state.orchestrator.locate_project_main(p).await?)
        }
        _ => {
            *slot = Some(params);
            Err(RpcError::method_not_found(method))
        }
    }
}

async fn dispatch_part_4(state: &AppState, ctx: &ConnectionCtx, method: &str, slot: &mut Option<Value>) -> Result<Value, RpcError> {
    let params = slot.take().unwrap_or_default();
    match method {
        ProjectsUpdate::NAME => {
            let p: ProjectsUpdateParams = parse(params)?;
            require_project(&ctx.principal, p.project_id)?;
            if let Some(space_id) = p.space_id {
                // Before the other fields, so a failed move leaves the project as it was.
                state.orchestrator.move_project(p.project_id, space_id)?;
            }
            let mut project = state.store.project_get(p.project_id).map_err(internal)?.ok_or_else(|| RpcError::not_found("project"))?;
            if let Some(n) = p.name {
                let n = n.trim();
                if n.is_empty() || n.chars().count() > 100 {
                    return Err(RpcError::new(codes::INVALID_PARAMS, "Use a project name of 1 to 100 characters."));
                }
                project.name = n.to_string();
            }
            if let Some(w) = p.worktrees_default {
                project.worktrees_default = w;
            }
            if let Some(brief_everywhere) = p.brief_in_all_threads {
                project.brief_in_all_threads = brief_everywhere;
            }
            if let Some(seed) = p.worktree_seed {
                project.worktree_seed = seed;
            }
            if let Some(coordinator) = p.coordinator {
                if let Some(overrides) = &coordinator {
                    overrides.validate().map_err(|error| RpcError::new(codes::INVALID_PARAMS, error))?;
                }
                project.coordinator = coordinator.filter(|overrides| !overrides.is_empty());
            }
            // Validated before anything is saved, so a rejected member list leaves the other edits unsaved too.
            let members =
                state.orchestrator.apply_group_update(&mut project, p.members, p.worktree_copy, p.instructions_offer_dismissed)?;
            project.updated_at = chrono::Utc::now();
            if let Some(prefix) = &p.task_prefix {
                // Validated first, so a bad prefix leaves the other edits unsaved too.
                state.store.project_set_task_prefix(p.project_id, prefix).map_err(task_err)?;
            }
            state.store.project_update(&project).map_err(internal)?;
            if let Some(members) = members {
                state.store.project_set_members(p.project_id, &members).map_err(internal)?;
                // The other machines' copies of this group follow at once, not on the next pass.
                state.network.wake();
            }
            state.orchestrator.publish_projects();
            ok(state.store.project_get(p.project_id).map_err(internal)?.unwrap_or(project))
        }
        SpacesPlace::NAME => {
            let p: SpacesPlaceParams = parse(params)?;
            require_project(&ctx.principal, p.project.project_id)?;
            ok(crate::network::spaces::place(state, p).await?)
        }
        SpacesList::NAME => ok(crate::network::spaces::list(state)?),
        SpacesCreate::NAME => {
            let p: SpacesCreateParams = parse(params)?;
            ok(state.orchestrator.create_space(p.name, p.color, p.logo).await?)
        }
        SpacesUpdate::NAME => {
            let p: SpacesUpdateParams = parse(params)?;
            ok(state.orchestrator.update_space(p.space_id, p.name, p.color, p.logo).await?)
        }
        SpacesDelete::NAME => {
            let p: SpacesDeleteParams = parse(params)?;
            ok(state.orchestrator.delete_space(p.space_id)?)
        }
        SpacesReorder::NAME => {
            let p: SpacesReorderParams = parse(params)?;
            state.orchestrator.reorder_spaces(&p.space_ids)?;
            ok(crate::network::spaces::list(state)?)
        }
        ProjectsRemove::NAME => {
            let p: ProjectsRemoveParams = parse(params)?;
            require_project(&ctx.principal, p.project_id)?;
            state.orchestrator.remove_project(p.project_id).map_err(note_err)?;
            ok(Empty {})
        }
        _ => {
            *slot = Some(params);
            Err(RpcError::method_not_found(method))
        }
    }
}

async fn dispatch_part_5(state: &AppState, ctx: &ConnectionCtx, method: &str, slot: &mut Option<Value>) -> Result<Value, RpcError> {
    let params = slot.take().unwrap_or_default();
    match method {
        ThreadsList::NAME => ok(threads_list(state, &ctx.principal, parse_or_default(params)?)?),
        ThreadsSearch::NAME => {
            let p: ThreadsSearchParams = parse_or_default(params)?;
            let project_id = (!p.all_projects).then_some(p.project_id).flatten();
            if let Some(pid) = project_id {
                require_project(&ctx.principal, pid)?;
            }
            let preferred_project_id = p.all_projects.then_some(p.project_id).flatten();
            let filters = koko_store::ThreadSearchFilters {
                include_archived: p.include_archived,
                archived_only: p.archived_only,
                updated_after: p.updated_after,
                updated_before: p.updated_before,
                has_changes: p.has_changes,
            };
            let mut page = state
                .store
                .search_thread_history(project_id, preferred_project_id, p.query.as_deref(), &filters, p.cursor.as_deref(), p.limit)
                .map_err(bad)?;
            if ctx.principal.allowed_projects.is_some() {
                page.threads.retain(|t| ctx.principal.allows_project(t.thread.project_id));
            }
            ok(ThreadsSearchResult { threads: page.threads, next_cursor: page.next_cursor })
        }
        ThreadsRead::NAME => {
            let p: ThreadsReadParams = parse(params)?;
            require_thread_project(state, &ctx.principal, p.thread_id)?;
            let page = state
                .store
                .read_thread_history(p.thread_id, p.before_seq, p.through_seq, p.limit, p.message_seq, p.text_offset)
                .map_err(bad)?;
            let messages = page
                .messages
                .into_iter()
                .map(|message| ThreadReadMessage {
                    seq: message.seq,
                    turn_id: message.turn_id,
                    role: message.role,
                    text: message.text,
                    created_at: message.created_at,
                    attribution: message.attribution,
                    text_offset: message.text_offset,
                    next_text_offset: message.next_text_offset,
                    text_truncated: message.text_truncated,
                })
                .collect();
            ok(ThreadsReadResult { thread: page.thread, messages, next_before_seq: page.next_before_seq, through_seq: page.through_seq })
        }
        _ => {
            *slot = Some(params);
            Err(RpcError::method_not_found(method))
        }
    }
}

async fn dispatch_part_6(state: &AppState, ctx: &ConnectionCtx, method: &str, slot: &mut Option<Value>) -> Result<Value, RpcError> {
    let params = slot.take().unwrap_or_default();
    match method {
        ThreadsCreate::NAME => {
            let p: ThreadsCreateParams = parse(params)?;
            if ctx.principal.allowed_projects.is_some() {
                let target = p.project_id.unwrap_or_else(free_chat_project_id);
                require_project(&ctx.principal, target)?;
                if let Some(ref message) = p.message {
                    require_message_mentions_project(state, &ctx.principal, message)?;
                }
            }
            ok(state.orchestrator.create_thread(p).await.map_err(bad)?)
        }
        ThreadsPrewarm::NAME => {
            let p: ThreadsPrewarmParams = parse(params)?;
            if ctx.principal.allowed_projects.is_some() {
                let target = p.project_id.unwrap_or_else(free_chat_project_id);
                require_project(&ctx.principal, target)?;
            }
            ok(state.orchestrator.prewarm_thread(p).await)
        }
        ThreadsPrewarmCancel::NAME => {
            let p: ThreadsPrewarmCancelParams = parse(params)?;
            if ctx.principal.allowed_projects.is_some()
                && let Some(project_id) = state.orchestrator.prewarm_project(p.thread_id).await
            {
                require_project(&ctx.principal, project_id)?;
            }
            ok(ThreadsPrewarmCancelResult { released: state.orchestrator.cancel_prewarm(p.thread_id).await })
        }
        ThreadsWorkspaceSkip::NAME => {
            let p: ThreadsWorkspaceSkipParams = parse(params)?;
            require_thread_project(state, &ctx.principal, p.thread_id)?;
            ok(ThreadsWorkspaceSkipResult { skipped: state.orchestrator.skip_workspace_seeding(p.thread_id) })
        }
        ThreadsGet::NAME => {
            let p: ThreadsGetParams = parse(params)?;
            require_thread_project(state, &ctx.principal, p.thread_id)?;
            ok(thread_snapshot(state, p).await?)
        }
        ThreadsFind::NAME => {
            let p: ThreadsFindParams = parse(params)?;
            require_thread_project(state, &ctx.principal, p.thread_id)?;
            ok(thread_find(state, p).await?)
        }
        ThreadsExport::NAME => {
            let p: ThreadsExportParams = parse(params)?;
            let thread = require_thread_project(state, &ctx.principal, p.thread_id)?;
            let store = state.store.clone();
            let paths = state.paths.clone();
            let built = tokio::task::spawn_blocking(move || crate::thread_export::build_export(&store, &paths, &thread))
                .await
                .map_err(internal)?
                .map_err(internal)?;
            ok(built)
        }
        ThreadsRecoverOmpAnswer::NAME => {
            let p: ThreadsRecoverOmpAnswerParams = parse(params)?;
            require_thread_project(state, &ctx.principal, p.thread_id)?;
            ok(state.orchestrator.recover_omp_answer(p).await.map_err(bad)?)
        }
        ThreadsToolOutput::NAME => {
            let p: ThreadsToolOutputParams = parse(params)?;
            if p.start_seq.is_some_and(|seq| seq < 0) || p.through_seq.is_some_and(|seq| seq < 0) {
                return Err(RpcError::invalid_params("use nonnegative tool and snapshot sequences"));
            }
            let thread = require_thread_project(state, &ctx.principal, p.thread_id)?;
            let through_seq = p.through_seq.unwrap_or(thread.last_seq).min(thread.last_seq);
            let include_tool_stream = p.include_tool_stream.unwrap_or(false);
            let result = state
                .store
                .tool_call_result_through(p.thread_id, &p.tool_call_id, p.start_seq, through_seq, include_tool_stream)
                .map_err(internal)?
                .ok_or_else(|| RpcError::not_found("tool output"))?;
            ok(ThreadsToolOutputResult {
                output: result.output,
                is_error: result.is_error,
                stream: result.stream,
                stream_omitted: result.stream_omitted,
            })
        }
        _ => {
            *slot = Some(params);
            Err(RpcError::method_not_found(method))
        }
    }
}

async fn dispatch_part_7(state: &AppState, ctx: &ConnectionCtx, method: &str, slot: &mut Option<Value>) -> Result<Value, RpcError> {
    let params = slot.take().unwrap_or_default();
    match method {
        ThreadsUpdate::NAME => {
            let p: ThreadsUpdateParams = parse(params)?;
            require_thread_project(state, &ctx.principal, p.thread_id)?;
            let thread = state.orchestrator.update_session_fields(p).await.map_err(provider_err)?;
            ok(thread)
        }
        ThreadsArchive::NAME => {
            let p: ThreadsArchiveParams = parse(params)?;
            require_thread_project(state, &ctx.principal, p.thread_id)?;
            let archived_child_thread_ids = state.orchestrator.archive_thread_seen(p.thread_id, p.seen_last_seq).await.map_err(bad)?;
            // Clean up after it now rather than at the next maintenance pass.
            let state = state.clone();
            tokio::spawn(async move { crate::settle::sweep(&state).await });
            ok(ThreadsArchiveResult { archived_child_thread_ids })
        }
        ThreadsArchivePreview::NAME => {
            let p: ThreadsArchivePreviewParams = parse(params)?;
            require_thread_project(state, &ctx.principal, p.thread_id)?;
            let archived_child_thread_ids = state.orchestrator.archive_preview(p.thread_id).map_err(bad)?;
            ok(ThreadsArchiveResult { archived_child_thread_ids })
        }
        ThreadsUnarchive::NAME => {
            let p: ThreadsUnarchiveParams = parse(params)?;
            require_thread_project(state, &ctx.principal, p.thread_id)?;
            ok(state.orchestrator.unarchive_thread_restoring(p.thread_id, p.restore_updated_at).map_err(bad)?)
        }
        ThreadsSend::NAME => {
            let p: ThreadsSendParams = parse(params)?;
            require_thread_project(state, &ctx.principal, p.thread_id)?;
            require_message_mentions_project(state, &ctx.principal, &p.message)?;
            state.orchestrator.ensure_pal_awake(p.thread_id).map_err(|e| RpcError::new(codes::CONFLICT, e.to_string()))?;
            let sent = state.orchestrator.send_or_queue_for_pal(p).await.map_err(|e| {
                let msg = e.to_string();
                // A refusal that says what to do keeps its words (a file named `busy.png` is not a busy thread).
                if msg.contains("busy") && crate::problem::typed(&e).is_none() { RpcError::new(codes::THREAD_BUSY, msg) } else { bad(e) }
            })?;
            ok(sent)
        }
        ThreadsPalStop::NAME => {
            let p: ThreadsPalStopParams = parse(params)?;
            require_thread_project(state, &ctx.principal, p.thread_id)?;
            ok(state.orchestrator.stop_thread_pal_consultations(p).await.map_err(bad)?)
        }
        ThreadsPalRetry::NAME => {
            let p: ThreadsPalRetryParams = parse(params)?;
            require_thread_project(state, &ctx.principal, p.thread_id)?;
            ok(state.orchestrator.retry_thread_pal_consultation(p).await.map_err(bad)?)
        }
        SubagentsSend::NAME => {
            let p: QueuedMessage = parse(params)?;
            require_thread_project(state, &ctx.principal, p.thread_id)?;
            require_message_mentions_project(state, &ctx.principal, &p.message)?;
            ok(state.orchestrator.send_subagent_message(p).await.map_err(bad)?)
        }
        SubagentsMessages::NAME => {
            let p: ThreadsInterruptParams = parse(params)?;
            require_thread_project(state, &ctx.principal, p.thread_id)?;
            ok(state.orchestrator.subagent_messages(p.thread_id).await.map_err(bad)?)
        }
        SubagentsSendToParent::NAME => {
            let p: SubagentMessageActionParams = parse(params)?;
            require_thread_project(state, &ctx.principal, p.thread_id)?;
            ok(state.orchestrator.send_subagent_message_to_parent(p).await.map_err(bad)?)
        }
        ThreadsSteer::NAME => {
            let p: ThreadsSteerParams = parse(params)?;
            require_thread_project(state, &ctx.principal, p.thread_id)?;
            require_message_mentions_project(state, &ctx.principal, &p.message)?;
            ok(state.orchestrator.steer_named(p).await.map_err(bad)?)
        }
        ThreadNotesGet::NAME => {
            let p: ThreadsInterruptParams = parse(params)?;
            require_thread_project(state, &ctx.principal, p.thread_id)?;
            ok(state.store.thread_notes(p.thread_id).map_err(internal)?)
        }
        ThreadNotesSet::NAME => {
            let p: ThreadNotesSetParams = parse(params)?;
            require_thread_project(state, &ctx.principal, p.thread_id)?;
            ok(state.orchestrator.set_notes(p).map_err(note_err)?)
        }
        ThreadsGoalGet::NAME => {
            let p: ThreadsInterruptParams = parse(params)?;
            require_thread_project(state, &ctx.principal, p.thread_id)?;
            ok(state.store.thread_goal(p.thread_id).map_err(internal)?)
        }
        ThreadsGoalSet::NAME => {
            let p: ThreadsGoalSetParams = parse(params)?;
            require_thread_project(state, &ctx.principal, p.thread_id)?;
            ok(state.orchestrator.set_thread_goal(p).map_err(bad)?)
        }
        ThreadsGoalClear::NAME => {
            let p: ThreadsGoalClearParams = parse(params)?;
            require_thread_project(state, &ctx.principal, p.thread_id)?;
            state.orchestrator.clear_thread_goal(p).map_err(bad)?;
            ok(Empty {})
        }
        ThreadsSwarmGet::NAME => {
            let p: ThreadsSwarmGetParams = parse(params)?;
            require_thread_project(state, &ctx.principal, p.thread_id)?;
            ok(state.orchestrator.thread_swarm_get(p).await.map_err(internal)?)
        }
        ThreadRecapGet::NAME => {
            let p: ThreadsInterruptParams = parse(params)?;
            require_thread_project(state, &ctx.principal, p.thread_id)?;
            ok(state.orchestrator.thread_recap_state(p.thread_id).map_err(internal)?)
        }
        ThreadRecapGenerate::NAME => {
            let p: ThreadsInterruptParams = parse(params)?;
            require_thread_project(state, &ctx.principal, p.thread_id)?;
            ok(state.orchestrator.start_thread_recap(p.thread_id).map_err(internal)?)
        }
        ThreadSuggestReplies::NAME => {
            let p: ThreadSuggestRepliesParams = parse(params)?;
            require_thread_project(state, &ctx.principal, p.thread_id)?;
            ok(state.orchestrator.suggest_replies(state, p).await.map_err(internal)?)
        }
        ThreadAside::NAME => {
            let p: ThreadAsideParams = parse(params)?;
            require_thread_project(state, &ctx.principal, p.thread_id)?;
            if p.question.trim().is_empty() {
                return Err(RpcError::invalid_params("Type a question after /btw."));
            }
            ok(state.orchestrator.thread_aside(p.thread_id, &p.question).await.map_err(internal)?)
        }
        NotesList::NAME => {
            let p: NotesListParams = parse_or_default(params)?;
            require_federated_scope(&ctx.principal, p.machine.as_deref())?;
            let orchestrator = state.orchestrator.clone();
            let (mut notes, history_since) = tokio::task::spawn_blocking(move || -> anyhow::Result<_> {
                Ok((orchestrator.notes_list()?, orchestrator.notes_history_since()?))
            })
            .await
            .map_err(internal)?
            .map_err(note_err)?;
            if ctx.principal.allowed_projects.is_some() {
                notes.retain(|note| note.project_id.is_some_and(|pid| ctx.principal.allows_project(pid)));
            }
            ok(crate::network::federated::notes_list(state, p.machine, NotesListResult { notes, history_since, federation: None }).await?)
        }
        NotesGet::NAME => {
            let (orchestrator, p): (_, NotesGetParams) = (state.orchestrator.clone(), parse_or_default(params)?);
            if let Some(thread_id) = p.thread_id {
                require_thread_project(state, &ctx.principal, thread_id)?;
            }
            let note = tokio::task::spawn_blocking(move || orchestrator.note_get(p)).await.map_err(internal)?.map_err(note_err)?;
            if let Some(ref note) = note {
                require_note_summary_project(&ctx.principal, &note.summary)?;
            }
            ok(NotesGetResult { note })
        }
        NotesCreate::NAME => {
            let p: NotesCreateParams = parse(params)?;
            if ctx.principal.allowed_projects.is_some() {
                let project_id = p.project_id.ok_or_else(|| RpcError::forbidden("project access restricted"))?;
                require_project(&ctx.principal, project_id)?;
            }
            ok(state.orchestrator.note_create(p).map_err(note_err)?)
        }
        NotesUpdate::NAME => {
            let p: NotesUpdateParams = parse(params)?;
            if let Some(thread_id) = p.thread_id {
                require_thread_project(state, &ctx.principal, thread_id)?;
            } else if let Some(id) = p.id
                && ctx.principal.allowed_projects.is_some()
                && let Some(note) = state.store.note_get(id).map_err(internal)?
            {
                require_note_summary_project(&ctx.principal, &note.summary)?;
            }
            ok(state.orchestrator.note_update(p).map_err(note_err)?)
        }
        NotesPin::NAME => {
            let p: NotesPinParams = parse(params)?;
            if ctx.principal.allowed_projects.is_some()
                && let Some(note) = state.store.note_get(p.id).map_err(internal)?
            {
                require_note_summary_project(&ctx.principal, &note.summary)?;
            }
            ok(state.orchestrator.note_pin(p.id, p.pinned).map_err(note_err)?)
        }
        NotesMove::NAME => {
            let p: NotesMoveParams = parse(params)?;
            if ctx.principal.allowed_projects.is_some() {
                if let Some(note) = state.store.note_get(p.id).map_err(internal)? {
                    require_note_summary_project(&ctx.principal, &note.summary)?;
                }
                let target = p.project_id.ok_or_else(|| RpcError::forbidden("project access restricted"))?;
                require_project(&ctx.principal, target)?;
            }
            ok(state.orchestrator.note_move(p).map_err(note_err)?)
        }
        NotesDelete::NAME => {
            let p: NotesIdParams = parse(params)?;
            if ctx.principal.allowed_projects.is_some()
                && let Some(note) = state.store.note_get(p.id).map_err(internal)?
            {
                require_note_summary_project(&ctx.principal, &note.summary)?;
            }
            ok(state.orchestrator.note_delete(p.id).map_err(note_err)?)
        }
        NotesRestore::NAME => {
            let p: NotesIdParams = parse(params)?;
            if ctx.principal.allowed_projects.is_some()
                && let Some(note) = state.store.note_get(p.id).map_err(internal)?
            {
                require_note_summary_project(&ctx.principal, &note.summary)?;
            }
            ok(state.orchestrator.note_restore(p.id).map_err(note_err)?)
        }
        NotesPurge::NAME => {
            let p: NotesIdParams = parse(params)?;
            if ctx.principal.allowed_projects.is_some()
                && let Some(note) = state.store.note_get(p.id).map_err(internal)?
            {
                require_note_summary_project(&ctx.principal, &note.summary)?;
            }
            state.orchestrator.note_purge(p.id).map_err(note_err)?;
            ok(Empty {})
        }
        NotesSearch::NAME => {
            let p: NotesSearchParams = parse(params)?;
            require_federated_scope(&ctx.principal, p.machine.as_deref())?;
            let (p_machine, p_query, p_limit) = (p.machine.clone(), p.query.clone(), p.limit);
            let orchestrator = state.orchestrator.clone();
            let mut results = tokio::task::spawn_blocking(move || orchestrator.notes_search(&p.query, p.limit))
                .await
                .map_err(internal)?
                .map_err(note_err)?;
            if ctx.principal.allowed_projects.is_some() {
                results.retain(|hit| {
                    state
                        .store
                        .note_get(hit.id)
                        .ok()
                        .flatten()
                        .is_some_and(|n| n.summary.project_id.is_some_and(|pid| ctx.principal.allows_project(pid)))
                });
            }
            ok(crate::network::federated::notes_search(
                state,
                p_machine,
                &p_query,
                p_limit,
                NotesSearchResult { results, federation: None },
            )
            .await?)
        }
        _ => {
            *slot = Some(params);
            Err(RpcError::method_not_found(method))
        }
    }
}

async fn dispatch_part_8(state: &AppState, ctx: &ConnectionCtx, method: &str, slot: &mut Option<Value>) -> Result<Value, RpcError> {
    let params = slot.take().unwrap_or_default();
    match method {
        TaskItemsList::NAME => {
            let p: TaskItemsListParams = parse_or_default(params)?;
            require_federated_scope(&ctx.principal, p.machine.as_deref())?;
            let orchestrator = state.orchestrator.clone();
            let mut tasks =
                tokio::task::spawn_blocking(move || orchestrator.task_items_list()).await.map_err(internal)?.map_err(task_err)?;
            if ctx.principal.allowed_projects.is_some() {
                tasks.retain(|task| task.project_id.is_some_and(|pid| ctx.principal.allows_project(pid)));
            }
            ok(crate::network::federated::task_items_list(state, p.machine, TaskItemsListResult { tasks, federation: None }).await?)
        }
        TaskItemsGet::NAME => {
            let task = state.orchestrator.task_item_get(parse_or_default(params)?).map_err(task_err)?;
            if let Some(ref task) = task {
                require_task_project(&ctx.principal, task)?;
            }
            ok(TaskItemsGetResult { task })
        }
        TaskItemsCreate::NAME => {
            let p: TaskItemsCreateParams = parse(params)?;
            if ctx.principal.allowed_projects.is_some() {
                if p.scope == TaskScope::Global {
                    return Err(RpcError::forbidden("project access restricted"));
                }
                let project_id = p.project_id.ok_or_else(|| RpcError::forbidden("project access restricted"))?;
                require_project(&ctx.principal, project_id)?;
                if let Some(note_ids) = &p.note_ids {
                    require_note_ids_project(state, &ctx.principal, note_ids)?;
                }
                if let Some(source) = &p.source {
                    require_note_ids_project(state, &ctx.principal, &[source.note_id])?;
                }
            }
            ok(state.orchestrator.task_item_create(p).map_err(task_err)?)
        }
        TaskItemsUpdate::NAME => {
            let p: TaskItemsUpdateParams = parse(params)?;
            if ctx.principal.allowed_projects.is_some() {
                if let Some(task) = state.store.task_item_get(p.id).map_err(internal)? {
                    require_task_project(&ctx.principal, &task)?;
                }
                if p.scope == Some(TaskScope::Global) {
                    return Err(RpcError::forbidden("project access restricted"));
                }
                if let Some(target_pid) = p.project_id {
                    require_project(&ctx.principal, target_pid)?;
                }
                if let Some(note_ids) = &p.note_ids {
                    require_note_ids_project(state, &ctx.principal, note_ids)?;
                }
            }
            ok(state.orchestrator.task_item_update(p).map_err(task_err)?)
        }
        TaskItemsDelete::NAME => {
            let p: TaskItemsIdParams = parse(params)?;
            if ctx.principal.allowed_projects.is_some()
                && let Some(task) = state.store.task_item_get(p.id).map_err(internal)?
            {
                require_task_project(&ctx.principal, &task)?;
            }
            state.orchestrator.task_item_delete(p.id).map_err(task_err)?;
            ok(Empty {})
        }
        TaskItemsRestore::NAME => {
            let p: TaskItemsIdParams = parse(params)?;
            if ctx.principal.allowed_projects.is_some()
                && let Some(task) = state.store.task_item_get(p.id).map_err(internal)?
            {
                require_task_project(&ctx.principal, &task)?;
            }
            ok(state.orchestrator.task_item_restore(p.id).map_err(task_err)?)
        }
        TaskItemsSend::NAME => {
            let p: TaskItemsSendParams = parse(params)?;
            if ctx.principal.allowed_projects.is_some() {
                if let Some(task) = state.store.task_item_get(p.id).map_err(internal)? {
                    require_task_project(&ctx.principal, &task)?;
                }
                if let Some(pid) = p.project_id {
                    require_project(&ctx.principal, pid)?;
                }
                if let Some(note_ids) = &p.note_ids {
                    require_note_ids_project(state, &ctx.principal, note_ids)?;
                }
                if let Some(ref message) = p.message {
                    require_message_mentions_project(state, &ctx.principal, message)?;
                }
            }
            ok(state.orchestrator.task_item_send(p).await.map_err(task_err)?)
        }
        TaskItemsSendBatch::NAME => {
            let p: TaskItemsSendBatchParams = parse(params)?;
            if ctx.principal.allowed_projects.is_some() {
                for id in &p.ids {
                    if let Some(task) = state.store.task_item_get(*id).map_err(internal)? {
                        require_task_project(&ctx.principal, &task)?;
                    }
                }
                if let Some(pid) = p.project_id {
                    require_project(&ctx.principal, pid)?;
                }
                if let Some(note_ids) = &p.note_ids {
                    require_note_ids_project(state, &ctx.principal, note_ids)?;
                }
                if let Some(ref message) = p.message {
                    require_message_mentions_project(state, &ctx.principal, message)?;
                }
            }
            ok(state.orchestrator.task_items_send_batch(p).await.map_err(task_err)?)
        }
        TaskItemsFollowup::NAME => {
            let p: TaskItemsFollowupParams = parse(params)?;
            if ctx.principal.allowed_projects.is_some() {
                if let Some(task) = state.store.task_item_get(p.id).map_err(internal)? {
                    require_task_project(&ctx.principal, &task)?;
                }
                if let Some(ref message) = p.message {
                    require_message_mentions_project(state, &ctx.principal, message)?;
                }
            }
            ok(state.orchestrator.task_item_followup(p).await.map_err(task_err)?)
        }
        SchedulesList::NAME => {
            let p: SchedulesListParams = parse_or_default(params)?;
            if let Some(pid) = p.project_id {
                require_project(&ctx.principal, pid)?;
            }
            let mut result = state.orchestrator.schedules_list(p.project_id).map_err(schedule_err)?;
            if ctx.principal.allowed_projects.is_some() {
                result.schedules.retain(|s| ctx.principal.allows_project(s.project_id));
            }
            ok(result)
        }
        SchedulesGet::NAME => {
            let p: SchedulesGetParams = parse(params)?;
            if let Some(schedule) = state.store.schedule_get(p.id).map_err(internal)? {
                require_project(&ctx.principal, schedule.project_id)?;
            }
            ok(state.orchestrator.schedule_detail(p).map_err(schedule_err)?)
        }
        SchedulesCreate::NAME => {
            let p: ScheduleDraft = parse(params)?;
            require_project(&ctx.principal, p.project_id)?;
            ok(state.orchestrator.schedule_create_routed(p).await.map_err(schedule_err)?)
        }
        SchedulesUpdate::NAME => {
            let p: SchedulesUpdateParams = parse(params)?;
            if let Some(schedule) = state.store.schedule_get(p.id).map_err(internal)? {
                require_project(&ctx.principal, schedule.project_id)?;
            }
            require_project(&ctx.principal, p.draft.project_id)?;
            ok(state.orchestrator.schedule_update_routed(p).await.map_err(schedule_err)?)
        }
        SchedulesMove::NAME => {
            let p: SchedulesMoveParams = parse(params)?;
            require_machine(state, &ctx.principal, &p.machine_id)?;
            if let Some(schedule) = state.store.schedule_get(p.id).map_err(internal)? {
                require_project(&ctx.principal, schedule.project_id)?;
            }
            if let Some(ref draft) = p.draft {
                require_project(&ctx.principal, draft.project_id)?;
            }
            ok(state.orchestrator.schedule_move(p).await.map_err(schedule_err)?)
        }
        SchedulesSetEnabled::NAME => {
            let p: SchedulesSetEnabledParams = parse(params)?;
            if let Some(schedule) = state.store.schedule_get(p.id).map_err(internal)? {
                require_project(&ctx.principal, schedule.project_id)?;
            }
            let schedule = state.orchestrator.schedule_set_enabled(p).await.map_err(schedule_err)?;
            ok(state.orchestrator.stamp(schedule))
        }
        SchedulesKeepThread::NAME => {
            let p: SchedulesKeepThreadParams = parse(params)?;
            if let Some(schedule) = state.store.schedule_get(p.id).map_err(internal)? {
                require_project(&ctx.principal, schedule.project_id)?;
            }
            let schedule = state.orchestrator.schedule_keep_thread(p).map_err(schedule_err)?;
            ok(state.orchestrator.stamp(schedule))
        }
        SchedulesDelete::NAME => {
            let p: SchedulesDeleteParams = parse(params)?;
            if let Some(schedule) = state.store.schedule_get(p.id).map_err(internal)? {
                require_project(&ctx.principal, schedule.project_id)?;
            }
            ok(state.orchestrator.schedule_delete(p).await.map_err(schedule_err)?)
        }
        SchedulesRun::NAME => {
            let p: ScheduleRef = parse(params)?;
            if let Some(schedule) = state.store.schedule_get(p.id).map_err(internal)? {
                require_project(&ctx.principal, schedule.project_id)?;
            }
            // The local desktop (bootstrap token) waits for the launch as before; a caller on
            // another machine or a paired device is answered on accept (#497), so a slow launch
            // cannot outlast its link and read as a failure.
            let run = if crate::auth::is_bootstrap(state, &ctx.principal) {
                state.orchestrator.schedule_run_now(p.id).await
            } else {
                state.orchestrator.schedule_run_now_accepted(p.id).await
            };
            ok(run.map_err(schedule_err)?)
        }
        SchedulesPreview::NAME => ok(state.orchestrator.schedule_preview(parse(params)?)),
        SchedulesApprove::NAME => {
            let p: SchedulesApproveParams = parse(params)?;
            if let Some(schedule) = state.store.schedule_get(p.id).map_err(internal)? {
                require_project(&ctx.principal, schedule.project_id)?;
            }
            ok(state.orchestrator.schedule_approve(p).map_err(schedule_err)?)
        }
        SchedulesMarkSeen::NAME => {
            let p: ScheduleRef = parse(params)?;
            if let Some(schedule) = state.store.schedule_get(p.id).map_err(internal)? {
                require_project(&ctx.principal, schedule.project_id)?;
            }
            ok(state.orchestrator.schedule_mark_seen(p).map_err(schedule_err)?)
        }
        SchedulesShare::NAME => {
            let p: SchedulesShareParams = parse(params)?;
            if let Some(schedule) = state.store.schedule_get(p.id).map_err(internal)? {
                require_project(&ctx.principal, schedule.project_id)?;
            }
            ok(state.orchestrator.schedule_share(p).map_err(schedule_err)?)
        }
        QueueUpdate::NAME => {
            let p: QueuedMessage = parse(params)?;
            require_thread_project(state, &ctx.principal, p.thread_id)?;
            require_message_mentions_project(state, &ctx.principal, &p.message)?;
            state.orchestrator.update_queued(p).map_err(bad)?;
            ok(Empty {})
        }
        QueueAdd::NAME => {
            let p: QueuedMessage = parse(params)?;
            require_thread_project(state, &ctx.principal, p.thread_id)?;
            require_message_mentions_project(state, &ctx.principal, &p.message)?;
            // A new queue write is new work: refused retryably during a drain (#305).
            state.drain.refuse_if_closed().map_err(|e| bad(e.into()))?;
            state.orchestrator.enqueue(p).map_err(bad)?;
            ok(Empty {})
        }
        QueueList::NAME => {
            let p: QueueListParams = parse(params)?;
            if let Some(tid) = p.thread_id {
                require_thread_project(state, &ctx.principal, tid)?;
                let messages = state.store.queue_list(Some(tid)).map_err(internal)?;
                let blocked = state.orchestrator.queue_blocked(&messages).await;
                let holds = state.orchestrator.queue_holds(&messages).map_err(internal)?;
                ok(QueueListResult { messages, blocked, holds })
            } else {
                let mut messages = state.store.queue_list(None).map_err(internal)?;
                if ctx.principal.allowed_projects.is_some() {
                    let mut filtered = Vec::with_capacity(messages.len());
                    for msg in messages.drain(..) {
                        if let Ok(Some(t)) = state.store.thread_get(msg.thread_id)
                            && ctx.principal.allows_project(t.project_id)
                        {
                            filtered.push(msg);
                        }
                    }
                    messages = filtered;
                }
                let blocked = state.orchestrator.queue_blocked(&messages).await;
                let holds = state.orchestrator.queue_holds(&messages).map_err(internal)?;
                ok(QueueListResult { messages, blocked, holds })
            }
        }
        QueueRemove::NAME => {
            let p: QueueRemoveParams = parse(params)?;
            require_thread_project(state, &ctx.principal, p.thread_id)?;
            state.orchestrator.remove_queued(p.thread_id, p.id).map_err(bad)?;
            ok(Empty {})
        }
        QueueMove::NAME => {
            let p: QueueMoveParams = parse(params)?;
            require_thread_project(state, &ctx.principal, p.thread_id)?;
            state.orchestrator.move_queued(p.thread_id, p.id, p.anchor_id).map_err(bad)?;
            ok(Empty {})
        }
        QueueMerge::NAME => {
            let p: QueueMergeParams = parse(params)?;
            require_thread_project(state, &ctx.principal, p.thread_id)?;
            state.orchestrator.merge_queued(p.thread_id, p.id, p.into_id).map_err(bad)?;
            ok(Empty {})
        }
        QueueResume::NAME => {
            let p: QueueResumeParams = parse(params)?;
            require_thread_project(state, &ctx.principal, p.thread_id)?;
            state.orchestrator.resume_queue(p.thread_id, p.turn_id).map_err(bad)?;
            ok(Empty {})
        }
        QueueSetPaused::NAME => {
            let p: QueueSetPausedParams = parse(params)?;
            require_thread_project(state, &ctx.principal, p.thread_id)?;
            state.orchestrator.set_queued_paused(p.thread_id, p.id, p.paused).map_err(bad)?;
            ok(Empty {})
        }
        QueueEditLock::NAME => {
            let p: QueueEditLockParams = parse(params)?;
            require_thread_project(state, &ctx.principal, p.thread_id)?;
            let queue_version =
                state.orchestrator.lock_queued_edit(&queue_edit_holder(&ctx.principal), p.thread_id, p.id, p.session_id).map_err(bad)?;
            ok(QueueEditLockResult { queue_version })
        }
        QueueEditUnlock::NAME => {
            let p: QueueEditUnlockParams = parse(params)?;
            require_thread_project(state, &ctx.principal, p.thread_id)?;
            // A stale receipt is a no-op, not an error: the phone resends
            // only this unlock after a dropped connection, and an answer
            // either way settles it without replaying a save or a send.
            let released = state.orchestrator.unlock_queued_edit(
                &queue_edit_holder(&ctx.principal),
                p.thread_id,
                p.id,
                p.session_id,
                &p.queue_version,
            );
            ok(QueueEditUnlockResult { released })
        }
        ThreadsPinsSet::NAME => {
            let p: ThreadsPinsSetParams = parse(params)?;
            require_thread_project(state, &ctx.principal, p.thread_id)?;
            let pins = state.orchestrator.set_message_pin(p.thread_id, p.message_id, p.pinned).map_err(bad)?;
            ok(pins)
        }
        ThreadsUnreadList::NAME => {
            let marks = state.manual_unread.list().map_err(internal)?;
            // A client restricted to some projects only sees those threads' marks.
            let marks = if ctx.principal.allowed_projects.is_some() {
                marks
                    .into_iter()
                    .filter(|mark| {
                        state
                            .store
                            .thread_get(mark.thread_id)
                            .ok()
                            .flatten()
                            .is_some_and(|thread| ctx.principal.allows_project(thread.project_id))
                    })
                    .collect()
            } else {
                marks
            };
            ok(marks)
        }
        ThreadsUnreadSet::NAME => {
            let p: ThreadsUnreadSetParams = parse(params)?;
            require_thread_project(state, &ctx.principal, p.thread_id)?;
            ok(state.manual_unread.set(&p).map_err(bad)?)
        }
        ThreadsRelease::NAME => {
            let p: ThreadsInterruptParams = parse(params)?;
            require_thread_project(state, &ctx.principal, p.thread_id)?;
            state.orchestrator.release_session(p.thread_id).await.map_err(bad)?;
            ok(Empty {})
        }
        ThreadsAnswer::NAME => {
            let p: ThreadsAnswerParams = parse(params)?;
            require_thread_project(state, &ctx.principal, p.thread_id)?;
            state.orchestrator.answer_questions(p).await.map_err(bad)?;
            ok(Empty {})
        }
        ThreadsCompact::NAME => {
            let p: ThreadsInterruptParams = parse(params)?;
            require_thread_project(state, &ctx.principal, p.thread_id)?;
            let (turn_id, message_id) = state.orchestrator.send(p.thread_id, UserMessage::text("/compact")).await.map_err(bad)?;
            ok(ThreadsSendResult { turn_id, message_id, queued: false, pal_consultation_ids: Vec::new() })
        }
        ThreadsInterrupt::NAME => {
            let p: ThreadsStopParams = parse(params)?;
            require_thread_project(state, &ctx.principal, p.thread_id)?;
            if state
                .store
                .thread_get(p.thread_id)
                .map_err(internal)?
                .is_some_and(|thread| !matches!(thread.status, ThreadStatus::Running | ThreadStatus::AwaitingApproval))
                && state.orchestrator.has_active_thread_pal_consultations(p.thread_id)
            {
                state
                    .orchestrator
                    .stop_thread_pal_consultations(ThreadsPalStopParams { thread_id: p.thread_id, consultation_id: None })
                    .await
                    .map_err(bad)?;
                return ok(Empty {});
            }
            // A stop from a view older than the latest clear was for a round that is gone (#869): refused
            // before anything is interrupted or the queue is touched. The check and the stop share the
            // thread's admission gate with clears and sends, so neither can land between them.
            let cause = format!("threads.interrupt from client {:?} (connection {})", ctx.principal.label, ctx.id);
            if !state.orchestrator.stop_thread_if_current(p.thread_id, p.seen_through, &cause).await.map_err(bad)? {
                return Err(RpcError::new(
                    codes::CONFLICT,
                    "Nothing was stopped: this conversation was cleared after that stop was sent, and the new round keeps running. Stop it again if you meant the new round.",
                ));
            }
            ok(Empty {})
        }
        ThreadsSessionClear::NAME => {
            let p: ThreadsInterruptParams = parse(params)?;
            require_thread_project(state, &ctx.principal, p.thread_id)?;
            state.orchestrator.clear_session(p.thread_id).await.map_err(bad)?;
            ok(Empty {})
        }
        ThreadsAccountWaitContinue::NAME => {
            let p: ThreadsInterruptParams = parse(params)?;
            require_thread_project(state, &ctx.principal, p.thread_id)?;
            let continued = state.orchestrator.continue_account_wait_now(p.thread_id).await.map_err(provider_err)?;
            ok(ThreadsAccountWaitContinueResult { continued })
        }
        ThreadMessagesList::NAME => {
            let p: ThreadMessagesListParams = parse(params)?;
            require_thread_project(state, &ctx.principal, p.thread_id)?;
            let messages = state.store.thread_message_list_for_thread(p.thread_id, p.states.as_deref(), 200).map_err(internal)?;
            ok(ThreadMessagesListResult { messages })
        }
        ThreadMessagesDeliver::NAME => {
            let p: ThreadMessageIdParams = parse(params)?;
            if ctx.principal.allowed_projects.is_some()
                && let Some(msg) = state.store.thread_message_get(p.message_id).map_err(internal)?
            {
                require_thread_project(state, &ctx.principal, msg.to_thread_id)?;
            }
            ok(state.orchestrator.thread_message_deliver(p.message_id).await.map_err(bad)?)
        }
        ThreadMessagesDismiss::NAME => {
            let p: ThreadMessageIdParams = parse(params)?;
            if ctx.principal.allowed_projects.is_some()
                && let Some(msg) = state.store.thread_message_get(p.message_id).map_err(internal)?
            {
                require_thread_project(state, &ctx.principal, msg.to_thread_id)?;
            }
            ok(state.orchestrator.thread_message_dismiss(p.message_id).await.map_err(bad)?)
        }
        DelegationsWorktreeRemove::NAME => {
            let p: DelegationsWorktreeRemoveParams = parse(params)?;
            require_thread_project(state, &ctx.principal, p.thread_id)?;
            ok(state.orchestrator.delegation_worktree_remove(p.thread_id, p.force).await.map_err(bad)?)
        }
        DelegationsRemoteList::NAME => {
            let p: DelegationsRemoteListParams = parse(params)?;
            require_thread_project(state, &ctx.principal, p.parent_thread_id)?;
            let mut children = state.orchestrator.remote_children_list(p.parent_thread_id).map_err(bad)?;
            if ctx.principal.allowed_projects.is_some() {
                let mut filtered = Vec::with_capacity(children.len());
                for child in children.drain(..) {
                    if let Ok(Some(t)) = state.store.thread_get(child.parent_thread_id)
                        && ctx.principal.allows_project(t.project_id)
                    {
                        filtered.push(child);
                    }
                }
                children = filtered;
            }
            ok(DelegationsRemoteListResult { children })
        }
        CoordinatorGet::NAME => {
            let p: CoordinatorGetParams = parse(params)?;
            require_project(&ctx.principal, p.project_id)?;
            ok(state.orchestrator.coordinator_get(p.project_id).map_err(bad)?)
        }
        CoordinatorOpen::NAME => {
            let p: CoordinatorOpenParams = parse(params)?;
            require_project(&ctx.principal, p.project_id)?;
            ok(state.orchestrator.coordinator_open(p).await.map_err(bad)?)
        }
        NotesTidyOffer::NAME => {
            let orchestrator = state.orchestrator.clone();
            let params: NotesTidyParams = parse(params)?;
            require_project(&ctx.principal, params.project_id)?;
            ok(tokio::task::spawn_blocking(move || orchestrator.notes_tidy_offer(params)).await.map_err(internal)?.map_err(bad)?)
        }
        _ => {
            *slot = Some(params);
            Err(RpcError::method_not_found(method))
        }
    }
}

async fn dispatch_part_9(state: &AppState, ctx: &ConnectionCtx, method: &str, slot: &mut Option<Value>) -> Result<Value, RpcError> {
    let params = slot.take().unwrap_or_default();
    match method {
        NotesTidySnooze::NAME => {
            let orchestrator = state.orchestrator.clone();
            let params: NotesTidyParams = parse(params)?;
            require_project(&ctx.principal, params.project_id)?;
            ok(tokio::task::spawn_blocking(move || orchestrator.notes_tidy_snooze(params)).await.map_err(internal)?.map_err(bad)?)
        }
        NotesTidyStart::NAME => {
            let p: NotesTidyParams = parse(params)?;
            require_project(&ctx.principal, p.project_id)?;
            ok(state.orchestrator.notes_tidy_start(p).await.map_err(bad)?)
        }
        CoordinatorSetup::NAME => {
            let p: CoordinatorSetupParams = parse(params)?;
            require_project(&ctx.principal, p.project_id)?;
            ok(state.orchestrator.coordinator_setup(p).await.map_err(bad)?)
        }
        CoordinatorSwitchHarness::NAME => {
            let p: CoordinatorSwitchHarnessParams = parse(params)?;
            require_project(&ctx.principal, p.project_id)?;
            ok(state.orchestrator.coordinator_switch_harness(p).await.map_err(bad)?)
        }
        CoordinatorRefreshContext::NAME => {
            let p: CoordinatorRefreshContextParams = parse(params)?;
            require_thread_project(state, &ctx.principal, p.thread_id)?;
            ok(state.orchestrator.coordinator_refresh_context(p).await.map_err(bad)?)
        }
        CoordinatorEditHandoff::NAME => {
            let p: CoordinatorEditHandoffParams = parse(params)?;
            require_thread_project(state, &ctx.principal, p.thread_id)?;
            state.orchestrator.coordinator_edit_handoff(p).await.map_err(bad)?;
            ok(Empty {})
        }
        TasksList::NAME => {
            let p: TasksListParams = parse(params)?;
            require_thread_project(state, &ctx.principal, p.thread_id)?;
            let mut tasks = state.store.runtime_tasks_for_thread(p.thread_id).map_err(internal)?;
            if !p.include_completed {
                tasks.retain(|task| task.status.is_active());
            }
            ok(TasksListResult { tasks })
        }
        TaskStop::NAME => {
            let p: TaskControlParams = parse(params)?;
            require_thread_project(state, &ctx.principal, p.thread_id)?;
            ok(state.orchestrator.stop_runtime_task(p.thread_id, &p.task_id).await.map_err(provider_err)?)
        }
        TaskBackground::NAME => {
            let p: TaskControlParams = parse(params)?;
            require_thread_project(state, &ctx.principal, p.thread_id)?;
            ok(state.orchestrator.background_runtime_task(p.thread_id, &p.task_id).await.map_err(provider_err)?)
        }
        ThreadsRegenerateTitle::NAME => {
            let p: ThreadsRegenerateTitleParams = parse(params)?;
            let thread = require_thread_project(state, &ctx.principal, p.thread_id)?;
            let events = state.store.events_for_thread(p.thread_id).map_err(internal)?;
            let first = events.iter().find_map(|e| match &e.payload {
                EventPayload::TurnStarted { message, .. } => Some(message.clone()),
                _ => None,
            });
            let generated = match &first {
                Some(m) => state.orchestrator.generate_title(&thread, m).await.map_err(provider_err)?,
                None => None,
            };
            let title = generated
                .or_else(|| first.map(|m| crate::orchestrator::title_from_message(&m)))
                .unwrap_or_else(|| crate::orchestrator::DEFAULT_TITLE.into());
            let thread = state
                .orchestrator
                .update_thread_fields(ThreadsUpdateParams {
                    thread_id: p.thread_id,
                    title: Some(title),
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
                .map_err(bad)?;
            ok(thread)
        }
        ThreadsCheckpoints::NAME => {
            let p: ThreadsCheckpointsParams = parse(params)?;
            require_thread_project(state, &ctx.principal, p.thread_id)?;
            ok(ThreadsCheckpointsResult { checkpoints: state.store.checkpoints_for_thread(p.thread_id).map_err(internal)? })
        }
        ThreadsDiff::NAME => {
            let p: ThreadsDiffParams = parse(params)?;
            let source = p.source.clone().unwrap_or(match p.turn_id {
                Some(turn_id) => DiffSource::Turn { turn_id },
                None => DiffSource::Thread,
            });
            if p.root_id.is_some() && !matches!(source, DiffSource::Commit { .. }) {
                return Err(RpcError::invalid_params("A folder diff works for the commit source only."));
            }
            let t = git_scope(state, require_thread_project(state, &ctx.principal, p.thread_id)?, p.root_id, false)?;
            ok(state.orchestrator.diff_in(&t, source, p.include_patch, p.path.as_deref()).await.map_err(bad)?)
        }
        ThreadsRevert::NAME => {
            let p: ThreadsRevertParams = parse(params)?;
            require_thread_project(state, &ctx.principal, p.thread_id)?;
            ok(state.orchestrator.revert(p.thread_id, p.turn_id, p.restore_files).await.map_err(bad)?)
        }
        ThreadsFork::NAME => {
            let p: ThreadsForkParams = parse(params)?;
            require_thread_project(state, &ctx.principal, p.thread_id)?;
            ok(state.orchestrator.fork_thread(p).await.map_err(bad)?)
        }
        ThreadsRegenerate::NAME => {
            let p: ThreadsRegenerateParams = parse(params)?;
            require_thread_project(state, &ctx.principal, p.thread_id)?;
            ok(state.orchestrator.regenerate(p.thread_id).await.map_err(bad)?)
        }
        TerminalsCreate::NAME => {
            let p: TerminalsCreateParams = parse(params)?;
            let cwd = match (p.root_id, p.cwd, p.thread_id) {
                // One of the thread's own folders: never one it was not given.
                (Some(root_id), _, Some(t)) => {
                    let thread = require_thread_project(state, &ctx.principal, t)?;
                    root_folder(state, &ctx.principal, thread.project_id, Some(t), root_id)?.0.to_string_lossy().into_owned()
                }
                (Some(_), _, None) => return Err(RpcError::invalid_params("root_id needs thread_id")),
                (None, cwd, thread_id) => match (cwd, thread_id) {
                    (Some(c), Some(t)) => {
                        // An explicit folder is checked too: naming a thread must not widen where a
                        // restricted caller may start a shell beyond that thread's own folder and the
                        // projects it may use.
                        let thread = require_thread_project(state, &ctx.principal, t)?;
                        require_terminal_cwd(state, &ctx.principal, Some(&thread.cwd), &c)?;
                        c
                    }
                    (Some(c), None) => {
                        require_terminal_cwd(state, &ctx.principal, None, &c)?;
                        c
                    }
                    (None, Some(t)) => require_thread_project(state, &ctx.principal, t)?.cwd,
                    (None, None) => return Err(RpcError::invalid_params("thread_id or cwd is required")),
                },
            };
            require_terminal_folder(&cwd)?;
            // A new terminal is new work: refused retryably during a drain (#305).
            state.drain.refuse_if_closed().map_err(|e| bad(e.into()))?;
            let t = state.terminals.create(p.terminal_id, p.thread_id, cwd, p.cols, p.rows, p.command).map_err(internal)?;
            ok(t.info())
        }
        _ => {
            *slot = Some(params);
            Err(RpcError::method_not_found(method))
        }
    }
}

async fn dispatch_part_10(state: &AppState, ctx: &ConnectionCtx, method: &str, slot: &mut Option<Value>) -> Result<Value, RpcError> {
    let params = slot.take().unwrap_or_default();
    match method {
        TerminalsList::NAME => {
            let p: TerminalsListParams = parse_or_default(params)?;
            if let Some(tid) = p.thread_id {
                require_thread_project(state, &ctx.principal, tid)?;
            }
            let mut terminals = state.terminals.list(p.thread_id);
            if ctx.principal.allowed_projects.is_some() {
                terminals.retain(|info| require_terminal_project(state, &ctx.principal, info).is_ok());
            }
            ok(TerminalsListResult { terminals })
        }
        TerminalsInput::NAME => {
            use base64::Engine;
            let p: TerminalsInputParams = parse(params)?;
            let t = state.terminals.get(p.terminal_id).ok_or_else(|| RpcError::not_found("terminal"))?;
            require_terminal_project(state, &ctx.principal, &t.info())?;
            let bytes = base64::engine::general_purpose::STANDARD.decode(&p.data).map_err(RpcError::invalid_params)?;
            t.write(&bytes).map_err(internal)?;
            ok(Empty {})
        }
        TerminalsResize::NAME => {
            let p: TerminalsResizeParams = parse(params)?;
            let t = state.terminals.get(p.terminal_id).ok_or_else(|| RpcError::not_found("terminal"))?;
            require_terminal_project(state, &ctx.principal, &t.info())?;
            t.resize(p.cols, p.rows).map_err(internal)?;
            ok(Empty {})
        }
        TerminalsClose::NAME => {
            let p: TerminalsCloseParams = parse(params)?;
            if let Some(t) = state.terminals.get(p.terminal_id) {
                require_terminal_project(state, &ctx.principal, &t.info())?;
            }
            ctx.unsubscribe_terminal(p.terminal_id).await;
            state.terminals.close(p.terminal_id).map_err(bad)?;
            ok(Empty {})
        }
        TerminalsSubscribe::NAME => {
            let p: TerminalsSubscribeParams = parse(params)?;
            let t = state.terminals.get(p.terminal_id).ok_or_else(|| RpcError::not_found("terminal"))?;
            require_terminal_project(state, &ctx.principal, &t.info())?;
            ctx.subscribe_terminal(t, p.replay).await;
            ok(Empty {})
        }
        TerminalsUnsubscribe::NAME => {
            let p: TerminalsCloseParams = parse(params)?;
            ctx.unsubscribe_terminal(p.terminal_id).await;
            ok(Empty {})
        }
        TerminalsVisibility::NAME => {
            let p: TerminalsVisibilityParams = parse(params)?;
            let (paused, resumed) = state.terminals.set_connection_visibility(ctx.id, p.visible);
            if resumed {
                // Polling was paused while every client was hidden: refresh
                // git state now so the client that came back sees fresh
                // state, not the snapshot from before it hid.
                if let Err(error) = state.orchestrator.refresh_projects_git().await {
                    tracing::debug!(%error, "git refresh after visibility resume failed");
                }
            }
            ok(TerminalsVisibilityResult { paused })
        }
        TerminalsActivitySet::NAME => {
            // Per connection (#655): Light background sync stops this socket's
            // terminal reports until the computer is shown. No terminal is
            // touched; output subscriptions are separate and stay as they are.
            let p: TerminalsActivitySetParams = parse(params)?;
            ctx.set_terminal_activity(p.enabled);
            ok(Empty {})
        }
        TerminalsHistoryList::NAME => {
            let p: TerminalsHistoryListParams = parse_or_default(params)?;
            let project_id = match (p.project_id, p.thread_id) {
                (Some(project), _) => Some(project),
                (None, Some(thread_id)) => Some(require_thread_project(state, &ctx.principal, thread_id)?.project_id),
                (None, None) => None,
            };
            if let Some(project) = project_id
                && let Some(allowed) = &ctx.principal.allowed_projects
                && !allowed.contains(&project.to_string())
            {
                return Err(RpcError::forbidden("project"));
            }
            let allowed_projects: Option<Vec<ProjectId>> =
                ctx.principal.allowed_projects.as_ref().map(|ids| ids.iter().filter_map(|id| id.parse().ok()).collect());
            let allowed = allowed_projects.as_deref();
            let rows = state
                .store
                .command_history_search(
                    p.query.as_deref().unwrap_or(""),
                    project_id,
                    p.failures_only,
                    allowed,
                    p.limit.unwrap_or(100) as usize,
                )
                .map_err(internal)?;
            let total = state.store.command_history_count().map_err(internal)? as u32;
            let entries = rows
                .into_iter()
                .map(|row| CommandHistoryEntry {
                    id: row.id,
                    terminal_id: row.terminal_id,
                    thread_id: row.thread_id,
                    project_id: row.project_id,
                    project_name: row.project_name,
                    cwd: row.cwd,
                    command: row.command,
                    display_command: row.display_command,
                    secret_like: row.secret_like,
                    exit_code: row.exit_code,
                    started_at: row.started_at,
                    finished_at: row.finished_at,
                })
                .collect();
            ok(TerminalsHistoryListResult { entries, total, cap: koko_store::COMMAND_HISTORY_CAP as u32 })
        }
        TerminalsHistoryClear::NAME => {
            let allowed_projects: Option<Vec<ProjectId>> =
                ctx.principal.allowed_projects.as_ref().map(|ids| ids.iter().filter_map(|id| id.parse().ok()).collect());
            let cleared = state.store.command_history_clear(allowed_projects.as_deref()).map_err(internal)? as u32;
            ok(TerminalsHistoryClearResult { cleared })
        }
        SettingsGet::NAME => ok(state.settings.get()),
        ComputerStatusGet::NAME => ok(crate::computer::status(state.orchestrator.computer()).await),
        ComputerFrameGet::NAME => {
            let p: ComputerFrameParams = parse(params)?;
            require_thread_project(state, &ctx.principal, p.thread_id)?;
            let (frame, paused) = state.orchestrator.computer().frame(p.thread_id, p.after);
            ok(ComputerFrameResult { frame, paused })
        }
        ComputerSetup::NAME => {
            let p: ComputerSetupParams = parse(params)?;
            ok(crate::computer::setup(state.orchestrator.computer(), p.action).await.map_err(internal)?)
        }
        BrowserStatusGet::NAME => ok(state.orchestrator.browser().status().await),
        BrowserSetup::NAME => {
            let BrowserSetupParams { action: BrowserSetupAction::Install } = parse(params)?;
            ok(state.orchestrator.browser().install().await)
        }
        BrowserFrameGet::NAME => {
            let p: BrowserFrameParams = parse(params)?;
            require_thread_project(state, &ctx.principal, p.thread_id)?;
            ok(state.orchestrator.browser().frame(p).await)
        }
        BrowserCommandRun::NAME => {
            let p: BrowserCommandParams = parse(params)?;
            require_thread_project(state, &ctx.principal, p.thread_id)?;
            ok(state.orchestrator.browser_command(p.thread_id, p.command).await.map_err(bad)?)
        }
        BrowserInputSend::NAME => {
            let p: BrowserInputParams = parse(params)?;
            require_thread_project(state, &ctx.principal, p.thread_id)?;
            state.orchestrator.browser().input(p.thread_id, p.events).await.map_err(bad)?;
            ok(Empty {})
        }
        CursorStatusGet::NAME => ok(crate::cursor_setup::status(state).await),
        CursorSetup::NAME => {
            let p: CursorSetupParams = parse(params)?;
            ok(crate::cursor_setup::setup(state, p.action).await.map_err(bad)?)
        }
        AcpRegistryListMethod::NAME => ok(crate::acp_agents::registry_list(state, parse_or_default(params)?).await.map_err(bad)?),
        AcpRegistryIconsMethod::NAME => {
            let params: AcpRegistryIconsParams = parse(params)?;
            ok(AcpRegistryIcons { icons: crate::acp_agents::icons::icons(&state.paths.root, &params.ids).await })
        }
        AcpAgentsListMethod::NAME => ok(crate::acp_agents::agents_list(state, parse_or_default(params)?).await.map_err(bad)?),
        AcpAgentsInstall::NAME => ok(crate::acp_agents::install(state, parse(params)?).await.map_err(bad)?),
        AcpAgentsAddLocal::NAME => ok(crate::acp_agents::add_local(state, parse(params)?).await.map_err(bad)?),
        AcpAgentsUpdate::NAME => ok(crate::acp_agents::update(state, parse(params)?).await.map_err(bad)?),
        AcpAgentsSetSecret::NAME => ok(crate::acp_agents::set_secret(state, parse(params)?).await.map_err(bad)?),
        AcpAgentsRemove::NAME => {
            crate::acp_agents::remove(state, parse(params)?).await.map_err(bad)?;
            ok(Empty {})
        }
        ComputerNotesList::NAME => ok(ComputerNotesResult { notes: state.orchestrator.computer().notes().list() }),
        ComputerNoteSet::NAME => {
            let p: ComputerNoteSetParams = parse(params)?;
            let notes = state.orchestrator.computer().notes();
            let app = match p.app {
                Some(app) => Some(app),
                None if notes.get(&p.bundle_id).is_none() => crate::computer::app_name(&p.bundle_id).await,
                None => None,
            };
            notes.set(&p.bundle_id, app.as_deref(), &p.text).map_err(bad)?;
            ok(ComputerNotesResult { notes: notes.list() })
        }
        SecretsTarget::NAME => {
            let p: SecretsTargetParams = parse(params)?;
            let cwd = secrets_workspace(state, &ctx.principal, &p.workspace)?;
            ok(crate::secrets::check_pasted(std::path::Path::new(&cwd), p.file.as_deref(), &p.env_key).await.map_err(bad)?)
        }
        SecretsStore::NAME => {
            let p: SecretsStoreParams = parse(params)?;
            let cwd = secrets_workspace(state, &ctx.principal, &p.workspace)?;
            ok(crate::secrets::store_pasted(std::path::Path::new(&cwd), p.file.as_deref(), &p.env_key, p.value, p.add_to_gitignore)
                .await
                .map_err(bad)?)
        }
        SecretsAdd::NAME => {
            let p: SecretsAddParams = parse(params)?;
            let cwd = secrets_workspace(state, &ctx.principal, &p.workspace)?;
            ok(crate::secrets::add_secret(std::path::Path::new(&cwd), p.file.as_deref(), &p.env_key, p.value).await.map_err(bad)?)
        }
        _ => {
            *slot = Some(params);
            Err(RpcError::method_not_found(method))
        }
    }
}

async fn dispatch_part_11(state: &AppState, ctx: &ConnectionCtx, method: &str, slot: &mut Option<Value>) -> Result<Value, RpcError> {
    let params = slot.take().unwrap_or_default();
    match method {
        SettingsUpdate::NAME => {
            let p: SettingsUpdateParams = parse(params)?;
            // Antigravity's MCP list is machine-wide: change it only when the switch flips, and refuse
            // the switch when someone else's `koko` entry holds the name. A missing `agy` is not an error.
            let before = state.settings.get();
            let was_on = before.antigravity.koko_tools;
            let wants = p.settings.antigravity.koko_tools;
            if wants && !was_on {
                match crate::antigravity_mcp::turn_on(&p.settings).await {
                    Err(crate::antigravity_mcp::Failure::Foreign) => return Err(RpcError::invalid_params(crate::antigravity_mcp::FOREIGN)),
                    Err(error) => tracing::warn!(%error, "could not add Koko's Antigravity MCP entry"),
                    Ok(()) => {}
                }
            }
            // Against the document the client edited, so account values that arrived meanwhile stay (#378).
            let updated =
                state.settings.replace(p.settings, p.base.as_ref(), crate::auth::is_bootstrap(state, &ctx.principal)).map_err(|error| {
                    if error.is::<crate::settings::RelayPolicyDenied>() {
                        RpcError::new(codes::FORBIDDEN, error.to_string())
                    } else {
                        internal(error)
                    }
                })?;
            state.network.refresh_trusted_relays(&state.settings);
            if was_on
                && !wants
                && let Err(error) = crate::antigravity_mcp::turn_off(&updated).await
            {
                tracing::warn!(%error, "could not remove Koko's Antigravity MCP entry");
            }
            state.orchestrator.usage().settings_changed();
            // A provider disabled or an account removed by this edit is
            // withdrawn (#720): running turns stop like a user stop, and
            // work queued before the edit stays refused after a re-enable.
            for kind in updated.disabled_providers.difference(&before.disabled_providers) {
                state.orchestrator.revoke_provider(*kind, "the provider was disabled").await;
            }
            for (kind, provider) in &before.providers {
                for instance in provider.accounts.keys() {
                    if !updated.providers.get(kind).is_some_and(|next| next.accounts.contains_key(instance)) {
                        state
                            .orchestrator
                            .revoke_account(&ProviderInstance { kind: *kind, instance: instance.clone() }, "the account was removed")
                            .await;
                    }
                }
            }
            ok(updated)
        }
        SettingsNetworkViewMethod::NAME => ok(crate::settings_share::network_view(state).await),
        SettingsShare::NAME => {
            let p: koko_protocol::SettingsShareParams = parse(params)?;
            if ctx.principal.allowed_machines.is_some() {
                let Some(ref machines) = p.machines else {
                    return Err(RpcError::forbidden("machine access restricted"));
                };
                for m in machines {
                    require_machine(state, &ctx.principal, m)?;
                }
            }
            ok(crate::settings_share::share(state, p).await?)
        }
        PluginsInventory::NAME => ok(crate::plugins::inventory(state).await?),
        PluginsNetworkViewMethod::NAME => ok(crate::network::plugin_sync::network_view(state).await?),
        PluginsCopy::NAME => {
            let p: koko_protocol::PluginsCopyParams = parse(params)?;
            if ctx.principal.allowed_machines.is_some() {
                if let Some(ref from) = p.from {
                    require_machine(state, &ctx.principal, from)?;
                } else {
                    require_machine(state, &ctx.principal, &state.environment_id)?;
                }
                for target in &p.to {
                    require_machine(state, &ctx.principal, &target.machine)?;
                }
            }
            ok(crate::network::plugin_sync::copy(state, p).await?)
        }
        SkillsInventoryMethod::NAME => ok(crate::network::skill_sync::inventory(state).await?),
        SkillsNetworkViewMethod::NAME => ok(crate::network::skill_sync::network_view(state).await?),
        SkillsCopy::NAME => {
            let p: koko_protocol::SkillsCopyParams = parse(params)?;
            if ctx.principal.allowed_machines.is_some() {
                if let Some(ref from) = p.from {
                    require_machine(state, &ctx.principal, from)?;
                } else {
                    require_machine(state, &ctx.principal, &state.environment_id)?;
                }
                for target in &p.to {
                    require_machine(state, &ctx.principal, &target.machine)?;
                }
            }
            ok(crate::network::skill_sync::copy(state, p).await?)
        }
        UsageSummary::NAME => {
            let p: UsageSummaryParams = parse_or_default(params)?;
            ok(state.orchestrator.usage_summary(p).await.map_err(internal)?)
        }
        UsageLimits::NAME => {
            let p: UsageLimitsParams = parse_or_default(params)?;
            ok(state.orchestrator.usage_limits(p).await)
        }
        UsageQuotaSourcesGet::NAME => ok(state.orchestrator.quota_sources_get()),
        UsageQuotaSourcesSet::NAME => {
            let p: QuotaSourcesSetParams = parse(params)?;
            ok(state.orchestrator.quota_sources_set(p.sources).await.map_err(bad)?)
        }
        UsageResetCreditRedeem::NAME => {
            let p: ResetCreditRedeemParams = parse(params)?;
            ok(state.orchestrator.redeem_reset_credit(p).await.map_err(bad)?)
        }
        PairingCreate::NAME => {
            let p: PairingCreateParams = parse_or_default(params)?;
            let endpoints = crate::access::endpoints(state).await;
            let require_approval = p.require_approval;
            let (code, expires_at, pairing_id) = state.pairing.create_tracked(p).map_err(bad)?;
            ok(PairingCreateResult { code, expires_at, endpoints, pairing_id: Some(pairing_id), require_approval })
        }
        PairingStatus::NAME => {
            let p: PairingStatusParams = parse(params)?;
            ok(state.pairing.status(p.pairing_id))
        }
        PairingApprove::NAME => {
            let p: PairingStatusParams = parse(params)?;
            ok(state.pairing.approve(p.pairing_id)?)
        }
        PairingReject::NAME => {
            let p: PairingStatusParams = parse(params)?;
            ok(state.pairing.reject(p.pairing_id)?)
        }
        PairingCancel::NAME => {
            let p: PairingStatusParams = parse(params)?;
            ok(state.pairing.cancel(p.pairing_id)?)
        }
        ExposureGet::NAME => ok(crate::access::exposure(state).await),
        ExposureSet::NAME => {
            let p: ExposureSetParams = parse(params)?;
            ok(crate::access::set_exposure(state, p.tailscale, p.mode).await.map_err(|e| internal(format!("{e:#}")))?)
        }
        TokensList::NAME => ok(TokensListResult { tokens: state.store.tokens_list().map_err(internal)? }),
        TokensRevoke::NAME => {
            let p: TokensRevokeParams = parse(params)?;
            if p.token_id == ctx.principal.token_id {
                return Err(RpcError::invalid_params("a token cannot revoke itself"));
            }
            let device = state.store.token_device(p.token_id).map_err(internal)?;
            state.store.token_revoke(p.token_id).map_err(internal)?;
            state.step_up.revoke(p.token_id);
            let _ = state.revoked_tokens.send(p.token_id);
            state.previews.revoke_principal(p.token_id);
            state.network.pages.revoke_principal(p.token_id);
            // A device is revoked on every machine, not only the one it was revoked on (§3.4).
            if let Some(device) = device {
                crate::network::client_grant::revoke_device_everywhere(state, &device).await;
            }
            ok(Empty {})
        }
        TokensRevokeAll::NAME => {
            let p: TokensRevokeAllParams = parse_or_default(params)?;
            let boot = state.bootstrap_token_id.to_string();
            let self_id = ctx.principal.token_id.to_string();
            let mut keep = vec![boot.as_str()];
            if p.except_self.unwrap_or(false) && ctx.principal.token_id != state.bootstrap_token_id {
                keep.push(self_id.as_str());
            }
            let revoked = state.store.tokens_revoke_all_except(&keep).map_err(internal)?;
            let mut devices = std::collections::HashSet::new();
            for item in &revoked {
                state.step_up.revoke(item.id);
                let _ = state.revoked_tokens.send(item.id);
                state.previews.revoke_principal(item.id);
                state.network.pages.revoke_principal(item.id);
                if let Some(device_id) = &item.device_id {
                    devices.insert(device_id.clone());
                }
            }
            for device_id in devices {
                crate::network::client_grant::revoke_device_everywhere(state, &device_id).await;
            }
            ok(TokensRevokeAllResult { revoked: revoked.len() })
        }
        TokensRestore::NAME => {
            let p: TokensRevokeParams = parse(params)?;
            if p.token_id == state.bootstrap_token_id {
                return Err(RpcError::invalid_params("the bootstrap token cannot be restored or deleted"));
            }
            let Some(token) = state.store.tokens_list().map_err(internal)?.into_iter().find(|t| t.id == p.token_id) else {
                return Err(RpcError::not_found("paired device"));
            };
            if !token.revoked {
                return Err(RpcError::invalid_params("this device is not revoked"));
            }
            if token.expires_at.is_some_and(|exp| exp <= chrono::Utc::now()) {
                return Err(RpcError::invalid_params("this device's access already expired; pair it again"));
            }
            // A device revoked on the network stays revoked there: restoring only this
            // machine's copy would hand back a key the next sync revokes again.
            if let Some(device) = state.store.token_device(p.token_id).map_err(internal)?
                && state.network.membership().is_some_and(|m| m.projection().is_device_revoked(&device))
            {
                return Err(RpcError::invalid_params("this device was revoked on your network; pair it again"));
            }
            if !state.store.token_restore(p.token_id).map_err(internal)? {
                return Err(RpcError::invalid_params("this device is not revoked"));
            }
            ok(Empty {})
        }
        TokensDelete::NAME => {
            let p: TokensRevokeParams = parse(params)?;
            if p.token_id == state.bootstrap_token_id {
                return Err(RpcError::invalid_params("the bootstrap token cannot be restored or deleted"));
            }
            if !state.store.token_delete(p.token_id).map_err(internal)? {
                return Err(RpcError::invalid_params("only a revoked device can be deleted; revoke it first"));
            }
            ok(Empty {})
        }
        AccessStepUpRequest::NAME => {
            let _p: StepUpRequestParams = parse_or_default(params)?;
            ok(state.step_up.request(ctx.principal.token_id).map_err(bad)?)
        }
        AccessStepUpConfirm::NAME => {
            if !crate::auth::is_bootstrap(state, &ctx.principal) {
                return Err(RpcError::new(codes::FORBIDDEN, "step-up confirmation requires the local bootstrap client"));
            }
            let p: StepUpConfirmParams = parse(params)?;
            ok(state.step_up.confirm(&state.store, p)?)
        }
        FilesSearch::NAME => {
            let p: FilesSearchParams = parse(params)?;
            let root = match p.root_id {
                Some(root_id) => root_folder(state, &ctx.principal, p.project_id, p.thread_id, root_id)?.0,
                None => files_root(state, &ctx.principal, p.project_id, p.thread_id)?,
            };
            // A panel's new query cancels its previous in-flight search; the
            // superseded search answers empty and its client has moved on.
            let panel = p.panel.as_deref().filter(|panel| !panel.is_empty() && panel.len() <= 128);
            let search = panel.map(|panel| state.panel_searches.begin(ctx.id, panel));
            let work = async { crate::files::search(&state.file_indexes, &root, &p.query, p.limit as usize).await.map_err(internal) };
            let (files, folders, total) = match &search {
                Some(search) => {
                    tokio::select! {
                        biased;
                        _ = search.token().cancelled() => (Vec::new(), Vec::new(), 0),
                        result = work => result?,
                    }
                }
                None => work.await?,
            };
            ok(FilesSearchResult { files, folders, total })
        }
        FilesSearchContent::NAME => {
            let p: FilesSearchContentParams = parse(params)?;
            let root = match p.root_id {
                Some(root_id) => root_folder(state, &ctx.principal, p.project_id, p.thread_id, root_id)?.0,
                None => files_root(state, &ctx.principal, p.project_id, p.thread_id)?,
            };
            let panel = p.panel.as_deref().filter(|panel| !panel.is_empty() && panel.len() <= 128);
            let search = panel.map(|panel| state.panel_searches.begin(ctx.id, panel));
            let work = async {
                crate::files::search_content(
                    &state.file_indexes,
                    &root,
                    &p.query,
                    p.case_sensitive,
                    p.whole_word,
                    p.limit as usize,
                    p.cursor.as_deref(),
                )
                .await
                .map_err(bad)
            };
            let result = match &search {
                Some(search) => {
                    tokio::select! {
                        biased;
                        _ = search.token().cancelled() => FilesSearchContentResult {
                            matches: Vec::new(),
                            next_cursor: None,
                            total_files: 0,
                            skipped_binary: 0,
                            skipped_large: 0,
                        },
                        result = work => result?,
                    }
                }
                None => work.await?,
            };
            ok(result)
        }
        FilesList::NAME => {
            let p: FilesListParams = parse(params)?;
            let root = match p.root_id {
                Some(root_id) => root_folder(state, &ctx.principal, p.project_id, p.thread_id, root_id)?.0,
                None => files_root(state, &ctx.principal, p.project_id, p.thread_id)?,
            };
            let entries = state.dir_listings.list(&root, &p.path).await.map_err(bad)?;
            ok(FilesListResult { entries })
        }
        FilesRead::NAME => {
            let p: FilesReadParams = parse(params)?;
            require_project(&ctx.principal, p.project_id)?;
            let base = match p.root_id {
                Some(root_id) => root_folder(state, &ctx.principal, p.project_id, None, root_id)?.0,
                None => {
                    let project = state.store.project_get(p.project_id).map_err(internal)?.ok_or_else(|| RpcError::not_found("project"))?;
                    std::path::PathBuf::from(project.path)
                }
            };
            ok(crate::files::read_file_as(&base, &p.path, p.max_bytes, p.if_version.as_deref(), p.encoding.as_deref())
                .await
                .map_err(bad)?)
        }
        FilesWrite::NAME => {
            let p: FilesWriteParams = parse(params)?;
            require_project(&ctx.principal, p.project_id)?;
            let base = match p.root_id {
                Some(root_id) => {
                    let (base, writable) = root_folder(state, &ctx.principal, p.project_id, None, root_id)?;
                    if !writable {
                        return Err(RpcError::forbidden(
                            "This folder is read-only in this project. Change its access in Folders to edit it.",
                        ));
                    }
                    base
                }
                None => {
                    let project = state.store.project_get(p.project_id).map_err(internal)?.ok_or_else(|| RpcError::not_found("project"))?;
                    std::path::PathBuf::from(project.path)
                }
            };
            ok(crate::files::write_file_as(
                &base,
                &p.path,
                p.content,
                p.expected_version.as_deref(),
                p.encoding.as_deref(),
                p.convert_to_utf8,
            )
            .await
            .map_err(write_error)?)
        }
        _ => {
            *slot = Some(params);
            Err(RpcError::method_not_found(method))
        }
    }
}

/// Where `files.list` / `files.search` look: the project root, or the workspace of one of its threads.
/// The additional folder `root_id` names (#997), and whether it may be written. Without a thread it is the project's
/// folder at the project's access; with one it must be a folder that thread was given, at the thread's narrower access.
/// A token limited to some projects never reaches folders outside them.
fn root_folder(
    state: &AppState,
    principal: &crate::auth::Principal,
    project_id: ProjectId,
    thread_id: Option<ThreadId>,
    root_id: ProjectRootId,
) -> Result<(std::path::PathBuf, bool), RpcError> {
    require_project(principal, project_id)?;
    if principal.allowed_projects.is_some() {
        return Err(RpcError::forbidden("project access restricted"));
    }
    let project = state.store.project_get(project_id).map_err(internal)?.ok_or_else(|| RpcError::not_found("project"))?;
    let (path, access) = match thread_id {
        Some(id) => {
            let thread = require_thread_project(state, principal, id)?;
            if thread.project_id != project.id {
                return Err(RpcError::invalid_params("the thread is not in this project"));
            }
            let root = crate::orchestrator::thread_roots::effective(&thread, &project)
                .into_iter()
                .find(|root| root.root_id == root_id)
                .ok_or_else(|| RpcError::not_found("folder"))?;
            (root.effective_path, root.access)
        }
        None => {
            let root = project.roots.iter().find(|root| root.id == root_id).ok_or_else(|| RpcError::not_found("folder"))?;
            (root.path.clone(), root.access)
        }
    };
    if !std::path::Path::new(&path).is_dir() {
        return Err(RpcError::not_found("folder"));
    }
    Ok((std::path::PathBuf::from(path), access == RootAccess::ReadWrite))
}

/// `thread` narrowed to one of its additional folders for a Git action (#997): its working
/// directory becomes the folder's (its own worktree in a worktree chat), as a single checkout.
/// A folder that is not part of the chat, not a Git checkout or, for `write`, read-only is refused:
/// the action never falls back to the main checkout.
fn git_scope(state: &AppState, thread: Thread, root_id: Option<ProjectRootId>, write: bool) -> Result<Thread, RpcError> {
    let Some(root_id) = root_id else { return Ok(thread) };
    let project = state.store.project_get(thread.project_id).map_err(internal)?.ok_or_else(|| RpcError::not_found("project"))?;
    let root = crate::orchestrator::thread_roots::effective(&thread, &project)
        .into_iter()
        .find(|root| root.root_id == root_id)
        .ok_or_else(|| RpcError::not_found("folder"))?;
    if !root.is_git {
        return Err(RpcError::invalid_params(format!("{} is not a Git repository.", root.alias)));
    }
    if write && root.access != RootAccess::ReadWrite {
        return Err(RpcError::forbidden("This folder is read-only in this project. Change its access in Folders to edit it."));
    }
    Ok(Thread { cwd: root.effective_path, worktree: root.worktree, members: Vec::new(), ..thread })
}

fn files_root(
    state: &AppState,
    principal: &crate::auth::Principal,
    project_id: ProjectId,
    thread_id: Option<ThreadId>,
) -> Result<std::path::PathBuf, RpcError> {
    require_project(principal, project_id)?;
    let project = state.store.project_get(project_id).map_err(internal)?.ok_or_else(|| RpcError::not_found("project"))?;
    let thread = match thread_id {
        Some(id) => Some(require_thread_project(state, principal, id)?),
        None => None,
    };
    crate::files::listing_root(project.id, &project.path, thread.as_ref().map(|t| (t.project_id, t.cwd.as_str()))).map_err(bad)
}

async fn dispatch_part_12(state: &AppState, ctx: &ConnectionCtx, method: &str, slot: &mut Option<Value>) -> Result<Value, RpcError> {
    let params = slot.take().unwrap_or_default();
    match method {
        ThreadFileRead::NAME => {
            let p: ThreadFileReadParams = parse(params)?;
            let thread = require_thread_project(state, &ctx.principal, p.thread_id)?;
            let mut outside = crate::files_outside::access(state, thread.id, crate::auth::is_bootstrap(state, &ctx.principal));
            // A link into one of the thread's own folders opens like the agent's working files, read-only (#997).
            if ctx.principal.allowed_projects.is_none()
                && let Some(project) = state.store.project_get(thread.project_id).map_err(internal)?
            {
                let roots = crate::orchestrator::thread_roots::effective(&thread, &project);
                outside = outside.with_folders(roots.iter().filter_map(|root| std::fs::canonicalize(&root.effective_path).ok()));
            }
            ok(crate::files::read_thread_file_as(
                &state.file_indexes,
                std::path::Path::new(&thread.cwd),
                &p.path,
                p.max_bytes,
                p.if_version.as_deref(),
                &outside,
                p.encoding.as_deref(),
            )
            .await
            .map_err(bad)?)
        }
        ThreadFileOutside::NAME => {
            let p: ThreadFileOutsideParams = parse(params)?;
            let thread = require_thread_project(state, &ctx.principal, p.thread_id)?;
            let local = crate::auth::is_bootstrap(state, &ctx.principal);
            ok(crate::files_outside::outside(state, local, &thread, &p).await.map_err(bad)?)
        }
        ThreadPdf::NAME => {
            let p: ThreadPdfParams = parse(params)?;
            let thread = require_thread_project(state, &ctx.principal, p.thread_id)?;
            ok(crate::thread_pdf::get(state, Some(ctx.principal.token_id), &thread, p).await?)
        }
        ThreadVideo::NAME => {
            let p: ThreadVideoParams = parse(params)?;
            let thread = require_thread_project(state, &ctx.principal, p.thread_id)?;
            ok(crate::thread_video::get(state, Some(ctx.principal.token_id), &thread, p).await?)
        }
        ThreadFileWrite::NAME => {
            let p: ThreadFileWriteParams = parse(params)?;
            let thread = require_thread_project(state, &ctx.principal, p.thread_id)?;
            ok(crate::files::write_thread_file_as(
                std::path::Path::new(&thread.cwd),
                &p.path,
                p.content,
                p.expected_version.as_deref(),
                p.encoding.as_deref(),
                p.convert_to_utf8,
            )
            .await
            .map_err(write_error)?)
        }
        ThreadFilesResolve::NAME => {
            let p: ThreadFilesResolveParams = parse(params)?;
            if p.paths.len() > crate::files::MAX_RESOLVE_PATHS {
                return Err(RpcError::invalid_params(format!("Send at most {} paths at a time.", crate::files::MAX_RESOLVE_PATHS)));
            }
            let thread = require_thread_project(state, &ctx.principal, p.thread_id)?;
            let paths = crate::files::resolve_thread_files(&state.file_indexes, std::path::Path::new(&thread.cwd), &p.paths)
                .await
                .map_err(internal)?;
            ok(ThreadFilesResolveResult { paths })
        }
        HtmlPublish::NAME => {
            let p: HtmlPublishParams = parse(params)?;
            require_thread_project(state, &ctx.principal, p.thread_id)?;
            let turn = state
                .store
                .visual_latest_turn(p.thread_id)
                .map_err(internal)?
                .ok_or_else(|| RpcError::invalid_params("Send a message in this thread before publishing a visual."))?;
            if p.await_answer == Some(true) || p.answer_schema.is_some() {
                return Err(RpcError::invalid_params(
                    "Only an agent's koko_html_publish can wait for an answer. Publish without await_answer.",
                ));
            }
            let event =
                crate::visuals::publish(&state.store, &state.events, &state.paths, p.thread_id, turn, &p.html, &p.title, p.height, None)
                    .await
                    .map_err(bad)?;
            let EventPayload::HtmlPublished { visual } = &event.payload else { unreachable!() };
            let result = HtmlPublishResult { visual: visual.clone() };
            ok(result)
        }
        HtmlPreview::NAME => {
            let p: HtmlPreviewParams = parse(params)?;
            require_thread_project(state, &ctx.principal, p.thread_id)?;
            ok(crate::visuals::preview(&state.paths, p).await.map_err(bad)?)
        }
        PreviewOpen::NAME => {
            let p: PreviewOpenParams = parse(params)?;
            let thread = require_thread_project(state, &ctx.principal, p.thread_id)?;
            ok(crate::previews::open(state, Some(ctx.principal.token_id), &thread, &p).await.map_err(preview_error)?)
        }
        PreviewServerOpen::NAME => {
            let p: PreviewServerOpenParams = parse(params)?;
            ok(crate::previews::open_server(state, ctx.principal.token_id, &p).await.map_err(preview_error)?)
        }
        PreviewClose::NAME => {
            let p: PreviewCloseParams = parse(params)?;
            state.previews.revoke(&p.ticket);
            ok(Empty {})
        }
        HtmlRead::NAME => {
            let p: HtmlReadParams = parse(params)?;
            require_thread_project(state, &ctx.principal, p.thread_id)?;
            ok(crate::visuals::read(&state.store, p).map_err(bad)?)
        }
        HtmlSnapshot::NAME => {
            let p: HtmlSnapshotParams = parse(params)?;
            require_thread_project(state, &ctx.principal, p.thread_id)?;
            ok(crate::visuals::snapshot(&state.store, &state.paths, p).await.map_err(bad)?)
        }
        HtmlFrame::NAME => {
            let p: HtmlReadParams = parse(params)?;
            require_thread_project(state, &ctx.principal, p.thread_id)?;
            ok(crate::visuals::issue(&state.store, p).map_err(bad)?)
        }
        McpAppFrame::NAME => {
            let p: McpAppFrameParams = parse(params)?;
            require_thread_project(state, &ctx.principal, p.thread_id)?;
            ok(state.orchestrator.mcp_app_frame(p).map_err(bad)?)
        }
        McpAppTool::NAME => {
            let p: McpAppToolParams = parse(params)?;
            require_thread_project(state, &ctx.principal, p.thread_id)?;
            ok(state.orchestrator.mcp_app_tool(p).await.map_err(bad)?)
        }
        McpAppCall::NAME => {
            let p: McpAppCallParams = parse(params)?;
            require_thread_project(state, &ctx.principal, p.thread_id)?;
            ok(state.orchestrator.mcp_app_call(p).await.map_err(bad)?)
        }
        McpAppRead::NAME => {
            let p: McpAppReadParams = parse(params)?;
            require_thread_project(state, &ctx.principal, p.thread_id)?;
            ok(state.orchestrator.mcp_app_read(p).await.map_err(bad)?)
        }
        McpAppContext::NAME => {
            let p: McpAppContextParams = parse(params)?;
            require_thread_project(state, &ctx.principal, p.thread_id)?;
            state.orchestrator.mcp_app_context(p).map_err(bad)?;
            ok(Empty {})
        }
        HtmlRevoke::NAME => {
            let p: HtmlRevokeParams = parse(params)?;
            require_thread_project(state, &ctx.principal, p.thread_id)?;
            crate::visuals::revoke(p);
            ok(Empty {})
        }
        _ => {
            *slot = Some(params);
            Err(RpcError::method_not_found(method))
        }
    }
}

async fn dispatch_part_13(state: &AppState, ctx: &ConnectionCtx, method: &str, slot: &mut Option<Value>) -> Result<Value, RpcError> {
    let params = slot.take().unwrap_or_default();
    match method {
        PreviewProbe::NAME => {
            let p: PreviewProbeParams = parse(params)?;
            match crate::previews::probe::probe(&p.url).await {
                Ok(result) => ok(result),
                Err(_) => Err(RpcError::new(codes::INVALID_PARAMS, "Preview addresses must be on this computer or its private network.")
                    .with_data(serde_json::json!({ "reason": "invalid_address" }))),
            }
        }
        PreviewServersList::NAME => {
            let p: PreviewServersListParams = parse_or_default(params)?;
            if let Some(tid) = p.thread_id {
                require_thread_project(state, &ctx.principal, tid)?;
            }
            ok(crate::previews::discovery::servers_list(state, p.thread_id).await.map_err(bad)?)
        }
        ArtifactsList::NAME => {
            let p: ArtifactsListParams = parse(params)?;
            let _thread = require_thread_project(state, &ctx.principal, p.thread_id)?;
            let limit = p.limit.clamp(1, 100) as usize;
            let mut artifacts = state.store.artifact_calls(p.thread_id, p.before_seq, limit as u32 + 1).map_err(internal)?;
            let more = artifacts.len() > limit;
            artifacts.truncate(limit);
            let next_before_seq = more.then(|| artifacts.last().unwrap().seq);
            ok(ArtifactsListResult { artifacts, next_before_seq })
        }
        ArtifactRead::NAME => {
            let p: ArtifactReadParams = parse(params)?;
            require_thread_project(state, &ctx.principal, p.thread_id)?;
            ok(crate::artifacts::read(state, p).await.map_err(bad)?)
        }
        ArtifactPreview::NAME => {
            let p: ArtifactReadParams = parse(params)?;
            require_thread_project(state, &ctx.principal, p.thread_id)?;
            ok(ArtifactPreviewResult { ticket: crate::artifacts::issue(state, p).await.map_err(bad)? })
        }
        IntegrationsList::NAME => {
            let p: IntegrationsListParams = parse(params)?;
            require_project(&ctx.principal, p.project_id)?;
            ok(crate::integrations::list(state, p).await.map_err(bad)?)
        }
        IntegrationChange::NAME => {
            let p: IntegrationChangeParams = parse(params)?;
            require_project(&ctx.principal, p.project_id)?;
            ok(crate::integrations::change(state, p).await.map_err(bad)?)
        }
        IntegrationLogin::NAME => {
            let p: IntegrationLoginParams = parse(params)?;
            require_thread_project(state, &ctx.principal, p.thread_id)?;
            ok(crate::integrations::login(state, p).await.map_err(bad)?)
        }
        SkillsList::NAME => {
            let p: SkillsListParams = parse(params)?;
            ok(SkillsListResult { skills: list_skills(state, &ctx.principal, p).await? })
        }
        SkillsRead::NAME => {
            let p: SkillsReadParams = parse(params)?;
            // Only a skill Koko lists opens: the project's, for its agent, or one in a user skill folder.
            let skills = match p.project_id {
                Some(project_id) => {
                    let provider =
                        p.provider.ok_or_else(|| RpcError::invalid_params("A project's skill is read with its agent (provider)."))?;
                    require_project(&ctx.principal, project_id)?;
                    match crate::skill_read::cached_listing(&skill_listing_key(project_id, provider, p.instance.as_deref())) {
                        Some(skills) => skills,
                        None => {
                            let params = SkillsListParams {
                                instance: p.instance.clone(),
                                project_id,
                                provider,
                                include_other_agents: true,
                                skills_only: true,
                            };
                            list_skills(state, &ctx.principal, params).await?
                        }
                    }
                }
                None if ctx.principal.allowed_projects.is_some() => return Err(RpcError::forbidden("project access restricted")),
                None => crate::skills::list_homes(state.skill_homes.resolve()).await.map_err(internal)?,
            };
            let requested = p.path.clone();
            let found = tokio::task::spawn_blocking(move || crate::skill_read::find(&skills, &requested)).await.map_err(internal)?;
            let Some((skill, file)) = found else { return Err(RpcError::not_found("skill")) };
            ok(crate::skill_read::read(skill, &file, p.file.as_deref(), p.max_bytes).await.map_err(bad)?)
        }
        GitStatusMethod::NAME => {
            let p: GitStatusParams = parse(params)?;
            let t = git_scope(state, require_thread_project(state, &ctx.principal, p.thread_id)?, p.root_id, false)?;
            state.orchestrator.refresh_project_git(t.project_id).await.map_err(internal)?;
            if !t.members.is_empty() {
                return ok(state.orchestrator.group_git_status(&t).await.map_err(internal)?);
            }
            ok(crate::github::status(std::path::Path::new(&t.cwd)).await.map_err(internal)?)
        }
        GitLog::NAME => {
            let p: GitLogParams = parse(params)?;
            let t = git_scope(state, require_thread_project(state, &ctx.principal, p.thread_id)?, p.root_id, false)?;
            ok(state.orchestrator.git_log_in(&p, &t).await.map_err(bad)?)
        }
        _ => {
            *slot = Some(params);
            Err(RpcError::method_not_found(method))
        }
    }
}

/// `skills.read`'s cache key for one project's listing for one agent account.
fn skill_listing_key(project_id: ProjectId, provider: ProviderKind, instance: Option<&str>) -> String {
    format!("{project_id}|{provider:?}|{}", instance.unwrap_or(""))
}

/// One project's skills for one agent (`skills.list`). A listing that takes in other agents' folders is kept briefly for
/// `skills.read`, so a skill page opened from a chip that just listed them does not run the agent's discovery again.
async fn list_skills(state: &AppState, principal: &crate::auth::Principal, p: SkillsListParams) -> Result<Vec<SkillInfo>, RpcError> {
    let key = skill_listing_key(p.project_id, p.provider, p.instance.as_deref());
    let keep = p.include_other_agents;
    let skills = list_skills_uncached(state, principal, p).await?;
    if keep {
        crate::skill_read::keep_listing(key, &skills);
    }
    Ok(skills)
}

async fn list_skills_uncached(
    state: &AppState,
    principal: &crate::auth::Principal,
    p: SkillsListParams,
) -> Result<Vec<SkillInfo>, RpcError> {
    require_project(principal, p.project_id)?;
    // A machine that has never had a free chat has no free-chat project yet; a new free chat's `/` list still needs one.
    let project = match state.store.project_get(p.project_id).map_err(internal)? {
        Some(project) => project,
        None if is_free_chat_project(p.project_id) => state.orchestrator.ensure_free_chat_project().map_err(internal)?,
        None => return Err(RpcError::not_found("project")),
    };
    let cwd = std::path::Path::new(&project.path);
    let settings = state.settings.get();
    let mut provider_settings = settings.providers.get(&p.provider).cloned().unwrap_or_default();
    crate::provider_assets::prepare(&provider_settings, p.provider).map_err(bad)?;
    if p.provider == ProviderKind::Omp
        && let Some(profile) = provider_settings.project_profiles.get(&project.path).cloned()
    {
        provider_settings.env.insert("OMP_PROFILE".into(), profile);
    }
    let instance = crate::provider_accounts::resolve(&provider_settings, cwd.to_str(), p.instance.as_deref());
    provider_settings.env = crate::provider_accounts::environment(&provider_settings, p.provider, &instance).map_err(bad)?;
    let binary = provider_settings.binary.as_ref().map(std::path::PathBuf::from);
    // Folder I/O is independent of provider startup. Resolve duplicates only once both lists are known.
    let other_agents = async {
        if !p.include_other_agents {
            return Ok(Vec::new());
        }
        let homes = state.skill_homes.resolve().into_iter().filter(|(home, _)| !home.readers().contains(&p.provider)).collect();
        crate::skills::list_homes(homes).await.map_err(internal)
    };
    let own_skills = async {
        let skills = match p.provider {
            ProviderKind::ClaudeCode => {
                let mut skills = crate::skills::list(cwd, p.provider, &provider_settings.env).await.map_err(internal)?;
                let context =
                    koko_drivers::ProbeContext { binary: binary.clone(), cwd: Some(cwd.to_path_buf()), env: provider_settings.env.clone() };
                if let Ok(roots) = koko_drivers::claude_integrations::skill_roots(&context).await {
                    skills.extend(crate::skills::plugin_skills(roots).await.map_err(internal)?);
                }
                skills
            }
            ProviderKind::Codex => {
                match koko_drivers::codex::discover_skills(cwd, binary.as_ref(), &provider_settings.env, !p.skills_only).await {
                    Some(skills) => skills,
                    None => crate::skills::list(cwd, p.provider, &provider_settings.env).await.map_err(internal)?,
                }
            }
            ProviderKind::Opencode => match koko_drivers::opencode::discover_skills(cwd, binary.as_ref(), &provider_settings.env).await {
                Some(skills) => skills,
                None => crate::skills::list(cwd, p.provider, &provider_settings.env).await.map_err(internal)?,
            },
            _ => crate::skills::list(cwd, p.provider, &provider_settings.env).await.map_err(internal)?,
        };
        // One plugin skill that is also installed standalone, with the same contents, is one row.
        tokio::task::spawn_blocking(move || crate::skills::merge_plugin_copies(skills)).await.map_err(internal)
    };
    let (mut skills, others) = tokio::try_join!(own_skills, other_agents)?;
    if p.include_other_agents {
        // What the selected agent reads itself is already listed; the rest of the homes are "other agents".
        let own: std::collections::HashSet<String> = skills.iter().map(|skill| skill.name.to_ascii_lowercase()).collect();
        skills.extend(others.into_iter().filter(|skill| !own.contains(&skill.name.to_ascii_lowercase())));
    }
    if !p.skills_only && state.orchestrator.computer().offered_to(p.provider) {
        skills.insert(0, crate::computer::ComputerUse::mention_skill());
    }
    if state.orchestrator.browser().locally_offerable() {
        skills.insert(0, crate::browser_use::BrowserUse::mention_skill());
    }
    Ok(skills)
}

async fn dispatch_part_14(state: &AppState, ctx: &ConnectionCtx, method: &str, slot: &mut Option<Value>) -> Result<Value, RpcError> {
    let params = slot.take().unwrap_or_default();
    match method {
        GitBranches::NAME => {
            let p: GitBranchesParams = parse(params)?;
            require_project(&ctx.principal, p.project_id)?;
            if let Some(root_id) = p.root_id {
                // One of a thread's additional folders (#997): its own branches, and no remembered
                // base, which belongs to starting chats in the project folder.
                let thread_id = p.thread_id.ok_or_else(|| RpcError::invalid_params("Listing a folder's branches needs its thread."))?;
                let t = git_scope(state, require_thread_project(state, &ctx.principal, thread_id)?, Some(root_id), false)?;
                if t.project_id != p.project_id {
                    return Err(RpcError::not_found("folder"));
                }
                return ok(crate::github::branches(std::path::Path::new(&t.cwd), p.fetch, p.include_remote).await.map_err(bad)?);
            }
            let project = state.store.project_get(p.project_id).map_err(internal)?.ok_or_else(|| RpcError::not_found("project"))?;
            state.orchestrator.refresh_project_git(project.id).await.map_err(internal)?;
            ok(state.orchestrator.branches_with_remembered(&project, p.repo.as_deref(), p.fetch, p.include_remote).await.map_err(
                |error| {
                    if project.kind == ProjectKind::Group { RpcError::invalid_params(error) } else { internal(error) }
                },
            )?)
        }
        GitSwitchBranch::NAME => {
            let p: GitSwitchBranchParams = parse(params)?;
            let t = git_scope(state, require_thread_project(state, &ctx.principal, p.thread_id)?, p.root_id, true)?;
            if p.root_id.is_some() && t.worktree.is_some() {
                return Err(RpcError::invalid_params("This folder has its own worktree for this chat, so its branch stays with the chat."));
            }
            if !t.members.is_empty() {
                return Err(RpcError::invalid_params(
                    "This chat spans several repositories. Switching branches works per repository and is not available here yet.",
                ));
            }
            // Every thread on this machine, so a switch is refused while any
            // of them is running in the same checkout, not just this one.
            let threads = state.store.threads_list(None, false).map_err(internal)?;
            let cwd = std::path::PathBuf::from(&t.cwd);
            ok(crate::github::switch_branch(&cwd, &p.branch, p.create, &threads).await.map_err(bad)?)
        }
        GitCommit::NAME => {
            let p: GitCommitParams = parse(params)?;
            let t = git_scope(state, require_thread_project(state, &ctx.principal, p.thread_id)?, p.root_id, true)?;
            if matches!(t.status, ThreadStatus::Running | ThreadStatus::AwaitingApproval) {
                return Err(RpcError::invalid_params("An agent run is in progress. Committing pauses until it finishes."));
            }
            let include_unstaged = p.include_unstaged.unwrap_or(true);
            let message = p.message.filter(|message| !message.trim().is_empty());
            if !t.members.is_empty() {
                if !state.orchestrator.group_has_changes(&t).await {
                    return Err(RpcError::invalid_params("nothing to commit"));
                }
                return ok(state.orchestrator.group_commit(&t, message, include_unstaged).await.map_err(provider_err)?);
            }
            let cwd = std::path::PathBuf::from(&t.cwd);
            if let Some(blocker) = crate::github::write_blocker(&cwd).await {
                return Err(RpcError::invalid_params(blocker));
            }
            if !crate::github::has_changes(&cwd).await {
                return Err(RpcError::invalid_params("nothing to commit"));
            }
            if !include_unstaged && !crate::github::has_staged(&cwd).await {
                return Err(RpcError::invalid_params("Nothing is staged. Stage files first, or include unstaged changes."));
            }
            let message = match message {
                Some(m) => m,
                None => state.orchestrator.generate_commit_message(&t, include_unstaged).await.map_err(provider_err)?,
            };
            let commit = crate::github::commit_changes(&cwd, &message, include_unstaged, &[]).await.map_err(bad)?;
            let ahead = crate::github::unpushed_count(&cwd).await;
            ok(GitCommitResult { commit, message, commits: Vec::new(), ahead })
        }
        GitCommitDraft::NAME => {
            let p: GitCommitDraftParams = parse(params)?;
            let t = git_scope(state, require_thread_project(state, &ctx.principal, p.thread_id)?, p.root_id, false)?;
            // A group generates one message per member at commit time; there is
            // no single draft to prefill without forcing one message on all.
            if !t.members.is_empty() {
                return ok(GitCommitDraftResult { message: String::new() });
            }
            let message = state.orchestrator.generate_commit_message(&t, p.include_unstaged.unwrap_or(true)).await.map_err(provider_err)?;
            ok(GitCommitDraftResult { message })
        }
        GitPush::NAME => {
            let p: GitPushParams = parse(params)?;
            let t = git_scope(state, require_thread_project(state, &ctx.principal, p.thread_id)?, p.root_id, true)?;
            if matches!(t.status, ThreadStatus::Running | ThreadStatus::AwaitingApproval) {
                return Err(RpcError::invalid_params("An agent run is in progress. Pushing pauses until it finishes."));
            }
            // Registered before the push starts so `git.push_cancel` for
            // this thread and folder can stop it; the guard unregisters
            // when this call answers, however it answers.
            let push = state.pushes.begin(p.thread_id, p.root_id);
            if !t.members.is_empty() {
                return ok(state
                    .orchestrator
                    .group_push(&t, p.force, p.confirm_branch.as_deref(), p.confirm_remote.as_deref(), push.token())
                    .await
                    .map_err(bad)?);
            }
            let cwd = std::path::PathBuf::from(&t.cwd);
            ok(crate::github::push_branch(&cwd, p.force, p.confirm_branch.as_deref(), p.confirm_remote.as_deref(), Some(push.token()))
                .await
                .map_err(bad)?)
        }
        GitPushCancel::NAME => {
            let p: GitPushCancelParams = parse(params)?;
            // Same access check as the push itself; cancelling names only
            // the thread and folder the push was started for.
            require_thread_project(state, &ctx.principal, p.thread_id)?;
            ok(GitPushCancelResult { cancelled: state.pushes.cancel(p.thread_id, p.root_id) })
        }

        GitStage::NAME | GitUnstage::NAME | GitDiscard::NAME => {
            let p: GitPathsParams = parse(params)?;
            let t = git_scope(state, require_thread_project(state, &ctx.principal, p.thread_id)?, p.root_id, true)?;
            if matches!(t.status, ThreadStatus::Running | ThreadStatus::AwaitingApproval) {
                return Err(RpcError::invalid_params("An agent run is in progress. Staging pauses until it finishes."));
            }
            if !t.members.is_empty() {
                return Err(RpcError::invalid_params(
                    "This chat spans several repositories. Stage, unstage and discard work per repository and are not available here yet.",
                ));
            }
            let cwd = std::path::PathBuf::from(&t.cwd);
            let result = match (&p.patch, method) {
                (Some(_), GitDiscard::NAME) => Err(anyhow::anyhow!("Discard works per file, not per hunk.")),
                (Some(patch), GitStage::NAME | GitUnstage::NAME) if p.paths.len() == 1 => {
                    crate::github::stage_patch(&cwd, &p.paths[0], patch, method == GitUnstage::NAME).await
                }
                (Some(_), _) => Err(anyhow::anyhow!("A hunk patch names exactly one file.")),
                (None, GitStage::NAME) => crate::github::stage_paths(&cwd, &p.paths).await,
                (None, GitUnstage::NAME) => crate::github::unstage_paths(&cwd, &p.paths).await,
                (None, _) => crate::github::discard_paths(&cwd, &p.paths).await,
            };
            ok(result.map_err(bad)?)
        }
        GitStashCreate::NAME => {
            let p: GitStashCreateParams = parse(params)?;
            let t = git_scope(state, require_thread_project(state, &ctx.principal, p.thread_id)?, p.root_id, true)?;
            if matches!(t.status, ThreadStatus::Running | ThreadStatus::AwaitingApproval) {
                return Err(RpcError::invalid_params("An agent run is in progress. Stashing pauses until it finishes."));
            }
            if !t.members.is_empty() {
                return Err(RpcError::invalid_params(
                    "This chat spans several repositories. Stash works per repository and is not available here yet.",
                ));
            }
            let cwd = std::path::PathBuf::from(&t.cwd);
            ok(crate::github::stash_create(&cwd, p.message.as_deref(), p.include_untracked).await.map_err(bad)?)
        }
        GitStashList::NAME => {
            let p: GitStashListParams = parse(params)?;
            let t = git_scope(state, require_thread_project(state, &ctx.principal, p.thread_id)?, p.root_id, false)?;
            if !t.members.is_empty() {
                return ok(GitStashListResult { stashes: Vec::new() });
            }
            let cwd = std::path::PathBuf::from(&t.cwd);
            ok(GitStashListResult { stashes: crate::github::stash_list(&cwd).await.map_err(bad)? })
        }
        GitStashApply::NAME | GitStashPop::NAME | GitStashDrop::NAME => {
            let p: GitStashActionParams = parse(params)?;
            let t = git_scope(state, require_thread_project(state, &ctx.principal, p.thread_id)?, p.root_id, true)?;
            if matches!(t.status, ThreadStatus::Running | ThreadStatus::AwaitingApproval) {
                return Err(RpcError::invalid_params("An agent run is in progress. Stash actions pause until it finishes."));
            }
            if !t.members.is_empty() {
                return Err(RpcError::invalid_params(
                    "This chat spans several repositories. Stash works per repository and is not available here yet.",
                ));
            }
            let cwd = std::path::PathBuf::from(&t.cwd);
            let action = match method {
                GitStashApply::NAME => "apply",
                GitStashPop::NAME => "pop",
                _ => "drop",
            };
            ok(crate::github::stash_action(&cwd, action, p.index, p.expected_id.as_deref()).await.map_err(bad)?)
        }
        PrCreate::NAME => {
            let p: PrCreateParams = parse(params)?;
            // A folder pull request commits, pushes and opens from that folder alone (#997):
            // narrowing the thread first makes the generated text read the folder's diff too.
            let t = git_scope(state, require_thread_project(state, &ctx.principal, p.thread_id)?, p.root_id, true)?;
            if !t.members.is_empty() {
                return Err(RpcError::invalid_params(
                    "This chat spans several repositories. Use Create pull requests (github.pr.create_group).",
                ));
            }
            let cwd = std::path::PathBuf::from(&t.cwd);
            let forge = crate::forge::Forge::detect(&cwd).await.map_err(bad)?;
            if matches!(forge, crate::forge::Forge::Github) && !crate::github::gh_available().await {
                return Err(gh_missing());
            }
            if p.commit_first && crate::github::has_changes(&cwd).await {
                let message = state.orchestrator.generate_commit_message(&t, true).await.map_err(provider_err)?;
                crate::github::commit_all(&cwd, &message).await.map_err(bad)?;
            }
            let base = match p.base {
                Some(b) => b,
                None => forge.base(&cwd, "gh").await,
            };
            crate::github::push_current(&cwd).await.map_err(bad)?;
            let (title, body) = match (p.title, p.body) {
                (Some(t), Some(b)) => (t, b),
                (title, body) => {
                    let (gt, gb) = state.orchestrator.generate_pr_text(&t, &base).await.map_err(provider_err)?;
                    (title.unwrap_or(gt), body.unwrap_or(gb))
                }
            };
            let pr = forge.create(&cwd, "gh", &title, &body, &base, p.draft).await.map_err(gh_bad)?;
            state.orchestrator.link_created_pull_request(t.id, &pr);
            ok(pr)
        }
        PrCreateGroup::NAME => {
            let p: PrCreateGroupParams = parse(params)?;
            require_thread_project(state, &ctx.principal, p.thread_id)?;
            ok(state.orchestrator.pr_create_group(p, "gh").await.map_err(bad)?)
        }
        PrList::NAME => {
            let p: PrListParams = parse(params)?;
            require_project(&ctx.principal, p.project_id)?;
            let project = state.store.project_get(p.project_id).map_err(internal)?.ok_or_else(|| RpcError::not_found("project"))?;
            let result = if project.kind == ProjectKind::Group {
                state.orchestrator.group_pr_list(&project, &p.state, p.limit, "gh").await
            } else {
                let dir = std::path::Path::new(&project.path);
                let forge = crate::forge::Forge::detect(dir).await.map_err(bad)?;
                PrListResult { pull_requests: forge.list(dir, "gh", &p.state, p.limit).await.map_err(gh_bad)?, repos: Vec::new() }
            };
            // A merged or closed row ends any thread watch on it (#492).
            for pr in &result.pull_requests {
                state.orchestrator.observe_pull_request(pr);
            }
            ok(result)
        }
        _ => {
            *slot = Some(params);
            Err(RpcError::method_not_found(method))
        }
    }
}

async fn dispatch_part_15(state: &AppState, ctx: &ConnectionCtx, method: &str, slot: &mut Option<Value>) -> Result<Value, RpcError> {
    let params = slot.take().unwrap_or_default();
    match method {
        PrDetail::NAME => {
            let p: PrDetailParams = parse(params)?;
            require_project(&ctx.principal, p.project_id)?;
            let project = state.store.project_get(p.project_id).map_err(internal)?.ok_or_else(|| RpcError::not_found("project"))?;
            let dir = pr_dir(&project, p.repo.as_deref())?;
            let forge = crate::forge::Forge::detect(&dir).await.map_err(bad)?;
            // Background reads (followed pull requests) stay out of the last
            // slice of GitHub API quota; a person asking may use the reserve.
            if p.background && matches!(forge, crate::forge::Forge::Github) {
                crate::github::background_quota_guard(&dir).await.map_err(gh_bad)?;
            }
            let mut detail = forge.detail(&dir, p.number).await.map_err(gh_bad)?;
            // A merged or closed read ends any thread watch on it (#492). The followed
            // pull request poll reads detail, so its ending reaches the daemon here.
            state.orchestrator.observe_pull_request(&detail.pull_request);
            // Group calls always name their member (`pr_dir`); single projects stay untagged.
            detail.pull_request.repo = p.repo;
            ok(detail)
        }
        PrPage::NAME => {
            let p: PrPageParams = parse(params)?;
            require_project(&ctx.principal, p.project_id)?;
            let project = state.store.project_get(p.project_id).map_err(internal)?.ok_or_else(|| RpcError::not_found("project"))?;
            let dir = pr_dir(&project, p.repo.as_deref())?;
            use crate::forge::Forge;
            ok(match Forge::detect(&dir).await.map_err(bad)? {
                Forge::Gitlab(remote) => crate::gitlab::pr_page(&dir, remote, &p).await.map_err(bad)?,
                Forge::Bitbucket(repo) => repo.page(&p).await.map_err(bad)?,
                Forge::Github => crate::github_review::page(&dir, &p).await.map_err(gh_bad)?,
            })
        }
        PrAction::NAME => {
            let p: PrActionParams = parse(params)?;
            require_project(&ctx.principal, p.project_id)?;
            let project = state.store.project_get(p.project_id).map_err(internal)?.ok_or_else(|| RpcError::not_found("project"))?;
            let dir = pr_dir(&project, p.repo.as_deref())?;
            use crate::forge::Forge;
            let forge = Forge::detect(&dir).await.map_err(bad)?;
            if matches!(p.action, PrActionKind::Checkout) && matches!(forge, Forge::Github) {
                if p.repo.is_some() {
                    return Err(RpcError::invalid_params(
                        "A pull request of a group project can't be checked out into a chat yet. Open that repository as its own project.",
                    ));
                }
                state.orchestrator.pr_checkout(&p).await.map_err(bad)?;
            } else if let Forge::Gitlab(remote) = forge {
                crate::gitlab::pr_action(&dir, remote, &p).await.map_err(bad)?;
            } else if let Forge::Bitbucket(repo) = forge {
                repo.action(&p).await.map_err(bad)?;
            } else {
                crate::github_review::action(&dir, &p).await.map_err(gh_bad)?;
            }
            ok(Empty {})
        }
        IssueList::NAME | IssueDetail::NAME | IssueCommentCreate::NAME => {
            if let Some(pid) = params.get("project_id").and_then(|v| v.as_str()).and_then(|s| s.parse::<ProjectId>().ok()) {
                require_project(&ctx.principal, pid)?;
            }
            issues_call(state, "gh", method, params).await
        }
        ActionsRuns::NAME
        | ActionsRun::NAME
        | ActionsLog::NAME
        | ActionsWorkflows::NAME
        | ActionsWorkflow::NAME
        | ActionsAction::NAME
        | ActionsDispatch::NAME => {
            if let Some(pid) = params.get("project_id").and_then(|v| v.as_str()).and_then(|s| s.parse::<ProjectId>().ok()) {
                require_project(&ctx.principal, pid)?;
            }
            actions_call(state, "gh", method, params).await
        }
        GithubStarred::NAME => {
            let _: GithubStarredParams = parse(params)?;
            ok(crate::github::starred_with("gh").await.map_err(bad)?)
        }
        GithubStar::NAME => {
            let _: GithubStarParams = parse(params)?;
            crate::github::star_with("gh").await.map_err(bad)?;
            ok(Empty {})
        }
        WorktreeInspect::NAME => {
            let p: WorktreeInspectParams = parse(params)?;
            require_thread_project(state, &ctx.principal, p.thread_id)?;
            ok(state.orchestrator.worktree_inspect(p.thread_id).await.map_err(bad)?)
        }
        WorktreeRemove::NAME => {
            let p: WorktreeRemoveParams = parse(params)?;
            require_thread_project(state, &ctx.principal, p.thread_id)?;
            ok(state.orchestrator.worktree_remove(p).await.map_err(bad)?)
        }
        WorktreeMergePreview::NAME => {
            let p: WorktreeMergePreviewParams = parse(params)?;
            require_thread_project(state, &ctx.principal, p.thread_id)?;
            ok(state.orchestrator.worktree_merge_preview(p).await.map_err(bad)?)
        }
        WorktreeMerge::NAME => {
            let p: WorktreeMergeParams = parse(params)?;
            require_thread_project(state, &ctx.principal, p.thread_id)?;
            ok(state.orchestrator.worktree_merge(p).await.map_err(bad)?)
        }
        ApprovalsRespond::NAME => {
            let p: ApprovalsRespondParams = parse(params)?;
            if ctx.principal.allowed_projects.is_some()
                && let Some(approval) = state.store.approvals_pending(None).map_err(internal)?.into_iter().find(|a| a.id == p.approval_id)
            {
                require_thread_project(state, &ctx.principal, approval.thread_id)?;
            }
            // Settled by this surface or already settled by another: both
            // are success, and the card's state reaches every surface as
            // the one `ApprovalResolved` event. Only a decision that could
            // not be delivered at all is an error.
            let _ = state.orchestrator.respond_approval(p.approval_id, p.decision).await.map_err(bad)?;
            ok(Empty {})
        }
        RequestsProgress::NAME => {
            let p: RequestsProgressParams = parse_or_default(params)?;
            if let Some(tid) = p.thread_id {
                require_thread_project(state, &ctx.principal, tid)?;
            }
            let mut items = state.orchestrator.requests().list(p.thread_id);
            if ctx.principal.allowed_projects.is_some() {
                items.retain(|item| require_thread_project(state, &ctx.principal, item.thread_id).is_ok());
            }
            let items =
                if ctx.principal.has(Scope::AccountsWrite) { items } else { items.into_iter().map(crate::ws::redact_progress).collect() };
            ok(RequestsProgressResult { items })
        }
        RequestsAct::NAME => {
            let p: RequestsActParams = parse(params)?;
            if ctx.principal.allowed_projects.is_some()
                && let Some(item) = state.orchestrator.requests().list(None).into_iter().find(|item| item.approval_id == p.approval_id)
            {
                require_thread_project(state, &ctx.principal, item.thread_id)?;
            }
            let act = crate::requests::RequestAct { action: p.action, value: p.value, can_write: ctx.principal.has(Scope::AccountsWrite) };
            state.orchestrator.requests().act(p.approval_id, act).map_err(bad)?;
            ok(Empty {})
        }
        ApprovalsList::NAME => {
            let p: ApprovalsListParams = parse_or_default(params)?;
            if let Some(tid) = p.thread_id {
                require_thread_project(state, &ctx.principal, tid)?;
            }
            let mut approvals = state.store.approvals_pending(p.thread_id).map_err(internal)?;
            // A request on an archived or deleted thread is no longer
            // answerable: it must not resurface as needing attention.
            approvals.retain(|a| {
                state.store.thread_get(a.thread_id).ok().flatten().is_some_and(|thread| thread.status != ThreadStatus::Archived)
            });
            if ctx.principal.allowed_projects.is_some() {
                approvals.retain(|a| require_thread_project(state, &ctx.principal, a.thread_id).is_ok());
            }
            ok(ApprovalsListResult { approvals })
        }
        // events.subscribe is handled by ws.rs, which acknowledges the
        // subscription before replay and serializes replay with live delivery.
        EventsUnsubscribe::NAME => {
            let p: EventsUnsubscribeParams = parse(params)?;
            ctx.unsubscribe(p.subscription_id).await;
            ok(Empty {})
        }
        EventsRange::NAME => {
            let p: EventsRangeParams = parse(params)?;
            require_thread_project(state, &ctx.principal, p.thread_id)?;
            let limit = p.limit.clamp(1, 5000);
            let mut events = state.store.events_after(Some(p.thread_id), p.after_seq, limit + 1).map_err(internal)?;
            let has_more = events.len() > limit as usize;
            events.truncate(limit as usize);
            ok(EventsRangeResult { events, has_more })
        }
        _ => {
            *slot = Some(params);
            Err(RpcError::method_not_found(method))
        }
    }
}

async fn dispatch_part_16(state: &AppState, ctx: &ConnectionCtx, method: &str, slot: &mut Option<Value>) -> Result<Value, RpcError> {
    let params = slot.take().unwrap_or_default();
    match method {
        // Remote delegation's outbox (R1).
        OutboxList::NAME => {
            if ctx.principal.allowed_projects.is_some() {
                return Err(RpcError::forbidden("project access restricted"));
            }
            let p: OutboxListParams = parse_or_default(params)?;
            if let Some(ref target) = p.target {
                require_machine(state, &ctx.principal, target)?;
            }
            let mut res = crate::network::outbox::list(state, p)?;
            if ctx.principal.allowed_machines.is_some() {
                res.items.retain(|item| ctx.principal.allows_machine(&item.target));
            }
            ok(res)
        }
        OutboxRetry::NAME => {
            if ctx.principal.allowed_projects.is_some() {
                return Err(RpcError::forbidden("project access restricted"));
            }
            let p: OutboxIdParams = parse(params)?;
            if ctx.principal.allowed_machines.is_some()
                && let Some(item) = state.store.outbox_get(p.id).map_err(internal)?
            {
                require_machine(state, &ctx.principal, &item.target)?;
            }
            ok(crate::network::outbox::retry(state, p)?)
        }
        OutboxCancel::NAME => {
            if ctx.principal.allowed_projects.is_some() {
                return Err(RpcError::forbidden("project access restricted"));
            }
            let p: OutboxIdParams = parse(params)?;
            if ctx.principal.allowed_machines.is_some()
                && let Some(item) = state.store.outbox_get(p.id).map_err(internal)?
            {
                require_machine(state, &ctx.principal, &item.target)?;
            }
            ok(crate::network::outbox::cancel(state, p)?)
        }
        OutboxEnqueue::NAME => {
            let p: OutboxEnqueueParams = parse(params)?;
            require_machine(state, &ctx.principal, &p.target)?;
            if ctx.principal.allowed_projects.is_some() {
                match p.operation.kind {
                    OutboxKind::ThreadCreate => {
                        let create: ThreadsCreateParams =
                            serde_json::from_value(p.operation.payload.clone()).map_err(RpcError::invalid_params)?;
                        let pid = create.project_id.ok_or_else(|| RpcError::forbidden("project access restricted"))?;
                        require_project(&ctx.principal, pid)?;
                        if let Some(ref message) = create.message {
                            require_message_mentions_project(state, &ctx.principal, message)?;
                        }
                    }
                    OutboxKind::ThreadSend => {
                        let send: ThreadsSendParams =
                            serde_json::from_value(p.operation.payload.clone()).map_err(RpcError::invalid_params)?;
                        require_thread_project(state, &ctx.principal, send.thread_id)?;
                        require_message_mentions_project(state, &ctx.principal, &send.message)?;
                    }
                    OutboxKind::Fork | OutboxKind::Move => {
                        let tid = p
                            .operation
                            .payload
                            .get("thread_id")
                            .and_then(|v| v.as_str())
                            .and_then(|s| s.parse::<ThreadId>().ok())
                            .ok_or_else(|| RpcError::forbidden("project access restricted"))?;
                        require_thread_project(state, &ctx.principal, tid)?;
                    }
                    _ => return Err(RpcError::forbidden("project access restricted")),
                }
            }
            if p.operation.kind == OutboxKind::Fork {
                ok(crate::orchestrator::fork_machine::serve_fork_enqueue(state, p).await?)
            } else if p.operation.kind == OutboxKind::Move {
                ok(crate::orchestrator::move_thread::serve_move_enqueue(state, p).await?)
            } else {
                ok(crate::network::outbox::enqueue(state, p)?)
            }
        }
        // Fork to a machine (F1): the hand-off note to edit, and the fork itself.
        ThreadsForkNote::NAME => {
            let p: ThreadsForkNoteParams = parse(params)?;
            require_thread_project(state, &ctx.principal, p.thread_id)?;
            ok(state.orchestrator.fork_note(p).await?)
        }
        ThreadsForkToMachine::NAME => {
            if let Some(tid) = params.get("thread_id").and_then(|v| v.as_str()).and_then(|s| s.parse::<ThreadId>().ok()) {
                require_thread_project(state, &ctx.principal, tid)?;
            }
            if ctx.principal.allowed_machines.is_some() {
                let target = params
                    .get("machine")
                    .or_else(|| params.get("target"))
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| RpcError::forbidden("machine access restricted"))?;
                require_machine(state, &ctx.principal, target)?;
            }
            ok(crate::orchestrator::fork_machine::serve_fork_to_machine(state, params).await?)
        }
        // Continue on another machine (F2): queue the move, and give up one whose outcome is unknown.
        ThreadsMoveToMachine::NAME => {
            if let Some(tid) = params.get("thread_id").and_then(|v| v.as_str()).and_then(|s| s.parse::<ThreadId>().ok()) {
                require_thread_project(state, &ctx.principal, tid)?;
            }
            if ctx.principal.allowed_machines.is_some() {
                let target = params
                    .get("machine")
                    .or_else(|| params.get("target"))
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| RpcError::forbidden("machine access restricted"))?;
                require_machine(state, &ctx.principal, target)?;
            }
            ok(crate::orchestrator::move_thread::serve_move_to_machine(state, params).await?)
        }
        ThreadsMoveAbandon::NAME => {
            if let Some(tid) = params.get("thread_id").and_then(|v| v.as_str()).and_then(|s| s.parse::<ThreadId>().ok()) {
                require_thread_project(state, &ctx.principal, tid)?;
            }
            ok(state.orchestrator.move_abandon(parse(params)?).await?)
        }
        // The machine network (N4). The logic is in `network/`; these arms parse and answer.
        NetworkCachedLists::NAME => {
            let p: NetworkCachedListsParams = parse(params)?;
            require_machine(state, &ctx.principal, &p.machine_id)?;
            ok(crate::network::list_cache::read_for_principal(state, &ctx.principal, p)?)
        }
        NetworkStatusMethod::NAME => ok(network_status(state).await?),
        NetworkSetEnabled::NAME => {
            let p: NetworkSetEnabledParams = parse(params)?;
            crate::network::manage::set_enabled_guarded(state, p.enabled, p.only_if_unconfigured).await.map_err(JoinError::into_rpc)?;
            ok(network_status(state).await?)
        }
        NetworkAdd::NAME => {
            let p: NetworkFoundParams = parse(params)?;
            ok(crate::network::join::add_found(state, &p.found_id).await.map_err(JoinError::into_rpc)?)
        }
        NetworkCodeCreate::NAME => ok(crate::network::join::create_code(state).await.map_err(JoinError::into_rpc)?),
        NetworkJoin::NAME => {
            let p: NetworkJoinParams = parse(params)?;
            ok(crate::network::join::join_by_code(state, &p.code, &p.address, p.migrate).await.map_err(JoinError::into_rpc)?)
        }
        NetworkRemove::NAME => {
            let p: NetworkRemoveParams = parse(params)?;
            crate::network::removal::remove(state, &p.machine_id, p.stolen, &p.also_remove).await.map_err(JoinError::into_rpc)?;
            ok(network_status(state).await?)
        }
        NetworkPause::NAME => {
            let p: NetworkPauseParams = parse(params)?;
            ok(crate::network::manage::pause(state, &p.machine_id, p.paused).await.map_err(JoinError::into_rpc)?)
        }
        NetworkRename::NAME => {
            let p: NetworkRenameParams = parse(params)?;
            ok(crate::network::manage::rename(state, &p.machine_id, &p.name).await.map_err(JoinError::into_rpc)?)
        }
        NetworkMerge::NAME => {
            let p: NetworkFoundParams = parse(params)?;
            crate::network::join::merge(state, &p.found_id).await.map_err(JoinError::into_rpc)?;
            ok(network_status(state).await?)
        }
        NetworkRejoin::NAME => {
            crate::network::manage::rejoin(state).await.map_err(JoinError::into_rpc)?;
            ok(network_status(state).await?)
        }
        NetworkClientGrant::NAME => {
            let p: NetworkClientGrantParams = parse(params)?;
            ok(crate::network::client_grant::grant(state, &ctx.principal, p).await?)
        }
        NetworkRelayPageOpen::NAME => {
            let p: NetworkRelayPageOpenParams = parse(params)?;
            require_machine(state, &ctx.principal, &p.machine_id)?;
            ok(crate::network::relay_pages::open(state, &ctx.principal, p)?)
        }
        NetworkRelayPageClose::NAME => {
            let p: NetworkRelayPageCloseParams = parse(params)?;
            crate::network::relay_pages::close(state, &ctx.principal, &p.ticket);
            ok(Empty {})
        }
        NetworkRoutes::NAME => {
            let p: NetworkRoutesParams = parse(params)?;
            require_machine(state, &ctx.principal, &p.machine_id)?;
            ok(NetworkRoutesResult { routes: crate::network::client_grant::routes(state, &p.machine_id).await })
        }
        NetworkAllowSet::NAME => {
            let p: NetworkAllowSetParams = parse(params)?;
            ok(crate::network::manage::allow(state, &p.machine_id, &p.capability, p.allowed).await.map_err(JoinError::into_rpc)?)
        }
        NetworkUpdateAll::NAME => ok(crate::network::updates::update_all(state).await),
        NetworkFollowUpdatesSet::NAME => {
            let p: NetworkFollowUpdatesParams = parse(params)?;
            ok(crate::network::updates::set_follow(state, p.enabled).await.map_err(JoinError::into_rpc)?)
        }
        NetworkKeepReachableSet::NAME => {
            let p: NetworkKeepReachableParams = parse(params)?;
            crate::login_service::set_enabled(state, p.enabled)
                .await
                .map_err(|error| RpcError::internal(format!("Koko could not save the setting: {error:#}")))?;
            ok(crate::network::status::network_status(state)
                .await
                .ok_or_else(|| RpcError::internal("The machine network is unavailable on this machine."))?)
        }
        NetworkDoctor::NAME => {
            let p: NetworkDoctorParams = parse_or_default(params)?;
            if ctx.principal.allowed_machines.is_some() {
                let target = p.machine_id.as_deref().ok_or_else(|| RpcError::forbidden("machine access restricted"))?;
                require_machine(state, &ctx.principal, target)?;
            }
            ok(crate::network::doctor::report(state, p.machine_id.as_deref()).await)
        }
        MachinesInfo::NAME => ok(crate::network::machine_info::info(state).await),
        MachinesLoad::NAME => {
            let p: MachinesLoadParams = parse(params)?;
            // A thread names the workspace volume and proves project access. The
            // machine-wide reading (the low-memory warning) names neither, so it
            // is only for an unrestricted caller; a restricted one still gets the
            // breakdown through a thread it may read, with other projects unnamed.
            let cwd = match p.thread_id {
                Some(thread_id) => Some(require_thread_project(state, &ctx.principal, thread_id)?.cwd),
                None if ctx.principal.allowed_projects.is_none() && ctx.principal.allowed_machines.is_none() => None,
                None => return Err(RpcError::forbidden("machine access restricted")),
            };
            let mut load = tokio::task::spawn_blocking(move || crate::machine_load::sample(cwd.as_deref())).await.map_err(internal)?;
            load.memory = Some(crate::memory_pressure::report(state, &ctx.principal, load.memory_total_bytes, p.memory_detail).await);
            ok(load)
        }
        // Daemon-to-daemon methods are answered on a session (`network::peers::dispatch`), never here.
        PeerOpsSync::NAME
        | PeerOpsPush::NAME
        | PeerPresenceMethod::NAME
        | PeerClientTokenMint::NAME
        | PeerDeviceRevoke::NAME
        | PeerRelayOpen::NAME
        | PeerRelayData::NAME
        | PeerRelayClose::NAME
        | PeerUpdateStart::NAME
        | PeerHarnessUpdatesRun::NAME => Err(RpcError::new(codes::NOT_AVAILABLE, format!("{method} is only available between machines."))),
        _ => {
            *slot = Some(params);
            Err(RpcError::method_not_found(method))
        }
    }
}

/// The `github.issue.*` methods (#217; `github.issue.comment` also takes pull request numbers), run with the `gh` program named here so tests can fake it.
pub(crate) async fn issues_call(state: &AppState, gh: &str, method: &str, params: Value) -> Result<Value, RpcError> {
    match method {
        IssueList::NAME => {
            let p: IssueListParams = parse(params)?;
            let project = state.store.project_get(p.project_id).map_err(internal)?.ok_or_else(|| RpcError::not_found("project"))?;
            if project.kind == ProjectKind::Group && p.repo.is_none() {
                return ok(state.orchestrator.group_issue_list(&project, &p, gh).await.map_err(gh_bad)?);
            }
            let dir = pr_dir(&project, p.repo.as_deref())?;
            if crate::gitlab::is_remote(&dir).await {
                let mut listed = crate::gitlab::issue_list(&dir, &p).await.map_err(gh_bad)?;
                for issue in &mut listed.issues {
                    issue.repo.clone_from(&p.repo);
                }
                return ok(listed);
            }
            let mut listed = crate::github_issues::list(gh, &dir, &p).await.map_err(gh_bad)?;
            // Group calls always name their member (`pr_dir`); single projects stay untagged.
            for issue in &mut listed.issues {
                issue.repo.clone_from(&p.repo);
            }
            ok(listed)
        }
        IssueDetail::NAME => {
            let p: IssueDetailParams = parse(params)?;
            let project = state.store.project_get(p.project_id).map_err(internal)?.ok_or_else(|| RpcError::not_found("project"))?;
            let dir = pr_dir(&project, p.repo.as_deref())?;
            let mut detail = if crate::gitlab::is_remote(&dir).await {
                crate::gitlab::issue_detail(&dir, p.number).await.map_err(gh_bad)?
            } else {
                crate::github_issues::detail(gh, &dir, p.number).await.map_err(gh_bad)?
            };
            // Group calls always name their member (`pr_dir`); single projects stay untagged.
            detail.issue.repo = p.repo;
            ok(detail)
        }
        IssueCommentCreate::NAME => {
            let p: IssueCommentParams = parse(params)?;
            let project = state.store.project_get(p.project_id).map_err(internal)?.ok_or_else(|| RpcError::not_found("project"))?;
            let dir = pr_dir(&project, p.repo.as_deref())?;
            if crate::gitlab::is_remote(&dir).await {
                return ok(crate::gitlab::issue_comment(&dir, p.number, &p.body).await.map_err(gh_bad)?);
            }
            ok(crate::github_issues::comment(gh, &dir, p.number, &p.body).await.map_err(gh_bad)?)
        }
        _ => Err(RpcError::method_not_found(method)),
    }
}

/// The `github.actions.*` methods (ADE-97), run with the `gh` program named here so tests can fake it.
pub(crate) async fn actions_call(state: &AppState, gh: &str, method: &str, params: Value) -> Result<Value, RpcError> {
    use crate::github_actions as actions;
    /// The project folder (or group member) a call names.
    fn dir(state: &AppState, project_id: ProjectId, repo: Option<&str>) -> Result<std::path::PathBuf, RpcError> {
        let project = state.store.project_get(project_id).map_err(internal)?.ok_or_else(|| RpcError::not_found("project"))?;
        pr_dir(&project, repo)
    }
    match method {
        ActionsRuns::NAME => {
            let p: ActionsRunsParams = parse(params)?;
            let dir = dir(state, p.project_id, p.repo.as_deref())?;
            if let Some(repo) = crate::bitbucket::repo(&dir).await {
                return ok(repo.actions_runs(&p).await.map_err(gh_bad)?);
            }
            if crate::gitlab::is_remote(&dir).await {
                return ok(crate::gitlab::actions_runs(&dir, &p).await.map_err(gh_bad)?);
            }
            ok(actions::runs(gh, &dir, &p).await.map_err(gh_bad)?)
        }
        ActionsRun::NAME => {
            let p: ActionsRunParams = parse(params)?;
            let dir = dir(state, p.project_id, p.repo.as_deref())?;
            if let Some(repo) = crate::bitbucket::repo(&dir).await {
                return ok(repo.actions_run(&p).await.map_err(gh_bad)?);
            }
            if crate::gitlab::is_remote(&dir).await {
                return ok(crate::gitlab::actions_run(&dir, &p).await.map_err(gh_bad)?);
            }
            let run_id = match p.job_id.filter(|_| p.run_id == 0) {
                Some(job) => actions::run_of_job(gh, &dir, job).await.map_err(gh_bad)?,
                None => p.run_id,
            };
            ok(actions::run_detail(gh, &dir, run_id, p.attempt).await.map_err(gh_bad)?)
        }
        ActionsLog::NAME => {
            let p: ActionsLogParams = parse(params)?;
            let dir = dir(state, p.project_id, p.repo.as_deref())?;
            if let Some(repo) = crate::bitbucket::repo(&dir).await {
                return ok(repo.actions_log(&p).await.map_err(gh_bad)?);
            }
            if crate::gitlab::is_remote(&dir).await {
                return ok(crate::gitlab::actions_log(&dir, &p).await.map_err(gh_bad)?);
            }
            let cache = state.paths.root.join("cache").join("actions-logs");
            ok(actions::log(gh, &dir, &cache, &p).await.map_err(gh_bad)?)
        }
        ActionsWorkflows::NAME => {
            let p: ActionsWorkflowsParams = parse(params)?;
            let dir = dir(state, p.project_id, p.repo.as_deref())?;
            if let Some(repo) = crate::bitbucket::repo(&dir).await {
                return ok(repo.actions_workflows().await.map_err(gh_bad)?);
            }
            if crate::gitlab::is_remote(&dir).await {
                return ok(crate::gitlab::actions_workflows(&dir).await.map_err(gh_bad)?);
            }
            ok(actions::workflows(gh, &dir).await.map_err(gh_bad)?)
        }
        ActionsWorkflow::NAME => {
            let p: ActionsWorkflowParams = parse(params)?;
            let dir = dir(state, p.project_id, p.repo.as_deref())?;
            if let Some(repo) = crate::bitbucket::repo(&dir).await {
                return ok(repo.actions_workflow(&p).await.map_err(gh_bad)?);
            }
            if crate::gitlab::is_remote(&dir).await {
                return ok(crate::gitlab::actions_workflow(&dir, &p).await.map_err(gh_bad)?);
            }
            ok(actions::workflow(gh, &dir, &p).await.map_err(gh_bad)?)
        }
        ActionsAction::NAME => {
            let p: ActionsActionParams = parse(params)?;
            let dir = dir(state, p.project_id, p.repo.as_deref())?;
            if let Some(repo) = crate::bitbucket::repo(&dir).await {
                return ok(repo.actions_action(&p).await.map_err(gh_bad)?);
            }
            if crate::gitlab::is_remote(&dir).await {
                crate::gitlab::actions_action(&dir, &p).await.map_err(gh_bad)?;
            } else {
                actions::action(gh, &dir, &p).await.map_err(gh_bad)?;
            }
            ok(ActionsActionResult { run_id: Some(p.run_id) })
        }
        ActionsDispatch::NAME => {
            let p: ActionsDispatchParams = parse(params)?;
            let dir = dir(state, p.project_id, p.repo.as_deref())?;
            if let Some(repo) = crate::bitbucket::repo(&dir).await {
                repo.actions_dispatch(&p).await.map_err(gh_bad)?;
            } else if crate::gitlab::is_remote(&dir).await {
                crate::gitlab::actions_dispatch(&dir, &p).await.map_err(gh_bad)?;
            } else {
                actions::dispatch(gh, &dir, &p).await.map_err(gh_bad)?;
            }
            ok(Empty {})
        }
        _ => Err(RpcError::method_not_found(method)),
    }
}

fn ok<T: Serialize>(v: T) -> Result<Value, RpcError> {
    serde_json::to_value(v).map_err(internal)
}

use crate::network::join::JoinError;

async fn network_status(state: &AppState) -> Result<NetworkStatus, RpcError> {
    crate::network::status::network_status(state)
        .await
        .ok_or_else(|| RpcError::new(codes::NOT_AVAILABLE, "The machine network is unavailable on this machine."))
}

fn parse<T: DeserializeOwned>(v: Value) -> Result<T, RpcError> {
    serde_json::from_value(v).map_err(RpcError::invalid_params)
}

fn parse_or_default<T: DeserializeOwned + Default>(v: Value) -> Result<T, RpcError> {
    if v.is_null() { Ok(T::default()) } else { parse(v) }
}

/// The identity an edit lock binds to: the authenticated principal, so a
/// paired device and a machine grant are distinct holders and no client
/// can claim another device's lock by naming it.
fn queue_edit_holder(principal: &crate::auth::Principal) -> String {
    match &principal.kind {
        crate::auth::PrincipalKind::Device => format!("device:{}", principal.token_id),
        crate::auth::PrincipalKind::Machine { machine_id, .. } => format!("machine:{machine_id}:{}", principal.token_id),
    }
}

/// The folder a pasted secret is stored under: the thread's workspace, or the project's folder.
fn secrets_workspace(state: &AppState, principal: &crate::auth::Principal, workspace: &SecretsWorkspace) -> Result<String, RpcError> {
    match (workspace.thread_id, workspace.project_id) {
        (Some(id), None) => Ok(require_thread_project(state, principal, id)?.cwd),
        (None, Some(id)) => {
            require_project(principal, id)?;
            Ok(state.store.project_get(id).map_err(internal)?.ok_or_else(|| RpcError::not_found("project"))?.path)
        }
        _ => Err(RpcError::invalid_params("pass either thread_id or project_id")),
    }
}

fn free_chat_project_id() -> ProjectId {
    ProjectId::from_u128(1)
}

/// The folder a pull request call runs in: the project, or the member `repo` of a group project.
pub(crate) fn pr_dir(project: &Project, repo: Option<&str>) -> Result<std::path::PathBuf, RpcError> {
    crate::orchestrator::pr_repo_dir(project, repo).map_err(RpcError::invalid_params)
}

/// Preview failures keep a stable machine code in `data.code`.
fn preview_error(error: crate::previews::PreviewError) -> RpcError {
    let code = match error.code {
        "not_found" => codes::NOT_FOUND,
        "internal_error" => codes::INTERNAL_ERROR,
        _ => codes::INVALID_PARAMS,
    };
    RpcError::new(code, error.message).with_data(serde_json::json!({ "code": error.code }))
}

/// A save that lost the race with another writer is a conflict, so clients can
/// offer Reload instead of showing a plain error.
fn write_error(e: anyhow::Error) -> RpcError {
    if e.is::<crate::files::WriteConflict>() { crate::problem::rpc_error(codes::CONFLICT, &e) } else { bad(e) }
}

/// A `gh` call's failure: `friendly`'s words, with the `Problem` a client recovers by as `data.problem`.
fn gh_bad(e: anyhow::Error) -> RpcError {
    match crate::github::friendly_problem(e) {
        (message, Some(problem)) => gh_error(message, &problem),
        (message, None) => bad(anyhow::anyhow!(message)),
    }
}

fn gh_error(message: String, problem: &koko_protocol::rpc::Problem) -> RpcError {
    use koko_protocol::rpc::ProblemKind;
    let code = match problem.kind {
        ProblemKind::ToolMissing | ProblemKind::SignedOut => codes::PROVIDER_UNAVAILABLE,
        ProblemKind::NotFound => codes::NOT_FOUND,
        _ => codes::INVALID_PARAMS,
    };
    RpcError::new(code, message).with_problem(problem)
}

/// `gh_available` said no.
fn gh_missing() -> RpcError {
    let problem = crate::github::gh_problem(crate::github::GhErrorKind::GhMissing, "gh --version: program not found".into());
    gh_error(crate::github::GH_MISSING.to_string(), &problem)
}

/// User-facing failures from the orchestrator: not found, busy, bad input. A typed cause picks the
/// code and `data.problem` (a missing program is `PROVIDER_UNAVAILABLE`, not "not found"); text
/// decides only what nothing typed says. The message is the whole error chain.
fn bad(e: anyhow::Error) -> RpcError {
    use koko_protocol::rpc::{Problem, ProblemKind};
    if let Some(problem) = crate::problem::typed(&e) {
        let code = crate::problem::code_for(&problem).unwrap_or(codes::INVALID_PARAMS);
        return crate::problem::rpc_error(code, &e);
    }
    let message = crate::problem::detail(&e);
    let outer = e.to_string();
    let (code, kind) = if outer.contains("not found") {
        (codes::NOT_FOUND, ProblemKind::NotFound)
    } else if outer.contains("not available") {
        (codes::PROVIDER_UNAVAILABLE, ProblemKind::Internal)
    } else {
        (codes::INVALID_PARAMS, ProblemKind::Internal)
    };
    RpcError::new(code, message.clone()).with_problem(&Problem::new(kind, message))
}

/// Notes failures: a stale revision is a CONFLICT the client can resolve, the rest
/// say what to do next. Anything unexpected is an internal error.
pub(crate) fn note_err(e: anyhow::Error) -> RpcError {
    use koko_store::NoteError;
    match e.downcast_ref::<NoteError>() {
        Some(NoteError::Conflict) => crate::problem::rpc_error(codes::CONFLICT, &e),
        Some(NoteError::NotFound(_)) => crate::problem::rpc_error(codes::NOT_FOUND, &e),
        Some(NoteError::Deleted | NoteError::Invalid(_)) => crate::problem::rpc_error(codes::INVALID_PARAMS, &e),
        None => internal(e),
    }
}

/// Task failures: a stale revision is a CONFLICT the client can resolve, the rest
/// say what to do next. Notes and threads reached through a task keep their own
/// codes. Anything unexpected is an internal error.
pub(crate) fn task_err(e: anyhow::Error) -> RpcError {
    use koko_store::TaskError;
    match e.downcast_ref::<TaskError>() {
        Some(TaskError::Conflict) => crate::problem::rpc_error(codes::CONFLICT, &e),
        Some(TaskError::NotFound(_)) => crate::problem::rpc_error(codes::NOT_FOUND, &e),
        Some(TaskError::Invalid(_)) => crate::problem::rpc_error(codes::INVALID_PARAMS, &e),
        None if e.downcast_ref::<koko_store::NoteError>().is_some() => note_err(e),
        // Starting the agent can fail for provider reasons (unknown model, no binary).
        None => bad(e),
    }
}

fn schedule_err(e: anyhow::Error) -> RpcError {
    use crate::orchestrator::ScheduleError;
    match e.downcast_ref::<ScheduleError>() {
        Some(ScheduleError::NotFound) => crate::problem::rpc_error(codes::NOT_FOUND, &e),
        Some(ScheduleError::Invalid(_)) => crate::problem::rpc_error(codes::INVALID_PARAMS, &e),
        None => bad(e),
    }
}

fn provider_err(e: anyhow::Error) -> RpcError {
    crate::problem::rpc_error(codes::PROVIDER_ERROR, &e)
}

pub(crate) fn hostname() -> String {
    // Windows applies computer renames on reboot. Avoid spawning hostname.exe on every heartbeat.
    #[cfg(windows)]
    {
        static NAME: std::sync::OnceLock<String> = std::sync::OnceLock::new();
        cached_hostname(&NAME, read_hostname)
    }
    #[cfg(not(windows))]
    read_hostname().unwrap_or_else(|| "unknown".into())
}

#[cfg(any(windows, test))]
fn cached_hostname(cache: &std::sync::OnceLock<String>, read: impl FnOnce() -> Option<String>) -> String {
    if let Some(name) = cache.get() {
        return name.clone();
    }
    match read() {
        Some(name) => cache.get_or_init(|| name).clone(),
        None => "unknown".into(),
    }
}

#[test]
fn hostname_retries_failures_and_reuses_success() {
    let cache = std::sync::OnceLock::new();
    assert_eq!(cached_hostname(&cache, || None), "unknown");
    assert_eq!(cached_hostname(&cache, || Some("desktop".into())), "desktop");
    assert_eq!(cached_hostname(&cache, || panic!("unexpected hostname subprocess")), "desktop");
}

fn read_hostname() -> Option<String> {
    std::process::Command::new("hostname")
        .no_window()
        .output()
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .filter(|s| !s.is_empty())
}

type PendingKinds = std::collections::HashMap<ThreadId, PendingRequestKind>;

/// Each thread's oldest waiting request kind, and for each delegating ancestor what its
/// delegated descendants wait on (a question outranks an approval).
/// `threads.list`. `head_seq` is read before the rows, so a change the rows miss has a later `change_seq` and
/// is returned by the next `since_seq` call.
fn threads_list(state: &AppState, principal: &crate::auth::Principal, p: ThreadsListParams) -> Result<ThreadsListResult, RpcError> {
    if let Some(pid) = p.project_id {
        require_project(principal, pid)?;
    }
    // Only an unrestricted, unbounded, all-kinds read proves a missing thread is gone (deleted while a
    // client was closed). A project-restricted caller never sees other projects' rows, so absence in
    // their list must not read as deletion.
    let complete = principal.allowed_projects.is_none()
        && p.project_id.is_none()
        && p.parent_thread_id.is_none()
        && p.include_archived
        && p.include_subagents
        && p.include_inbound
        && p.since_seq.is_none()
        && p.settled_limit.is_none();
    let head_seq = state.store.events_head_seq().map_err(internal)?;
    let mut threads = match p.since_seq {
        // Archived rows come back too: the client drops them.
        Some(since) => state.store.threads_changed_since(since, p.project_id).map_err(internal)?,
        None => state.store.threads_list(p.project_id, p.include_archived).map_err(internal)?,
    };
    if principal.allowed_projects.is_some() {
        threads.retain(|thread| principal.allows_project(thread.project_id));
    }
    // A parent whose delegated children still run must say so, or a client that starts while they work never
    // lists them. Counted in the store, before the children are filtered out below.
    let mut running_children = state.store.delegations_running_by_parent().map_err(internal)?;
    // Children on other machines count too: a client reads their records (`delegations.remote_list`) for these parents.
    for child in state.store.remote_children_active().map_err(internal)? {
        if !child.state.is_terminal() {
            *running_children.entry(child.parent_thread_id).or_default() += 1;
        }
    }
    let changed: Vec<ThreadId> = threads.iter().map(|thread| thread.id).collect();
    // Subagent and delegated threads are opt-in: older clients must never list one as a normal thread.
    if let Some(parent) = p.parent_thread_id {
        threads.retain(|thread| (thread.subagent.is_some() || thread.delegation.is_some()) && thread.parent_thread_id == Some(parent));
    } else if !p.include_subagents {
        // A child another machine delegated here has no parent on this machine, so it lists as a thread of its own;
        // clients nest it under the thread that started it (`Thread::origin`).
        threads.retain(|thread| (thread.subagent.is_none() && thread.delegation.is_none()) || thread.is_remote_child());
    }
    // The hidden threads that record other machines' tool calls are opt-in too.
    if !p.include_inbound {
        threads.retain(|thread| thread.inbound.is_none());
    }
    let (own_pending, child_pending) = pending_request_kinds(&state.store).map_err(internal)?;
    let mut activity: Vec<ThreadActivitySummary> = threads
        .iter()
        .map(|thread| {
            let mut summary = state.store.thread_activity(thread.id).map_err(internal)?;
            summary.active_children = running_children.get(&thread.id).copied().unwrap_or(0);
            summary.pending_request = own_pending.get(&thread.id).copied();
            summary.pending_child_request = child_pending.get(&thread.id).copied();
            Ok(summary)
        })
        .collect::<Result<Vec<_>, RpcError>>()?
        .into_iter()
        .filter(|summary| {
            summary.state.is_some()
                || summary.active_children > 0
                || summary.pending_request.is_some()
                || summary.pending_child_request.is_some()
        })
        .collect();
    let mut omitted = Vec::new();
    if let (Some(limit), None) = (p.settled_limit, p.since_seq) {
        omitted = limit_settled(&mut threads, &activity, limit, p.settled_offset.unwrap_or(0));
        activity.retain(|summary| threads.iter().any(|thread| thread.id == summary.thread_id));
    }
    // Delegated agents are left out of the list, but their rows say what they wait on: add their kinds alone. A
    // cursor result adds them only for changed agents, so it never replaces a listed row's summary.
    let mut waiting: Vec<_> = own_pending
        .iter()
        .filter(|(id, _)| !threads.iter().any(|thread| thread.id == **id))
        .filter(|(id, _)| p.since_seq.is_none() || changed.contains(id))
        .filter(|(id, _)| principal.allowed_projects.is_none() || require_thread_project(state, principal, **id).is_ok())
        .collect();
    waiting.sort_by_key(|(id, _)| **id);
    activity.extend(waiting.into_iter().map(|(id, kind)| ThreadActivitySummary {
        thread_id: *id,
        state: None,
        active_agents: 0,
        active_processes: 0,
        active_monitors: 0,
        active_children: 0,
        pending_request: Some(*kind),
        pending_child_request: child_pending.get(id).copied(),
    }));
    state.store.fill_reply_previews(&mut threads).map_err(internal)?;
    state.orchestrator.fill_next_turn_targets(&mut threads);
    let mut archived = if p.parent_thread_id.is_none() && !p.include_archived {
        state
            .store
            .archived_thread_counts(p.project_id)
            .map_err(internal)?
            .into_iter()
            .map(|(project_id, count)| ProjectThreadCount { project_id, count })
            .collect()
    } else {
        Vec::new()
    };
    if principal.allowed_projects.is_some() {
        archived.retain(|count| principal.allows_project(count.project_id));
    }
    Ok(ThreadsListResult { threads, activity, head_seq: Some(head_seq), omitted, archived, complete })
}

/// `settled_limit`: per project keep every active thread (pinned, running, awaiting approval, or with an activity
/// summary, the client's `threadListCursor` definition) and the `limit` newest settled ones after `offset`. The
/// rows arrive newest first. Returns how many older settled threads each project left out.
fn limit_settled(threads: &mut Vec<Thread>, activity: &[ThreadActivitySummary], limit: u32, offset: u32) -> Vec<ProjectThreadCount> {
    let active: std::collections::HashSet<ThreadId> = activity.iter().map(|summary| summary.thread_id).collect();
    let is_settled = |thread: &Thread| {
        !thread.pinned && !matches!(thread.status, ThreadStatus::Running | ThreadStatus::AwaitingApproval) && !active.contains(&thread.id)
    };
    let mut seen: std::collections::HashMap<ProjectId, u32> = std::collections::HashMap::new();
    let mut omitted: Vec<ProjectThreadCount> = Vec::new();
    threads.retain(|thread| {
        if !is_settled(thread) {
            return true;
        }
        let index = seen.entry(thread.project_id).or_default();
        let position = *index;
        *index += 1;
        if position < offset {
            return false;
        }
        if position - offset < limit {
            return true;
        }
        match omitted.iter_mut().find(|count| count.project_id == thread.project_id) {
            Some(count) => count.count += 1,
            None => omitted.push(ProjectThreadCount { project_id: thread.project_id, count: 1 }),
        }
        false
    });
    omitted
}

/// The largest page a `page_budget` may ask for; larger values are clamped.
const MAX_BUDGET_ROWS: u32 = 5000;
const MAX_BUDGET_BYTES: u32 = 16 * 1024 * 1024;

/// `threads.get`. `as_of_seq` is the event head read before the thread row, so every event at or below it is
/// reflected (the projection runs through the row's `last_seq`, or `through_seq` when that is lower). Also
/// builds the `events.subscribe` gap snapshot, with `through_seq` set to the subscription's head.
pub(crate) async fn thread_snapshot(state: &AppState, p: ThreadsGetParams) -> Result<ThreadsGetResult, RpcError> {
    if p.transcript_limit.is_some_and(|limit| !(1..=500).contains(&limit))
        || (p.before_seq.is_some() && p.transcript_limit.is_none() && p.page_budget.is_none())
        || p.before_seq.is_some_and(|seq| seq < 0)
        || p.through_seq.is_some_and(|seq| seq < 0)
    {
        return Err(RpcError::invalid_params("use transcript_limit 1..500 and nonnegative history cursors"));
    }
    if p.page_budget.is_some_and(|budget| budget.turns == 0 || budget.max_rows == 0 || budget.max_bytes == 0) {
        return Err(RpcError::invalid_params("use a page_budget with at least one turn, one row and one byte"));
    }
    let as_of_seq = state.store.events_head_seq().map_err(internal)?;
    let mut thread = state.store.thread_get(p.thread_id).map_err(internal)?.ok_or_else(|| RpcError::not_found("thread"))?;
    thread = state.orchestrator.migrate_cursor_model(thread).map_err(internal)?;
    // A row written from a stale copy can lag its own log for a moment; every event read below the head counts.
    thread.last_seq = thread.last_seq.max(state.store.thread_head_seq(thread.id).map_err(internal)?);
    let through_seq = p.through_seq.map_or(thread.last_seq, |seq| seq.min(thread.last_seq));
    // A frozen projection leaves this thread's later events out: the snapshot is only as of its own barrier.
    let as_of_seq = if through_seq < thread.last_seq { as_of_seq.min(through_seq) } else { as_of_seq };
    thread.last_seq = through_seq;
    state.store.fill_reply_previews(std::slice::from_mut(&mut thread)).map_err(internal)?;
    state.orchestrator.fill_next_turn_targets(std::slice::from_mut(&mut thread));
    let id = p.thread_id;
    let projection = state.thread_projections.transcript(state.store.clone(), id, through_seq).await.map_err(internal)?;
    let (transcript, next_before_seq) = match p.page_budget {
        Some(budget) => koko_store::transcript_page_budget_ref(
            projection.transcript.rows(),
            TranscriptPageBudget {
                turns: budget.turns,
                max_rows: budget.max_rows.min(MAX_BUDGET_ROWS),
                max_bytes: budget.max_bytes.min(MAX_BUDGET_BYTES),
            },
            p.before_seq,
        ),
        None => koko_store::transcript_page_ref_with(
            projection.transcript.rows(),
            p.transcript_limit,
            p.before_seq,
            p.whole_turns.unwrap_or(false),
        ),
    };
    // An opening page holding only the tail of one long turn also carries its
    // starting message and the gap between (#532); older pages never do.
    let (mut transcript, opening_gap) = if p.before_seq.is_none() {
        koko_store::with_opening_prompt(projection.transcript.rows(), transcript, next_before_seq)
    } else {
        (transcript, None)
    };
    if p.defer_tool_stream.unwrap_or(false) {
        projection.transcript.mark_tool_streams_omitted(&mut transcript);
    }
    if p.include_tool_output.unwrap_or(true) {
        state.store.hydrate_tool_outputs_through(id, &mut transcript, through_seq).map_err(internal)?;
    }
    // An older page only extends the transcript the client already
    // holds. Its runtime tasks alone were 1.1 MB of a 1.2 MB page.
    if p.transcript_only.unwrap_or(false) && p.before_seq.is_some() {
        return Ok(ThreadsGetResult {
            notes: Default::default(),
            pins: Vec::new(),
            goal: None,
            thread,
            transcript,
            next_before_seq,
            opening_gap,
            pending_approvals: Vec::new(),
            runtime_tasks: Vec::new(),
            provider_usage: Default::default(),
            provider_commands: Vec::new(),
            pending_questions: Vec::new(),
            as_of_seq: Some(as_of_seq),
        });
    }
    let side = state.thread_projections.side_state(&projection, state.store.clone(), id, through_seq).await.map_err(internal)?;
    let pending_approvals =
        if thread.status == ThreadStatus::Archived { Vec::new() } else { state.store.approvals_pending(Some(id)).map_err(internal)? };
    Ok(ThreadsGetResult {
        notes: state.store.thread_notes(thread.id).map_err(internal)?,
        pins: state.store.message_pins(thread.id).map_err(internal)?,
        goal: state.store.thread_goal(thread.id).map_err(internal)?,
        thread,
        transcript,
        next_before_seq,
        opening_gap,
        pending_approvals,
        runtime_tasks: side.runtime_tasks.clone(),
        provider_usage: side.provider_usage.clone(),
        provider_commands: side.provider_commands.clone(),
        pending_questions: side.pending_questions.clone(),
        as_of_seq: Some(as_of_seq),
    })
}

/// `threads.find`: search the thread's projection at its newest event (the cached one `threads.get` pages come from)
/// and the full results those pages leave out, off the async runtime.
pub(crate) async fn thread_find(state: &AppState, p: ThreadsFindParams) -> Result<ThreadsFindResult, RpcError> {
    if p.query.chars().count() > koko_store::FIND_MAX_QUERY_CHARS
        || p.limit.is_some_and(|limit| !(1..=koko_store::FIND_MAX_LIMIT as u32).contains(&limit))
        || matches!((p.from_at, p.to_at), (Some(from), Some(to)) if from >= to)
    {
        return Err(RpcError::invalid_params(
            "use a query of at most 1000 characters, a limit of 1..1000, and a date range that starts before it ends",
        ));
    }
    // An empty query is a date-only search; with no range either there is nothing to search for.
    let query = if p.query.is_empty() {
        if p.from_at.is_none() && p.to_at.is_none() {
            return Err(RpcError::invalid_params("use a query of one line with at least one character, or a date range"));
        }
        None
    } else {
        Some(
            koko_store::FindQuery::new(&p.query, p.case_sensitive.unwrap_or(false))
                .ok_or_else(|| RpcError::invalid_params("use a query of one line with at least one character, or a date range"))?,
        )
    };
    let thread = state.store.thread_get(p.thread_id).map_err(internal)?.ok_or_else(|| RpcError::not_found("thread"))?;
    let through_seq = thread.last_seq.max(state.store.thread_head_seq(thread.id).map_err(internal)?);
    let projection = state.thread_projections.transcript(state.store.clone(), thread.id, through_seq).await.map_err(internal)?;
    let store = state.store.clone();
    let limit = p.limit.map_or(koko_store::FIND_DEFAULT_LIMIT, |limit| limit as usize);
    let offset = p.offset.unwrap_or(0) as usize;
    let (from_at, to_at) = (p.from_at, p.to_at);
    let started = std::time::Instant::now();
    let found = tokio::task::spawn_blocking(move || {
        store.find_in_transcript(thread.id, &projection.transcript, through_seq, query.as_ref(), from_at, to_at, offset, limit)
    })
    .await
    .map_err(internal)?
    .map_err(internal)?;
    tracing::debug!(thread = %p.thread_id, hits = found.hits.len(), total = found.total, truncated = found.truncated, elapsed_ms = started.elapsed().as_millis() as u64, "threads.find");
    Ok(ThreadsFindResult { hits: found.hits, truncated: found.truncated, total: Some(found.total), through_seq })
}

fn pending_request_kinds(store: &koko_store::Store) -> anyhow::Result<(PendingKinds, PendingKinds)> {
    let mut own = PendingKinds::new();
    let mut below = PendingKinds::new();
    for approval in store.approvals_pending(None)? {
        // Activity is keyed to live threads: a request left on an archived
        // or deleted thread changes nothing and must not bring the thread
        // back into activity lists as needing attention.
        let Some(owner) = store.thread_get(approval.thread_id)? else { continue };
        if owner.status == ThreadStatus::Archived {
            continue;
        }
        let kind = approval.pending_kind();
        own.entry(approval.thread_id).or_insert(kind);
        let mut cursor = Some(owner);
        for _ in 0..16 {
            let Some(thread) = cursor.filter(|thread| thread.delegation.is_some()) else { break };
            let Some(parent) = thread.parent_thread_id else { break };
            cursor = store.thread_get(parent)?;
            // An archived ancestor does not collect its children's attention.
            if cursor.as_ref().is_none_or(|thread| thread.status == ThreadStatus::Archived) {
                continue;
            }
            let entry = below.entry(parent).or_insert(kind);
            *entry = (*entry).max(kind);
        }
    }
    Ok((own, below))
}

#[cfg(test)]
mod gh_error_tests {
    use super::*;

    #[test]
    fn a_missing_gh_reaches_the_client_as_a_problem() {
        let error = gh_bad(anyhow::anyhow!("run gh: program not found"));
        assert_eq!(error.code, codes::PROVIDER_UNAVAILABLE);
        assert!(error.message.starts_with("The GitHub CLI (gh) isn't installed."), "{}", error.message);
        let problem = &error.data.as_ref().unwrap()["problem"];
        assert_eq!(problem["kind"], "tool_missing");
        assert_eq!(problem["subject"], "gh");
        assert_eq!(problem["action"]["id"], "install_tool");
        assert_eq!(problem["action"]["params"]["tool"], "gh");
        assert_eq!(problem["secondary"]["id"], "retry");
        assert_eq!(problem["detail"], "run gh: program not found");
        assert_eq!(problem["retryable"], true);
        assert_eq!(gh_missing().data.unwrap()["problem"]["kind"], "tool_missing");
    }

    #[test]
    fn other_gh_errors_stay_plain() {
        let error = gh_bad(anyhow::anyhow!("gh pr list: boom"));
        assert_eq!(error.message, "gh pr list: boom");
        let problem = error.problem().unwrap();
        assert_eq!((problem.kind, problem.detail.as_deref()), (koko_protocol::rpc::ProblemKind::Internal, Some("gh pr list: boom")));
        let signed_out = gh_bad(anyhow::anyhow!("gh pr list: not logged in to any GitHub hosts"));
        assert_eq!(signed_out.data.unwrap()["problem"]["action"]["id"], "sign_in");
    }
}
