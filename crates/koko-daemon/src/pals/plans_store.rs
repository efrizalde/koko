// Portions adapted from Apache-2.0 licensed upstream work, Copyright 2026 XD Inc. See third_party/pals-upstream/. Modified for Koko.

//! Plans in the Pals database (the upstream `bot_group_plans` and `bot_group_plan_steps`;
//! Koko keeps a plan's steps as JSON in its row) and the conversations plan steps run in.

use chrono::{DateTime, Utc};
use koko_protocol::{PalGroupAttachment, PalGroupId, PalGroupPlan, PalGroupPlanStatus, PalGroupPlanStep, PalId, ThreadId};
use rusqlite::{OptionalExtension, params};

use super::PalError;
use super::plans::PlanState;
use super::store::PalDb;

/// A plan as the daemon keeps it.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct PlanRow {
    pub id: uuid::Uuid,
    pub group_id: PalGroupId,
    pub organizer_pal_id: PalId,
    pub request_seq: u64,
    pub request_text: String,
    pub request_attachments: Vec<PalGroupAttachment>,
    pub state: PlanState,
    pub work_dir: Option<String>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

impl PlanRow {
    pub(crate) fn wire(&self) -> PalGroupPlan {
        PalGroupPlan {
            id: self.id,
            group_id: self.group_id,
            organizer_pal_id: self.organizer_pal_id,
            request_seq: self.request_seq,
            status: self.state.status,
            current_step: self.state.current_step.map(|step| step as u32),
            steps: self
                .state
                .steps
                .iter()
                .map(|step| PalGroupPlanStep {
                    pal_id: step.pal_id,
                    task: step.task.clone(),
                    status: step.status,
                    pending_notes: step.notes.len() as u32,
                })
                .collect(),
            work_dir: self.work_dir.clone(),
            created_at: self.created_at,
            updated_at: self.updated_at,
        }
    }
}

fn status_str(status: PalGroupPlanStatus) -> &'static str {
    match status {
        PalGroupPlanStatus::Proposed => "proposed",
        PalGroupPlanStatus::Running => "running",
        PalGroupPlanStatus::Waiting => "waiting",
        PalGroupPlanStatus::Done => "done",
        PalGroupPlanStatus::Cancelled => "cancelled",
    }
}

fn parse_status(value: &str) -> PalGroupPlanStatus {
    match value {
        "proposed" => PalGroupPlanStatus::Proposed,
        "running" => PalGroupPlanStatus::Running,
        "waiting" => PalGroupPlanStatus::Waiting,
        "done" => PalGroupPlanStatus::Done,
        _ => PalGroupPlanStatus::Cancelled,
    }
}

fn uuid(value: &str) -> Option<uuid::Uuid> {
    uuid::Uuid::parse_str(value).ok()
}

fn time(value: &str) -> DateTime<Utc> {
    DateTime::parse_from_rfc3339(value).map(|time| time.with_timezone(&Utc)).unwrap_or_default()
}

const PLAN_COLUMNS: &str = "id, group_id, organizer_pal_id, request_seq, request_text, request_attachments, status, current_step, steps, work_dir, created_at, updated_at";

fn read_plan(row: &rusqlite::Row<'_>) -> rusqlite::Result<PlanRow> {
    Ok(PlanRow {
        id: uuid(&row.get::<_, String>(0)?).unwrap_or_default(),
        group_id: uuid(&row.get::<_, String>(1)?).unwrap_or_default(),
        organizer_pal_id: uuid(&row.get::<_, String>(2)?).unwrap_or_default(),
        request_seq: row.get::<_, i64>(3)?.max(0) as u64,
        request_text: row.get(4)?,
        request_attachments: serde_json::from_str(&row.get::<_, String>(5)?).unwrap_or_default(),
        state: PlanState {
            status: parse_status(&row.get::<_, String>(6)?),
            current_step: row.get::<_, Option<i64>>(7)?.map(|step| step.max(0) as usize),
            steps: serde_json::from_str(&row.get::<_, String>(8)?).unwrap_or_default(),
        },
        work_dir: row.get(9)?,
        created_at: time(&row.get::<_, String>(10)?),
        updated_at: time(&row.get::<_, String>(11)?),
    })
}

impl PalDb {
    /// Insert a plan or write it back whole.
    pub(crate) fn plan_save(&self, plan: &PlanRow) -> Result<(), PalError> {
        self.conn.execute(
            &format!(
                "INSERT INTO pal_group_plans ({PLAN_COLUMNS}) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
                 ON CONFLICT(id) DO UPDATE SET organizer_pal_id = excluded.organizer_pal_id, status = excluded.status,
                 current_step = excluded.current_step, steps = excluded.steps, work_dir = excluded.work_dir, updated_at = excluded.updated_at"
            ),
            params![
                plan.id.to_string(),
                plan.group_id.to_string(),
                plan.organizer_pal_id.to_string(),
                plan.request_seq as i64,
                plan.request_text,
                serde_json::to_string(&plan.request_attachments)?,
                status_str(plan.state.status),
                plan.state.current_step.map(|step| step as i64),
                serde_json::to_string(&plan.state.steps)?,
                plan.work_dir,
                plan.created_at.to_rfc3339(),
                plan.updated_at.to_rfc3339()
            ],
        )?;
        Ok(())
    }

    pub(crate) fn plan_get(&self, id: uuid::Uuid) -> Result<Option<PlanRow>, PalError> {
        Ok(self
            .conn
            .query_row(&format!("SELECT {PLAN_COLUMNS} FROM pal_group_plans WHERE id = ?1"), [id.to_string()], read_plan)
            .optional()?)
    }

    /// The group's newest plan that is proposed, running or waiting.
    pub(crate) fn plan_open(&self, group_id: PalGroupId) -> Result<Option<PlanRow>, PalError> {
        Ok(self
            .conn
            .query_row(
                &format!(
                    "SELECT {PLAN_COLUMNS} FROM pal_group_plans WHERE group_id = ?1 AND status IN ('proposed', 'running', 'waiting')
                     ORDER BY created_at DESC LIMIT 1"
                ),
                [group_id.to_string()],
                read_plan,
            )
            .optional()?)
    }

    /// The conversation `pal_id` runs the plan's steps in.
    pub(crate) fn plan_lane(&self, plan_id: uuid::Uuid, pal_id: PalId) -> Result<Option<ThreadId>, PalError> {
        let found: Option<String> = self
            .conn
            .query_row(
                "SELECT thread_id FROM pal_group_plan_lanes WHERE plan_id = ?1 AND pal_id = ?2",
                params![plan_id.to_string(), pal_id.to_string()],
                |row| row.get(0),
            )
            .optional()?;
        Ok(found.as_deref().and_then(uuid))
    }

    pub(crate) fn plan_lane_set(
        &self,
        plan_id: uuid::Uuid,
        group_id: PalGroupId,
        pal_id: PalId,
        thread_id: ThreadId,
    ) -> Result<(), PalError> {
        self.conn.execute(
            "DELETE FROM pal_group_plan_lanes WHERE plan_id = ?1 AND pal_id = ?2",
            params![plan_id.to_string(), pal_id.to_string()],
        )?;
        self.conn.execute(
            "INSERT INTO pal_group_plan_lanes (thread_id, plan_id, group_id, pal_id) VALUES (?1, ?2, ?3, ?4)",
            params![thread_id.to_string(), plan_id.to_string(), group_id.to_string(), pal_id.to_string()],
        )?;
        Ok(())
    }

    pub(crate) fn plan_lanes_of_group(&self, group_id: PalGroupId) -> Result<Vec<ThreadId>, PalError> {
        let mut statement = self.conn.prepare("SELECT thread_id FROM pal_group_plan_lanes WHERE group_id = ?1")?;
        let rows = statement.query_map([group_id.to_string()], |row| row.get::<_, String>(0))?;
        let mut lanes = Vec::new();
        for row in rows {
            lanes.extend(uuid(&row?));
        }
        Ok(lanes)
    }

    /// Forget the plan conversations of Pals who left the group; returns them.
    pub(crate) fn plan_lanes_drop_pal(&self, group_id: PalGroupId, pal_id: PalId) -> Result<Vec<ThreadId>, PalError> {
        let mut statement = self.conn.prepare("SELECT thread_id FROM pal_group_plan_lanes WHERE group_id = ?1 AND pal_id = ?2")?;
        let rows = statement.query_map(params![group_id.to_string(), pal_id.to_string()], |row| row.get::<_, String>(0))?;
        let mut lanes = Vec::new();
        for row in rows {
            lanes.extend(uuid(&row?));
        }
        self.conn.execute(
            "DELETE FROM pal_group_plan_lanes WHERE group_id = ?1 AND pal_id = ?2",
            params![group_id.to_string(), pal_id.to_string()],
        )?;
        Ok(lanes)
    }
}
