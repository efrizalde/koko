//! Pausing and deleting an existing schedule from chat (#1713): the two changes that only make
//! a schedule run less. Editing, resuming, approving and running one now stay with the person,
//! so no tool here names them and unknown fields are refused.
//!
//! **Guards.** The calling thread's project only, as the list scopes it; a thread with no
//! project of its own may act on any project's schedule, as it may list them. A schedule whose
//! permission mode is wider than the calling thread's is refused and left as it is. A schedule
//! kept on another computer is changed there (`peer.schedules.act`, `schedules.pause_delete.v1`),
//! where that computer checks the same guards itself; an offline, paused or too-old keeper is
//! named in the refusal and nothing changes.
//!
//! **What pause and delete do** is what the Schedules page does: pausing stops the next timer
//! run and a run still going where it can be reached, and the schedule shows paused everywhere.
//! Deleting stops it at once, removes its run history, and keeps the threads past runs started.
//! Deleting a proposal still waiting declines it, as deleting it on the page does.

use std::time::Duration;

use anyhow::{Result, bail};
use koko_protocol::methods::{Method, PeerSchedulesAct};
use koko_protocol::*;
use serde::Deserialize;
use serde_json::{Value, json};

use super::super::remote_delegation::CallFailure;
use super::list::timing_words;
use super::{Orchestrator, ScheduleError};
use crate::schedules::timing;

pub(crate) const PAUSE_TOOL: &str = "koko_schedule_pause";
pub(crate) const DELETE_TOOL: &str = "koko_schedule_delete";

/// How long the keeper has to answer. A delete may wait for a run's session to appear before
/// stopping it, so this is longer than the list's wait.
const KEEPER_WAIT: Duration = Duration::from_secs(30);

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ActArgs {
    schedule_id: ScheduleId,
    #[serde(default)]
    machine_id: Option<String>,
}

fn rank(mode: PermissionMode) -> u8 {
    match mode {
        PermissionMode::Supervised => 0,
        PermissionMode::AcceptEdits => 1,
        PermissionMode::Auto => 2,
        PermissionMode::FullAccess => 3,
    }
}

impl Orchestrator {
    /// `koko_schedule_pause`, called by the agent of `caller`.
    pub(crate) async fn execute_schedule_pause(&self, caller: &Thread, arguments: Value) -> Result<Value> {
        self.execute_schedule_act(caller, arguments, PeerScheduleAction::Pause).await
    }

    /// `koko_schedule_delete`, called by the agent of `caller`.
    pub(crate) async fn execute_schedule_delete(&self, caller: &Thread, arguments: Value) -> Result<Value> {
        self.execute_schedule_act(caller, arguments, PeerScheduleAction::Delete).await
    }

    async fn execute_schedule_act(&self, caller: &Thread, arguments: Value, action: PeerScheduleAction) -> Result<Value> {
        let tool = match action {
            PeerScheduleAction::Pause => PAUSE_TOOL,
            PeerScheduleAction::Delete => DELETE_TOOL,
        };
        let args: ActArgs = crate::app_tools::parse(arguments)?;
        if caller.inbound.is_some() {
            bail!("{tool} acts on a schedule for your own thread's project; it can't be called from another machine.");
        }
        let free_chat = is_free_chat_project(caller.project_id);
        let scope = (!free_chat).then_some(caller.project_id);
        let (self_id, self_name) = match self.remote_hub() {
            Some(hub) => (hub.self_id(), hub.self_name()),
            None => (String::new(), crate::rpc::hostname()),
        };
        let keeper = args.machine_id.as_deref().map(str::trim).filter(|id| !id.is_empty() && *id != self_id);
        let Some(keeper_id) = keeper else {
            let outcome = self.schedule_act_here(scope, caller.permission_mode, args.schedule_id, action).await?;
            return Ok(act_json(action, args.schedule_id, &outcome, &self_id, &self_name, true));
        };
        let verb = match action {
            PeerScheduleAction::Pause => "pause",
            PeerScheduleAction::Delete => "delete",
        };
        let Some(hub) = self.remote_hub().cloned() else {
            bail!("That schedule is kept on another computer ({keeper_id}), which this one cannot reach to {verb} it. Nothing changed.");
        };
        let Some(target) = hub.target(keeper_id) else {
            bail!("That schedule is kept on a computer this one no longer knows ({keeper_id}), so it cannot {verb} it. Nothing changed.");
        };
        if target.paused {
            bail!("{} keeps that schedule and is paused, so it cannot {verb} it now. Nothing changed.", target.name);
        }
        if !target.online {
            bail!("{} keeps that schedule and is offline, so it cannot {verb} it now. Nothing changed.", target.name);
        }
        if target.features.as_ref().is_some_and(|list| !list.iter().any(|f| f == features::SCHEDULES_PAUSE_DELETE_V1)) {
            bail!("{} keeps that schedule and needs a newer Koko before an agent can {verb} it from here. Nothing changed.", target.name);
        }
        let project = if free_chat { None } else { self.inner.store.project_get(caller.project_id)? };
        let Some(named) = self.peer_list_params(project.as_ref(), free_chat).await else {
            bail!(
                "This project cannot be matched on {}, which keeps that schedule, so it cannot {verb} it from here. Nothing changed.",
                target.name
            );
        };
        let params = PeerSchedulesActParams {
            repo: named.repo,
            project_name: named.project_name,
            group: named.group,
            all_projects: named.all_projects,
            schedule_id: args.schedule_id,
            action,
            caller_permission_mode: caller.permission_mode,
        };
        let value = serde_json::to_value(params).unwrap_or(Value::Null);
        let outcome = match tokio::time::timeout(KEEPER_WAIT, hub.call(keeper_id, PeerSchedulesAct::NAME, value)).await {
            Ok(Ok(value)) => serde_json::from_value::<PeerSchedulesActResult>(value).map_err(|_| {
                anyhow::anyhow!("{} answered, but its answer could not be read. Check with koko_schedule_list.", target.name)
            })?,
            Ok(Err(CallFailure::Remote(error))) if error.code == codes::METHOD_NOT_FOUND => {
                bail!(
                    "{} keeps that schedule and needs a newer Koko before an agent can {verb} it from here. Nothing changed.",
                    target.name
                )
            }
            Ok(Err(CallFailure::Remote(error))) if error.code == codes::FORBIDDEN => {
                bail!("{} keeps that schedule and does not allow changing it from here. Nothing changed.", target.name)
            }
            Ok(Err(CallFailure::Remote(error))) => bail!("{}", error.message),
            Ok(Err(CallFailure::Offline(_))) => {
                bail!("{} keeps that schedule and went offline, so it was not {verb}d. Nothing changed.", target.name)
            }
            Ok(Err(CallFailure::Gone(_))) => {
                bail!("{} keeps that schedule and is no longer in the network, so it cannot {verb} it. Nothing changed.", target.name)
            }
            Err(_) => bail!(
                "{} did not answer in time. Check with koko_schedule_list before trying again, in case it did {verb} the schedule.",
                target.name
            ),
        };
        Ok(act_json(action, args.schedule_id, &outcome, &target.id, &target.name, false))
    }

    /// Pause or delete a schedule this machine keeps, under the guards. `scope` is the project
    /// the caller may act in, or `None` for every project.
    async fn schedule_act_here(
        &self,
        scope: Option<ProjectId>,
        caller_mode: PermissionMode,
        id: ScheduleId,
        action: PeerScheduleAction,
    ) -> Result<PeerSchedulesActResult> {
        let schedule = self.inner.store.schedule_get(id)?.filter(|schedule| scope.is_none_or(|project| schedule.project_id == project));
        let Some(schedule) = schedule else {
            return Err(ScheduleError::Invalid(format!(
                "No schedule {id} in this project here. Call koko_schedule_list and pass the schedule_id and kept_on machine_id it shows."
            ))
            .into());
        };
        let mode = self.schedule_permission_mode(&schedule);
        if rank(mode) > rank(caller_mode) {
            let verb = match action {
                PeerScheduleAction::Pause => "pause",
                PeerScheduleAction::Delete => "delete",
            };
            return Err(ScheduleError::Invalid(format!(
                "“{}” runs in {}, wider than this thread ({}), so it was left as it is. Ask the user to {verb} it in Schedules, or do it from a thread in {} or wider.",
                schedule.name,
                mode.label(),
                caller_mode.label(),
                mode.label()
            ))
            .into());
        }
        let was_enabled = schedule.enabled;
        match action {
            PeerScheduleAction::Pause => {
                let paused = self.schedule_set_enabled(SchedulesSetEnabledParams { id, enabled: false }).await?;
                Ok(PeerSchedulesActResult {
                    name: paused.name.clone(),
                    schedule: Some(self.stamp(paused)),
                    was_enabled,
                    stopped: 0,
                    unreachable: Vec::new(),
                })
            }
            PeerScheduleAction::Delete => {
                let name = schedule.name.clone();
                let result = self.schedule_delete(SchedulesDeleteParams { id, sessions: ScheduleSessionsOnDelete::Keep }).await?;
                Ok(PeerSchedulesActResult { name, schedule: None, was_enabled, stopped: result.stopped, unreachable: result.unreachable })
            }
        }
    }

    /// The mode a schedule's runs get: its own, or this machine's default for its agent when
    /// it names none, as a run's thread would be created.
    fn schedule_permission_mode(&self, schedule: &Schedule) -> PermissionMode {
        schedule.permission_mode.unwrap_or_else(|| {
            super::super::default_provider_permission(schedule.provider.kind, self.inner.settings.get().default_permission_mode)
        })
    }

    /// `peer.schedules.act`: another member's agent pauses or deletes a schedule this machine
    /// keeps. The guards are checked here, on the keeper, not taken from the ask.
    pub(crate) async fn peer_schedules_act(&self, from: &str, params: PeerSchedulesActParams) -> Result<PeerSchedulesActResult, RpcError> {
        let named = PeerSchedulesListParams {
            repo: params.repo.clone(),
            project_name: params.project_name.clone(),
            group: params.group.clone(),
            all_projects: params.all_projects,
        };
        let scope = self.matched_schedule_project(&named).await?;
        // A schedule of a kind the asking machine cannot read is not named to it, as in the list.
        if let Some(schedule) = self.inner.store.schedule_get(params.schedule_id).map_err(super::super::remote_delegation::internal)?
            && schedule.provider.kind == ProviderKind::Muse
            && !self.reads_muse(from)
        {
            return Err(RpcError::new(codes::NOT_FOUND, "No such schedule here."));
        }
        self.schedule_act_here(scope, params.caller_permission_mode, params.schedule_id, params.action).await.map_err(|error| {
            match error.downcast_ref::<ScheduleError>() {
                Some(ScheduleError::NotFound) => RpcError::new(codes::NOT_FOUND, error.to_string()),
                Some(ScheduleError::Invalid(_)) => RpcError::invalid_params(error.to_string()),
                None => super::super::remote_delegation::internal(error),
            }
        })
    }
}

/// The answer in plain words: what was done, and the schedule as it now stands.
fn act_json(
    action: PeerScheduleAction,
    id: ScheduleId,
    outcome: &PeerSchedulesActResult,
    keeper_id: &str,
    keeper_name: &str,
    this_computer: bool,
) -> Value {
    let kept_on = json!({ "machine_id": keeper_id, "machine_name": keeper_name, "this_computer": this_computer });
    match action {
        PeerScheduleAction::Pause => {
            let schedule = outcome.schedule.as_ref();
            let waiting = schedule.is_some_and(|schedule| {
                schedule.proposal.as_ref().is_some_and(|proposal| !proposal.approved())
                    || schedule.repo.as_ref().is_some_and(|repo| !repo.approved() && repo.retired_at.is_none())
            });
            let message = if outcome.was_enabled {
                format!(
                    "Paused “{}”. Its next timer run will not happen, and a run already going is stopped where it can be reached. It stays off until the user resumes it in Schedules.",
                    outcome.name
                )
            } else if waiting {
                format!("“{}” was already off and is still waiting for approval, so nothing will run it.", outcome.name)
            } else {
                format!("“{}” was already paused, so its timer stays off until the user resumes it in Schedules.", outcome.name)
            };
            json!({
                "schedule_id": id,
                "name": outcome.name,
                "status": "paused",
                "state": if waiting { "waiting_for_approval" } else { "off" },
                "timing": schedule.map(|schedule| timing_words(&schedule.timing, &schedule.time_zone)),
                "time_zone": schedule.map(|schedule| {
                    if schedule.time_zone.trim().is_empty() { timing::local_zone_name() } else { schedule.time_zone.clone() }
                }),
                "next_run_at": schedule.and_then(|schedule| schedule.next_run_at),
                "kept_on": kept_on,
                "permission_mode": schedule.and_then(|schedule| schedule.permission_mode),
                "message": message,
            })
        }
        PeerScheduleAction::Delete => {
            let mut message = format!(
                "Deleted “{}”. It will not run again and its run history is gone. Threads its past runs started stay.",
                outcome.name
            );
            if !outcome.unreachable.is_empty() {
                message.push_str(&format!(
                    " A run still going could not be stopped on {}; it may finish there.",
                    outcome.unreachable.join(", ")
                ));
            }
            json!({
                "schedule_id": id,
                "name": outcome.name,
                "status": "deleted",
                "kept_on": kept_on,
                "stopped_runs": outcome.stopped,
                "unreachable": outcome.unreachable,
                "message": message,
            })
        }
    }
}
