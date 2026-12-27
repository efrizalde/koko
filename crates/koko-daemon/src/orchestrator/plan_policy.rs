//! Plan-mode tool policy: which harness and Koko tools may run without
//! mutating anything while a turn is planning. Pure classification only;
//! the approval flow that acts on these answers stays in the parent module.

use koko_protocol::ProviderKind;

/// Whether a harness request with this tool name asks the user something:
/// a question, a form, or a plan to start implementing. Full access answers
/// permissions, never these.
pub(super) fn asks_user(tool_name: &str) -> bool {
    koko_protocol::is_user_input_tool(tool_name) || tool_name == "ExitPlanMode"
}

/// The marker a Plan read-only approval carries in its `input`: clients
/// present it as one-time only (no session or always row), and the daemon
/// downgrades a remembered grant to AllowOnce. Like `koko_plan_exit`, it is
/// daemon-issued; a harness sending it gains nothing, since the gate stamps
/// it only on requests it classified itself.
pub(super) const PLAN_READ_ONCE: &str = "koko_plan_read_once";

/// Whether one of Koko's own tools may run in a Plan turn (#111): an
/// explicit read-only allowlist, fail closed. Inspection reads and asking
/// the person a question run as they do in any mode; everything else is
/// refused, including writes that would only open an approval card,
/// delegation and messaging (another turn could mutate), publishing,
/// terminal and computer action, secret, login, and permission requests,
/// gateway tools, and any name this build does not know. `koko_git` is
/// allowed only for its read operations, by exact `op`.
pub(super) fn plan_app_tool_allowed(name: &str, arguments: &serde_json::Value) -> bool {
    if name == "koko_git" {
        return matches!(arguments.get("op").and_then(serde_json::Value::as_str), Some("status" | "log" | "diff" | "branches"));
    }
    matches!(
        name,
        "koko_agent_capabilities"
            | "koko_agent_status"
            | "koko_agent_wait"
            | "koko_ask_user"
            | "koko_computer_apps"
            | "koko_computer_help"
            | "koko_computer_observe"
            | "koko_computer_screenshot"
            | "koko_list_files"
            | "koko_list_terminals"
            | "koko_machines"
            | "koko_note_read"
            | "koko_notes_search"
            | "koko_pending_questions"
            | "koko_project_map"
            | "koko_read_file"
            | "koko_read_terminal"
            | "koko_request_pick"
            | "koko_runtime_tasks"
            | "koko_schedule_list"
            | "koko_task_read"
            | "koko_tasks_list"
            | "koko_thread_context"
            | "koko_thread_read"
            | "koko_threads_search"
            | "koko_workspace_diff"
    )
}

/// Whether a permission request is verifiably read-only inspection, by the
/// exact shape its harness sends: an explicit allowlist per provider, never
/// a substring guess on a command line. Shell and command tools are never
/// classified, however harmless the command looks; web fetch and search,
/// skills, subagents, MCP tools, permission grants, and anything
/// unclassifiable stay refused in Plan. When in doubt, this says no.
///
/// The shapes, as the drivers emit them: Claude and Antigravity name their
/// built-in read/search tools (`Read`/`Grep`/`Glob`, Antigravity also
/// `LS`); OpenCode names the permission category (`read`/`grep`/`glob`/
/// `list`, echoed in `input.permission`); Pi and Oh My Pi name their
/// read-only builtins (`read`/`grep`/`find`/`ls`); Cursor names the ACP
/// tool kind (`read`/`search`); Grok and generic ACP carry the typed ACP
/// kind the driver read, in `input.koko_tool_kind`, since their tool name
/// can be the agent's own title or meta name; Muse carries the same field,
/// set only for what Muse itself types as a file read. Codex asks only for commands,
/// file changes, and permission grants, so it has no read shape here.
///
/// An ACP-shaped request (one carrying `options`) must offer an allow-once
/// option: without one, approving could only select a remembered grant,
/// which Plan never does, so the request stays refused.
pub(super) fn plan_read_only(provider: ProviderKind, tool_name: &str, input: &serde_json::Value) -> bool {
    let Some(object) = input.as_object() else { return false };
    let named = match provider {
        ProviderKind::ClaudeCode => matches!(tool_name, "Read" | "Grep" | "Glob"),
        ProviderKind::Antigravity => matches!(tool_name, "Read" | "Grep" | "Glob" | "LS"),
        ProviderKind::Opencode => {
            matches!(tool_name, "read" | "grep" | "glob" | "list")
                && object.get("permission").and_then(serde_json::Value::as_str) == Some(tool_name)
        }
        ProviderKind::Pi | ProviderKind::Omp => matches!(tool_name, "read" | "grep" | "find" | "ls"),
        ProviderKind::Cursor => matches!(tool_name, "read" | "search"),
        ProviderKind::GrokBuild | ProviderKind::Acp | ProviderKind::Muse => {
            !tool_name.starts_with("mcp__")
                && !tool_name.starts_with("koko_")
                && matches!(object.get("koko_tool_kind").and_then(serde_json::Value::as_str), Some("read" | "search"))
        }
        ProviderKind::Codex => false,
    };
    if !named {
        return false;
    }
    match object.get("options") {
        None => true,
        Some(serde_json::Value::Array(options)) => !options.is_empty() && options.iter().any(|option| option_kind_is(option, "allowonce")),
        Some(_) => false,
    }
}

/// An ACP permission option's kind, compared without case or separators:
/// the default card spells it `allow_once`, Cursor's `AllowOnce`.
pub(super) fn option_kind_is(option: &serde_json::Value, wanted: &str) -> bool {
    option
        .get("kind")
        .and_then(serde_json::Value::as_str)
        .is_some_and(|kind| kind.chars().filter(|c| c.is_ascii_alphanumeric()).flat_map(char::to_lowercase).eq(wanted.chars()))
}

/// A Plan read's presented input: the one-time marker stamped, and the
/// harness's allow-always options removed so no client offers a grant the
/// daemon would not honor.
pub(super) fn plan_read_once_input(mut input: serde_json::Value) -> serde_json::Value {
    // The marker must always land: a non-object input (a bare command string, an argv array)
    // is wrapped so the stamp, and any marker stamped after it, has an object to sit in.
    // An unmarked card could be approved remotely or answered by Full access (#746).
    if !input.is_object() {
        let mut object = serde_json::Map::new();
        object.insert("input".into(), input);
        input = serde_json::Value::Object(object);
    }
    if let Some(object) = input.as_object_mut() {
        object.insert(PLAN_READ_ONCE.into(), serde_json::Value::Bool(true));
        if let Some(serde_json::Value::Array(options)) = object.get_mut("options") {
            options.retain(|option| !option_kind_is(option, "allowalways"));
        }
    }
    input
}
