// Portions adapted from Apache-2.0 licensed upstream work, Copyright 2026 XD Inc. See third_party/pals-upstream/. Modified for Koko.

//! Koko Pals (#248): long-lived named agents with a soul, memory and one continuous
//! conversation, ported from the upstream companion ("bot") implementation.
//!
//! [`PalService`] owns Pal state: the database ([`store`]), each Pal's folder
//! ([`folder`]), its session prompt ([`prompt`]) and the memory engine
//! ([`crate::pal_memory`]). Work that needs threads (opening the canonical
//! conversation, deleting threads, pausing a turn) lives in `orchestrator/pals.rs`.

pub(crate) mod channels;
pub(crate) mod folder;
mod groups;
mod groups_store;
pub(crate) mod heartbeat;
pub(crate) mod learning;
pub(crate) mod package;
pub(crate) mod plans;
mod plans_store;
mod presets;
pub(crate) mod prompt;
pub(crate) mod rounds;
mod store;

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};

use base64::Engine as _;
use chrono::Utc;
use koko_protocol::{
    MemoryScope, PAL_AVATAR_MAX_BYTES, PAL_DESCRIPTION_MAX_CHARS, PAL_NAME_MAX_CHARS, PAL_SOUL_MAX_CHARS, PAL_SYSTEM_PROMPT_MAX_CHARS,
    PAL_USER_CONTEXT_MAX_CHARS, Pal, PalAvatar, PalAvatarImage, PalCapabilities, PalId, PalProfile, PalStatus, PalVersionSource,
    PalVersionSummary, PalsChangedNotification, PalsCreateParams, PalsListResult, PalsUpdateParams, ThreadId,
};
use koko_store::Store;
use sha2::{Digest, Sha256};
use tokio::sync::broadcast;

use crate::pal_memory::{MemoryEngine, MemoryError, MemoryToolContext};
pub(crate) use groups::{ActiveRound, GroupRuntime, LaneTurnEnd};
pub(crate) use groups_store::{GroupRow, MemberRow, NewMessage};
pub(crate) use plans_store::PlanRow;
pub(crate) use store::LinkRole;
use store::{PalDb, PalRow};

/// A Pal operation failed. The kind decides the RPC error code.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub(crate) enum PalError {
    #[error("{0}")]
    NotFound(String),
    /// A stale `expected_version`, a duplicate name or a second built-in Pal.
    #[error("{0}")]
    Conflict(String),
    #[error("{0}")]
    Invalid(String),
    #[error("{0}")]
    Internal(String),
}

impl From<MemoryError> for PalError {
    fn from(error: MemoryError) -> Self {
        match error {
            MemoryError::NotFound(detail) => PalError::NotFound(detail),
            MemoryError::Conflict(detail) => PalError::Conflict(detail),
            MemoryError::Invalid(detail) | MemoryError::Refused(detail) | MemoryError::AlreadyExists(detail) => PalError::Invalid(detail),
            MemoryError::Io(detail) => PalError::Internal(detail),
        }
    }
}

pub(crate) type PalResult<T> = Result<T, PalError>;

const BUILT_IN_CREATED: &str = "built_in_created";

#[derive(Clone)]
pub(crate) struct PalService {
    inner: Arc<Inner>,
}

struct Inner {
    data_dir: PathBuf,
    store: Store,
    memory: MemoryEngine,
    /// Opened on first use, so a daemon that never uses Pals creates nothing.
    db: Mutex<Option<PalDb>>,
    changed: broadcast::Sender<PalsChangedNotification>,
    /// Group chats: change notices and the running rounds.
    groups: GroupRuntime,
    /// Drafts from a description and the running learning reviews (`learning.rs`).
    learning: learning::LearningRuntime,
    /// Chat apps: connection status, the running chat turns and their order.
    channels: channels::ChannelRuntime,
}

/// The session prompt of a Pal thread, with what it was built from.
pub(crate) struct SessionPrompt {
    pub text: String,
}

/// What kind of conversation a session prompt is for.
#[derive(Debug, Default)]
struct PromptShape {
    shared: bool,
    /// People other than the owner write in it.
    guests: bool,
    browser: bool,
    instructions: Option<String>,
    consultation: bool,
}

fn check_len(field: &str, value: &str, max: usize) -> PalResult<()> {
    let chars = value.chars().count();
    if chars > max {
        return Err(PalError::Invalid(format!("{field} is {chars} characters; the limit is {max}.")));
    }
    Ok(())
}

fn check_profile(profile: &PalProfile) -> PalResult<()> {
    if profile.name.trim().is_empty() {
        return Err(PalError::Invalid("A Pal needs a name.".into()));
    }
    check_len("The name", &profile.name, PAL_NAME_MAX_CHARS)?;
    check_len("The self-introduction", &profile.description, PAL_DESCRIPTION_MAX_CHARS)?;
    check_len("The soul", &profile.soul, PAL_SOUL_MAX_CHARS)?;
    check_len("What the Pal knows about you", &profile.user_context, PAL_USER_CONTEXT_MAX_CHARS)?;
    check_len("The system prompt", &profile.system_prompt, PAL_SYSTEM_PROMPT_MAX_CHARS)?;
    if let Some(hue) = profile.hue
        && hue >= 360
    {
        return Err(PalError::Invalid("The hue must be between 0 and 359.".into()));
    }
    if let PalAvatar::Emoji { emoji } = &profile.avatar
        && (emoji.trim().is_empty() || emoji.chars().count() > 16)
    {
        return Err(PalError::Invalid("Pick one emoji for the avatar.".into()));
    }
    Ok(())
}

/// The blockers that ask for the user, classified from an error's words (upstream keeps
/// 13 failure reasons; only these four raise attention).
pub(crate) fn attention_reason(message: &str) -> Option<koko_protocol::PalAttentionReason> {
    use koko_protocol::PalAttentionReason::*;
    let lower = message.to_lowercase();
    let any = |words: &[&str]| words.iter().any(|word| lower.contains(word));
    if any(&["quota", "rate limit", "usage limit", "out of credits", "insufficient credit"]) {
        Some(Quota)
    } else if any(&["sign in", "signed out", "log in", "login", "unauthorized", "authentication", "expired token", "401"]) {
        Some(Auth)
    } else if any(&["not installed", "not available", "not configured", "no model", "missing", "not found in path"]) {
        Some(MissingConfig)
    } else if any(&["blocked", "permission denied", "forbidden", "refused"]) {
        Some(Blocked)
    } else {
        None
    }
}

pub(crate) fn hash(text: &str) -> String {
    Sha256::digest(text.as_bytes()).iter().map(|byte| format!("{byte:02x}")).collect()
}

impl PalService {
    pub(crate) fn new(store: Store, data_dir: &Path) -> Self {
        let memory = MemoryEngine::open(data_dir);
        Self {
            inner: Arc::new(Inner {
                data_dir: data_dir.to_path_buf(),
                store,
                memory,
                db: Mutex::new(None),
                changed: broadcast::channel(256).0,
                groups: GroupRuntime::default(),
                learning: learning::LearningRuntime::default(),
                channels: channels::ChannelRuntime::default(),
            }),
        }
    }

    #[cfg(test)]
    pub(crate) fn for_tests(store: Store, data_dir: &Path) -> Self {
        let service = Self::new(store, data_dir);
        *service.inner.db.lock().expect("db lock") = Some(PalDb::in_memory().expect("in-memory db"));
        service
    }

    pub(crate) fn memory(&self) -> &MemoryEngine {
        &self.inner.memory
    }

    pub(crate) fn subscribe(&self) -> broadcast::Receiver<PalsChangedNotification> {
        self.inner.changed.subscribe()
    }

    pub(crate) fn publish(&self, pal_id: Option<PalId>, deleted: bool) {
        let _ = self.inner.changed.send(PalsChangedNotification { pal_id, deleted });
    }

    fn with_db<T>(&self, work: impl FnOnce(&mut PalDb) -> PalResult<T>) -> PalResult<T> {
        let mut guard: MutexGuard<'_, Option<PalDb>> = self.inner.db.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if guard.is_none() {
            *guard = Some(PalDb::open(&folder::pals_root(&self.inner.data_dir).join("pals.sqlite"))?);
        }
        match guard.as_mut() {
            Some(db) => work(db),
            None => Err(PalError::Internal("the Pals database did not open".into())),
        }
    }

    pub(crate) fn home(&self, id: PalId) -> PathBuf {
        folder::home(&self.inner.data_dir, id)
    }

    fn to_wire(&self, row: PalRow, threads: Vec<(ThreadId, LinkRole)>) -> Pal {
        let mut last_activity = None;
        for (thread_id, role) in &threads {
            // A night's review and regular-thread consultations are not the user's direct Pal activity.
            if matches!(role, LinkRole::Review | LinkRole::ThreadConsultation) {
                continue;
            }
            if let Ok(Some(thread)) = self.inner.store.thread_get(*thread_id) {
                last_activity = last_activity.max(Some(thread.updated_at));
            }
        }
        let consultation_thread_ids =
            threads.iter().filter(|(_, role)| *role == LinkRole::ThreadConsultation).map(|(thread_id, _)| *thread_id).collect();
        Pal {
            heartbeat: self.heartbeat_view(row.id).unwrap_or_else(|error| {
                tracing::warn!(%error,"heartbeat unavailable");
                None
            }),
            id: row.id,
            home_dir: self.home(row.id).to_string_lossy().into_owned(),
            profile: row.profile,
            version: row.version,
            status: row.status,
            built_in: row.built_in,
            hidden: row.hidden,
            pinned: row.pinned,
            canonical_thread_id: row.canonical_thread_id,
            review_thread_id: threads.iter().rev().find(|(_, role)| *role == LinkRole::Review).map(|(thread_id, _)| *thread_id),
            consultation_thread_ids,
            thread_ids: threads.into_iter().map(|(thread_id, _)| thread_id).collect(),
            attention: row.attention,
            created_at: row.created_at,
            updated_at: row.updated_at,
            last_activity_at: last_activity,
        }
    }

    pub(crate) fn get(&self, id: PalId) -> PalResult<Pal> {
        let (row, threads) = self.with_db(|db| Ok((db.get(id)?, db.threads(id)?)))?;
        Ok(self.to_wire(row, threads))
    }

    /// Every Pal, pinned first, then by last activity (newest first), with the presets.
    /// Creates the built-in Pal the first time.
    pub(crate) fn list(&self) -> PalResult<PalsListResult> {
        self.ensure_built_in()?;
        let rows = self.with_db(|db| {
            let mut out = Vec::new();
            for row in db.list()? {
                let threads = db.threads(row.id)?;
                out.push((row, threads));
            }
            Ok(out)
        })?;
        let mut pals: Vec<Pal> = rows.into_iter().map(|(row, threads)| self.to_wire(row, threads)).collect();
        pals.sort_by(|a, b| {
            b.pinned
                .cmp(&a.pinned)
                .then_with(|| b.last_activity_at.unwrap_or(b.created_at).cmp(&a.last_activity_at.unwrap_or(a.created_at)))
        });
        Ok(PalsListResult { pals, presets: presets::all(), active_consultations: Vec::new() })
    }

    /// The built-in Pal, Riri, is made once; deleting it is final (the upstream `.initial-companion` receipt).
    fn ensure_built_in(&self) -> PalResult<()> {
        if self.with_db(|db| db.meta(BUILT_IN_CREATED))?.is_some() {
            return Ok(());
        }
        let Some(preset) = presets::get(presets::BUILT_IN) else { return Ok(()) };
        let profile = PalProfile {
            name: preset.name,
            description: preset.description,
            avatar: preset.avatar,
            hue: preset.hue,
            soul: preset.soul,
            ..PalProfile::default()
        };
        match self.insert(profile, true, PalVersionSource::Create) {
            Ok(_) | Err(PalError::Conflict(_)) => {}
            Err(error) => return Err(error),
        }
        self.with_db(|db| db.set_meta(BUILT_IN_CREATED, &Utc::now().to_rfc3339()))
    }

    fn unique_name(&self, wanted: &str, except: Option<PalId>) -> PalResult<bool> {
        let taken = self.with_db(|db| db.list())?;
        Ok(!taken.iter().any(|row| Some(row.id) != except && row.profile.name.trim().eq_ignore_ascii_case(wanted.trim())))
    }

    fn insert(&self, profile: PalProfile, built_in: bool, source: PalVersionSource) -> PalResult<Pal> {
        check_profile(&profile)?;
        if !self.unique_name(&profile.name, None)? {
            return Err(PalError::Conflict(format!("A Pal named {} already exists. Pick another name.", profile.name.trim())));
        }
        let now = Utc::now();
        let row = PalRow {
            id: uuid::Uuid::now_v7(),
            status: PalStatus::Active,
            built_in,
            hidden: false,
            pinned: false,
            version: 1,
            canonical_thread_id: None,
            attention: None,
            avatar_revision: 0,
            created_at: now,
            updated_at: now,
            profile,
        };
        // The folder first: a Pal whose folder cannot be written is never created.
        let home = self.home(row.id);
        folder::write_profile(&home, &row.profile)?;
        if let Err(error) = self.with_db(|db| db.insert(&row, source)) {
            let _ = folder::remove(&self.inner.data_dir, row.id);
            return Err(error);
        }
        // A preset with a bundled portrait (Riri's) gets it as the uploaded avatar.
        if let PalAvatar::Preset { id } = &row.profile.avatar
            && let Some((mime, bytes)) = presets::image(id)
        {
            folder::write_avatar(&home, mime, bytes)?;
            let revision = self.with_db(|db| db.bump_avatar(row.id))?;
            let mut with_image = row.profile.clone();
            with_image.avatar = PalAvatar::Image { revision };
            return self.commit_version(row.id, None, with_image, source);
        }
        self.publish(Some(row.id), false);
        self.get(row.id)
    }

    pub(crate) fn create(&self, mut params: PalsCreateParams) -> PalResult<Pal> {
        if let Some(draft_id) = params.draft_id.take() {
            return self.create_from_draft(params, &draft_id);
        }
        let soul = if params.soul.trim().is_empty() { prompt::generated_soul(&params.name, &params.description) } else { params.soul };
        let profile = PalProfile {
            name: params.name.trim().to_owned(),
            description: params.description.trim().to_owned(),
            avatar: params.avatar.unwrap_or_default(),
            hue: params.hue,
            soul,
            user_context: params.user_context,
            system_prompt: String::new(),
            capabilities: params.capabilities.unwrap_or_default(),
        };
        if matches!(profile.avatar, PalAvatar::Image { .. }) {
            return Err(PalError::Invalid("Upload an image avatar after the Pal exists.".into()));
        }
        self.insert(profile, false, PalVersionSource::Create)
    }

    /// Apply an edit as a new version. The soul regenerates with the name and
    /// description while it is still the generated default.
    pub(crate) fn update(&self, params: PalsUpdateParams) -> PalResult<Pal> {
        let current = self.with_db(|db| db.get(params.pal_id))?;
        if current.version != params.expected_version {
            return Err(PalError::Conflict(format!(
                "This Pal changed since you opened it (version {}, you had {}). Reload and try again.",
                current.version, params.expected_version
            )));
        }
        let mut next = current.profile.clone();
        let was_generated = next.soul == prompt::generated_soul(&next.name, &next.description);
        if let Some(name) = params.name {
            next.name = name.trim().to_owned();
        }
        if let Some(description) = params.description {
            next.description = description.trim().to_owned();
        }
        if let Some(avatar) = params.avatar {
            if let PalAvatar::Image { .. } = avatar
                && !matches!(current.profile.avatar, PalAvatar::Image { .. })
            {
                return Err(PalError::Invalid("Upload the image with pals.avatar.set.".into()));
            }
            next.avatar = avatar;
        }
        if let Some(hue) = params.hue {
            next.hue = Some(hue);
        }
        let soul_given = params.soul.is_some();
        if let Some(soul) = params.soul {
            next.soul = soul;
        }
        if let Some(user_context) = params.user_context {
            next.user_context = user_context;
        }
        if let Some(system_prompt) = params.system_prompt {
            next.system_prompt = system_prompt;
        }
        if let Some(capabilities) = params.capabilities {
            next.capabilities = capabilities;
        }
        if !soul_given && was_generated {
            next.soul = prompt::generated_soul(&next.name, &next.description);
        }
        if next.soul.trim().is_empty() {
            next.soul = prompt::generated_soul(&next.name, &next.description);
        }
        check_profile(&next)?;
        if next.name.trim() != current.profile.name.trim() && !self.unique_name(&next.name, Some(params.pal_id))? {
            return Err(PalError::Conflict(format!("A Pal named {} already exists. Pick another name.", next.name.trim())));
        }
        self.commit_version(params.pal_id, Some(params.expected_version), next, PalVersionSource::Edit)
    }

    fn commit_version(&self, id: PalId, expected: Option<u32>, profile: PalProfile, source: PalVersionSource) -> PalResult<Pal> {
        let before = self.with_db(|db| db.get(id))?.version;
        let version = self.with_db(|db| db.write_version(id, expected, &profile, source))?;
        if version != before {
            folder::write_profile(&self.home(id), &profile)?;
            self.publish(Some(id), false);
        }
        self.get(id)
    }

    pub(crate) fn set_flags(&self, id: PalId, hidden: Option<bool>, pinned: Option<bool>) -> PalResult<Pal> {
        self.with_db(|db| db.set_flags(id, hidden, pinned))?;
        self.publish(Some(id), false);
        self.get(id)
    }

    pub(crate) fn set_status(&self, id: PalId, status: PalStatus) -> PalResult<Pal> {
        self.with_db(|db| db.set_status(id, status))?;
        self.publish(Some(id), false);
        self.get(id)
    }

    pub(crate) fn record_event(&self, id: PalId, kind: &str, detail: Option<&str>) {
        if let Err(error) = self.with_db(|db| db.event(id, kind, detail)) {
            tracing::warn!(pal_id = %id, %error, "could not record a Pal lifecycle event");
        }
    }

    pub(crate) fn duplicate(&self, id: PalId) -> PalResult<Pal> {
        let source = self.with_db(|db| db.get(id))?;
        if source.built_in {
            return Err(PalError::Invalid("The built-in Pal cannot be duplicated. Create a new Pal from its preset instead.".into()));
        }
        let mut profile = source.profile.clone();
        let base = format!("{} copy", source.profile.name.trim());
        let mut name = base.clone();
        let mut n = 2;
        while !self.unique_name(&name, None)? {
            name = format!("{base} {n}");
            n += 1;
        }
        profile.name = name.chars().take(PAL_NAME_MAX_CHARS).collect();
        let image = matches!(profile.avatar, PalAvatar::Image { .. });
        if image {
            profile.avatar = PalAvatar::default();
        }
        let copy = self.insert(profile, false, PalVersionSource::Duplicate)?;
        if image {
            folder::copy_avatar(&self.home(id), &self.home(copy.id))?;
            let revision = self.with_db(|db| db.bump_avatar(copy.id))?;
            let mut with_image = copy.profile.clone();
            with_image.avatar = PalAvatar::Image { revision };
            return self.commit_version(copy.id, None, with_image, PalVersionSource::Duplicate);
        }
        Ok(copy)
    }

    pub(crate) fn versions(&self, id: PalId) -> PalResult<Vec<PalVersionSummary>> {
        self.with_db(|db| db.versions(id))
    }

    pub(crate) fn avatar(&self, id: PalId) -> PalResult<PalAvatarImage> {
        let row = self.with_db(|db| db.get(id))?;
        let (mime, bytes) = folder::read_avatar(&self.home(id))?;
        Ok(PalAvatarImage { mime, data_base64: base64::engine::general_purpose::STANDARD.encode(bytes), revision: row.avatar_revision })
    }

    pub(crate) fn set_avatar(&self, id: PalId, expected_version: u32, mime: &str, data_base64: &str) -> PalResult<Pal> {
        let current = self.with_db(|db| db.get(id))?;
        if current.version != expected_version {
            return Err(PalError::Conflict("This Pal changed since you opened it. Reload and try again.".into()));
        }
        if data_base64.len() > PAL_AVATAR_MAX_BYTES / 3 * 4 + 8 {
            return Err(PalError::Invalid("The image is larger than 5 MB. Crop or shrink it first.".into()));
        }
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(data_base64.trim())
            .map_err(|_| PalError::Invalid("The image data is not valid base64.".into()))?;
        if bytes.is_empty() || bytes.len() > PAL_AVATAR_MAX_BYTES {
            return Err(PalError::Invalid("The image must be under 5 MB.".into()));
        }
        let matches = match mime {
            "image/png" => bytes.starts_with(b"\x89PNG\r\n\x1a\n"),
            "image/jpeg" => bytes.starts_with(&[0xFF, 0xD8, 0xFF]),
            "image/webp" => bytes.len() > 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP",
            _ => return Err(PalError::Invalid("Use a PNG, JPEG or WebP image.".into())),
        };
        if !matches {
            return Err(PalError::Invalid(format!("The file is not a {mime} image.")));
        }
        folder::write_avatar(&self.home(id), mime, &bytes)?;
        let revision = self.with_db(|db| db.bump_avatar(id))?;
        let mut next = current.profile.clone();
        next.avatar = PalAvatar::Image { revision };
        self.commit_version(id, Some(expected_version), next, PalVersionSource::Edit)
    }

    pub(crate) fn link(&self, id: PalId, thread_id: ThreadId, role: LinkRole) -> PalResult<()> {
        self.with_db(|db| db.link(id, thread_id, role))?;
        self.publish(Some(id), false);
        Ok(())
    }

    pub(crate) fn unlink(&self, thread_id: ThreadId) -> PalResult<()> {
        let pal = self.with_db(|db| {
            let pal = db.link_of(thread_id)?;
            db.unlink(thread_id)?;
            Ok(pal)
        })?;
        if let Some((pal_id, _)) = pal {
            self.publish(Some(pal_id), false);
        }
        Ok(())
    }

    pub(crate) fn consultation_ids(&self) -> PalResult<std::collections::HashSet<ThreadId>> {
        if !self.db_available() {
            return Ok(Default::default());
        }
        self.with_db(|db| db.consultation_ids())
    }

    fn db_available(&self) -> bool {
        let path = folder::pals_root(&self.inner.data_dir).join("pals.sqlite");
        let opened = self.inner.db.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).is_some();
        opened || path.exists()
    }

    /// The Pal a thread belongs to, and its role. `None` for an ordinary thread, and
    /// whenever the Pals database cannot be read (a thread is never blocked by it).
    pub(crate) fn link_of(&self, thread_id: ThreadId) -> Option<(PalId, LinkRole)> {
        if !self.db_available() {
            return None;
        }
        match self.with_db(|db| db.link_of(thread_id)) {
            Ok(link) => link,
            Err(error) => {
                tracing::warn!(%thread_id, %error, "could not read the thread's Pal link");
                None
            }
        }
    }

    pub(crate) fn thread_consultation_lane(
        &self,
        parent_thread_id: ThreadId,
        pal_id: PalId,
    ) -> PalResult<Option<(ThreadId, koko_protocol::EventSeq)>> {
        if !self.db_available() {
            return Ok(None);
        }
        self.with_db(|db| db.thread_consultation_lane(parent_thread_id, pal_id))
    }

    pub(crate) fn set_thread_consultation_lane(
        &self,
        parent_thread_id: ThreadId,
        pal_id: PalId,
        lane_thread_id: ThreadId,
        last_seen_seq: koko_protocol::EventSeq,
    ) -> PalResult<()> {
        self.with_db(|db| db.set_thread_consultation_lane(parent_thread_id, pal_id, lane_thread_id, last_seen_seq))
    }

    pub(crate) fn update_thread_consultation_seen(
        &self,
        parent_thread_id: ThreadId,
        pal_id: PalId,
        last_seen_seq: koko_protocol::EventSeq,
    ) -> PalResult<()> {
        self.with_db(|db| db.update_thread_consultation_seen(parent_thread_id, pal_id, last_seen_seq))
    }

    pub(crate) fn delete_thread_consultations_for_parent(&self, parent_thread_id: ThreadId) -> PalResult<Vec<ThreadId>> {
        if !self.db_available() {
            return Ok(Vec::new());
        }
        self.with_db(|db| db.delete_thread_consultations_for_parent(parent_thread_id))
    }

    pub(crate) fn threads(&self, id: PalId) -> PalResult<Vec<(ThreadId, LinkRole)>> {
        self.with_db(|db| db.threads(id))
    }

    /// Remove the Pal's rows, memory index and folder. Threads are the caller's.
    pub(crate) fn forget(&self, id: PalId) -> PalResult<()> {
        if let Err(error) = self.inner.memory.clear(MemoryScope::Pal { pal_id: id }) {
            tracing::warn!(pal_id = %id, %error, "could not clear a deleted Pal's memory index");
        }
        self.with_db(|db| db.delete(id))?;
        folder::remove(&self.inner.data_dir, id)?;
        self.publish(Some(id), true);
        Ok(())
    }

    /// Bring hand edits of the Pal's folder in as a new version (the upstream folder sync).
    /// An over-limit or unreadable file keeps the stored profile and is reported.
    fn sync_folder(&self, row: &PalRow) -> PalRow {
        let home = self.home(row.id);
        match folder::read_overrides(&home, &row.profile) {
            Ok(next) if next != row.profile => match self.commit_version(row.id, Some(row.version), next, PalVersionSource::Folder) {
                Ok(_) => self.with_db(|db| db.get(row.id)).unwrap_or_else(|_| row.clone()),
                Err(error) => {
                    tracing::warn!(pal_id = %row.id, %error, "could not apply the Pal's folder edits");
                    row.clone()
                }
            },
            Ok(_) => {
                if !home.join(folder::SOUL_FILE).exists()
                    && let Err(error) = folder::write_profile(&home, &row.profile)
                {
                    tracing::warn!(pal_id = %row.id, %error, "could not seed the Pal's folder");
                }
                row.clone()
            }
            Err(error) => {
                self.record_event(row.id, "folder_refused", Some(&error.to_string()));
                tracing::warn!(pal_id = %row.id, %error, "kept the stored Pal profile; the folder edit was refused");
                row.clone()
            }
        }
    }

    /// The prompt a new session of a Pal thread receives, with folder edits applied first
    /// and a runtime snapshot recorded. `None` for a thread that is not a Pal's.
    /// `browser`: the session has the browser tools.
    pub(crate) fn session_prompt(&self, thread_id: ThreadId, browser: bool) -> Option<SessionPrompt> {
        let (pal_id, role) = self.link_of(thread_id)?;
        let shape = match role {
            LinkRole::Group => {
                let group = self.group_of_lane(thread_id);
                let instructions = group.as_ref().and_then(|group| rounds::group_instructions(&group.group_prompt));
                PromptShape { shared: group.is_some(), browser, instructions, ..Default::default() }
            }
            LinkRole::Channel => {
                // A chat lane whose row is gone (its connection was deleted) is treated as shared.
                let lane = self.channel_lane_of_thread(thread_id);
                let shared = lane.as_ref().is_none_or(|lane| lane.shared);
                let provider = lane.and_then(|lane| self.channel_row(lane.channel_id).ok()).map(|row| row.provider);
                PromptShape {
                    shared,
                    guests: shared,
                    browser,
                    instructions: provider.map(|provider| channels::channel_instructions(provider, shared)),
                    ..Default::default()
                }
            }
            LinkRole::ThreadConsultation => PromptShape {
                browser,
                instructions: Some(prompt::thread_consultation_instructions()),
                consultation: true,
                ..Default::default()
            },
            _ => PromptShape { browser, ..Default::default() },
        };
        match self.build_session_prompt(pal_id, thread_id, &shape) {
            Ok(prompt) => Some(prompt),
            Err(error) => {
                tracing::warn!(%pal_id, %thread_id, %error, "could not build the Pal prompt");
                None
            }
        }
    }

    /// `shape.shared` is set for a conversation others speak in (a group chat, a shared chat
    /// app lane): the "About you" index is withheld there. `shape.instructions` adds the
    /// group's or the chat app's block.
    fn build_session_prompt(&self, pal_id: PalId, thread_id: ThreadId, shape: &PromptShape) -> PalResult<SessionPrompt> {
        let row = self.with_db(|db| db.get(pal_id))?;
        let row = self.sync_folder(&row);
        let roster = self.with_db(|db| db.list())?;
        let roster = roster
            .into_iter()
            .filter(|other| other.id != pal_id && other.status == PalStatus::Active)
            .map(|other| prompt::Teammate {
                id: other.id,
                name: other.profile.name,
                description: other.profile.description,
                thread_id: other.canonical_thread_id,
            })
            .collect();
        let memory = if row.profile.capabilities.memory {
            let block =
                if shape.shared { self.inner.memory.shared_prompt_block(pal_id) } else { self.inner.memory.prompt_block(pal_id, true) };
            match block {
                Ok(block) => Some(block),
                Err(error) => {
                    tracing::warn!(%pal_id, %error, "could not read the Pal's memory index");
                    None
                }
            }
        } else {
            None
        };
        let home = self.home(pal_id);
        let mut capabilities = row.profile.capabilities.clone();
        let roster = if shape.consultation {
            capabilities.tasks = false;
            capabilities.automations = false;
            Vec::new()
        } else {
            roster
        };
        let input = prompt::PromptInput {
            name: row.profile.name.clone(),
            description: row.profile.description.clone(),
            soul: row.profile.soul.clone(),
            user_context: row.profile.user_context.clone(),
            system_prompt: row.profile.system_prompt.clone(),
            capabilities,
            home_dir: home.to_string_lossy().into_owned(),
            roster,
            skills: folder::own_skills(&home),
            browser: shape.browser,
            guests: shape.guests,
            memory,
            group_instructions: shape.instructions.clone(),
        };
        let text = prompt::build(&input);
        let identity = if row.profile.soul.trim().is_empty() {
            prompt::default_identity(&row.profile.name, &row.profile.description)
        } else {
            row.profile.soul.clone()
        };
        self.with_db(|db| db.snapshot(pal_id, thread_id, row.version, &hash(&identity), &hash(&row.profile.user_context), "applied"))?;
        Ok(SessionPrompt { text })
    }

    /// Whether Pal sessions of this thread are offered the memory tool.
    pub(crate) fn memory_enabled(&self, pal_id: PalId) -> bool {
        self.with_db(|db| db.get(pal_id)).is_ok_and(|row| row.profile.capabilities.memory)
    }

    /// Whether this conversation may use the browser tools: a Pal's switch decides for all of its conversations.
    pub(crate) fn browser_allowed(&self, thread_id: ThreadId) -> bool {
        self.link_of(thread_id)
            .is_none_or(|(pal_id, _)| self.with_db(|db| db.get(pal_id)).is_ok_and(|row| row.profile.capabilities.browser))
    }

    /// Run the `koko_memory` tool for a Pal thread.
    pub(crate) fn memory_tool(&self, thread_id: ThreadId, arguments: serde_json::Value) -> PalResult<serde_json::Value> {
        let (pal_id, _) = self.link_of(thread_id).ok_or_else(|| PalError::Invalid("Memory belongs to Pal conversations.".into()))?;
        if !self.memory_enabled(pal_id) {
            return Err(PalError::Invalid("Memory is off for this Pal. The user can turn it on in the Pal's settings.".into()));
        }
        let mut ctx = MemoryToolContext::owner(pal_id, thread_id);
        let access = self.channel_turn_access(thread_id);
        ctx.guest = access.guest;
        ctx.user_scope = access.user_scope;
        self.inner.memory.execute_tool(&ctx, arguments).map_err(|error| PalError::Invalid(error.to_string()))
    }

    /// The memory scopes clients can browse: About you, then each Pal.
    pub(crate) fn memory_scopes(&self) -> PalResult<Vec<koko_protocol::MemoryScopeInfo>> {
        let rows = self.with_db(|db| db.list())?;
        let names: Vec<(PalId, String, bool)> =
            rows.into_iter().map(|row| (row.id, row.profile.name, row.profile.capabilities.memory)).collect();
        Ok(self.inner.memory.scopes(&names)?)
    }

    /// The capabilities a new canonical thread starts with.
    pub(crate) fn capabilities(&self, id: PalId) -> PalResult<PalCapabilities> {
        Ok(self.with_db(|db| db.get(id))?.profile.capabilities)
    }

    /// Record why the Pal needs the user (or clear it with `None`). Only blockers the user
    /// can act on raise it (the upstream `botAttentionServiceCore.ts`).
    pub(crate) fn set_attention(&self, id: PalId, message: Option<&str>) {
        let attention = message.and_then(|message| {
            attention_reason(message).map(|reason| koko_protocol::PalAttention { reason, message: message.to_owned(), at: Utc::now() })
        });
        if let Err(error) = self.with_db(|db| db.set_attention(id, attention.as_ref())) {
            tracing::warn!(pal_id = %id, %error, "could not record why the Pal needs attention");
            return;
        }
        self.publish(Some(id), false);
    }

    pub(crate) fn status(&self, id: PalId) -> Option<PalStatus> {
        self.with_db(|db| db.get(id)).ok().map(|row| row.status)
    }
}

#[cfg(test)]
#[path = "pals_tests.rs"]
mod tests;
