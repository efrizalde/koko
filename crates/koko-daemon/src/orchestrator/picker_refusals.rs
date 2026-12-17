//! Refusal memory for picker values (issue #337).
//!
//! When an agent definitively refuses a picker value — a model, an effort,
//! or a permission mode it will not accept for this configuration — the
//! daemon remembers it so every picker stops offering the value instead of
//! letting the user pick it again and wait for the same refusal. The
//! memory lives on the daemon, keyed per agent configuration
//! (`kind:instance`), so the desktop and mobile pickers on this machine
//! share it; clients re-read it through `picker.refusals` when a picker
//! opens and after a failed pick.
//!
//! Only definitive refusals are recorded: a typed problem whose kind is
//! `InvalidInput` (the agent says this value is not valid here) or
//! `UpdateNeeded` (the agent cannot take it until it is updated).
//! Uncertain outcomes — timeouts, crashes, a closed panel, an unknown
//! result, another command in progress — never reach this module as typed
//! refusals and are never recorded. Thinking and fast-mode toggles are
//! excluded: they are switches, not picker values, and no refusal path
//! records them.
//!
//! Entries age out after 30 days, and each carries a snapshot of the
//! capability it was refused under (agent version plus the relevant
//! catalog slice). When the reported capabilities change, or the refused
//! value is supported again, the entry is dropped on the next read; a
//! successful pick of the value clears it immediately.

use super::*;
use koko_protocol::rpc::{Problem, ProblemKind};
use serde::{Deserialize, Serialize};

/// A picker value was definitively refused. `problem::typed` reads it, so
/// the client words the headline from its subject ("effort", "mode", or
/// "model") instead of showing the raw daemon text.
#[derive(Debug)]
pub(crate) struct PickerRefused(pub(crate) Problem);

impl std::fmt::Display for PickerRefused {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.0.detail.as_deref().unwrap_or("that value isn't available"))
    }
}

impl std::error::Error for PickerRefused {}

/// The typed refusal for an effort the agent will not accept. `detail`
/// keeps the daemon's exact wording for the Details disclosure.
pub(super) fn effort_refused(detail: String) -> anyhow::Error {
    PickerRefused(
        Problem::new(ProblemKind::InvalidInput, detail)
            .with_subject("effort")
            .with_copy("That effort isn't available", "Pick an effort this agent lists for the model."),
    )
    .into()
}

/// The typed refusal for a permission mode the agent will not accept.
pub(super) fn mode_refused(detail: String) -> anyhow::Error {
    PickerRefused(
        Problem::new(ProblemKind::InvalidInput, detail)
            .with_subject("mode")
            .with_copy("That permission mode isn't available", "Pick a mode this agent supports."),
    )
    .into()
}

/// Whether a problem is a definitive refusal worth remembering. Everything
/// else — offline, signed out, internal, conflict, and the rest — describes
/// an attempt whose outcome is uncertain or fixable without the value
/// itself being wrong, so it must never poison the memory.
pub(super) fn is_definitive_refusal(problem: &Problem) -> bool {
    matches!(problem.kind, ProblemKind::InvalidInput | ProblemKind::UpdateNeeded)
}

const REFUSAL_TTL_DAYS: i64 = 30;
const REFUSAL_CAP: usize = 64;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum RefusedKind {
    Model,
    Effort,
    Mode,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
struct RefusedEntry {
    kind: RefusedKind,
    /// The refused value: a model id, an effort ("" = the model takes no
    /// effort), or a permission mode's wire name.
    value: String,
    /// The model an effort refusal belongs to, when one was selected.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    model: Option<String>,
    /// Transport scope for mode entries (Cursor's two transports accept
    /// different modes); empty matches every session.
    #[serde(default)]
    scope: String,
    /// Unix seconds when the refusal was recorded.
    at: i64,
    /// The capability the value was refused under; empty when unknown.
    #[serde(default)]
    snapshot: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct RefusalMemory {
    #[serde(default)]
    entries: Vec<RefusedEntry>,
}

fn memory_key(provider: &ProviderInstance) -> String {
    format!("picker_refused:{}:{}", provider.kind.as_str(), provider.instance)
}

/// The transport scope a mode refusal belongs to. Cursor's SDK transport
/// and its legacy ACP transport accept different modes, so a refusal on
/// one must not hide the mode on the other. New Cursor sessions run on
/// the SDK transport.
fn mode_scope(kind: ProviderKind, session_id: Option<&str>) -> &'static str {
    if kind != ProviderKind::Cursor {
        return "";
    }
    match session_id {
        Some(id) if !id.starts_with("cursor-sdk:") => "cursor-legacy",
        _ => "cursor-sdk",
    }
}

fn mode_wire(mode: PermissionMode) -> String {
    serde_json::to_value(mode).ok().and_then(|value| value.as_str().map(str::to_string)).unwrap_or_default()
}

fn mode_from_wire(value: &str) -> Option<PermissionMode> {
    serde_json::from_value(serde_json::Value::String(value.to_string())).ok()
}

/// The efforts validation would accept for `model` under this catalog:
/// the model's own list, else the agent-wide list.
fn effective_efforts<'a>(status: &'a ProviderStatus, model: Option<&str>) -> &'a [String] {
    let catalog_model = model.and_then(|selected| status.models.iter().find(|candidate| candidate.id == selected));
    match catalog_model {
        Some(catalog_model) if !catalog_model.efforts.is_empty() => catalog_model.efforts.as_slice(),
        _ => status.supported_efforts.as_slice(),
    }
}

fn effort_snapshot(status: &ProviderStatus, model: Option<&str>) -> String {
    format!("{}|{}", status.version.as_deref().unwrap_or_default(), effective_efforts(status, model).join(","))
}

fn mode_snapshot(status: &ProviderStatus) -> String {
    let modes = serde_json::to_string(&status.supported_permission_modes).unwrap_or_default();
    format!("{}|{}", status.version.as_deref().unwrap_or_default(), modes)
}

fn model_snapshot(status: &ProviderStatus) -> String {
    let models = status.models.iter().map(|model| model.id.as_str()).collect::<Vec<_>>().join(",");
    format!("{}|{}", status.version.as_deref().unwrap_or_default(), models)
}

fn entry_snapshot(entry: &RefusedEntry, status: &ProviderStatus) -> String {
    match entry.kind {
        RefusedKind::Model => model_snapshot(status),
        RefusedKind::Effort => effort_snapshot(status, entry.model.as_deref()),
        RefusedKind::Mode => mode_snapshot(status),
    }
}

/// Whether the agent now supports the refused value, so the entry has
/// served its purpose. Unknown stays refused: a model missing from the
/// catalog proves nothing either way.
fn now_supported(entry: &RefusedEntry, status: &ProviderStatus) -> bool {
    match entry.kind {
        RefusedKind::Model => status.models.iter().any(|model| model.id == entry.value),
        RefusedKind::Effort => {
            let efforts = effective_efforts(status, entry.model.as_deref());
            if entry.value.is_empty() {
                // Refused because the model took no effort; supported once
                // it lists some.
                !efforts.is_empty()
            } else {
                efforts.iter().any(|effort| effort == &entry.value)
            }
        }
        RefusedKind::Mode => mode_from_wire(&entry.value).is_some_and(|mode| status.supported_permission_modes.contains(&mode)),
    }
}

/// Drop entries that aged out, were refused under capabilities the agent
/// no longer reports, or name a value the agent supports again. Entries
/// recorded without a snapshot adopt the current one, so a later change
/// still clears them.
fn prune(entries: &mut Vec<RefusedEntry>, status: Option<&ProviderStatus>, now: i64) {
    entries.retain_mut(|entry| {
        if now - entry.at > REFUSAL_TTL_DAYS * 86_400 {
            return false;
        }
        if let Some(status) = status {
            let snapshot = entry_snapshot(entry, status);
            if entry.snapshot.is_empty() {
                entry.snapshot = snapshot;
            } else if entry.snapshot != snapshot {
                return false;
            }
            if now_supported(entry, status) {
                return false;
            }
        }
        true
    });
}

impl Orchestrator {
    fn refusal_memory(&self, provider: &ProviderInstance) -> RefusalMemory {
        self.inner
            .store
            .meta_get(&memory_key(provider))
            .ok()
            .flatten()
            .and_then(|text| serde_json::from_str(&text).ok())
            .unwrap_or_default()
    }

    fn save_refusal_memory(&self, provider: &ProviderInstance, memory: &RefusalMemory) {
        if let Ok(text) = serde_json::to_string(memory) {
            let _ = self.inner.store.meta_set(&memory_key(provider), &text);
        }
    }

    fn record_refusal(&self, provider: &ProviderInstance, entry: RefusedEntry) {
        let mut memory = self.refusal_memory(provider);
        memory.entries.retain(|existing| {
            !(existing.kind == entry.kind
                && existing.value == entry.value
                && existing.model == entry.model
                && existing.scope == entry.scope)
        });
        memory.entries.push(entry);
        if memory.entries.len() > REFUSAL_CAP {
            let excess = memory.entries.len() - REFUSAL_CAP;
            memory.entries.drain(..excess);
        }
        self.save_refusal_memory(provider, &memory);
    }

    fn clear_refusal(&self, provider: &ProviderInstance, kind: RefusedKind, value: &str, model: Option<&str>, scope: &str) {
        let mut memory = self.refusal_memory(provider);
        let before = memory.entries.len();
        memory.entries.retain(|entry| {
            let same = entry.kind == kind && entry.model.as_deref() == model && entry.scope == scope;
            // A successful effort also clears the "this model takes no
            // effort" entry for that model.
            let no_efforts = kind == RefusedKind::Effort && entry.value.is_empty();
            !(same && (entry.value == value || no_efforts))
        });
        if memory.entries.len() != before {
            self.save_refusal_memory(provider, &memory);
        }
    }

    /// Remember an effort the catalog validation definitively refused.
    /// `effort: None` means the model takes no effort at all.
    pub(super) fn record_effort_refusal(
        &self,
        provider: &ProviderInstance,
        model: Option<&str>,
        effort: Option<&str>,
        status: &ProviderStatus,
    ) {
        self.record_refusal(
            provider,
            RefusedEntry {
                kind: RefusedKind::Effort,
                value: effort.unwrap_or_default().to_string(),
                model: model.map(str::to_string),
                scope: String::new(),
                at: Utc::now().timestamp(),
                snapshot: effort_snapshot(status, model),
            },
        );
    }

    /// A pick the agent accepted: forget any refusal it contradicts.
    pub(super) fn clear_effort_refusal(&self, provider: &ProviderInstance, model: Option<&str>, effort: Option<&str>) {
        if let Some(effort) = effort.filter(|effort| !effort.trim().is_empty()) {
            self.clear_refusal(provider, RefusedKind::Effort, effort, model, "");
        }
    }

    pub(super) fn clear_model_refusal(&self, provider: &ProviderInstance, model: Option<&str>) {
        if let Some(model) = model.filter(|model| !model.trim().is_empty()) {
            self.clear_refusal(provider, RefusedKind::Model, model, None, "");
        }
    }

    /// Validate a permission mode, remembering definitive refusals and
    /// forgetting the entry when the mode is accepted.
    pub(super) fn validate_mode(&self, provider: &ProviderInstance, session_id: Option<&str>, mode: PermissionMode) -> Result<()> {
        let result = accounts::validate_driver_permission(&self.inner.drivers, provider.kind, session_id, mode);
        self.remember_mode_outcome(provider, session_id, mode, &result);
        result
    }

    /// `validate_permission` for account switches and rotations, with the
    /// same refusal memory.
    pub(super) fn validate_permission_recorded(&self, stored: &Thread, receiving: &Thread, mode: PermissionMode) -> Result<()> {
        // A thread's folders bind every later mode and harness: none may loosen a read-only folder (#997).
        if let Some(refusal) = super::thread_roots::launch_refusal(receiving.provider.kind, mode, &stored.roots) {
            return Err(anyhow::anyhow!(refusal));
        }
        let result = accounts::validate_permission(&self.inner.drivers, stored, receiving, mode);
        self.remember_mode_outcome(&receiving.provider, receiving.provider_session_id.as_deref(), mode, &result);
        result
    }

    fn remember_mode_outcome(&self, provider: &ProviderInstance, session_id: Option<&str>, mode: PermissionMode, result: &Result<()>) {
        let scope = mode_scope(provider.kind, session_id);
        match result {
            Ok(()) => self.clear_refusal(provider, RefusedKind::Mode, &mode_wire(mode), None, scope),
            Err(error) => {
                if is_definitive_refusal(&crate::problem::problem_from(error)) {
                    self.record_refusal(
                        provider,
                        RefusedEntry {
                            kind: RefusedKind::Mode,
                            value: mode_wire(mode),
                            model: None,
                            scope: scope.to_string(),
                            at: Utc::now().timestamp(),
                            snapshot: String::new(),
                        },
                    );
                }
            }
        }
    }

    /// The refusal memory for one configuration, pruned against the
    /// agent's last known capabilities. Pickers call this when they open.
    pub fn picker_refusals(&self, params: methods::PickerRefusalsParams) -> Result<methods::PickerRefusals> {
        let status = params
            .project_id
            .and_then(|project_id| self.inner.provider_catalogs.last_known(&project_id.to_string()))
            .and_then(|(statuses, _)| statuses.into_iter().find(|status| status.kind == params.provider.kind));
        let mut memory = self.refusal_memory(&params.provider);
        let before = memory.entries.clone();
        prune(&mut memory.entries, status.as_ref(), Utc::now().timestamp());
        if memory.entries != before {
            self.save_refusal_memory(&params.provider, &memory);
        }
        let scope = mode_scope(params.provider.kind, params.session_id.as_deref());
        let mut refusals = methods::PickerRefusals::default();
        for entry in &memory.entries {
            match entry.kind {
                RefusedKind::Model => refusals.models.push(entry.value.clone()),
                RefusedKind::Effort => refusals.efforts.push(methods::RefusedEffort {
                    model: entry.model.clone(),
                    effort: (!entry.value.is_empty()).then(|| entry.value.clone()),
                }),
                RefusedKind::Mode => {
                    if (entry.scope.is_empty() || entry.scope == scope)
                        && let Some(mode) = mode_from_wire(&entry.value)
                    {
                        refusals.modes.push(mode);
                    }
                }
            }
        }
        Ok(refusals)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_status(models: Vec<ProviderModel>, modes: Vec<PermissionMode>) -> ProviderStatus {
        ProviderStatus {
            kind: ProviderKind::Opencode,
            display_name: "OpenCode".into(),
            available: true,
            binary_path: None,
            version: Some("1.0".into()),
            unavailable_reason: None,
            supported_permission_modes: modes,
            supports_fork: true,
            supports_model_switch: true,
            supports_effort_switch: true,
            supported_efforts: vec![],
            models,
            instances: vec!["default".into()],
        }
    }

    fn model(id: &str, efforts: &[&str]) -> ProviderModel {
        ProviderModel {
            id: id.into(),
            display_name: id.into(),
            resolved_id: None,
            description: None,
            provider: None,
            efforts: efforts.iter().map(|effort| effort.to_string()).collect(),
            efforts_reported: false,
            default_effort: None,
            is_default: false,
            parameters: Vec::new(),
            variants: Vec::new(),
            image_input: None,
            audio_input: None,
        }
    }

    fn entry(kind: RefusedKind, value: &str, model: Option<&str>, at: i64, snapshot: &str) -> RefusedEntry {
        RefusedEntry { kind, value: value.into(), model: model.map(str::to_string), scope: String::new(), at, snapshot: snapshot.into() }
    }

    #[test]
    fn only_definitive_kinds_are_recorded() {
        for kind in [
            ProblemKind::ToolMissing,
            ProblemKind::SignedOut,
            ProblemKind::Permission,
            ProblemKind::Offline,
            ProblemKind::Conflict,
            ProblemKind::NotFound,
            ProblemKind::Internal,
        ] {
            assert!(!is_definitive_refusal(&Problem::new(kind, "uncertain")), "{kind:?} must not be remembered");
        }
        assert!(is_definitive_refusal(&Problem::new(ProblemKind::InvalidInput, "refused")));
        assert!(is_definitive_refusal(&Problem::new(ProblemKind::UpdateNeeded, "refused until updated")));
    }

    #[test]
    fn a_refusal_ages_out() {
        let now = 100 * 86_400;
        let mut entries = vec![entry(RefusedKind::Effort, "xhigh", Some("p/m"), now - 31 * 86_400, "")];
        prune(&mut entries, None, now);
        assert!(entries.is_empty(), "a month-old refusal is forgotten");
        let mut entries = vec![entry(RefusedKind::Effort, "xhigh", Some("p/m"), now - 29 * 86_400, "")];
        prune(&mut entries, None, now);
        assert_eq!(entries.len(), 1, "a recent refusal stays");
    }

    #[test]
    fn a_capability_change_clears_the_refusal() {
        let before = make_status(vec![model("p/m", &["low", "high"])], PermissionMode::ALL.to_vec());
        let snapshot = effort_snapshot(&before, Some("p/m"));
        let mut entries = vec![entry(RefusedKind::Effort, "xhigh", Some("p/m"), 0, &snapshot)];
        prune(&mut entries, Some(&before), 100);
        assert_eq!(entries.len(), 1, "unchanged capabilities keep the refusal");
        let mut updated = before.clone();
        updated.version = Some("2.0".into());
        prune(&mut entries, Some(&updated), 100);
        assert!(entries.is_empty(), "a new agent version re-offers the value");
    }

    #[test]
    fn a_mode_the_agent_now_supports_clears() {
        let status = make_status(vec![], vec![PermissionMode::Supervised, PermissionMode::Auto]);
        let mut entries = vec![entry(RefusedKind::Mode, &mode_wire(PermissionMode::Auto), None, 0, "")];
        prune(&mut entries, Some(&status), 100);
        assert!(entries.is_empty(), "a supported mode is offered again");
    }

    #[test]
    fn a_no_efforts_refusal_clears_when_the_model_lists_efforts() {
        let status = make_status(vec![model("p/m", &["low"])], PermissionMode::ALL.to_vec());
        let mut entries = vec![entry(RefusedKind::Effort, "", Some("p/m"), 0, "")];
        prune(&mut entries, Some(&status), 100);
        assert!(entries.is_empty(), "the model takes efforts now");
        let bare = make_status(vec![model("p/m", &[])], PermissionMode::ALL.to_vec());
        let mut entries = vec![entry(RefusedKind::Effort, "", Some("p/m"), 0, "")];
        prune(&mut entries, Some(&bare), 100);
        assert_eq!(entries.len(), 1, "still no efforts: the refusal stands");
    }

    #[test]
    fn cursor_mode_scopes_split_by_transport() {
        assert_eq!(mode_scope(ProviderKind::Cursor, None), "cursor-sdk");
        assert_eq!(mode_scope(ProviderKind::Cursor, Some("cursor-sdk:abc")), "cursor-sdk");
        assert_eq!(mode_scope(ProviderKind::Cursor, Some("legacy-abc")), "cursor-legacy");
        assert_eq!(mode_scope(ProviderKind::Pi, Some("anything")), "");
    }

    #[test]
    fn typed_refusals_carry_subjects() {
        let problem = crate::problem::problem_from(&effort_refused("Unknown effort 'xhigh'.".into()));
        assert_eq!((problem.kind, problem.subject.as_deref()), (ProblemKind::InvalidInput, Some("effort")));
        assert!(problem.detail.as_deref().is_some_and(|detail| detail.contains("xhigh")), "the exact wording stays in Details");
        let problem = crate::problem::problem_from(&mode_refused("Pi does not support Auto.".into()));
        assert_eq!((problem.kind, problem.subject.as_deref()), (ProblemKind::InvalidInput, Some("mode")));
    }
}
