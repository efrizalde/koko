//! Private heartbeat state. One revision covers settings, the pending chat card and
//! intentions. Accounting deliberately survives removal of an individual Pal.
use super::{PalError, PalResult, PalService};
use chrono::{DateTime, Duration, Local, Timelike, Utc};
use koko_protocol::{
    HeartbeatAction, HeartbeatMessage, HeartbeatRun, Pal, PalHeartbeat, PalId, PalIntention, PalStatus, PalsHeartbeatParams,
};
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};

pub(super) const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS pal_heartbeats (
 pal_id TEXT PRIMARY KEY REFERENCES pals(id) ON DELETE CASCADE,
 state TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS pal_heartbeat_usage (
 id TEXT PRIMARY KEY, day TEXT NOT NULL, tokens INTEGER NOT NULL, spontaneous INTEGER NOT NULL, sent INTEGER NOT NULL DEFAULT 0
);";

const MONTH_LIMIT: u64 = 100_000;
pub(crate) const RESERVE: u64 = 2048;
const GUIDE: &str = "# Heartbeat\nRevisit open questions, suggest a useful next step or bring a fresh idea. Stay quiet when there is nothing useful to add.\n";

#[derive(Serialize, Deserialize, Default, Clone)]
pub(crate) struct State {
    pub view: PalHeartbeat,
    pub last_context: String,
    pub quiet_ticks: u8,
    pub manual: bool,
    pub dismissed: Vec<String>,
    pub snoozed: Option<HeartbeatMessage>,
    #[serde(default)]
    pub backoff: bool,
}
fn read(db: &Connection, id: PalId) -> PalResult<State> {
    let data: Option<String> =
        db.query_row("SELECT state FROM pal_heartbeats WHERE pal_id=?", [id.to_string()], |r| r.get(0)).optional()?;
    match data {
        Some(s) => Ok(serde_json::from_str(&s)?),
        None => Ok(State { view: PalHeartbeat { interval_minutes: 60, quiet_end: 8, ..Default::default() }, ..Default::default() }),
    }
}
fn save(db: &Connection, id: PalId, s: &mut State) -> PalResult<()> {
    s.view.revision += 1;
    db.execute(
        "INSERT INTO pal_heartbeats VALUES(?1,?2) ON CONFLICT(pal_id) DO UPDATE SET state=excluded.state",
        params![id.to_string(), serde_json::to_string(s)?],
    )?;
    Ok(())
}
/// Invalidate in-flight reflections and remove cards scoped to the previous chat.
pub(super) fn reset_chat(db: &Connection, id: PalId) -> PalResult<()> {
    let mut state = read(db, id)?;
    if state.view.revision > 0 {
        state.view.message = None;
        state.snoozed = None;
        state.last_context.clear();
        state.quiet_ticks = 0;
        save(db, id, &mut state)?;
    }
    Ok(())
}

fn day(now: DateTime<Utc>) -> String {
    now.with_timezone(&Local).format("%Y-%m-%d").to_string()
}
fn month_tokens(db: &Connection, now: DateTime<Utc>) -> PalResult<u64> {
    Ok(db.query_row("SELECT COALESCE(sum(tokens),0) FROM pal_heartbeat_usage WHERE substr(day,1,7)=?", [&day(now)[..7]], |r| {
        r.get::<_, i64>(0)
    })? as u64)
}
pub(crate) fn quiet(v: &PalHeartbeat, h: u8) -> bool {
    if v.quiet_start > v.quiet_end { h >= v.quiet_start || h < v.quiet_end } else { h >= v.quiet_start && h < v.quiet_end }
}
pub(crate) fn night(v: &PalHeartbeat, now: DateTime<Utc>) -> bool {
    quiet(v, now.with_timezone(&Local).hour() as u8)
}

impl State {
    pub fn record(&mut self, at: DateTime<Utc>, outcome: &str, tokens: u64) {
        self.view.history.insert(0, HeartbeatRun { at, outcome: outcome.to_owned(), tokens });
        self.view.history.truncate(20);
    }
    pub fn add(&mut self, text: &str, due: DateTime<Utc>) -> PalResult<()> {
        let text = text.trim();
        if text.is_empty()
            || text.chars().count() > 240
            || self.view.intentions.len() >= 12
            || crate::pal_memory::secrets::find_secret(text).is_some()
        {
            return Err(PalError::Invalid("Keep up to 12 short ideas without credentials.".into()));
        }
        if !self.view.intentions.iter().any(|i| i.text.eq_ignore_ascii_case(text)) {
            self.view.intentions.push(PalIntention { id: uuid::Uuid::now_v7(), text: text.into(), due, expires: due + Duration::days(7) });
        }
        Ok(())
    }
    pub fn dismiss(&mut self, message: &HeartbeatMessage, now: DateTime<Utc>) {
        self.dismissed.insert(0, super::hash(&message.text));
        self.dismissed.truncate(16);
        self.schedule(now, self.view.interval_minutes);
        // A reply should not bring the next check forward immediately.
        self.backoff = true;
    }

    pub fn schedule(&mut self, now: DateTime<Utc>, minutes: u16) {
        self.view.next_at = Some(now + Duration::minutes(minutes.into()));
        self.manual = false;
        self.backoff = false;
    }
}

type Candidate = (PalId, State, Option<koko_protocol::ThreadId>);

impl PalService {
    pub(super) fn heartbeat_view(&self, id: PalId) -> PalResult<Option<PalHeartbeat>> {
        self.with_db(|db| {
            let mut v = read(&db.conn, id)?.view;
            if v.revision == 0 {
                return Ok(None);
            }
            let now = Utc::now();
            v.month_tokens = month_tokens(&db.conn, now)?;
            v.preview = if !v.enabled {
                "Off"
            } else if night(&v, now) {
                "Quiet hours"
            } else if v.message.is_some() {
                "Waiting for you"
            } else if v.month_tokens + RESERVE > MONTH_LIMIT {
                "Monthly budget reached"
            } else if v.intentions.iter().any(|i| i.due <= now) {
                "Revisit an idea"
            } else {
                "Check for new ideas"
            }
            .into();
            Ok(Some(v))
        })
    }
    pub(crate) fn heartbeat_guide(&self, id: PalId) -> PalResult<Option<String>> {
        let home = self.home(id);
        match home.join("HEARTBEAT.md").symlink_metadata() {
            Ok(m) if m.is_file() => super::folder::read_text(&home, "HEARTBEAT.md", 4000, "Heartbeat"),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            _ => Err(PalError::Invalid("Check HEARTBEAT.md before continuing.".into())),
        }
    }

    pub(crate) fn import_heartbeat(&self, id: PalId, h: PalHeartbeat, guide: Option<&str>) -> PalResult<()> {
        if !(15..=1440).contains(&h.interval_minutes) || h.quiet_start > 23 || h.quiet_end > 23 || h.intentions.len() > 12 {
            return Err(PalError::Invalid("Invalid heartbeat settings.".into()));
        }
        let mut state = State::default();
        state.view.interval_minutes = h.interval_minutes;
        state.view.quiet_start = h.quiet_start;
        state.view.quiet_end = h.quiet_end;
        let now = Utc::now();
        for idea in h.intentions {
            if idea.expires > now && idea.due < idea.expires && idea.expires <= now + Duration::days(8) {
                let count = state.view.intentions.len();
                state.add(&idea.text, now)?;
                if let Some(saved) = state.view.intentions.get_mut(count) {
                    saved.due = idea.due;
                    saved.expires = idea.expires;
                }
            }
        }
        if let Some(text) = guide {
            if text.chars().count() > 4000 || crate::pal_memory::secrets::find_secret(text).is_some() {
                return Err(PalError::Invalid("Check the length and privacy of HEARTBEAT.md.".into()));
            }
            self.create_heartbeat_guide(id, text, false)?;
        }
        self.with_db(|db| save(&db.conn, id, &mut state))?;
        self.publish(Some(id), false);
        Ok(())
    }

    fn create_heartbeat_guide(&self, id: PalId, text: &str, keep_existing: bool) -> PalResult<()> {
        let path = self.home(id).join("HEARTBEAT.md");
        match std::fs::OpenOptions::new().create_new(true).write(true).open(path) {
            Ok(mut file) => std::io::Write::write_all(&mut file, text.as_bytes()).map_err(|e| PalError::Internal(e.to_string())),
            Err(e) if keep_existing && e.kind() == std::io::ErrorKind::AlreadyExists => Ok(()),
            Err(e) => Err(PalError::Internal(e.to_string())),
        }
    }

    pub(crate) fn heartbeat_action(&self, p: PalsHeartbeatParams) -> PalResult<Pal> {
        let id = p.pal_id;
        let now = Utc::now();
        self.with_db(|db| {
            let pal = db.get(id)?;
            let mut s = read(&db.conn, id)?;
            s.view.intentions.retain(|i| i.expires > now);
            if s.view.revision != p.revision {
                return Err(PalError::Conflict("Heartbeat changed. Reload this Pal.".into()));
            }
            match p.action {
                HeartbeatAction::Configure { enabled, interval_minutes, quiet_start, quiet_end } => {
                    if !(15..=1440).contains(&interval_minutes) || quiet_start > 23 || quiet_end > 23 {
                        return Err(PalError::Invalid("Check the interval and quiet hours.".into()));
                    }
                    if enabled {
                        self.create_heartbeat_guide(id, GUIDE, true)?;
                    }
                    s.view.enabled = enabled;
                    s.view.interval_minutes = interval_minutes;
                    s.view.quiet_start = quiet_start;
                    s.view.quiet_end = quiet_end;
                    s.schedule(now, interval_minutes);
                    if !enabled {
                        s.view.next_at = None;
                        s.view.message = None;
                        s.snoozed = None;
                    }
                }
                HeartbeatAction::Remember { text } => s.add(&text, now)?,
                HeartbeatAction::Forget { id } => {
                    s.view.intentions.retain(|i| i.id != id);
                }
                HeartbeatAction::Dismiss { id } | HeartbeatAction::Later { id } => {
                    let msg =
                        s.view.message.take().filter(|m| m.id == id).ok_or_else(|| PalError::Conflict("That message changed.".into()))?;
                    if matches!(p.action, HeartbeatAction::Later { .. }) {
                        s.snoozed = Some(msg);
                        s.schedule(now, 120);
                    } else {
                        s.dismiss(&msg, now);
                    }
                }
                HeartbeatAction::Run => {
                    if !s.view.enabled || pal.status != PalStatus::Active || night(&s.view, now) || s.view.message.is_some() {
                        return Err(PalError::Invalid(
                            "Enable an active Pal outside quiet hours and clear the current message first.".into(),
                        ));
                    }
                    s.manual = true;
                    s.view.next_at = Some(now);
                }
            }
            save(&db.conn, id, &mut s)
        })?;
        self.publish(Some(id), false);
        self.get(id)
    }
    pub(crate) fn heartbeat_candidates(&self) -> PalResult<Vec<Candidate>> {
        self.with_db(|db| {
            let mut stmt = db.conn.prepare(
                "SELECT pal_id,state,canonical_thread_id FROM pal_heartbeats JOIN pals ON pals.id=pal_id
                 WHERE pals.status='active' AND json_extract(state,'$.view.enabled')=1
                 ORDER BY json_extract(state,'$.view.next_at')",
            )?;
            let rows = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, Option<String>>(2)?)))?;
            rows.map(|row| {
                let (id, data, thread) = row?;
                let id = uuid::Uuid::parse_str(&id).map_err(|e| PalError::Internal(e.to_string()))?;
                Ok((id, serde_json::from_str(&data)?, thread.and_then(|s| uuid::Uuid::parse_str(&s).ok())))
            })
            .collect()
        })
    }
    pub(crate) fn heartbeat_save(&self, id: PalId, s: &mut State) -> PalResult<bool> {
        let saved = self.with_db(|db| {
            if read(&db.conn, id)?.view.revision != s.view.revision || db.get(id)?.status != PalStatus::Active {
                return Ok(false);
            }
            save(&db.conn, id, s)?;
            Ok(true)
        })?;
        if saved {
            self.publish(Some(id), false)
        }
        Ok(saved)
    }
    pub(crate) fn heartbeat_reserve(&self, now: DateTime<Utc>, spontaneous: bool) -> PalResult<Option<String>> {
        self.with_db(|db| {
            let tx = db.conn.transaction()?;
            let today = day(now);
            tx.execute("DELETE FROM pal_heartbeat_usage WHERE day < ?", [&today[..7]])?;
            let (calls, open, sent, tokens): (i64, i64, i64, i64) = tx.query_row(
                "SELECT count(*),coalesce(sum(spontaneous),0),coalesce(sum(sent),0),coalesce(sum(tokens),0)
                 FROM pal_heartbeat_usage WHERE day=?",
                [&today],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )?;
            if calls >= 8
                || sent >= 3
                || (spontaneous && open >= 2)
                || tokens >= MONTH_LIMIT as i64 / 31
                || month_tokens(&tx, now)? + RESERVE > MONTH_LIMIT
            {
                return Ok(None);
            }
            let key = uuid::Uuid::now_v7().to_string();
            tx.execute(
                "INSERT INTO pal_heartbeat_usage(id,day,tokens,spontaneous) VALUES(?,?,?,?)",
                params![key, today, RESERVE as i64, spontaneous],
            )?;
            tx.commit()?;
            Ok(Some(key))
        })
    }
    pub(crate) fn heartbeat_settle(&self, key: &str, tokens: u64, sent: bool) -> PalResult<()> {
        self.with_db(|db| {
            db.conn.execute(
                "UPDATE pal_heartbeat_usage SET tokens=?,sent=? WHERE id=?",
                params![i64::try_from(tokens).unwrap_or(i64::MAX), sent, key],
            )?;
            Ok(())
        })
    }
}
