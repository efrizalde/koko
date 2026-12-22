//! `koko schedules`: prompts the daemon runs on a timer (#297).

use anyhow::{Result, anyhow};
use chrono::{DateTime, Local, NaiveDateTime, TimeZone, Utc};
use clap::{Args, Subcommand};
use koko_client::Client;
use koko_protocol::methods::*;
use koko_protocol::*;

#[derive(Args)]
pub struct CreateArgs {
    /// Project id, name or path.
    #[arg(long, short)]
    project: String,
    /// Defaults to the prompt's first line.
    #[arg(long)]
    name: Option<String>,
    #[arg(long, default_value = "claude-code")]
    provider: String,
    /// An account of that harness on the machine that runs it (`default` is the terminal login).
    #[arg(long, default_value = "default")]
    account: String,
    #[arg(long)]
    model: Option<String>,
    #[arg(long)]
    effort: Option<String>,
    #[arg(long, value_parser = crate::parse_mode)]
    mode: Option<PermissionMode>,
    /// Run on this machine of the network (id), or `any` for any online machine with the project.
    #[arg(long)]
    machine: Option<String>,
    /// Once, at this local time: `2026-12-01 09:00` (or RFC 3339).
    #[arg(long)]
    at: Option<String>,
    /// Every N hours from now.
    #[arg(long)]
    every_hours: Option<u32>,
    /// Every N minutes after the previous run finishes.
    #[arg(long)]
    after_finish_minutes: Option<u32>,
    /// Every day at HH:MM.
    #[arg(long)]
    daily: Option<String>,
    /// On these days at --time: `mon,wed,fri`.
    #[arg(long)]
    weekly: Option<String>,
    /// The time for --weekly, HH:MM.
    #[arg(long)]
    time: Option<String>,
    /// A five-field cron line: "30 9 * * mon-fri".
    #[arg(long)]
    cron: Option<String>,
    /// IANA time zone for daily, weekly and cron times; defaults to the daemon's.
    #[arg(long)]
    time_zone: Option<String>,
    /// Continue one thread instead of starting a new one each run.
    #[arg(long)]
    keep_thread: bool,
    /// Continue one thread, each run in a new agent session (implies --keep-thread).
    #[arg(long)]
    fresh_session: bool,
    /// With --keep-thread, steer into the thread's running turn when safe instead of queueing behind it.
    #[arg(long)]
    steer: bool,
    /// Skip runs missed while the daemon was off, instead of running once when it's back.
    #[arg(long)]
    skip_missed: bool,
    /// Create it paused.
    #[arg(long)]
    paused: bool,
    /// Pre-run check command: exit zero runs, non-zero records a skipped run.
    #[arg(long)]
    check: Option<String>,
    /// Run this command instead of a prompt; its output is the run's result and no thread is created.
    #[arg(long)]
    script: Option<String>,
    prompt: Vec<String>,
}

#[derive(Subcommand)]
pub enum SchedulesCmd {
    /// List schedules with their next run.
    List {
        /// Only this project's (id, name or path).
        #[arg(long, short)]
        project: Option<String>,
    },
    /// Create a schedule. Give exactly one of --at, --every-hours, --after-finish-minutes, --daily, --weekly or --cron.
    Create(Box<CreateArgs>),
    /// Run a schedule now, outside its timing.
    Run { id: ScheduleId },
    /// Pause a schedule.
    Pause { id: ScheduleId },
    /// Resume a paused schedule.
    Resume { id: ScheduleId },
    /// Delete a schedule and its run history, stopping a run still in progress.
    Delete {
        id: ScheduleId,
        /// What happens to the threads its runs started: keep (default), archive or delete.
        #[arg(long, value_parser = parse_sessions, default_value = "keep")]
        sessions: ScheduleSessionsOnDelete,
    },
    /// Move a schedule, with its run history, to the machine of the network (id) that should keep and run it.
    Move {
        id: ScheduleId,
        #[arg(long)]
        machine: String,
    },
}

fn parse_sessions(text: &str) -> Result<ScheduleSessionsOnDelete, String> {
    match text {
        "keep" => Ok(ScheduleSessionsOnDelete::Keep),
        "archive" => Ok(ScheduleSessionsOnDelete::Archive),
        "delete" => Ok(ScheduleSessionsOnDelete::Delete),
        _ => Err("use keep, archive or delete".into()),
    }
}

fn timing_label(timing: &ScheduleTiming) -> String {
    const DAYS: [&str; 7] = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
    match timing {
        ScheduleTiming::Once { at } => format!("once at {}", at.with_timezone(&Local).format("%Y-%m-%d %H:%M")),
        ScheduleTiming::EveryHours { hours: 1, .. } => "every hour".into(),
        ScheduleTiming::EveryHours { hours, .. } => format!("every {hours} hours"),
        ScheduleTiming::AfterFinish { minutes: 1 } => "1 minute after each run finishes".into(),
        ScheduleTiming::AfterFinish { minutes } => format!("{minutes} minutes after each run finishes"),
        ScheduleTiming::Daily { time } => format!("daily at {time}"),
        ScheduleTiming::Weekly { days, time } => {
            format!("{} at {time}", days.iter().filter_map(|day| DAYS.get(*day as usize)).copied().collect::<Vec<_>>().join(", "))
        }
        ScheduleTiming::Cron { expr } => format!("cron {expr}"),
    }
}

fn render(schedule: &Schedule) {
    let next = match (&schedule.waiting_reason, schedule.enabled, schedule.next_run_at) {
        (Some(reason), _, _) => reason.clone(),
        // Paused by the daemon itself: say why, with the way out (#460).
        (_, false, _) => schedule.paused_reason.clone().unwrap_or_else(|| "paused".to_string()),
        (_, true, Some(next)) => format!("next {}", next.with_timezone(&Local).format("%a %Y-%m-%d %H:%M")),
        (_, true, None) => "waiting for the current run to finish".to_string(),
    };
    println!("{}  {:<28} {:<26} {}", schedule.id, schedule.name, timing_label(&schedule.timing), next);
}

fn weekday(text: &str) -> Result<u8> {
    let index = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"].iter().position(|day| text.trim().to_lowercase().starts_with(day));
    index.map(|i| i as u8).ok_or_else(|| anyhow!("{text} isn't a weekday. Use sun, mon, tue, wed, thu, fri or sat."))
}

fn parse_at(text: &str) -> Result<DateTime<Utc>> {
    if let Ok(at) = DateTime::parse_from_rfc3339(text) {
        return Ok(at.with_timezone(&Utc));
    }
    let naive = NaiveDateTime::parse_from_str(text, "%Y-%m-%d %H:%M").map_err(|_| anyhow!("Write the time as YYYY-MM-DD HH:MM."))?;
    Local.from_local_datetime(&naive).earliest().map(|at| at.with_timezone(&Utc)).ok_or_else(|| anyhow!("That local time doesn't exist."))
}

#[allow(clippy::too_many_arguments)]
fn timing_from(
    at: Option<String>,
    every_hours: Option<u32>,
    after_finish_minutes: Option<u32>,
    daily: Option<String>,
    weekly: Option<String>,
    time: Option<String>,
    cron: Option<String>,
) -> Result<ScheduleTiming> {
    let given = [at.is_some(), every_hours.is_some(), after_finish_minutes.is_some(), daily.is_some(), weekly.is_some(), cron.is_some()]
        .iter()
        .filter(|given| **given)
        .count();
    if given != 1 {
        return Err(anyhow!("Give exactly one of --at, --every-hours, --after-finish-minutes, --daily, --weekly or --cron."));
    }
    Ok(if let Some(at) = at {
        ScheduleTiming::Once { at: parse_at(&at)? }
    } else if let Some(hours) = every_hours {
        ScheduleTiming::EveryHours { hours, from: Utc::now() }
    } else if let Some(minutes) = after_finish_minutes {
        ScheduleTiming::AfterFinish { minutes }
    } else if let Some(time) = daily {
        ScheduleTiming::Daily { time }
    } else if let Some(days) = weekly {
        let time = time.ok_or_else(|| anyhow!("--weekly needs --time HH:MM."))?;
        ScheduleTiming::Weekly { days: days.split(',').map(weekday).collect::<Result<_>>()?, time }
    } else {
        ScheduleTiming::Cron { expr: cron.unwrap_or_default() }
    })
}

pub async fn run(client: &Client, cmd: SchedulesCmd, json: bool) -> Result<()> {
    match cmd {
        SchedulesCmd::List { project } => {
            let project_id = match project {
                Some(project) => Some(crate::resolve_project(client, &project, false).await?),
                None => None,
            };
            let result = client.call::<SchedulesList>(SchedulesListParams { project_id }).await?;
            if json {
                println!("{}", serde_json::to_string_pretty(&result)?);
            } else if result.schedules.is_empty() {
                println!("no schedules");
            } else {
                result.schedules.iter().for_each(render);
            }
        }
        SchedulesCmd::Create(args) => {
            let CreateArgs {
                project,
                name,
                provider,
                account,
                model,
                effort,
                mode,
                machine,
                at,
                every_hours,
                after_finish_minutes,
                daily,
                weekly,
                time,
                cron,
                time_zone,
                keep_thread,
                fresh_session,
                steer,
                skip_missed,
                paused,
                check,
                script,
                prompt,
            } = *args;
            let project_id = crate::resolve_project(client, &project, false).await?;
            let timing = timing_from(at, every_hours, after_finish_minutes, daily, weekly, time, cron)?;
            let machine = match machine.as_deref() {
                None => ScheduleMachine::Home,
                Some("any") => ScheduleMachine::Any,
                Some(id) => ScheduleMachine::Fixed { machine_id: id.to_string(), name: id.to_string() },
            };
            let prompt = if script.is_some() && prompt.is_empty() { String::new() } else { crate::join_prompt(prompt)? };
            let draft = ScheduleDraft {
                name: name.unwrap_or_default(),
                prompt,
                pre_run_check: check,
                script,
                project_id,
                provider: ProviderInstance { kind: provider.parse().map_err(|e: String| anyhow!(e))?, instance: account },
                model,
                effort,
                permission_mode: mode,
                machine,
                timing,
                time_zone: time_zone.unwrap_or_default(),
                thread_policy: if fresh_session {
                    ScheduleThreadPolicy::FreshSession
                } else if keep_thread {
                    ScheduleThreadPolicy::Continue
                } else {
                    ScheduleThreadPolicy::NewEach
                },
                delivery: if steer { ScheduleDelivery::SteerOrStart } else { ScheduleDelivery::Queue },
                missed: if skip_missed { ScheduleMissed::Skip } else { ScheduleMissed::RunOnce },
                enabled: !paused,
            };
            let schedule = client.call::<SchedulesCreate>(draft).await?;
            if json { println!("{}", serde_json::to_string_pretty(&schedule)?) } else { render(&schedule) }
        }
        SchedulesCmd::Run { id } => {
            let run = client.call::<SchedulesRun>(ScheduleRef { id }).await?;
            if json {
                println!("{}", serde_json::to_string_pretty(&run)?);
            } else {
                match (run.outcome, run.thread_id) {
                    _ if run.queued => println!("queued behind the turn in progress"),
                    // Answered on accept (#497): the run launches on the keeping machine.
                    (ScheduleRunOutcome::Starting, _) => println!("starting run {}", run.id),
                    (ScheduleRunOutcome::Started, Some(thread)) => println!("started thread {thread}"),
                    (ScheduleRunOutcome::Succeeded, _) => {
                        println!("script finished");
                        if let Some(output) = &run.output {
                            println!("{output}");
                        }
                    }
                    _ => {
                        println!("{}", run.reason.as_deref().unwrap_or("did not start"));
                        if let Some(output) = run.output.as_ref().or(run.check_output.as_ref()) {
                            println!("{output}");
                        }
                    }
                }
            }
        }
        SchedulesCmd::Pause { id } => {
            let schedule = client.call::<SchedulesSetEnabled>(SchedulesSetEnabledParams { id, enabled: false }).await?;
            if json { println!("{}", serde_json::to_string_pretty(&schedule)?) } else { render(&schedule) }
        }
        SchedulesCmd::Resume { id } => {
            let schedule = client.call::<SchedulesSetEnabled>(SchedulesSetEnabledParams { id, enabled: true }).await?;
            if json { println!("{}", serde_json::to_string_pretty(&schedule)?) } else { render(&schedule) }
        }
        SchedulesCmd::Delete { id, sessions } => {
            let result = client.call::<SchedulesDelete>(SchedulesDeleteParams { id, sessions }).await?;
            if json {
                println!("{}", serde_json::to_string_pretty(&result)?);
            } else {
                println!("deleted");
                if result.archived > 0 {
                    println!("archived {} session(s)", result.archived);
                }
                if result.deleted > 0 {
                    println!("deleted {} session(s)", result.deleted);
                }
                if !result.unreachable.is_empty() {
                    println!("could not stop the run on {}", result.unreachable.join(", "));
                }
            }
        }
        SchedulesCmd::Move { id, machine } => {
            let schedule = client.call::<SchedulesMove>(SchedulesMoveParams { id, machine_id: machine, draft: None }).await?;
            if json {
                println!("{}", serde_json::to_string_pretty(&schedule)?);
            } else {
                render(&schedule);
                println!("now kept by {}", schedule.home_machine_id);
            }
        }
    }
    Ok(())
}
