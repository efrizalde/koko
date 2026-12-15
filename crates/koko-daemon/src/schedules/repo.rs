//! Shared schedules (#300): the repository file `.koko/schedules.json` and what it means.
//!
//! The file is JSON, one entry per schedule under a key that names it across checkouts:
//!
//! ```json
//! {
//!   "schedules": {
//!     "nightly-checks": {
//!       "name": "Nightly checks",
//!       "prompt": "Run the test suite and open an issue for each new failure.",
//!       "provider": "claude-code",
//!       "timing": { "kind": "daily", "time": "02:00" },
//!       "time_zone": "UTC"
//!     }
//!   }
//! }
//! ```
//!
//! Only what makes sense on every collaborator's computer can be set: a harness (never an account, nor an ACP agent,
//! which belong to one machine), "this computer" or "any machine" (never a named machine), and a recurring timing.
//! Unknown fields are refused, so a misspelled setting is an error rather than silently ignored. An entry's content hash
//! is taken over the entry as parsed, so reformatting the file keeps an approval and any change to what runs revokes it.
//!
//! This module only reads, checks and writes the file; `orchestrator/schedules_repo.rs` keeps the schedules in step.

use std::collections::BTreeMap;
use std::io::Read;
use std::path::{Path, PathBuf};

use koko_protocol::{
    PermissionMode, ProjectId, ProviderInstance, ProviderKind, REPO_SCHEDULES_FILE, Schedule, ScheduleDelivery, ScheduleDraft,
    ScheduleMachine, ScheduleMissed, ScheduleThreadPolicy, ScheduleTiming,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

/// The largest file read. A schedule file is a few kilobytes; anything far bigger is not one.
pub const FILE_MAX_BYTES: u64 = 256 * 1024;
/// The most schedules one file may carry.
pub const ENTRIES_MAX: usize = 32;
const KEY_MAX_CHARS: usize = 64;
const PROMPT_MAX_BYTES: usize = 64 * 1024;
const FIELD_MAX_CHARS: usize = 200;

/// The file as written.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RepoFile {
    /// Each schedule under its key. Ordered, so a written file is stable.
    #[serde(default)]
    pub schedules: BTreeMap<String, serde_json::Value>,
}

/// Where a run starts, as the file says it. A named machine is personal, so it can't be shared.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RunsOn {
    #[default]
    ThisComputer,
    AnyMachine,
}

/// One schedule in the file.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RepoEntry {
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub name: String,
    /// Empty only for a script-only entry (`script` set).
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub prompt: String,
    /// Pre-run check command (#298); part of the approved content hash like everything else here.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pre_run_check: Option<String>,
    /// Script-only command (#298), run instead of a prompt.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub script: Option<String>,
    pub provider: ProviderKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub permission_mode: Option<PermissionMode>,
    #[serde(default, skip_serializing_if = "is_default")]
    pub runs_on: RunsOn,
    pub timing: ScheduleTiming,
    /// IANA name. Empty: each machine's own zone.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub time_zone: String,
    #[serde(default, skip_serializing_if = "is_default")]
    pub thread_policy: ScheduleThreadPolicy,
    /// Steer into the kept thread's running turn when safe (#531); absent queues, as before.
    #[serde(default, skip_serializing_if = "is_default")]
    pub delivery: ScheduleDelivery,
    #[serde(default, skip_serializing_if = "is_default")]
    pub missed: ScheduleMissed,
}

fn is_default<T: Default + PartialEq>(value: &T) -> bool {
    *value == T::default()
}

/// One entry as read: its settings and hash, or why it can't be used.
#[derive(Debug, Clone, PartialEq)]
pub enum ReadEntry {
    Valid { entry: Box<RepoEntry>, hash: String },
    Invalid(String),
}

/// What reading a project's file found.
#[derive(Debug, Clone, PartialEq)]
pub enum ReadFile {
    /// There is no file: every shared schedule of the project retires.
    Missing,
    /// The file can't be read as a whole: its schedules are held, not retired.
    Unreadable(String),
    Read(BTreeMap<String, ReadEntry>),
}

pub fn file_path(project_root: &Path) -> PathBuf {
    project_root.join(REPO_SCHEDULES_FILE)
}

/// Read and check a project's file. Never follows a symbolic link: the file must be in the checkout itself.
pub fn read(project_root: &Path) -> ReadFile {
    let path = file_path(project_root);
    match read_bytes(&path) {
        Ok(None) => ReadFile::Missing,
        Ok(Some(bytes)) => parse(&bytes),
        Err(message) => ReadFile::Unreadable(message),
    }
}

fn read_bytes(path: &Path) -> Result<Option<Vec<u8>>, String> {
    // `.koko` itself must be a real folder too.
    if let Some(parent) = path.parent() {
        match std::fs::symlink_metadata(parent) {
            Ok(meta) if meta.file_type().is_symlink() => {
                return Err(format!("{REPO_SCHEDULES_FILE} is behind a symbolic link, which Koko doesn’t follow."));
            }
            Ok(_) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(format!("Koko couldn’t read {REPO_SCHEDULES_FILE}: {error}.")),
        }
    }
    let meta = match std::fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(format!("Koko couldn’t read {REPO_SCHEDULES_FILE}: {error}.")),
    };
    if meta.file_type().is_symlink() {
        return Err(format!("{REPO_SCHEDULES_FILE} is a symbolic link, which Koko doesn’t follow."));
    }
    if !meta.is_file() {
        return Err(format!("{REPO_SCHEDULES_FILE} isn’t a file."));
    }
    if meta.len() > FILE_MAX_BYTES {
        return Err(format!("{REPO_SCHEDULES_FILE} is larger than {} KB.", FILE_MAX_BYTES / 1024));
    }
    let mut bytes = Vec::new();
    std::fs::File::open(path)
        .and_then(|file| file.take(FILE_MAX_BYTES + 1).read_to_end(&mut bytes))
        .map_err(|error| format!("Koko couldn’t read {REPO_SCHEDULES_FILE}: {error}."))?;
    if bytes.len() as u64 > FILE_MAX_BYTES {
        return Err(format!("{REPO_SCHEDULES_FILE} is larger than {} KB.", FILE_MAX_BYTES / 1024));
    }
    Ok(Some(bytes))
}

pub fn parse(bytes: &[u8]) -> ReadFile {
    let file: RepoFile = match serde_json::from_slice(bytes) {
        Ok(file) => file,
        Err(error) => return ReadFile::Unreadable(format!("{REPO_SCHEDULES_FILE} isn’t valid: {error}.")),
    };
    if file.schedules.len() > ENTRIES_MAX {
        return ReadFile::Unreadable(format!("{REPO_SCHEDULES_FILE} has more than {ENTRIES_MAX} schedules."));
    }
    let entries = file
        .schedules
        .into_iter()
        .map(|(key, value)| {
            let read = match check_key(&key) {
                Err(message) => ReadEntry::Invalid(message),
                Ok(()) => match serde_json::from_value::<RepoEntry>(value) {
                    Err(error) => ReadEntry::Invalid(format!("“{key}” isn’t valid: {error}.")),
                    Ok(entry) => match check_entry(entry) {
                        Ok(entry) => {
                            let hash = content_hash(&key, &entry);
                            ReadEntry::Valid { entry: Box::new(entry), hash }
                        }
                        Err(message) => ReadEntry::Invalid(format!("“{key}”: {message}")),
                    },
                },
            };
            (key, read)
        })
        .collect();
    ReadFile::Read(entries)
}

fn check_key(key: &str) -> Result<(), String> {
    let ok = !key.is_empty()
        && key.chars().count() <= KEY_MAX_CHARS
        && key.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-' || c == '_');
    if ok { Ok(()) } else { Err(format!("“{key}” isn’t a valid key: use up to {KEY_MAX_CHARS} lowercase letters, digits, - and _.")) }
}

/// Trim what a person typed and refuse what can't be shared. The rest (the timing, the time zone, the project) is checked as
/// any schedule's is, when it becomes one.
fn check_entry(mut entry: RepoEntry) -> Result<RepoEntry, String> {
    entry.name = entry.name.trim().to_string();
    entry.prompt = entry.prompt.trim().to_string();
    for command in [&mut entry.pre_run_check, &mut entry.script] {
        *command = command.take().map(|text| text.trim().to_string()).filter(|text| !text.is_empty());
        if command.as_ref().is_some_and(|text| text.len() > 16 * 1024) {
            return Err("a command is too long. Keep it under 16 KB.".into());
        }
    }
    entry.time_zone = entry.time_zone.trim().to_string();
    entry.model = entry.model.map(|model| model.trim().to_string()).filter(|model| !model.is_empty());
    entry.effort = entry.effort.map(|effort| effort.trim().to_string()).filter(|effort| !effort.is_empty());
    if entry.prompt.is_empty() && entry.script.is_none() {
        return Err("write the prompt the agent should run, or a script to run instead.".into());
    }
    if entry.prompt.len() > PROMPT_MAX_BYTES {
        return Err("the prompt is too long. Keep it under 64 KB.".into());
    }
    for field in [Some(&entry.name), entry.model.as_ref(), entry.effort.as_ref(), Some(&entry.time_zone)].into_iter().flatten() {
        if field.chars().count() > FIELD_MAX_CHARS {
            return Err(format!("a setting is longer than {FIELD_MAX_CHARS} characters."));
        }
    }
    if entry.provider == ProviderKind::Acp {
        return Err("ACP agents belong to one computer, so a shared schedule can’t use one. Choose a harness.".into());
    }
    if matches!(entry.timing, ScheduleTiming::Once { .. }) {
        return Err("a shared schedule repeats. Use daily, weekly, every_hours, after_finish or cron.".into());
    }
    Ok(entry)
}

/// SHA-256 over the key and the entry as parsed, in hex. Field order is the struct's, so it is the same on every machine.
pub fn content_hash(key: &str, entry: &RepoEntry) -> String {
    let mut hasher = Sha256::new();
    hasher.update(b"koko.schedules.v1\0");
    hasher.update(key.as_bytes());
    hasher.update(b"\0");
    hasher.update(serde_json::to_vec(entry).expect("an entry always serializes"));
    hasher.finalize().iter().map(|byte| format!("{byte:02x}")).collect()
}

/// The schedule settings an entry stands for, in `project_id`. A shared schedule is held until approved, so `enabled` is
/// left to the caller.
pub fn draft(key: &str, entry: &RepoEntry, project_id: ProjectId) -> ScheduleDraft {
    ScheduleDraft {
        name: if entry.name.is_empty() { key.to_string() } else { entry.name.clone() },
        prompt: entry.prompt.clone(),
        pre_run_check: entry.pre_run_check.clone(),
        script: entry.script.clone(),
        project_id,
        provider: ProviderInstance::default_for(entry.provider),
        model: entry.model.clone(),
        effort: entry.effort.clone(),
        permission_mode: entry.permission_mode,
        machine: match entry.runs_on {
            RunsOn::ThisComputer => ScheduleMachine::Home,
            RunsOn::AnyMachine => ScheduleMachine::Any,
        },
        timing: entry.timing.clone(),
        time_zone: entry.time_zone.clone(),
        thread_policy: entry.thread_policy,
        delivery: entry.delivery,
        missed: entry.missed,
        enabled: false,
    }
}

/// The entry a schedule made on this machine becomes when it is shared, or why it can't be.
pub fn entry_for(schedule: &Schedule) -> Result<RepoEntry, String> {
    let runs_on = match &schedule.machine {
        ScheduleMachine::Home => RunsOn::ThisComputer,
        ScheduleMachine::Any => RunsOn::AnyMachine,
        ScheduleMachine::Fixed { .. } => {
            return Err("A schedule that runs on a named computer can’t be shared: that computer is yours alone. Set Runs on to This computer or Any machine first.".into());
        }
    };
    if schedule.provider.instance != ProviderInstance::default_for(schedule.provider.kind).instance {
        return Err("This schedule uses one of your accounts, which a shared schedule can’t name. Switch it to the harness’s default account first.".into());
    }
    let entry = RepoEntry {
        name: schedule.name.clone(),
        prompt: schedule.prompt.clone(),
        pre_run_check: schedule.pre_run_check.clone(),
        script: schedule.script.clone(),
        provider: schedule.provider.kind,
        model: schedule.model.clone(),
        effort: schedule.effort.clone(),
        permission_mode: schedule.permission_mode,
        runs_on,
        timing: schedule.timing.clone(),
        time_zone: schedule.time_zone.clone(),
        thread_policy: schedule.thread_policy,
        delivery: schedule.delivery,
        missed: schedule.missed,
    };
    check_entry(entry).map_err(|message| {
        let mut chars = message.chars();
        chars.next().map(|first| first.to_uppercase().collect::<String>() + chars.as_str()).unwrap_or_default()
    })
}

/// A key for `name` that `taken` doesn't have yet.
pub fn key_for(name: &str, taken: &dyn Fn(&str) -> bool) -> String {
    let mut base = String::new();
    for c in name.chars().flat_map(char::to_lowercase) {
        if c.is_ascii_alphanumeric() {
            base.push(c);
        } else if !base.ends_with('-') && !base.is_empty() {
            base.push('-');
        }
    }
    let mut base: String = base.trim_end_matches('-').chars().take(KEY_MAX_CHARS - 4).collect();
    if base.is_empty() {
        base = "schedule".into();
    }
    if !taken(&base) {
        return base;
    }
    (2..).map(|n| format!("{base}-{n}")).find(|key| !taken(key)).expect("some key is free")
}

/// Add `entry` under `key` to the project's file and write it, keeping every other entry as written. Refuses a file that
/// can't be read, a key that is taken, and a link in the way.
pub fn write_entry(project_root: &Path, key: &str, entry: &RepoEntry) -> Result<(), String> {
    check_key(key)?;
    let path = file_path(project_root);
    let mut file = match read_bytes(&path)? {
        None => RepoFile::default(),
        Some(bytes) => serde_json::from_slice::<RepoFile>(&bytes)
            .map_err(|error| format!("{REPO_SCHEDULES_FILE} isn’t valid ({error}). Fix it, then share the schedule again."))?,
    };
    if file.schedules.contains_key(key) {
        return Err(format!("{REPO_SCHEDULES_FILE} already has a schedule called “{key}”. Choose another key."));
    }
    if file.schedules.len() >= ENTRIES_MAX {
        return Err(format!("{REPO_SCHEDULES_FILE} already has {ENTRIES_MAX} schedules."));
    }
    file.schedules.insert(key.to_string(), serde_json::to_value(entry).map_err(|error| error.to_string())?);
    let mut text = serde_json::to_string_pretty(&file).map_err(|error| error.to_string())?;
    text.push('\n');
    let dir = path.parent().expect("the file is in a folder");
    std::fs::create_dir_all(dir).map_err(|error| format!("Koko couldn’t create {}: {error}.", dir.display()))?;
    let temp = dir.join(format!(".schedules.json.{}.tmp", uuid::Uuid::now_v7()));
    std::fs::write(&temp, text).map_err(|error| format!("Koko couldn’t write {REPO_SCHEDULES_FILE}: {error}."))?;
    std::fs::rename(&temp, &path).map_err(|error| {
        let _ = std::fs::remove_file(&temp);
        format!("Koko couldn’t write {REPO_SCHEDULES_FILE}: {error}.")
    })
}

#[cfg(test)]
#[path = "repo_tests.rs"]
mod tests;
