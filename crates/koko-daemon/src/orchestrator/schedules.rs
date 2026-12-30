//! Schedules (#297): the daemon runs a prompt on a chosen harness, model and machine at set times.
//!
//! **Firing.** One loop per daemon ([`Orchestrator::schedules_run`]) wakes at the earliest due time, at most
//! every 30 s (so a clock jump or a wake from sleep is noticed), and after every change. A due run is claimed
//! by moving the schedule's `next_run_at` on in the same transaction that records the run, guarded by the due
//! time it read, so a due time runs once even across a restart. The new thread's id and the message id are
//! fixed at the claim. A daemon that stops between the claim and the start recovers the run when it is
//! back: one whose message reached its thread here is recorded as started, a prompt-only timed run that
//! reached nothing is launched again with the same run, thread and message ids (which dedupe wherever
//! the first attempt did land), and a run whose check or script may already have done work, a manual
//! run, and a run of a paused schedule are marked failed and never rerun.
//!
//! **Confirmed wake** (#419). After the machine suspends, a due run waits unclaimed until the wake is
//! confirmed: the screen unlocking, sustained input, a stable-awake sampling window, or a longer locked
//! fallback, so a brief background wake never starts a run and an unattended machine still does. The wait
//! shows on the schedule (`waiting_reason`) and the signal that released the run is recorded on it.
//!
//! **Missed runs** (T3 Code's rule, with the choice made per schedule). A run that starts more than
//! [`MISSED_GRACE`] after its due time was missed: the daemon was off or asleep. All the due times that passed
//! are one run (`occurrences` counts them), and the next due time is the first one after now. `run_once` runs
//! it then, as a catch-up; `skip` records it as skipped.
//!
//! **Finish-relative intervals and bounded runs** (#299). An `after_finish` timing is due its interval
//! after the previous run ends, however it ends (completed, failed, stopped, skipped at launch, or a
//! missed run skipped on wake); while that run goes, the schedule has no due time, so missed-run rules
//! can never double-fire it, and a restart that cut its launch off before any accepted receipt launches
//! the same run again instead of counting a second attempt. At most [`MAX_PARALLEL_RUNS`] runs of this
//! machine's schedules execute at once; due runs past the cap wait unclaimed, in due order, with the
//! wait on the schedule (`waiting_reason`), and pausing or deleting the schedule stops the waiting run. Run now waits
//! for a slot the same way. A run on a machine that does not report its end frees its slot and restarts
//! its interval at launch, since its finish can never be known here.
//!
//! **Overlap** (T3 Code's rule). A run for the kept thread waits in that thread's queue while a turn is in
//! progress, and starts when it ends. One run of a schedule waits there at most: while it does, later runs are
//! skipped instead of piling up prompts. A run that starts a new thread always starts.
//!
//! **Delivery** (#531). A schedule chooses `queue` (the default, and what rows from before the choice
//! read as) or `steer_or_start`. Steer-or-start steers into the kept thread's running turn only when
//! that is safe: the turn is simply running, no request is pending, no context refresh or fresh
//! session is in the way, no prompt is already queued ahead of it, and the schedule's agent, model
//! and effort match the turn. Any refusal queues instead, and that run stays `starting` with
//! `queued` set, showing Queued, until the agent receives the prompt; late delivery and a steer
//! that reverts to the queue move the run between queued and started, and removing the queued
//! prompt fails it. One queued copy per schedule at most: a later run is skipped rather than
//! stacking a duplicate. Steering is asked only of machines listing `schedules.steer.v1`; an older
//! machine queues, and every new field is omitted at its default so older machines decode the rows.
//!
//! **Thread modes.** `new_each` starts a thread per run. `continue` and `fresh_session` keep the thread the first
//! run made; `fresh_session` clears the agent session before each later run (`threads.session.clear`, which
//! leaves a "New session" divider), so every run starts without the earlier runs' context. A kept thread that
//! was archived or removed is replaced by a new one the schedule then keeps. A kept thread that moved to
//! another machine is different: the run is skipped, no replacement is started, and the schedule pauses with
//! the reason and where the thread went (`paused_reason`, `moved_thread`) until the person points it at the
//! moved thread (`schedules.keep_thread`), starts a new kept thread, or resumes it — a resume re-checks the
//! thread at the next run and pauses again if it is still moved. A thread still moving (its move not yet
//! confirmed) skips the run without pausing: the next run sees the move finished or called off. The machine
//! that would run a peer run reports a moved or moving thread with `ScheduleLaunchResult::Moved`/`Moving`,
//! only to a home machine listing `schedules.moved_thread.v1`; an older home gets the replacement behavior.
//!
//! **Outcome** (T3 Code's rule). A run is `started` once its thread has the prompt; when that turn fails or is
//! stopped, the run becomes `failed` with the reason. A one-time schedule whose run at (or after) its time
//! completed is spent and removed; its thread stays. A run on another machine gets its outcome from that machine:
//! when the turn ends there, it queues `peer.schedules.report` in its outbox for the home machine (so a home
//! machine that is offline gets it later), which records it here as for a run of its own. A run that ended takes
//! no second report, and one for a deleted schedule is dropped. A machine without `schedules.report.v1` reports
//! nothing: its runs stay `started`, with a reason saying so.
//!
//! **Quiet checks.** A run whose turn succeeds with no reply settles its thread quietly: it
//! moves to Settled/Older at once (`older.rs`), the completion carries `quiet` so clients leave
//! no done marker and send no completion notification, and the thread keeps its pre-turn place
//! in the list. A reply is assistant text, a shown report or image, a user-facing request, or a
//! successful `koko_preview_open`/`koko_html_publish` call; other tool calls are not replies,
//! and tool names inside file contents or results never count. A pinned, opted-out or waiting
//! thread (unanswered request, queued or held message, active work) stays put, and lifting that
//! later does not settle it for that check. History stays readable; a later real reply or any
//! new turn un-settles normally.
//!
//! **Home.** The machine that keeps a schedule (stores it, fires its timer, records its runs) is its home. A schedule
//! whose Runs on is a fixed member listing `schedules.home.v1` lives on that member: `schedules.create` here hands
//! it over with `peer.schedules.adopt`, a `schedules.update` that changes Runs on to such a member moves it, and
//! `schedules.move` moves one explicitly (the editor's "Move to …" for a schedule made before). A move pauses the
//! copy here, hands the settings and run history over, then deletes the copy here; a member that refuses gets the
//! copy back as it was, and one that didn't answer leaves it paused so it never fires twice. The target matches its
//! own checkout of the project as `peer.schedules.start` does. "This computer", "any machine" and a member without
//! the flag keep their home where the schedule was made.
//!
//! **Pre-run check and script-only runs** (#298). A schedule may carry a `pre_run_check` command, run in the
//! project folder on the machine that would run it (a peer runs it in its own checkout, and only a peer
//! listing `schedules.script.v1` is ever asked): exit zero runs, non-zero records a skipped run with the
//! check's bounded output and starts no turn, and a check that hangs (60 s) fails the run. That is the
//! body-of-the-issue semantics, chosen over the empty-stdout variant floated in its comments. The check and
//! a script get `KOKO_SCHEDULE_STATE_FILE`, a file kept across runs on the running machine, plus the
//! schedule's id and name. A `script` schedule runs its command instead of a prompt (10 min cap, bounded
//! output): exit zero is a `succeeded` run with the output as its result and no thread; non-zero, a hang or
//! a spawn failure is a `failed` run with the output kept.
//!
//! **Unattended permission blocks** (#460). A run that fired on its timer (not Run now) is unattended: a
//! permission request in its turn, or in a thread it delegated to, waits at most
//! [`PERMISSION_WAIT`] for an answer, and not at all when no client is connected to answer it. The first
//! unanswered request is refused with guidance to stop retrying, later requests in the same run are
//! refused at once, and the run is stopped and recorded failed with the block as its reason, surfaced to
//! clients as an attention notification even when the schedule is otherwise quiet. Two blocked runs in a
//! row pause the schedule with the reason on it (`paused_reason`); a successful run or a manual resume
//! clears the count. The run result carrying its reason, the count, and the pause commit in one
//! transaction, so a restart between counting and recording cannot lose the notice or the pause, and a
//! stale writer cannot overwrite a committed result. Pausing never deletes the schedule or its
//! history. Run now is attended and waits as an ordinary chat does, and a timer run steered into a
//! turn someone else started does not make that turn unattended. A run on another machine carries `unattended` only to a machine listing
//! `schedules.permission_block.v1`, and its block comes home in the reported failure.
//!
//! **Machines.** `home` runs here. `fixed` runs on that member through `peer.schedules.start`, which finds the
//! member's own checkout of the repository; for a group project, its copy of the group (`group`: the group sync
//! lineage, else the same repositories; `schedules.group.v1`), where the run starts as a local group chat does.
//! Offline, the run is skipped with the reason. `any` takes this
//! machine when it has the project, then the online members in name order, the first that has a checkout. A
//! kept thread lives on the machine of the run that made it, so later runs go there.

use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::Mutex;
use std::time::Duration;

use anyhow::{Result, anyhow};
use chrono::{DateTime, Utc};
use koko_protocol::methods::{self, Empty, Method, PeerSchedulesAdopt, PeerSchedulesStart};
use koko_protocol::*;
use koko_store::{ScheduleClaim, ScheduleRunBlockEffect};
use tokio::sync::{Notify, broadcast};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use super::group_transfer::MatchFor;
use super::remote_delegation::CallFailure;
use super::{ApprovalOutcome, Orchestrator};
use crate::schedules::timing;
use crate::schedules::wake::{self, WakeEvent, WakeGate, WakeSample};

mod act;
mod list;
mod proposal;
mod shared;

pub(crate) use act::{DELETE_TOOL as SCHEDULE_DELETE_TOOL, PAUSE_TOOL as SCHEDULE_PAUSE_TOOL};
pub(crate) use list::TOOL as SCHEDULE_LIST_TOOL;
pub(crate) use proposal::TOOL as SCHEDULE_PROPOSE_TOOL;

/// A run later than this after its due time counts as missed.
pub(crate) const MISSED_GRACE: chrono::Duration = chrono::Duration::minutes(10);
/// The loop looks at the clock at least this often.
const LOOP_TICK: Duration = Duration::from_secs(30);
/// How long a finished one-time schedule stays once it first becomes eligible for cleanup (#1523). The date is
/// persisted then, so a backlog from before this feature gets the full visible grace instead of going at once.
pub(crate) const CLEANUP_GRACE: chrono::Duration = chrono::Duration::days(7);
/// How often the scheduler loop looks for finished schedules to remove.
const CLEANUP_EVERY: Duration = Duration::from_secs(10 * 60);
/// The most finished schedules one loop pass removes, so a backlog never holds up firing.
const CLEANUP_BATCH: usize = 20;

/// Whether a finished one-time schedule may start its cleanup grace (#1523): nothing about it still needs a
/// person or may run. That means no recurring timing, no run still due, no pause (by the person or the
/// daemon), no unseen failed run, no latest run still going, no proposal waiting for approval, and no
/// repository schedule (the file owns those). The store repeats this check over every run when it persists
/// the date and again when it deletes, so an older run still going keeps the schedule too.
pub(crate) fn cleanup_eligible(schedule: &Schedule) -> bool {
    let finished_once = matches!(schedule.timing, ScheduleTiming::Once { .. }) && schedule.next_run_at.is_none();
    let needs_a_person = !schedule.enabled
        || schedule.unseen_failed_runs > 0
        || schedule.repo.is_some()
        || schedule.proposal.as_ref().is_some_and(|proposal| !proposal.approved());
    let latest_still_going = schedule
        .last_run
        .as_ref()
        .is_some_and(|run| run.ended_at.is_none() && !matches!(run.outcome, ScheduleRunOutcome::Skipped | ScheduleRunOutcome::Failed));
    finished_once && !needs_a_person && !latest_still_going
}
/// Missed due times are counted up to this many.
const CATCH_UP_CAP: u32 = 10_000;
/// The most schedule runs executing at once on this machine (#299); due runs past it wait for a slot.
/// Generous on purpose: it bounds catch-up bursts after sleep, not ordinary parallelism.
pub(crate) const MAX_PARALLEL_RUNS: usize = 8;
const NAME_MAX_CHARS: usize = 120;
const PROMPT_MAX_BYTES: usize = 64 * 1024;
const COMMAND_MAX_BYTES: usize = 16 * 1024;
/// A hung pre-run check fails its run after this long (#298).
const CHECK_TIMEOUT: Duration = Duration::from_secs(60);
/// A script-only run is stopped after this long (#298).
const SCRIPT_TIMEOUT: Duration = Duration::from_secs(600);
/// The most check or script output a run record keeps.
const OUTPUT_MAX_BYTES: usize = 16 * 1024;
/// The most repositories a group in `peer.schedules.start` names (as a group transfer).
const MAX_GROUP_REPOS: usize = 64;
/// How long a timer-fired run's permission request waits for an answer before the run is failed (#460).
/// No wait at all when no client is connected to answer it.
const PERMISSION_WAIT: Duration = Duration::from_secs(300);
/// After refusing the first unanswered request, how long the agent gets to wrap up (and to have any
/// further request refused at once) before the run is stopped (#460).
const PERMISSION_STOP_GRACE: Duration = Duration::from_secs(2);
/// Blocked runs in a row that pause the schedule (#460).
const PERMISSION_BLOCK_PAUSE_AFTER: u32 = 2;

#[derive(Default)]
pub(super) struct ScheduleState {
    changed: Option<broadcast::Sender<SchedulesChangedNotification>>,
    kick: Notify,
    /// Runs being started now, so the loop and a recovery never start one twice at once.
    pub(super) launching: Mutex<HashSet<ScheduleRunId>>,
    /// Held while shared schedules (#300) are read from the repositories or approved, so one key never becomes two rows
    /// and an approval sees the file as it is.
    repo_sync: Mutex<()>,
    /// Whether the wake after a suspend is confirmed (#419); due runs wait while it is not.
    wake: Mutex<WakeGate>,
    /// Schedules whose due run is waiting for that confirmation, for `waiting_reason` and the run note.
    wake_held: Mutex<HashSet<ScheduleId>>,
    /// Schedules whose due run is waiting for a free run slot (#299), for `waiting_reason`.
    slot_held: Mutex<HashSet<ScheduleId>>,
    /// Schedules whose Run now is waiting for a free run slot (#299), for `waiting_reason`.
    slot_held_manual: Mutex<HashSet<ScheduleId>>,
    /// Slots promised to Run now calls that have not claimed yet, so concurrent claims stay under the cap.
    /// Held across the due-claim loop, which never awaits.
    slot_reserved: Mutex<usize>,
    /// The shared-schedule files the last read could not use.
    repo_problems: Mutex<Vec<RepoScheduleProblem>>,
    /// Timer-fired runs in progress (#460): the run's thread to its turn, so a permission request in
    /// that turn (or in a thread it delegated to) is known to be unattended.
    unattended_threads: Mutex<HashMap<ThreadId, TurnId>>,
    /// Unattended turns already refused for an unanswered permission request (#460), with the run's
    /// failure reason: later requests in the turn are refused at once, and the run records this reason
    /// however its turn ends.
    permission_blocked_turns: Mutex<HashMap<TurnId, String>>,
}

impl ScheduleState {
    pub(super) fn new() -> Self {
        Self { changed: Some(broadcast::channel(256).0), ..Default::default() }
    }
}

/// A failure a person can act on.
#[derive(Debug, thiserror::Error)]
pub enum ScheduleError {
    #[error("{0}")]
    Invalid(String),
    #[error("This schedule was deleted.")]
    NotFound,
}

/// Where one run goes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum Placement {
    Here,
    Peer { id: String, name: String },
}

/// One thread a schedule's runs started, as `schedule_session_threads` reads it (#301).
#[derive(Debug, Clone)]
struct SessionThread {
    thread_id: ThreadId,
    /// Empty: this machine.
    machine_id: String,
    machine_name: String,
    in_progress: bool,
}

fn first_line(prompt: &str) -> String {
    let line = prompt.lines().map(str::trim).find(|line| !line.is_empty()).unwrap_or("Schedule");
    let mut name: String = line.chars().take(NAME_MAX_CHARS).collect();
    if line.chars().count() > NAME_MAX_CHARS {
        name.push('…');
    }
    name
}

/// What the thread receives: a "From schedule …" row, then the prompt as written. Providers get
/// the prompt, plus a late run's timing context in place of the row; on time they get only the
/// prompt, byte-identical to a run with no note.
pub(crate) fn run_message(schedule_id: ScheduleId, name: &str, prompt: &str, late: Option<(&str, &str)>) -> UserMessage {
    let (label, context) = match late {
        Some((label, context)) => (format!(" · {label}"), Some(context.to_string())),
        None => (String::new(), None),
    };
    UserMessage {
        parts: vec![
            ContentPart::SystemRow {
                kind: SystemRowKind::Schedule,
                text: format!("From schedule {name}{label}"),
                schedule_id: Some(schedule_id),
                context,
            },
            ContentPart::Text { text: prompt.to_string() },
        ],
    }
}

/// A delay in words: "25 minutes", "2 hours", "3 days 4 hours".
fn delay_words(delay: chrono::Duration) -> String {
    let minutes = delay.num_minutes().max(1);
    let (days, hours, mins) = (minutes / 1440, (minutes % 1440) / 60, minutes % 60);
    let part = |n: i64, unit: &str| (n > 0).then(|| format!("{n} {unit}{}", if n == 1 { "" } else { "s" }));
    let parts: Vec<String> = [part(days, "day"), part(hours, "hour"), part(mins, "minute")].into_iter().flatten().collect();
    parts.join(" ")
}

/// An instant in the schedule's zone, named: "2026-11-29 09:00 UTC".
fn zoned(at: DateTime<Utc>, zone: &jiff::tz::TimeZone) -> String {
    let stamp = jiff::Timestamp::from_millisecond(at.timestamp_millis()).unwrap_or(jiff::Timestamp::MIN);
    let name = zone.iana_name().unwrap_or("UTC");
    format!("{} {name}", stamp.to_zoned(zone.clone()).strftime("%Y-%m-%d %H:%M"))
}

/// The run record's lateness sentence, and the model's neutral context for the same run. Sleep is
/// named only with sleep evidence; without it the lateness is plain and unattributed.
fn late_words(
    due: DateTime<Utc>,
    started: DateTime<Utc>,
    zone: &jiff::tz::TimeZone,
    after_sleep: bool,
    skipped: bool,
) -> (String, String, String) {
    let delay = delay_words(started - due);
    let (due, started) = (zoned(due, zone), zoned(started, zone));
    if after_sleep {
        (
            if skipped {
                format!("Missed after sleep: due {due}, recorded {started}, {delay} late.")
            } else {
                format!("Ran after sleep: due {due}, started {started}, {delay} late.")
            },
            format!(
                "Timing note: this scheduled run was due at {due} and is starting at {started}, {delay} late, after this computer slept. Use the current time, not the scheduled time, for anything time-sensitive."
            ),
            format!("ran after sleep, {delay} late"),
        )
    } else {
        (
            if skipped {
                format!("Missed: due {due}, recorded {started}, {delay} late.")
            } else {
                format!("Ran late: due {due}, started {started}, {delay} late.")
            },
            format!(
                "Timing note: this scheduled run was due at {due} and is starting at {started}, {delay} late. Use the current time, not the scheduled time, for anything time-sensitive."
            ),
            format!("ran {delay} late"),
        )
    }
}

pub(crate) fn is_schedule_row(part: &ContentPart) -> bool {
    matches!(part, ContentPart::SystemRow { kind: SystemRowKind::Schedule, .. })
}

impl Orchestrator {
    pub fn subscribe_schedules(&self) -> broadcast::Receiver<SchedulesChangedNotification> {
        match &self.inner.schedules.changed {
            Some(sender) => sender.subscribe(),
            None => broadcast::channel(1).1,
        }
    }

    fn publish_schedule(&self, id: ScheduleId) {
        self.publish_schedule_attention(id, None);
    }

    /// Publish a schedule change, with `attention` when a person must see it at once (#460).
    fn publish_schedule_attention(&self, id: ScheduleId, attention: Option<String>) {
        let schedule = self.inner.store.schedule_get(id).ok().flatten().map(|schedule| self.stamp(schedule));
        let notification = match schedule {
            Some(schedule) => SchedulesChangedNotification { schedule: Some(schedule), deleted_id: None, attention },
            None => SchedulesChangedNotification { schedule: None, deleted_id: Some(id), attention },
        };
        if let Some(sender) = &self.inner.schedules.changed {
            let _ = sender.send(notification);
        }
        self.inner.schedules.kick.notify_one();
    }

    /// The `meta` key of a schedule's blocked runs in a row (#460), kept across restarts. The
    /// count itself is only written inside the store transaction that finishes a run (or the one
    /// that saves a manual resume), never on its own.
    pub(super) fn permission_blocks_key(id: ScheduleId) -> String {
        format!("{PERMISSION_BLOCKS_PREFIX}{id}")
    }

    fn validate_draft(&self, draft: &mut ScheduleDraft) -> Result<jiff::tz::TimeZone> {
        draft.prompt = draft.prompt.trim().to_string();
        for command in [&mut draft.pre_run_check, &mut draft.script] {
            *command = command.take().map(|text| text.trim().to_string()).filter(|text| !text.is_empty());
            if command.as_ref().is_some_and(|text| text.len() > COMMAND_MAX_BYTES) {
                return Err(ScheduleError::Invalid("That command is too long. Keep it under 16 KB.".into()).into());
            }
        }
        if draft.prompt.is_empty() && draft.script.is_none() {
            return Err(ScheduleError::Invalid("Write the prompt the agent should run, or a script to run instead.".into()).into());
        }
        if draft.prompt.len() > PROMPT_MAX_BYTES {
            return Err(ScheduleError::Invalid("The prompt is too long. Keep it under 64 KB.".into()).into());
        }
        draft.name = draft.name.trim().chars().take(NAME_MAX_CHARS).collect();
        if draft.name.is_empty() {
            draft.name = first_line(if draft.prompt.is_empty() { draft.script.as_deref().unwrap_or_default() } else { &draft.prompt });
        }
        if draft.time_zone.trim().is_empty() {
            draft.time_zone = timing::local_zone_name();
        }
        let zone = timing::zone(&draft.time_zone).map_err(ScheduleError::Invalid)?;
        timing::validate(&draft.timing).map_err(ScheduleError::Invalid)?;
        let project = self
            .inner
            .store
            .project_get(draft.project_id)?
            .ok_or_else(|| ScheduleError::Invalid("Choose a project for this schedule.".into()))?;
        // Free chat holds no repository; only a Pal's routine (#248), which keeps one conversation on this
        // machine, runs there.
        if is_free_chat_project(project.id)
            && !(draft.thread_policy == ScheduleThreadPolicy::Continue && draft.machine == ScheduleMachine::Home)
        {
            return Err(ScheduleError::Invalid("Choose a project for this schedule.".into()).into());
        }
        if let ScheduleMachine::Fixed { machine_id, .. } = &draft.machine
            && self.remote_hub().is_none_or(|hub| hub.self_id() != *machine_id && hub.target(machine_id).is_none())
        {
            return Err(ScheduleError::Invalid("That machine is no longer in your network. Choose another one.".into()).into());
        }
        // An ACP agent is an account of this machine alone: its id means nothing on another machine.
        if draft.script.is_none() && draft.provider.kind == ProviderKind::Acp {
            let here = matches!(&draft.machine, ScheduleMachine::Home)
                || matches!(&draft.machine, ScheduleMachine::Fixed { machine_id, .. } if self.remote_hub().is_none_or(|hub| hub.self_id() == *machine_id));
            let known = self
                .inner
                .settings
                .get()
                .providers
                .get(&ProviderKind::Acp)
                .is_some_and(|provider| provider.accounts.contains_key(&draft.provider.instance));
            if !known {
                return Err(ScheduleError::Invalid("Choose one of this machine's ACP agents for this schedule.".into()).into());
            }
            if !here {
                return Err(
                    ScheduleError::Invalid("ACP agents run on the machine they were added on. Run this schedule there.".into()).into()
                );
            }
        }
        Ok(zone)
    }

    fn first_due(draft: &ScheduleDraft, zone: &jiff::tz::TimeZone, now: DateTime<Utc>) -> Result<Option<DateTime<Utc>>> {
        if !draft.enabled {
            return Ok(None);
        }
        // A one-time schedule set a moment in the past (the editor rounds to the minute) still runs once.
        if let ScheduleTiming::Once { at } = &draft.timing
            && *at <= now
        {
            return Ok((now - *at < MISSED_GRACE).then_some(*at));
        }
        timing::next_after(&draft.timing, zone, now).map_err(|error| ScheduleError::Invalid(error).into())
    }

    /// A schedule as clients get it: `home_machine_id` names this machine.
    pub fn stamp(&self, mut schedule: Schedule) -> Schedule {
        schedule.home_machine_id = self.remote_hub().map(|hub| hub.self_id()).unwrap_or_default();
        // A wait shows only while the schedule is on: pausing or deleting it stops the waiting run (#299).
        let wake_held = schedule.enabled
            && self.inner.schedules.wake_held.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).contains(&schedule.id);
        let slot_held = (schedule.enabled
            && self.inner.schedules.slot_held.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).contains(&schedule.id))
            || self.inner.schedules.slot_held_manual.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).contains(&schedule.id);
        schedule.waiting_reason = if wake_held {
            Some(self.inner.schedules.wake.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).waiting_reason().to_string())
        } else if slot_held {
            Some(format!(
                "Waiting for a slot: {MAX_PARALLEL_RUNS} schedule runs are already going on this computer. It runs when one finishes."
            ))
        } else {
            None
        };
        schedule.cleanup_at = cleanup_eligible(&schedule).then_some(schedule.cleanup_at).flatten();
        schedule
    }

    /// Persist the cleanup date for one eligible schedule that has none yet. Returns whether this call set it.
    pub(crate) fn schedule_cleanup_anchor(&self, schedule: &Schedule, now: DateTime<Utc>) -> Result<bool> {
        if schedule.cleanup_at.is_some() || !cleanup_eligible(schedule) {
            return Ok(false);
        }
        self.inner.store.schedule_cleanup_anchor(schedule.id, schedule.updated_at, now + CLEANUP_GRACE)
    }

    /// Anchor newly eligible finished one-time schedules and remove the ones whose persisted grace date has
    /// passed (#1523), at most [`CLEANUP_BATCH`] removals a pass. Anchoring comes first and gives every
    /// schedule, including an upgrade backlog, the full grace with the date visible before removal. Removal
    /// is one conditional store transaction over the selected `updated_at` and cleanup date, so an edit, run
    /// or pause since selection aborts it cleanly. Threads and files are kept; only the schedule row and its
    /// run history go.
    pub(crate) async fn schedules_clean_up(&self, now: DateTime<Utc>) -> Result<usize> {
        let schedules = self.inner.store.schedules_list(None)?;
        let mut due = Vec::new();
        for schedule in &schedules {
            if !cleanup_eligible(schedule) {
                continue;
            }
            match schedule.cleanup_at {
                Some(at) if at <= now && due.len() < CLEANUP_BATCH => due.push((schedule.id, schedule.updated_at, at)),
                Some(_) => {}
                None => {
                    if self.schedule_cleanup_anchor(schedule, now)? {
                        self.publish_schedule(schedule.id);
                    }
                }
            }
        }
        let mut removed = 0;
        for (id, updated_at, cleanup_at) in due {
            match self.inner.store.schedule_cleanup_delete(id, updated_at, cleanup_at, now) {
                Ok(true) => {
                    removed += 1;
                    self.publish_schedule(id);
                }
                Ok(false) => {}
                Err(error) => tracing::warn!(%id, error = format!("{error:#}"), "could not remove a finished schedule"),
            }
        }
        if removed > 0 {
            tracing::info!(removed, "removed finished one-time schedules after their grace period");
        }
        Ok(removed)
    }

    /// Feed one clock/session sample to the confirmed-wake gate (#419) and log its changes.
    pub(crate) fn schedules_observe_wake(&self, sample: WakeSample) -> Option<WakeEvent> {
        let event = self.inner.schedules.wake.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).observe(sample);
        match event {
            Some(WakeEvent::Pending) => {
                tracing::info!("this computer suspended or its clock jumped; due schedules wait for a confirmed wake")
            }
            Some(WakeEvent::Confirmed(release)) => {
                tracing::info!(release = release.label(), "wake confirmed; held schedules may run")
            }
            None => {}
        }
        event
    }

    pub fn schedules_list(&self, project_id: Option<ProjectId>) -> Result<SchedulesListResult> {
        // The repositories' files as they are now, so a pull or an edit shows without waiting for the loop.
        self.schedules_sync_repos();
        let schedules = self.inner.store.schedules_list(project_id)?.into_iter().map(|schedule| self.stamp(schedule)).collect();
        let repo_problems =
            self.schedules_repo_problems().into_iter().filter(|problem| project_id.is_none_or(|id| problem.project_id == id)).collect();
        Ok(SchedulesListResult { schedules, time_zone: timing::local_zone_name(), repo_problems })
    }

    pub fn schedule_detail(&self, params: SchedulesGetParams) -> Result<ScheduleDetail> {
        let schedule = self.stamp(self.inner.store.schedule_get(params.id)?.ok_or(ScheduleError::NotFound)?);
        let limit = params.run_limit.unwrap_or(50).clamp(1, 500);
        // One extra run tells whether older runs are hidden behind the limit.
        let mut runs = self.inner.store.schedule_runs(params.id, limit + 1)?;
        let older_runs_exist = runs.len() > limit as usize;
        runs.truncate(limit as usize);
        Ok(ScheduleDetail { schedule, runs, older_runs_exist })
    }

    /// `schedules.create`: here, or on the fixed member it runs on when that member keeps its own schedules.
    pub async fn schedule_create_routed(&self, mut draft: ScheduleDraft) -> Result<Schedule> {
        match self.adopting_member(&draft.machine, &draft.timing, draft.delivery) {
            Some(target) => {
                // An empty zone follows the keeper (#732), not this forwarding machine: carry the
                // keeper's zone from its presence, or leave it empty for the keeper to fill on adopt.
                let follows_keeper = draft.time_zone.trim().is_empty();
                if follows_keeper {
                    draft.time_zone = target.time_zone.clone().unwrap_or_default();
                }
                let mut schedule = self.new_schedule(draft)?;
                if follows_keeper && target.time_zone.is_none() {
                    schedule.time_zone.clear();
                }
                Ok(self.schedule_hand_over(&schedule, &[], &target).await.map_err(HandOver::into_error)?)
            }
            None => self.schedule_create(draft).map(|schedule| self.stamp(schedule)),
        }
    }

    /// `schedules.update`: a change of Runs on to a member that keeps its own schedules moves the schedule there.
    pub async fn schedule_update_routed(&self, params: SchedulesUpdateParams) -> Result<Schedule> {
        let schedule = self.inner.store.schedule_get(params.id)?.ok_or(ScheduleError::NotFound)?;
        Self::refuse_shared_edit(&schedule)?;
        if schedule.machine != params.draft.machine
            && let Some(target) = self.adopting_member(&params.draft.machine, &params.draft.timing, params.draft.delivery)
        {
            return self.schedule_move(SchedulesMoveParams { id: params.id, machine_id: target.id, draft: Some(params.draft) }).await;
        }
        self.schedule_update(params).map(|schedule| self.stamp(schedule))
    }

    /// The member a schedule with this Runs on is kept by, when that isn't this machine: a fixed member that lists
    /// `schedules.home.v1`. One that doesn't (or hasn't said yet) leaves the schedule here.
    fn adopting_member(
        &self,
        machine: &ScheduleMachine,
        timing: &ScheduleTiming,
        delivery: ScheduleDelivery,
    ) -> Option<super::remote_delegation::RemoteTarget> {
        let ScheduleMachine::Fixed { machine_id, .. } = machine else { return None };
        let hub = self.remote_hub()?;
        if hub.self_id() == *machine_id {
            return None;
        }
        hub.target(machine_id).filter(|target| {
            has_feature(target, features::SCHEDULES_HOME_V1)
                && (timing.after_finish_minutes().is_none() || has_feature(target, features::SCHEDULES_AFTER_FINISH_V1))
                && (delivery.is_queue() || has_feature(target, features::SCHEDULES_STEER_V1))
        })
    }

    /// `schedules.move`: hand the schedule (with `draft`'s changes) and its run history to another member, then delete
    /// it here. See **Home** above.
    pub async fn schedule_move(&self, params: SchedulesMoveParams) -> Result<Schedule> {
        let store = &self.inner.store;
        let schedule = store.schedule_get(params.id)?.ok_or(ScheduleError::NotFound)?;
        if schedule.repo.is_some() {
            return Err(ScheduleError::Invalid(
                "This schedule comes from the repository, so it stays with each checkout. Set where it runs in .koko/schedules.json."
                    .into(),
            )
            .into());
        }
        let hub = self.remote_hub().ok_or_else(|| ScheduleError::Invalid("Turn on the machine network to move this schedule.".into()))?;
        if params.machine_id == hub.self_id() {
            return Err(ScheduleError::Invalid("This schedule is already on this machine.".into()).into());
        }
        let target = hub
            .target(&params.machine_id)
            .ok_or_else(|| ScheduleError::Invalid("That machine is no longer in your network. Choose another one.".into()))?;
        if target.features.is_some() && !has_feature(&target, features::SCHEDULES_HOME_V1) {
            return Err(ScheduleError::Invalid(format!("Update Koko on {} to keep schedules there.", target.name)).into());
        }
        if params.draft.as_ref().map_or(&schedule.timing, |draft| &draft.timing).after_finish_minutes().is_some()
            && target.features.is_some()
            && !has_feature(&target, features::SCHEDULES_AFTER_FINISH_V1)
        {
            return Err(ScheduleError::Invalid(format!(
                "Update Koko on {} to keep a schedule that counts from when its runs finish.",
                target.name
            ))
            .into());
        }
        if params.draft.as_ref().map_or(schedule.delivery, |draft| draft.delivery) == ScheduleDelivery::SteerOrStart
            && target.features.is_some()
            && !has_feature(&target, features::SCHEDULES_STEER_V1)
        {
            return Err(ScheduleError::Invalid(format!(
                "Update Koko on {} to keep a schedule that steers into a running turn.",
                target.name
            ))
            .into());
        }
        if !target.online || target.paused {
            return Err(ScheduleError::Invalid(format!("{} is offline. Move this schedule when it’s back.", target.name)).into());
        }
        let mut draft = params.draft.unwrap_or_else(|| {
            let mut draft = schedule.draft();
            draft.machine = ScheduleMachine::Fixed { machine_id: target.id.clone(), name: target.name.clone() };
            draft
        });
        // As on a forwarded create: an empty zone follows the new keeper (#732).
        let follows_keeper = draft.time_zone.trim().is_empty();
        if follows_keeper {
            draft.time_zone = target.time_zone.clone().unwrap_or_default();
        }
        let zone = self.validate_draft(&mut draft)?;
        let runs = store.schedule_runs(schedule.id, 500)?;
        if runs.iter().any(|run| run.outcome == ScheduleRunOutcome::Starting) {
            return Err(ScheduleError::Invalid("A run is starting. Try again in a moment.".into()).into());
        }
        let now = Utc::now();
        let timing_changed = schedule.timing != draft.timing || schedule.time_zone != draft.time_zone || schedule.enabled != draft.enabled;
        let keeps_thread = schedule.thread_policy.keeps_thread() == draft.thread_policy.keeps_thread()
            && schedule.project_id == draft.project_id
            && schedule.machine == draft.machine;
        let mut moved = Schedule {
            next_run_at: if timing_changed { Self::first_due(&draft, &zone, now)? } else { schedule.next_run_at },
            name: draft.name,
            prompt: draft.prompt,
            pre_run_check: draft.pre_run_check,
            script: draft.script,
            project_id: draft.project_id,
            provider: draft.provider,
            model: draft.model,
            effort: draft.effort,
            permission_mode: draft.permission_mode,
            machine: draft.machine,
            timing: draft.timing,
            time_zone: draft.time_zone,
            thread_policy: draft.thread_policy,
            delivery: draft.delivery,
            missed: draft.missed,
            enabled: draft.enabled,
            updated_at: now,
            last_run: None,
            ..schedule.clone()
        };
        if follows_keeper && target.time_zone.is_none() {
            moved.time_zone.clear();
        }
        if !keeps_thread {
            moved.thread_id = None;
            moved.thread_machine_id.clear();
            // A move changes the Runs on machine, which drops the kept thread — but a schedule paused because
            // that thread moved stays paused at its new home, still naming where the thread went, until the
            // person re-points it or starts a new thread. Only a policy that no longer keeps a thread, or a
            // draft that turns the schedule back on, ends it.
            if !draft.thread_policy.keeps_thread() || draft.enabled {
                moved.paused_reason = None;
                moved.moved_thread = None;
            }
        }
        // Paused here first, so this copy never fires while the other machine may already have its own.
        let paused = Schedule { enabled: false, next_run_at: None, updated_at: now, ..schedule.clone() };
        store.schedule_save(&paused)?;
        self.publish_schedule(schedule.id);
        match self.schedule_hand_over(&moved, &runs, &target).await {
            Ok(adopted) => {
                store.schedule_delete(schedule.id)?;
                self.publish_schedule(schedule.id);
                Ok(adopted)
            }
            Err(HandOver::Refused(reason)) => {
                store.schedule_save(&schedule)?;
                self.publish_schedule(schedule.id);
                Err(ScheduleError::Invalid(reason).into())
            }
            Err(HandOver::NoAnswer) => Err(ScheduleError::Invalid(format!(
                "{} didn’t answer, so this schedule is paused here. Move it again when {} is back.",
                target.name, target.name
            ))
            .into()),
        }
    }

    /// Send a schedule (and its runs) to `target` to keep. The result is the schedule as `target` stored it.
    async fn schedule_hand_over(
        &self,
        schedule: &Schedule,
        runs: &[ScheduleRun],
        target: &super::remote_delegation::RemoteTarget,
    ) -> Result<Schedule, HandOver> {
        let hub = self
            .remote_hub()
            .ok_or_else(|| HandOver::Refused("Turn on the machine network to keep a schedule on another machine.".into()))?;
        if !target.online || target.paused {
            return Err(HandOver::Refused(format!(
                "{} is offline. Save this schedule when it’s back, or choose another computer.",
                target.name
            )));
        }
        let project = self
            .inner
            .store
            .project_get(schedule.project_id)
            .map_err(|error| HandOver::Refused(format!("{error:#}")))?
            .ok_or_else(|| HandOver::Refused("Choose a project for this schedule.".into()))?;
        // A group is kept with the target's copy of the group, which only machines with the group flag can find.
        let group = if project.kind == ProjectKind::Group {
            if !has_feature(target, features::SCHEDULES_GROUP_V1) {
                return Err(HandOver::Refused(format!("Update Koko on {} to keep this group’s schedules there.", target.name)));
            }
            Some(self.group_match(&project).await).filter(|group| !group.repos.is_empty())
        } else {
            None
        };
        let primary = group.as_ref().and_then(|group| group.repos.first()).map(|repo| repo.repo.clone());
        let Some(repo) = project.repo.clone().filter(|repo| !repo.is_empty()).or(primary) else {
            return Err(HandOver::Refused(format!(
                "{} isn’t a git repository, so {} can’t find it. Add it there, or keep this schedule on this computer.",
                project.name, target.name
            )));
        };
        let params =
            PeerSchedulesAdoptParams { repo, project_name: project.name.clone(), schedule: schedule.clone(), runs: runs.to_vec(), group };
        let value = serde_json::to_value(params).map_err(|error| HandOver::Refused(error.to_string()))?;
        match hub.call(&target.id, PeerSchedulesAdopt::NAME, value).await {
            Ok(value) => serde_json::from_value(value).map_err(|error| HandOver::Refused(error.to_string())),
            Err(CallFailure::Offline(_)) => Err(HandOver::NoAnswer),
            Err(CallFailure::Gone(reason)) => Err(HandOver::Refused(reason)),
            Err(CallFailure::Remote(error)) if error.code == codes::METHOD_NOT_FOUND => {
                Err(HandOver::Refused(format!("Update Koko on {} to keep schedules there.", target.name)))
            }
            Err(CallFailure::Remote(error)) => Err(HandOver::Refused(error.message)),
        }
    }

    /// `peer.schedules.adopt`: machine `from` hands this one a schedule to keep. It runs in this machine's checkout of
    /// the project; machine ids are turned from `from`'s view into this one's.
    pub(super) async fn peer_schedules_adopt(&self, from: &str, params: PeerSchedulesAdoptParams) -> Result<Schedule, RpcError> {
        let internal = super::remote_delegation::internal;
        let this_machine = self.remote_hub().map(|hub| hub.self_name()).unwrap_or_else(crate::rpc::hostname);
        let self_id = self.remote_hub().map(|hub| hub.self_id()).unwrap_or_default();
        let asker = MatchFor::Schedule { project: &params.project_name };
        let project = match &params.group {
            Some(group) => {
                if group.repos.len() > MAX_GROUP_REPOS || group.lineage.as_ref().is_some_and(|lineage| lineage.len() > 256) {
                    return Err(RpcError::invalid_params("a group has to name at most 64 repositories"));
                }
                self.match_group(&group.repos, group.lineage.as_deref(), Some(&params.project_name), &this_machine, asker).await?.project
            }
            None => self.match_project(&params.repo, Some(&params.project_name), &this_machine, asker).await?,
        };
        let here = |id: &str| -> String {
            if id.is_empty() {
                from.to_string()
            } else if id == self_id {
                String::new()
            } else {
                id.to_string()
            }
        };
        let mut schedule = params.schedule;
        // A shared schedule (#300) stays with each checkout and is approved there: it is never handed over, approval and all.
        if schedule.repo.is_some() {
            return Err(RpcError::invalid_params("a schedule from a repository is not handed to another machine"));
        }
        schedule.project_id = project.id;
        schedule.thread_machine_id = if schedule.thread_id.is_some() { here(&schedule.thread_machine_id) } else { String::new() };
        if let Some(moved_thread) = &mut schedule.moved_thread {
            moved_thread.machine_id = here(&moved_thread.machine_id);
        }
        schedule.last_run = None;
        schedule.home_machine_id.clear();
        schedule.waiting_reason = None;
        schedule.cleanup_at = None;
        let follows_keeper = schedule.time_zone.trim().is_empty();
        let mut draft = schedule.draft();
        let zone = self.validate_draft(&mut draft).map_err(|error| match error.downcast_ref::<ScheduleError>() {
            Some(ScheduleError::Invalid(reason)) => RpcError::invalid_params(reason.clone()),
            _ => internal(error),
        })?;
        // The keeper fills an empty zone with its own (#732) and re-reads a wall-clock timing in
        // it, so a forwarded schedule never keeps the sender's zone or a due time read in it.
        schedule.time_zone = draft.time_zone.clone();
        if follows_keeper
            && schedule.enabled
            && matches!(schedule.timing, ScheduleTiming::Daily { .. } | ScheduleTiming::Weekly { .. } | ScheduleTiming::Cron { .. })
        {
            schedule.next_run_at = Self::first_due(&draft, &zone, Utc::now()).map_err(internal)?;
        }
        let runs: Vec<ScheduleRun> = params
            .runs
            .into_iter()
            .filter(|run| run.schedule_id == schedule.id)
            .map(|mut run| {
                run.machine_id = here(&run.machine_id);
                if run.outcome == ScheduleRunOutcome::Starting {
                    run.outcome = ScheduleRunOutcome::Failed;
                    run.queued = false;
                    run.reason = Some("The schedule moved before this run started.".into());
                }
                run
            })
            .collect();
        // A finish-relative schedule handed over mid-run has no due time and its run's end is reported to
        // the old home, if anywhere: restart its interval here so it can never stall (#299).
        if schedule.enabled
            && schedule.next_run_at.is_none()
            && let Some(minutes) = schedule.timing.after_finish_minutes()
        {
            schedule.next_run_at = Some(Utc::now() + chrono::Duration::minutes(i64::from(minutes)));
        }
        self.inner.store.schedule_adopt(&schedule, &runs).map_err(internal)?;
        self.publish_schedule(schedule.id);
        let stored = self.inner.store.schedule_get(schedule.id).map_err(internal)?.ok_or_else(|| internal(anyhow!("schedule vanished")))?;
        Ok(self.stamp(stored))
    }

    /// A new schedule from `draft`, validated, not stored yet.
    fn new_schedule(&self, mut draft: ScheduleDraft) -> Result<Schedule> {
        let zone = self.validate_draft(&mut draft)?;
        let now = Utc::now();
        if let ScheduleTiming::EveryHours { from, .. } = &mut draft.timing
            && *from < now - chrono::Duration::days(366)
        {
            *from = now;
        }
        if let ScheduleTiming::Once { at } = &draft.timing
            && draft.enabled
            && now - *at >= MISSED_GRACE
        {
            return Err(ScheduleError::Invalid("That time has passed. Pick a time in the future.".into()).into());
        }
        let schedule = Schedule {
            id: Uuid::now_v7(),
            next_run_at: Self::first_due(&draft, &zone, now)?,
            name: draft.name,
            prompt: draft.prompt,
            pre_run_check: draft.pre_run_check,
            script: draft.script,
            project_id: draft.project_id,
            provider: draft.provider,
            model: draft.model,
            effort: draft.effort,
            permission_mode: draft.permission_mode,
            machine: draft.machine,
            timing: draft.timing,
            time_zone: draft.time_zone,
            thread_policy: draft.thread_policy,
            delivery: draft.delivery,
            missed: draft.missed,
            enabled: draft.enabled,
            thread_id: None,
            thread_machine_id: String::new(),
            last_run: None,
            created_at: now,
            updated_at: now,
            home_machine_id: String::new(),
            paused_reason: None,
            waiting_reason: None,
            cleanup_at: None,
            proposal: None,
            unseen_failed_runs: 0,
            moved_thread: None,
            repo: None,
        };
        Ok(schedule)
    }

    pub fn schedule_create(&self, draft: ScheduleDraft) -> Result<Schedule> {
        let schedule = self.new_schedule(draft)?;
        self.inner.store.schedule_insert(&schedule)?;
        self.publish_schedule(schedule.id);
        Ok(schedule)
    }

    pub fn schedule_update(&self, params: SchedulesUpdateParams) -> Result<Schedule> {
        let mut draft = params.draft;
        let zone = self.validate_draft(&mut draft)?;
        let mut schedule = self.inner.store.schedule_get(params.id)?.ok_or(ScheduleError::NotFound)?;
        Self::refuse_shared_edit(&schedule)?;
        let now = Utc::now();
        let proposal = Self::proposal_after_edit(&schedule, &draft)?;
        // Only a change to when it runs (or resuming) moves the next due time; a new prompt keeps it.
        let timing_changed = schedule.timing != draft.timing || schedule.time_zone != draft.time_zone || schedule.enabled != draft.enabled;
        // Switching between the two one-thread modes keeps the thread (T3 Code's rule).
        let policy_changed = schedule.thread_policy.keeps_thread() != draft.thread_policy.keeps_thread()
            || schedule.project_id != draft.project_id
            || schedule.machine != draft.machine;
        let next = if timing_changed { Self::first_due(&draft, &zone, now)? } else { schedule.next_run_at };
        let resumed = draft.enabled && !schedule.enabled;
        schedule = Schedule {
            name: draft.name,
            prompt: draft.prompt,
            pre_run_check: draft.pre_run_check,
            script: draft.script,
            project_id: draft.project_id,
            provider: draft.provider,
            model: draft.model,
            effort: draft.effort,
            permission_mode: draft.permission_mode,
            machine: draft.machine,
            timing: draft.timing,
            time_zone: draft.time_zone,
            thread_policy: draft.thread_policy,
            delivery: draft.delivery,
            missed: draft.missed,
            enabled: draft.enabled,
            next_run_at: next,
            updated_at: now,
            proposal,
            ..schedule
        };
        if policy_changed {
            // The kept thread belonged to the old project, machine or policy: the next run starts a new one.
            schedule.thread_id = None;
            schedule.thread_machine_id.clear();
        }
        // Resuming, or dropping the kept thread, ends a moved-thread pause: the next run re-checks the
        // thread it keeps and pauses again if that thread has moved.
        if schedule.enabled || policy_changed {
            schedule.paused_reason = None;
            schedule.moved_thread = None;
        }
        // A manual resume starts the permission-block count over (#460), in the same transaction
        // as the save, so a restart cannot leave the old count behind.
        let saved = if resumed {
            self.inner.store.schedule_save_and_clear_meta(&schedule, &Self::permission_blocks_key(schedule.id))?
        } else {
            self.inner.store.schedule_save(&schedule)?
        };
        if !saved {
            return Err(ScheduleError::NotFound.into());
        }
        self.publish_schedule(schedule.id);
        self.inner.store.schedule_get(schedule.id)?.ok_or_else(|| ScheduleError::NotFound.into())
    }

    /// `schedules.set_enabled`. Pausing also stops a run still in progress (#301): the pause lands first,
    /// so no new run can claim while the current one is being stopped. A run on a machine that cannot be
    /// reached keeps going there; the pause itself still applies.
    pub async fn schedule_set_enabled(&self, params: SchedulesSetEnabledParams) -> Result<Schedule> {
        let schedule = self.inner.store.schedule_get(params.id)?.ok_or(ScheduleError::NotFound)?;
        // A shared schedule is checked first: one that says it's on but isn't approved can't be confirmed on.
        if let Some(repo) = &schedule.repo {
            let updated = self.shared_set_enabled(schedule.clone(), repo.clone(), params.enabled)?;
            if !params.enabled {
                self.schedule_stop_in_progress(&updated).await;
            }
            return Ok(updated);
        }
        if schedule.enabled == params.enabled {
            return Ok(schedule);
        }
        let mut draft = schedule.draft();
        draft.enabled = params.enabled;
        // Resuming a one-time schedule whose time passed would never run: say so.
        if let ScheduleTiming::Once { at } = &draft.timing
            && params.enabled
            && Utc::now() - *at >= MISSED_GRACE
        {
            return Err(ScheduleError::Invalid("Its time has passed. Pick a new time, then resume it.".into()).into());
        }
        let updated = self.schedule_update(SchedulesUpdateParams { id: params.id, draft })?;
        if !params.enabled {
            self.schedule_stop_in_progress(&updated).await;
        }
        Ok(updated)
    }

    /// The threads this schedule's runs started, each once, with the machine it is on (empty: here) and
    /// whether a run in it is still in progress. The kept thread counts even when no run records it yet.
    fn schedule_session_threads(&self, schedule: &Schedule) -> Result<Vec<SessionThread>> {
        let mut out: Vec<SessionThread> = Vec::new();
        let mut push = |thread_id: ThreadId, machine_id: &str, machine_name: &str, in_progress: bool| match out
            .iter_mut()
            .find(|row| row.thread_id == thread_id && row.machine_id == machine_id)
        {
            Some(row) => row.in_progress |= in_progress,
            None => out.push(SessionThread {
                thread_id,
                machine_id: machine_id.to_string(),
                machine_name: machine_name.to_string(),
                in_progress,
            }),
        };
        for run in self.inner.store.schedule_runs(schedule.id, u32::MAX)? {
            if let Some(thread_id) = run.thread_id {
                let in_progress =
                    run.ended_at.is_none() && matches!(run.outcome, ScheduleRunOutcome::Started | ScheduleRunOutcome::Starting);
                push(thread_id, &run.machine_id, &run.machine_name, in_progress);
            }
        }
        if let Some(thread_id) = schedule.thread_id {
            push(thread_id, &schedule.thread_machine_id, "", false);
        }
        Ok(out)
    }

    /// Stop the runs of this schedule still in progress, here and on the machines they started on.
    /// Returns how many were stopped and the names of machines that could not be asked.
    async fn schedule_stop_in_progress(&self, schedule: &Schedule) -> (u32, Vec<String>) {
        let rows = match self.schedule_session_threads(schedule) {
            Ok(rows) => rows.into_iter().filter(|row| row.in_progress).collect::<Vec<_>>(),
            Err(error) => {
                tracing::warn!(schedule = %schedule.id, %error, "could not read a schedule's runs to stop them");
                return (0, Vec::new());
            }
        };
        self.schedule_sessions_act(schedule, &rows, ScheduleSessionAction::Stop).await
    }

    /// Do `action` to `rows` (this schedule's session threads): the ones here directly, the rest by asking
    /// their machine (`peer.schedules.sessions`, only where it lists `schedules.sessions.v1`). Returns how
    /// many threads it reached and the names of machines it could not reach or that refused some.
    async fn schedule_sessions_act(
        &self,
        schedule: &Schedule,
        rows: &[SessionThread],
        action: ScheduleSessionAction,
    ) -> (u32, Vec<String>) {
        let mut touched = 0u32;
        let mut unreachable: Vec<String> = Vec::new();
        let mut by_machine: Vec<(String, String, Vec<ThreadId>)> = Vec::new();
        for row in rows {
            match by_machine.iter_mut().find(|(id, _, _)| *id == row.machine_id) {
                Some((_, _, ids)) => ids.push(row.thread_id),
                None => by_machine.push((row.machine_id.clone(), row.machine_name.clone(), vec![row.thread_id])),
            }
        }
        for (machine_id, machine_name, thread_ids) in by_machine {
            let here = machine_id.is_empty() || self.remote_hub().is_some_and(|hub| hub.self_id() == machine_id);
            if here {
                for thread_id in thread_ids {
                    match self.schedule_session_act_here(thread_id, action).await {
                        Ok(true) => touched += 1,
                        Ok(false) => {}
                        Err(error) => tracing::warn!(%thread_id, %error, "could not settle a schedule's session thread"),
                    }
                }
                continue;
            }
            let name = self
                .remote_hub()
                .and_then(|hub| hub.target(&machine_id))
                .map(|target| target.name)
                .unwrap_or_else(|| machine_label(&machine_name).to_string());
            match self.schedule_sessions_peer(schedule.id, &machine_id, thread_ids.clone(), action).await {
                Some(reached) => {
                    touched += reached;
                    if (reached as usize) < thread_ids.len() {
                        unreachable.push(name);
                    }
                }
                None => unreachable.push(name),
            }
        }
        (touched, unreachable)
    }

    /// Ask one machine to settle some of this schedule's session threads. `None`: it cannot be asked
    /// (offline, gone, or too old to list `schedules.sessions.v1`).
    async fn schedule_sessions_peer(
        &self,
        schedule_id: ScheduleId,
        machine_id: &str,
        thread_ids: Vec<ThreadId>,
        action: ScheduleSessionAction,
    ) -> Option<u32> {
        let hub = self.remote_hub()?;
        let target = hub.target(machine_id)?;
        if !target.online || target.paused || !has_feature(&target, features::SCHEDULES_SESSIONS_V1) {
            return None;
        }
        let params = PeerSchedulesSessionsParams { schedule_id, thread_ids, action };
        let value = serde_json::to_value(params).ok()?;
        match hub.call(machine_id, methods::PeerSchedulesSessions::NAME, value).await {
            Ok(value) => serde_json::from_value::<PeerSchedulesSessionsResult>(value).ok().map(|result| result.touched),
            Err(error) => {
                tracing::warn!(machine = %target.name, ?error, "could not settle a schedule's sessions there");
                None
            }
        }
    }

    /// One session thread on this machine. `false`: it was already gone (for stop), or is not this
    /// schedule's to touch when a peer asked (checked by the caller).
    async fn schedule_session_act_here(&self, thread_id: ThreadId, action: ScheduleSessionAction) -> Result<bool> {
        match action {
            ScheduleSessionAction::Stop => {
                let Some(thread) = self.inner.store.thread_get(thread_id)? else { return Ok(false) };
                if matches!(thread.status, ThreadStatus::Running | ThreadStatus::AwaitingApproval) {
                    // A run that just started may not have its agent session up yet; pausing or
                    // deleting right then must still stop it, so wait for the session to appear.
                    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(10);
                    loop {
                        match self.stop_thread(thread_id, "the schedule was paused or deleted").await {
                            Ok(()) => break,
                            Err(error)
                                if error.to_string().contains("no live session")
                                    && tokio::time::Instant::now() < deadline
                                    && self.inner.store.thread_get(thread_id)?.is_some_and(|thread| {
                                        matches!(thread.status, ThreadStatus::Running | ThreadStatus::AwaitingApproval)
                                    }) =>
                            {
                                tokio::time::sleep(std::time::Duration::from_millis(50)).await;
                            }
                            Err(error) => return Err(error),
                        }
                    }
                }
                Ok(true)
            }
            ScheduleSessionAction::Archive => {
                if self.inner.store.thread_get(thread_id)?.is_none() {
                    return Ok(true);
                }
                self.archive_thread_for_cleanup(thread_id).await?;
                Ok(true)
            }
            ScheduleSessionAction::Delete => {
                if self.inner.store.thread_get(thread_id)?.is_none() {
                    return Ok(true);
                }
                // Archiving first stops the turn, closes the session, cleans worktrees and tells clients
                // the thread left their lists; the row, its history and a
                // free chat's own folder go after.
                self.delete_thread(thread_id).await?;
                Ok(true)
            }
        }
    }

    /// `peer.schedules.sessions`: the home machine settles the threads this schedule's runs started here.
    /// Each thread must carry the schedule's own row, so a member cannot name arbitrary threads.
    pub(super) async fn peer_schedules_sessions(
        &self,
        params: PeerSchedulesSessionsParams,
    ) -> Result<PeerSchedulesSessionsResult, RpcError> {
        if params.thread_ids.len() > 1000 {
            return Err(RpcError::invalid_params("at most 1000 session threads at a time"));
        }
        let internal = super::remote_delegation::internal;
        let mut touched = 0u32;
        for thread_id in params.thread_ids {
            if self.inner.store.thread_get(thread_id).map_err(internal)?.is_none() {
                // Already gone is the state archive and delete ask for; for stop there is nothing to stop.
                if params.action != ScheduleSessionAction::Stop {
                    touched += 1;
                }
                continue;
            }
            if !self.thread_started_by_schedule(thread_id, params.schedule_id).map_err(internal)? {
                continue;
            }
            if self.schedule_session_act_here(thread_id, params.action).await.map_err(internal)? {
                touched += 1;
            }
        }
        Ok(PeerSchedulesSessionsResult { touched })
    }

    /// Whether this thread's first turns carry the schedule's row: it is a session that schedule started.
    fn thread_started_by_schedule(&self, thread_id: ThreadId, schedule_id: ScheduleId) -> Result<bool> {
        Ok(self.inner.store.events_for_thread(thread_id)?.iter().take(100).any(|event| {
            match &event.payload {
            EventPayload::TurnStarted { message, .. } => message.parts.iter().any(|part| {
                matches!(part, ContentPart::SystemRow { kind: SystemRowKind::Schedule, schedule_id: Some(id), .. } if *id == schedule_id)
            }),
            _ => false,
        }
        }))
    }

    /// `schedules.keep_thread`: point the kept thread at another thread, or at none for a new one. The
    /// schedule's home and Runs on stay as they are; later runs go to the thread's machine. Resuming is
    /// separate (`schedules.set_enabled`), and a resumed run re-checks the thread before sending.
    pub fn schedule_keep_thread(&self, params: SchedulesKeepThreadParams) -> Result<Schedule> {
        let schedule = self.inner.store.schedule_get(params.id)?.ok_or(ScheduleError::NotFound)?;
        if !schedule.thread_policy.keeps_thread() {
            return Err(
                ScheduleError::Invalid("This schedule starts a new thread each run, so it has no kept thread to point.".into()).into()
            );
        }
        let machine_id = match params.thread_id {
            Some(thread_id) => {
                let machine_id = params.machine_id.trim().to_string();
                if machine_id.is_empty() || self.remote_hub().is_some_and(|hub| hub.self_id() == machine_id) {
                    // A thread here can be checked: it must be there, and not itself moved away or archived.
                    match self.inner.store.thread_get(thread_id)? {
                        Some(thread) if thread.project_id == schedule.project_id && thread.status != ThreadStatus::Archived => {
                            if thread.moved.as_ref().is_some_and(|moved| moved.state == MoveState::Departed) {
                                return Err(ScheduleError::Invalid(
                                    "That thread moved to another computer. Point the schedule at the thread there.".into(),
                                )
                                .into());
                            }
                        }
                        _ => return Err(ScheduleError::Invalid("That thread is no longer here. Start a new thread instead.".into()).into()),
                    }
                    String::new()
                } else if self.remote_hub().is_some_and(|hub| hub.target(&machine_id).is_some()) {
                    machine_id
                } else {
                    return Err(
                        ScheduleError::Invalid("That machine is no longer in your network. Start a new thread instead.".into()).into()
                    );
                }
            }
            None => String::new(),
        };
        if !self.inner.store.schedule_repoint(params.id, params.thread_id, &machine_id, Utc::now())? {
            return Err(ScheduleError::NotFound.into());
        }
        self.publish_schedule(params.id);
        self.inner.store.schedule_get(params.id)?.ok_or_else(|| ScheduleError::NotFound.into())
    }

    /// `schedules.delete` (#301): stop a run still in progress, do what was chosen with the threads its
    /// runs started, then remove the schedule and its run history. The schedule is paused first so no new
    /// run claims while its sessions are being settled; when archiving or deleting them cannot reach a
    /// machine that holds some, the schedule stays (paused) and the error says why.
    pub async fn schedule_delete(&self, params: SchedulesDeleteParams) -> Result<SchedulesDeleteResult> {
        let Some(schedule) = self.inner.store.schedule_get(params.id)? else {
            return Err(ScheduleError::NotFound.into());
        };
        if schedule.repo.as_ref().is_some_and(|repo| repo.retired_at.is_none()) {
            return Err(ScheduleError::Invalid(
                "This schedule comes from the repository. Remove it from .koko/schedules.json; its run history stays here until you delete it."
                    .into(),
            )
            .into());
        }
        // Deleting an agent's proposal before approving it declines it: that thread proposes no more (#106).
        if let Some(proposal) = schedule.proposal.as_ref().filter(|proposal| proposal.approved_hash.is_none()) {
            self.inner.store.schedule_proposal_declined(proposal.thread_id, Utc::now())?;
        }
        if schedule.enabled {
            let mut paused = schedule.clone();
            paused.enabled = false;
            paused.next_run_at = None;
            paused.updated_at = Utc::now();
            self.inner.store.schedule_save(&paused)?;
            self.publish_schedule(params.id);
        }
        let schedule = self.inner.store.schedule_get(params.id)?.ok_or(ScheduleError::NotFound)?;
        let rows = self.schedule_session_threads(&schedule)?;
        let mut result = SchedulesDeleteResult::default();
        match params.sessions {
            ScheduleSessionsOnDelete::Keep => {
                let in_progress: Vec<_> = rows.iter().filter(|row| row.in_progress).cloned().collect();
                let (stopped, unreachable) = self.schedule_sessions_act(&schedule, &in_progress, ScheduleSessionAction::Stop).await;
                result.stopped = stopped;
                result.unreachable = unreachable;
            }
            ScheduleSessionsOnDelete::Archive | ScheduleSessionsOnDelete::Delete => {
                let action = if params.sessions == ScheduleSessionsOnDelete::Archive {
                    ScheduleSessionAction::Archive
                } else {
                    ScheduleSessionAction::Delete
                };
                let (touched, unreachable) = self.schedule_sessions_act(&schedule, &rows, action).await;
                if !unreachable.is_empty() {
                    let verb = if action == ScheduleSessionAction::Archive { "archive" } else { "delete" };
                    return Err(ScheduleError::Invalid(format!(
                        "Some of this schedule's sessions are on {}, which can't be reached to {verb} them. The schedule is kept, paused. Bring that computer online and try again, or delete the schedule and keep its sessions.",
                        unreachable.join(", ")
                    ))
                    .into());
                }
                if action == ScheduleSessionAction::Archive {
                    result.archived = touched;
                } else {
                    result.deleted = touched;
                }
            }
        }
        if !self.inner.store.schedule_delete(params.id)? {
            return Err(ScheduleError::NotFound.into());
        }
        self.publish_schedule(params.id);
        Ok(result)
    }

    pub fn schedule_preview(&self, params: SchedulesPreviewParams) -> SchedulesPreviewResult {
        let zone = match timing::zone(&params.time_zone) {
            Ok(zone) => zone,
            Err(error) => return SchedulesPreviewResult { times: Vec::new(), error: Some(error) },
        };
        let count = params.count.unwrap_or(3).clamp(1, 10) as usize;
        match timing::upcoming(&params.timing, &zone, Utc::now(), count) {
            Ok(times) => SchedulesPreviewResult { times, error: None },
            Err(error) => SchedulesPreviewResult { times: Vec::new(), error: Some(error) },
        }
    }

    // ---- firing ----

    /// The scheduler loop. Finishes the runs a restart cut off, then fires due runs until `shutdown`.
    pub async fn schedules_run(self, shutdown: CancellationToken) {
        self.schedules_recover().await;
        // Cleanup works in days, so it reads the list once every few minutes, not every tick.
        let mut cleaned_at: Option<std::time::Instant> = None;
        loop {
            self.schedules_sync_repos();
            self.schedules_observe_wake(wake::sample_now());
            let now = Utc::now();
            if let Err(error) = self.schedules_fire_due(now).await {
                tracing::warn!(error = format!("{error:#}"), "could not run due schedules");
            }
            if cleaned_at.is_none_or(|at| at.elapsed() >= CLEANUP_EVERY) {
                cleaned_at = Some(std::time::Instant::now());
                if let Err(error) = self.schedules_clean_up(now).await {
                    tracing::warn!(error = format!("{error:#}"), "could not clean up finished schedules");
                }
            }
            let wait = self
                .inner
                .store
                .schedules_list(None)
                .ok()
                .and_then(|schedules| schedules.iter().filter(|s| s.enabled).filter_map(|s| s.next_run_at).min())
                // A due time still in the past after firing is a run waiting (for a wake or a slot, #299):
                // its release kicks the loop, so wait the tick instead of spinning on it.
                .map(|next| (next - Utc::now()).to_std().unwrap_or(LOOP_TICK).min(LOOP_TICK))
                .unwrap_or(LOOP_TICK);
            // Sample closely while a wake is unconfirmed, so stability and input are seen as they happen.
            let wait = if self.inner.schedules.wake.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).is_confirmed() {
                wait
            } else {
                wait.min(wake::SAMPLE_WHILE_PENDING)
            };
            tokio::select! {
                _ = shutdown.cancelled() => return,
                _ = tokio::time::sleep(wait) => {}
                _ = self.inner.schedules.kick.notified() => {}
            }
        }
    }

    /// Settle the runs a daemon claimed and did not finish starting. One whose message reached a thread
    /// on this machine before the stop did start, and is recorded so. A prompt-only timed run that
    /// reached nothing runs after the restart instead of failing; the rest keep the failed marking.
    pub(crate) async fn schedules_recover(&self) {
        let starting = match self.inner.store.schedule_runs_starting() {
            Ok(starting) => starting,
            Err(error) => return tracing::warn!(%error, "could not read the schedule runs a restart cut off"),
        };
        for (mut run, message_id) in starting {
            // A steer-or-start run waiting in a thread's queue (#531) is not cut off by a restart:
            // the queued prompt survives here or on the machine that holds the thread, and delivery
            // (or the turn's end) settles the run then. Keep following its message.
            if run.queued && (!run.machine_id.is_empty() || self.inner.store.queue_is_pending(message_id).unwrap_or(false)) {
                if run.machine_id.is_empty() {
                    self.track_schedule_message(message_id, run.id, run.trigger != ScheduleRunTrigger::Manual);
                }
                self.publish_schedule(run.schedule_id);
                continue;
            }
            let delivered = if run.machine_id.is_empty() { self.delivered_thread(message_id) } else { None };
            let schedule = self.inner.store.schedule_get(run.schedule_id).ok().flatten();
            // A prompt-only timed run claimed but never accepted runs after the restart, the same
            // as if the stop had been a crash. An accepted launch (delivered) never
            // runs twice, and a paused schedule or a manual run keeps the failed marking below. A run
            // with a check or script may already have done work when the host stopped, so it is never
            // rerun; only a prompt-only launch that reached nothing is recovered.
            let recoverable = delivered.is_none()
                && !run.queued
                && run.trigger != ScheduleRunTrigger::Manual
                && run.due_at.is_some()
                && schedule
                    .as_ref()
                    .is_some_and(|schedule| schedule.enabled && schedule.pre_run_check.is_none() && schedule.script.is_none());
            if recoverable && let Some(schedule) = schedule.clone() {
                // Launch the same run again. The claim already moved the next due time on, so the
                // recovered slot cannot double-fire, and whatever next due time stands now (an edit,
                // or a later slot claimed after a long stop) is left alone. The run, thread and
                // message ids dedupe wherever the first attempt did land: here the receipts above say
                // it reached nothing, and on another machine the same ids are sent again to the same
                // machine, so an accepted prompt is recorded as started and never delivered twice.
                let this = self.clone();
                tokio::spawn(async move { this.schedule_launch(&schedule, run, message_id).await });
                continue;
            }
            match delivered {
                Some(thread_id)
                    if !(run.queued
                        && self.inner.store.queue_receipt(message_id).ok().flatten().is_some()
                        && self.inner.store.turn_started_receipt_any(message_id).ok().flatten().is_none()
                        && self.inner.store.steering_receipt(message_id).ok().flatten().is_none()) =>
                {
                    run.outcome = ScheduleRunOutcome::Started;
                    run.queued = false;
                    run.thread_id = Some(thread_id);
                    run.reason = None;
                    self.track_schedule_message(message_id, run.id, run.trigger != ScheduleRunTrigger::Manual);
                    if let Ok(Some(schedule)) = self.inner.store.schedule_get(run.schedule_id)
                        && schedule.thread_policy.keeps_thread()
                        && schedule.thread_id != Some(thread_id)
                    {
                        let _ = self.inner.store.schedule_keep_thread(schedule.id, Some(thread_id), "", schedule.updated_at);
                    }
                }
                _ => {
                    run.outcome = ScheduleRunOutcome::Failed;
                    run.queued = false;
                    // A check or script may already have done work, so say that instead of claiming
                    // the run never started.
                    let command_may_have_run = delivered.is_none()
                        && schedule.as_ref().is_some_and(|schedule| schedule.pre_run_check.is_some() || schedule.script.is_some());
                    run.reason = Some(if command_may_have_run { COMMAND_RESTART_REASON } else { RESTART_REASON }.into());
                    run.ended_at = Some(Utc::now());
                    // It never reached a thread, so it has none to open.
                    run.thread_id = None;
                }
            }
            if let Err(error) = self.inner.store.schedule_run_update(&run) {
                tracing::warn!(schedule = %run.schedule_id, %error, "could not record a schedule run a restart cut off");
            }
            // A finish-relative cadence counts from this end, as for any ended run; other timings
            // keep the next due time the claim already set.
            if let Some(ended) = run.ended_at {
                self.schedule_after_finish_next(run.schedule_id, &run, ended);
            }
            self.publish_schedule(run.schedule_id);
        }
    }

    /// The thread on this machine that got `message_id`, sent or waiting in its queue.
    fn delivered_thread(&self, message_id: Uuid) -> Option<ThreadId> {
        if let Ok(Some((thread_id, _, _))) = self.inner.store.turn_started_receipt_any(message_id) {
            return Some(thread_id);
        }
        if let Ok(Some((thread_id, _, _))) = self.inner.store.steering_receipt(message_id) {
            return Some(thread_id);
        }
        self.inner.store.queue_receipt(message_id).ok().flatten().map(|queued| queued.thread_id)
    }

    /// Fire every schedule due at `now`. Each due time is claimed before anything starts.
    pub(crate) async fn schedules_fire_due(&self, now: DateTime<Utc>) -> Result<()> {
        // During a drain due runs wait unclaimed (#305), like the wake gate
        // below: their due times stay put and catch-up fires them after.
        if self.inner.drain.is_draining() {
            return Ok(());
        }
        let mut schedules = self.inner.store.schedules_list(None)?;
        // A due time written while this machine's clock was ahead sits far past
        // the timing's own next occurrence once the clock is corrected, and
        // only a due time at or before now ever fires: the schedule would stay
        // silent until the stored time. Pull such a time back to the timing's
        // next occurrence. This runs before the wake gate, so the corrected
        // time is what clients see while a wake is still unconfirmed.
        for schedule in &mut schedules {
            let Some(stored) = schedule.next_run_at.filter(|_| schedule.enabled) else { continue };
            let zone = timing::zone(&schedule.time_zone).unwrap_or(jiff::tz::TimeZone::UTC);
            let recalculated = match timing::recalculated_next(&schedule.timing, &zone, stored, now) {
                Ok(recalculated) => recalculated,
                Err(_) => continue,
            };
            if let Some(next) = recalculated
                && self.inner.store.schedule_recalculate_next(schedule.id, stored, schedule.updated_at, next)?
            {
                tracing::info!(schedule = %schedule.id, "a schedule due time written under an ahead clock was recalculated");
                schedule.next_run_at = Some(next);
                self.publish_schedule(schedule.id);
            }
        }
        // Confirmed wake (#419): while it is unconfirmed, due runs wait unclaimed. Their due times stay
        // put, so nothing is dropped and catch-up coalesces whatever passed once the gate opens.
        let (confirmed, release, sleep_evidence) = {
            let gate = self.inner.schedules.wake.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            (gate.is_confirmed(), gate.last_release(), gate.last_sleep_evidence())
        };
        if !confirmed {
            let due: Vec<ScheduleId> = schedules
                .iter()
                .filter(|schedule| schedule.enabled && schedule.next_run_at.is_some_and(|due| due <= now))
                .map(|schedule| schedule.id)
                .collect();
            let newly_held: Vec<ScheduleId> = {
                let mut held = self.inner.schedules.wake_held.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
                held.retain(|id| due.contains(id));
                due.iter().copied().filter(|id| held.insert(*id)).collect()
            };
            for id in newly_held {
                tracing::info!(schedule = %id, "a due schedule waits for a confirmed wake");
                self.publish_schedule(id);
            }
            return Ok(());
        }
        let held = std::mem::take(&mut *self.inner.schedules.wake_held.lock().unwrap_or_else(|poisoned| poisoned.into_inner()));
        // Bounded parallel runs (#299): due runs claim in due order while a slot is free; the rest wait
        // unclaimed, so nothing is lost or doubled and pausing or deleting stops them.
        schedules.sort_by_key(|schedule| (schedule.next_run_at, schedule.created_at, schedule.id));
        let reserved = self.inner.schedules.slot_reserved.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let mut active = self.inner.store.schedule_active_run_count()? + *reserved;
        let mut waiting: Vec<ScheduleId> = Vec::new();
        for schedule in schedules {
            let Some(due) = schedule.next_run_at.filter(|due| schedule.enabled && *due <= now) else { continue };
            let zone = match timing::zone(&schedule.time_zone) {
                Ok(zone) => zone,
                Err(error) => {
                    tracing::warn!(schedule = %schedule.id, %error, "a schedule's time zone is unknown here; reading it as UTC");
                    jiff::tz::TimeZone::UTC
                }
            };
            let (occurrences, next) = match timing::catch_up(&schedule.timing, &zone, due, now, CATCH_UP_CAP) {
                Ok(counted) => counted,
                Err(error) => {
                    tracing::warn!(schedule = %schedule.id, %error, "a schedule's timing no longer parses; pausing it");
                    (1, None)
                }
            };
            let late = now - due > MISSED_GRACE;
            let skip = late && schedule.missed == ScheduleMissed::Skip;
            // Sleep is claimed only for a run this wake held, with sleep evidence behind it.
            let held_sleep = sleep_evidence && held.contains(&schedule.id);
            let after_sleep = late && held_sleep;
            // A skipped missed run executes nothing, so it never waits for a slot (#299).
            if !skip && active >= MAX_PARALLEL_RUNS {
                waiting.push(schedule.id);
                continue;
            }
            // A finish-relative run's next due time waits for this run to end (#299); a skipped one ends
            // now, so its interval counts from here.
            let next = match schedule.timing.after_finish_minutes() {
                Some(minutes) if skip => Some(now + chrono::Duration::minutes(i64::from(minutes))),
                Some(_) => None,
                None => next,
            };
            let mut run = ScheduleRun {
                id: Uuid::now_v7(),
                schedule_id: schedule.id,
                due_at: Some(due),
                occurrences,
                trigger: if late { ScheduleRunTrigger::CatchUp } else { ScheduleRunTrigger::Scheduled },
                started_at: now,
                machine_id: String::new(),
                machine_name: String::new(),
                thread_id: None,
                outcome: if skip { ScheduleRunOutcome::Skipped } else { ScheduleRunOutcome::Starting },
                queued: false,
                reason: match (skip, held.contains(&schedule.id).then_some(release).flatten()) {
                    (true, Some(release)) => Some(format!("{} {}", missed_reason(occurrences), release.waited_reason(held_sleep))),
                    (true, None) => Some(missed_reason(occurrences)),
                    (false, Some(release)) => Some(release.waited_reason(held_sleep).to_string()),
                    (false, None) => None,
                },
                late_note: late.then(|| late_words(due, now, &zone, after_sleep, skip).0),
                after_sleep,
                ended_at: skip.then_some(now),
                check_output: None,
                output: None,
            };
            if !skip && schedule.thread_policy == ScheduleThreadPolicy::NewEach {
                run.thread_id = Some(Uuid::now_v7());
            }
            let message_id = Uuid::now_v7();
            let claim = ScheduleClaim { expected_due: Some(due), next_run_at: next, message_id };
            if !self.inner.store.schedule_claim(&run, &claim)? {
                continue;
            }
            self.publish_schedule(schedule.id);
            if !skip {
                active += 1;
                let this = self.clone();
                let schedule = Schedule { next_run_at: next, ..schedule };
                tokio::spawn(async move { this.schedule_launch(&schedule, run, message_id).await });
            }
        }
        // Publish the waits that started and the ones that ended without claiming (paused, deleted, or a
        // timing edit moved the due time), so waiting is never silent and never stale (#299).
        let changed: Vec<ScheduleId> = {
            let mut slot_held = self.inner.schedules.slot_held.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            let changed: Vec<ScheduleId> = waiting
                .iter()
                .copied()
                .filter(|id| !slot_held.contains(id))
                .chain(slot_held.iter().copied().filter(|id| !waiting.contains(id)))
                .collect();
            *slot_held = waiting.iter().copied().collect();
            changed
        };
        drop(reserved);
        // A held run that waited for a slot keeps its wake marking, so its note survives the wait.
        {
            let mut wake_held = self.inner.schedules.wake_held.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            wake_held.extend(waiting.iter().copied().filter(|id| held.contains(id)));
        }
        for id in changed {
            tracing::info!(schedule = %id, "a due schedule's run-slot wait changed");
            self.publish_schedule(id);
        }
        Ok(())
    }

    /// Run now: one run outside the timing. Waits until it started (or was skipped) and returns it.
    /// This is the local caller's shape (#497): it can watch the launch finish.
    pub async fn schedule_run_now(&self, id: ScheduleId) -> Result<ScheduleRun> {
        self.schedule_run_now_inner(id, false).await
    }

    /// Run now for a caller on another machine or device (#497): answer as soon as the run is
    /// accepted, with its record persisted and the change broadcast, and launch in the background.
    /// A slow pre-run check or turn start then cannot outlast the link and read as a failure that
    /// invites a duplicate run; progress arrives through the normal schedule changes, and a run
    /// cut off after acceptance settles through the restart recovery like any other.
    pub async fn schedule_run_now_accepted(&self, id: ScheduleId) -> Result<ScheduleRun> {
        self.schedule_run_now_inner(id, true).await
    }

    async fn schedule_run_now_inner(&self, id: ScheduleId, return_on_accept: bool) -> Result<ScheduleRun> {
        let schedule = self.inner.store.schedule_get(id)?.ok_or(ScheduleError::NotFound)?;
        if let Some(repo) = &schedule.repo
            && !repo.approved()
        {
            let reason = match repo.state() {
                ScheduleRepoState::Retired => "This schedule was removed from the repository, so it can’t run again.",
                _ => "Review and approve this schedule from the repository before it runs.",
            };
            return Err(ScheduleError::Invalid(reason.into()).into());
        }
        if schedule.proposal.as_ref().is_some_and(|proposal| !proposal.approved()) {
            return Err(ScheduleError::Invalid(proposal::NEEDS_APPROVAL.into()).into());
        }
        // Bounded parallel runs (#299): Run now waits for a free slot too, visibly. Pausing (when it was
        // on) or deleting the schedule stops the wait; a run of an already-paused schedule still goes.
        let was_enabled = schedule.enabled;
        let mut announced = false;
        loop {
            {
                let mut reserved = self.inner.schedules.slot_reserved.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
                if self.inner.store.schedule_active_run_count()? + *reserved < MAX_PARALLEL_RUNS {
                    *reserved += 1;
                    break;
                }
            }
            if !announced {
                announced = true;
                self.inner.schedules.slot_held_manual.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).insert(id);
                self.publish_schedule(id);
            }
            tokio::time::sleep(Duration::from_millis(200)).await;
            match self.inner.store.schedule_get(id)? {
                None => {
                    self.inner.schedules.slot_held_manual.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).remove(&id);
                    return Err(ScheduleError::NotFound.into());
                }
                Some(current) if was_enabled && !current.enabled => {
                    self.inner.schedules.slot_held_manual.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).remove(&id);
                    self.publish_schedule(id);
                    return Err(ScheduleError::Invalid("The schedule was paused while its run waited for a slot.".into()).into());
                }
                _ => {}
            }
        }
        if announced {
            self.inner.schedules.slot_held_manual.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).remove(&id);
        }
        // The schedule as it is now, after any wait: an edit during the wait is the one that runs.
        let schedule = match self.inner.store.schedule_get(id) {
            Ok(Some(schedule)) => schedule,
            Ok(None) => {
                *self.inner.schedules.slot_reserved.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) -= 1;
                return Err(ScheduleError::NotFound.into());
            }
            Err(error) => {
                *self.inner.schedules.slot_reserved.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) -= 1;
                return Err(error);
            }
        };
        let now = Utc::now();
        let run = ScheduleRun {
            id: Uuid::now_v7(),
            schedule_id: id,
            due_at: None,
            occurrences: 1,
            trigger: ScheduleRunTrigger::Manual,
            started_at: now,
            machine_id: String::new(),
            machine_name: String::new(),
            thread_id: (schedule.thread_policy == ScheduleThreadPolicy::NewEach).then(Uuid::now_v7),
            outcome: ScheduleRunOutcome::Starting,
            queued: false,
            reason: None,
            late_note: None,
            after_sleep: false,
            ended_at: None,
            check_output: None,
            output: None,
        };
        let message_id = Uuid::now_v7();
        let run_id = run.id;
        let claimed = self.inner.store.schedule_claim(&run, &ScheduleClaim { expected_due: None, next_run_at: None, message_id });
        // The claimed run counts itself from here; the reservation only covered the claim.
        *self.inner.schedules.slot_reserved.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) -= 1;
        if !claimed? {
            return Err(ScheduleError::NotFound.into());
        }
        // The accepted run is visible before it launches (#497), not only once the launch lands.
        self.publish_schedule(id);
        if return_on_accept {
            let this = self.clone();
            tokio::spawn(async move { this.schedule_launch(&schedule, run, message_id).await });
            // The persisted record, as accepted: starting, with its run id.
            return self.inner.store.schedule_run_get(run_id)?.ok_or_else(|| ScheduleError::NotFound.into());
        }
        // Boxed: the launch future is large enough to overflow a test thread's stack when inlined into callers.
        Ok(Box::pin(self.schedule_launch(&schedule, run, message_id)).await)
    }

    /// A scheduled finish-relative run ended at `ended`: its next due time is the interval after that
    /// (#299). Manual runs leave the timing alone. The store guard lets a pause, resume or edit win.
    fn schedule_after_finish_next(&self, schedule_id: ScheduleId, run: &ScheduleRun, ended: DateTime<Utc>) {
        if run.due_at.is_none() {
            return;
        }
        if let Ok(Some(schedule)) = self.inner.store.schedule_get(schedule_id)
            && let Some(minutes) = schedule.timing.after_finish_minutes()
        {
            let _ = self.inner.store.schedule_next_after_finish(schedule_id, ended + chrono::Duration::minutes(i64::from(minutes)));
        }
    }

    /// Start one claimed run and record how it went. Never fails: a failure is the run's outcome.
    pub(super) async fn schedule_launch(&self, schedule: &Schedule, mut run: ScheduleRun, message_id: Uuid) -> ScheduleRun {
        if !self.inner.schedules.launching.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).insert(run.id) {
            return run;
        }
        // A run that waited for a confirmed wake (#419) keeps that note whatever its outcome.
        let waited = run.reason.clone().filter(|reason| reason.starts_with("Waited for a confirmed wake"));
        let (mut outcome, reason) = match Box::pin(self.schedule_launch_inner(schedule, &mut run, message_id)).await {
            // A started run may carry a note (a machine that won't report how it ends).
            Ok(LaunchOutcome::Started) => (ScheduleRunOutcome::Started, run.reason.take()),
            // Queued behind the turn in progress (#531): not started, not ended, and not a success
            // until the agent receives the prompt; delivery flips it to `started`.
            Ok(LaunchOutcome::Queued) => (ScheduleRunOutcome::Starting, Some("Queued behind the turn in progress.".into())),
            Ok(LaunchOutcome::Skipped(skipped)) => (ScheduleRunOutcome::Skipped, Some(skipped)),
            Ok(LaunchOutcome::Succeeded) => (ScheduleRunOutcome::Succeeded, None),
            Ok(LaunchOutcome::Failed(reason)) => (ScheduleRunOutcome::Failed, Some(reason)),
            Err(error) => {
                tracing::warn!(schedule = %schedule.id, error = format!("{error:#}"), "a schedule run did not start");
                (ScheduleRunOutcome::Failed, Some(run_failure(&error)))
            }
        };
        if matches!(outcome, ScheduleRunOutcome::Succeeded | ScheduleRunOutcome::Failed)
            && run.ended_at.is_none()
            && schedule.script.is_some()
        {
            run.ended_at = Some(Utc::now());
        }
        run.outcome = outcome;
        run.reason = match (reason, waited.clone()) {
            (Some(reason), Some(waited)) if reason != waited => Some(format!("{reason} {waited}")),
            (reason, waited) => reason.or(waited),
        };
        run.queued = outcome == ScheduleRunOutcome::Starting;
        if outcome != ScheduleRunOutcome::Started && !run.queued {
            // Skipped or failed at launch: the run ended here, so a finish-relative interval counts
            // from now (#299).
            run.ended_at = Some(Utc::now());
            let _ = self.inner.store.meta_delete_prefix(&format!("{RUN_MESSAGE_PREFIX}{message_id}"));
            if schedule.thread_policy == ScheduleThreadPolicy::NewEach || schedule.script.is_some() {
                run.thread_id = None;
            }
        }
        // The turn may have finished while the launch was still recording it (a fast reply, for
        // example after a failover inside the launch): that end is already stored and matched by
        // run and turn identity, so this stale launch copy must not resurrect the run as running.
        // Keep the stored end and fill only what the launch learned that it lacks.
        if let Ok(Some(stored)) = self.inner.store.schedule_run_get(run.id)
            && stored.ended_at.is_some()
            && stored.ended_at != run.ended_at
        {
            let mut merged = stored;
            if merged.thread_id.is_none() {
                merged.thread_id = run.thread_id;
            }
            if merged.check_output.is_none() {
                merged.check_output = run.check_output.take();
            }
            if merged.output.is_none() {
                merged.output = run.output.take();
            }
            if merged.machine_id.is_empty() {
                merged.machine_id = run.machine_id.clone();
                merged.machine_name = run.machine_name.clone();
            }
            if merged.reason.is_none() {
                merged.reason = waited.clone();
            }
            run = merged;
            outcome = run.outcome;
        }
        // A successful run clears the permission-block count (#460) in the same transaction as
        // its result; every other launch outcome is a plain guarded run write.
        let recorded = if outcome == ScheduleRunOutcome::Succeeded {
            self.inner
                .store
                .schedule_run_finish(&run, ScheduleRunBlockEffect::Clear { key: &Self::permission_blocks_key(schedule.id) })
                .map(|finish| finish.written)
        } else {
            self.inner.store.schedule_run_update(&run)
        };
        if let Err(error) = recorded {
            tracing::warn!(schedule = %schedule.id, %error, "could not record a schedule run");
        }
        if let Some(ended) = run.ended_at {
            self.schedule_after_finish_next(schedule.id, &run, ended);
        } else if outcome == ScheduleRunOutcome::Started
            && run.reason.as_deref().is_some_and(|reason| reason.starts_with("Result not reported"))
        {
            // Its finish can never be known here: restart the interval at launch rather than stall (#299).
            self.schedule_after_finish_next(schedule.id, &run, Utc::now());
        }
        self.inner.schedules.launching.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).remove(&run.id);
        self.publish_schedule(schedule.id);
        // A completed script run spends a one-time schedule, as a completed turn does.
        if outcome == ScheduleRunOutcome::Succeeded {
            self.schedule_spend_once(&run);
        }
        run
    }

    async fn schedule_launch_inner(&self, schedule: &Schedule, run: &mut ScheduleRun, message_id: Uuid) -> Result<LaunchOutcome> {
        let project = self
            .inner
            .store
            .project_get(schedule.project_id)?
            .ok_or_else(|| anyhow!("The schedule's project was removed. Choose another project."))?;
        let keep = schedule.thread_policy.keeps_thread();
        let kept = schedule.thread_id.filter(|_| keep);
        if let Some(thread_id) = kept {
            self.ensure_pal_awake(thread_id)?;
        }
        // A late run carries its timing to the model; the prompt itself is never rewritten.
        let (late_context, late_label) = match (run.late_note.as_ref(), run.due_at) {
            (Some(_), Some(due)) => {
                let zone = timing::zone(&schedule.time_zone).unwrap_or(jiff::tz::TimeZone::UTC);
                let (_, context, label) = late_words(due, Utc::now(), &zone, run.after_sleep, false);
                (Some(context), Some(label))
            }
            _ => (None, None),
        };
        let mut launch = ScheduleLaunch {
            schedule_id: schedule.id,
            schedule_name: schedule.name.clone(),
            prompt: schedule.prompt.clone(),
            late_context,
            late_label,
            pre_run_check: schedule.pre_run_check.clone(),
            script: schedule.script.clone(),
            provider: schedule.provider.clone(),
            model: schedule.model.clone(),
            effort: schedule.effort.clone(),
            permission_mode: schedule.permission_mode,
            // A kept thread that was archived or removed is replaced by one with the run's own id; one that
            // moved to another machine pauses the schedule instead (see the module note).
            thread_id: run.thread_id.unwrap_or(run.id),
            message_id,
            continue_thread: kept,
            fresh_session: schedule.thread_policy == ScheduleThreadPolicy::FreshSession,
            delivery: schedule.delivery,
            run_id: None,
            // Timer-fired runs are unattended (#460); Run now is attended. A peer only hears it when it
            // lists the feature (set per placement below).
            unattended: run.trigger != ScheduleRunTrigger::Manual,
        };
        let candidates = if !run.machine_id.is_empty() {
            // A run a restart cut off goes back where it was sent, where its ids dedupe.
            vec![self.placement_of(&run.machine_id, &run.machine_name)]
        } else if let Some(_thread) = kept {
            vec![self.placement_of(&schedule.thread_machine_id, "")]
        } else {
            match self.schedule_candidates(schedule, &project) {
                Ok(candidates) => candidates,
                Err(reason) => return Ok(LaunchOutcome::Skipped(reason)),
            }
        };
        let mut last_skip = None;
        for placement in candidates {
            // An earlier placement's turn already ended this run: never start it again on the
            // next machine, and never overwrite its end with this stale copy.
            if self.inner.store.schedule_run_get(run.id)?.is_some_and(|stored| stored.ended_at.is_some()) {
                return Ok(LaunchOutcome::Started);
            }
            (run.machine_id, run.machine_name) = match &placement {
                Placement::Here => (String::new(), self.home_name()),
                Placement::Peer { id, name } => (id.clone(), name.clone()),
            };
            // Saved before the start, so a restart sends a cut-off run to the same machine.
            self.inner.store.schedule_run_update(run)?;
            // Followed from before the send: the turn starts inside it.
            // An older machine never sees the flag and keeps waiting as before (#460); a later
            // candidate that does list it, or this machine, still gets it.
            launch.unattended = run.trigger != ScheduleRunTrigger::Manual
                && match &placement {
                    Placement::Here => true,
                    Placement::Peer { id, .. } => self
                        .remote_hub()
                        .and_then(|hub| hub.target(id))
                        .is_some_and(|target| has_feature(&target, features::SCHEDULES_PERMISSION_BLOCK_V1)),
                };
            if placement == Placement::Here {
                self.track_schedule_message(message_id, run.id, launch.unattended);
            }
            let result = match &placement {
                Placement::Here => self.schedule_launch_here(&project, &launch, true).await.map_err(LaunchFailure::Error),
                Placement::Peer { id, name } => {
                    let reports = self
                        .remote_hub()
                        .and_then(|hub| hub.target(id))
                        .is_some_and(|target| has_feature(&target, features::SCHEDULES_REPORT_V1));
                    launch.run_id = reports.then_some(run.id);
                    if !reports {
                        run.reason = Some(format!("Result not reported by {name} (update Koko there)"));
                    }
                    // Steering is asked only of a machine that lists it (and reports delivery):
                    // an older machine queues the prompt, as it always did (#531).
                    let steers = self
                        .remote_hub()
                        .and_then(|hub| hub.target(id))
                        .is_some_and(|target| has_feature(&target, features::SCHEDULES_STEER_V1));
                    if !steers || !reports {
                        launch.delivery = ScheduleDelivery::Queue;
                    }
                    self.schedule_launch_peer(id, name, &project, &launch).await
                }
            };
            match result {
                Ok(ScheduleLaunchResult::Started { thread_id, check_output, queued }) => {
                    run.check_output = check_output;
                    run.thread_id = Some(thread_id);
                    if keep && schedule.thread_id != Some(thread_id) {
                        let machine = match &placement {
                            Placement::Here => String::new(),
                            Placement::Peer { id, .. } => id.clone(),
                        };
                        // An edit during the run (another project, machine or mode) wins over this binding.
                        self.inner.store.schedule_keep_thread(schedule.id, Some(thread_id), &machine, schedule.updated_at)?;
                    }
                    return Ok(if queued { LaunchOutcome::Queued } else { LaunchOutcome::Started });
                }
                Ok(ScheduleLaunchResult::CheckSkipped { reason, check_output }) => {
                    run.check_output = check_output;
                    run.thread_id = None;
                    return Ok(LaunchOutcome::Skipped(reason));
                }
                Ok(ScheduleLaunchResult::ScriptSucceeded { check_output, output }) => {
                    run.check_output = check_output;
                    run.output = output;
                    run.thread_id = None;
                    run.ended_at = Some(Utc::now());
                    return Ok(LaunchOutcome::Succeeded);
                }
                Ok(ScheduleLaunchResult::ScriptFailed { reason, check_output, output }) => {
                    run.check_output = check_output;
                    run.output = output;
                    run.thread_id = None;
                    run.ended_at = Some(Utc::now());
                    return Ok(LaunchOutcome::Failed(reason));
                }
                Ok(ScheduleLaunchResult::Busy) => {
                    run.thread_id = kept;
                    return Ok(LaunchOutcome::Skipped(
                        "The previous run hadn't started yet and is still queued, so this one was skipped instead of stacking another copy.".into(),
                    ));
                }
                Ok(ScheduleLaunchResult::Moved { thread_id, machine_id, machine_name }) => {
                    run.thread_id = kept;
                    return Ok(LaunchOutcome::Skipped(self.schedule_pause_moved(schedule, thread_id, &machine_id, &machine_name)?));
                }
                Ok(ScheduleLaunchResult::Moving { machine_name }) => {
                    run.thread_id = kept;
                    return Ok(LaunchOutcome::Skipped(format!(
                        "The thread this schedule continues is moving to {}, so the run was skipped.",
                        machine_label(&machine_name)
                    )));
                }
                Err(LaunchFailure::Skip(reason)) => last_skip = Some(reason),
                // `any`: a member without a checkout is not a failure; the next one may have it.
                Err(LaunchFailure::NoCheckout(reason)) if schedule.machine == ScheduleMachine::Any => last_skip = Some(reason),
                Err(LaunchFailure::NoCheckout(reason)) => return Err(anyhow!(reason)),
                Err(LaunchFailure::Error(error)) => return Err(error),
            }
            launch.continue_thread = kept;
            launch.delivery = schedule.delivery;
            run.reason = None;
        }
        run.machine_id.clear();
        run.machine_name.clear();
        Ok(LaunchOutcome::Skipped(match schedule.machine {
            ScheduleMachine::Any => "No online machine has this project, so the run was skipped.".into(),
            _ => last_skip.unwrap_or_else(|| "No machine could run it.".into()),
        }))
    }

    /// The kept thread moved: pause the schedule with the reason and where the thread went, and return the
    /// run's skip reason. The pause writes only to the row the run read, so an edit made while the run was
    /// starting (a re-point, a resume) wins; the run is skipped either way, and the next run re-checks.
    fn schedule_pause_moved(
        &self,
        schedule: &Schedule,
        thread_id: Option<ThreadId>,
        machine_id: &str,
        machine_name: &str,
    ) -> Result<String> {
        let hub = self.remote_hub();
        let here = hub.as_ref().is_some_and(|hub| hub.self_id() == machine_id);
        let name = hub
            .as_ref()
            .and_then(|hub| hub.target(machine_id))
            .map(|target| target.name)
            .filter(|name| !name.trim().is_empty())
            .unwrap_or_else(|| machine_label(machine_name).to_string());
        let moved_thread = thread_id.map(|thread_id| MovedThreadTarget {
            thread_id,
            machine_id: if here { String::new() } else { machine_id.to_string() },
            machine_name: name.clone(),
        });
        let reason = format!(
            "The thread this schedule continues moved to {name}. Point the schedule at the moved thread, or start a new thread, to resume it."
        );
        self.inner.store.schedule_pause_moved(schedule.id, &reason, moved_thread.as_ref(), schedule.updated_at, Utc::now())?;
        Ok(format!("The thread this schedule continues moved to {name}, so the run was skipped."))
    }

    fn home_name(&self) -> String {
        self.remote_hub().map(|hub| hub.self_name()).unwrap_or_else(crate::rpc::hostname)
    }

    fn placement_of(&self, machine_id: &str, name: &str) -> Placement {
        match self.remote_hub() {
            Some(hub) if !machine_id.is_empty() && hub.self_id() != machine_id => Placement::Peer {
                id: machine_id.to_string(),
                name: hub
                    .target(machine_id)
                    .map(|target| target.name)
                    .unwrap_or_else(|| if name.is_empty() { machine_id.to_string() } else { name.to_string() }),
            },
            _ => Placement::Here,
        }
    }

    /// The machines a run may start on, in the order to try them, or why there is none.
    pub(super) fn schedule_candidates(&self, schedule: &Schedule, project: &Project) -> Result<Vec<Placement>, String> {
        match &schedule.machine {
            ScheduleMachine::Home => Ok(vec![Placement::Here]),
            ScheduleMachine::Fixed { machine_id, name } => Ok(vec![self.placement_of(machine_id, name)]),
            ScheduleMachine::Any => {
                let mut out = Vec::new();
                if Path::new(&project.path).is_dir() {
                    out.push(Placement::Here);
                }
                if let Some(hub) = self.remote_hub()
                    && (project.repo.as_ref().is_some_and(|repo| !repo.is_empty()) || !project.repos.is_empty())
                {
                    let mut targets: Vec<_> = hub.targets().into_iter().filter(|target| target.online && !target.paused).collect();
                    targets.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()).then(a.id.cmp(&b.id)));
                    out.extend(targets.into_iter().map(|target| Placement::Peer { id: target.id, name: target.name }));
                }
                if out.is_empty() {
                    return Err("No online machine has this project, so the run was skipped.".into());
                }
                Ok(out)
            }
        }
    }

    async fn schedule_launch_peer(
        &self,
        id: &str,
        name: &str,
        project: &Project,
        launch: &ScheduleLaunch,
    ) -> Result<ScheduleLaunchResult, LaunchFailure> {
        let hub = self.remote_hub().ok_or_else(|| LaunchFailure::Skip(format!("{name} can't be reached: the machine network is off.")))?;
        let Some(target) = hub.target(id) else {
            return Err(LaunchFailure::Error(anyhow!("{name} is no longer in your network. Choose another machine for this schedule.")));
        };
        if !target.online || target.paused {
            return Err(LaunchFailure::Skip(format!("{} was offline, so the run was skipped.", target.name)));
        }
        if (launch.pre_run_check.is_some() || launch.script.is_some()) && !has_feature(&target, features::SCHEDULES_SCRIPT_V1) {
            return Err(LaunchFailure::NoCheckout(format!("Update Koko on {} to run this schedule there.", target.name)));
        }
        if launch.fresh_session && launch.continue_thread.is_some() && !has_feature(&target, features::SCHEDULES_FRESH_SESSION_V1) {
            return Err(LaunchFailure::NoCheckout(format!("Update Koko on {} to run this schedule there.", target.name)));
        }
        // A group is matched to the target's copy of the group, which only machines with the flag can do: an older
        // one would look for a checkout of the primary repository alone.
        let group = if project.kind == ProjectKind::Group {
            if !has_feature(&target, features::SCHEDULES_GROUP_V1) {
                return Err(LaunchFailure::NoCheckout(format!("Update Koko on {} to run this group's schedules there.", target.name)));
            }
            Some(self.group_match(project).await).filter(|group| !group.repos.is_empty())
        } else {
            None
        };
        let primary = group.as_ref().and_then(|group| group.repos.first()).map(|repo| repo.repo.clone());
        let Some(repo) = project.repo.clone().filter(|repo| !repo.is_empty()).or(primary) else {
            return Err(LaunchFailure::NoCheckout(format!(
                "{} isn't a git repository, so it can run only on {}.",
                project.name,
                self.home_name()
            )));
        };
        let params = PeerSchedulesStartParams { repo, project_name: project.name.clone(), launch: launch.clone(), group };
        let value = serde_json::to_value(params).map_err(|error| LaunchFailure::Error(error.into()))?;
        match hub.call(id, PeerSchedulesStart::NAME, value).await {
            Ok(value) => serde_json::from_value(value).map_err(|error| LaunchFailure::Error(error.into())),
            Err(CallFailure::Offline(_)) => Err(LaunchFailure::Skip(format!("{} was offline, so the run was skipped.", target.name))),
            Err(CallFailure::Gone(reason)) => Err(LaunchFailure::Error(anyhow!(reason))),
            Err(CallFailure::Remote(error)) if error.code == codes::METHOD_NOT_FOUND => {
                Err(LaunchFailure::NoCheckout(format!("Update Koko on {} to run schedules there.", target.name)))
            }
            Err(CallFailure::Remote(error)) if error.code == codes::NOT_FOUND => Err(LaunchFailure::NoCheckout(error.message)),
            Err(CallFailure::Remote(error)) => Err(LaunchFailure::Error(anyhow!(error.message))),
        }
    }

    /// Start or continue a run's thread on this machine. Repeating it with the same ids starts nothing new.
    /// `report_moved`: the home machine understands a moved or moving kept thread being reported instead of
    /// replaced (`schedules.moved_thread.v1`); without it, a moved thread gets the older replacement.
    pub(crate) async fn schedule_launch_here(
        &self,
        project: &Project,
        launch: &ScheduleLaunch,
        report_moved: bool,
    ) -> Result<ScheduleLaunchResult> {
        let project_id = project.id;
        // The pre-run check and a script run here, in this machine's checkout (#298), before any thread
        // work. Their result is remembered under the message id, so a repeated request after a lost
        // answer neither re-runs the command nor starts the prompt past a gate that already said no.
        let mut check_output = None;
        if launch.pre_run_check.is_some() || launch.script.is_some() {
            let done_key = format!("schedule_command_done:{}", launch.message_id);
            if let Some(done) = self.inner.store.meta_get(&done_key)?
                && let Ok(result) = serde_json::from_str::<ScheduleLaunchResult>(&done)
            {
                return Ok(result);
            }
            let remember = |result: ScheduleLaunchResult| -> Result<ScheduleLaunchResult> {
                if let Ok(done) = serde_json::to_string(&result) {
                    self.inner.store.meta_set(&done_key, &done)?;
                }
                Ok(result)
            };
            if let Some(check) = &launch.pre_run_check {
                match Box::pin(self.schedule_command(launch, check, project, CHECK_TIMEOUT)).await {
                    CommandRun::Exited { code: Some(0), output } => check_output = output,
                    CommandRun::Exited { code, output } => {
                        let reason = match code {
                            Some(code) => format!("The pre-run check exited with code {code}, so this run was skipped."),
                            None => "The pre-run check was stopped by a signal, so this run was skipped.".into(),
                        };
                        return remember(ScheduleLaunchResult::CheckSkipped { reason, check_output: output });
                    }
                    CommandRun::TimedOut { output } => {
                        return remember(ScheduleLaunchResult::ScriptFailed {
                            reason: format!(
                                "The pre-run check didn't finish within {} seconds, so the run failed.",
                                CHECK_TIMEOUT.as_secs()
                            ),
                            check_output: output,
                            output: None,
                        });
                    }
                    CommandRun::SpawnFailed(reason) => {
                        return remember(ScheduleLaunchResult::ScriptFailed { reason, check_output: None, output: None });
                    }
                }
            }
            if let Some(script) = &launch.script {
                let result = match Box::pin(self.schedule_command(launch, script, project, SCRIPT_TIMEOUT)).await {
                    CommandRun::Exited { code: Some(0), output } => ScheduleLaunchResult::ScriptSucceeded { check_output, output },
                    CommandRun::Exited { code, output } => ScheduleLaunchResult::ScriptFailed {
                        reason: match code {
                            Some(code) => format!("The script exited with code {code}."),
                            None => "The script was stopped by a signal.".into(),
                        },
                        check_output,
                        output,
                    },
                    CommandRun::TimedOut { output } => ScheduleLaunchResult::ScriptFailed {
                        reason: format!("The script didn't finish within {} minutes, so it was stopped.", SCRIPT_TIMEOUT.as_secs() / 60),
                        check_output,
                        output,
                    },
                    CommandRun::SpawnFailed(reason) => ScheduleLaunchResult::ScriptFailed { reason, check_output, output: None },
                };
                return remember(result);
            }
        }
        let late = match (&launch.late_label, &launch.late_context) {
            (Some(label), Some(context)) => Some((label.as_str(), context.as_str())),
            _ => None,
        };
        let message = run_message(launch.schedule_id, &launch.schedule_name, &launch.prompt, late);
        if let Some(thread_id) = launch.continue_thread
            && let Some(thread) = self.inner.store.thread_get(thread_id)?
            && thread.status != ThreadStatus::Archived
        {
            // A thread that moved away is not continued and not replaced: the home machine pauses the
            // schedule. One still moving skips this run only. A thread that arrived here is continued.
            match thread.moved.as_ref().map(|moved| moved.state) {
                Some(MoveState::Departed) if report_moved => {
                    let moved = thread.moved.as_ref().expect("departed");
                    return Ok(ScheduleLaunchResult::Moved {
                        thread_id: moved.peer_thread_id,
                        machine_id: moved.peer.clone(),
                        machine_name: moved.peer_name.clone(),
                    });
                }
                Some(MoveState::Departing) if report_moved => {
                    let moved = thread.moved.as_ref().expect("departing");
                    return Ok(ScheduleLaunchResult::Moving { machine_name: moved.peer_name.clone() });
                }
                Some(MoveState::Departed | MoveState::Departing) => {}
                _ => {
                    return Box::pin(self.schedule_continue_here(thread_id, &thread, launch, message, check_output)).await;
                }
            }
        }
        let provider = self.schedule_provider_here(&launch.provider);
        // Boxed, as the calls above: inline, these futures made this one big enough to overflow a 2 MB stack.
        let thread = Box::pin(self.create_thread(methods::ThreadsCreateParams {
            roots: None,
            pin_account: provider.instance != "default",
            project_id: Some(project_id),
            provider,
            model: launch.model.clone(),
            effort: launch.effort.clone(),
            permission_mode: launch.permission_mode,
            use_worktree: None,
            base_branch: None,
            title: Some(launch.schedule_name.clone()),
            message: Some(message),
            thread_id: Some(launch.thread_id),
            message_id: Some(launch.message_id),
            members: None,
            base_branches: None,
            quoted_from: None,
            comparison_group_id: None,
            fresh_base: false,
            interaction_mode: None,
        }))
        .await?;
        Ok(ScheduleLaunchResult::Started { thread_id: thread.id, check_output, queued: false })
    }

    /// Continue a kept thread that is here and usable: steer into its running turn when the schedule
    /// chose steer-or-start and that is safe, send when idle, or queue behind the turn in progress
    /// (one of a schedule's runs at most). Any doubt queues (#531).
    async fn schedule_continue_here(
        &self,
        thread_id: ThreadId,
        thread: &Thread,
        launch: &ScheduleLaunch,
        message: UserMessage,
        check_output: Option<String>,
    ) -> Result<ScheduleLaunchResult> {
        let steer = launch.delivery == ScheduleDelivery::SteerOrStart;
        // Delivered or queued already: a repeated request after a lost answer.
        if self.inner.store.turn_started_receipt(thread_id, launch.message_id)?.is_some()
            || self.inner.store.steering_receipt(launch.message_id)?.is_some()
        {
            return Ok(ScheduleLaunchResult::Started { thread_id, check_output, queued: false });
        }
        if self.inner.store.queue_receipt(launch.message_id)?.is_some() {
            let queued = steer && self.inner.store.queue_is_pending(launch.message_id)?;
            return Ok(ScheduleLaunchResult::Started { thread_id, check_output, queued });
        }
        if matches!(thread.status, ThreadStatus::Running | ThreadStatus::AwaitingApproval) || self.is_rotating(thread_id) {
            if self.schedule_waiting_in_queue(thread_id, launch.schedule_id)? {
                return Ok(ScheduleLaunchResult::Busy);
            }
            // Steering is safe only into a turn that is simply running: never one waiting on the
            // person (a pending request), never during a context refresh or a fresh-session run,
            // never ahead of prompts already queued (a held or paused queue keeps its order), and
            // never when the schedule names a different agent, model or effort than the turn is
            // running. The steer itself also refuses a pending model/account switch, an internal
            // turn, and a harness that cannot take it (compaction included); every refusal queues.
            let safe = steer
                && !launch.fresh_session
                && thread.status == ThreadStatus::Running
                && !self.is_rotating(thread_id)
                && super::delegation::harness_supports_steer(thread.provider.kind)
                && self.schedule_provider_here(&launch.provider) == thread.provider
                && launch.model.as_ref().is_none_or(|model| thread.model.as_ref() == Some(model))
                && launch.effort.as_ref().is_none_or(|effort| thread.effort.as_ref() == Some(effort))
                && self.inner.store.approvals_pending(Some(thread_id))?.is_empty()
                && self.inner.store.queue_list(Some(thread_id))?.is_empty();
            if safe {
                let queued_message = methods::QueuedMessage { id: launch.message_id, thread_id, message: message.clone(), paused: false };
                match self.steer_from(queued_message, super::SteerSource::Koko, None).await {
                    Ok(sent) if !sent.queued => {
                        return Ok(ScheduleLaunchResult::Started { thread_id, check_output, queued: false });
                    }
                    Ok(_) => {
                        // The harness took it as a follow-up instead: it waits in the queue, marked
                        // as this schedule's one waiting run, and the run stays queued.
                        let marker = format!("{}", launch.schedule_id);
                        self.inner.store.meta_set(&queued_key(launch.message_id), &marker)?;
                        return Ok(ScheduleLaunchResult::Started { thread_id, check_output, queued: true });
                    }
                    Err(error) => {
                        tracing::debug!(%thread_id, %error, "steering a schedule run was refused; queueing it instead");
                    }
                }
            }
            let marker = format!("{}{}", launch.schedule_id, if launch.fresh_session { FRESH_SUFFIX } else { "" });
            self.inner.store.meta_set(&queued_key(launch.message_id), &marker)?;
            self.enqueue(methods::QueuedMessage { id: launch.message_id, thread_id, message, paused: false })?;
            return Ok(ScheduleLaunchResult::Started { thread_id, check_output, queued: steer });
        }
        if launch.fresh_session {
            self.schedule_fresh_session(thread_id).await?;
        }
        let sent = self
            .send_client_message(methods::ThreadsSendParams {
                thread_id,
                message,
                message_id: Some(launch.message_id),
                interaction_mode: None,
                pal_mentions: Vec::new(),
                reply_to_consultation_id: None,
            })
            .await?;
        // A turn began between the check and the send and the prompt queued behind it.
        Ok(ScheduleLaunchResult::Started { thread_id, check_output, queued: steer && sent.queued })
    }

    /// The schedule's account when this machine has it, else the harness's default account here.
    fn schedule_provider_here(&self, provider: &ProviderInstance) -> ProviderInstance {
        if provider.instance == "default" {
            return provider.clone();
        }
        let settings = self.inner.settings.get();
        let known = settings.providers.get(&provider.kind).is_some_and(|config| config.accounts.contains_key(&provider.instance));
        if known { provider.clone() } else { ProviderInstance::default_for(provider.kind) }
    }

    /// `peer.schedules.start`: another machine's schedule runs here, in this machine's checkout of the repository.
    pub(super) async fn peer_schedules_start(
        &self,
        from: &str,
        params: PeerSchedulesStartParams,
    ) -> Result<ScheduleLaunchResult, RpcError> {
        let this_machine = self.remote_hub().map(|hub| hub.self_name()).unwrap_or_else(crate::rpc::hostname);
        let asker = MatchFor::Schedule { project: &params.project_name };
        let project = match &params.group {
            Some(group) => {
                if group.repos.len() > MAX_GROUP_REPOS || group.lineage.as_ref().is_some_and(|lineage| lineage.len() > 256) {
                    return Err(RpcError::invalid_params("a group has to name at most 64 repositories"));
                }
                self.match_group(&group.repos, group.lineage.as_deref(), Some(&params.project_name), &this_machine, asker).await?.project
            }
            None => self.match_project(&params.repo, Some(&params.project_name), &this_machine, asker).await?,
        };
        let launch = &params.launch;
        // Followed from before the send, as a run of this machine's own is; a repeated request whose turn already
        // started follows nothing new.
        let follow = launch.run_id.filter(|_| self.inner.store.turn_started_receipt_any(launch.message_id).ok().flatten().is_none());
        if let Some(run_id) = follow {
            let home = RemoteRun { run_id, schedule_id: launch.schedule_id, home: from.to_string() };
            self.follow_run_message(launch.message_id, &home.encode(), launch.unattended);
        } else if launch.unattended {
            self.mark_unattended_message(launch.message_id);
        }
        // A moved or moving kept thread is reported only to a home machine that pauses for it; an older
        // home would fail to read the answer, so it keeps the replacement behavior it knows.
        let report_moved = self
            .remote_hub()
            .and_then(|hub| hub.target(from))
            .is_some_and(|target| has_feature(&target, features::SCHEDULES_MOVED_THREAD_V1));
        let result = self.schedule_launch_here(&project, launch, report_moved).await;
        if follow.is_some() && !matches!(result, Ok(ScheduleLaunchResult::Started { .. })) {
            let _ = self.inner.store.meta_delete_prefix(&format!("{RUN_MESSAGE_PREFIX}{}", launch.message_id));
            let _ = self.inner.store.meta_delete_prefix(&format!("{UNATTENDED_MESSAGE_PREFIX}{}", launch.message_id));
        }
        result.map_err(super::remote_delegation::thread_error)
    }

    /// `peer.schedules.report`: machine `from` ran one of this machine's runs, and its turn ended. Recorded as for a
    /// run here; a run that ended already, is somewhere else, or whose schedule was deleted takes nothing.
    pub(super) fn peer_schedules_report(&self, from: &str, params: PeerSchedulesReportParams) -> Result<Empty, RpcError> {
        let store = &self.inner.store;
        let internal = super::remote_delegation::internal;
        let Some(run) = store.schedule_run_get(params.run_id).map_err(internal)? else { return Ok(Empty {}) };
        if run.schedule_id != params.schedule_id || run.machine_id != from {
            return Ok(Empty {});
        }
        if params.delivered || params.queued {
            // The prompt reached the agent, or went back to the queue (#531): the run changes state
            // but has not ended. A report that beat the launch answer retries in a moment.
            if run.ended_at.is_some() {
                return Ok(Empty {});
            }
            if run.outcome == ScheduleRunOutcome::Starting && !run.queued {
                return Err(RpcError::new(codes::NOT_AVAILABLE, "This run is still being recorded. Try again in a moment."));
            }
            let mut run = run;
            if params.delivered {
                run.outcome = ScheduleRunOutcome::Started;
                run.queued = false;
                run.reason = None;
            } else {
                run.outcome = ScheduleRunOutcome::Starting;
                run.queued = true;
                run.reason = Some("Queued behind the turn in progress.".into());
            }
            run.thread_id = Some(params.thread_id);
            store.schedule_run_update(&run).map_err(internal)?;
            self.publish_schedule(run.schedule_id);
            return Ok(Empty {});
        }
        // An end report that beat the answer to `peer.schedules.start` (the reply finished
        // before the launch was recorded) settles the run now, matched by run identity; the
        // launch bookkeeping that lands later keeps the stored end.
        self.schedule_run_ended(run, Some(params.thread_id), params.failure).map_err(internal)?;
        Ok(Empty {})
    }
}

impl Orchestrator {
    /// Whether one of this schedule's runs waits in the thread's queue.
    fn schedule_waiting_in_queue(&self, thread_id: ThreadId, schedule_id: ScheduleId) -> Result<bool> {
        for queued in self.inner.store.queue_list(Some(thread_id))? {
            if self.inner.store.meta_get(&queued_key(queued.id))?.is_some_and(|marker| marker.starts_with(&schedule_id.to_string())) {
                return Ok(true);
            }
        }
        Ok(false)
    }

    /// Whether a queued row is a schedule run's prompt, which keeps the queued delivery its run tracks.
    pub(super) fn is_schedule_message(&self, message_id: MessageId) -> Result<bool> {
        Ok(self.inner.store.meta_get(&queued_key(message_id))?.is_some()
            || self.inner.store.meta_get(&format!("{RUN_MESSAGE_PREFIX}{message_id}"))?.is_some())
    }

    /// Before a queued message starts its turn: a `fresh_session` run clears the session first.
    pub(super) async fn schedule_before_queued_send(&self, thread_id: ThreadId, message_id: MessageId) {
        let key = queued_key(message_id);
        let Ok(Some(marker)) = self.inner.store.meta_get(&key) else { return };
        if marker.ends_with(FRESH_SUFFIX)
            && let Err(error) = self.schedule_fresh_session(thread_id).await
        {
            tracing::warn!(%thread_id, error = format!("{error:#}"), "a fresh-session schedule run continues the current session");
        }
        let _ = self.inner.store.meta_delete_prefix(&key);
    }

    /// Start the thread's next turn in a new agent session, once: a retry after a clear clears nothing more.
    async fn schedule_fresh_session(&self, thread_id: ThreadId) -> Result<()> {
        let latest = self.inner.store.latest_event_of_kinds(thread_id, &["turn_started", "session_cleared"])?;
        if latest.is_none_or(|event| matches!(event.payload, EventPayload::SessionCleared { .. })) {
            return Ok(());
        }
        self.clear_session(thread_id).await.map_err(|error| match error.downcast_ref::<super::ClearRefused>() {
            Some(_) => anyhow!("Work from the previous run was still going, so this run couldn't start a new session."),
            None => error,
        })
    }

    /// Restart recovery cut this turn off: its schedule run settles host-stopped, not cancelled.
    pub(super) fn mark_schedule_host_stopped(&self, turn_id: TurnId) {
        if self.inner.store.meta_get(&format!("{RUN_TURN_PREFIX}{turn_id}")).ok().flatten().is_some() {
            let _ = self.inner.store.meta_set(&format!("{HOST_STOPPED_PREFIX}{turn_id}"), "1");
        }
    }

    /// A turn is starting (`send`): remember where its thread sat in the list, so a quiet
    /// scheduled check can leave it there instead of bumping it to the top.
    pub(super) fn schedule_turn_starting(&self, thread: &Thread, turn_id: TurnId, message_id: MessageId) -> Result<()> {
        let store = &self.inner.store;
        if store.meta_get(&format!("{RUN_MESSAGE_PREFIX}{message_id}"))?.is_some_and(|value| !value.is_empty()) {
            store.meta_set(&format!("{RUN_PRE_TURN_PREFIX}{turn_id}"), &thread.updated_at.to_rfc3339())?;
            // The run's own turn starting wakes a snoozed thread (`wake_on_event`), which clears
            // the snooze fields before the check ends. Record the snooze now, from the thread
            // fields, so this check still stays put instead of settling quietly (#492).
            // A run queued behind a busy turn woke the snooze when it queued, before
            // this turn started; that record counts the same.
            if thread_snoozed(thread)
                || store.meta_get(&format!("{RUN_SNOOZED_MESSAGE_PREFIX}{message_id}"))?.is_some_and(|value| !value.is_empty())
            {
                store.meta_set(&format!("{RUN_SNOOZED_PREFIX}{turn_id}"), "1")?;
            }
        }
        Ok(())
    }

    /// A message is queueing (`enqueue`): queueing wakes a snoozed thread, so a schedule
    /// run that queues behind a busy turn records the snooze here, before the wake.
    pub(super) fn schedule_message_queued(&self, thread: &Thread, message_id: MessageId) {
        let store = &self.inner.store;
        let is_schedule =
            store.meta_get(&format!("{RUN_MESSAGE_PREFIX}{message_id}")).ok().flatten().is_some_and(|value| !value.is_empty());
        if is_schedule
            && thread_snoozed(thread)
            && let Err(error) = store.meta_set(&format!("{RUN_SNOOZED_MESSAGE_PREFIX}{message_id}"), "1")
        {
            tracing::warn!(thread_id = %thread.id, %error, "could not record a snoozed schedule run");
        }
    }

    /// From `emit`, before a `TurnCompleted` is stored or broadcast: a scheduled check that
    /// succeeded with no reply settles its thread quietly and marks the completion `quiet`, so
    /// no client shows a done marker or sends a completion notification for it. Anything that
    /// cannot be proven quiet stays a normal completion.
    pub(super) fn schedule_quiet_settle(&self, thread_id: ThreadId, turn_id: Option<TurnId>, payload: &mut EventPayload) {
        let EventPayload::TurnCompleted { stop_reason: StopReason::Completed, terminal_message_id, quiet, .. } = payload else { return };
        if terminal_message_id.is_some() {
            return;
        }
        match self.schedule_quiet_settle_inner(thread_id, turn_id) {
            Ok(settled) => *quiet = settled,
            Err(error) => tracing::warn!(%thread_id, error = format!("{error:#}"), "could not settle a quiet scheduled check"),
        }
    }

    fn schedule_quiet_settle_inner(&self, thread_id: ThreadId, turn_id: Option<TurnId>) -> Result<bool> {
        let store = &self.inner.store;
        let Some(turn_id) = turn_id else { return Ok(false) };
        // Only a turn a schedule started: its run is followed under this key until it ends.
        if store.meta_get(&format!("{RUN_TURN_PREFIX}{turn_id}"))?.is_none_or(|value| value.is_empty()) {
            return Ok(false);
        }
        let Some(thread) = store.thread_get(thread_id)? else { return Ok(false) };
        // Safeguards: a pinned, snoozed or opted-out thread stays put, as does one that is not a
        // plain top-level thread or is already archived or failed. A snooze the run itself woke
        // at its start counts too: lifting it settles nothing for that check.
        if thread.pinned
            || thread_snoozed(&thread)
            || store.meta_get(&format!("{RUN_SNOOZED_PREFIX}{turn_id}"))?.is_some_and(|value| !value.is_empty())
            || thread.keep_out_of_older
            || thread.parent_thread_id.is_some()
            || thread.subagent.is_some()
            || thread.delegation.is_some()
            || thread.coordinator_project_id.is_some()
            || !matches!(thread.status, ThreadStatus::Running | ThreadStatus::Idle)
        {
            return Ok(false);
        }
        // Waiting on the user or on work stays put, and lifting it later settles nothing:
        // no marker is left behind for that check.
        let waiting = !store.approvals_pending(Some(thread_id))?.is_empty()
            || !store.queue_list(Some(thread_id))?.is_empty()
            || store.delegation_active_count(thread_id)? > 0
            || store.runtime_tasks_for_thread(thread_id)?.iter().any(|task| task.status.is_active())
            || store
                .thread_message_list_for_thread(
                    thread_id,
                    Some(&[ThreadMessageState::Held, ThreadMessageState::Queued, ThreadMessageState::Steered]),
                    200,
                )?
                .iter()
                .any(|message| message.to_thread_id == thread_id);
        if waiting {
            return Ok(false);
        }
        // A thread with an active pull request watch stays put (#492). A historical link
        // alone is not a watch and never exempts the thread.
        if self.thread_watches_pull_request(thread_id)? {
            return Ok(false);
        }
        if turn_has_reply(&store.turn_reply_events(thread_id, turn_id)?) {
            return Ok(false);
        }
        let now = Utc::now();
        store.meta_set(&format!("quiet_settled:{thread_id}"), &now.to_rfc3339())?;
        store.thread_set_older(thread_id, Some(now))?;
        // Keep its pre-turn place in the list: the thread update that follows this completion
        // restores `updated_at` instead of bumping it (`write_thread_update`).
        if let Some(before) = store.meta_get(&format!("{RUN_PRE_TURN_PREFIX}{turn_id}"))?.filter(|value| !value.is_empty()) {
            store.meta_set(&format!("quiet_restore:{thread_id}"), &format!("{before}|{}", now.timestamp_millis()))?;
        }
        Ok(true)
    }

    /// Whether a schedule run started `turn_id` and is still followed under it.
    pub(super) fn is_schedule_turn(&self, turn_id: TurnId) -> bool {
        matches!(self.inner.store.meta_get(&format!("{RUN_TURN_PREFIX}{turn_id}")), Ok(Some(value)) if !value.is_empty())
    }

    /// Follow the turn `message_id` starts, so the run records how it ended.
    fn track_schedule_message(&self, message_id: Uuid, run_id: ScheduleRunId, unattended: bool) {
        self.follow_run_message(message_id, &run_id.to_string(), unattended);
    }

    /// `run` is a run id here, or an encoded [`RemoteRun`] for another machine's run.
    fn follow_run_message(&self, message_id: Uuid, run: &str, unattended: bool) {
        if let Err(error) = self.inner.store.meta_set(&format!("{RUN_MESSAGE_PREFIX}{message_id}"), run) {
            tracing::warn!(%error, "could not follow a schedule run's turn");
        }
        if unattended {
            self.mark_unattended_message(message_id);
        }
    }

    /// This message's turn is a timer-fired run (#460): its permission requests do not wait forever.
    fn mark_unattended_message(&self, message_id: Uuid) {
        if let Err(error) = self.inner.store.meta_set(&format!("{UNATTENDED_MESSAGE_PREFIX}{message_id}"), "1") {
            tracing::warn!(%error, "could not mark a schedule run unattended");
        }
    }

    /// From `emit`: a permission request was raised. In a timer-fired run's turn (or a thread it
    /// delegated to) it waits only [`PERMISSION_WAIT`] for an answer, and not at all with no client
    /// connected; then it is refused and the run is stopped (#460). Attended runs wait as usual.
    pub(super) fn schedule_permission_requested(&self, event: &ThreadEvent) {
        let EventPayload::ApprovalRequested { approval } = &event.payload else { return };
        let Some((root_thread, root_turn)) = self.unattended_root(approval) else { return };
        let already_blocked =
            self.inner.schedules.permission_blocked_turns.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).contains_key(&root_turn);
        let Ok(handle) = tokio::runtime::Handle::try_current() else {
            tracing::warn!(thread_id = %root_thread, "no runtime to fail an unattended permission request fast");
            return;
        };
        let this = self.clone();
        let approval = approval.clone();
        handle.spawn(async move {
            this.refuse_unattended_permission(approval, root_thread, root_turn, already_blocked).await;
        });
    }

    /// The timer-fired run this approval belongs to: its own turn, or the run whose thread delegated
    /// (directly or through helpers) to the approval's thread. `None` for an attended turn.
    fn unattended_root(&self, approval: &ApprovalRequest) -> Option<(ThreadId, TurnId)> {
        {
            let threads = self.inner.schedules.unattended_threads.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            if let Some(turn) = threads.get(&approval.thread_id) {
                return Some((approval.thread_id, *turn));
            }
            let mut current = approval.thread_id;
            let mut seen = HashSet::new();
            while seen.insert(current) && seen.len() <= 16 {
                let Some(parent) = self.inner.store.thread_get(current).ok().flatten().and_then(|thread| thread.parent_thread_id) else {
                    break;
                };
                if let Some(turn) = threads.get(&parent) {
                    return Some((parent, *turn));
                }
                current = parent;
            }
        }
        // The in-memory map was missed (a run a restart recovered): only a turn the run itself
        // started carries this marker. A timer run steered into a turn someone else is attending
        // is also followed under that turn, and it must not make the turn unattended.
        let marked = self
            .inner
            .store
            .meta_get(&format!("{UNATTENDED_TURN_PREFIX}{}", approval.turn_id))
            .ok()
            .flatten()
            .is_some_and(|value| !value.is_empty());
        if !marked {
            return None;
        }
        self.inner
            .schedules
            .unattended_threads
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .insert(approval.thread_id, approval.turn_id);
        Some((approval.thread_id, approval.turn_id))
    }

    /// Wait for an answer, then refuse this request and stop the run (#460). A request raised after the
    /// run was already refused is refused at once, with the same guidance.
    async fn refuse_unattended_permission(
        &self,
        approval: ApprovalRequest,
        root_thread: ThreadId,
        root_turn: TurnId,
        already_blocked: bool,
    ) {
        if !already_blocked {
            let deadline = tokio::time::Instant::now() + PERMISSION_WAIT;
            loop {
                match self.inner.store.approval_get(approval.id) {
                    Ok(Some((_, true))) | Ok(None) => return, // Answered, or gone: the run goes on.
                    Ok(Some((_, false))) => {}
                    Err(error) => {
                        tracing::warn!(%error, "could not read a pending permission request");
                        return;
                    }
                }
                // No client connected can answer it; a connected one gets the full wait.
                if self.inner.preview_requests.receiver_count() == 0 || tokio::time::Instant::now() >= deadline {
                    break;
                }
                tokio::time::sleep(Duration::from_secs(5).min(deadline.saturating_duration_since(tokio::time::Instant::now()))).await;
            }
        }
        let reason = {
            let mut blocked = self.inner.schedules.permission_blocked_turns.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            blocked.entry(root_turn).or_insert_with(|| permission_block_reason(&approval.tool_name)).clone()
        };
        let decision = ApprovalDecision::Deny { reason: Some(PERMISSION_DENIED_GUIDANCE.into()) };
        match self.respond_approval(approval.id, decision).await {
            Ok(ApprovalOutcome::Settled) => {}
            // A person answered in the same moment: their answer stands and the run is not blocked.
            Ok(ApprovalOutcome::AlreadySettled) => {
                if !already_blocked {
                    self.inner
                        .schedules
                        .permission_blocked_turns
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner())
                        .remove(&root_turn);
                    return;
                }
            }
            Err(error) => {
                tracing::warn!(thread_id = %root_thread, %error, "could not refuse an unattended permission request");
            }
        }
        if already_blocked {
            return; // The first refusal stops the run; this one only had to not wait.
        }
        tracing::info!(thread_id = %root_thread, %reason, "an unattended schedule run needed permission nobody answered");
        tokio::time::sleep(PERMISSION_STOP_GRACE).await;
        // Stop only that turn: if it wrapped up on its own, or a person has since started another turn
        // in the thread, nothing here is ours to stop. The run still records the block as its failure.
        if !self.inner.schedules.permission_blocked_turns.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).contains_key(&root_turn) {
            return;
        }
        let live = self.inner.sessions.lock().await.get(&root_thread).cloned();
        let still_that_turn = match &live {
            Some(live) => live.turn.lock().await.as_ref().is_some_and(|turn| turn.id == root_turn),
            None => false,
        };
        if still_that_turn && let Err(error) = self.stop_thread(root_thread, "the scheduled run needed permission nobody answered").await {
            tracing::warn!(thread_id = %root_thread, %error, "could not stop a permission-blocked schedule run");
        }
    }

    /// From `emit`: a run's turn started or ended. A failed or stopped turn fails its run; a completed one spends a
    /// one-time schedule.
    pub(super) fn schedule_track_turn(&self, event: &ThreadEvent) {
        if let Err(error) = self.schedule_track_turn_inner(event) {
            tracing::warn!(thread_id = %event.thread_id, error = format!("{error:#}"), "could not record a schedule run's outcome");
        }
    }

    fn schedule_track_turn_inner(&self, event: &ThreadEvent) -> Result<()> {
        let store = &self.inner.store;
        let Some(turn_id) = event.turn_id else { return Ok(()) };
        // The prompt reached the agent: a queued run starts now, and the turn's end settles it.
        // A steered prompt joins the running turn, whose end settles its run the same way; several
        // runs can follow one turn, so the turn key holds one value per line.
        let delivered_message = match &event.payload {
            EventPayload::TurnStarted { message_id, .. } | EventPayload::MessageSteered { message_id, .. } => Some(*message_id),
            _ => None,
        };
        if let Some(message_id) = delivered_message {
            let key = format!("{RUN_MESSAGE_PREFIX}{message_id}");
            let run_value = store.meta_get(&key)?.filter(|value| !value.is_empty());
            if let Some(value) = &run_value {
                let turn_key = format!("{RUN_TURN_PREFIX}{turn_id}");
                let mut values: Vec<String> =
                    store.meta_get(&turn_key)?.map(|saved| saved.lines().map(str::to_string).collect()).unwrap_or_default();
                if !values.contains(value) {
                    values.push(value.clone());
                    store.meta_set(&turn_key, &values.join("\n"))?;
                }
                store.meta_delete_prefix(&key)?;
                self.schedule_run_delivered(value, event.thread_id)?;
            }
            // A timer-fired run is unattended (#460), by its marker or by the run row itself. Only
            // when it started this turn: a steered prompt joins a turn someone else is attending,
            // and that turn must not be stopped for the schedule's permission block.
            let own_turn = matches!(event.payload, EventPayload::TurnStarted { .. });
            let unattended_key = format!("{UNATTENDED_MESSAGE_PREFIX}{message_id}");
            let marked = store.meta_get(&unattended_key)?.is_some_and(|value| !value.is_empty());
            if marked {
                store.meta_delete_prefix(&unattended_key)?;
            }
            let by_trigger = run_value
                .as_deref()
                .and_then(|value| value.parse::<ScheduleRunId>().ok())
                .and_then(|run_id| store.schedule_run_get(run_id).ok().flatten())
                .is_some_and(|run| run.trigger != ScheduleRunTrigger::Manual);
            if own_turn && (marked || by_trigger) {
                // Persisted for the turn, so a restart still knows this turn is unattended while
                // a steered run in someone else's turn never marks that turn.
                store.meta_set(&format!("{UNATTENDED_TURN_PREFIX}{turn_id}"), "1")?;
                self.inner
                    .schedules
                    .unattended_threads
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .insert(event.thread_id, turn_id);
            }
            return Ok(());
        }
        let failure = match &event.payload {
            EventPayload::TurnCompleted { stop_reason: StopReason::Completed | StopReason::MaxTurns, .. } => None,
            EventPayload::TurnCompleted { stop_reason: StopReason::Interrupted, .. } => {
                Some(if self.shutting_down() || store.meta_get(&format!("{HOST_STOPPED_PREFIX}{turn_id}"))?.is_some() {
                    HOST_STOPPED_REASON.to_string()
                } else {
                    "The run was stopped.".to_string()
                })
            }
            EventPayload::TurnCompleted { stop_reason: StopReason::Error, .. } => Some("The run failed.".to_string()),
            EventPayload::TurnFailed { problem, .. } => Some(turn_failure(problem.as_ref())),
            _ => return Ok(()),
        };
        // A permission-blocked run records the block however its turn ended (#460), even if the agent
        // wrapped up cleanly after the refusal.
        let blocked =
            self.inner.schedules.permission_blocked_turns.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).remove(&turn_id);
        {
            let mut threads = self.inner.schedules.unattended_threads.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            if threads.get(&event.thread_id) == Some(&turn_id) {
                threads.remove(&event.thread_id);
            }
        }
        let failure = blocked.map(Some).unwrap_or(failure);
        store.meta_delete_prefix(&format!("{UNATTENDED_TURN_PREFIX}{turn_id}"))?;
        let key = format!("{RUN_TURN_PREFIX}{turn_id}");
        let Some(saved) = store.meta_get(&key)?.filter(|value| !value.is_empty()) else { return Ok(()) };
        store.meta_delete_prefix(&key)?;
        store.meta_delete_prefix(&format!("{RUN_PRE_TURN_PREFIX}{turn_id}"))?;
        store.meta_delete_prefix(&format!("{HOST_STOPPED_PREFIX}{turn_id}"))?;
        for value in saved.lines() {
            if let Some(remote) = RemoteRun::decode(value) {
                // The schedule moved here since the run started: it is a run of this machine's own now.
                if let Some(run) = store.schedule_run_get(remote.run_id)? {
                    self.schedule_run_ended(run, Some(event.thread_id), failure.clone())?;
                } else {
                    self.schedule_report_home(remote, event.thread_id, failure.clone())?;
                }
            } else if let Some(run) = store.schedule_run_get(value.parse()?)? {
                self.schedule_run_ended(run, Some(event.thread_id), failure.clone())?;
            }
        }
        Ok(())
    }

    /// A run's prompt reached the agent (#531): a queued run becomes `started` here, or its home
    /// machine is told. `value` is a run id here, or an encoded [`RemoteRun`].
    fn schedule_run_delivered(&self, value: &str, thread_id: ThreadId) -> Result<()> {
        if let Some(remote) = RemoteRun::decode(value) {
            if let Some(run) = self.inner.store.schedule_run_get(remote.run_id)? {
                return self.schedule_run_mark_delivered(run, thread_id);
            }
            return self.schedule_report_home_delivered(remote, thread_id);
        }
        if let Some(run) = self.inner.store.schedule_run_get(value.parse()?)? {
            return self.schedule_run_mark_delivered(run, thread_id);
        }
        Ok(())
    }

    fn schedule_run_mark_delivered(&self, mut run: ScheduleRun, thread_id: ThreadId) -> Result<()> {
        if !run.queued || run.ended_at.is_some() {
            return Ok(());
        }
        run.outcome = ScheduleRunOutcome::Started;
        run.queued = false;
        run.reason = None;
        run.thread_id = Some(thread_id);
        self.inner.store.schedule_run_update(&run)?;
        self.publish_schedule(run.schedule_id);
        Ok(())
    }

    /// A steer the agent did not take went back to the thread's queue (#531): a local run is queued
    /// again until delivery. A run another machine keeps keeps its started state there until the
    /// delivery or end report; only local runs flip back.
    pub(super) fn schedule_steer_reverted(&self, message_id: Uuid) {
        let Ok(Some(value)) = self.inner.store.meta_get(&format!("{RUN_MESSAGE_PREFIX}{message_id}")) else { return };
        if RemoteRun::decode(&value).is_some() {
            return;
        }
        let Ok(run_id) = value.parse::<ScheduleRunId>() else { return };
        let Ok(Some(mut run)) = self.inner.store.schedule_run_get(run_id) else { return };
        if run.ended_at.is_some() || run.outcome == ScheduleRunOutcome::Failed {
            return;
        }
        run.outcome = ScheduleRunOutcome::Starting;
        run.queued = true;
        run.reason = Some("Queued behind the turn in progress.".into());
        if self.inner.store.schedule_run_update(&run).is_ok() {
            self.publish_schedule(run.schedule_id);
        }
    }

    /// A queued schedule prompt was removed before delivery (#531): its run fails instead of
    /// waiting forever, here or by report to its home machine.
    pub(super) fn schedule_queued_removed(&self, thread_id: ThreadId, message_id: Uuid) {
        let Ok(Some(value)) = self.inner.store.meta_get(&format!("{RUN_MESSAGE_PREFIX}{message_id}")) else { return };
        let _ = self.inner.store.meta_delete_prefix(&format!("{RUN_MESSAGE_PREFIX}{message_id}"));
        let _ = self.inner.store.meta_delete_prefix(&queued_key(message_id));
        let reason = "The queued run was removed before it was delivered.".to_string();
        if let Some(remote) = RemoteRun::decode(&value) {
            if let Ok(Some(run)) = self.inner.store.schedule_run_get(remote.run_id) {
                let _ = self.schedule_run_ended(run, Some(thread_id), Some(reason));
            } else {
                let _ = self.schedule_report_home(remote, thread_id, Some(reason));
            }
            return;
        }
        let Ok(run_id) = value.parse::<ScheduleRunId>() else { return };
        let Ok(Some(run)) = self.inner.store.schedule_run_get(run_id) else { return };
        if run.queued {
            let _ = self.schedule_run_ended(run, Some(thread_id), Some(reason));
        }
    }

    /// Tell a run's home machine its prompt was delivered after queueing (#531), through the outbox.
    /// Only a home listing `schedules.steer.v1` is told: an older home would read any report as the
    /// turn ending, and its run settles at the turn's end as before.
    fn schedule_report_home_delivered(&self, remote: RemoteRun, thread_id: ThreadId) -> Result<()> {
        let steers = self
            .remote_hub()
            .and_then(|hub| hub.target(&remote.home))
            .is_some_and(|target| has_feature(&target, features::SCHEDULES_STEER_V1));
        if !steers {
            return Ok(());
        }
        let params = PeerSchedulesReportParams {
            schedule_id: remote.schedule_id,
            run_id: remote.run_id,
            thread_id,
            failure: None,
            delivered: true,
            queued: false,
        };
        let now = Utc::now();
        let item = OutboxItem {
            id: Uuid::now_v7(),
            operation_id: Uuid::now_v7(),
            target: remote.home,
            kind: OutboxKind::ScheduleReport,
            payload: serde_json::to_value(&params)?,
            origin: None,
            state: OutboxState::Queued,
            attempts: 0,
            next_attempt_at: None,
            last_error: None,
            result: None,
            created_at: now,
            expires_at: now + chrono::Duration::days(self.outbox_expiry_days()),
            updated_at: now,
        };
        self.inner.store.outbox_insert(&item)?;
        if let Some(hub) = self.remote_hub() {
            hub.kick();
        }
        Ok(())
    }

    /// Queue the report of another machine's run for it: the outbox delivers it when that machine is online.
    fn schedule_report_home(&self, remote: RemoteRun, thread_id: ThreadId, failure: Option<String>) -> Result<()> {
        let params = PeerSchedulesReportParams {
            schedule_id: remote.schedule_id,
            run_id: remote.run_id,
            thread_id,
            failure,
            delivered: false,
            queued: false,
        };
        let now = Utc::now();
        let item = OutboxItem {
            id: Uuid::now_v7(),
            // One report per run: the outbox keeps the first.
            operation_id: remote.run_id,
            target: remote.home,
            kind: OutboxKind::ScheduleReport,
            payload: serde_json::to_value(&params)?,
            origin: None,
            state: OutboxState::Queued,
            attempts: 0,
            next_attempt_at: None,
            last_error: None,
            result: None,
            created_at: now,
            expires_at: now + chrono::Duration::days(self.outbox_expiry_days()),
            updated_at: now,
        };
        self.inner.store.outbox_insert(&item)?;
        if let Some(hub) = self.remote_hub() {
            hub.kick();
        }
        Ok(())
    }

    /// A run's turn ended: completed (`failure` is `None`), failed or stopped. Callers match the
    /// end to this run by turn identity, so a fast reply that finishes while the launch is still
    /// recording `started` settles the run here instead of being dropped as too early. Only a run
    /// that hasn't ended changes, so a repeated or late report changes nothing.
    fn schedule_run_ended(&self, mut run: ScheduleRun, thread_id: Option<ThreadId>, failure: Option<String>) -> Result<()> {
        let store = &self.inner.store;
        if !matches!(run.outcome, ScheduleRunOutcome::Started | ScheduleRunOutcome::Starting) || run.ended_at.is_some() {
            return Ok(());
        }
        run.queued = false;
        if run.outcome == ScheduleRunOutcome::Starting {
            run.outcome = ScheduleRunOutcome::Started;
            run.reason = None;
        }
        // A report for a deleted schedule is dropped.
        if store.schedule_get(run.schedule_id)?.is_none() {
            return Ok(());
        }
        run.ended_at = Some(Utc::now());
        if run.thread_id.is_none() {
            run.thread_id = thread_id;
        }
        let failed = failure.is_some();
        if let Some(reason) = failure {
            run.outcome = ScheduleRunOutcome::Failed;
            run.reason = Some(reason);
        }
        let ended = run.ended_at.expect("set above");
        // Permission blocks (#460): a success clears the count; a block counts toward pausing the
        // schedule and is surfaced at once, even when the schedule is otherwise quiet. A manual run is
        // attended, so it never counts as a block (its failure cannot carry the block reason). The
        // result, the count, and the pause commit in one transaction, guarded by the run still
        // being unfinished: a repeated or late report writes nothing and counts nothing.
        let blocks_key = Self::permission_blocks_key(run.schedule_id);
        let blocked = failed && run.trigger != ScheduleRunTrigger::Manual && run.reason.as_deref().is_some_and(is_permission_block_reason);
        let effect = if !failed {
            ScheduleRunBlockEffect::Clear { key: &blocks_key }
        } else if blocked {
            ScheduleRunBlockEffect::Count {
                key: &blocks_key,
                pause_after: PERMISSION_BLOCK_PAUSE_AFTER,
                paused_reason: PERMISSION_PAUSED_REASON,
                now: ended,
            }
        } else {
            ScheduleRunBlockEffect::Keep
        };
        let finish = store.schedule_run_finish(&run, effect)?;
        if !finish.written {
            return Ok(());
        }
        let mut attention = None;
        if blocked {
            attention = run.reason.clone();
            if finish.paused {
                tracing::info!(schedule = %run.schedule_id, "paused after repeated unattended permission blocks");
                attention = Some(PERMISSION_PAUSED_REASON.to_string());
            }
        }
        // Completed, failed or stopped: a finish-relative interval counts from this end (#299). A
        // schedule just paused above stays paused: the store guard requires it enabled.
        self.schedule_after_finish_next(run.schedule_id, &run, ended);
        self.publish_schedule_attention(run.schedule_id, attention);
        if !failed {
            self.schedule_spend_once(&run);
        }
        Ok(())
    }

    /// A one-time schedule is spent by a completed run at or after its time; Run now before it leaves it.
    fn schedule_spend_once(&self, run: &ScheduleRun) {
        let store = &self.inner.store;
        if let Ok(Some(schedule)) = store.schedule_get(run.schedule_id)
            && let ScheduleTiming::Once { at } = schedule.timing
            && schedule.next_run_at.is_none()
            && run.started_at >= at
            && schedule.last_run.as_ref().is_some_and(|last| last.id == run.id)
            && store.schedule_delete_if_unchanged(schedule.id, schedule.updated_at, schedule.cleanup_at).unwrap_or(false)
        {
            self.publish_schedule(schedule.id);
        }
    }
}

/// `meta` key of a run waiting in a thread's queue; the value is its schedule id, with [`FRESH_SUFFIX`] for a
/// `fresh_session` run.
fn queued_key(message_id: Uuid) -> String {
    format!("schedule_queued:{message_id}")
}
const FRESH_SUFFIX: &str = ":fresh";
/// `meta` keys that follow a run's turn: its message id, then its turn id, to the run id.
const RUN_MESSAGE_PREFIX: &str = "schedule_run_message:";
const RUN_TURN_PREFIX: &str = "schedule_run_turn:";
/// `schedule_run_snoozed:<turn>`: "1" when the thread was snoozed as this run's turn started,
/// before that turn woke it. The check it belongs to never settles quietly.
const RUN_SNOOZED_PREFIX: &str = "schedule_run_snoozed:";
/// `schedule_run_snoozed_message:<message>`: the same record while the run waits in the queue.
const RUN_SNOOZED_MESSAGE_PREFIX: &str = "schedule_run_snoozed_message:";

/// Whether the thread's snooze fields say it is snoozed now. A deadline that has passed is
/// due to wake, not a snooze still in force.
fn thread_snoozed(thread: &Thread) -> bool {
    thread.snoozed_indefinitely || thread.snoozed_until.is_some_and(|until| until > Utc::now())
}
const RESTART_REASON: &str = "Koko stopped before this run started. It was not rerun, and the next run is on schedule.";
/// A run whose check or script may already have done work when Koko stopped: never rerun, and say why.
const COMMAND_RESTART_REASON: &str =
    "Koko stopped after this run's check or script may have started, so it was not rerun. The next run is on schedule.";
/// A run cut off by the host stopping, as against a person's cancel ("The run was stopped.").
const HOST_STOPPED_REASON: &str =
    "Koko stopped while this run was going, so it was cut off. It was not rerun, and the next run is on schedule.";
const HOST_STOPPED_PREFIX: &str = "schedule_run_host_stopped:";
/// `meta` key of a schedule turn's thread `updated_at` before the turn started.
const RUN_PRE_TURN_PREFIX: &str = "schedule_run_pre_turn:";

/// Whether a turn replied to the reader: assistant text, a shown report or image, a request
/// that faced the user, or a successful user-facing send/show tool call. Other tool calls do
/// not count, and only a call's own recorded name is read, never tool names mentioned inside
/// file contents, inputs or results.
fn turn_has_reply(events: &[ThreadEvent]) -> bool {
    let mut shown: HashSet<&str> = HashSet::new();
    for event in events {
        match &event.payload {
            EventPayload::AssistantMessageCompleted { origin, text, .. } if origin.is_root() && !text.trim().is_empty() => return true,
            EventPayload::HtmlPublished { .. } => return true,
            EventPayload::ImageReceived { origin, .. } if origin.is_root() => return true,
            EventPayload::ApprovalRequested { .. }
            | EventPayload::UserInputRequested { .. }
            | EventPayload::AsyncQuestionsRequested { .. }
            | EventPayload::BrowserOpenRequested { .. } => return true,
            EventPayload::ToolCallStarted { call, origin } if origin.is_root() => {
                // Harnesses namespace app tools (`mcp__koko__koko_preview_open`); the recorded
                // name's last segment is the tool itself.
                let name = call.name.rsplit("__").next().unwrap_or(&call.name);
                if matches!(name, "koko_preview_open" | "koko_html_publish") {
                    shown.insert(call.id.as_str());
                }
            }
            EventPayload::ToolCallCompleted { tool_call_id, is_error, .. } if !is_error && shown.contains(tool_call_id.as_str()) => {
                return true;
            }
            _ => {}
        }
    }
    false
}
/// `meta` key of a timer-fired run's message (#460), until its turn starts.
const UNATTENDED_MESSAGE_PREFIX: &str = "schedule_unattended_message:";
/// `meta` key of a turn a timer-fired run itself started (#460), until the turn ends. A run
/// steered into a turn someone else started never sets it.
const UNATTENDED_TURN_PREFIX: &str = "schedule_unattended_turn:";
/// `meta` key of a schedule's blocked runs in a row (#460).
const PERMISSION_BLOCKS_PREFIX: &str = "schedule_permission_blocks:";
/// Every blocked run's reason starts this way (#460), so the home machine recognizes a block reported
/// from the machine that ran it.
const PERMISSION_BLOCK_PREFIX: &str = "This scheduled run needed permission";
/// Why the schedule paused itself after repeated blocks (#460), worded for a person with the way out.
const PERMISSION_PAUSED_REASON: &str = "Paused after two scheduled runs in a row needed permission nobody answered. Change its permission mode, or run it manually when you can answer, then resume it.";
/// What the agent is told when its request is refused (#460): stop, do not retry.
const PERMISSION_DENIED_GUIDANCE: &str = "Nobody is available to grant permission in this unattended scheduled run. Do not retry this, ask again, or work around it; stop and report that permission is needed.";

/// A blocked run's failure reason (#460), with the way out.
fn permission_block_reason(tool_name: &str) -> String {
    format!(
        "{PERMISSION_BLOCK_PREFIX} for {tool_name} and nobody answered, so it was stopped. Change the schedule's permission mode, or run it manually when you can answer, then resume it."
    )
}

fn is_permission_block_reason(reason: &str) -> bool {
    reason.starts_with(PERMISSION_BLOCK_PREFIX)
}

/// The failure's headline when Koko could word it; the thread shows the rest.
fn turn_failure(problem: Option<&koko_protocol::rpc::Problem>) -> String {
    match problem.and_then(|problem| problem.title.as_deref()).map(str::trim).filter(|title| !title.is_empty()) {
        Some(title) => title.chars().take(400).collect(),
        None => "The run failed. Open its thread to see why.".into(),
    }
}

/// Another machine's run this machine follows: the value of its `meta` keys, `remote:<run id>:<schedule id>:<home>`.
struct RemoteRun {
    run_id: ScheduleRunId,
    schedule_id: ScheduleId,
    home: String,
}

impl RemoteRun {
    const PREFIX: &str = "remote:";

    fn encode(&self) -> String {
        format!("{}{}:{}:{}", Self::PREFIX, self.run_id, self.schedule_id, self.home)
    }

    fn decode(value: &str) -> Option<Self> {
        let mut parts = value.strip_prefix(Self::PREFIX)?.splitn(3, ':');
        let run_id = parts.next()?.parse().ok()?;
        let schedule_id = parts.next()?.parse().ok()?;
        let home = parts.next().filter(|home| !home.is_empty())?.to_string();
        Some(Self { run_id, schedule_id, home })
    }
}

/// A machine's name for a reason a person reads, when the move recorded none worth showing. Names only:
/// a reason never carries a machine address or id.
fn machine_label(name: &str) -> &str {
    let name = name.trim();
    if name.is_empty() { "another computer" } else { name }
}

fn has_feature(target: &super::remote_delegation::RemoteTarget, feature: &str) -> bool {
    target.features.as_ref().is_some_and(|list| list.iter().any(|listed| listed == feature))
}

/// Why a hand-over to another machine did not happen.
enum HandOver {
    /// It didn't take it, saying why.
    Refused(String),
    /// The request may or may not have arrived.
    NoAnswer,
}

impl HandOver {
    fn into_error(self) -> anyhow::Error {
        match self {
            Self::Refused(reason) => ScheduleError::Invalid(reason).into(),
            Self::NoAnswer => ScheduleError::Invalid("That computer didn’t answer. Check that it’s online, then try again.".into()).into(),
        }
    }
}

/// How one claimed run ended, as `schedule_launch_inner` reports it.
enum LaunchOutcome {
    Started,
    /// The prompt waits in the kept thread's queue (#531).
    Queued,
    Skipped(String),
    Succeeded,
    Failed(String),
}

/// How a pre-run check or script command ended (#298).
enum CommandRun {
    Exited { code: Option<i32>, output: Option<String> },
    TimedOut { output: Option<String> },
    SpawnFailed(String),
}

impl Orchestrator {
    /// Run one schedule command in the project folder, bounded in time and in the output kept. The
    /// command is the schedule owner's own, run with the daemon's environment plus the schedule's id,
    /// name and state file (kept across runs on this machine, so a check can compare with last time).
    async fn schedule_command(&self, launch: &ScheduleLaunch, command: &str, project: &Project, limit: Duration) -> CommandRun {
        use tokio::io::AsyncReadExt;
        let state_dir = self.inner.paths.root.join("schedule-state");
        let _ = std::fs::create_dir_all(&state_dir);
        let state_file = state_dir.join(format!("{}.state", launch.schedule_id));
        let mut cmd = if cfg!(windows) {
            let mut cmd = tokio::process::Command::new("cmd");
            cmd.arg("/C").arg(command);
            cmd
        } else {
            let mut cmd = tokio::process::Command::new("sh");
            cmd.arg("-c").arg(command);
            cmd
        };
        cmd.current_dir(&project.path)
            .env("KOKO_SCHEDULE_ID", launch.schedule_id.to_string())
            .env("KOKO_SCHEDULE_NAME", &launch.schedule_name)
            .env("KOKO_SCHEDULE_STATE_FILE", &state_file)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .kill_on_drop(true);
        let mut child = match cmd.spawn() {
            Ok(child) => child,
            Err(error) => return CommandRun::SpawnFailed(format!("The command couldn't start in {}: {error}", project.path)),
        };
        // Read both pipes, keeping only the cap and draining the rest so a chatty command never blocks.
        async fn drain(pipe: Option<impl tokio::io::AsyncRead + Unpin>) -> Vec<u8> {
            let mut kept = Vec::new();
            if let Some(mut pipe) = pipe {
                let mut buf = [0u8; 8192];
                loop {
                    match pipe.read(&mut buf).await {
                        Ok(0) | Err(_) => break,
                        Ok(n) => {
                            let room = OUTPUT_MAX_BYTES.saturating_sub(kept.len());
                            kept.extend_from_slice(&buf[..n.min(room)]);
                        }
                    }
                }
            }
            kept
        }
        let stdout = drain(child.stdout.take());
        let stderr = drain(child.stderr.take());
        let run = async { tokio::join!(child.wait(), stdout, stderr) };
        match tokio::time::timeout(limit, run).await {
            Ok((status, out, err)) => {
                let code = status.ok().and_then(|status| status.code());
                CommandRun::Exited { code, output: bounded_output(&out, &err) }
            }
            Err(_) => CommandRun::TimedOut { output: None },
        }
    }
}

/// Stdout then stderr, trimmed, capped, with a note when the cap cut it. `None` when both are empty.
fn bounded_output(out: &[u8], err: &[u8]) -> Option<String> {
    let mut text = String::from_utf8_lossy(out).trim_end().to_string();
    let err = String::from_utf8_lossy(err);
    let err = err.trim_end();
    if !err.is_empty() {
        if !text.is_empty() {
            text.push('\n');
        }
        text.push_str(err);
    }
    if text.len() > OUTPUT_MAX_BYTES {
        let mut cut = OUTPUT_MAX_BYTES;
        while !text.is_char_boundary(cut) {
            cut -= 1;
        }
        text.truncate(cut);
        text.push_str("\n[output truncated]");
    }
    (!text.trim().is_empty()).then_some(text)
}

enum LaunchFailure {
    /// The machine can't take it now (offline): the run is skipped.
    Skip(String),
    /// The machine has no checkout of the project (or can't run schedules).
    NoCheckout(String),
    Error(anyhow::Error),
}

fn missed_reason(occurrences: u32) -> String {
    match occurrences {
        1 => "Koko wasn't running at that time, so the run was skipped.".into(),
        n => format!("Koko wasn't running for {n} runs, so they were skipped."),
    }
}

fn run_failure(error: &anyhow::Error) -> String {
    let text = format!("{error}");
    let line = text.lines().next().unwrap_or("The run didn't start.").trim();
    if line.is_empty() { "The run didn't start.".into() } else { line.chars().take(400).collect() }
}

#[cfg(test)]
mod quiet_tests {
    use super::*;

    fn event(payload: EventPayload) -> ThreadEvent {
        ThreadEvent { seq: 1, thread_id: Uuid::now_v7(), turn_id: Some(Uuid::now_v7()), at: Utc::now(), payload }
    }

    fn call(id: &str, name: &str, input: serde_json::Value) -> ThreadEvent {
        event(EventPayload::ToolCallStarted {
            call: ToolCall { id: id.into(), name: name.into(), input, parent_id: None },
            origin: EventOrigin::Root,
        })
    }

    fn done(id: &str, is_error: bool) -> ThreadEvent {
        event(EventPayload::ToolCallCompleted {
            tool_call_id: id.into(),
            output: serde_json::json!("koko_html_publish"),
            output_omitted: false,
            stream_recoverable: false,
            is_error,
            result_unknown: false,
        })
    }

    #[test]
    fn only_a_real_reply_counts() {
        assert!(!turn_has_reply(&[]));
        assert!(!turn_has_reply(&[event(EventPayload::AssistantMessageCompleted {
            message_id: Uuid::now_v7(),
            origin: EventOrigin::Root,
            text: "  \n".into(),
            thinking: None,
        })]));
        assert!(turn_has_reply(&[event(EventPayload::AssistantMessageCompleted {
            message_id: Uuid::now_v7(),
            origin: EventOrigin::Root,
            text: "Build is red".into(),
            thinking: None,
        })]));
        // Other tool calls are not replies, even when their input or result mentions a
        // user-facing tool name (a file the check read, say).
        assert!(!turn_has_reply(&[
            call("1", "bash", serde_json::json!({"command": "grep koko_html_publish notes.md"})),
            done("1", false),
            call("2", "koko_thread_send", serde_json::json!({"body": "hi"})),
            done("2", false),
        ]));
        // Showing a report counts, by its event or by the successful call that showed it.
        assert!(turn_has_reply(&[call("1", "mcp__koko__koko_preview_open", serde_json::json!({})), done("1", false)]));
        assert!(!turn_has_reply(&[call("1", "koko_preview_open", serde_json::json!({})), done("1", true)]), "a failed show showed nothing");
        assert!(!turn_has_reply(&[call("1", "koko_html_publish", serde_json::json!({}))]), "started is not shown");
    }
}
