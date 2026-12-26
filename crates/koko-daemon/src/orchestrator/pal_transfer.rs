// Portions adapted from Apache-2.0 licensed upstream work, Copyright 2026 XD Inc. See third_party/pals-upstream/. Modified for Koko.

//! Pal packages and moves that need threads and schedules (#248).
//!
//! **Packages.** A Pal's routines are schedules kept in its conversation, so export reads them
//! here and install and update add them here: always switched off, in the Pal's canonical
//! conversation, for the user to turn on (the upstream package routines carry
//! `enabledByDefault: false`).
//!
//! **Moving a Pal** (the upstream home transfer, `companion-cloud`). `pals.move` runs on the Pal's
//! home computer:
//!
//! 1. Refused when the Pal changed since the user looked (`expected_version`), when it is the
//!    built-in Pal, when the target is this computer, not a member, offline or too old
//!    ([`features::PALS_TRANSFER_V1`]).
//! 2. The Pal is paused, so no turn runs while it travels, and packaged fully: profile, what it
//!    knows about the user, memory entries, skills, avatar and routines (with the user's
//!    on/off choices), plus its package origin. A thread move needs the project's repository on
//!    the target, and a Pal's conversation lives in free chat, so the conversation does not
//!    travel as a thread: the latest [`PAL_TRANSFER_CARRY_OVER_MESSAGES`] messages, at most
//!    [`PAL_TRANSFER_CARRY_OVER_BYTES`], go along as a carry-over (the upstream rotation handoff).
//! 3. The target makes the Pal (`peer.pals.adopt`), opens its new conversation and seeds its
//!    first turn with the carry-over, in the provider's copy only.
//! 4. Only after the target confirmed, and only while the Pal is still the version that was
//!    packaged, the Pal is removed here: its routines are deleted and its conversations stay as
//!    ordinary chats. A failure before that leaves the Pal here as it was.
//!
//! Whatever a budget or a rule left out comes back as gaps, from both computers. The target
//! answers a repeated move (a lost answer) with the Pal it made, and refuses a move of an older
//! version than one it already took.

use std::collections::HashSet;
use std::sync::{LazyLock, Mutex};

use anyhow::Result;
use koko_protocol::methods::{Method, PeerPalsAdopt};
use koko_protocol::*;

use super::Orchestrator;
use super::remote_delegation::{CallFailure, RemoteTarget};
use crate::pals::PalError;
use crate::pals::package::{self, PackageUse};

/// Pals being moved from this computer right now.
static MOVING: LazyLock<Mutex<HashSet<PalId>>> = LazyLock::new(Mutex::default);

/// Holds a Pal's place in [`MOVING`] until dropped.
struct MoveGuard(PalId);

impl MoveGuard {
    fn take(id: PalId) -> Option<Self> {
        let mut moving = MOVING.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        moving.insert(id).then_some(Self(id))
    }
}

impl Drop for MoveGuard {
    fn drop(&mut self) {
        MOVING.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).remove(&self.0);
    }
}

fn gap(kind: PalGapKind, item: impl Into<String>, reason: impl Into<String>) -> PalTransferGap {
    PalTransferGap { kind, item: item.into(), reason: reason.into() }
}

fn invalid(message: impl Into<String>) -> anyhow::Error {
    PalError::Invalid(message.into()).into()
}

fn has_feature(features: &Option<Vec<String>>, feature: &str) -> bool {
    features.as_ref().is_some_and(|list| list.iter().any(|listed| listed == feature))
}

/// The carry-over preamble, after the upstream rebuild note (`agentHandoff.ts`).
fn carry_over_note(from: &str, body: &str) -> String {
    format!(
        "[Pal moved · internal context]\nYou moved to this computer from {from}. Below is a compact carry-over of the most recent \
         conversation; the earlier conversation stays on {from}. Continue naturally in the first person, and do not mention this \
         note to the user.\n\n{body}\n\n== End of carry-over note; the user's new message follows =="
    )
}

fn transfer_key(id: uuid::Uuid) -> String {
    format!("pal_transfer:{id}")
}

fn adopted_key(source: PalId) -> String {
    format!("pal_adopted:{source}")
}

impl Orchestrator {
    /// The Pal's routines: the schedules kept in one of its conversations.
    fn pal_schedules(&self, pal_id: PalId) -> Result<Vec<Schedule>> {
        let threads: HashSet<ThreadId> = self.inner.pals.threads(pal_id)?.into_iter().map(|(thread_id, _)| thread_id).collect();
        Ok(self
            .inner
            .store
            .schedules_list(None)?
            .into_iter()
            .filter(|schedule| schedule.repo.is_none() && schedule.thread_id.is_some_and(|thread_id| threads.contains(&thread_id)))
            .collect())
    }

    /// The Pal's routines as a package carries them. A schedule still waiting for its approval
    /// travels switched off.
    fn pal_routines(&self, pal_id: PalId) -> Result<Vec<PalPackageRoutine>> {
        Ok(self
            .pal_schedules(pal_id)?
            .into_iter()
            .map(|schedule| PalPackageRoutine {
                enabled: schedule.enabled && schedule.proposal.as_ref().is_none_or(|proposal| proposal.approved()),
                name: schedule.name,
                prompt: schedule.prompt,
                timing: schedule.timing,
                time_zone: schedule.time_zone,
            })
            .collect())
    }

    /// Add routines to the Pal's conversation. `keep_enabled` keeps each routine's own switch
    /// (a move); otherwise every routine is off (a package).
    async fn add_pal_routines(&self, pal_id: PalId, routines: &[PalPackageRoutine], keep_enabled: bool) -> (u32, Vec<PalTransferGap>) {
        if routines.is_empty() {
            return (0, Vec::new());
        }
        let thread = match self.pal_open(pal_id).await {
            Ok(opened) => match self.inner.store.thread_get(opened.thread_id) {
                Ok(Some(thread)) => thread,
                Ok(None) => return (0, routine_gaps(routines, "The Pal's conversation could not be read.".into())),
                Err(error) => return (0, routine_gaps(routines, format!("The Pal's conversation could not be read: {error}."))),
            },
            Err(error) => return (0, routine_gaps(routines, format!("The Pal's conversation could not be opened: {error}."))),
        };
        let (mut added, mut gaps) = (0, Vec::new());
        for routine in routines {
            let draft = ScheduleDraft {
                name: routine.name.clone(),
                prompt: routine.prompt.clone(),
                pre_run_check: None,
                script: None,
                project_id: thread.project_id,
                provider: thread.provider.clone(),
                model: thread.model.clone(),
                effort: thread.effort.clone(),
                permission_mode: Some(PermissionMode::Supervised),
                machine: ScheduleMachine::Home,
                timing: routine.timing.clone(),
                time_zone: routine.time_zone.clone(),
                thread_policy: ScheduleThreadPolicy::Continue,
                delivery: ScheduleDelivery::Queue,
                missed: ScheduleMissed::default(),
                enabled: keep_enabled && routine.enabled,
            };
            let made = self.schedule_create(draft).and_then(|schedule| {
                self.schedule_keep_thread(SchedulesKeepThreadParams {
                    id: schedule.id,
                    thread_id: Some(thread.id),
                    machine_id: String::new(),
                })
            });
            match made {
                Ok(_) => added += 1,
                Err(error) => gaps.push(gap(PalGapKind::Routine, routine.name.clone(), format!("It was not added: {error}."))),
            }
        }
        (added, gaps)
    }

    /// `pals.packages.export`.
    pub(crate) fn pal_package_export(&self, params: PalsPackagesExportParams) -> Result<PalsPackagesExportResult> {
        let routines = self.pal_routines(params.pal_id)?;
        let (built, gaps) = self.inner.pals.build_package(
            params.pal_id,
            params.include_memory,
            params.include_user_context,
            routines,
            PackageUse::Package,
        )?;
        let text = serde_json::to_string_pretty(&built)?;
        if text.len() > PAL_PACKAGE_MAX_BYTES {
            return Err(invalid(format!("The package would be {} bytes; the limit is {PAL_PACKAGE_MAX_BYTES}.", text.len())));
        }
        // Read back as an install would, so an export is always installable.
        let parsed = package::parse_package(built.clone(), PackageUse::Package)?;
        Ok(PalsPackagesExportResult {
            file_name: package::package_file_name(&built.name),
            package: text,
            summary: package::summarize(&parsed, None),
            gaps,
        })
    }

    /// `pals.packages.install`: a new Pal, its routines off.
    pub(crate) async fn pal_package_install(&self, params: PalsPackagesInstallParams) -> Result<PalsPackagesInstallResult> {
        let parsed = package::parse_package_text(&params.package, PackageUse::Package)?;
        let installed = self.inner.pals.install_parsed(&parsed, PackageUse::Package, None)?;
        let mut gaps = installed.gaps;
        let (routines_added, routine_gaps) = self.add_pal_routines(installed.pal.id, &installed.routines, false).await;
        gaps.extend(routine_gaps);
        Ok(PalsPackagesInstallResult {
            pal: self.inner.pals.get(installed.pal.id)?,
            routines_added,
            welcome: parsed.manifest.welcome.clone(),
            gaps,
        })
    }

    /// `pals.packages.update`: what the user changed stays; new routines arrive off.
    pub(crate) async fn pal_package_update(&self, params: PalsPackagesUpdateParams) -> Result<PalsPackagesUpdateResult> {
        let parsed = package::parse_package_text(&params.package, PackageUse::Package)?;
        let updated = self.inner.pals.update_parsed(params.pal_id, &parsed)?;
        let mut gaps = updated.gaps;
        let (routines_added, routine_gaps) = self.add_pal_routines(params.pal_id, &updated.new_routines, false).await;
        gaps.extend(routine_gaps);
        Ok(PalsPackagesUpdateResult {
            pal: self.inner.pals.get(params.pal_id)?,
            package_version: updated.package_version,
            updated: updated.updated,
            kept: updated.kept,
            routines_added,
            gaps,
        })
    }

    /// The latest messages of `thread_id` for the new home, oldest first, within the budgets,
    /// and how many messages it holds.
    fn pal_carry_over(
        &self,
        thread_id: ThreadId,
        pal_name: &str,
        from: &str,
        gaps: &mut Vec<PalTransferGap>,
    ) -> Result<(Option<String>, u32)> {
        let events = self.inner.store.events_for_thread_recent(thread_id, 1000)?;
        let mut messages: Vec<String> = Vec::new();
        for entry in koko_store::project_transcript(&events) {
            let (who, text, at) = match entry {
                TranscriptEntry::User { message, at, .. } => ("User", message.plain_text(), at),
                TranscriptEntry::Assistant { text, at, complete: true, .. } => (pal_name, text, at),
                _ => continue,
            };
            let text = crate::thread_export::scrub_secrets(text.trim());
            if text.is_empty() {
                continue;
            }
            messages.push(format!("{who} ({}): {text}", at.format("%Y-%m-%d %H:%M UTC")));
        }
        if messages.is_empty() {
            return Ok((None, 0));
        }
        let total = messages.len();
        let mut kept: Vec<String> = Vec::new();
        let mut bytes = 0;
        for message in messages.into_iter().rev().take(PAL_TRANSFER_CARRY_OVER_MESSAGES) {
            if bytes + message.len() + 2 > PAL_TRANSFER_CARRY_OVER_BYTES {
                if kept.is_empty() {
                    // One long message: its start, cut at a character boundary.
                    let mut end = PAL_TRANSFER_CARRY_OVER_BYTES.saturating_sub(4);
                    while !message.is_char_boundary(end) {
                        end -= 1;
                    }
                    kept.push(format!("{}…", &message[..end]));
                }
                break;
            }
            bytes += message.len() + 2;
            kept.push(message);
        }
        kept.reverse();
        if kept.len() < total {
            gaps.push(gap(
                PalGapKind::Conversation,
                "conversation",
                format!("The latest {} of {total} messages were carried over; the rest stay in the conversation on {from}.", kept.len()),
            ));
        }
        let count = kept.len() as u32;
        Ok((Some(carry_over_note(from, &kept.join("\n\n"))), count))
    }

    fn transfer_heartbeat_guide(&self, pal: &Pal, target: &RemoteTarget) -> Result<Option<String>> {
        let guide = self.pals().heartbeat_guide(pal.id)?;
        if (pal.heartbeat.is_some() || guide.is_some()) && !has_feature(&target.features, features::PALS_TRANSFER_HEARTBEAT_V1) {
            return Err(invalid(format!("Update Koko on {} to move this Pal with its heartbeat.", target.name)));
        }
        if guide.as_deref().and_then(crate::pal_memory::secrets::find_secret).is_some() {
            return Err(invalid("Remove credentials from HEARTBEAT.md before moving this Pal."));
        }
        Ok(guide)
    }

    /// `pals.move`: hand the Pal to another computer, then remove it here.
    pub(crate) async fn pal_move(&self, params: PalsMoveParams) -> Result<PalsMoveResult> {
        let hub = self.remote_hub().ok_or_else(|| invalid("Turn on the machine network to move a Pal."))?.clone();
        if params.machine_id == hub.self_id() {
            return Err(invalid("This Pal already lives on this computer."));
        }
        let target =
            hub.target(&params.machine_id).ok_or_else(|| invalid("That computer is no longer in your network. Choose another one."))?;
        if target.features.is_some() && !has_feature(&target.features, features::PALS_TRANSFER_V1) {
            return Err(invalid(format!("Update Koko on {} to move Pals there.", target.name)));
        }
        if !target.online {
            return Err(invalid(format!("{} is offline. Move the Pal when it is back.", target.name)));
        }
        let pal = self.inner.pals.get(params.pal_id)?;
        if pal.version != params.expected_version {
            return Err(PalError::Conflict(format!(
                "{} changed since you opened it (version {}, you had {}). Reload and try again.",
                pal.profile.name, pal.version, params.expected_version
            ))
            .into());
        }
        if pal.built_in {
            return Err(invalid("The built-in Pal stays on each computer. Export it as a package to bring a copy."));
        }
        if pal.status == PalStatus::Deleting {
            return Err(invalid("This Pal is being deleted."));
        }
        // Reject an incompatible move before pausing any running turns.
        self.transfer_heartbeat_guide(&pal, &target)?;
        let _guard = MoveGuard::take(pal.id).ok_or_else(|| invalid(format!("{} is already moving.", pal.profile.name)))?;
        let before = pal.status;
        if before != PalStatus::Paused {
            self.pal_lifecycle(pal.id, PalLifecycleAction::Pause).await?;
        }
        let outcome = self.pal_move_paused(&pal, &target, hub.self_name()).await;
        if outcome.is_err()
            && before != PalStatus::Paused
            && let Err(error) = self.inner.pals.set_status(pal.id, before)
        {
            tracing::warn!(pal_id = %pal.id, %error, "could not wake a Pal after a failed move");
        }
        outcome
    }

    async fn pal_move_paused(&self, pal: &Pal, target: &RemoteTarget, from_name: String) -> Result<PalsMoveResult> {
        let target_id = &target.id;
        let target_name = &target.name;
        let hub = self.remote_hub().ok_or_else(|| invalid("Turn on the machine network to move a Pal."))?.clone();
        let routines = self.pal_routines(pal.id)?;
        let schedules = self.pal_schedules(pal.id)?;
        let (built, mut gaps) = self.inner.pals.build_package(pal.id, true, true, routines, PackageUse::Transfer)?;
        // The version that was packaged: folder edits may have made a new one just now.
        let packaged = self.inner.pals.get(pal.id)?;
        let (carry_over, carried_messages) = match pal.canonical_thread_id {
            Some(thread_id) => self.pal_carry_over(thread_id, &pal.profile.name, &from_name, &mut gaps)?,
            None => (None, 0),
        };
        // Settings or a guide may have been added during the pause.
        let heartbeat_guide = self.transfer_heartbeat_guide(&packaged, target)?;
        let has_heartbeat = packaged.heartbeat.is_some() || heartbeat_guide.is_some();
        let params = PeerPalsAdoptParams {
            heartbeat_guide: heartbeat_guide.clone(),
            transfer_id: uuid::Uuid::now_v7(),
            source_pal_id: pal.id,
            heartbeat: packaged.heartbeat.as_ref().map(|h| koko_protocol::PalHeartbeat {
                interval_minutes: h.interval_minutes,
                quiet_start: h.quiet_start,
                quiet_end: h.quiet_end,
                intentions: h.intentions.clone(),
                ..Default::default()
            }),
            source_version: packaged.version,
            versions: self.inner.pals.versions(pal.id)?,
            package: built,
            package_origin: self.inner.pals.package_origin(pal.id),
            carry_over,
            carried_messages,
            from_name,
        };
        let value = serde_json::to_value(params)?;
        let adopted: PeerPalsAdoptResult = match hub.call(target_id, PeerPalsAdopt::NAME, value).await {
            Ok(value) => serde_json::from_value(value)?,
            Err(CallFailure::Offline(_)) => return Err(invalid(format!("{target_name} did not answer. {} stays here.", pal.profile.name))),
            Err(CallFailure::Gone(reason)) => return Err(invalid(reason)),
            Err(CallFailure::Remote(error)) if error.code == codes::METHOD_NOT_FOUND => {
                return Err(invalid(format!("Update Koko on {target_name} to move Pals there.")));
            }
            Err(CallFailure::Remote(error)) if error.code == codes::CONFLICT => return Err(PalError::Conflict(error.message).into()),
            Err(CallFailure::Remote(error)) => return Err(invalid(error.message)),
        };
        if has_heartbeat && !adopted.heartbeat_imported {
            return Err(PalError::Conflict(format!(
                "{target_name} made a copy without confirming the heartbeat settings. The original stays here. Check both copies before retrying."
            )).into());
        }
        gaps.extend(adopted.gaps);
        // Removed here only while it is still what was packaged.
        let now = self.inner.pals.get(pal.id)?;
        if now.version != packaged.version
            || now.heartbeat.as_ref().map(|h| h.revision) != packaged.heartbeat.as_ref().map(|h| h.revision)
            || self.pals().heartbeat_guide(pal.id)? != heartbeat_guide
        {
            return Err(PalError::Conflict(format!(
                "{} changed while it was moving, so it stays here. The copy on {target_name} has the version from before the change.",
                pal.profile.name
            ))
            .into());
        }
        for schedule in schedules {
            if let Err(error) = self.schedule_delete(SchedulesDeleteParams { id: schedule.id, sessions: Default::default() }).await {
                tracing::warn!(pal_id = %pal.id, schedule_id = %schedule.id, %error, "could not remove a moved Pal's routine");
                gaps.push(gap(PalGapKind::Routine, schedule.name, format!("It is still on this computer too: {error}.")));
            }
        }
        let kept_thread_id = pal.canonical_thread_id;
        self.pal_delete(PalsDeleteParams { pal_id: pal.id, confirm: true, keep_threads: true }).await?;
        Ok(PalsMoveResult {
            machine_id: target_id.to_string(),
            machine_name: target_name.to_string(),
            pal_id: adopted.pal_id,
            thread_id: adopted.thread_id,
            carried_messages,
            kept_thread_id,
            gaps,
        })
    }

    /// `peer.pals.adopt`: machine `from` hands this one a Pal to keep.
    pub(crate) async fn peer_pals_adopt(&self, from: &str, params: PeerPalsAdoptParams) -> Result<PeerPalsAdoptResult, RpcError> {
        let rpc = |error: anyhow::Error| match error.downcast::<PalError>() {
            Ok(PalError::Conflict(detail)) => RpcError::new(codes::CONFLICT, detail),
            Ok(PalError::Invalid(detail)) => RpcError::invalid_params(detail),
            Ok(PalError::NotFound(detail)) => RpcError::new(codes::NOT_FOUND, detail),
            Ok(PalError::Internal(detail)) => RpcError::internal(detail),
            Err(error) => RpcError::internal(error.to_string()),
        };
        let pals = &self.inner.pals;
        // A repeat of a move this computer already took.
        if let Some(existing) = pals.transfer_meta(&transfer_key(params.transfer_id)).map_err(|error| rpc(error.into()))?
            && let Ok(pal_id) = existing.parse::<PalId>()
            && let Ok(pal) = pals.get(pal_id)
        {
            return Ok(PeerPalsAdoptResult {
                pal_id,
                heartbeat_imported: pal.heartbeat.is_some(),
                thread_id: pal.canonical_thread_id,
                gaps: Vec::new(),
            });
        }
        if let Some(taken) = pals.transfer_meta(&adopted_key(params.source_pal_id)).map_err(|error| rpc(error.into()))?
            && let Ok(version) = taken.parse::<u32>()
            && params.source_version < version
        {
            return Err(RpcError::new(
                codes::CONFLICT,
                format!("This computer already took a newer version of {} (version {version}).", params.package.name),
            ));
        }
        let from_name = if params.from_name.trim().is_empty() {
            self.remote_hub().and_then(|hub| hub.target(from)).map(|target| target.name).unwrap_or_else(|| from.to_string())
        } else {
            params.from_name.clone()
        };
        let parsed = package::parse_package(params.package, PackageUse::Transfer).map_err(|error| rpc(error.into()))?;
        let installed = pals.install_parsed(&parsed, PackageUse::Transfer, params.package_origin).map_err(|error| rpc(error.into()))?;
        let pal_id = installed.pal.id;
        let mut gaps = installed.gaps;
        let mut heartbeat_imported = false;
        let has_heartbeat = params.heartbeat.is_some() || params.heartbeat_guide.is_some();
        if has_heartbeat {
            // A hand-written guide may predate the first time heartbeat was configured.
            let h = params.heartbeat.unwrap_or_else(|| PalHeartbeat { interval_minutes: 60, quiet_end: 8, ..Default::default() });
            let message = match pals.import_heartbeat(pal_id, h, params.heartbeat_guide.as_deref()) {
                Ok(()) => {
                    heartbeat_imported = true;
                    "Review the saved ideas before enabling heartbeat on this computer.".to_owned()
                }
                Err(error) => format!("Could not import heartbeat preferences: {error}."),
            };
            gaps.push(gap(PalGapKind::Routine, "Heartbeat", message));
        }
        let thread_id = match self.pal_open(pal_id).await {
            Ok(opened) => {
                if let Some(text) = params.carry_over.filter(|text| text.len() <= PAL_TRANSFER_CARRY_OVER_BYTES + 1024)
                    && let Err(error) = self.seed_next_turn(opened.thread_id, text)
                {
                    gaps.push(gap(PalGapKind::Conversation, "carry-over", format!("It could not be saved: {error}.")));
                }
                Some(opened.thread_id)
            }
            Err(error) => {
                if params.carried_messages > 0 {
                    gaps.push(gap(PalGapKind::Conversation, "carry-over", format!("The new conversation could not start: {error}.")));
                }
                None
            }
        };
        let (_, routine_gaps) = self.add_pal_routines(pal_id, &installed.routines, !has_heartbeat || heartbeat_imported).await;
        gaps.extend(routine_gaps);
        let detail = format!("from {from_name}, {} earlier versions", params.versions.len());
        pals.record_event(pal_id, "moved_here", Some(&detail));
        let saved = pals
            .set_transfer_meta(&transfer_key(params.transfer_id), &pal_id.to_string())
            .and_then(|()| pals.set_transfer_meta(&adopted_key(params.source_pal_id), &params.source_version.to_string()));
        if let Err(error) = saved {
            tracing::warn!(%pal_id, %error, "could not record a Pal move");
        }
        Ok(PeerPalsAdoptResult { pal_id, heartbeat_imported, thread_id, gaps })
    }
}

fn routine_gaps(routines: &[PalPackageRoutine], reason: String) -> Vec<PalTransferGap> {
    routines.iter().map(|routine| gap(PalGapKind::Routine, routine.name.clone(), reason.clone())).collect()
}
