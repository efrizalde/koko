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

fn sample_delay(gate: &WakeGate) -> std::time::Duration {
    if gate.is_confirmed() { std::time::Duration::from_secs(20) } else { wake::SAMPLE_WHILE_PENDING }
}

fn reflection_context(name: &str, voice: &str, guide: &str, recent: &[String], idea: Option<&str>) -> Option<(String, String)> {
    // Escaping a newline or truncating a key can hide its boundary from the scanner.
    if [name, voice, guide].into_iter().chain(idea).any(|text| crate::pal_memory::secrets::find_secret(text).is_some()) {
        return None;
    }
    let mut data = serde_json::json!({
        "name":clip(name,48), "voice":clip(voice,220), "guide":clip(guide,320), "recent":recent,
    });
    // Consuming an idea isn't new conversation.
    let fingerprint = crate::pals::hash(&data.to_string());
    data["idea"] = serde_json::json!(idea);
    Some((data.to_string(), fingerprint))
}

fn unavailable(s: &mut State, at: DateTime<Utc>, tokens: Option<u64>) {
    let outcome = if tokens.is_some() { "Haiku unavailable" } else { "Haiku unavailable. Estimated usage" };
    s.record(at, outcome, tokens.unwrap_or(RESERVE));
    s.schedule(at, s.view.interval_minutes.max(240));
    s.backoff = true;
    if let Some(idea) = s.view.intentions.iter_mut().find(|i| i.due <= at) {
        idea.due = at + Duration::hours(12);
    }
}

impl Orchestrator {
    pub async fn heartbeat_loop(self, shutdown: CancellationToken) {
        let mut gate = WakeGate::new();
        // Keep sampling during slow calls. Dropping the set cancels work on shutdown.
        let mut running = tokio::task::JoinSet::new();
        loop {
            gate.observe(wake::sample_now());
            while let Some(result) = running.try_join_next() {
                if let Err(error) = result
                    && !error.is_cancelled()
                {
                    tracing::warn!(%error,"heartbeat worker stopped");
                }
            }
            if !gate.is_confirmed() {
                running.abort_all();
            } else if running.is_empty() {
                let this = self.clone();
                running.spawn(async move { this.heartbeat_tick().await });
            }
            tokio::select! {
                _ = shutdown.cancelled() => return,
                _ = tokio::time::sleep(sample_delay(&gate)) => {}
            }
        }
    }

    fn heartbeat_acknowledge(&self, id: PalId, mut s: State, message: HeartbeatMessage, now: DateTime<Utc>) -> Result<()> {
        if self.inner.store.thread_latest_person_turn_at(message.thread_id)?.is_some_and(|at| at > message.at) {
            s.dismiss(&message, now);
            self.pals().heartbeat_save(id, &mut s)?;
        }
        Ok(())
    }

    pub(super) async fn heartbeat_tick(&self) {
        let items = match self.pals().heartbeat_candidates() {
            Ok(rows) => rows,
            Err(error) => return tracing::warn!(%error,"could not read heartbeat state"),
        };
        for (id, mut s, tid) in items {
            let now = Utc::now();
            if !s.view.enabled {
                continue;
            }
            // A reply from either client retires the card, including after a restart.
            if let Some(message) = s.view.message.take() {
                if let Err(error) = self.heartbeat_acknowledge(id, s, message, now) {
                    tracing::warn!(%id,%error,"could not acknowledge heartbeat");
                }
                continue;
            }
            if night(&s.view, now) {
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
        if let Some(mut msg) = s.snoozed.take() {
            if msg.thread_id == tid {
                // A turn during the snooze did not reply to this delivery.
                msg.at = now;
                s.view.message = Some(msg);
            }
            return skip(s, "Snooze ended");
        }
        let guide = match pals.heartbeat_guide(id) {
            Ok(Some(guide)) => guide,
            Ok(None) => return skip(s, "Check HEARTBEAT.md"),
            Err(error) => {
                tracing::warn!(%id,%error,"could not read heartbeat guide");
                return skip(s, "Check HEARTBEAT.md");
            }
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
        let Some((context, fingerprint)) =
            reflection_context(&pal.profile.name, &pal.profile.soul, &guide, &recent, due.as_ref().map(|i| i.text.as_str()))
        else {
            return skip(s, "Private context excluded");
        };
        let spontaneous = s.last_context == fingerprint && due.is_none() && !manual;
        if spontaneous && s.view.history.iter().any(|r| r.tokens > 0 && r.at > now - Duration::hours(6)) {
            s.quiet_ticks = s.quiet_ticks.saturating_add(1);
            s.schedule(now, delay(base, s.quiet_ticks));
            return skip(s, "No new context");
        }
        let kind = ProviderKind::ClaudeCode;
        if self.harness_updating(kind) {
            return skip(s, "Claude Code is updating");
        }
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
            Ok((Some(text), tokens)) => (text, tokens),
            failed => {
                let usage = match failed {
                    Ok((_, tokens)) => {
                        pals.heartbeat_settle(&key, tokens, false)?;
                        Some(tokens)
                    }
                    Err(error) => {
                        tracing::warn!(%id,%error,"heartbeat model failed");
                        None
                    }
                };
                unavailable(&mut s, Utc::now(), usage);
                pals.heartbeat_save(id, &mut s)?;
                return Ok(());
            }
        };
        // Settle even when the Pal disappeared during inference.
        pals.heartbeat_settle(&key, tokens, false)?;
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
        if s.view.message.is_some() {
            pals.heartbeat_settle(&key, tokens, true)?;
        }
        pals.heartbeat_save(id, &mut s)?;
        Ok(())
    }
}

fn apply_reflection(s: &mut State, out: &str, done: DateTime<Utc>, tid: koko_protocol::ThreadId, trigger: &str) -> &'static str {
    let base = s.view.interval_minutes;
    let due = s.view.intentions.iter().find(|i| i.due <= done).cloned();
    let mut reason = "No suggestion";
    let text = out.trim();
    let unfenced = text.strip_prefix("```json").or_else(|| text.strip_prefix("```")).and_then(|s| s.strip_suffix("```")).unwrap_or(text);
    if let Ok(reply) = serde_json::from_str::<Reflection>(unfenced.trim()) {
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
    } else {
        reason = "Unusable reflection";
    }
    if let Some(item) = due {
        if s.view.message.is_some() {
            s.view.intentions.retain(|i| i.id != item.id);
        } else if let Some(i) = s.view.intentions.iter_mut().find(|i| i.id == item.id) {
            i.due = done + Duration::hours(12);
        }
    }

    reason
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn heartbeat_reopens_after_sleep_even_with_timer_jitter() {
        let mut gate = WakeGate::new();
        let start = Utc::now();
        let mut elapsed = std::time::Duration::ZERO;
        for n in 0..70 {
            let wall = start + Duration::from_std(elapsed).unwrap() + Duration::hours(if n == 0 { 0 } else { 8 });
            gate.observe(wake::WakeSample { wall, mono: elapsed, locked: Some(false), display_asleep: Some(false), input_idle: None });
            if n == 1 {
                assert!(!gate.is_confirmed());
            }
            elapsed += sample_delay(&gate) + std::time::Duration::from_millis(5);
        }
        assert!(gate.is_confirmed());
    }

    #[test]
    fn heartbeat_scans_raw_fields_before_escaping_and_clipping() {
        let secret = "hello\npassword: sample12345!";
        assert!(reflection_context("M", secret, "ok", &[], None).is_none());
        assert!(reflection_context("M", "ok", secret, &[], None).is_none());
        let long = format!("{}\npassword: sample12345!", "x".repeat(315));
        assert!(reflection_context("M", "ok", &long, &[], None).is_none());
        let (with, first) = reflection_context("M", "ok", "guide", &[], Some("idea")).unwrap();
        let (without, second) = reflection_context("M", "ok", "guide", &[], None).unwrap();
        assert_ne!(with, without);
        assert_eq!(first, second);
    }

    #[test]
    fn heartbeat_api_error_backs_off_without_consuming_an_idea() {
        let mut s = State::default();
        let at = Utc::now();
        s.add("Check the list", at).unwrap();
        s.last_context = "previous".into();
        unavailable(&mut s, at, Some(0));
        assert_eq!(s.view.history[0].tokens, 0);
        assert_eq!(s.view.next_at, Some(at + Duration::hours(4)));
        assert!(s.backoff && s.view.intentions[0].due > at);
        assert_eq!(s.last_context, "previous");
    }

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
        let due = now + Duration::hours(12);
        assert_eq!(apply_reflection(&mut s, "broken", due, tid, "test"), "Unusable reflection");
        assert_eq!(s.view.intentions[0].due, due + Duration::hours(12));
        let later = due + Duration::hours(13);
        let reply = r#"```json
{"action":"message","text":"Try a restart with Wi-Fi off","next":999}
```"#;
        apply_reflection(&mut s, reply, later, tid, "test");
        assert!(s.view.intentions.is_empty());
        let msg = s.view.message.take().unwrap();
        assert_eq!(msg.thread_id, tid);
        assert_eq!(s.view.next_at, Some(later + Duration::hours(4)));
        s.view.next_at = Some(now);
        s.dismiss(&msg, later);
        assert_eq!(s.view.next_at, Some(later + Duration::hours(1)));
        apply_reflection(&mut s, reply, later, tid, "test");
        assert!(s.view.message.is_none());
    }
}
