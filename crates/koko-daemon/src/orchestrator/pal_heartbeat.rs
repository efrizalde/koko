//! One serial worker for this home. A model never starts a turn or gets tools.
use super::Orchestrator;
use crate::pals::heartbeat::{RESERVE, State, night};
use crate::schedules::wake::{self, WakeGate};
use anyhow::Result;
use chrono::{DateTime, Duration, Utc};
use koko_protocol::{ContentPart, EventPayload, HeartbeatMessage, PalId, PalStatus, ProviderKind, ThreadStatus};
use tokio_util::sync::CancellationToken;

#[derive(serde::Deserialize)]
struct Reflection {
    action: String,
    #[serde(default)]
    text: String,
    next: Option<u16>,
}

fn clip(s: &str, n: usize) -> String {
    s.chars().take(n).collect()
}

fn delay(base: u16, quiet_ticks: u8) -> u16 {
    base.saturating_mul(1 << quiet_ticks.min(2)).min(base.max(240))
}

impl Orchestrator {
    pub async fn heartbeat_loop(self, shutdown: CancellationToken) {
        let mut gate = WakeGate::new();
        loop {
            gate.observe(wake::sample_now());
            if gate.is_confirmed() {
                tokio::select! {
                    _=shutdown.cancelled()=>return,
                    _=self.heartbeat_tick()=>{}
                }
            }
            tokio::select! {
                _=shutdown.cancelled()=>return,
                _=tokio::time::sleep(std::time::Duration::from_secs(20))=>{}
            }
        }
    }
    async fn heartbeat_tick(&self) {
        let items = match self.pals().heartbeat_candidates() {
            Ok(rows) => rows,
            Err(error) => return tracing::warn!(%error,"could not read heartbeat state"),
        };
        for (id, s, tid) in items {
            let now = Utc::now();
            if !s.view.enabled || night(&s.view, now) || s.view.message.is_some() {
                continue;
            }
            let Some(next) = s.view.next_at else { continue };
            if next > now {
                // A new conversation can bring a backed-off or hourly check forward.
                // Leave custom intervals, explicit snoozes and provider failures alone.
                let Some(last) = s.view.history.first() else { continue };
                if s.view.interval_minutes != 60 || s.snoozed.is_some() || last.at > now - Duration::minutes(30) || s.backoff {
                    continue;
                }
                let Some(tid) = tid else { continue };
                let thread = match self.inner.store.thread_get(tid) {
                    Ok(Some(t)) => t,
                    Ok(None) => continue,
                    Err(error) => {
                        tracing::warn!(%id,%error,"cannot check Pal activity");
                        continue;
                    }
                };
                if thread.updated_at <= last.at || thread.updated_at > now - Duration::minutes(10) || thread.status != ThreadStatus::Idle {
                    continue;
                }
            }
            if let Err(error) = self.reflect(id, s, now).await {
                tracing::warn!(%id,%error,"Pal heartbeat skipped")
            }
        }
    }
    async fn reflect(&self, id: PalId, mut s: State, now: DateTime<Utc>) -> Result<()> {
        let pals = self.pals();
        let pal = pals.get(id)?;
        if pal.status != PalStatus::Active {
            return Ok(());
        }
        let base = s.view.interval_minutes;
        let manual = s.manual;
        s.schedule(now, base);
        s.view.intentions.retain(|i| i.expires > now);
        let skip = |mut state: State, why: &str| -> Result<()> {
            state.record(now, why, 0);
            pals.heartbeat_save(id, &mut state)?;
            Ok(())
        };
        let Some(tid) = pal.canonical_thread_id else { return skip(s, "Open the Pal chat first") };
        let Some(thread) = self.inner.store.thread_get(tid)? else { return skip(s, "Chat unavailable") };
        if thread.status != ThreadStatus::Idle || (!manual && thread.updated_at > now - Duration::minutes(10)) {
            return skip(s, "Chat busy or recently active");
        }
        if let Some(msg) = s.snoozed.take() {
            if msg.thread_id == tid {
                s.view.message = Some(msg);
            }
            return skip(s, "Snooze ended");
        }
        let home = pals.home(id);
        let guide = home.join("HEARTBEAT.md");
        if !guide.symlink_metadata().is_ok_and(|m| m.is_file()) {
            return skip(s, "Check HEARTBEAT.md");
        }
        let Ok(Some(guide)) = crate::pals::folder::read_text(&home, "HEARTBEAT.md", 4000, "Heartbeat") else {
            return skip(s, "Check HEARTBEAT.md");
        };
        let events = self.inner.store.thread_message_events(tid, i64::MAX, None, 16)?;
        let recent: Vec<_> = events
            .iter()
            .rev()
            .filter(|e| super::pal_learning::person_turn(&e.payload))
            .filter_map(|e| {
                if let EventPayload::TurnStarted { message, .. } = &e.payload
                    && let Some(ContentPart::Text { text }) = message.parts.first()
                    && crate::pal_memory::secrets::find_secret(text).is_none()
                {
                    Some(clip(text, 160))
                } else {
                    None
                }
            })
            .take(3)
            .collect();
        let due = s.view.intentions.iter().find(|i| i.due <= now).cloned();
        if guide.trim().is_empty() || (recent.is_empty() && due.is_none()) {
            return skip(s, "Nothing to revisit");
        }
        let context = serde_json::json!({
            "name":clip(&pal.profile.name,48),
            "voice":clip(&pal.profile.soul,220),
            "guide":clip(&guide,320),
            "recent":recent,
            "idea":due.as_ref().map(|i|&i.text)
        })
        .to_string();
        if crate::pal_memory::secrets::find_secret(&context).is_some() {
            return skip(s, "Private context excluded");
        }
        let fingerprint = crate::pals::hash(&context);
        let spontaneous = s.last_context == fingerprint && due.is_none() && !manual;
        if spontaneous && s.view.history.iter().any(|r| r.tokens > 0 && r.at > now - Duration::hours(6)) {
            s.quiet_ticks = s.quiet_ticks.saturating_add(1);
            s.schedule(now, delay(base, s.quiet_ticks));
            return skip(s, "No new context");
        }
        let kind = ProviderKind::ClaudeCode;
        let Some(env) = self.one_shot_env(&thread, kind) else { return skip(s, "Claude Code unavailable for this account") };
        if !pals.heartbeat_save(id, &mut s)? {
            return Ok(());
        }
        let Some(key) = pals.heartbeat_reserve(now, spontaneous)? else {
            s.backoff = true;
            return skip(s, "Shared limit reached");
        };
        let result = koko_drivers::claude::heartbeat(&context, self.binary_for(kind).as_ref(), &env).await;
        let (out, tokens) = match result {
            Ok(value) => value,
            Err(error) => {
                tracing::warn!(%id,%error,"heartbeat model failed");
                s.record(now, "Haiku unavailable. Estimated usage", RESERVE);
                s.schedule(now, base.max(240));
                s.backoff = true;
                pals.heartbeat_save(id, &mut s)?;
                return Ok(());
            }
        };
        let done = Utc::now();
        let current = pals.get(id)?;
        let fresh = current.status == PalStatus::Active
            && current.updated_at == pal.updated_at
            && current.version == pal.version
            && current.canonical_thread_id == Some(tid)
            && current.heartbeat.as_ref().is_some_and(|h| h.enabled && h.revision == s.view.revision)
            && !night(&s.view, done)
            && self.inner.store.thread_get(tid)?.is_some_and(|t| t.status == ThreadStatus::Idle && t.updated_at == thread.updated_at);
        if !fresh {
            pals.heartbeat_settle(&key, tokens, false)?;
            return Ok(());
        }
        s.last_context = fingerprint;
        s.quiet_ticks = 0;
        let trigger = if due.is_some() {
            "A saved idea was due"
        } else if spontaneous {
            "Independent reflection"
        } else if manual {
            "Manual check"
        } else {
            "Recent conversation"
        };
        let reason = apply_reflection(&mut s, &out, done, tid, trigger);
        s.record(done, reason, tokens);
        pals.heartbeat_settle(&key, tokens, s.view.message.is_some())?;
        pals.heartbeat_save(id, &mut s)?;
        Ok(())
    }
}

fn apply_reflection(s: &mut State, out: &str, done: DateTime<Utc>, tid: koko_protocol::ThreadId, trigger: &str) -> &'static str {
    let base = s.view.interval_minutes;
    let due = s.view.intentions.iter().find(|i| i.due <= done).cloned();
    let mut reason = "No suggestion";
    if let Ok(reply) = serde_json::from_str::<Reflection>(out.trim()) {
        if let Some(minutes) = reply.next {
            s.schedule(done, minutes.clamp(base, base.max(240)));
        }
        let text = reply.text.trim();
        if !text.is_empty()
            && text.chars().count() <= 240
            && crate::pal_memory::secrets::find_secret(text).is_none()
            && !s.dismissed.contains(&crate::pals::hash(text))
        {
            match reply.action.as_str() {
                "message" => {
                    s.view.message = Some(HeartbeatMessage {
                        id: uuid::Uuid::now_v7(),
                        at: done,
                        thread_id: tid,
                        text: text.into(),
                        reason: trigger.into(),
                    });
                    reason = "Shared an idea";
                }
                "remember" if s.add(text, done + Duration::hours(12)).is_ok() => reason = "Saved an idea",
                _ => {}
            }
        }
        if let Some(item) = due {
            if s.view.message.is_some() {
                s.view.intentions.retain(|i| i.id != item.id);
            } else if let Some(i) = s.view.intentions.iter_mut().find(|i| i.id == item.id) {
                i.due = done + Duration::hours(12);
            }
        }
    } else {
        reason = "Unusable reflection"
    }

    reason
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn heartbeat_reflections_are_bounded_and_silent_by_default() {
        let mut s = State::default();
        s.view.interval_minutes = 60;
        let now = Utc::now();
        let tid = uuid::Uuid::now_v7();
        for reply in ["broken", r#"{"action":"sleep"}"#, r#"{"action":"run","text":"create a task"}"#] {
            apply_reflection(&mut s, reply, now, tid, "test");
            assert!(s.view.message.is_none() && s.view.intentions.is_empty());
        }
        apply_reflection(&mut s, r#"{"action":"remember","text":"Test offline mode","next":1}"#, now, tid, "test");
        assert_eq!(s.view.intentions.len(), 1);
        assert_eq!(s.view.next_at, Some(now + Duration::minutes(60)));
        let later = now + Duration::hours(13);
        let reply = r#"{"action":"message","text":"Try a restart with Wi-Fi off","next":999}"#;
        apply_reflection(&mut s, reply, later, tid, "test");
        assert!(s.view.intentions.is_empty());
        let msg = s.view.message.take().unwrap();
        assert_eq!(msg.thread_id, tid);
        assert_eq!(s.view.next_at, Some(later + Duration::hours(4)));
        s.dismissed.push(crate::pals::hash(&msg.text));
        apply_reflection(&mut s, reply, later, tid, "test");
        assert!(s.view.message.is_none());
    }
}
