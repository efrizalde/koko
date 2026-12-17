use koko_protocol::methods;
use koko_protocol::methods::{Method, NoteId, NoteSummary, TaskItem, TaskItemId, TerminalInfo, scope_for};
use koko_protocol::*;

use crate::auth::{Principal, effective_scopes};
use crate::problem::internal_rpc as internal;
use crate::state::AppState;

pub(crate) fn authorize(state: &AppState, principal: &Principal, method: &str) -> Result<(), RpcError> {
    match scope_for(method) {
        None => Err(RpcError::method_not_found(method)),
        Some(Some(scope)) if !principal.has(scope) || !effective_scopes(state, principal).contains(&scope) => Err(refused(state, scope)),
        Some(Some(scope)) if requires_step_up(state, principal, method, scope) && !state.step_up.is_confirmed(principal.token_id) => {
            Err(step_up_required())
        }
        Some(_) => Ok(()),
    }
}

pub(crate) fn require_project(principal: &crate::auth::Principal, project_id: ProjectId) -> Result<(), RpcError> {
    if principal.allows_project(project_id) { Ok(()) } else { Err(RpcError::forbidden("project access restricted")) }
}

pub(crate) fn require_thread_project(
    state: &AppState,
    principal: &crate::auth::Principal,
    thread_id: ThreadId,
) -> Result<Thread, RpcError> {
    let thread = state.store.thread_get(thread_id).map_err(internal)?.ok_or_else(|| RpcError::not_found("thread"))?;
    require_project(principal, thread.project_id)?;
    Ok(thread)
}

pub(crate) fn require_note_summary_project(principal: &crate::auth::Principal, summary: &NoteSummary) -> Result<(), RpcError> {
    if principal.allowed_projects.is_none() {
        return Ok(());
    }
    match summary.project_id {
        Some(pid) => require_project(principal, pid),
        None => Err(RpcError::forbidden("project access restricted")),
    }
}

pub(crate) fn require_note_ids_project(state: &AppState, principal: &crate::auth::Principal, note_ids: &[NoteId]) -> Result<(), RpcError> {
    if principal.allowed_projects.is_none() {
        return Ok(());
    }
    for &note_id in note_ids {
        let Some(note) = state.store.note_get(note_id).map_err(internal)? else {
            return Err(RpcError::forbidden("project access restricted"));
        };
        require_note_summary_project(principal, &note.summary)?;
    }
    Ok(())
}

pub(crate) fn require_federated_scope(principal: &crate::auth::Principal, machine: Option<&str>) -> Result<(), RpcError> {
    let Some(machine) = machine.map(str::trim).filter(|m| !m.is_empty()) else {
        return Ok(());
    };
    if principal.allowed_projects.is_some() {
        return Err(RpcError::forbidden("project access restricted"));
    }
    if principal.allowed_machines.is_some() && (machine.eq_ignore_ascii_case("all") || machine == "*" || !principal.allows_machine(machine))
    {
        return Err(RpcError::forbidden("machine access restricted"));
    }
    Ok(())
}

pub(crate) fn require_machine(state: &AppState, principal: &crate::auth::Principal, target_ref: &str) -> Result<(), RpcError> {
    if principal.allowed_machines.is_none() {
        return Ok(());
    }
    let trimmed = target_ref.trim();
    if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("all") || trimmed == "*" {
        return Err(RpcError::forbidden("machine access restricted"));
    }
    if trimmed == state.environment_id {
        return if principal.allows_machine(&state.environment_id) {
            Ok(())
        } else {
            Err(RpcError::forbidden("machine access restricted"))
        };
    }
    if let Some(membership) = state.network.membership() {
        let proj = membership.projection();
        if let Some((id, _)) = proj.members().find(|(id, e)| *id == trimmed || e.descriptor.name.eq_ignore_ascii_case(trimmed)) {
            return if principal.allows_machine(id) { Ok(()) } else { Err(RpcError::forbidden("machine access restricted")) };
        }
    }
    if principal.allows_machine(trimmed) { Ok(()) } else { Err(RpcError::forbidden("machine access restricted")) }
}

pub(crate) fn require_message_mentions_project(
    state: &AppState,
    principal: &crate::auth::Principal,
    message: &UserMessage,
) -> Result<(), RpcError> {
    if principal.allowed_projects.is_none() {
        return Ok(());
    }
    for part in &message.parts {
        match part {
            ContentPart::ThreadReference { thread_id, project_id, .. } => {
                if let Some(pid) = project_id {
                    require_project(principal, *pid)?;
                }
                require_thread_project(state, principal, *thread_id)?;
            }
            ContentPart::PullRequestReference { project_id: Some(pid), .. } => {
                require_project(principal, *pid)?;
            }
            ContentPart::Mention { path, .. } => {
                if let Some(raw_id) = path.strip_prefix("koko://note/").or_else(|| path.strip_prefix("koko://note/")) {
                    let note_id = raw_id.parse::<NoteId>().map_err(|_| RpcError::forbidden("project access restricted"))?;
                    require_note_ids_project(state, principal, &[note_id])?;
                } else if let Some(raw_id) = path.strip_prefix("koko://task/").or_else(|| path.strip_prefix("koko://task/")) {
                    let task_id = raw_id.parse::<TaskItemId>().map_err(|_| RpcError::forbidden("project access restricted"))?;
                    let task = state
                        .store
                        .task_item_get(task_id)
                        .map_err(internal)?
                        .ok_or_else(|| RpcError::forbidden("project access restricted"))?;
                    require_task_project(principal, &task)?;
                } else if let Some(raw_thread) = path.strip_prefix("koko://thread/").or_else(|| path.strip_prefix("koko://thread/")) {
                    let tid_str = raw_thread.rsplit('/').next().unwrap_or(raw_thread);
                    let tid = tid_str.parse::<ThreadId>().map_err(|_| RpcError::forbidden("project access restricted"))?;
                    require_thread_project(state, principal, tid)?;
                } else if let Some(raw_id) = path.strip_prefix("koko://project/").or_else(|| path.strip_prefix("koko://project/")) {
                    // A project reference names a folder; it never widens access,
                    // and a restricted principal may only name its own projects.
                    let project_id = raw_id.parse::<ProjectId>().map_err(|_| RpcError::forbidden("project access restricted"))?;
                    require_project(principal, project_id)?;
                }
            }
            ContentPart::Text { text } => {
                for token in text.split_whitespace() {
                    let clean = token.trim_matches(|c: char| !c.is_ascii_alphanumeric() && c != ':' && c != '/' && c != '-');
                    if let Some(raw_id) = clean.strip_prefix("koko://note/").or_else(|| clean.strip_prefix("koko://note/")) {
                        if let Ok(note_id) = raw_id.parse::<NoteId>() {
                            require_note_ids_project(state, principal, &[note_id])?;
                        }
                    } else if let Some(raw_id) = clean.strip_prefix("koko://task/").or_else(|| clean.strip_prefix("koko://task/"))
                        && let Ok(task_id) = raw_id.parse::<TaskItemId>()
                    {
                        let task = state
                            .store
                            .task_item_get(task_id)
                            .map_err(internal)?
                            .ok_or_else(|| RpcError::forbidden("project access restricted"))?;
                        require_task_project(principal, &task)?;
                    } else if let Some(raw_id) = clean.strip_prefix("koko://project/").or_else(|| clean.strip_prefix("koko://project/"))
                        && let Ok(project_id) = raw_id.parse::<ProjectId>()
                    {
                        require_project(principal, project_id)?;
                    }
                }
            }
            _ => {}
        }
    }
    Ok(())
}

pub(crate) fn require_task_project(principal: &crate::auth::Principal, task: &TaskItem) -> Result<(), RpcError> {
    if principal.allowed_projects.is_none() {
        return Ok(());
    }
    match task.project_id {
        Some(pid) => require_project(principal, pid),
        None => Err(RpcError::forbidden("project access restricted")),
    }
}

/// Whether `cwd` is `root` or inside it, comparing canonical paths where they resolve (a symlinked
/// checkout and its real folder are the same place) and the spelled paths where they do not.
fn path_within(cwd: &str, root: &str) -> bool {
    let cwd_path = std::fs::canonicalize(cwd).unwrap_or_else(|_| std::path::PathBuf::from(cwd));
    let root_path = std::fs::canonicalize(root).unwrap_or_else(|_| std::path::PathBuf::from(root));
    cwd_path.starts_with(&root_path)
}

pub(crate) fn require_cwd_project(state: &AppState, principal: &crate::auth::Principal, cwd: &str) -> Result<(), RpcError> {
    if principal.allowed_projects.is_none() {
        return Ok(());
    }
    let projects = state.store.projects_list().map_err(internal)?;
    let allowed = projects.into_iter().any(|p| principal.allows_project(p.id) && path_within(cwd, &p.path));
    if allowed { Ok(()) } else { Err(RpcError::forbidden("project access restricted")) }
}

/// Where a restricted caller may start (or keep using) a shell: inside a project it may use, or inside
/// the working folder the daemon itself recorded for the thread the shell belongs to. A worktree lives
/// outside its project's checkout, so the project check alone would refuse the thread's own folder;
/// naming a thread must still not widen the choice to anywhere else.
pub(crate) fn require_terminal_cwd(
    state: &AppState,
    principal: &crate::auth::Principal,
    thread_cwd: Option<&str>,
    cwd: &str,
) -> Result<(), RpcError> {
    if principal.allowed_projects.is_none() {
        return Ok(());
    }
    if let Some(thread_cwd) = thread_cwd
        && path_within(cwd, thread_cwd)
    {
        return Ok(());
    }
    require_cwd_project(state, principal, cwd)
}

/// A terminal starts in a folder that exists on this machine. A thread's worktree can be removed while the
/// thread still names it, and a client on another machine can name a folder this machine never had: say so
/// plainly instead of failing the shell spawn with a process error.
pub(crate) fn require_terminal_folder(cwd: &str) -> Result<(), RpcError> {
    if cwd.trim().is_empty() {
        return Err(RpcError::invalid_params("cwd is empty"));
    }
    match std::fs::metadata(cwd) {
        Ok(meta) if meta.is_dir() => Ok(()),
        Ok(_) => Err(RpcError::invalid_params(format!("not a folder: {cwd}"))),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Err(RpcError::not_found(format!("folder {cwd}"))),
        Err(_) => Err(RpcError::invalid_params(format!("cannot open folder: {cwd}"))),
    }
}

pub(crate) fn require_terminal_project(state: &AppState, principal: &crate::auth::Principal, info: &TerminalInfo) -> Result<(), RpcError> {
    if principal.allowed_projects.is_none() {
        return Ok(());
    }
    if let Some(tid) = info.thread_id {
        let thread = require_thread_project(state, principal, tid)?;
        return require_terminal_cwd(state, principal, Some(&thread.cwd), &info.cwd);
    }
    require_cwd_project(state, principal, &info.cwd)
}
fn requires_step_up(state: &AppState, principal: &Principal, method: &str, scope: Scope) -> bool {
    if crate::auth::is_bootstrap(state, principal) {
        return false;
    }
    if matches!(
        method,
        methods::DaemonShutdown::NAME
            | methods::AppUpdaterAttach::NAME
            | methods::AppUpdaterReport::NAME
            | methods::AccessStepUpConfirm::NAME
    ) {
        return false;
    }
    // Gateway servers run commands on this machine and hold its credentials (#201).
    if matches!(
        method,
        methods::McpGatewaySetEnabled::NAME
            | methods::McpGatewaySaveServer::NAME
            | methods::McpGatewayRemoveServer::NAME
            | methods::McpGatewayCheck::NAME
    ) {
        return true;
    }
    if scope == Scope::TerminalOperate {
        return !matches!(
            method,
            methods::TerminalsList::NAME
                | methods::TerminalsSubscribe::NAME
                | methods::TerminalsUnsubscribe::NAME
                | methods::TerminalsActivitySet::NAME
        );
    }
    matches!(scope, Scope::NetworkAdmin | Scope::AccountsWrite | Scope::AccessWrite)
}

fn step_up_required() -> RpcError {
    let message = "Step-up confirmation required for this privileged operation";
    let problem = koko_protocol::rpc::Problem::new(koko_protocol::rpc::ProblemKind::Permission, message)
        .with_subject("step_up_required")
        .with_copy("Confirm this action on your computer", "Approve the step-up confirmation on the host computer, then try again.");
    RpcError::new(codes::STEP_UP_REQUIRED, message).with_data(serde_json::json!({ "code": "step_up_required" })).with_problem(&problem)
}

/// A call the token's scopes don't cover. Signing accounts in on another machine (`accounts:write`) says which
/// machine and what to do: a device token minted before 0.27.2, or for an older desktop, lacks the scope.
fn refused(state: &AppState, scope: Scope) -> RpcError {
    let error = RpcError::forbidden(scope.as_str());
    if scope != Scope::AccountsWrite {
        return error;
    }
    let name = state
        .network
        .membership()
        .and_then(|membership| membership.projection().entry(&membership.machine_id()).map(|entry| entry.descriptor.name.clone()))
        .unwrap_or_else(crate::rpc::hostname);
    let hint = format!("This computer isn't allowed to change accounts on {name}. Update Koko here and on {name}, then try again.");
    let problem = koko_protocol::rpc::Problem::new(koko_protocol::rpc::ProblemKind::Permission, error.message.clone())
        .with_subject("accounts_write")
        .with_copy(format!("Couldn't change accounts on {name}"), hint);
    error.with_problem(&problem)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::auth::PrincipalKind;

    fn restricted(allowed: ProjectId) -> crate::auth::Principal {
        crate::auth::Principal {
            token_id: uuid::Uuid::now_v7(),
            label: "restricted".into(),
            scopes: Vec::new(),
            kind: PrincipalKind::Device,
            role: None,
            expires_at: None,
            allowed_machines: None,
            allowed_projects: Some(vec![allowed.to_string()]),
        }
    }

    fn scratch(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("koko-policy-{name}-{}", uuid::Uuid::now_v7()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn a_terminal_folder_must_exist_and_be_a_folder() {
        let dir = scratch("terminal-folder");
        assert!(require_terminal_folder(&dir.to_string_lossy()).is_ok());

        // A removed worktree: the thread still names the folder, but it is gone.
        let gone = dir.join("removed-worktree");
        let err = require_terminal_folder(&gone.to_string_lossy()).unwrap_err();
        assert_eq!(err.code, codes::NOT_FOUND);
        assert!(err.message.contains("removed-worktree"), "{}", err.message);

        // A file is not a folder a shell can start in.
        let file = dir.join("file.txt");
        std::fs::write(&file, "x").unwrap();
        let err = require_terminal_folder(&file.to_string_lossy()).unwrap_err();
        assert_eq!(err.code, codes::INVALID_PARAMS);

        // No folder named at all is a bad request, not a missing folder.
        let err = require_terminal_folder("  ").unwrap_err();
        assert_eq!(err.code, codes::INVALID_PARAMS);

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_folder_is_within_itself_and_its_children_only() {
        let dir = scratch("path-within");
        let child = dir.join("member");
        std::fs::create_dir_all(&child).unwrap();
        let root = dir.to_string_lossy().into_owned();
        assert!(path_within(&root, &root));
        assert!(path_within(&child.to_string_lossy(), &root));
        // A sibling whose name merely starts with the root's name is outside it.
        let sibling = format!("{root}-other");
        assert!(!path_within(&sibling, &root));
        assert!(!path_within(&root, &child.to_string_lossy()));
        std::fs::remove_dir_all(&dir).ok();
    }

    fn principal(allowed_projects: Option<Vec<String>>) -> Principal {
        Principal {
            token_id: uuid::Uuid::now_v7(),
            label: "test".into(),
            scopes: vec![Scope::TerminalOperate],
            kind: crate::auth::PrincipalKind::Device,
            role: None,
            expires_at: None,
            allowed_machines: None,
            allowed_projects,
        }
    }

    #[test]
    fn project_references_stay_inside_a_restricted_principals_projects() {
        let dir = crate::network::testutil::TempDir::new("policy-mentions");
        let paths = crate::config::Paths::resolve(Some(dir.path().join("data"))).unwrap();
        let state = AppState::initialize_in_memory(&paths).unwrap();
        let allowed = uuid::Uuid::now_v7();
        let other = uuid::Uuid::now_v7();
        let principal = restricted(allowed);
        let mention = |path: String| UserMessage { parts: vec![ContentPart::Mention { name: "x".into(), path, display_name: None }] };
        assert!(require_message_mentions_project(&state, &principal, &mention(format!("koko://project/{allowed}"))).is_ok());
        assert!(
            require_message_mentions_project(&state, &principal, &mention(format!("koko://project/{other}"))).is_err(),
            "another project's folder is refused"
        );
        assert!(require_message_mentions_project(&state, &principal, &mention("koko://project/not-an-id".into())).is_err());
        assert!(
            require_message_mentions_project(&state, &principal, &UserMessage::text(format!("see koko://project/{other} please"))).is_err(),
            "the same reference typed as text is refused too"
        );
        // A model reference names no project, so it stays allowed.
        assert!(require_message_mentions_project(&state, &principal, &mention("koko://model/codex/default/gpt-5".into())).is_ok());
        let pull = |project_id: Option<ProjectId>| UserMessage {
            parts: vec![ContentPart::PullRequestReference {
                owner: "acme".into(),
                repo: "app".into(),
                number: 1,
                url: "https://github.com/acme/app/pull/1".into(),
                title: "One".into(),
                project_id,
                repo_path: None,
            }],
        };
        assert!(require_message_mentions_project(&state, &principal, &pull(Some(allowed))).is_ok());
        assert!(require_message_mentions_project(&state, &principal, &pull(Some(other))).is_err());
        assert!(require_message_mentions_project(&state, &principal, &pull(None)).is_ok(), "no project named, nothing to restrict");
    }

    #[test]
    fn a_restricted_caller_may_use_the_threads_own_folder_but_no_other() {
        let dir = scratch("terminal-cwd");
        let paths = crate::config::Paths::resolve(Some(dir.join("data"))).unwrap();
        let state = AppState::initialize_in_memory(&paths).unwrap();
        // A worktree folder outside every project checkout, as managed worktrees are.
        let worktree = dir.join("worktrees").join("repo").join("abc");
        let member = worktree.join("api");
        std::fs::create_dir_all(&member).unwrap();
        let worktree = worktree.to_string_lossy().into_owned();
        let member = member.to_string_lossy().into_owned();
        let restricted = principal(Some(vec![uuid::Uuid::now_v7().to_string()]));

        // The thread's own folder (and a member folder inside its container) is allowed...
        assert!(require_terminal_cwd(&state, &restricted, Some(&worktree), &worktree).is_ok());
        assert!(require_terminal_cwd(&state, &restricted, Some(&worktree), &member).is_ok());
        // ...but naming the thread does not widen the choice beyond it.
        let elsewhere = dir.join("elsewhere").to_string_lossy().into_owned();
        let err = require_terminal_cwd(&state, &restricted, Some(&worktree), &elsewhere).unwrap_err();
        assert_eq!(err.code, codes::FORBIDDEN);
        // Without a thread, only an allowed project's folder passes; there are none here.
        let err = require_terminal_cwd(&state, &restricted, None, &worktree).unwrap_err();
        assert_eq!(err.code, codes::FORBIDDEN);
        // An unrestricted caller is not folder-checked at all.
        assert!(require_terminal_cwd(&state, &principal(None), None, &elsewhere).is_ok());

        std::fs::remove_dir_all(&dir).ok();
    }
}
