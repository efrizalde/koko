//! What a forwarded agent tool may do on another machine (ADE-86 M2 / R2, design §6.3).
//!
//! Pure rules, no I/O: which tools take a `machine`, which scopes the target needs for each class of
//! tool, the narrowing table (the caller's permission mode only ever narrows what runs on the target),
//! and the fence. `orchestrator/inbound.rs` applies them: the calling side builds `peer.tool.call`, the
//! serving side checks it against these rules and runs the tool as an inbound thread.
//!
//! **Narrowing.** The caller's permission mode travels with the call. On the target it maps per class:
//!
//! | mode | read | operate (send, interrupt, rename, preview) | note and task writes | terminal commands | computer use | browser use |
//! | --- | --- | --- | --- | --- | --- |
//! | supervised | run | ask | ask | ask | ask per app | as the mode says on the target |
//! | accept-edits | run | ask | ask | ask | ask per app | as the mode says on the target |
//! | auto | run | run | run | ask | ask per app | as the mode says on the target |
//! | full-access | run | run | run | run | ask per app | as the mode says on the target |
//!
//! The design says accept-edits "runs file and note writes". No forwarded tool writes files, and the
//! existing rule that notes and tasks ask for consent outside Full access/Auto applies on the target in
//! every mode, so accept-edits behaves like supervised here.
//!
//! **The fence.** Below Full access an inbound call may change only threads whose origin is the calling
//! machine, and it can never change projects, settings, the network, a broker or secrets: the tool table
//! below is an allow-list, and a tool that is not on it (a Coordinator's git tool, a secret or login
//! request, delegation) is refused at every mode. Nothing is forwarded onward: `hops == [caller]`.

use std::collections::BTreeMap;

use koko_drivers::NativeToolDefinition;
use koko_protocol::{PermissionMode, Scope, ThreadId};

use crate::orchestrator::remote_delegation::RemoteTarget;
use serde_json::{Value, json};

/// The names of the machines where a set of tools can run for this thread: online, not paused, and
/// listing its feature (such as [`koko_protocol::features::COMPUTER_USE_V1`]: set up and ready). Empty when the thread may not forward (another machine started it: hops == 1).
pub fn ready_machines(targets: &[RemoteTarget], feature: &str, may_forward: bool) -> Vec<String> {
    if !may_forward {
        return Vec::new();
    }
    targets
        .iter()
        .filter(|target| {
            target.online && !target.paused && target.features.as_ref().is_some_and(|list| list.iter().any(|listed| listed == feature))
        })
        .map(|target| target.name.clone())
        .collect()
}

/// The tool that lists the members of the network.
pub const MACHINES_TOOL: &str = "koko_machines";

/// How long a forwarded call may take. Only a step that waits for the user to type a password gets longer than most.
pub fn call_limit(tool: &str, args: &serde_json::Value) -> std::time::Duration {
    crate::browser_use::BrowserUse::call_budget(tool, args).unwrap_or(std::time::Duration::from_millis(koko_protocol::TOOL_CALL_MAX_MS))
}

/// The argument that names the machine to run a tool on.
pub const MACHINE_ARG: &str = "machine";
/// The argument that names one of that machine's projects.
pub const PROJECT_ARG: &str = "project";

/// What kind of tool a call is, for scopes, narrowing and the fence.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ToolClass {
    /// Reads Koko's own state: threads, notes, tasks, project map, diffs.
    Read,
    /// Reads files: also needs `machine:files` on the target.
    FileRead,
    /// Lists and reads terminals: also needs `machine:terminals`.
    TerminalRead,
    /// Runs a command: also needs `machine:terminals`.
    TerminalRun,
    /// Creates or changes a note or task.
    NoteWrite,
    /// Messages, interrupts or renames a thread, opens a preview.
    Operate,
    /// `koko_computer_*` and `koko_browser_*`. The target asks: per app always, per site as the capped mode says.
    Computer,
    /// `koko_machines`.
    Machines,
    /// `koko_agent_*`: forwarded by remote delegation (`machine:delegate`), not by `peer.tool.call`.
    Delegation,
    /// Everything else: never runs for another machine.
    NotForwarded,
}

impl ToolClass {
    /// The classes `peer.tool.call` serves.
    pub fn is_forwardable(self) -> bool {
        !matches!(self, ToolClass::Delegation | ToolClass::NotForwarded)
    }

    /// The scopes the target must grant the calling machine, `machine:tools` first.
    pub fn scopes(self) -> &'static [Scope] {
        match self {
            ToolClass::FileRead => &[Scope::MachineTools, Scope::MachineFiles],
            ToolClass::TerminalRead | ToolClass::TerminalRun => &[Scope::MachineTools, Scope::MachineTerminals],
            ToolClass::Delegation => &[Scope::MachineDelegate],
            _ => &[Scope::MachineTools],
        }
    }
}

/// The class of one Koko agent tool.
pub fn classify(tool: &str) -> ToolClass {
    match tool {
        "koko_threads_search"
        | "koko_thread_read"
        | "koko_thread_context"
        | "koko_project_map"
        | "koko_workspace_diff"
        | "koko_notes_search"
        | "koko_note_read"
        | "koko_tasks_list"
        | "koko_task_read" => ToolClass::Read,
        "koko_list_files" | "koko_read_file" => ToolClass::FileRead,
        "koko_list_terminals" | "koko_read_terminal" => ToolClass::TerminalRead,
        "koko_run_in_terminal" => ToolClass::TerminalRun,
        "koko_note_create" | "koko_note_append" | "koko_note_update" | "koko_task_create" | "koko_task_update" => ToolClass::NoteWrite,
        "koko_thread_send" | "koko_thread_interrupt" | "koko_thread_rename" | "koko_thread_snooze" | "koko_preview_open" => {
            ToolClass::Operate
        }
        MACHINES_TOOL => ToolClass::Machines,
        "koko_agent_delegate" | "koko_agent_status" | "koko_agent_cancel" | "koko_agent_wait" => ToolClass::Delegation,
        name if name.starts_with("koko_computer_") || name.starts_with("koko_browser_") => ToolClass::Computer,
        _ => ToolClass::NotForwarded,
    }
}

/// Whether a tool is about a checkout (files, terminals, diffs, the map), so the target must find the
/// calling thread's repository or be told the project.
pub fn project_bound(tool: &str) -> bool {
    matches!(
        tool,
        "koko_list_files"
            | "koko_read_file"
            | "koko_list_terminals"
            | "koko_read_terminal"
            | "koko_run_in_terminal"
            | "koko_workspace_diff"
            | "koko_project_map"
    )
}

/// What the narrowing table says for one cell.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Decision {
    /// The tool runs.
    Run,
    /// The user on the target is asked first.
    Ask,
}

/// The narrowing table (see the module docs): what happens on the target to a call of `class` whose
/// caller holds `cap`.
pub fn decide(cap: PermissionMode, class: ToolClass) -> Decision {
    use PermissionMode::*;
    match class {
        ToolClass::Read | ToolClass::FileRead | ToolClass::TerminalRead | ToolClass::Machines => Decision::Run,
        ToolClass::Operate | ToolClass::NoteWrite => match cap {
            Auto | FullAccess => Decision::Run,
            Supervised | AcceptEdits => Decision::Ask,
        },
        ToolClass::TerminalRun => match cap {
            FullAccess => Decision::Run,
            _ => Decision::Ask,
        },
        // The target asks for its own consent: per app in every mode, per site as the capped mode says.
        ToolClass::Computer => Decision::Ask,
        ToolClass::Delegation | ToolClass::NotForwarded => Decision::Ask,
    }
}

/// The mode the target's own tool code sees for a call. A computer-use call is held to `Supervised`,
/// whose rule asks per app (and for the real cursor) whatever the caller holds; every other class keeps
/// the caller's mode, which is what the notes-and-tasks and terminal rules already read.
pub fn effective_mode(cap: PermissionMode, class: ToolClass) -> PermissionMode {
    if class == ToolClass::Computer { PermissionMode::Supervised } else { cap }
}

/// Whether the calling mode is below Full access, where the fence applies in full.
pub fn fenced(cap: PermissionMode) -> bool {
    cap != PermissionMode::FullAccess
}

/// The thread a tool changes, for the rule that inbound work may change only the threads another
/// machine's work created.
pub fn changes_thread(tool: &str, args: &Value) -> Option<ThreadId> {
    match tool {
        "koko_thread_send" | "koko_thread_interrupt" | "koko_thread_rename" | "koko_thread_snooze" => {
            args.get("thread_id")?.as_str()?.parse().ok()
        }
        _ => None,
    }
}

/// What each capability scope of a target is for the calling machine, from its `allow.*` registers and
/// the defaults (`Scope::MACHINE_DEFAULT`).
pub fn capability_view(allowed: &BTreeMap<String, bool>) -> BTreeMap<String, bool> {
    Scope::MACHINE
        .into_iter()
        .filter_map(|scope| {
            let capability = scope.capability()?;
            Some((capability.to_string(), allowed.get(capability).copied().unwrap_or_else(|| Scope::MACHINE_DEFAULT.contains(&scope))))
        })
        .collect()
}

// ---- tool definitions ----

const MACHINE_ARG_HELP: &str = "Run this tool on another machine of your network (name or id from koko_machines). Omit to run it here. Fails at once when that machine is offline.";
const MACHINE_ALL_ARG_HELP: &str = "Run this tool on another machine of your network (name or id from koko_machines), or pass \"all\" to read this machine and every online machine at once: each row says which machine holds it, and machines that are offline are named in `footer`. Omit to run it here.";
const PREVIEW_MACHINE_ARG_HELP: &str = "Show a dev server that runs on another machine of your network (name or id from koko_machines): `target` is its address there, such as \"http://localhost:5173\". Koko forwards the port to this machine and shows it in the Preview panel, hot reload included. Omit to preview something on this machine.";
const PROJECT_ARG_HELP: &str =
    "With machine: that machine's project (name, id or path from koko_machines). Defaults to its checkout of this thread's repository.";

/// Add the `machine` argument (and `project` for tools about a checkout) to the tools a forwarded call
/// can reach. Without it they behave exactly as before.
pub fn offer_machine_args(tools: &mut [NativeToolDefinition]) {
    for tool in tools {
        if !classify(&tool.name).is_forwardable() || classify(&tool.name) == ToolClass::Machines {
            continue;
        }
        let Some(properties) = tool.input_schema.get_mut("properties").and_then(Value::as_object_mut) else { continue };
        let help = if super::federated::is_federated_read(&tool.name) {
            MACHINE_ALL_ARG_HELP
        } else if tool.name == "koko_preview_open" {
            PREVIEW_MACHINE_ARG_HELP
        } else {
            MACHINE_ARG_HELP
        };
        properties.entry(MACHINE_ARG).or_insert_with(|| json!({"type": ["string", "null"], "description": help}));
        if tool.name == "koko_thread_rename" || tool.name == "koko_thread_snooze" {
            // Locally the tool renames the caller's own thread and takes no
            // identifier; only a forwarded call names its thread (#416).
            properties.entry("thread_id").or_insert_with(|| {
                json!({"type": ["string", "null"], "format": "uuid", "description": "With machine only: the thread on that machine to rename. Leave it out to rename your own thread here."})
            });
        }
        if project_bound(&tool.name) {
            properties.entry(PROJECT_ARG).or_insert_with(|| json!({"type": ["string", "null"], "description": PROJECT_ARG_HELP}));
        }
    }
}

/// `koko_machines`.
pub fn machines_tool_definition() -> NativeToolDefinition {
    NativeToolDefinition {
        name: MACHINES_TOOL.into(),
        description: "List the machines of your network: name, id, OS, whether each is online, harnesses, projects with their repository identity, what each allows (tools, files, terminals, delegation…) and features. Read-only. It never shows addresses or keys. Use it before naming a machine in `machine`.".into(),
        input_schema: json!({"type": "object", "additionalProperties": false, "properties": {}, "required": []}),
    }
}

/// `koko_project_add_to_machine`.
pub fn add_to_machine_tool_definition() -> NativeToolDefinition {
    NativeToolDefinition {
        name: crate::orchestrator::provision::ADD_TOOL.into(),
        description: "Add this thread's project to another machine of the network that does not have it yet. The user is asked first in a card (folder on that machine, which env files to copy); Full access goes ahead with your `path`, or the proposed folder. The machine clones the repository with its own git login, or this machine sends it; env files travel encrypted. Returns at once with `queued`; delegate to that machine afterwards as usual (the work waits until the project is there). `koko_agent_delegate` with `machine` does this by itself when needed.".into(),
        input_schema: json!({
            "type": "object",
            "additionalProperties": false,
            "properties": {
                "machine": {"type": "string", "description": "The machine's name or id, from koko_machines."},
                "path": {"type": ["string", "null"], "description": "The folder on that machine, in its own form (`~/code/app`, `D:\\code\\app`). Leave it out to use the proposed folder. A folder Koko refuses (a system folder, home itself, one holding other files) fails with the reason."},
                "reason": {"type": ["string", "null"], "description": "One sentence for the card: why the project is needed there."},
                "request_key": {"type": ["string", "null"], "description": "Reuse to make a retry return the first request."}
            },
            "required": ["machine"]
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use PermissionMode::*;
    use koko_protocol::features;

    const MODES: [PermissionMode; 4] = [Supervised, AcceptEdits, Auto, FullAccess];

    #[test]
    fn the_narrowing_table_gives_run_or_ask_for_every_mode_and_class() {
        use Decision::*;
        use ToolClass::*;
        // (class, [supervised, accept-edits, auto, full-access])
        let table: [(ToolClass, [Decision; 4]); 7] = [
            (Read, [Run, Run, Run, Run]),
            (FileRead, [Run, Run, Run, Run]),
            (TerminalRead, [Run, Run, Run, Run]),
            (Operate, [Ask, Ask, Run, Run]),
            (NoteWrite, [Ask, Ask, Run, Run]),
            (TerminalRun, [Ask, Ask, Ask, Run]),
            (Computer, [Ask, Ask, Ask, Ask]),
        ];
        for (class, expected) in table {
            for (mode, expected) in MODES.into_iter().zip(expected) {
                assert_eq!(decide(mode, class), expected, "{class:?} at {mode:?}");
            }
        }
    }

    #[test]
    fn a_stricter_mode_never_runs_what_a_looser_one_asks_about() {
        let rank = |mode: PermissionMode| MODES.iter().position(|candidate| *candidate == mode).unwrap();
        for class in [ToolClass::Read, ToolClass::Operate, ToolClass::NoteWrite, ToolClass::TerminalRun, ToolClass::Computer] {
            for a in MODES {
                for b in MODES {
                    if rank(a) <= rank(b) && decide(a, class) == Decision::Run {
                        assert_eq!(decide(b, class), Decision::Run, "{class:?}: {a:?} runs, so {b:?} must");
                    }
                }
            }
        }
    }

    #[test]
    fn computer_tools_reach_only_online_machines_that_list_the_feature() {
        let target = |name: &str, online: bool, paused: bool, features: Option<&[&str]>| RemoteTarget {
            id: name.to_lowercase(),
            name: name.into(),
            online,
            paused,
            features: features.map(|list| list.iter().map(|feature| feature.to_string()).collect()),
            time_zone: None,
        };
        let ready = [features::TOOLS_FORWARD_V1, features::COMPUTER_USE_V1];
        let targets = [
            target("Studio Mac", true, false, Some(&ready)),
            target("Old Mac", true, false, Some(&[features::TOOLS_FORWARD_V1])),
            target("Asleep Mac", false, false, Some(&ready)),
            target("Paused Mac", true, true, Some(&ready)),
            target("Unheard", true, false, None),
            target("Linux Box", true, false, Some(&ready)),
        ];
        assert_eq!(ready_machines(&targets, features::COMPUTER_USE_V1, true), ["Studio Mac", "Linux Box"]);
        // A thread another machine started may not use a third machine.
        assert!(ready_machines(&targets, features::COMPUTER_USE_V1, false).is_empty());
        assert!(ready_machines(&[], features::COMPUTER_USE_V1, true).is_empty());
        assert!(ready_machines(&targets, features::BROWSER_USE_V1, true).is_empty(), "each set of tools has its own feature");
    }

    #[test]
    fn computer_use_is_held_to_the_per_app_rule_whatever_the_caller_holds() {
        for mode in MODES {
            assert_eq!(effective_mode(mode, ToolClass::Computer), Supervised);
            assert_eq!(effective_mode(mode, ToolClass::Read), mode);
            assert_eq!(effective_mode(mode, ToolClass::TerminalRun), mode);
        }
    }

    #[test]
    fn scopes_follow_the_class() {
        assert_eq!(ToolClass::Read.scopes(), &[Scope::MachineTools]);
        assert_eq!(ToolClass::FileRead.scopes(), &[Scope::MachineTools, Scope::MachineFiles]);
        assert_eq!(ToolClass::TerminalRead.scopes(), &[Scope::MachineTools, Scope::MachineTerminals]);
        assert_eq!(ToolClass::TerminalRun.scopes(), &[Scope::MachineTools, Scope::MachineTerminals]);
        assert_eq!(classify("koko_read_file"), ToolClass::FileRead);
        assert_eq!(classify("koko_run_in_terminal"), ToolClass::TerminalRun);
        assert_eq!(classify("koko_computer_act"), ToolClass::Computer);
        assert_eq!(classify("koko_browser_act"), ToolClass::Computer);
    }

    #[test]
    fn what_changes_projects_settings_or_the_network_is_never_forwarded() {
        for tool in [
            "koko_git",
            "koko_coordinator_propose_brief",
            "koko_request_secret",
            "koko_request_login",
            "koko_request_permission",
            "koko_request_pick",
            "koko_ask_user",
            "koko_html_publish",
            "koko_html_preview",
            "koko_task_claim",
            "koko_runtime_tasks",
            "koko_schedule_list",
            "koko_schedule_propose",
            "koko_schedule_pause",
            "koko_schedule_delete",
            "koko_pending_questions",
            "koko_answer_question",
            "koko_agent_capabilities",
            "projects.add",
            "settings.update",
            "network.remove",
        ] {
            assert_eq!(classify(tool), ToolClass::NotForwarded, "{tool}");
            assert!(!classify(tool).is_forwardable());
        }
        // Delegation travels by `peer.delegate`, never by a tool call.
        for tool in ["koko_agent_delegate", "koko_agent_status", "koko_agent_cancel", "koko_agent_wait"] {
            assert_eq!(classify(tool), ToolClass::Delegation);
            assert!(!classify(tool).is_forwardable());
        }
    }

    #[test]
    fn only_the_threads_a_send_interrupt_or_rename_names_are_checked_by_the_fence() {
        let id = uuid::Uuid::now_v7();
        assert_eq!(changes_thread("koko_thread_send", &json!({"thread_id": id.to_string(), "body": "x"})), Some(id));
        assert_eq!(changes_thread("koko_thread_interrupt", &json!({"thread_id": id.to_string()})), Some(id));
        assert_eq!(changes_thread("koko_thread_rename", &json!({"thread_id": id.to_string(), "title": "New"})), Some(id));
        assert_eq!(classify("koko_thread_rename"), ToolClass::Operate);
        assert_eq!(changes_thread("koko_thread_send", &json!({"thread_id": "not a uuid"})), None);
        assert_eq!(changes_thread("koko_thread_read", &json!({"thread_id": id.to_string()})), None);
        assert!(fenced(Supervised) && fenced(AcceptEdits) && fenced(Auto) && !fenced(FullAccess));
    }

    #[test]
    fn capabilities_default_on_except_opt_in_policies() {
        let view = capability_view(&BTreeMap::new());
        assert_eq!(view.get("tools"), Some(&true));
        assert_eq!(view.get("files"), Some(&true));
        assert_eq!(view.get("clipboard_auto"), Some(&false));
        assert_eq!(view.get("secrets"), Some(&false));
        assert_eq!(view.get("logins"), Some(&false));
        let view = capability_view(&BTreeMap::from([("files".to_string(), false)]));
        assert_eq!(view.get("files"), Some(&false));
        assert_eq!(view.get("tools"), Some(&true));
    }

    #[test]
    fn the_machine_argument_is_offered_only_to_tools_a_call_can_reach() {
        let schema =
            || json!({"type": "object", "additionalProperties": false, "properties": {"path": {"type": "string"}}, "required": []});
        let mut tools: Vec<NativeToolDefinition> =
            ["koko_read_file", "koko_threads_search", "koko_html_publish", "koko_agent_delegate", MACHINES_TOOL, "koko_thread_rename"]
                .into_iter()
                .map(|name| NativeToolDefinition { name: name.into(), description: String::new(), input_schema: schema() })
                .collect();
        offer_machine_args(&mut tools);
        let has = |tool: &NativeToolDefinition, arg: &str| tool.input_schema["properties"].get(arg).is_some();
        assert!(has(&tools[0], MACHINE_ARG) && has(&tools[0], PROJECT_ARG), "files are about a checkout");
        assert!(has(&tools[1], MACHINE_ARG) && !has(&tools[1], PROJECT_ARG));
        assert!(!has(&tools[2], MACHINE_ARG), "visuals are not forwarded");
        assert!(!has(&tools[3], MACHINE_ARG), "delegation has its own machine argument");
        assert!(!has(&tools[4], MACHINE_ARG), "listing machines is not about a machine");
        assert!(has(&tools[5], MACHINE_ARG) && has(&tools[5], "thread_id"), "a forwarded rename names its thread");
        assert!(!has(&tools[1], "thread_id"), "only the rename gains a thread_id with machine");
    }
}
