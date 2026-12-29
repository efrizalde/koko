//! Read-only reader for Antigravity (`agy`) native `/swarm` state on disk.
//!
//! Layout under `<agy_home>/.gemini/antigravity-cli/brain/<coordinator>/.system_generated/swarm/`:
//! - `members.json` (roster, roles, wake mode, read cursors, killed flag)
//! - `board.jsonl` (append-only feed of messages and channel controls)
//! - `plan.json` (coordinator goal, tasks, and workstream threads)
//! - `swarm.json` (optional anchor with `created_at` and `swarm_id`)
//! - `view.json` (optional narrator overview; `view.html` is never returned or executed)
//!
//! Member status and live activity come from each member's compact
//! `transcript.jsonl` tail and `.system_generated/messages/undelivered/` notices,
//! matching Antigravity's `swarm_board` sidecar rules. Nothing here ever writes
//! to `.gemini/antigravity-cli/`.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use koko_protocol::{
    ProviderKind, SwarmAttentionItem, SwarmAttentionKind, SwarmChannel, SwarmFailureKind, SwarmGoal, SwarmMember, SwarmMemberFailure,
    SwarmMemberStatus, SwarmMessage, SwarmOverview, SwarmOverviewItem, SwarmOverviewWorkstream, SwarmPlan, SwarmPlanThread,
    ThreadSwarmSnapshot, ThreadsSwarmGetResult,
};
use serde_json::Value;

const STORE_REL: &str = ".gemini/antigravity-cli/brain";
const SWARM_REL: &str = ".system_generated/swarm";
const MAX_MEMBERS_BYTES: u64 = 512 * 1024;
const MAX_SWARM_META_BYTES: u64 = 16 * 1024;
const MAX_PLAN_BYTES: u64 = 64 * 1024;
const MAX_VIEW_BYTES: u64 = 64 * 1024;
const MAX_BOARD_BYTES: u64 = 4 * 1024 * 1024;
const MAX_UNDELIVERED_BYTES: u64 = 512 * 1024;
const TRANSCRIPT_TAIL_BYTES: u64 = 512 * 1024;
const MAX_SCAN_DIRS: usize = 512;
const STEP_ERROR_SETTLE_MS: u64 = 60_000;
const STUCK_MS: u64 = 10 * 60 * 1000;
const MAIN_CHANNEL: &str = "main";
const ALL_CHANNELS: &str = "*";

/// Minimal worker state consumed by `subagents.rs` to mirror swarm members as child threads.
#[derive(Debug, Clone)]
pub(super) struct SwarmWorkerSnapshot {
    pub(super) name: String,
    pub(super) role: String,
    pub(super) conversation_id: String,
    pub(super) model: Option<String>,
    pub(super) status: SwarmMemberStatus,
    pub(super) activity: Option<String>,
    pub(super) last_tool: Option<String>,
    pub(super) failure: Option<SwarmMemberFailure>,
    pub(super) brief: Option<String>,
    pub(super) latest_post: Option<String>,
}

/// Fast existence check for whether `conv_id` owns or belongs to a local swarm roster.
pub(super) fn has_swarm(home: &Path, conv_id: &str) -> bool {
    valid_id(conv_id) && brain_dir(home).join(conv_id).join(SWARM_REL).join("members.json").is_file()
}

/// Resolve the swarm directory and coordinator conversation id for either a coordinator or worker.
pub(super) fn resolve_swarm_dir(home: &Path, conv_id: &str) -> Option<(PathBuf, String)> {
    if !valid_id(conv_id) {
        return None;
    }
    let brain = brain_dir(home);
    let direct = brain.join(conv_id).join(SWARM_REL);
    if direct.join("members.json").is_file() {
        return Some((direct, conv_id.to_owned()));
    }
    let entries = fs::read_dir(&brain).ok()?;
    let mut scanned = 0usize;
    for entry in entries.flatten() {
        scanned += 1;
        if scanned > MAX_SCAN_DIRS {
            break;
        }
        let name = entry.file_name();
        let Some(candidate) = name.to_str() else { continue };
        if !valid_id(candidate) || candidate == conv_id {
            continue;
        }
        let dir = entry.path().join(SWARM_REL);
        let members_path = dir.join("members.json");
        if !members_path.is_file() {
            continue;
        }
        let Some(raw) = read_bounded(&members_path, MAX_MEMBERS_BYTES) else { continue };
        let Ok(roster) = serde_json::from_str::<Value>(&raw) else { continue };
        let found = roster
            .get("members")
            .and_then(Value::as_object)
            .is_some_and(|members| members.values().any(|member| member.get("conversation_id").and_then(Value::as_str) == Some(conv_id)));
        if found {
            return Some((dir, candidate.to_owned()));
        }
    }
    None
}

/// Read a full read-only snapshot for `conv_id`, returning `unchanged: true` when `if_none_match` matches.
pub fn read_snapshot(home: &Path, conv_id: &str, if_none_match: Option<&str>) -> ThreadsSwarmGetResult {
    let Some((dir, swarm_id)) = resolve_swarm_dir(home, conv_id) else {
        return ThreadsSwarmGetResult::default();
    };
    let members_path = dir.join("members.json");
    let board_path = dir.join("board.jsonl");
    let plan_path = dir.join("plan.json");
    let meta_path = dir.join("swarm.json");
    let view_path = dir.join("view.json");

    let members_meta = file_sig(&members_path);
    if members_meta.is_none() {
        return ThreadsSwarmGetResult::default();
    }
    let Some(members_raw) = read_bounded(&members_path, MAX_MEMBERS_BYTES) else {
        return ThreadsSwarmGetResult::default();
    };
    let Ok(roster_val) = serde_json::from_str::<Value>(&members_raw) else {
        return ThreadsSwarmGetResult::default();
    };
    let roster_obj = roster_val.get("members").and_then(Value::as_object);
    let mut member_entries: Vec<(String, &Value)> =
        roster_obj.into_iter().flatten().filter(|(_, value)| value.is_object()).map(|(name, value)| (name.clone(), value)).collect();
    member_entries.sort_by(|a, b| a.0.cmp(&b.0));

    let narrator_conv = pick_narrator(&member_entries).and_then(|(_, m)| clean_str(m.get("conversation_id")));
    let alt_view_path = narrator_conv.as_deref().filter(|id| valid_id(id)).map(|id| brain_dir(home).join(id).join("swarm_view/view.json"));
    let active_view_path = if view_path.is_file() { Some(view_path) } else { alt_view_path.filter(|p| p.is_file()) };

    let now_ms = now_epoch_ms();
    let mut transcripts: HashMap<String, TranscriptSummary> = HashMap::with_capacity(member_entries.len());
    let mut etag_parts = vec![
        format!("id:{swarm_id}"),
        format!("m:{}", fmt_sig(members_meta)),
        format!("b:{}", fmt_sig(file_sig(&board_path))),
        format!("p:{}", fmt_sig(file_sig(&plan_path))),
        format!("s:{}", fmt_sig(file_sig(&meta_path))),
        format!("v:{}", fmt_sig(active_view_path.as_deref().and_then(file_sig))),
    ];

    for (name, raw) in &member_entries {
        let member_conv = clean_str(raw.get("conversation_id")).unwrap_or_default();
        let tr =
            if valid_id(&member_conv) { summarize_member_transcript(home, &member_conv, now_ms) } else { TranscriptSummary::default() };
        let failure_key = tr.failure.as_ref().map(|f| format!("{:?}", f.kind)).unwrap_or_default();
        let stuck = is_member_stuck(raw, name, &tr, now_ms);
        let sig = if valid_id(&member_conv) { fmt_sig(file_sig(&member_transcript_path(home, &member_conv))) } else { "-".into() };
        etag_parts.push(format!("t:{name}:{sig}:{failure_key}:{stuck}:{}", tr.bg_key));
        transcripts.insert(name.clone(), tr);
    }

    let etag = fnv1a_hex(&etag_parts.join("|"));
    if if_none_match == Some(etag.as_str()) {
        return ThreadsSwarmGetResult { swarm: None, unchanged: true, etag: Some(etag) };
    }

    let title = clean_str(roster_val.get("title")).unwrap_or_else(|| "Swarm".into());
    let created_at = read_bounded(&meta_path, MAX_SWARM_META_BYTES)
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .and_then(|v| clean_str(v.get("created_at")));
    let plan = read_bounded(&plan_path, MAX_PLAN_BYTES).and_then(|s| serde_json::from_str::<Value>(&s).ok()).and_then(parse_plan);
    let view_val =
        active_view_path.as_deref().and_then(|p| read_bounded(p, MAX_VIEW_BYTES)).and_then(|s| serde_json::from_str::<Value>(&s).ok());
    let overview = view_val.as_ref().and_then(parse_overview);

    let raw_board = read_bounded(&board_path, MAX_BOARD_BYTES).unwrap_or_default();
    let raw_messages = parse_board(&raw_board);
    let channels = build_channel_registry(&raw_messages);
    let member_names: Vec<String> = member_entries.iter().map(|(n, _)| n.clone()).collect();
    let head = raw_messages.last().and_then(|m| m.get("seq").and_then(Value::as_u64)).unwrap_or(raw_messages.len() as u64);

    let mut post_counts: HashMap<String, (u64, u64, Option<String>)> = HashMap::new();
    let mut messages = Vec::with_capacity(raw_messages.len());
    for (idx, msg) in raw_messages.iter().enumerate() {
        let seq = msg.get("seq").and_then(Value::as_u64).unwrap_or((idx + 1) as u64);
        let agent = clean_str(msg.get("agent")).unwrap_or_default();
        let text = msg.get("text").and_then(Value::as_str).unwrap_or_default().to_owned();
        let time = clean_str(msg.get("time"));
        let kind = clean_str(msg.get("kind"));
        let channel = clean_str(msg.get("channel")).unwrap_or_else(|| MAIN_CHANNEL.into());
        let control = msg.get("control").and_then(Value::as_object).is_some();
        let (mentions, all) = mentions_of(&text, &member_names);
        let done = has_done_marker(&text);
        if !control && !agent.is_empty() {
            let entry = post_counts.entry(agent.clone()).or_insert((0, 0, None));
            entry.0 += 1;
            entry.1 = seq;
            entry.2 = time.clone();
        }
        messages.push(SwarmMessage { seq, agent, text, time, kind, channel, mentions, all, done });
    }

    let mut members = Vec::with_capacity(member_entries.len());
    let mut attention = Vec::new();
    for (name, raw) in &member_entries {
        let role = role_of(name, raw);
        let conversation_id = clean_str(raw.get("conversation_id")).unwrap_or_default();
        let model = clean_str(raw.get("model"));
        let wake_mode = clean_str(raw.get("wake_mode"));
        let workspace_mode = clean_str(raw.get("workspace_mode"));
        let last_read_seq = raw.get("last_read_seq").and_then(Value::as_u64).unwrap_or(0);
        let killed = raw.get("killed").and_then(Value::as_bool).unwrap_or(false);
        let tr = transcripts.get(name);
        let status = status_of(killed, wake_mode.as_deref(), tr);
        let stored_channels = raw
            .get("channels")
            .and_then(Value::as_array)
            .map(|arr| arr.iter().filter_map(Value::as_str).map(str::to_owned).collect::<Vec<_>>());
        let effective_ch = if channels.is_empty() {
            vec![]
        } else {
            let current = current_channels(name, stored_channels.as_deref(), &raw_messages);
            effective_channels(&role, current.as_deref(), name)
        };
        let unread = if channels.is_empty() {
            raw_messages
                .iter()
                .enumerate()
                .filter(|(idx, msg)| {
                    let seq = msg.get("seq").and_then(Value::as_u64).unwrap_or((*idx + 1) as u64);
                    seq > last_read_seq && msg.get("control").and_then(Value::as_object).is_none()
                })
                .count() as u64
        } else {
            let current = current_channels(name, stored_channels.as_deref(), &raw_messages);
            visible_unread(name, &role, current.as_deref(), &raw_messages, last_read_seq, &channels)
        };
        let (posts, last_post_seq, last_post_time) = post_counts.get(name).cloned().unwrap_or((0, 0, None));
        let failure = tr.and_then(|t| t.failure.clone());
        let activity = (status == SwarmMemberStatus::Working).then(|| tr.and_then(|t| t.activity.clone())).flatten();
        let activity_kind = activity.as_ref().and_then(|_| tr.and_then(|t| t.activity_kind.clone()));
        let role_worker = is_role_worker(name, &role);
        if !killed && !role_worker {
            if let Some(fail) = &failure {
                let kind = match fail.kind {
                    SwarmFailureKind::Quota => SwarmAttentionKind::Quota,
                    SwarmFailureKind::Error => SwarmAttentionKind::Error,
                };
                let label = if fail.kind == SwarmFailureKind::Quota { "quota" } else { "error" };
                attention.push(SwarmAttentionItem {
                    id: format!("sys-{name}-{label}"),
                    kind,
                    member: Some(name.clone()),
                    conversation_id: (!conversation_id.is_empty()).then(|| conversation_id.clone()),
                    thread_id: None,
                    text: format!("{name}: last step failed ({label})"),
                    detail: Some(fail.text.clone()),
                    since_ms: None,
                });
            } else if let Some(t) = tr
                && is_member_stuck(raw, name, t, now_ms)
            {
                attention.push(SwarmAttentionItem {
                    id: format!("sys-{name}-stuck"),
                    kind: SwarmAttentionKind::Stuck,
                    member: Some(name.clone()),
                    conversation_id: (!conversation_id.is_empty()).then(|| conversation_id.clone()),
                    thread_id: None,
                    text: format!("{name}: no progress, and not waiting on the board"),
                    detail: None,
                    since_ms: Some(t.mtime_ms),
                });
            }
        }
        members.push(SwarmMember {
            name: name.clone(),
            role,
            conversation_id,
            thread_id: None,
            model,
            status,
            wake_mode,
            workspace_mode,
            steps: tr.map_or(0, |t| t.steps),
            posts,
            unread,
            last_read_seq,
            last_post_seq,
            last_post_time,
            activity,
            activity_kind,
            failure,
            channels: effective_ch,
        });
    }

    if let Some(view) = &view_val {
        extend_view_attention(view, &member_entries, &mut attention);
    }

    members.sort_by(|a, b| {
        let rank_a = if a.role == "coordinator" { 0 } else { 1 };
        let rank_b = if b.role == "coordinator" { 0 } else { 1 };
        rank_a.cmp(&rank_b).then_with(|| a.name.cmp(&b.name))
    });

    ThreadsSwarmGetResult {
        swarm: Some(ThreadSwarmSnapshot {
            id: swarm_id,
            title,
            provider: ProviderKind::Antigravity,
            head,
            created_at,
            plan,
            overview,
            channels,
            members,
            messages,
            attention,
        }),
        unchanged: false,
        etag: Some(etag),
    }
}

/// Read worker snapshots for mirroring into Koko subagent child threads.
pub(super) fn read_workers(home: &Path, parent_conv: &str) -> Option<Vec<SwarmWorkerSnapshot>> {
    if !valid_id(parent_conv) {
        return None;
    }
    let dir = brain_dir(home).join(parent_conv).join(SWARM_REL);
    let members_raw = read_bounded(&dir.join("members.json"), MAX_MEMBERS_BYTES)?;
    let roster_val: Value = serde_json::from_str(&members_raw).ok()?;
    let members = roster_val.get("members").and_then(Value::as_object)?;
    let board_raw = read_bounded(&dir.join("board.jsonl"), MAX_BOARD_BYTES).unwrap_or_default();
    let board = parse_board(&board_raw);
    let now_ms = now_epoch_ms();

    let mut briefs: HashMap<String, String> = HashMap::new();
    let mut latest_posts: HashMap<String, String> = HashMap::new();
    for msg in &board {
        if msg.get("control").and_then(Value::as_object).is_some() {
            continue;
        }
        let agent = clean_str(msg.get("agent")).unwrap_or_default();
        let text = msg.get("text").and_then(Value::as_str).unwrap_or_default().trim();
        if text.is_empty() {
            continue;
        }
        if msg.get("kind").and_then(Value::as_str) == Some("brief") {
            let trimmed = text.strip_prefix('@').and_then(|rest| rest.split_once(' ').map(|(name, body)| (name.to_owned(), body.trim())));
            if let Some((name, body)) = trimmed
                && !body.is_empty()
            {
                briefs.entry(name).or_insert_with(|| body.to_owned());
            }
        }
        if !agent.is_empty() {
            latest_posts.insert(agent, one_line(text, 200));
        }
    }

    let mut out = Vec::new();
    for (name, raw) in members {
        let role = role_of(name, raw);
        let Some(conv_id) = clean_str(raw.get("conversation_id")).filter(|id| valid_id(id)) else { continue };
        if role == "coordinator" || conv_id == parent_conv {
            continue;
        }
        let killed = raw.get("killed").and_then(Value::as_bool).unwrap_or(false);
        let wake_mode = clean_str(raw.get("wake_mode"));
        let tr = summarize_member_transcript(home, &conv_id, now_ms);
        let status = status_of(killed, wake_mode.as_deref(), Some(&tr));
        let activity = (status == SwarmMemberStatus::Working).then_some(tr.activity.clone()).flatten();
        let last_tool = tr.last_tool.clone();
        out.push(SwarmWorkerSnapshot {
            name: name.clone(),
            role,
            conversation_id: conv_id,
            model: clean_str(raw.get("model")),
            status,
            activity,
            last_tool,
            failure: tr.failure,
            brief: briefs.get(name).cloned(),
            latest_post: latest_posts.get(name).cloned(),
        });
    }
    out.sort_by(|a, b| a.name.cmp(&b.name));
    Some(out)
}

pub(super) fn member_transcript_path(home: &Path, conv_id: &str) -> PathBuf {
    brain_dir(home).join(conv_id).join(".system_generated/logs/transcript.jsonl")
}

fn brain_dir(home: &Path) -> PathBuf {
    home.join(STORE_REL)
}

fn valid_id(id: &str) -> bool {
    super::valid_conversation_id(id) && !id.contains(['/', '\\', '\0']) && !id.contains("..")
}

fn clean_str(value: Option<&Value>) -> Option<String> {
    value.and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).map(str::to_owned)
}

fn file_sig(path: &Path) -> Option<(u64, u64)> {
    let meta = fs::metadata(path).ok()?;
    let mtime = meta.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map_or(0, |d| d.as_millis() as u64);
    Some((mtime, meta.len()))
}

fn fmt_sig(sig: Option<(u64, u64)>) -> String {
    match sig {
        Some((mtime, size)) => format!("{mtime}:{size}"),
        None => "-".into(),
    }
}

fn now_epoch_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as u64)
}

fn fnv1a_hex(input: &str) -> String {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in input.bytes() {
        hash ^= u64::from(byte);
        hash = hash.wrapping_mul(0x0100_0000_01b3);
    }
    format!("{hash:016x}")
}

fn read_bounded(path: &Path, max_bytes: u64) -> Option<String> {
    let meta = fs::metadata(path).ok()?;
    if !meta.is_file() || meta.len() > max_bytes {
        return None;
    }
    fs::read_to_string(path).ok()
}

fn read_tail(path: &Path, max_bytes: u64) -> Option<(Vec<String>, u64, bool)> {
    let meta = fs::metadata(path).ok()?;
    if !meta.is_file() {
        return None;
    }
    let mtime_ms = meta.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map_or(0, |d| d.as_millis() as u64);
    let len = meta.len();
    let mut file = File::open(path).ok()?;
    let partial = len > max_bytes;
    let mut buf = Vec::new();
    if partial {
        let start = len.saturating_sub(max_bytes);
        file.seek(SeekFrom::Start(start)).ok()?;
    }
    file.take(max_bytes).read_to_end(&mut buf).ok()?;
    let text = String::from_utf8_lossy(&buf);
    let mut iter = text.lines();
    if partial {
        // Drop the partial leading line after seeking mid-file.
        iter.next();
    }
    let lines: Vec<String> = iter.filter(|l| !l.trim().is_empty()).map(str::to_owned).collect();
    Some((lines, mtime_ms, partial))
}

fn parse_board(text: &str) -> Vec<Value> {
    text.lines().filter(|l| !l.trim().is_empty()).filter_map(|l| serde_json::from_str::<Value>(l).ok()).filter(Value::is_object).collect()
}

fn role_of(name: &str, member: &Value) -> String {
    let raw = clean_str(member.get("role")).unwrap_or_default();
    if !raw.is_empty() && raw != "worker" {
        return raw;
    }
    if is_prefixed_role(name, "narrator") {
        return "narrator".into();
    }
    if is_prefixed_role(name, "monitor") {
        return "monitor".into();
    }
    if raw.is_empty() { "worker".into() } else { raw }
}

fn is_prefixed_role(name: &str, prefix: &str) -> bool {
    name == prefix
        || name
            .strip_prefix(prefix)
            .and_then(|rest| rest.strip_prefix('-'))
            .is_some_and(|digits| !digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit()))
}

fn is_role_worker(name: &str, role: &str) -> bool {
    (!role.is_empty() && role != "worker" && role != "coordinator")
        || is_prefixed_role(name, "narrator")
        || is_prefixed_role(name, "monitor")
}

fn narrator_rank(name: &str, member: &Value) -> Option<u64> {
    if role_of(name, member) != "narrator" {
        return None;
    }
    if name == "narrator" {
        return Some(1);
    }
    name.rsplit_once('-').and_then(|(_, suffix)| suffix.parse::<u64>().ok()).or(Some(1))
}

fn pick_narrator<'a>(members: &'a [(String, &'a Value)]) -> Option<&'a (String, &'a Value)> {
    let mut live: Option<(u64, &(String, &Value))> = None;
    let mut dead: Option<(u64, &(String, &Value))> = None;
    for entry in members {
        let Some(rank) = narrator_rank(&entry.0, entry.1) else { continue };
        let killed = entry.1.get("killed").and_then(Value::as_bool).unwrap_or(false);
        if killed {
            if dead.as_ref().is_none_or(|(best, _)| rank > *best) {
                dead = Some((rank, entry));
            }
        } else if live.as_ref().is_none_or(|(best, _)| rank > *best) {
            live = Some((rank, entry));
        }
    }
    live.or(dead).map(|(_, entry)| entry)
}

fn is_name_char(ch: char) -> bool {
    ch.is_alphanumeric() || ch == '_' || ch == '-'
}

fn mentions_token(lower_text: &str, lower_name: &str) -> bool {
    if lower_name.is_empty() {
        return false;
    }
    let mut start = 0;
    while let Some(rel) = lower_text[start..].find('@') {
        let at = start + rel;
        start = at + 1;
        let prev_ok = lower_text[..at].chars().next_back().is_none_or(|ch| !is_name_char(ch));
        if !prev_ok {
            continue;
        }
        let after = &lower_text[at + 1..];
        if !after.starts_with(lower_name) {
            continue;
        }
        let next_ok = after[lower_name.len()..].chars().next().is_none_or(|ch| !is_name_char(ch));
        if next_ok {
            return true;
        }
    }
    false
}

fn mentions_name(lower_text: &str, name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    if mentions_token(lower_text, &lower) {
        return true;
    }
    if let Some((prefix, digits)) = lower.rsplit_once('-')
        && !prefix.is_empty()
        && !digits.is_empty()
        && digits.bytes().all(|b| b.is_ascii_digit())
    {
        return mentions_token(lower_text, prefix);
    }
    false
}

fn mentions_of(text: &str, names: &[String]) -> (Vec<String>, bool) {
    let lower = text.to_lowercase();
    let mentions = names.iter().filter(|n| mentions_name(&lower, n)).cloned().collect();
    let all = mentions_token(&lower, "all");
    (mentions, all)
}

fn has_done_marker(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    let mut search = lower.as_str();
    while let Some(pos) = search.find("[done]") {
        let after = &search[pos + 6..];
        let before_ok = lower[..lower.len() - search.len() + pos].chars().next_back().is_none_or(|c| !c.is_alphanumeric());
        let after_ok = after.chars().next().is_none_or(|c| !c.is_alphanumeric());
        if before_ok && after_ok {
            return true;
        }
        search = after;
    }
    false
}

fn build_channel_registry(msgs: &[Value]) -> Vec<SwarmChannel> {
    let mut order: Vec<String> = Vec::new();
    let mut map: HashMap<String, SwarmChannel> = HashMap::new();
    for msg in msgs {
        let Some(control) = msg.get("control").and_then(Value::as_object) else { continue };
        let Some(name) = control.get("channel").and_then(Value::as_str).filter(|s| !s.is_empty()) else { continue };
        match control.get("op").and_then(Value::as_str) {
            Some("create") => {
                if !map.contains_key(name) {
                    order.push(name.to_owned());
                    map.insert(
                        name.to_owned(),
                        SwarmChannel {
                            name: name.to_owned(),
                            topic: control.get("topic").and_then(Value::as_str).unwrap_or_default().to_owned(),
                            created_by: msg.get("agent").and_then(Value::as_str).unwrap_or_default().to_owned(),
                            archived: false,
                        },
                    );
                }
            }
            Some("archive") => {
                if let Some(ch) = map.get_mut(name) {
                    ch.archived = true;
                } else {
                    order.push(name.to_owned());
                    map.insert(
                        name.to_owned(),
                        SwarmChannel { name: name.to_owned(), topic: String::new(), created_by: String::new(), archived: true },
                    );
                }
            }
            _ => {}
        }
    }
    order.into_iter().filter_map(|name| map.remove(&name)).collect()
}

fn current_channels(name: &str, stored: Option<&[String]>, msgs: &[Value]) -> Option<Vec<String>> {
    for msg in msgs.iter().rev() {
        let Some(control) = msg.get("control").and_then(Value::as_object) else { continue };
        let op = control.get("op").and_then(Value::as_str);
        if !matches!(op, Some("subscribe" | "unsubscribe")) {
            continue;
        }
        let touches = control.get("members").and_then(Value::as_array).is_some_and(|arr| arr.iter().any(|m| m.as_str() == Some(name)));
        if touches {
            return control
                .get("next")
                .and_then(Value::as_object)
                .and_then(|next| next.get(name))
                .and_then(Value::as_array)
                .map(|arr| arr.iter().filter_map(Value::as_str).map(str::to_owned).collect());
        }
    }
    stored.map(|s| s.to_vec())
}

fn effective_channels(role: &str, set: Option<&[String]>, name: &str) -> Vec<String> {
    if let Some(set) = set {
        return set.to_vec();
    }
    if matches!(role, "coordinator" | "narrator" | "monitor")
        || ((role.is_empty() || role == "worker") && (is_prefixed_role(name, "narrator") || is_prefixed_role(name, "monitor")))
    {
        return vec![ALL_CHANNELS.into()];
    }
    vec![]
}

fn visible_unread(name: &str, role: &str, current: Option<&[String]>, msgs: &[Value], last_read: u64, channels: &[SwarmChannel]) -> u64 {
    let eff = effective_channels(role, current, name);
    let sees_all = eff.iter().any(|c| c == ALL_CHANNELS);
    let archived: HashSet<&str> = channels.iter().filter(|c| c.archived).map(|c| c.name.as_str()).collect();
    let known: HashSet<&str> = channels.iter().map(|c| c.name.as_str()).collect();
    let mut unread = 0u64;
    for (idx, msg) in msgs.iter().enumerate() {
        let seq = msg.get("seq").and_then(Value::as_u64).unwrap_or((idx + 1) as u64);
        if seq <= last_read || msg.get("control").and_then(Value::as_object).is_some() {
            continue;
        }
        let ch = clean_str(msg.get("channel")).unwrap_or_else(|| MAIN_CHANNEL.into());
        let agent = msg.get("agent").and_then(Value::as_str).unwrap_or_default();
        let text = msg.get("text").and_then(Value::as_str).unwrap_or_default();
        let lower = text.to_lowercase();
        let visible = ch == MAIN_CHANNEL
            || agent == name
            || sees_all
            || eff.iter().any(|c| c == &ch)
            || mentions_name(&lower, name)
            || mentions_token(&lower, "all")
            || channel_mentions(&lower).into_iter().any(|c| {
                c != MAIN_CHANNEL
                    && known.contains(c.as_str())
                    && !archived.contains(c.as_str())
                    && (sees_all || eff.iter().any(|e| e == &c))
            });
        if visible {
            unread += 1;
        }
    }
    unread
}

fn channel_mentions(lower_text: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut start = 0;
    while let Some(rel) = lower_text[start..].find("@#") {
        let at = start + rel;
        start = at + 2;
        let prev_ok = lower_text[..at].chars().next_back().is_none_or(|ch| !is_name_char(ch));
        if !prev_ok {
            continue;
        }
        let name: String = lower_text[at + 2..].chars().take_while(|ch| is_name_char(*ch)).collect();
        if !name.is_empty() && !out.contains(&name) {
            out.push(name);
        }
    }
    out
}

#[derive(Debug, Default)]
struct TranscriptSummary {
    steps: u64,
    activity: Option<String>,
    activity_kind: Option<String>,
    last_tool: Option<String>,
    idle: Option<bool>,
    background: bool,
    bg_key: String,
    failure: Option<SwarmMemberFailure>,
    mtime_ms: u64,
}

fn is_ui_only_system_message(step: &Value) -> bool {
    step.get("type").and_then(Value::as_str) == Some("SYSTEM_MESSAGE")
        && step.get("source").and_then(Value::as_str) == Some("SYSTEM_SDK")
        && step.get("status").and_then(Value::as_str) == Some("DONE")
        && step.get("error").is_none_or(Value::is_null)
        && step.get("content").and_then(Value::as_str).is_none_or(str::is_empty)
        && step.get("media").and_then(Value::as_array).is_none_or(Vec::is_empty)
}

fn unquote_arg(value: Option<&Value>) -> String {
    let Some(value) = value else { return String::new() };
    let Some(text) = value.as_str() else { return value.to_string() };
    let trimmed = text.trim();
    if trimmed.len() >= 2 && trimmed.starts_with('"') && trimmed.ends_with('"') {
        return serde_json::from_str::<String>(trimmed).unwrap_or_else(|_| trimmed[1..trimmed.len() - 1].to_owned());
    }
    trimmed.to_owned()
}

fn one_line(s: &str, max_chars: usize) -> String {
    let cleaned = s.replace('`', "").replace("**", "");
    let joined = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
    if joined.chars().count() <= max_chars {
        return joined;
    }
    let prefix: String = joined.chars().take(max_chars.saturating_sub(1)).collect();
    format!("{}…", prefix.trim_end())
}

fn describe_tool_call(tc: &Value) -> String {
    let name = tc.get("name").and_then(Value::as_str).unwrap_or_default();
    if name.is_empty() {
        return String::new();
    }
    match name {
        "swarm_wait" => return "Waiting for posts".into(),
        "read_board" => return "Reading the board".into(),
        "post_message" => return "Posting to the board".into(),
        _ => {}
    }
    let args = tc.get("args").and_then(Value::as_object);
    if let Some(summary) = args.and_then(|a| {
        let s = unquote_arg(a.get("toolSummary"));
        if s.is_empty() {
            let act = unquote_arg(a.get("toolAction"));
            (!act.is_empty()).then_some(act)
        } else {
            Some(s)
        }
    }) {
        return one_line(&summary, 96);
    }
    if let Some(path) = args.and_then(|a| {
        ["Path", "AbsolutePath", "TargetFile"].iter().find_map(|k| {
            let v = unquote_arg(a.get(*k));
            (!v.is_empty()).then_some(v)
        })
    }) {
        let base = path.rsplit(['/', '\\']).next().unwrap_or(&path);
        let verb = match name {
            "read_file" | "view_file" => Some("Read"),
            "write_file" | "write_to_file" => Some("Write"),
            "edit_file" | "replace_file_content" => Some("Edit"),
            _ => None,
        };
        if let Some(verb) = verb {
            return format!("{verb} {base}");
        }
    }
    if name == "swarm"
        && let Some(action) = args.map(|a| unquote_arg(a.get("action"))).filter(|s| !s.is_empty())
    {
        let target = args.map(|a| unquote_arg(a.get("name"))).unwrap_or_default();
        return one_line(&format!("swarm {action} {target}"), 96);
    }
    name.to_owned()
}

fn thinking_heading(thinking: &str) -> Option<String> {
    let mut found = None;
    for line in thinking.lines() {
        let trimmed = line.trim();
        if let Some(inner) = trimmed.strip_prefix("**").and_then(|s| s.strip_suffix("**"))
            && inner.len() >= 3
            && inner.len() <= 96
            && !inner.contains("**")
        {
            found = Some(one_line(inner, 96));
        }
    }
    found
}

fn turn_ended(lines: &[String]) -> Option<bool> {
    let mut results: Vec<Value> = Vec::new();
    for line in lines.iter().rev() {
        let Ok(step) = serde_json::from_str::<Value>(line) else { return Some(false) };
        if !step.is_object() {
            return Some(false);
        }
        if is_ui_only_system_message(&step) {
            continue;
        }
        match step.get("type").and_then(Value::as_str) {
            Some("GENERIC") => results.insert(0, step),
            Some("PLANNER_RESPONSE") => {
                let calls = step.get("tool_calls").and_then(Value::as_array);
                let Some(calls) = calls.filter(|c| !c.is_empty()) else {
                    return Some(results.is_empty());
                };
                let wait_idx = calls.iter().position(|c| c.get("name").and_then(Value::as_str) == Some("swarm_wait"));
                let done =
                    wait_idx.is_some_and(|idx| results.get(idx).and_then(|r| r.get("status")).and_then(Value::as_str) == Some("DONE"));
                return Some(done);
            }
            _ => return Some(false),
        }
    }
    None
}

fn stop_from_message(sender: &str, content: &str) -> (bool, Option<String>) {
    let all = sender == "system" && content.starts_with("[Notice] All your ") && content.contains("background tasks have been stopped");
    let task_id = (!sender.is_empty() && content.starts_with(&format!("Task id \"{sender}\" "))).then(|| sender.to_owned());
    (all, task_id)
}

fn stop_from_system_content(content: &str) -> Option<(bool, Option<String>)> {
    let body = content
        .starts_with("The following is a <SYSTEM_MESSAGE>")
        .then(|| content.split_once("\n<SYSTEM_MESSAGE>\n").map(|(_, rest)| rest))
        .flatten()
        .unwrap_or(content);
    let rest = body.strip_prefix("[Message] ")?;
    let (_, after_sender) = rest.split_once("sender=")?;
    let sender = after_sender.split_whitespace().next()?;
    let (_, msg_content) = after_sender.split_once("content=")?;
    Some(stop_from_message(sender, msg_content))
}

fn extract_bg_task_id(content: &str) -> Option<String> {
    let (_, rest) = content.split_once("background task with task id: ")?;
    rest.split_whitespace().next().map(str::to_owned)
}

fn background_commands(lines: &[String]) -> Vec<(String, String)> {
    let mut running: Vec<(String, String)> = Vec::new();
    let mut calls: Vec<Value> = Vec::new();
    let mut planner_index: Option<i64> = None;
    let mut results = 0usize;
    for line in lines {
        let Ok(step) = serde_json::from_str::<Value>(line) else { continue };
        let content = step.get("content").and_then(Value::as_str).unwrap_or_default();
        match step.get("type").and_then(Value::as_str) {
            Some("PLANNER_RESPONSE") => {
                calls = step.get("tool_calls").and_then(Value::as_array).cloned().unwrap_or_default();
                planner_index = step.get("step_index").and_then(Value::as_i64);
                results = 0;
            }
            Some("GENERIC") => {
                let idx = match (step.get("step_index").and_then(Value::as_i64), planner_index) {
                    (Some(si), Some(pi)) if si > pi => (si - pi - 1) as usize,
                    _ => results,
                };
                results += 1;
                let call = calls.get(idx);
                if let Some(call) = call
                    && call.get("name").and_then(Value::as_str) == Some("manage_task")
                    && step.get("status").and_then(Value::as_str) == Some("DONE")
                    && unquote_arg(call.pointer("/args/Action")) == "kill"
                {
                    let killed = unquote_arg(call.pointer("/args/TaskId"));
                    running.retain(|(id, _)| id != &killed && !id.ends_with(&format!("/{killed}")));
                }
                if step.get("status").and_then(Value::as_str) == Some("RUNNING")
                    && let Some(call) = call
                    && call.get("name").and_then(Value::as_str) == Some("run_command")
                    && unquote_arg(call.pointer("/args/IsDaemon")) != "true"
                    && let Some(task_id) = extract_bg_task_id(content)
                {
                    let label = describe_tool_call(call);
                    running.retain(|(id, _)| id != &task_id);
                    running.push((task_id, label));
                }
            }
            Some("SYSTEM_MESSAGE") => {
                if let Some((all, task_id)) = stop_from_system_content(content) {
                    if all {
                        running.clear();
                    }
                    if let Some(id) = task_id {
                        running.retain(|(tid, _)| tid != &id);
                    }
                }
            }
            _ => {}
        }
    }
    running
}

fn filter_undelivered_stops(home: &Path, conv_id: &str, mut commands: Vec<(String, String)>) -> Vec<(String, String)> {
    if commands.is_empty() {
        return commands;
    }
    let messages_dir = brain_dir(home).join(conv_id).join(".system_generated/messages");
    let undelivered = messages_dir.join("undelivered");
    let Ok(entries) = fs::read_dir(&undelivered) else { return commands };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(id) = name.to_str() else { continue };
        if id.is_empty() || id.starts_with('.') || id.contains(['/', '\\']) {
            continue;
        }
        let Some(raw) = read_bounded(&messages_dir.join(format!("{id}.json")), MAX_UNDELIVERED_BYTES) else { continue };
        let Ok(msg) = serde_json::from_str::<Value>(&raw) else { continue };
        let sender = msg.get("sender").and_then(Value::as_str).unwrap_or_default();
        let content = msg.get("content").and_then(Value::as_str).unwrap_or_default();
        let (all, task_id) = stop_from_message(sender, content);
        if all {
            return Vec::new();
        }
        if let Some(tid) = task_id {
            commands.retain(|(existing, _)| existing != &tid);
            if commands.is_empty() {
                break;
            }
        }
    }
    commands
}

fn is_quota_text(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    lower.contains("resource_exhausted")
        || lower.contains("quota")
        || lower.contains("exhausted your capacity")
        || lower.contains("rate limit")
        || lower.contains("rate_limit")
        || lower.split(|c: char| !c.is_ascii_alphanumeric()).any(|tok| tok == "429")
}

fn summarize_member_transcript(home: &Path, conv_id: &str, now_ms: u64) -> TranscriptSummary {
    let path = member_transcript_path(home, conv_id);
    let Some((lines, mtime_ms, _partial)) = read_tail(&path, TRANSCRIPT_TAIL_BYTES) else {
        return TranscriptSummary::default();
    };
    let mut steps = lines.len() as u64;
    let mut saw_step_index = false;
    let mut last_type = String::new();
    let mut last_status = String::new();
    let mut last_error = String::new();
    let mut activity = None;
    let mut activity_kind = None;
    let mut last_tool = None;
    let mut saw_last = false;

    for (idx, line) in lines.iter().enumerate().rev() {
        let Ok(step) = serde_json::from_str::<Value>(line) else { continue };
        if !saw_step_index && let Some(si) = step.get("step_index").and_then(Value::as_u64) {
            steps = steps.max(si + 1 + (lines.len() - 1 - idx) as u64);
            saw_step_index = true;
        }
        if is_ui_only_system_message(&step) {
            continue;
        }
        if !saw_last {
            saw_last = true;
            last_type = step.get("type").and_then(Value::as_str).unwrap_or_default().to_owned();
            last_status = step.get("status").and_then(Value::as_str).unwrap_or_default().to_owned();
            last_error = step
                .get("error")
                .and_then(|e| e.as_str().or_else(|| e.get("message").and_then(Value::as_str)))
                .map(|s| one_line(s, 240))
                .unwrap_or_default();
        }
        if step.get("type").and_then(Value::as_str) == Some("USER_INPUT") {
            break;
        }
        if step.get("type").and_then(Value::as_str) != Some("PLANNER_RESPONSE") {
            continue;
        }
        let calls = step.get("tool_calls").and_then(Value::as_array).cloned().unwrap_or_default();
        if calls.iter().any(|c| c.get("name").and_then(Value::as_str) == Some("swarm_wait")) {
            break;
        }
        if let Some(call) = calls.iter().rev().find(|c| !describe_tool_call(c).is_empty()) {
            let label = describe_tool_call(call);
            last_tool = call.get("name").and_then(Value::as_str).map(str::to_owned);
            activity = Some(label);
            activity_kind = Some("tool".into());
            break;
        }
        if let Some(heading) = step.get("thinking").and_then(Value::as_str).and_then(thinking_heading) {
            activity = Some(heading);
            activity_kind = Some("thinking".into());
            break;
        }
    }

    let ended = turn_ended(&lines);
    let mut idle = ended;
    let mut background = false;
    let mut bg_key = String::new();
    if ended == Some(true) {
        let active_bg = filter_undelivered_stops(home, conv_id, background_commands(&lines));
        if !active_bg.is_empty() {
            idle = Some(false);
            background = true;
            bg_key = active_bg.iter().map(|(id, _)| id.as_str()).collect::<Vec<_>>().join(",");
            if let Some((_, label)) = active_bg.last() {
                activity = Some(label.clone());
                activity_kind = Some("tool".into());
            }
        }
    }

    let model_error = last_type == "ERROR_MESSAGE";
    let settled_tool_error = last_status == "ERROR" && now_ms.saturating_sub(mtime_ms) >= STEP_ERROR_SETTLE_MS;
    let failure = (model_error || settled_tool_error).then(|| {
        let text = if !last_error.is_empty() {
            last_error
        } else if model_error {
            "Model error".into()
        } else {
            "Step failed".into()
        };
        let kind = if is_quota_text(&text) { SwarmFailureKind::Quota } else { SwarmFailureKind::Error };
        SwarmMemberFailure { kind, text }
    });

    TranscriptSummary { steps, activity, activity_kind, last_tool, idle, background, bg_key, failure, mtime_ms }
}

fn status_of(killed: bool, wake_mode: Option<&str>, tr: Option<&TranscriptSummary>) -> SwarmMemberStatus {
    if killed {
        return SwarmMemberStatus::Killed;
    }
    if let Some(idle) = tr.and_then(|t| t.idle) {
        return if idle { SwarmMemberStatus::Waiting } else { SwarmMemberStatus::Working };
    }
    match wake_mode {
        Some("mentions" | "anything") => SwarmMemberStatus::Waiting,
        _ => SwarmMemberStatus::Working,
    }
}

fn is_member_stuck(raw: &Value, name: &str, tr: &TranscriptSummary, now_ms: u64) -> bool {
    let killed = raw.get("killed").and_then(Value::as_bool).unwrap_or(false);
    let role = role_of(name, raw);
    if killed || is_role_worker(name, &role) || tr.failure.is_some() || tr.background {
        return false;
    }
    let wake_mode = clean_str(raw.get("wake_mode"));
    let status = status_of(false, wake_mode.as_deref(), Some(tr));
    status == SwarmMemberStatus::Working && tr.mtime_ms > 0 && now_ms.saturating_sub(tr.mtime_ms) > STUCK_MS
}

fn parse_plan(value: Value) -> Option<SwarmPlan> {
    let goal = value.get("goal").and_then(Value::as_object).and_then(|g| {
        let title = clean_str(g.get("title"))?;
        let line = clean_str(g.get("line")).unwrap_or_default();
        Some(SwarmGoal { title, line })
    });
    let mut tasks = BTreeMap::new();
    if let Some(map) = value.get("tasks").and_then(Value::as_object) {
        for (k, v) in map.iter().take(64) {
            if let Some(text) = clean_str(Some(v)) {
                tasks.insert(k.clone(), one_line(&text, 200));
            }
        }
    }
    let threads = value
        .get("threads")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .take(32)
                .filter_map(|item| {
                    let obj = item.as_object()?;
                    let id = clean_str(obj.get("id"))?;
                    let title = clean_str(obj.get("title"))?;
                    let goal = clean_str(obj.get("goal")).unwrap_or_default();
                    let tasks = obj
                        .get("tasks")
                        .and_then(Value::as_array)
                        .map(|ts| ts.iter().filter_map(Value::as_str).map(str::to_owned).collect())
                        .unwrap_or_default();
                    Some(SwarmPlanThread { id, title, goal, tasks })
                })
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    if goal.is_none() && tasks.is_empty() && threads.is_empty() {
        return None;
    }
    Some(SwarmPlan { goal, tasks, threads })
}

fn parse_overview(value: &Value) -> Option<SwarmOverview> {
    let obj = value.as_object()?;
    let headline = clean_str(obj.get("headline")).map(|s| one_line(&s, 240));
    let as_of_seq = obj.get("as_of_seq").and_then(Value::as_u64);
    let phase_label =
        obj.get("phase").and_then(|phase| phase.get("label")).and_then(Value::as_str).map(|s| one_line(s, 80)).filter(|s| !s.is_empty());
    let workstreams = obj
        .get("workstreams")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .take(32)
                .filter_map(|item| {
                    let ws = item.as_object()?;
                    let id = clean_str(ws.get("id"))?;
                    let title = clean_str(ws.get("title")).map(|s| one_line(&s, 140))?;
                    let owners = ws
                        .get("owners")
                        .and_then(Value::as_array)
                        .map(|os| os.iter().filter_map(Value::as_str).take(16).map(str::to_owned).collect())
                        .unwrap_or_default();
                    let state = clean_str(ws.get("state")).unwrap_or_else(|| "active".into());
                    let note = clean_str(ws.get("note")).map(|s| one_line(&s, 240));
                    Some(SwarmOverviewWorkstream { id, title, owners, state, note })
                })
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    let parse_items = |key: &str| {
        obj.get(key)
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .take(24)
                    .filter_map(|item| {
                        let o = item.as_object()?;
                        Some(SwarmOverviewItem { id: clean_str(o.get("id"))?, text: one_line(&clean_str(o.get("text"))?, 220) })
                    })
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default()
    };
    let milestones = parse_items("milestones");
    let risks = parse_items("risks");
    if headline.is_none() && workstreams.is_empty() && milestones.is_empty() && risks.is_empty() {
        return None;
    }
    Some(SwarmOverview { headline, as_of_seq, phase_label, workstreams, milestones, risks })
}

fn extend_view_attention(view: &Value, members: &[(String, &Value)], attention: &mut Vec<SwarmAttentionItem>) {
    let Some(items) = view.get("attention").and_then(Value::as_array) else { return };
    for item in items.iter().take(24) {
        let Some(obj) = item.as_object() else { continue };
        let Some(id) = clean_str(obj.get("id")) else { continue };
        let Some(title) = clean_str(obj.get("title")).map(|s| one_line(&s, 180)) else { continue };
        let kind = match obj.get("kind").and_then(Value::as_str) {
            Some("decision") => SwarmAttentionKind::Decision,
            Some("failure") => SwarmAttentionKind::Failure,
            Some("review") => SwarmAttentionKind::Review,
            Some("stuck") => SwarmAttentionKind::Stuck,
            Some("quota") => SwarmAttentionKind::Quota,
            Some("error") => SwarmAttentionKind::Error,
            _ => SwarmAttentionKind::Fyi,
        };
        let detail = clean_str(obj.get("why")).map(|s| one_line(&s, 280));
        let ref_member = obj
            .get("refs")
            .and_then(Value::as_array)
            .and_then(|refs| refs.iter().find_map(|r| r.get("member").and_then(Value::as_str).map(str::to_owned)));
        let conversation_id = ref_member
            .as_deref()
            .and_then(|name| members.iter().find(|(n, _)| n == name))
            .and_then(|(_, raw)| clean_str(raw.get("conversation_id")));
        attention.push(SwarmAttentionItem {
            id: format!("view-{id}"),
            kind,
            member: ref_member,
            conversation_id,
            thread_id: None,
            text: title,
            detail,
            since_ms: None,
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write_file(path: &Path, content: &str) {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        fs::write(path, content).unwrap();
    }

    fn temp_home(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("koko-swarm-test-{label}-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn reads_snapshot_resolves_worker_and_honors_etag() {
        let home = temp_home("basic");
        let coord = "ec34f5b3-5e4e-41f1-8c05-37153f062dde";
        let worker = "d428df9b-ea39-46dc-868c-37cd8aae26ea";
        let swarm_dir = home.join(STORE_REL).join(coord).join(SWARM_REL);
        write_file(
            &swarm_dir.join("swarm.json"),
            r#"{"version":1,"backend":"local","swarm_id":"ec34f5b3-5e4e-41f1-8c05-37153f062dde","created_at":"2026-12-28T10:00:00Z"}"#,
        );
        write_file(
            &swarm_dir.join("members.json"),
            r#"{"title":"Tag Pals","members":{
                "coordinator":{"conversation_id":"ec34f5b3-5e4e-41f1-8c05-37153f062dde","role":"coordinator","model":"gemini-neon-high","wake_mode":"mentions","last_read_seq":1,"killed":false},
                "parser":{"conversation_id":"d428df9b-ea39-46dc-868c-37cd8aae26ea","role":"worker","model":"gemini-helium-high","wake_mode":"mentions","workspace_mode":"inherit","last_read_seq":1,"killed":false}
            }}"#,
        );
        write_file(
            &swarm_dir.join("plan.json"),
            r#"{"goal":{"title":"Add swarm UI","line":"Wire daemon and apps."},"tasks":{"parser":"Parse swarm files"},"threads":[{"id":"t-1","title":"Reader","goal":"Read files safely","tasks":["parser"]}]}"#,
        );
        write_file(
            &swarm_dir.join("board.jsonl"),
            "{\"seq\":1,\"agent\":\"coordinator\",\"text\":\"@parser You own swarm.rs\",\"time\":\"2026-12-28 17:38:53\",\"kind\":\"brief\"}\n\
             {\"seq\":2,\"agent\":\"parser\",\"text\":\"@coordinator [done] Finished reader\",\"time\":\"2026-12-28 17:42:13\"}\n",
        );
        write_file(
            &member_transcript_path(&home, worker),
            "{\"step_index\":0,\"type\":\"PLANNER_RESPONSE\",\"status\":\"DONE\",\"tool_calls\":[{\"name\":\"read_file\",\"args\":{\"Path\":\"\\\"/tmp/a.rs\\\"\"}}]}\n\
             {\"step_index\":1,\"type\":\"GENERIC\",\"status\":\"DONE\",\"content\":\"ok\"}\n",
        );

        let first = read_snapshot(&home, coord, None);
        assert!(!first.unchanged);
        let snap = first.swarm.expect("snapshot present");
        assert_eq!(snap.title, "Tag Pals");
        assert_eq!(snap.head, 2);
        assert_eq!(snap.members.len(), 2);
        assert_eq!(snap.members[0].role, "coordinator");
        let parser = &snap.members[1];
        assert_eq!(parser.name, "parser");
        assert_eq!(parser.status, SwarmMemberStatus::Working);
        assert_eq!(parser.activity.as_deref(), Some("Read a.rs"));
        assert_eq!(parser.posts, 1);
        assert_eq!(parser.unread, 1);
        assert!(snap.messages[1].done);
        assert_eq!(snap.messages[1].mentions, vec!["coordinator"]);
        assert_eq!(snap.plan.as_ref().and_then(|p| p.goal.as_ref()).map(|g| g.title.as_str()), Some("Add swarm UI"));

        // Resolving via worker conversation id finds the same swarm.
        let via_worker = read_snapshot(&home, worker, None);
        assert_eq!(via_worker.swarm.as_ref().map(|s| s.id.as_str()), Some(coord));

        // ETag match short-circuits without re-sending snapshot.
        let unchanged = read_snapshot(&home, coord, first.etag.as_deref());
        assert!(unchanged.unchanged);
        assert!(unchanged.swarm.is_none());

        // Path traversal is rejected.
        assert!(read_snapshot(&home, "../escape", None).swarm.is_none());

        let workers = read_workers(&home, coord).expect("workers present");
        assert_eq!(workers.len(), 1);
        assert_eq!(workers[0].name, "parser");
        assert_eq!(workers[0].brief.as_deref(), Some("You own swarm.rs"));

        let _ = fs::remove_dir_all(home);
    }

    #[test]
    fn background_command_keeps_worker_working_until_undelivered_stop() {
        let home = temp_home("bg");
        let conv = "b6905edd-ee00-498a-a83d-aea17ee8ccda";
        let tr = member_transcript_path(&home, conv);
        write_file(
            &tr,
            "{\"step_index\":0,\"type\":\"PLANNER_RESPONSE\",\"status\":\"DONE\",\"tool_calls\":[{\"name\":\"run_command\",\"args\":{\"toolSummary\":\"\\\"Run unit tests\\\"\"}}]}\n\
             {\"step_index\":1,\"type\":\"GENERIC\",\"status\":\"RUNNING\",\"content\":\"Tool is running as a background task with task id: conv/task-1\"}\n\
             {\"step_index\":2,\"type\":\"PLANNER_RESPONSE\",\"status\":\"DONE\",\"content\":\"Waiting on tests.\"}\n",
        );
        let working = summarize_member_transcript(&home, conv, now_epoch_ms());
        assert_eq!(working.idle, Some(false));
        assert_eq!(working.activity.as_deref(), Some("Run unit tests"));

        let msg_dir = brain_dir(&home).join(conv).join(".system_generated/messages");
        write_file(&msg_dir.join("undelivered/m1"), "");
        write_file(&msg_dir.join("m1.json"), r#"{"sender":"conv/task-1","content":"Task id \"conv/task-1\" finished"}"#);
        let waiting = summarize_member_transcript(&home, conv, now_epoch_ms());
        assert_eq!(waiting.idle, Some(true));

        let _ = fs::remove_dir_all(home);
    }

    #[test]
    fn swarm_wait_done_marks_member_waiting_and_quota_error_is_classified() {
        let home = temp_home("wait");
        let conv = "c428df9b-ea39-46dc-868c-37cd8aae26eb";
        let tr = member_transcript_path(&home, conv);
        write_file(
            &tr,
            "{\"step_index\":0,\"type\":\"PLANNER_RESPONSE\",\"status\":\"DONE\",\"tool_calls\":[{\"name\":\"swarm_wait\",\"args\":{\"since\":\"2\"}}]}\n\
             {\"step_index\":1,\"type\":\"GENERIC\",\"status\":\"DONE\",\"content\":\"Waiting\"}\n",
        );
        let summary = summarize_member_transcript(&home, conv, now_epoch_ms());
        assert_eq!(summary.idle, Some(true));
        assert!(summary.failure.is_none());

        write_file(
            &tr,
            "{\"step_index\":0,\"type\":\"ERROR_MESSAGE\",\"status\":\"ERROR\",\"error\":\"RESOURCE_EXHAUSTED: quota exceeded\"}\n",
        );
        let failed = summarize_member_transcript(&home, conv, now_epoch_ms());
        assert_eq!(failed.failure.as_ref().map(|f| f.kind), Some(SwarmFailureKind::Quota));

        let _ = fs::remove_dir_all(home);
    }

    #[test]
    fn mentions_and_done_markers_respect_word_boundaries() {
        let names = vec!["parser".into(), "worker-1".into()];
        let (mentions, all) = mentions_of("@worker done, email foo@parser.dev, ping @parser!", &names);
        assert_eq!(mentions, vec!["parser", "worker-1"]);
        assert!(!all);
        let (_, all_flag) = mentions_of("Heads up @all", &names);
        assert!(all_flag);
        assert!(has_done_marker("@coordinator [done] Complete"));
        assert!(!has_done_marker("Not [done]yet"));
    }
}
