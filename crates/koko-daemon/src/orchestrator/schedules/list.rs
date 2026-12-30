//! Reading schedules back (#1467): `koko_schedule_list`, the read-only half of
//! [`super::proposal`]. An agent lists before it proposes, so it can answer what
//! already runs and spot a duplicate instead of guessing.
//!
//! **Scope.** The calling thread's project only. A thread with no project of
//! its own (free chat) sees every project, as the Schedules page does. Prompt
//! text is shown in brief, never in full, and a script is named, not quoted.
//!
//! **Other computers.** A schedule is kept by one machine. This machine asks
//! every other member with `peer.schedules.list` (`schedules.list.v1`), which
//! answers for its own copy of the same project, matched by repository as a
//! hand-over matches it. A member that is offline, paused, too old, refuses,
//! or does not answer in time is named in `unavailable`, so the list never
//! claims to be complete when it is not. A member with no copy of the project
//! keeps no schedules for it and is not named.
//!
//! **Nothing changes.** Listing reads the store directly: it does not sync
//! shared-schedule files, approve, turn on, edit, delete, or run anything.
//! The tool is offered wherever `koko_schedule_propose` is and refused where
//! that is, such as a thread another machine started.

use std::time::Duration;

use anyhow::{Result, bail};
use koko_protocol::methods::{Method, PeerSchedulesList};
use koko_protocol::*;
use serde::Deserialize;
use serde_json::{Value, json};

use super::super::group_transfer::MatchFor;
use super::super::remote_delegation::CallFailure;
use super::Orchestrator;
use crate::schedules::timing;

pub(crate) const TOOL: &str = "koko_schedule_list";

/// Schedules one answer carries, across every computer.
const MAX_ROWS: usize = 100;
/// Recent runs one row carries.
const MAX_RUNS: u32 = 3;
/// Characters of prompt one row shows.
const PROMPT_BRIEF_CHARS: usize = 160;
/// How long one other computer has to answer.
const MEMBER_WAIT: Duration = Duration::from_secs(5);

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ListArgs {}

/// One schedule and its recent runs, as a keeper hands them over.
fn keeper_rows(orchestrator: &Orchestrator, project_id: Option<ProjectId>) -> Result<(Vec<PeerScheduleRow>, bool)> {
    let schedules = orchestrator.inner.store.schedules_list(project_id)?;
    let truncated = schedules.len() > MAX_ROWS;
    let mut rows = Vec::new();
    for schedule in schedules.into_iter().take(MAX_ROWS) {
        let runs = orchestrator.inner.store.schedule_runs(schedule.id, MAX_RUNS)?;
        let project_name = orchestrator.inner.store.project_get(schedule.project_id)?.map(|project| project.name).unwrap_or_default();
        rows.push(PeerScheduleRow { schedule: orchestrator.stamp(schedule), runs, project_name });
    }
    Ok((rows, truncated))
}

impl Orchestrator {
    /// `koko_schedule_list`, called by the agent of `caller`.
    pub(crate) async fn execute_schedule_list(&self, caller: &Thread, arguments: Value) -> Result<Value> {
        let _: ListArgs = crate::app_tools::parse(arguments)?;
        if caller.inbound.is_some() {
            bail!("{TOOL} lists schedules for your own thread's project; it can't be called from another machine.");
        }
        let free_chat = is_free_chat_project(caller.project_id);
        let project = if free_chat { None } else { self.inner.store.project_get(caller.project_id)? };
        let scope = (!free_chat).then_some(caller.project_id);
        let (self_id, self_name) = match self.remote_hub() {
            Some(hub) => (hub.self_id(), hub.self_name()),
            None => (String::new(), crate::rpc::hostname()),
        };
        let (local, mut truncated) = keeper_rows(self, scope)?;
        let mut schedules: Vec<Value> = local.iter().map(|row| row_json(row, &self_id, &self_name, true, caller.id)).collect();
        let mut unavailable: Vec<Value> = Vec::new();
        if let Some(hub) = self.remote_hub().cloned() {
            let params = self.peer_list_params(project.as_ref(), free_chat).await;
            let mut targets = hub.targets();
            targets.sort_by_key(|target| target.name.to_lowercase());
            let asked = targets.iter().map(|target| {
                let hub = hub.clone();
                let params = params.clone();
                async move {
                    let answer = match &params {
                        // No repository identity to match by: that computer cannot be read for this project.
                        None => Err("it cannot be matched to this project".to_string()),
                        Some(_) if target.paused => Err("it is paused".to_string()),
                        Some(_) if !target.online => Err("it is offline".to_string()),
                        Some(_) if target.features.as_ref().is_some_and(|list| !list.iter().any(|f| f == features::SCHEDULES_LIST_V1)) => {
                            Err("it needs a newer Koko".to_string())
                        }
                        Some(params) => {
                            let value = serde_json::to_value(params).unwrap_or(Value::Null);
                            match tokio::time::timeout(MEMBER_WAIT, hub.call(&target.id, PeerSchedulesList::NAME, value)).await {
                                Ok(Ok(value)) => serde_json::from_value::<PeerSchedulesListResult>(value)
                                    .map(|result| (result.schedules, result.truncated))
                                    .map_err(|_| "its answer could not be read".to_string()),
                                // No copy of the project there: it keeps no schedules for it.
                                Ok(Err(CallFailure::Remote(error))) if error.code == codes::NOT_FOUND => Ok((Vec::new(), false)),
                                Ok(Err(CallFailure::Remote(error))) if error.code == codes::METHOD_NOT_FOUND => {
                                    Err("it needs a newer Koko".to_string())
                                }
                                Ok(Err(CallFailure::Remote(error))) if error.code == codes::FORBIDDEN => {
                                    Err("it does not allow reading its schedules".to_string())
                                }
                                Ok(Err(CallFailure::Offline(_))) => Err("it is offline".to_string()),
                                Ok(Err(CallFailure::Gone(_))) => Err("it is no longer in the network".to_string()),
                                Ok(Err(CallFailure::Remote(_))) => Err("it could not be read".to_string()),
                                Err(_) => Err("it did not answer in time".to_string()),
                            }
                        }
                    };
                    (target, answer)
                }
            });
            for (target, answer) in futures::future::join_all(asked).await {
                match answer {
                    Ok((rows, cut)) => {
                        truncated |= cut;
                        schedules.extend(rows.iter().map(|row| row_json(row, &target.id, &target.name, false, caller.id)));
                    }
                    Err(reason) => unavailable.push(json!({
                        "machine_id": target.id,
                        "machine_name": target.name,
                        "reason": reason,
                    })),
                }
            }
        }
        truncated |= schedules.len() > MAX_ROWS;
        schedules.truncate(MAX_ROWS);
        Ok(json!({
            "scope": if free_chat { "all_projects" } else { "this_project" },
            "schedules": schedules,
            "unavailable": unavailable,
            "complete": unavailable.is_empty() && !truncated,
            "truncated": truncated,
        }))
    }

    /// What to ask another computer for: this project, matched there by
    /// repository, or every project for a thread with none of its own.
    /// `None` when this project has no identity another computer can match.
    pub(super) async fn peer_list_params(&self, project: Option<&Project>, free_chat: bool) -> Option<PeerSchedulesListParams> {
        if free_chat {
            return Some(PeerSchedulesListParams { repo: None, project_name: String::new(), group: None, all_projects: true });
        }
        let project = project?;
        let group = if project.kind == ProjectKind::Group {
            Some(self.group_match(project).await).filter(|group| !group.repos.is_empty())
        } else {
            None
        };
        let primary = group.as_ref().and_then(|group| group.repos.first()).map(|repo| repo.repo.clone());
        let repo = match project.repo.clone().filter(|repo| !repo.is_empty()).or(primary) {
            Some(repo) => repo,
            // The cached identity may not be refreshed yet; read the checkout, as a forwarded tool call does.
            None if project.is_git => {
                let identity = crate::network::git_transfer::identity_of(std::path::Path::new(&project.path)).await;
                if identity.is_empty() {
                    return None;
                }
                identity
            }
            None => return None,
        };
        Some(PeerSchedulesListParams { repo: Some(repo), project_name: project.name.clone(), group, all_projects: false })
    }

    /// `peer.schedules.list`: another member reads the schedules this machine
    /// keeps for its copy of the project it names. Read-only.
    pub(crate) async fn peer_schedules_list(&self, params: PeerSchedulesListParams) -> Result<PeerSchedulesListResult, RpcError> {
        let internal = super::super::remote_delegation::internal;
        let project_id = self.matched_schedule_project(&params).await?;
        let (schedules, truncated) = keeper_rows(self, project_id).map_err(internal)?;
        Ok(PeerSchedulesListResult { schedules, truncated })
    }

    /// The project here that a peer ask names, as `peer.schedules.list` matches it. `None`:
    /// every project, for a thread with none of its own.
    pub(super) async fn matched_schedule_project(&self, params: &PeerSchedulesListParams) -> Result<Option<ProjectId>, RpcError> {
        let project_id = if params.all_projects {
            None
        } else {
            let this_machine = self.remote_hub().map(|hub| hub.self_name()).unwrap_or_else(crate::rpc::hostname);
            let asker = MatchFor::Schedule { project: &params.project_name };
            let project = match &params.group {
                Some(group) => {
                    if group.repos.len() > super::MAX_GROUP_REPOS || group.lineage.as_ref().is_some_and(|lineage| lineage.len() > 256) {
                        return Err(RpcError::invalid_params("a group has to name at most 64 repositories"));
                    }
                    self.match_group(&group.repos, group.lineage.as_deref(), Some(&params.project_name), &this_machine, asker)
                        .await?
                        .project
                }
                None => {
                    let repo = params.repo.as_ref().ok_or_else(|| RpcError::invalid_params("name a project to read"))?;
                    self.match_project(repo, Some(&params.project_name), &this_machine, asker).await?
                }
            };
            Some(project.id)
        };
        Ok(project_id)
    }
}

/// One row for the agent: brief, bounded, and plain about where it is kept.
fn row_json(row: &PeerScheduleRow, keeper_id: &str, keeper_name: &str, this_computer: bool, caller: ThreadId) -> Value {
    let schedule = &row.schedule;
    let waiting = schedule.proposal.as_ref().is_some_and(|proposal| !proposal.approved())
        || schedule.repo.as_ref().is_some_and(|repo| !repo.approved() && repo.retired_at.is_none());
    let state = if waiting {
        "waiting_for_approval"
    } else if schedule.enabled {
        "on"
    } else {
        "off"
    };
    json!({
        "schedule_id": schedule.id,
        "name": schedule.name,
        "prompt_brief": prompt_brief(schedule),
        "state": state,
        "waiting_from_this_thread": this_computer
            && schedule.proposal.as_ref().is_some_and(|proposal| proposal.thread_id == caller && !proposal.approved()),
        "timing": timing_words(&schedule.timing, &schedule.time_zone),
        "time_zone": if schedule.time_zone.trim().is_empty() { timing::local_zone_name() } else { schedule.time_zone.clone() },
        "next_run_at": schedule.next_run_at,
        "kept_on": {
            "machine_id": keeper_id,
            "machine_name": keeper_name,
            "this_computer": this_computer,
        },
        "runs_on": match &schedule.machine {
            ScheduleMachine::Home => json!("this_computer"),
            ScheduleMachine::Any => json!("any_computer"),
            ScheduleMachine::Fixed { machine_id, name } => json!({ "machine_id": machine_id, "machine_name": name }),
        },
        "project": if row.project_name.is_empty() { Value::Null } else { json!(row.project_name) },
        "agent": schedule.provider.kind,
        "model": schedule.model,
        "permission_mode": schedule.permission_mode,
        "recent_runs": row.runs.iter().take(MAX_RUNS as usize).map(|run| json!({
            "started_at": run.started_at,
            "outcome": run.outcome,
            "trigger": run.trigger,
            "machine_name": if run.machine_name.is_empty() { Value::Null } else { json!(run.machine_name) },
            "reason": run.reason.as_deref().map(brief),
        })).collect::<Vec<_>>(),
    })
}

/// The prompt in brief: whitespace folded, cut at a word. A script is named,
/// not quoted, since a command can carry more than a prompt should show.
fn prompt_brief(schedule: &Schedule) -> String {
    if schedule.prompt.trim().is_empty() && schedule.script.is_some() {
        return "Runs a script".to_string();
    }
    brief(&schedule.prompt)
}

fn brief(text: &str) -> String {
    let folded = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if folded.chars().count() <= PROMPT_BRIEF_CHARS {
        return folded;
    }
    let cut: String = folded.chars().take(PROMPT_BRIEF_CHARS).collect();
    let cut = cut.rsplit_once(' ').map_or(cut.as_str(), |(head, _)| head);
    format!("{}…", cut.trim_end())
}

/// The timing in the words the Schedules page shows, with the stored clock
/// time. The zone rides beside it in the row.
pub(super) fn timing_words(timing: &ScheduleTiming, time_zone: &str) -> String {
    const DAYS: [&str; 7] = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
    let weekly = |days: &[u8], time: &str| {
        let mut sorted: Vec<u8> = days.iter().copied().filter(|day| *day < 7).collect();
        sorted.sort_unstable();
        sorted.dedup();
        match sorted.as_slice() {
            [] => "on no days yet".to_string(),
            [0, 1, 2, 3, 4, 5, 6] => format!("every day at {time}"),
            [1, 2, 3, 4, 5] => format!("every weekday at {time}"),
            [0, 6] => format!("every weekend at {time}"),
            _ => {
                let names: Vec<&str> = sorted.iter().map(|day| DAYS[*day as usize]).collect();
                let joined = match names.split_last() {
                    Some((last, [])) => (*last).to_string(),
                    Some((last, head)) => format!("{} and {last}", head.join(", ")),
                    None => String::new(),
                };
                format!("every {joined} at {time}")
            }
        }
    };
    match timing {
        ScheduleTiming::Once { at } => {
            let zone = timing::zone(time_zone).unwrap_or(jiff::tz::TimeZone::UTC);
            let stamp = jiff::Timestamp::from_millisecond(at.timestamp_millis()).unwrap_or(jiff::Timestamp::MIN);
            let local = zone.to_datetime(stamp);
            format!("once on {} at {:02}:{:02}", local.date(), local.hour(), local.minute())
        }
        ScheduleTiming::EveryHours { hours: 1, .. } => "every hour".to_string(),
        ScheduleTiming::EveryHours { hours, .. } => format!("every {hours} hours"),
        ScheduleTiming::AfterFinish { minutes: 1 } => "1 minute after each run finishes".to_string(),
        ScheduleTiming::AfterFinish { minutes } => format!("{minutes} minutes after each run finishes"),
        ScheduleTiming::Daily { time } => format!("every day at {time}"),
        ScheduleTiming::Weekly { days, time } => weekly(days, time),
        ScheduleTiming::Cron { expr } => match cron_day_and_time(expr) {
            Some((days, time)) => weekly(&days, &time),
            None => format!("on the cron line “{}”", expr.trim()),
        },
    }
}

/// A cron line that names only days and a time of day, as the Schedules page
/// reads it: `15 9 * * 1-5` is every weekday at 09:15.
fn cron_day_and_time(expr: &str) -> Option<(Vec<u8>, String)> {
    let fields: Vec<&str> = expr.split_whitespace().collect();
    let [minute, hour, day_of_month, month, day_of_week] = fields.as_slice() else { return None };
    if *day_of_month != "*" || *month != "*" {
        return None;
    }
    let minute: u8 = minute.parse().ok().filter(|minute| *minute < 60)?;
    let hour: u8 = hour.parse().ok().filter(|hour| *hour < 24)?;
    let mut days = Vec::new();
    for part in day_of_week.split(',') {
        match part {
            "*" => days.extend(0..7),
            _ => {
                let (from, to) = match part.split_once('-') {
                    Some((from, to)) => (from.parse::<u8>().ok()?, to.parse::<u8>().ok()?),
                    None => {
                        let day = part.parse::<u8>().ok()?;
                        (day, day)
                    }
                };
                if from > 7 || to > 7 || from > to {
                    return None;
                }
                days.extend((from..=to).map(|day| day % 7));
            }
        }
    }
    Some((days, format!("{hour:02}:{minute:02}")))
}
