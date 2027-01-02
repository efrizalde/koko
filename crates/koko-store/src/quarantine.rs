//! Durable quarantine records for provider events the pump could not
//! persist (#149). The in-memory pump health counters vanish with the
//! session; this row is the forensic record that survives it, so one bad
//! event stays visible and bounded instead of stalling or vanishing.
//!
//! The stored cause summary is capped by bytes without splitting a
//! character, so it never contains a replacement character. The original
//! byte count, a truncated flag, and a hash of the full cause are kept
//! beside it, so two quarantines can be told apart and matched against
//! logs without storing the whole failure text.

use anyhow::Result;
use chrono::{DateTime, Utc};
use koko_protocol::ThreadId;
use rusqlite::params;

use crate::{EVENT_APPEND_BACKOFF, Store, hex_sha256, is_transient_write_error, parse_time, retry_transient_write};

/// Byte cap on the stored cause summary.
pub const QUARANTINE_CAUSE_MAX_BYTES: usize = 512;
/// Byte cap on the stored event identity (the pump already bounds it to
/// 128 chars; this is the store-side guard).
const QUARANTINE_IDENTITY_MAX_BYTES: usize = 256;
/// Records kept per thread. Older rows are pruned in the same
/// transaction that inserts a new one, so a failing pump cannot grow
/// the table without bound.
pub const QUARANTINE_RECORDS_PER_THREAD: i64 = 100;

/// One persisted quarantine record, newest first from
/// [`Store::provider_event_quarantine_latest`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct QuarantinedEventRecord {
    pub thread_id: ThreadId,
    /// Content-free event identity (kind plus provider id), never payload.
    pub event_identity: String,
    /// Events this record covers (a coalesced text batch counts its fragments).
    pub event_count: u32,
    /// Cause text capped at [`QUARANTINE_CAUSE_MAX_BYTES`] bytes on a
    /// character boundary.
    pub cause_summary: String,
    /// Byte length of the full cause before capping.
    pub cause_bytes: u64,
    pub cause_truncated: bool,
    /// Hex SHA-256 of the full cause.
    pub cause_hash: String,
    pub quarantined_at: DateTime<Utc>,
}

/// The longest prefix of `text` that fits in `max_bytes` without
/// splitting a character.
fn bounded_bytes(text: &str, max_bytes: usize) -> &str {
    if text.len() <= max_bytes {
        return text;
    }
    let mut cut = max_bytes;
    while !text.is_char_boundary(cut) {
        cut -= 1;
    }
    &text[..cut]
}

impl Store {
    /// Persist one quarantine record. A transient write failure (the
    /// database busy or locked) is retried with the same bounded
    /// backoff as `event_append`, over the identical record, so the
    /// quarantine write itself is reliable; each attempt is one
    /// transaction, so a retry can neither duplicate the row nor prune
    /// twice. Permanent failures return at once.
    pub fn provider_event_quarantine_record(&self, thread_id: ThreadId, event_identity: &str, event_count: u32, cause: &str) -> Result<()> {
        let identity = bounded_bytes(event_identity, QUARANTINE_IDENTITY_MAX_BYTES).to_string();
        let summary = bounded_bytes(cause, QUARANTINE_CAUSE_MAX_BYTES).to_string();
        let cause_bytes = cause.len() as u64;
        let cause_truncated = summary.len() < cause.len();
        let cause_hash = hex_sha256(cause.as_bytes());
        let at = Utc::now().to_rfc3339();
        retry_transient_write(&EVENT_APPEND_BACKOFF, is_transient_write_error, || {
            self.with(|c| {
                let tx = c.unchecked_transaction()?;
                tx.execute(
                    "INSERT INTO provider_event_quarantine
                       (thread_id, event_identity, event_count, cause_summary,
                        cause_bytes, cause_truncated, cause_hash, quarantined_at)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                    params![
                        thread_id.to_string(),
                        identity,
                        i64::from(event_count),
                        summary,
                        cause_bytes as i64,
                        i64::from(cause_truncated),
                        cause_hash,
                        at,
                    ],
                )?;
                tx.execute(
                    "DELETE FROM provider_event_quarantine
                     WHERE thread_id = ?1 AND id NOT IN (
                       SELECT id FROM provider_event_quarantine
                       WHERE thread_id = ?1 ORDER BY id DESC LIMIT ?2
                     )",
                    params![thread_id.to_string(), QUARANTINE_RECORDS_PER_THREAD],
                )?;
                tx.commit()?;
                Ok(())
            })
        })
    }

    /// The newest quarantine records for one thread, newest first.
    /// One record that no longer decodes (a damaged row, or a time written
    /// by a version with a different shape) is skipped and logged by event
    /// identity, so it cannot hide every other quarantine record for the
    /// thread. Database errors still surface; only the damaged record is
    /// isolated, and it stays stored untouched.
    pub fn provider_event_quarantine_latest(&self, thread_id: ThreadId, limit: i64) -> Result<Vec<QuarantinedEventRecord>> {
        self.with(|c| {
            let mut st = c.prepare(
                "SELECT event_identity, event_count, cause_summary, cause_bytes,
                        cause_truncated, cause_hash, quarantined_at
                 FROM provider_event_quarantine
                 WHERE thread_id = ?1 ORDER BY id DESC LIMIT ?2",
            )?;
            let rows = st
                .query_map(params![thread_id.to_string(), limit.max(0)], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        (|| {
                            Ok(QuarantinedEventRecord {
                                thread_id,
                                event_identity: r.get(0)?,
                                event_count: r.get::<_, i64>(1)?.max(0) as u32,
                                cause_summary: r.get(2)?,
                                cause_bytes: r.get::<_, i64>(3)?.max(0) as u64,
                                cause_truncated: r.get::<_, i64>(4)? != 0,
                                cause_hash: r.get(5)?,
                                quarantined_at: parse_time(r.get(6)?)?,
                            })
                        })(),
                    ))
                })?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            let mut records = Vec::with_capacity(rows.len());
            for (event_identity, row) in rows {
                match row {
                    Ok(record) => records.push(record),
                    Err(rusqlite::Error::FromSqlConversionFailure(_, _, error)) => {
                        tracing::warn!(target: "koko::store", %event_identity, %error, "skipped a quarantine record that could not be read");
                    }
                    Err(error) => return Err(error.into()),
                }
            }
            Ok(records)
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use koko_protocol::{Project, Thread};
    use uuid::Uuid;

    fn fixture() -> (Store, ThreadId) {
        let store = Store::open_in_memory().unwrap();
        let project: Project = serde_json::from_value(serde_json::json!({
            "id": Uuid::now_v7(), "name": "quarantine", "path": "/tmp/quarantine",
            "is_git": false, "created_at": "2026-12-17T00:00:00Z", "updated_at": "2026-12-17T00:00:00Z"
        }))
        .unwrap();
        store.project_insert(&project).unwrap();
        let thread: Thread = serde_json::from_value(serde_json::json!({
            "id": Uuid::now_v7(), "project_id": project.id, "title": "Quarantine",
            "provider": {"kind": "claude-code", "instance": "default"},
            "permission_mode": "supervised", "status": "idle", "cwd": "/tmp/quarantine",
            "pinned": false, "created_at": "2026-12-17T00:00:00Z",
            "updated_at": "2026-12-17T00:00:00Z", "last_seq": 1
        }))
        .unwrap();
        store.thread_upsert(&thread).unwrap();
        (store, thread.id)
    }

    #[test]
    fn a_short_cause_is_stored_whole_with_its_hash() {
        let (store, thread_id) = fixture();
        store.provider_event_quarantine_record(thread_id, "text_delta:m2", 1, "disk full").unwrap();
        let records = store.provider_event_quarantine_latest(thread_id, 10).unwrap();
        assert_eq!(records.len(), 1);
        let record = &records[0];
        assert_eq!(record.event_identity, "text_delta:m2");
        assert_eq!(record.event_count, 1);
        assert_eq!(record.cause_summary, "disk full");
        assert_eq!(record.cause_bytes, 9);
        assert!(!record.cause_truncated);
        assert_eq!(record.cause_hash, hex_sha256(b"disk full"));
    }

    #[test]
    fn a_long_cause_is_capped_by_bytes_without_splitting_a_character() {
        let (store, thread_id) = fixture();
        // A three-byte character straddling the byte cap: the summary
        // must stop before it, never carry a replacement character.
        let mut cause = "x".repeat(QUARANTINE_CAUSE_MAX_BYTES - 1);
        cause.push('あ');
        cause.push_str(&"y".repeat(200));
        store.provider_event_quarantine_record(thread_id, "tool_completed:c1", 3, &cause).unwrap();
        let records = store.provider_event_quarantine_latest(thread_id, 10).unwrap();
        let record = &records[0];
        assert_eq!(record.event_count, 3);
        assert!(record.cause_summary.len() <= QUARANTINE_CAUSE_MAX_BYTES);
        assert_eq!(record.cause_summary.len(), QUARANTINE_CAUSE_MAX_BYTES - 1);
        assert!(!record.cause_summary.contains('\u{fffd}'));
        assert_eq!(record.cause_bytes, cause.len() as u64);
        assert!(record.cause_truncated);
        assert_eq!(record.cause_hash, hex_sha256(cause.as_bytes()));

        // Two causes sharing the capped prefix stay distinguishable.
        let mut other = "x".repeat(QUARANTINE_CAUSE_MAX_BYTES - 1);
        other.push('い');
        other.push_str(&"z".repeat(200));
        store.provider_event_quarantine_record(thread_id, "tool_completed:c2", 1, &other).unwrap();
        let records = store.provider_event_quarantine_latest(thread_id, 10).unwrap();
        assert_eq!(records.len(), 2);
        assert_eq!(records[0].cause_summary, records[1].cause_summary);
        assert_ne!(records[0].cause_hash, records[1].cause_hash);
    }

    #[test]
    fn records_are_pruned_to_the_newest_per_thread() {
        let (store, thread_id) = fixture();
        for index in 0..QUARANTINE_RECORDS_PER_THREAD + 5 {
            store.provider_event_quarantine_record(thread_id, &format!("text_delta:m{index}"), 1, "boom").unwrap();
        }
        let records = store.provider_event_quarantine_latest(thread_id, QUARANTINE_RECORDS_PER_THREAD + 10).unwrap();
        assert_eq!(records.len() as i64, QUARANTINE_RECORDS_PER_THREAD);
        assert_eq!(records[0].event_identity, format!("text_delta:m{}", QUARANTINE_RECORDS_PER_THREAD + 4));
        assert_eq!(records.last().unwrap().event_identity, "text_delta:m5");
    }

    #[test]
    fn one_damaged_quarantine_record_does_not_block_the_rest() {
        let (store, thread_id) = fixture();
        store.provider_event_quarantine_record(thread_id, "text_delta:good", 1, "disk full").unwrap();
        store.provider_event_quarantine_record(thread_id, "text_delta:damaged", 1, "disk full").unwrap();
        store
            .with(|c| {
                c.execute(
                    "UPDATE provider_event_quarantine SET quarantined_at = 'not-a-time' WHERE event_identity = 'text_delta:damaged'",
                    [],
                )?;
                Ok(())
            })
            .unwrap();

        let records = store.provider_event_quarantine_latest(thread_id, 10).unwrap();
        assert_eq!(records.iter().map(|r| r.event_identity.as_str()).collect::<Vec<_>>(), vec!["text_delta:good"]);
    }
}
